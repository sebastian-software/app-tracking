use std::fs::{self, File, TryLockError};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use crate::{Error, HOUR, RETRY_BASE, wire::Release};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct State {
    pub schema_version: u32,
    pub resource: String,
    pub next_check: u64,
    pub failures: u32,
    pub release: Option<Release>,
    pub etag: Option<String>,
    pub noticed_version: Option<String>,
    pub noticed_at: u64,
}

impl State {
    fn empty(resource: &str) -> Self {
        Self {
            schema_version: 1,
            resource: resource.into(),
            next_check: 0,
            failures: 0,
            release: None,
            etag: None,
            noticed_version: None,
            noticed_at: 0,
        }
    }

    pub fn defer(&mut self, now: u64) {
        self.failures = self.failures.saturating_add(1).min(5);
        let delay = (RETRY_BASE << (self.failures - 1)).min(HOUR);
        self.next_check = now.saturating_add(delay);
    }
}

pub(crate) struct Store {
    // Keep a stable inode for the lifetime of every check. Never delete the lock.
    lock: File,
    path: PathBuf,
}

impl Drop for Store {
    fn drop(&mut self) {
        // Explicitly release the flock so a concurrently forked subprocess
        // inheriting a duplicate descriptor cannot keep the lock held after drop.
        let _ = self.lock.unlock();
    }
}

impl Store {
    pub fn claim(dir: &Path, name: &str) -> Result<Option<Self>, Error> {
        let dir = &normalize(dir)?;
        prepare_directory(dir)?;
        let lock_path = dir.join(format!("{name}.lock"));
        #[cfg(unix)]
        restrict_legacy_lock(&lock_path)?;
        let lock = crate::client::private_file(&lock_path, true).map_err(|_| Error::Cache)?;
        match lock.try_lock() {
            Ok(()) => Ok(Some(Self {
                lock,
                path: dir.join(format!("{name}.json")),
            })),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(_)) => Err(Error::Cache),
        }
    }

    /// Load the cached state. A missing, corrupt, or foreign entry starts
    /// fresh; an entry that is not a private regular file is an error.
    pub fn load(&self, resource: &str, now: u64) -> Result<State, Error> {
        let file = crate::client::read_private_file(&self.path).map_err(|_| Error::Cache)?;
        let read = |file: File| -> Option<State> {
            let mut bytes = Vec::new();
            file.take(65_537).read_to_end(&mut bytes).ok()?;
            if bytes.len() > 65_536 {
                return None;
            }
            let state: State = serde_json::from_slice(&bytes).ok()?;
            (state.schema_version == 1 && state.resource == resource).then_some(state)
        };
        let mut state = file
            .and_then(read)
            .unwrap_or_else(|| State::empty(resource));
        if state.next_check > now.saturating_add(HOUR + 1) {
            state.next_check = 0;
        }
        if state.noticed_at > now {
            state.noticed_at = 0;
        }
        // Do not send cache-supplied header data unless it is a bounded opaque validator.
        if !state.etag.as_deref().is_none_or(crate::wire::valid_etag) {
            state.etag = None;
        }
        Ok(state)
    }

    pub fn save(&self, state: &State) -> Result<(), Error> {
        let parent = self.path.parent().ok_or(Error::Cache)?;
        let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|_| Error::Cache)?;
        serde_json::to_writer(&mut temp, state).map_err(|_| Error::Cache)?;
        temp.flush().map_err(|_| Error::Cache)?;
        temp.as_file().sync_all().map_err(|_| Error::Cache)?;
        temp.persist(&self.path).map_err(|_| Error::Cache)?;
        #[cfg(unix)]
        File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|_| Error::Cache)?;
        Ok(())
    }
}

/// Drop trailing separators and `.` components, which would make `lstat`
/// follow a symlinked cache directory, and refuse a path that ends in `..`.
/// A bare `.` stays usable: the current directory is never a symlink itself.
fn normalize(dir: &Path) -> Result<PathBuf, Error> {
    use std::path::Component;
    let normalized: PathBuf = dir.components().collect();
    match normalized.components().next_back() {
        Some(Component::Normal(_) | Component::CurDir) => Ok(normalized),
        _ => Err(Error::Cache),
    }
}

/// Create the cache directory with mode 0700, or accept an existing one that
/// is a real directory owned by the current user and not world-writable.
///
/// The directory is the host's cache root, so an existing one is not narrowed.
/// Group write access is tolerated, as for current-user ancestors in
/// `check_parent_safety`, because user-private-group systems create cache
/// directories with umask 002. Every entry is verified separately.
fn prepare_directory(dir: &Path) -> Result<(), Error> {
    #[cfg(unix)]
    crate::client::check_parent_safety(dir).map_err(|_| Error::Cache)?;
    match fs::symlink_metadata(dir) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(dir).map_err(|_| Error::Cache)?;
        }
        Err(_) => return Err(Error::Cache),
    }
    let meta = fs::symlink_metadata(dir).map_err(|_| Error::Cache)?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err(Error::Cache);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if meta.uid() != rustix::process::geteuid().as_raw()
            || meta.permissions().mode() & 0o002 != 0
        {
            return Err(Error::Cache);
        }
    }
    Ok(())
}

/// Earlier releases created the lock with the default umask. Remove
/// group/other permissions from such a lock when the current user owns it, so
/// the private-file checks accept it instead of disabling update checks.
#[cfg(unix)]
fn restrict_legacy_lock(path: &Path) -> Result<(), Error> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(Error::Cache),
    };
    let euid = rustix::process::geteuid().as_raw();
    let regular_owned = |meta: &fs::Metadata| {
        meta.is_file() && !meta.file_type().is_symlink() && meta.uid() == euid
    };
    if !regular_owned(&meta) {
        return Err(Error::Cache);
    }
    if meta.permissions().mode() & 0o077 == 0 {
        return Ok(());
    }
    // A hard link would extend the permission change to another file.
    if meta.nlink() != 1 {
        return Err(Error::Cache);
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(path)
        .map_err(|_| Error::Cache)?;
    let opened = file.metadata().map_err(|_| Error::Cache)?;
    if !regular_owned(&opened)
        || opened.nlink() != 1
        || opened.dev() != meta.dev()
        || opened.ino() != meta.ino()
    {
        return Err(Error::Cache);
    }
    file.set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|_| Error::Cache)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_paths_are_normalized_without_losing_the_current_directory() {
        assert_eq!(normalize(Path::new(".")).unwrap(), Path::new("."));
        assert_eq!(normalize(Path::new("./")).unwrap(), Path::new("."));
        assert_eq!(normalize(Path::new("a/b/.")).unwrap(), Path::new("a/b"));
        assert_eq!(normalize(Path::new("a/b/")).unwrap(), Path::new("a/b"));
        assert!(normalize(Path::new("a/..")).is_err());
    }

    #[test]
    fn completed_cache_lock_ownership_ends_even_if_a_descriptor_was_duplicated() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::claim(dir.path(), "dalo.npm.stable")
            .unwrap()
            .unwrap();
        let duplicated = store.lock.try_clone().unwrap();
        drop(store);
        assert!(
            Store::claim(dir.path(), "dalo.npm.stable")
                .unwrap()
                .is_some()
        );
        drop(duplicated);
    }
}
