use super::{Error, Row, policy, state::State, wire};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// Counts appended since the last durable save. One line per invocation.
pub(super) const COUNT_LOG: &str = "counts.log";
/// A full log is folded into `state.json` by the next count, which bounds
/// both the replay work and what a power loss can take with it.
pub(super) const MAX_LOG_LINES: usize = 64;
const MAX_LOG_BYTES: u64 = 256 * 1024;

/// One logged invocation: the row with a count of one, and when it ran.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Counted {
    pub at: u64,
    pub row: Row,
}

#[derive(Default)]
struct Log {
    /// The state that `state.json` plus the count log already hold, serialized.
    recoverable: Vec<u8>,
    present: bool,
    lines: usize,
    /// False once the log is stale, damaged, or foreign. Nothing is appended
    /// to such a log; the next count saves durably, which replaces it.
    usable: bool,
    /// The log extends another `state.json`. It is never applied, and the
    /// next save removes it.
    foreign: bool,
}

pub(super) struct Store {
    _lock: Lock,
    dir: PathBuf,
    /// `state.json` exactly as this store last read or wrote it.
    persisted: std::cell::RefCell<Option<Vec<u8>>>,
    log: std::cell::RefCell<Log>,
}

fn log_header(base: &[u8]) -> String {
    format!("{{\"base\":\"{}\"}}\n", wire::sha256(base))
}

#[cfg(test)]
thread_local! {
    /// Durable writes of `state.json` made by the current test thread.
    pub(super) static STATE_WRITES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// Unsynced count-log appends made by the current test thread.
    pub(super) static COUNT_APPENDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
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
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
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
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o077 != 0 {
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
            persisted: std::cell::RefCell::new(None),
            log: std::cell::RefCell::new(Log {
                usable: true,
                ..Log::default()
            }),
        }))
    }

    /// Load `state.json` and apply the counts logged on top of it.
    pub fn load(&self, scope: &str, tool: &str) -> Result<State, Error> {
        let mut state = self.load_durable(scope)?;
        let mut log = Log {
            usable: true,
            ..Log::default()
        };
        self.replay(&mut state, tool, &mut log)?;
        log.recoverable = serde_json::to_vec(&state).map_err(|_| Error::State)?;
        *self.log.borrow_mut() = log;
        Ok(state)
    }

    /// The log's first line names the exact file it extends, so counts can
    /// never be applied to a state that was rewritten after they were logged:
    /// any durable save, including a withdrawal, makes an older log void.
    fn replay(&self, state: &mut State, tool: &str, log: &mut Log) -> Result<(), Error> {
        let path = self.dir.join(COUNT_LOG);
        match fs::symlink_metadata(&path) {
            Ok(_) => regular_private(&path)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(Error::State),
        }
        log.present = true;
        log.usable = false;
        let persisted = self.persisted.borrow();
        let Some(base) = persisted.as_deref() else {
            log.foreign = true;
            return Ok(());
        };
        let mut bytes = Vec::new();
        File::open(&path)
            .map_err(|_| Error::State)?
            .take(MAX_LOG_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| Error::State)?;
        let Ok(text) = String::from_utf8(bytes) else {
            return Ok(());
        };
        let Some(lines) = text.strip_prefix(&log_header(base)) else {
            log.foreign = true;
            return Ok(());
        };
        if text.len() as u64 > MAX_LOG_BYTES {
            return Ok(());
        }
        // Only complete lines count. A torn tail ends the usable part.
        let mut intact = lines.ends_with('\n') || lines.is_empty();
        let complete_lines = lines.rsplit_once('\n').map_or("", |(head, _)| head);
        for line in complete_lines.lines() {
            let counted = serde_json::from_str::<Counted>(line)
                .ok()
                .filter(|counted| {
                    counted.row.count == 1
                        && wire::valid_row(&counted.row, tool)
                        && serde_json::to_string(counted).is_ok_and(|text| text == line)
                })
                .is_some_and(|counted| state.count(counted.row, counted.at).unwrap_or(false));
            if !counted {
                intact = false;
                break;
            }
            log.lines += 1;
        }
        log.usable = intact;
        Ok(())
    }

    /// True while `state` is exactly what disk already holds.
    pub fn unchanged(&self, state: &State) -> bool {
        self.persisted.borrow().is_some()
            && serde_json::to_vec(state).is_ok_and(|bytes| bytes == self.log.borrow().recoverable)
    }

    /// Persist one counted invocation that is already applied to `state`.
    /// Only a state that was otherwise unchanged may take the cheap path;
    /// everything else is saved durably.
    pub fn save_count(&self, state: &mut State, counted: &Counted) -> Result<(), Error> {
        let appended = self.append(state, counted).unwrap_or(false);
        if !appended {
            self.log.borrow_mut().usable = false;
            return self.save(state);
        }
        Ok(())
    }

    fn append(&self, state: &State, counted: &Counted) -> Result<bool, Error> {
        let mut log = self.log.borrow_mut();
        let persisted = self.persisted.borrow();
        let Some(base) = persisted.as_deref() else {
            return Ok(false);
        };
        let bytes = serde_json::to_vec(state).map_err(|_| Error::State)?;
        if !log.usable
            || log.lines >= MAX_LOG_LINES
            || bytes.len() as u64 > policy::limits().max_local_bytes
        {
            return Ok(false);
        }
        let mut text = String::new();
        if !log.present {
            text.push_str(&log_header(base));
        }
        text.push_str(&serde_json::to_string(counted).map_err(|_| Error::State)?);
        text.push('\n');
        let path = self.dir.join(COUNT_LOG);
        match fs::symlink_metadata(&path) {
            Ok(_) => regular_private(&path)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(Error::State),
        }
        let mut options = OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        // Unsynced on purpose. A failed append falls back to the durable save.
        options
            .open(&path)
            .and_then(|mut file| file.write_all(text.as_bytes()))
            .map_err(|_| Error::State)?;
        #[cfg(test)]
        COUNT_APPENDS.with(|appends| appends.set(appends.get() + 1));
        log.present = true;
        log.lines += 1;
        log.recoverable = bytes;
        Ok(true)
    }

    fn remove_log(&self, durable: bool) -> Result<(), Error> {
        match fs::remove_file(self.dir.join(COUNT_LOG)) {
            Ok(()) =>
            {
                #[cfg(unix)]
                if durable {
                    File::open(&self.dir)
                        .and_then(|directory| directory.sync_all())
                        .map_err(|_| Error::State)?;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) if durable => return Err(Error::State),
            Err(_) => {}
        }
        let mut log = self.log.borrow_mut();
        log.present = false;
        log.lines = 0;
        log.usable = true;
        Ok(())
    }

    fn load_durable(&self, scope: &str) -> Result<State, Error> {
        let path = self.dir.join("state.json");
        match fs::symlink_metadata(&path) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(State::new(scope)),
            Err(_) => return Err(Error::State),
        }
        regular_private(&path)?;
        let mut bytes = Vec::new();
        File::open(path)
            .map_err(|_| Error::State)?
            .take(policy::limits().max_local_bytes + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| Error::State)?;
        if bytes.len() as u64 > policy::limits().max_local_bytes {
            return Err(Error::State);
        }
        let state: State = serde_json::from_slice(&bytes).map_err(|_| Error::State)?;
        if state.schema_version != 1 || state.scope != scope {
            return Err(Error::State);
        }
        *self.persisted.borrow_mut() = Some(bytes);
        Ok(state)
    }

    pub fn save(&self, state: &mut State) -> Result<(), Error> {
        state.bound()?;
        let bytes = serde_json::to_vec(state).map_err(|_| Error::State)?;
        // A vetoed or merely inspected invocation usually changes nothing.
        // Leaving identical files alone spares it the durable write.
        if std::mem::take(&mut self.log.borrow_mut().foreign) {
            self.remove_log(true)?;
        }
        let durable = self.persisted.borrow().as_deref() == Some(bytes.as_slice());
        if self.persisted.borrow().is_some() && bytes == self.log.borrow().recoverable {
            return Ok(());
        }
        if durable {
            // Back at the durable base, for example after a veto emptied a
            // queue that only the log held. The logged counts must not come
            // back after a power loss, so their removal is synced.
            self.remove_log(true)?;
            self.log.borrow_mut().recoverable = bytes;
            return Ok(());
        }
        let pending = self.dir.join("state.new");
        let mut file = open_private(&pending, true)?;
        file.write_all(&bytes).map_err(|_| Error::State)?;
        file.sync_all().map_err(|_| Error::State)?;
        drop(file);
        fs::rename(pending, self.dir.join("state.json")).map_err(|_| Error::State)?;
        #[cfg(unix)]
        File::open(&self.dir)
            .and_then(|d| d.sync_all())
            .map_err(|_| Error::State)?;
        #[cfg(test)]
        STATE_WRITES.with(|writes| writes.set(writes.get() + 1));
        // The new file already contains every logged count, and its changed
        // bytes void the old log even if this removal is lost.
        *self.persisted.borrow_mut() = Some(bytes.clone());
        self.log.borrow_mut().recoverable = bytes;
        self.remove_log(false)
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
