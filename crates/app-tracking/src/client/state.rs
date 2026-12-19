use super::{Client, Collection, Dimensions, Error, SystemInfo, hash};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const MAX_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Identity {
    pub id: String,
    pub token: String,
    pub consented_at: u64,
    #[serde(default)]
    pub last_accepted_at: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Row {
    pub day: u64,
    pub metric: String,
    pub collection: Collection,
    pub tool_version: String,
    pub dimensions: Dimensions,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system: Option<SystemInfo>,
    pub count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id_version: Option<u8>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Pending {
    pub id: String,
    pub body: String,
    pub sha256: String,
    pub collection: Collection,
    pub day: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Job {
    pub nonce: String,
    pub generation: u64,
    pub created: u64,
    pub batch: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct State {
    pub schema_version: u8,
    pub scope: String,
    pub opt_in: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_permission_prompt_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub online_services_v1: Option<super::OnlineServices>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<super::history::HistoryChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<super::profile::ProfileChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_v2: Option<super::profile::ProfileChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_usage: Option<super::public_usage::PublicUsageChoice>,
    #[serde(default)]
    pub opt_in_scope: Option<String>,
    pub disabled: bool,
    pub deleting: bool,
    pub identity: Option<Identity>,
    pub generation: u64,
    #[serde(default)]
    pub queue_epoch: u64,
    pub open: BTreeMap<String, Row>,
    pub batches: Vec<Pending>,
    pub job: Option<Job>,
    pub next_attempt: u64,
    pub failures: u32,
    pub dropped: u64,
}

impl State {
    fn validate(&mut self, client: &Client) -> Result<(), Error> {
        if self
            .last_permission_prompt_at
            .is_some_and(|at| at > 253402300799999)
        {
            return Err(Error::State);
        }
        if self.online_services_v1.is_some_and(|c| !c.valid()) {
            return Err(Error::State);
        }
        let hex = |s: &str| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        };
        if let Some(id) = &self.identity
            && (!hex(&id.id)
                || !hex(&id.token)
                || id.consented_at > 253402300799999
                || id.last_accepted_at > 253402300799999)
        {
            return Err(Error::State);
        }
        if self.history.as_ref().is_some_and(|h| {
            h.changed_at > 253402300799999
                || (h.enabled
                    && (self.identity.is_none()
                        || self.opt_in != Some(true)
                        || self.disabled
                        || self.deleting))
        }) {
            return Err(Error::State);
        }
        if self.public_usage.as_ref().is_some_and(|p| {
            p.revision.len() > 64
                || p.changed_at > 253402300799999
                || (p.enabled
                    && (self.identity.is_none()
                        || self.opt_in != Some(true)
                        || self.disabled
                        || self.deleting
                        || !self.history.as_ref().is_some_and(|h| h.enabled)))
        }) {
            return Err(Error::State);
        }
        if self.profile.as_ref().is_some_and(|choice| {
            choice.revision.is_empty()
                || choice.revision.len() > 64
                || choice.changed_at > 253402300799999
                || (choice.enabled
                    && (self.identity.is_none()
                        || self.opt_in != Some(true)
                        || self.disabled
                        || self.deleting
                        || choice.profile_id.as_ref().is_none_or(|id| !hex(id))))
                || (!choice.enabled && choice.profile_id.is_some())
        }) {
            return Err(Error::State);
        }
        if self.profile_v2.as_ref().is_some_and(|choice| {
            choice.revision.is_empty()
                || choice.revision.len() > 64
                || choice.changed_at > 253402300799999
                || (choice.enabled
                    && (self.identity.is_none()
                        || self.opt_in != Some(true)
                        || self.disabled
                        || self.deleting
                        || choice.profile_id.as_ref().is_none_or(|id| !hex(id))))
                || (!choice.enabled && choice.profile_id.is_some())
        }) {
            return Err(Error::State);
        }
        if self.opt_in_scope.as_ref().is_some_and(|scope| !hex(scope)) {
            return Err(Error::State);
        }
        let valid_row = |row: &Row| {
            client.metrics.get(&row.metric).is_some_and(|definition| {
                definition.collection == row.collection
                    && definition.valid(&row.dimensions)
                    && row.day <= 2932896
                    && (1..=1_000_000).contains(&row.count)
                    && row.tool_version.len() <= 128
                    && semver::Version::parse(&row.tool_version).is_ok()
                    && match (&row.project_id, row.project_id_version) {
                        (None, None) => true,
                        (Some(id), Some(1)) => {
                            definition.project && row.collection == Collection::OptIn && hex(id)
                        }
                        _ => false,
                    }
                    && match (&row.system, definition.system) {
                        (None, super::SystemContext::None) => true,
                        (Some(system), super::SystemContext::Full) => system.valid(),
                        (Some(system), super::SystemContext::Platform) => {
                            system.valid()
                                && system.os_version == "unknown"
                                && system.cpu_family == "unknown"
                                && system.linux.is_none()
                        }
                        _ => false,
                    }
            })
        };
        let mut invalid_keys = Vec::new();
        for (key, row) in &self.open {
            let mut one = row.clone();
            one.count = 1;
            let key_matches = serde_json::to_string(&one)
                .ok()
                .is_some_and(|expected| expected == *key);
            if !valid_row(row) || !key_matches {
                invalid_keys.push(key.clone());
            }
        }
        for key in invalid_keys {
            if let Some(row) = self.open.remove(&key)
                && (1..=1_000_000).contains(&row.count)
            {
                self.dropped = self.dropped.saturating_add(u64::from(row.count));
            }
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Payload {
            schema_version: u8,
            tool_id: String,
            batch_id: String,
            collection: Collection,
            mode: String,
            installation_id: Option<String>,
            consented_at: Option<u64>,
            rows: Vec<Row>,
        }
        for batch in &self.batches {
            let body: Payload = serde_json::from_str(&batch.body).map_err(|_| Error::State)?;
            if body.schema_version != 1
                || body.tool_id != client.tool
                || body.batch_id != batch.id
                || !hex(&batch.id)
                || body.collection != batch.collection
                || body.rows.is_empty()
                || body.rows.len() > 64
                || body
                    .rows
                    .iter()
                    .try_fold(0u64, |sum, row| sum.checked_add(u64::from(row.count)))
                    .is_none_or(|total| total > 10_000_000)
                || body.mode != if client.policy.ci { "ci" } else { "local" }
                || body
                    .rows
                    .iter()
                    .any(|row| !valid_row(row) || row.collection != batch.collection)
                || body.rows.iter().map(|row| row.day).min() != Some(batch.day)
                || (body.collection == Collection::OptOut
                    && (body.installation_id.is_some() || body.consented_at.is_some()))
                || (body.collection == Collection::OptIn
                    && self.identity.as_ref().is_none_or(|id| {
                        body.installation_id.as_deref() != Some(id.id.as_str())
                            || body.consented_at != Some(id.consented_at)
                    }))
                || encode(client, self, &batch.id, batch.collection, &body.rows)? != batch.body
            {
                return Err(Error::State);
            }
        }
        Ok(())
    }

    fn new(scope: String) -> Self {
        Self {
            schema_version: 1,
            scope,
            opt_in: None,
            last_permission_prompt_at: None,
            online_services_v1: None,
            history: None,
            profile: None,
            profile_v2: None,
            public_usage: None,
            opt_in_scope: None,
            disabled: false,
            deleting: false,
            identity: None,
            generation: 0,
            queue_epoch: 0,
            open: BTreeMap::new(),
            batches: vec![],
            job: None,
            next_attempt: 0,
            failures: 0,
            dropped: 0,
        }
    }
    pub fn withdraw_public_usage(&mut self) -> Result<(), Error> {
        if let Some(choice) = &mut self.public_usage
            && choice.enabled
        {
            choice.revision = super::PUBLIC_USAGE_CONSENT_REVISION.into();
            choice.enabled = false;
            choice.changed_at = super::now()?.max(choice.changed_at.saturating_add(1));
            choice.confirmed = false;
        }
        Ok(())
    }
    pub fn withdraw_history(&mut self) -> Result<(), Error> {
        self.withdraw_public_usage()?;
        if let Some(history) = &mut self.history
            && history.enabled
        {
            history.revision = super::history::HISTORY_CONSENT_REVISION.into();
            history.enabled = false;
            history.changed_at = super::now()?.max(history.changed_at.saturating_add(1));
            history.confirmed = false;
        }
        Ok(())
    }
    pub fn withdraw_profile(&mut self) -> Result<(), Error> {
        if let Some(choice) = &mut self.profile
            && choice.enabled
        {
            choice.revision = super::profile::PROFILE_CONSENT_REVISION.into();
            choice.enabled = false;
            choice.profile_id = None;
            choice.confirmed = false;
            choice.changed_at = super::now()?.max(choice.changed_at.saturating_add(1));
        }
        if let Some(choice) = &mut self.profile_v2
            && choice.enabled
        {
            choice.revision = super::profile::PROFILE_CONSENT_REVISION.into();
            choice.enabled = false;
            choice.profile_id = None;
            choice.confirmed = false;
            choice.changed_at = super::now()?.max(choice.changed_at.saturating_add(1));
        }
        Ok(())
    }
    pub fn clear(&mut self) {
        self.open.clear();
        self.batches.clear();
        self.job = None;
    }
    pub fn retain(&mut self, collection: Collection) {
        self.open.retain(|_, row| row.collection == collection);
        self.batches.retain(|batch| batch.collection == collection);
    }
    pub fn prune(&mut self, day: u64) {
        self.open
            .retain(|_, row| row.day <= day && day - row.day <= 6);
        self.batches
            .retain(|batch| batch.day <= day && day - batch.day <= 6);
    }
    pub fn close(&mut self, client: &Client) -> Result<(), Error> {
        // One bounded single-day batch per close; later attempts drain the remaining rows.
        if self.open.is_empty() || self.batches.len() >= 64 {
            return Ok(());
        }
        let collection = self.open.values().next().ok_or(Error::State)?.collection;
        let day = self
            .open
            .values()
            .filter(|r| r.collection == collection)
            .map(|r| r.day)
            .min()
            .ok_or(Error::State)?;
        let mut rows = Vec::new();
        let mut keys = Vec::new();
        let mut total: u64 = 0;
        let id = super::random()?;
        for (key, row) in self
            .open
            .iter()
            .filter(|(_, r)| r.collection == collection && r.day == day)
            .take(64)
        {
            if total.saturating_add(u64::from(row.count)) > 10_000_000 {
                break;
            }
            rows.push(row.clone());
            let body = encode(client, self, &id, collection, &rows)?;
            if body.len() > 60_000 {
                rows.pop();
                break;
            }
            total = total.saturating_add(u64::from(row.count));
            keys.push(key.clone());
        }
        if rows.is_empty() {
            return Err(Error::State);
        }
        let body = encode(client, self, &id, collection, &rows)?;
        self.batches.push(Pending {
            id,
            sha256: hash(body.as_bytes()),
            body,
            collection,
            day,
        });
        for key in keys {
            self.open.remove(&key);
        }
        self.queue_epoch = self.queue_epoch.saturating_add(1);
        Ok(())
    }
}

fn encode(
    client: &Client,
    state: &State,
    id: &str,
    collection: Collection,
    rows: &[Row],
) -> Result<String, Error> {
    let identity = if collection == Collection::OptIn {
        state.identity.as_ref()
    } else {
        None
    };
    let mut value = serde_json::json!({
        "schema_version": 1, "tool_id": client.tool, "batch_id": id,
        "collection": collection, "mode": if client.policy.ci { "ci" } else { "local" }, "rows": rows,
    });
    if let Some(identity) = identity {
        value["installation_id"] = identity.id.clone().into();
        value["consented_at"] = identity.consented_at.into();
    } else if collection == Collection::OptIn {
        return Err(Error::State);
    }
    value.sort_all_objects();
    serde_json::to_string(&value).map_err(|_| Error::State)
}

pub(super) struct Guard(File);
impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

/// Whether `uid` may be trusted not to tamper with a directory it owns: the
/// current user or root.
#[cfg(unix)]
fn trusted_owner(uid: u32, euid: u32) -> bool {
    uid == euid || uid == 0
}

/// Decide whether a non-symlink ancestor directory with `mode` and owner `uid`
/// lets only the current user or root replace the entries below it.
#[cfg(unix)]
fn ancestor_is_safe(mode: u32, uid: u32, euid: u32) -> bool {
    let trusted = trusted_owner(uid, euid);
    let sticky = mode & 0o1000 != 0;
    let world_writable = mode & 0o002 != 0;
    let group_writable = mode & 0o020 != 0;
    // A sticky shared directory such as `/tmp` protects entries from other
    // users only while its owner is trusted.
    if world_writable && !(sticky && trusted) {
        return false;
    }
    !group_writable || trusted
}

/// Check every directory that resolving the parent of `path` passes through,
/// following symlinks the way the kernel does.
///
/// Each directory must pass `ancestor_is_safe`. Each symlink on the way,
/// including links reached through another link's target, must belong to root
/// or the current user, so nobody else can repoint it. System links such as
/// macOS `/var` -> `private/var` and `/tmp` -> `private/tmp` qualify. Missing
/// components are skipped, since the caller creates them privately.
#[cfg(unix)]
pub(crate) fn check_parent_safety(path: &Path) -> Result<(), Error> {
    check_parent_safety_from(path, std::env::current_dir)
}

/// `check_parent_safety` with the current directory supplied for relative paths.
#[cfg(unix)]
fn check_parent_safety_from(
    path: &Path,
    current_dir: impl FnOnce() -> std::io::Result<PathBuf>,
) -> Result<(), Error> {
    use std::collections::VecDeque;
    use std::ffi::OsString;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::path::Component;
    const MAX_LINKS: usize = 40;

    let Some(parent) = path.parent() else {
        return Ok(());
    };
    // A bare relative name such as `cache` lives in the current directory.
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    let euid = rustix::process::geteuid().as_raw();
    let check_directory = |meta: &fs::Metadata| {
        if ancestor_is_safe(meta.permissions().mode(), meta.uid(), euid) {
            Ok(())
        } else {
            Err(Error::State)
        }
    };
    let root = Path::new("/");
    // `None` marks a step back to the root for an absolute target.
    let mut pending: VecDeque<Option<OsString>> = VecDeque::new();
    let push_front = |pending: &mut VecDeque<Option<OsString>>, path: &Path| {
        let mut parts = Vec::new();
        for component in path.components() {
            match component {
                Component::RootDir | Component::Prefix(_) => parts.push(None),
                Component::CurDir => {}
                Component::ParentDir => parts.push(Some(OsString::from(".."))),
                Component::Normal(name) => parts.push(Some(name.to_owned())),
            }
        }
        for part in parts.into_iter().rev() {
            pending.push_front(part);
        }
    };
    let mut resolved = if parent.is_absolute() {
        root.to_path_buf()
    } else {
        // `getcwd` already returns a resolved path.
        current_dir().map_err(|_| Error::State)?
    };
    for ancestor in resolved.ancestors() {
        check_directory(&fs::symlink_metadata(ancestor).map_err(|_| Error::State)?)?;
    }
    push_front(&mut pending, parent);
    let mut links = 0;
    while let Some(part) = pending.pop_front() {
        let Some(name) = part else {
            resolved = root.to_path_buf();
            continue;
        };
        if name == ".." {
            resolved.pop();
            continue;
        }
        let candidate = resolved.join(&name);
        let meta = match fs::symlink_metadata(&candidate) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Not created yet; the caller creates it privately. Keep
                // walking so a later `..` back into existing directories is
                // still checked.
                resolved = candidate;
                continue;
            }
            Err(_) => return Err(Error::State),
        };
        if meta.file_type().is_symlink() {
            links += 1;
            if links > MAX_LINKS || !trusted_owner(meta.uid(), euid) {
                return Err(Error::State);
            }
            let target = fs::read_link(&candidate).map_err(|_| Error::State)?;
            push_front(&mut pending, &target);
            continue;
        }
        if !meta.is_dir() {
            return Err(Error::State);
        }
        check_directory(&meta)?;
        resolved = candidate;
    }
    Ok(())
}

/// Reject anything but a regular, non-symlink file and, on Unix, a file that
/// is not owned by the current user or grants group/other permissions.
fn verify_private(meta: &fs::Metadata) -> Result<(), Error> {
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

/// Open a private file without following a final symlink or blocking on a
/// FIFO, and verify the opened file itself. Returns `Ok(None)` when the file
/// does not exist and `create` is false.
fn open_private(path: &Path, write: bool, create: bool) -> Result<Option<File>, Error> {
    match fs::symlink_metadata(path) {
        Ok(meta) => verify_private(&meta)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(Error::State),
    }
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(write)
        .create(write && create)
        .truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
        options.custom_flags(
            (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
        );
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !create => return Ok(None),
        Err(_) => return Err(Error::State),
    };
    verify_private(&file.metadata().map_err(|_| Error::State)?)?;
    Ok(Some(file))
}

pub(crate) fn private_file(path: &Path, create: bool) -> Result<File, Error> {
    open_private(path, true, create)?.ok_or(Error::State)
}

/// Open an existing private file read-only; `Ok(None)` when it does not exist.
pub(crate) fn read_private_file(path: &Path) -> Result<Option<File>, Error> {
    open_private(path, false, false)
}

#[cfg(all(test, unix))]
#[test]
fn bare_relative_names_are_checked_against_the_current_directory() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let open = dir.path().join("open");
    fs::create_dir(&open).unwrap();
    fs::set_permissions(&open, fs::Permissions::from_mode(0o777)).unwrap();
    let private = dir.path().join("private");
    fs::create_dir(&private).unwrap();
    let from = |cwd: &Path| {
        let cwd = cwd.to_path_buf();
        check_parent_safety_from(Path::new("cache"), move || Ok(cwd)).is_ok()
    };
    assert!(!from(&open));
    assert!(from(&private));
}

#[cfg(all(test, unix))]
#[test]
fn shared_ancestors_must_belong_to_root_or_the_current_user() {
    let me = 501;
    let other = 502;
    for (mode, owner, safe) in [
        (0o755, other, true),
        (0o1777, 0, true),
        (0o1777, me, true),
        (0o1777, other, false),
        (0o0777, 0, false),
        (0o0777, me, false),
        (0o775, me, true),
        (0o775, 0, true),
        (0o775, other, false),
        (0o1775, other, false),
    ] {
        assert_eq!(
            ancestor_is_safe(mode, owner, me),
            safe,
            "{mode:o} owned by {owner}"
        );
    }
}

pub(super) fn lock(path: &Path) -> Result<Guard, Error> {
    let file = private_file(path, true)?;
    match file.try_lock() {
        Ok(()) => Ok(Guard(file)),
        Err(TryLockError::WouldBlock) => Err(Error::Busy),
        Err(_) => Err(Error::State),
    }
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PermissionReminder {
    pub at: u64,
    pub step: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct QueueFile {
    schema_version: u8,
    scope: String,
    generation: u64,
    #[serde(default)]
    queue_epoch: u64,
    #[serde(default)]
    opt_in_scope: Option<String>,
    open: BTreeMap<String, Row>,
    #[serde(default)]
    dropped: u64,
}

#[derive(Serialize)]
struct QueueFileRef<'a> {
    schema_version: u8,
    scope: &'a str,
    generation: u64,
    queue_epoch: u64,
    opt_in_scope: &'a Option<String>,
    open: &'a BTreeMap<String, Row>,
    dropped: u64,
}

pub(super) struct Store {
    _lock: Guard,
    directory: PathBuf,
    /// Durable portion of `state.json` (with empty `open` and `durable_dropped`)
    /// as last read or written. `None` while `state.json` does not exist.
    persisted_state: Option<Vec<u8>>,
    /// Exact `queue.json` bytes last read or written (or initial embedded-open
    /// baseline when inspecting an older `state.json` without rewriting).
    persisted_queue: Option<Vec<u8>>,
    /// Portion of `state.dropped` persisted durably in `state.json`.
    durable_dropped: u64,
    /// True when the loaded `state.json` had non-empty `open` rows from an
    /// earlier client version.
    state_had_embedded_open: bool,
    /// True when `queue.json` exists on disk (even if stale or truncated).
    queue_file_present: bool,
    pub state: State,
}

#[cfg(test)]
thread_local! {
    /// Durable writes of `state.json` made by the current test thread.
    pub(super) static STATE_WRITES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn serialize_durable(state: &mut State, durable_dropped: u64) -> Result<Vec<u8>, Error> {
    let saved_open = std::mem::take(&mut state.open);
    let saved_dropped = state.dropped;
    state.dropped = durable_dropped;
    let result = serde_json::to_vec(state).map_err(|_| Error::State);
    state.open = saved_open;
    state.dropped = saved_dropped;
    result
}

impl Store {
    pub fn open(client: &Client, create: bool) -> Result<Option<Self>, Error> {
        let directory = &client.directory;
        #[cfg(unix)]
        check_parent_safety(directory)?;
        match fs::symlink_metadata(directory) {
            Ok(meta) => {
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
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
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
                builder.create(directory).map_err(|_| Error::State)?;
            }
            Err(_) => return Err(Error::State),
        }
        let guard = lock(&directory.join("state.lock"))?;
        let path = directory.join("state.json");
        let mut persisted_state = None;
        let mut state_had_embedded_open = false;
        let mut state = match fs::symlink_metadata(&path) {
            Ok(_) => {
                let mut bytes = Vec::new();
                private_file(&path, false)?
                    .take(MAX_BYTES + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| Error::State)?;
                if bytes.len() as u64 > MAX_BYTES {
                    return Err(Error::State);
                }
                let mut state =
                    serde_json::from_slice::<State>(&bytes).map_err(|_| Error::State)?;
                state_had_embedded_open = !state.open.is_empty();
                let loaded_dropped = state.dropped;
                let durable = serialize_durable(&mut state, loaded_dropped)?;
                persisted_state = Some(durable);
                state
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => State::new(client.scope()),
            Err(_) => return Err(Error::State),
        };
        let durable_dropped = state.dropped;

        // Overlay disposable open counts from `queue.json` when it matches the
        // current authority generation, queue epoch, and opt-in scope.
        let queue_path = directory.join("queue.json");
        let mut queue_file_present = false;
        let mut persisted_queue = None;
        match fs::symlink_metadata(&queue_path) {
            Ok(_) => {
                queue_file_present = true;
                let mut qbytes = Vec::new();
                private_file(&queue_path, false)?
                    .take(MAX_BYTES + 1)
                    .read_to_end(&mut qbytes)
                    .map_err(|_| Error::State)?;
                if qbytes.len() as u64 <= MAX_BYTES
                    && let Ok(queue) = serde_json::from_slice::<QueueFile>(&qbytes)
                    && queue.schema_version == 1
                    && queue.scope == state.scope
                    && queue.generation == state.generation
                    && queue.queue_epoch == state.queue_epoch
                    && queue.opt_in_scope == state.opt_in_scope
                    && queue.open.len() <= 4096
                {
                    state.open = queue.open;
                    state.dropped = durable_dropped.saturating_add(queue.dropped);
                    persisted_queue = Some(qbytes);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(Error::State),
        }

        if state_had_embedded_open && persisted_queue.is_none() && !state.open.is_empty() {
            // Avoid rewriting on pure inspection of an upgraded pre-split state file.
            persisted_queue = serde_json::to_vec(&QueueFileRef {
                schema_version: 1,
                scope: &state.scope,
                generation: state.generation,
                queue_epoch: state.queue_epoch,
                opt_in_scope: &state.opt_in_scope,
                open: &state.open,
                dropped: 0,
            })
            .ok();
        }

        if state.schema_version != 1
            || state.scope != client.scope()
            || state.open.len() > 4096
            || state.batches.len() > 64
            || (state.opt_in == Some(true) && state.identity.is_none())
            || state
                .batches
                .iter()
                .any(|b| b.body.len() > 60_000 || hash(b.body.as_bytes()) != b.sha256)
        {
            return Err(Error::State);
        }
        // A changed disclosure cannot submit old optional batches or become
        // unusable because an earlier metric no longer exists in the catalog.
        if state.opt_in_scope.as_ref() != Some(&client.opt_in_scope) {
            state.retain(Collection::OptOut);
        }
        state.validate(client)?;
        Ok(Some(Self {
            _lock: guard,
            directory: directory.clone(),
            persisted_state,
            persisted_queue,
            durable_dropped,
            state_had_embedded_open,
            queue_file_present,
            state,
        }))
    }

    /// Open private state for privacy-protective controls (`set_disabled(true)`,
    /// `delete()`, `set_opt_in(false)`). Enforces all filesystem safety and lock
    /// invariants, but recovers from unreadable/unknown-schema JSON content by
    /// keeping only a valid matching-scope identity and bumped generation so
    /// users can always opt out or request deletion.
    pub fn open_for_privacy_control(client: &Client) -> Result<Self, Error> {
        match Self::open(client, true) {
            Ok(Some(store)) => return Ok(store),
            Err(Error::Busy) => return Err(Error::Busy),
            Ok(None) | Err(_) => {}
        }
        let directory = &client.directory;
        #[cfg(unix)]
        check_parent_safety(directory)?;
        match fs::symlink_metadata(directory) {
            Ok(meta) => {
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
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut builder = fs::DirBuilder::new();
                builder.recursive(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    builder.mode(0o700);
                }
                builder.create(directory).map_err(|_| Error::State)?;
            }
            Err(_) => return Err(Error::State),
        }
        let guard = lock(&directory.join("state.lock"))?;
        let queue_file_present = fs::symlink_metadata(directory.join("queue.json")).is_ok();
        let path = directory.join("state.json");
        let bytes = match fs::symlink_metadata(&path) {
            Ok(_) => {
                let mut bytes = Vec::new();
                private_file(&path, false)?
                    .take(MAX_BYTES + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| Error::State)?;
                if bytes.len() as u64 > MAX_BYTES {
                    return Err(Error::State);
                }
                Some(bytes)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err(Error::State),
        };
        // Strict validation failed: salvage only a valid matching-scope identity
        // and bumped generation so opt-out and remote deletion remain possible.
        let mut recovered = State::new(client.scope());
        if let Some(bytes) = bytes
            && let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes)
        {
            if let Some(gen_value) = value.get("generation").and_then(serde_json::Value::as_u64) {
                recovered.generation = gen_value.saturating_add(1);
            }
            if value.get("scope").and_then(serde_json::Value::as_str)
                == Some(client.scope().as_str())
                && let Some(id_val) = value.get("identity")
                && let Ok(identity) = serde_json::from_value::<Identity>(id_val.clone())
            {
                let hex = |s: &str| {
                    s.len() == 64
                        && s.bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                };
                if hex(&identity.id)
                    && hex(&identity.token)
                    && identity.consented_at <= 253402300799999
                    && identity.last_accepted_at <= 253402300799999
                {
                    recovered.identity = Some(identity);
                }
            }
        }
        Ok(Self {
            _lock: guard,
            directory: directory.clone(),
            persisted_state: None,
            persisted_queue: None,
            durable_dropped: 0,
            state_had_embedded_open: false,
            queue_file_present,
            state: recovered,
        })
    }

    pub fn network_guard(&self) -> Result<Guard, Error> {
        lock(&self.directory.join("network.lock"))
    }

    pub fn permission_reminder(&self) -> Result<Option<PermissionReminder>, Error> {
        let path = self.directory.join("permission-reminder.json");
        match fs::symlink_metadata(&path) {
            Ok(_) => {
                let mut bytes = Vec::new();
                private_file(&path, false)?
                    .take(257)
                    .read_to_end(&mut bytes)
                    .map_err(|_| Error::State)?;
                if bytes.len() > 256 {
                    return Err(Error::State);
                }
                let reminder: PermissionReminder =
                    serde_json::from_slice(&bytes).map_err(|_| Error::State)?;
                if reminder.at > 253402300799999 {
                    return Err(Error::State);
                }
                Ok(Some(reminder))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(Error::State),
        }
    }

    pub fn save_permission_reminder(&self, reminder: PermissionReminder) -> Result<(), Error> {
        let bytes = serde_json::to_vec(&reminder).map_err(|_| Error::State)?;
        self.write_file("permission-reminder.json", &bytes)
    }

    pub fn save(&mut self) -> Result<(), Error> {
        // Bound open rows so the queue file and any combined state remain <= MAX_BYTES.
        let mut durable_dropped = self.durable_dropped.min(self.state.dropped);
        let mut queue_bytes = loop {
            let queue_dropped = self.state.dropped.saturating_sub(durable_dropped);
            let bytes = serde_json::to_vec(&QueueFileRef {
                schema_version: 1,
                scope: &self.state.scope,
                generation: self.state.generation,
                queue_epoch: self.state.queue_epoch,
                opt_in_scope: &self.state.opt_in_scope,
                open: &self.state.open,
                dropped: queue_dropped,
            })
            .map_err(|_| Error::State)?;
            if bytes.len() as u64 <= MAX_BYTES {
                break bytes;
            }
            let Some((_, row)) = self.state.open.pop_first() else {
                return Err(Error::State);
            };
            self.state.dropped = self.state.dropped.saturating_add(u64::from(row.count));
        };

        let durable_bytes = serialize_durable(&mut self.state, durable_dropped)?;
        if durable_bytes.len() as u64 > MAX_BYTES {
            return Err(Error::State);
        }

        let need_durable_save = match &self.persisted_state {
            None => {
                let empty = serde_json::to_vec(&State::new(self.state.scope.clone()))
                    .map_err(|_| Error::State)?;
                durable_bytes != empty || !self.state.open.is_empty() || self.state.dropped > 0
            }
            Some(persisted) => {
                persisted.as_slice() != durable_bytes.as_slice()
                    || (self.state_had_embedded_open && self.state.open.is_empty())
            }
        };

        if need_durable_save {
            durable_dropped = self.state.dropped;
            let folded_bytes = serialize_durable(&mut self.state, durable_dropped)?;
            if folded_bytes.len() as u64 > MAX_BYTES {
                return Err(Error::State);
            }
            self.write_file("state.json", &folded_bytes)?;
            #[cfg(test)]
            STATE_WRITES.with(|writes| writes.set(writes.get() + 1));
            self.durable_dropped = durable_dropped;
            self.persisted_state = Some(folded_bytes);
            self.state_had_embedded_open = false;
            // Recompute queue bytes now that `dropped` was folded into `state.json`.
            queue_bytes = serde_json::to_vec(&QueueFileRef {
                schema_version: 1,
                scope: &self.state.scope,
                generation: self.state.generation,
                queue_epoch: self.state.queue_epoch,
                opt_in_scope: &self.state.opt_in_scope,
                open: &self.state.open,
                dropped: 0,
            })
            .map_err(|_| Error::State)?;
        }

        let queue_dropped = self.state.dropped.saturating_sub(self.durable_dropped);
        if self.state.open.is_empty() && queue_dropped == 0 {
            if self.queue_file_present {
                let target = self.directory.join("queue.json");
                if fs::symlink_metadata(&target).is_ok() {
                    drop(private_file(&target, false)?);
                    fs::remove_file(&target).map_err(|_| Error::State)?;
                    if !need_durable_save {
                        // A veto or expiry cleared a queue-only backlog without
                        // changing `state.json`; sync the directory once so the
                        // removal survives a power loss.
                        #[cfg(unix)]
                        File::open(&self.directory)
                            .and_then(|f| f.sync_all())
                            .map_err(|_| Error::State)?;
                    }
                }
                self.queue_file_present = false;
                self.persisted_queue = None;
            }
        } else if self.persisted_queue.as_deref() != Some(queue_bytes.as_slice()) {
            self.write_file_unsynced("queue.json", &queue_bytes)?;
            self.queue_file_present = true;
            self.persisted_queue = Some(queue_bytes);
        }
        Ok(())
    }

    fn write_file(&self, name: &str, bytes: &[u8]) -> Result<(), Error> {
        let target = self.directory.join(name);
        // Validate the existing target, including a dangling symlink.
        if fs::symlink_metadata(&target).is_ok() {
            drop(private_file(&target, false)?);
        }
        let mut temporary =
            tempfile::NamedTempFile::new_in(&self.directory).map_err(|_| Error::State)?;
        temporary.write_all(bytes).map_err(|_| Error::State)?;
        temporary.as_file().sync_all().map_err(|_| Error::State)?;
        temporary.persist(target).map_err(|_| Error::State)?;
        #[cfg(unix)]
        File::open(&self.directory)
            .and_then(|f| f.sync_all())
            .map_err(|_| Error::State)?;
        Ok(())
    }

    fn write_file_unsynced(&self, name: &str, bytes: &[u8]) -> Result<(), Error> {
        let target = self.directory.join(name);
        // Validate the existing target, including a dangling symlink.
        if fs::symlink_metadata(&target).is_ok() {
            drop(private_file(&target, false)?);
        }
        let mut temporary =
            tempfile::NamedTempFile::new_in(&self.directory).map_err(|_| Error::State)?;
        temporary.write_all(bytes).map_err(|_| Error::State)?;
        temporary.persist(target).map_err(|_| Error::State)?;
        Ok(())
    }
}
