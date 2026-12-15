use super::{Error, Row, policy, state::State};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct QueueFile {
    schema_version: u8,
    scope: String,
    generation: u64,
    #[serde(default)]
    queue_epoch: u64,
    open: BTreeMap<String, Row>,
    daily_counts: BTreeMap<String, u64>,
    last_invocation_ms: u64,
    next_close_ms: Option<u64>,
    #[serde(default)]
    dropped_invocations: u64,
}

#[derive(Serialize)]
struct QueueFileRef<'a> {
    schema_version: u8,
    scope: &'a str,
    generation: u64,
    queue_epoch: u64,
    open: &'a BTreeMap<String, Row>,
    daily_counts: &'a BTreeMap<String, u64>,
    last_invocation_ms: u64,
    next_close_ms: Option<u64>,
    dropped_invocations: u64,
}

struct PersistedMeta {
    durable_bytes: Option<Vec<u8>>,
    queue_bytes: Option<Vec<u8>>,
    durable_last_invocation_ms: u64,
    durable_next_close_ms: Option<u64>,
    durable_dropped: u64,
    state_had_embedded_open: bool,
    queue_file_present: bool,
}

pub(super) struct Store {
    _lock: Lock,
    dir: PathBuf,
    meta: std::cell::RefCell<PersistedMeta>,
}

#[cfg(test)]
thread_local! {
    /// Durable writes of `state.json` made by the current test thread.
    pub(super) static STATE_WRITES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(super) struct Lock(File);

impl Drop for Lock {
    fn drop(&mut self) {
        // Closing one descriptor need not release a lock if another inherited
        // or duplicated handle still references it. End ownership explicitly.
        let _ = self.0.unlock();
    }
}

fn regular_private(path: &Path) -> Result<(), Error> {
    let meta = fs::symlink_metadata(path).map_err(|_| Error::State)?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(Error::State);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if meta.permissions().mode() & 0o077 != 0
            || meta.uid() != rustix::process::geteuid().as_raw()
        {
            return Err(Error::State);
        }
    }
    Ok(())
}

fn open_private(path: &Path, create: bool) -> Result<File, Error> {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(create)
        .truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match fs::symlink_metadata(path) {
        Ok(_) => regular_private(path)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(Error::State),
    }
    let file = options.open(path).map_err(|_| Error::State)?;
    regular_private(path)?;
    Ok(file)
}

impl Store {
    pub fn discard_worker(&self) -> Result<(), Error> {
        for name in ["worker.json", "worker.new"] {
            let path = self.dir.join(name);
            match fs::symlink_metadata(&path) {
                Ok(_) => {
                    regular_private(&path)?;
                    fs::remove_file(path).map_err(|_| Error::State)?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(Error::State),
            }
        }
        Ok(())
    }

    pub fn read_worker(&self) -> Result<Option<super::background::Job>, Error> {
        let path = self.dir.join("worker.json");
        match fs::symlink_metadata(&path) {
            Ok(_) => regular_private(&path)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(Error::State),
        }
        let mut bytes = Vec::new();
        File::open(path)
            .map_err(|_| Error::State)?
            .take(4097)
            .read_to_end(&mut bytes)
            .map_err(|_| Error::State)?;
        if bytes.len() > 4096 {
            return Err(Error::State);
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| Error::State)
    }

    pub fn write_worker(&self, job: &super::background::Job) -> Result<(), Error> {
        let destination = self.dir.join("worker.json");
        match fs::symlink_metadata(&destination) {
            Ok(_) => regular_private(&destination)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(Error::State),
        }
        let pending = self.dir.join("worker.new");
        let mut file = open_private(&pending, true)?;
        file.set_len(0).map_err(|_| Error::State)?;
        serde_json::to_writer(&mut file, job).map_err(|_| Error::State)?;
        file.sync_all().map_err(|_| Error::State)?;
        drop(file);
        fs::rename(pending, destination).map_err(|_| Error::State)
    }

    pub fn consume_worker(&self) -> Result<(), Error> {
        let path = self.dir.join("worker.json");
        regular_private(&path)?;
        fs::remove_file(path).map_err(|_| Error::State)
    }

    pub fn allow_explicit_forget(&self) -> Result<(), Error> {
        regular_private(&self.dir.join("state.json"))
    }
    pub fn network_guard(&self) -> Result<Option<Lock>, Error> {
        let guard = open_private(&self.dir.join("network.lock"), true)?;
        match guard.try_lock() {
            Ok(()) => Ok(Some(Lock(guard))),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(_) => Err(Error::State),
        }
    }
    pub fn claim(dir: &Path, create: bool) -> Result<Option<Self>, Error> {
        #[cfg(unix)]
        crate::client::check_parent_safety(dir).map_err(|_| Error::State)?;
        if !create
            && !dir
                .join("state.json")
                .try_exists()
                .map_err(|_| Error::State)?
        {
            return Ok(None);
        }
        if !dir.try_exists().map_err(|_| Error::State)? {
            if !create {
                return Ok(None);
            }
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(dir).map_err(|_| Error::State)?;
        }
        let meta = fs::symlink_metadata(dir).map_err(|_| Error::State)?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(Error::State);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if meta.permissions().mode() & 0o077 != 0
                || meta.uid() != rustix::process::geteuid().as_raw()
            {
                return Err(Error::State);
            }
        }
        let lock = open_private(&dir.join("state.lock"), true)?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Err(Error::Busy),
            Err(_) => return Err(Error::State),
        }
        let lock = Lock(lock);
        // A crash before rename leaves an uncommitted private write. It must
        // never become new authority or survive a later withdrawal as old usage.
        let pending = dir.join("state.new");
        if pending.try_exists().map_err(|_| Error::State)? {
            regular_private(&pending)?;
            fs::remove_file(pending).map_err(|_| Error::State)?;
        }
        Ok(Some(Self {
            _lock: lock,
            dir: dir.into(),
            meta: std::cell::RefCell::new(PersistedMeta {
                durable_bytes: None,
                queue_bytes: None,
                durable_last_invocation_ms: 0,
                durable_next_close_ms: None,
                durable_dropped: 0,
                state_had_embedded_open: false,
                queue_file_present: false,
            }),
        }))
    }

    fn serialize_durable(
        state: &mut State,
        last_invocation_ms: u64,
        next_close_ms: Option<u64>,
        dropped: u64,
    ) -> Result<Vec<u8>, Error> {
        let open = std::mem::take(&mut state.open);
        let daily_counts = std::mem::take(&mut state.daily_counts);
        let orig_last = state.last_invocation_ms;
        let orig_next_close = state.next_close_ms;
        let orig_dropped = state.dropped_invocations;
        state.last_invocation_ms = last_invocation_ms;
        state.next_close_ms = next_close_ms;
        state.dropped_invocations = dropped;
        let result = serde_json::to_vec(state).map_err(|_| Error::State);
        state.open = open;
        state.daily_counts = daily_counts;
        state.last_invocation_ms = orig_last;
        state.next_close_ms = orig_next_close;
        state.dropped_invocations = orig_dropped;
        result
    }

    pub fn load(&self, scope: &str) -> Result<State, Error> {
        let path = self.dir.join("state.json");
        let mut meta = self.meta.borrow_mut();
        let mut state = match fs::symlink_metadata(&path) {
            Ok(_) => {
                regular_private(&path)?;
                let mut bytes = Vec::new();
                File::open(&path)
                    .map_err(|_| Error::State)?
                    .take(policy::limits().max_local_bytes + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| Error::State)?;
                if bytes.len() as u64 > policy::limits().max_local_bytes {
                    return Err(Error::State);
                }
                let mut state: State = serde_json::from_slice(&bytes).map_err(|_| Error::State)?;
                if state.schema_version != 1 || state.scope != scope {
                    return Err(Error::State);
                }
                meta.state_had_embedded_open =
                    !state.open.is_empty() || !state.daily_counts.is_empty();
                meta.durable_last_invocation_ms = state.last_invocation_ms;
                meta.durable_next_close_ms = state.next_close_ms;
                meta.durable_dropped = state.dropped_invocations;
                meta.durable_bytes = Some(Self::serialize_durable(
                    &mut state,
                    meta.durable_last_invocation_ms,
                    meta.durable_next_close_ms,
                    meta.durable_dropped,
                )?);
                state
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => State::new(scope),
            Err(_) => return Err(Error::State),
        };

        let queue_path = self.dir.join("queue.json");
        match fs::symlink_metadata(&queue_path) {
            Ok(_) => {
                meta.queue_file_present = true;
                regular_private(&queue_path)?;
                let mut qbytes = Vec::new();
                File::open(&queue_path)
                    .map_err(|_| Error::State)?
                    .take(policy::limits().max_local_bytes + 1)
                    .read_to_end(&mut qbytes)
                    .map_err(|_| Error::State)?;
                if qbytes.len() as u64 <= policy::limits().max_local_bytes
                    && let Ok(queue) = serde_json::from_slice::<QueueFile>(&qbytes)
                    && queue.schema_version == 1
                    && queue.scope == state.scope
                    && queue.generation == state.generation
                    && queue.queue_epoch == state.queue_epoch
                {
                    state.open = queue.open;
                    state.daily_counts = queue.daily_counts;
                    state.last_invocation_ms =
                        state.last_invocation_ms.max(queue.last_invocation_ms);
                    if queue.next_close_ms.is_some() {
                        state.next_close_ms = queue.next_close_ms;
                    }
                    state.dropped_invocations = meta
                        .durable_dropped
                        .saturating_add(queue.dropped_invocations);
                    meta.queue_bytes = Some(qbytes);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(Error::State),
        }

        if meta.state_had_embedded_open
            && meta.queue_bytes.is_none()
            && (!state.open.is_empty() || !state.daily_counts.is_empty())
        {
            meta.queue_bytes = serde_json::to_vec(&QueueFileRef {
                schema_version: 1,
                scope: &state.scope,
                generation: state.generation,
                queue_epoch: state.queue_epoch,
                open: &state.open,
                daily_counts: &state.daily_counts,
                last_invocation_ms: state.last_invocation_ms,
                next_close_ms: state.next_close_ms,
                dropped_invocations: 0,
            })
            .ok();
        }
        Ok(state)
    }

    pub fn save(&self, state: &mut State) -> Result<(), Error> {
        state.bound()?;
        let mut meta = self.meta.borrow_mut();
        let durable_dropped = meta.durable_dropped.min(state.dropped_invocations);
        let durable_bytes = Self::serialize_durable(
            state,
            meta.durable_last_invocation_ms,
            meta.durable_next_close_ms,
            durable_dropped,
        )?;
        let has_queue_data = !state.open.is_empty()
            || !state.daily_counts.is_empty()
            || state.dropped_invocations > durable_dropped;

        let need_durable_save = match &meta.durable_bytes {
            None => true,
            Some(persisted) => {
                persisted.as_slice() != durable_bytes.as_slice()
                    || (meta.state_had_embedded_open && !has_queue_data)
            }
        };

        if need_durable_save {
            let last_invocation_ms = state.last_invocation_ms;
            let next_close_ms = state.next_close_ms;
            let dropped_invocations = state.dropped_invocations;
            let folded_bytes = Self::serialize_durable(
                state,
                last_invocation_ms,
                next_close_ms,
                dropped_invocations,
            )?;
            let pending = self.dir.join("state.new");
            let mut file = open_private(&pending, true)?;
            file.write_all(&folded_bytes).map_err(|_| Error::State)?;
            file.sync_all().map_err(|_| Error::State)?;
            drop(file);
            fs::rename(pending, self.dir.join("state.json")).map_err(|_| Error::State)?;
            #[cfg(unix)]
            File::open(&self.dir)
                .and_then(|d| d.sync_all())
                .map_err(|_| Error::State)?;
            #[cfg(test)]
            STATE_WRITES.with(|writes| writes.set(writes.get() + 1));
            meta.durable_bytes = Some(folded_bytes);
            meta.durable_last_invocation_ms = state.last_invocation_ms;
            meta.durable_next_close_ms = state.next_close_ms;
            meta.durable_dropped = state.dropped_invocations;
            meta.state_had_embedded_open = false;
        }

        let queue_dropped = state
            .dropped_invocations
            .saturating_sub(meta.durable_dropped);
        let has_live_queue =
            !state.open.is_empty() || !state.daily_counts.is_empty() || queue_dropped > 0;
        let queue_path = self.dir.join("queue.json");
        if !has_live_queue {
            if meta.queue_file_present {
                if fs::symlink_metadata(&queue_path).is_ok() {
                    regular_private(&queue_path)?;
                    fs::remove_file(&queue_path).map_err(|_| Error::State)?;
                    if !need_durable_save {
                        #[cfg(unix)]
                        File::open(&self.dir)
                            .and_then(|d| d.sync_all())
                            .map_err(|_| Error::State)?;
                    }
                }
                meta.queue_file_present = false;
                meta.queue_bytes = None;
            }
        } else {
            let qbytes = serde_json::to_vec(&QueueFileRef {
                schema_version: 1,
                scope: &state.scope,
                generation: state.generation,
                queue_epoch: state.queue_epoch,
                open: &state.open,
                daily_counts: &state.daily_counts,
                last_invocation_ms: state.last_invocation_ms,
                next_close_ms: state.next_close_ms,
                dropped_invocations: queue_dropped,
            })
            .map_err(|_| Error::State)?;
            if meta.queue_bytes.as_deref() != Some(qbytes.as_slice()) {
                if fs::symlink_metadata(&queue_path).is_ok() {
                    regular_private(&queue_path)?;
                }
                let mut temporary =
                    tempfile::NamedTempFile::new_in(&self.dir).map_err(|_| Error::State)?;
                temporary.write_all(&qbytes).map_err(|_| Error::State)?;
                temporary.persist(&queue_path).map_err(|_| Error::State)?;
                meta.queue_file_present = true;
                meta.queue_bytes = Some(qbytes);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completed_lock_ownership_ends_even_if_a_descriptor_was_duplicated() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("lock");
        let file = open_private(&path, true).unwrap();
        file.try_lock().unwrap();
        let duplicated = file.try_clone().unwrap();
        let guard = Lock(file);
        drop(guard);
        let next = open_private(&path, false).unwrap();
        assert!(
            next.try_lock().is_ok(),
            "a surviving duplicate must not prolong completed ownership"
        );
        next.unlock().unwrap();
        drop(duplicated);
    }
}
