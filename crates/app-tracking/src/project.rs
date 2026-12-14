//! Consent-gated, local project identity. Normalization is pure. The optional
//! [`git_origin`] helper reads Git configuration for a host-selected checkout.
//! On Unix it reads the checkout's own configuration files; on Windows it asks
//! the installed Git.
//!
//! Supply context lazily, after resolving the effective reporting policy.
//! Unknown identity is `None`.
//!
//! ```
//! use app_tracking::project::{identify, Origin, RepositoryContext};
//!
//! let collection_allowed = false; // Resolve the host's complete consent policy.
//! let project = identify(collection_allowed, || RepositoryContext {
//!     origin: Origin::Present("git@github.com:example-org/example-project.git".into()),
//!     package_json: None,
//! });
//! assert!(project.is_none());
//! ```

use std::fmt;
use std::fs::{self, File};
use std::io::{self, Read};
#[cfg(not(unix))]
use std::io::{Seek, SeekFrom};
use std::path::{Path, PathBuf};
#[cfg(not(unix))]
use std::process::{Command, Stdio};
#[cfg(not(unix))]
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

#[cfg(any(unix, test))]
mod git_config;

/// The wire normalization version. Canonical bytes are specified in the
/// repository's `docs/project-identity.md` and published JSON fixtures.
pub const NORMALIZATION_VERSION: u8 = 1;
const MAX_URL_BYTES: usize = 8_192;
const MAX_PACKAGE_BYTES: usize = 1_048_576;
#[cfg(not(unix))]
const GIT_ORIGIN_BUDGET: Duration = Duration::from_millis(200);

/// Read one raw local Git origin for a host-selected checkout directory.
/// Call inside the consent-gated project callback. Git URL rewrites and config
/// includes are not applied. Respects `extensions.worktreeConfig`; ambiguous
/// origins, invalid configuration, and failed lookups return
/// [`Origin::Unavailable`].
///
/// On Unix this reads the repository's own `config` (and `config.worktree`)
/// without starting a process. A checkout, Git directory, or configuration
/// file that the current user does not own, a symlinked or special
/// configuration file, and anything Git would not parse are unavailable. On
/// Windows the installed Git answers within a 200 ms budget.
pub fn git_origin(directory: &Path) -> Origin {
    #[cfg(unix)]
    let origin = fs::canonicalize(directory)
        .ok()
        .filter(|directory| directory.is_dir())
        .and_then(|directory| match find_git_root(&directory) {
            Ok(Some(root)) => git_config::origin(&root),
            // Outside a checkout Git cannot answer either.
            Ok(None) | Err(()) => None,
        });
    #[cfg(not(unix))]
    let origin = read_git_origin(directory, Instant::now() + GIT_ORIGIN_BUDGET);
    origin.unwrap_or(Origin::Unavailable)
}

/// Walk ancestor directories for `.git` and read one worktree-safe raw origin.
/// Returns [`Origin::Absent`] when no ancestor contains `.git` or when the
/// checkout has no configured `remote.origin.url`, and [`Origin::Unavailable`]
/// on I/O errors, timeouts, or ambiguous/multi-valued origin configuration.
pub fn git_origin_from_dir(directory: &Path) -> Origin {
    match find_git_root(directory) {
        Ok(Some(root)) => git_origin(&root),
        Ok(None) => Origin::Absent,
        Err(()) => Origin::Unavailable,
    }
}

/// Discover Git origin and bounded `package.json` fallback for `directory`.
/// Call inside the consent-gated project callback. `package.json` is inspected
/// only when Git origin is confirmed [`Origin::Absent`], bounded to 1 MiB, and
/// opened without following symlinks or blocking on special files.
pub fn discover_repository_context(directory: &Path) -> RepositoryContext {
    let git_root = match find_git_root(directory) {
        Ok(root) => root,
        Err(()) => {
            return RepositoryContext {
                origin: Origin::Unavailable,
                package_json: None,
            };
        }
    };
    let origin = match &git_root {
        Some(root) => git_origin(root),
        None => Origin::Absent,
    };
    let package_json = if matches!(origin, Origin::Absent) {
        find_package_json(directory, git_root.as_deref())
    } else {
        None
    };
    RepositoryContext {
        origin,
        package_json,
    }
}

fn find_git_root(directory: &Path) -> Result<Option<PathBuf>, ()> {
    for ancestor in directory.ancestors() {
        match fs::symlink_metadata(ancestor.join(".git")) {
            Ok(_) => return Ok(Some(ancestor.to_path_buf())),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err(()),
        }
        // A nested bare repository is its own boundary.
        match fs::symlink_metadata(ancestor.join("HEAD")) {
            Ok(_) if ancestor.join("objects").is_dir() && ancestor.join("refs").is_dir() => {
                return Ok(Some(ancestor.to_path_buf()));
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err(()),
        }
    }
    Ok(None)
}

fn find_package_json(directory: &Path, stop_at: Option<&Path>) -> Option<String> {
    for ancestor in directory.ancestors() {
        let candidate = ancestor.join("package.json");
        match fs::symlink_metadata(&candidate) {
            Ok(meta) => {
                if !meta.file_type().is_symlink() && meta.is_file() {
                    return read_bounded_package_json(&candidate);
                }
                return None;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
        if stop_at.is_some_and(|root| ancestor == root) {
            break;
        }
    }
    None
}

fn read_bounded_package_json(path: &Path) -> Option<String> {
    #[cfg(unix)]
    let file = {
        use rustix::fs::{Mode, OFlags};
        let fd = rustix::fs::open(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .ok()?;
        File::from(fd)
    };
    #[cfg(not(unix))]
    let file = {
        let meta = fs::symlink_metadata(path).ok()?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return None;
        }
        File::open(path).ok()?
    };
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_PACKAGE_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take((MAX_PACKAGE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_PACKAGE_BYTES {
        return None;
    }
    String::from_utf8(bytes).ok()
}

#[cfg(not(unix))]
fn run_git_config(
    directory: &Path,
    args: &[&str],
    deadline: Instant,
) -> Option<(std::process::ExitStatus, Vec<u8>, u64)> {
    let mut output = tempfile::tempfile().ok()?;
    let stderr = tempfile::tempfile().ok()?;
    // Git never starts inside the inspected repository: a program planted there
    // must not shadow Git through a relative PATH entry. `-C` selects the
    // repository instead. Windows already excludes the working directory from
    // Rust's program search, so the host's directory is kept there.
    let directory = std::path::absolute(directory).ok()?;
    let mut command = Command::new("git");
    command.arg("-C").arg(&directory).args(args);
    #[cfg(unix)]
    command.current_dir("/");
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::from(output.try_clone().ok()?))
        .stderr(Stdio::from(stderr.try_clone().ok()?));
    for key in [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_CONFIG",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
    ] {
        command.env_remove(key);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().ok()?;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(1));
            }
            _ => {
                #[cfg(unix)]
                if let Ok(pid) = i32::try_from(child.id())
                    && let Some(group) = rustix::process::Pid::from_raw(pid)
                {
                    let _ =
                        rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
                }
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let length = output.metadata().ok()?.len();
    let stderr_len = stderr.metadata().ok()?.len();
    if length > (MAX_URL_BYTES + 1) as u64 {
        return None;
    }
    output.seek(SeekFrom::Start(0)).ok()?;
    let mut bytes = Vec::new();
    output
        .take((MAX_URL_BYTES + 2) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_URL_BYTES + 1 {
        return None;
    }
    Some((status, bytes, stderr_len))
}

#[cfg(not(unix))]
fn read_origin_scope(directory: &Path, scope_flag: &str, deadline: Instant) -> Option<Origin> {
    let (status, bytes, stderr_len) = run_git_config(
        directory,
        &[
            "config",
            scope_flag,
            "--no-includes",
            "--null",
            "--get-all",
            "remote.origin.url",
        ],
        deadline,
    )?;
    if status.code() == Some(1) && bytes.is_empty() && stderr_len == 0 {
        return Some(Origin::Absent);
    }
    if !status.success() {
        return None;
    }
    let raw = bytes.strip_suffix(&[0])?;
    if raw.is_empty() || raw.len() > MAX_URL_BYTES || raw.contains(&0) {
        return None;
    }
    Some(Origin::Present(std::str::from_utf8(raw).ok()?.to_owned()))
}

#[cfg(not(unix))]
fn worktree_config_enabled(directory: &Path, deadline: Instant) -> Option<bool> {
    let (status, bytes, stderr_len) = run_git_config(
        directory,
        &[
            "config",
            "--local",
            "--no-includes",
            "--bool",
            "--get",
            "extensions.worktreeConfig",
        ],
        deadline,
    )?;
    if status.code() == Some(1) && bytes.is_empty() && stderr_len == 0 {
        return Some(false);
    }
    if !status.success() {
        return None;
    }
    match std::str::from_utf8(&bytes).ok()?.trim() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

#[cfg(not(unix))]
fn read_git_origin(directory: &Path, deadline: Instant) -> Option<Origin> {
    let worktree_enabled = worktree_config_enabled(directory, deadline)?;
    let local = read_origin_scope(directory, "--local", deadline)?;
    if !worktree_enabled {
        return Some(local);
    }
    combine(local, read_origin_scope(directory, "--worktree", deadline)?)
}

/// One origin from the shared and the per-worktree configuration. Two
/// different origins are ambiguous.
fn combine(local: Origin, worktree: Origin) -> Option<Origin> {
    match (local, worktree) {
        (Origin::Absent, Origin::Absent) => Some(Origin::Absent),
        (Origin::Present(url), Origin::Absent) | (Origin::Absent, Origin::Present(url)) => {
            Some(Origin::Present(url))
        }
        (Origin::Present(local_url), Origin::Present(worktree_url))
            if local_url == worktree_url =>
        {
            Some(Origin::Present(worktree_url))
        }
        _ => None,
    }
}

/// Result of the host's Git-origin lookup. Lookup failure or multiple origins
/// must be `Unavailable`, never `Absent`; package fallback is allowed only for
/// a confirmed absence. Debug output deliberately hides the raw origin.
#[derive(Clone)]
pub enum Origin {
    /// The checkout has no origin, or this is not a Git checkout.
    Absent,
    /// Exactly one configured origin, without applying Git URL rewrite rules.
    Present(String),
    /// The host could not determine an unambiguous origin.
    Unavailable,
}

impl fmt::Debug for Origin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Absent => "Absent",
            Self::Present(_) => "Present([redacted])",
            Self::Unavailable => "Unavailable",
        })
    }
}

/// Owned host context, discovered inside the consent-gated closure. Use the
/// package associated with the command, not an arbitrary dependency.
/// `repository.directory` does not divide a monorepo.
/// Debug output never includes metadata, credentials, URLs, or local paths.
#[derive(Clone)]
pub struct RepositoryContext {
    pub origin: Origin,
    /// Complete package.json text, used only when origin is confirmed absent.
    pub package_json: Option<String>,
}

impl fmt::Debug for RepositoryContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RepositoryContext")
            .field("origin", &self.origin)
            .field(
                "package_json",
                &self.package_json.as_ref().map(|_| "[redacted]"),
            )
            .finish()
    }
}

/// A known project: SHA-256 of canonical UTF-8 bytes, without a salt, tool ID,
/// newline, or installation identifier. Original metadata is not retained.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectIdentity {
    hash: String,
}

impl ProjectIdentity {
    /// Lowercase 64-character hexadecimal wire `project_id`.
    pub fn hash(&self) -> &str {
        &self.hash
    }

    /// Wire `project_id_version`; versions are not implicitly comparable.
    pub fn normalization_version(&self) -> u8 {
        NORMALIZATION_VERSION
    }
}

/// Invoke context discovery only if the host's effective collection policy
/// permits it, then return a known identity or `None` for unknown/global context.
///
/// `collection_allowed` must include explicit consent, CI policy, withdrawal, and
/// invocation-level suppression. Offline mode may still permit local collection;
/// pass collection permission, not upload permission. This is not a consent
/// store or an upload API.
/// The closure is never called when false. Keep metadata discovery inside it;
/// do not log raw context or errors in the host adapter. All parsing failures
/// become unknown without diagnostics or a directory-name fallback.
pub fn identify(
    collection_allowed: bool,
    context: impl FnOnce() -> RepositoryContext,
) -> Option<ProjectIdentity> {
    if !collection_allowed {
        return None;
    }
    let context = context();
    let canonical = match context.origin {
        Origin::Present(url) => normalize(&url),
        Origin::Unavailable => None,
        Origin::Absent => package_repository(&context.package_json?),
    }?;
    Some(ProjectIdentity {
        hash: Sha256::digest(canonical.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    })
}

fn package_repository(package: &str) -> Option<String> {
    if package.len() > MAX_PACKAGE_BYTES {
        return None;
    }
    let package: serde_json::Value = serde_json::from_str(package).ok()?;
    let repository = package.get("repository")?;
    let url = if let Some(url) = repository.as_str() {
        url
    } else {
        let object = repository.as_object()?;
        if object.get("type").is_some_and(|kind| kind != "git") {
            return None;
        }
        object.get("url")?.as_str()?
    };
    let expanded = if let Some(path) = url.strip_prefix("github:") {
        format!("https://github.com/{path}")
    } else if let Some(path) = url.strip_prefix("gitlab:") {
        format!("https://gitlab.com/{path}")
    } else if let Some(path) = url.strip_prefix("bitbucket:") {
        format!("https://bitbucket.org/{path}")
    } else if !url.contains(':') && url.split('/').count() == 2 {
        format!("https://github.com/{url}")
    } else {
        return normalize(url);
    };
    normalize(&expanded)
}

pub(crate) fn normalize(input: &str) -> Option<String> {
    if input.is_empty()
        || input.len() > MAX_URL_BYTES
        || !input.is_ascii()
        || input
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
        || input.contains(['\\', '?', '#'])
    {
        return None;
    }
    let (transport, authority, path) = if let Some((scheme, rest)) = input.split_once("://") {
        let scheme = scheme.to_ascii_lowercase();
        let scheme = scheme.strip_prefix("git+").unwrap_or(&scheme);
        if !matches!(scheme, "https" | "ssh") {
            return None;
        }
        let (authority, path) = rest.split_once('/')?;
        (scheme.to_owned(), authority, path)
    } else {
        let (authority, path) = input.split_once(':')?;
        if path.starts_with('/') {
            return None; // SCP absolute paths have different semantics.
        }
        ("ssh".to_owned(), authority, path)
    };

    // Discard user information before constructing any canonical identity.
    let authority = if let Some((user, host)) = authority.rsplit_once('@') {
        if user.is_empty() || user.contains('@') {
            return None;
        }
        host
    } else {
        authority
    };
    let (host, port) = if let Some((host, port)) = authority.split_once(':') {
        if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let number = port.parse::<u16>().ok()?;
        if number == 0 {
            return None;
        }
        (host.to_ascii_lowercase(), Some(number))
    } else {
        (authority.to_ascii_lowercase(), None)
    };
    if !dns_host(&host) {
        return None;
    }
    let github_ssh_alias = host == "ssh.github.com";
    let host = if github_ssh_alias {
        if transport != "ssh" || port != Some(443) {
            return None;
        }
        "github.com"
    } else {
        host.as_str()
    };
    let hosted = matches!(host, "github.com" | "gitlab.com" | "bitbucket.org");
    if hosted {
        let default_port = if transport == "ssh" { 22 } else { 443 };
        if port.is_some_and(|p| p != default_port) && !github_ssh_alias {
            return None;
        }
        let path = path.strip_suffix('/').unwrap_or(path);
        let path = path.strip_suffix(".git").unwrap_or(path);
        if !repository_path(path) {
            return None;
        }
        let depth = path.split('/').count();
        if depth < 2 || (host != "gitlab.com" && depth != 2) {
            return None;
        }
        let path = if host == "github.com" {
            path.to_ascii_lowercase()
        } else {
            path.to_owned()
        };
        Some(format!("{host}/{path}"))
    } else {
        // Generic SSH paths may be relative to the SSH user's home, and cannot
        // safely discard that user. Only generic HTTPS is supported in v1.
        if transport != "https" || !repository_path(path.strip_suffix('/').unwrap_or(path)) {
            return None;
        }
        let port = port
            .filter(|p| *p != 443)
            .map(|p| format!(":{p}"))
            .unwrap_or_default();
        Some(format!("https://{host}{port}/{path}"))
    }
}

fn dns_host(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host
            .rsplit('.')
            .next()
            .is_some_and(|label| label.bytes().any(|b| b.is_ascii_alphabetic()))
        && host.parse::<std::net::IpAddr>().is_err()
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn repository_path(path: &str) -> bool {
    path.split('/').all(|part| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    })
}

#[cfg(test)]
mod tests;
