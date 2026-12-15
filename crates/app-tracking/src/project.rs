//! Consent-gated, local project identity. Normalization is pure. The optional
//! [`git_origin`] helper reads Git configuration for a host-selected checkout.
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

pub(crate) mod cache;

use std::fmt;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

/// The wire normalization version. Canonical bytes are specified in the
/// repository's `docs/project-identity.md` and published JSON fixtures.
pub const NORMALIZATION_VERSION: u8 = 1;
const MAX_URL_BYTES: usize = 8_192;
const MAX_GIT_CONFIG_OUTPUT_BYTES: usize = MAX_URL_BYTES + 512;
const MAX_PACKAGE_BYTES: usize = 1_048_576;
const GIT_ORIGIN_BUDGET: Duration = Duration::from_millis(200);

/// Read one raw local Git origin for a host-selected checkout directory.
/// Call inside the consent-gated project callback. Git URL rewrites and config
/// includes are not applied. Respects `extensions.worktreeConfig`; ambiguous
/// origins, invalid output, and failed lookups return [`Origin::Unavailable`].
pub fn git_origin(directory: &Path) -> Origin {
    read_git_origin(directory, Instant::now() + GIT_ORIGIN_BUDGET).unwrap_or(Origin::Unavailable)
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
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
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

fn build_git_config_command(directory: &Path, args: &[&str]) -> Option<Command> {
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
        .env_clear()
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .stdin(Stdio::null());
    // Forward only the minimal process-execution environment. Clearing HOME and
    // ambient Git/XDG variables prevents global config leakage and avoids a
    // macOS per-HOME Git shim initialization pause (~110-230 ms) when tests or
    // callers run with an isolated temporary HOME.
    #[cfg(windows)]
    let preserved_env = ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"];
    #[cfg(not(windows))]
    let preserved_env = ["PATH"];
    for key in preserved_env {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    Some(command)
}

fn run_git_config(
    directory: &Path,
    args: &[&str],
    deadline: Instant,
) -> Option<(std::process::ExitStatus, Vec<u8>, u64)> {
    let mut output = tempfile::tempfile().ok()?;
    let stderr = tempfile::tempfile().ok()?;
    let mut command = build_git_config_command(directory, args)?;
    command
        .stdout(Stdio::from(output.try_clone().ok()?))
        .stderr(Stdio::from(stderr.try_clone().ok()?));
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
    if length > (MAX_GIT_CONFIG_OUTPUT_BYTES + 1) as u64 {
        return None;
    }
    output.seek(SeekFrom::Start(0)).ok()?;
    let mut bytes = Vec::new();
    output
        .take((MAX_GIT_CONFIG_OUTPUT_BYTES + 2) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_GIT_CONFIG_OUTPUT_BYTES + 1 {
        return None;
    }
    Some((status, bytes, stderr_len))
}

fn parse_git_bool(raw: Option<&str>) -> Option<bool> {
    let Some(value) = raw else {
        // Valueless Git config key (e.g. `worktreeConfig` without `=`) is true.
        return Some(true);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Some(false);
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "true" | "yes" | "on" => Some(true),
        "false" | "no" | "off" => Some(false),
        other => {
            let digits = other.strip_suffix(['k', 'm', 'g']).unwrap_or(other);
            let parsed = digits.parse::<i64>().ok()?;
            Some(parsed != 0)
        }
    }
}

fn read_local_config(directory: &Path, deadline: Instant) -> Option<(bool, Origin)> {
    let (status, bytes, stderr_len) = run_git_config(
        directory,
        &[
            "config",
            "--local",
            "--no-includes",
            "--null",
            "--get-regexp",
            r"^(extensions\.worktreeconfig|remote\.origin\.url)$",
        ],
        deadline,
    )?;
    if status.code() == Some(1) && bytes.is_empty() && stderr_len == 0 {
        return Some((false, Origin::Absent));
    }
    if !status.success() {
        return None;
    }
    let body = bytes.strip_suffix(&[0])?;
    let mut worktree_enabled = false;
    let mut origin: Option<String> = None;
    let mut origin_count = 0usize;
    for entry in body.split(|&b| b == 0) {
        let (key_bytes, value_bytes) = match entry.iter().position(|&b| b == b'\n') {
            Some(pos) => (&entry[..pos], Some(&entry[pos + 1..])),
            None => (entry, None),
        };
        let key = std::str::from_utf8(key_bytes).ok()?;
        match key {
            "extensions.worktreeconfig" => {
                let value = match value_bytes {
                    Some(raw) => Some(std::str::from_utf8(raw).ok()?),
                    None => None,
                };
                worktree_enabled = parse_git_bool(value)?;
            }
            "remote.origin.url" => {
                origin_count += 1;
                if origin_count > 1 {
                    return Some((worktree_enabled, Origin::Unavailable));
                }
                let raw = value_bytes?;
                if raw.is_empty() || raw.len() > MAX_URL_BYTES {
                    return None;
                }
                origin = Some(std::str::from_utf8(raw).ok()?.to_owned());
            }
            _ => {}
        }
    }
    let local = match origin {
        Some(url) => Origin::Present(url),
        None => Origin::Absent,
    };
    Some((worktree_enabled, local))
}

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

fn read_git_origin(directory: &Path, deadline: Instant) -> Option<Origin> {
    let (worktree_enabled, local) = read_local_config(directory, deadline)?;
    if !worktree_enabled {
        return Some(local);
    }
    if matches!(local, Origin::Unavailable) {
        return Some(Origin::Unavailable);
    }
    let worktree = read_origin_scope(directory, "--worktree", deadline)?;
    Some(match (local, worktree) {
        (Origin::Absent, Origin::Absent) => Origin::Absent,
        (Origin::Present(url), Origin::Absent) | (Origin::Absent, Origin::Present(url)) => {
            Origin::Present(url)
        }
        (Origin::Present(local_url), Origin::Present(worktree_url))
            if local_url == worktree_url =>
        {
            Origin::Present(worktree_url)
        }
        _ => Origin::Unavailable,
    })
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
    /// Raw Git `remote.origin.url` lookup result for the repository checkout.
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
    let package = package.strip_prefix('\u{feff}').unwrap_or(package);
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
