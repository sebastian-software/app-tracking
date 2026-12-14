//! Private, stat-validated cache mapping hashed repository paths to already-normalized
//! [`ProjectIdentity`] values. Raw repository URLs and local filesystem paths are never
//! written to disk.

use super::{ProjectIdentity, discover_repository_context, identify};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const CACHE_FILE: &str = "project-cache.json";
const MAX_CACHE_BYTES: u64 = 64 * 1024;
const MAX_CACHE_ENTRIES: usize = 64;
const MAX_POINTER_BYTES: u64 = 4096;
const CACHE_TTL_MS: u64 = 86_400_000;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CacheEntry {
    fingerprint: String,
    project_id: Option<String>,
    checked_at: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CacheFile {
    schema_version: u8,
    salt: String,
    entries: BTreeMap<String, CacheEntry>,
}

fn now_ms() -> Option<u64> {
    let duration = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(duration.as_millis()).ok()
}

fn is_hex64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn random_hex64() -> Option<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn read_small_text(path: &Path) -> Option<String> {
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
    if !meta.is_file() || meta.len() > MAX_POINTER_BYTES {
        return None;
    }
    let mut text = String::new();
    file.take(MAX_POINTER_BYTES + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() as u64 <= MAX_POINTER_BYTES).then_some(text)
}

fn hash_metadata(hasher: &mut Sha256, tag: &[u8], path: &Path) -> bool {
    hasher.update(tag);
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            hasher.update([1]);
            hasher.update([
                u8::from(meta.is_file()),
                u8::from(meta.is_dir()),
                u8::from(meta.file_type().is_symlink()),
            ]);
            hasher.update(meta.len().to_le_bytes());
            if let Ok(modified) = meta.modified()
                && let Ok(duration) = modified.duration_since(UNIX_EPOCH)
            {
                hasher.update(duration.as_secs().to_le_bytes());
                hasher.update(duration.subsec_nanos().to_le_bytes());
            } else {
                hasher.update([0u8; 12]);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                hasher.update(meta.dev().to_le_bytes());
                hasher.update(meta.ino().to_le_bytes());
                hasher.update(meta.uid().to_le_bytes());
                hasher.update(meta.mode().to_le_bytes());
            }
            true
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            hasher.update([0]);
            false
        }
        Err(_) => {
            hasher.update([2]);
            false
        }
    }
}

fn find_nearest_package_json(directory: &Path, stop_at: Option<&Path>) -> Option<PathBuf> {
    for ancestor in directory.ancestors() {
        let candidate = ancestor.join("package.json");
        match fs::symlink_metadata(&candidate) {
            Ok(_) => return Some(candidate),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
        if stop_at.is_some_and(|root| ancestor == root) {
            break;
        }
    }
    None
}

fn resolve_git_dirs(repo_root: &Path) -> Option<(PathBuf, PathBuf)> {
    let dot_git = repo_root.join(".git");
    let meta = fs::symlink_metadata(&dot_git).ok()?;
    let gitdir = if meta.is_dir() {
        dot_git
    } else if meta.is_file() {
        let text = read_small_text(&dot_git)?;
        let line = text.lines().next()?;
        let raw = line.strip_prefix("gitdir:")?.trim();
        if raw.is_empty() {
            return None;
        }
        let target = PathBuf::from(raw);
        if target.is_absolute() {
            target
        } else {
            repo_root.join(target)
        }
    } else {
        return None;
    };

    let commondir_file = gitdir.join("commondir");
    let commondir = match fs::symlink_metadata(&commondir_file) {
        Ok(meta) if meta.is_file() => {
            let text = read_small_text(&commondir_file)?;
            let raw = text.lines().next().map(str::trim).unwrap_or("");
            if raw.is_empty() {
                return None;
            }
            let target = PathBuf::from(raw);
            if target.is_absolute() {
                target
            } else {
                gitdir.join(target)
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => gitdir.clone(),
        _ => return None,
    };

    Some((gitdir, commondir))
}

enum LookupTarget {
    /// Neither `.git` nor `package.json` exists in any ancestor: identity is `None`
    /// without touching the cache or spawning `git`.
    Empty,
    /// Cacheable repository or package location with its metadata fingerprint.
    Cacheable {
        key_material: Vec<u8>,
        fingerprint: String,
    },
    /// Unusual layout (for example broken `.git` pointer or stat error): fall back
    /// directly without caching.
    Uncacheable,
}

fn compute_target(directory: &Path) -> LookupTarget {
    let git_root = match super::find_git_root(directory) {
        Ok(root) => root,
        Err(()) => return LookupTarget::Uncacheable,
    };
    let pkg = find_nearest_package_json(directory, git_root.as_deref());
    if git_root.is_none() && pkg.is_none() {
        return LookupTarget::Empty;
    }

    let mut hasher = Sha256::new();
    hasher.update(b"project-cache-v1\0");

    let key_path = if let Some(ref root) = git_root {
        let dot_git = root.join(".git");
        hash_metadata(&mut hasher, b"dotgit", &dot_git);
        let Some((gitdir, commondir)) = resolve_git_dirs(root) else {
            return LookupTarget::Uncacheable;
        };
        hash_metadata(&mut hasher, b"gitdir", &gitdir);
        hash_metadata(&mut hasher, b"commondir", &commondir);
        hash_metadata(&mut hasher, b"config", &commondir.join("config"));
        hash_metadata(
            &mut hasher,
            b"worktree_config",
            &gitdir.join("config.worktree"),
        );
        if let Some(ref pkg_path) = pkg {
            hash_metadata(&mut hasher, b"pkg", pkg_path);
            hasher.update(pkg_path.as_os_str().as_encoded_bytes());
        } else {
            hasher.update(b"nopkg");
        }
        // Key by gitdir + optional nearest package.json so all subdirectories inside
        // the same checkout share one cache entry.
        let mut material = gitdir.as_os_str().as_encoded_bytes().to_vec();
        material.push(0);
        if let Some(ref pkg_path) = pkg {
            material.extend_from_slice(pkg_path.as_os_str().as_encoded_bytes());
        }
        material
    } else if let Some(ref pkg_path) = pkg {
        hash_metadata(&mut hasher, b"pkgonly", pkg_path);
        pkg_path.as_os_str().as_encoded_bytes().to_vec()
    } else {
        return LookupTarget::Empty;
    };

    let fingerprint = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    LookupTarget::Cacheable {
        key_material: key_path,
        fingerprint,
    }
}

fn is_private_regular(path: &Path) -> Result<bool, ()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.is_file() || meta.file_type().is_symlink() {
                return Err(());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o077 != 0 {
                    return Err(());
                }
            }
            Ok(true)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(()),
    }
}

fn load_cache(cache_dir: &Path) -> Option<CacheFile> {
    let path = cache_dir.join(CACHE_FILE);
    if !is_private_regular(&path).ok()? {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(&path)
        .ok()?
        .take(MAX_CACHE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_CACHE_BYTES {
        return None;
    }
    let parsed: CacheFile = serde_json::from_slice(&bytes).ok()?;
    if parsed.schema_version != 1 || !is_hex64(&parsed.salt) {
        return None;
    }
    Some(parsed)
}

fn save_cache(cache_dir: &Path, cache: &mut CacheFile) {
    while cache.entries.len() > MAX_CACHE_ENTRIES {
        let Some(oldest_key) = cache
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.checked_at)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        cache.entries.remove(&oldest_key);
    }
    let Ok(bytes) = serde_json::to_vec(cache) else {
        return;
    };
    if bytes.len() as u64 > MAX_CACHE_BYTES {
        return;
    }
    let target = cache_dir.join(CACHE_FILE);
    if is_private_regular(&target).is_err() {
        return;
    }
    let Ok(mut temp) = tempfile::NamedTempFile::new_in(cache_dir) else {
        return;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = temp
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o600));
    }
    if temp.write_all(&bytes).is_err() {
        return;
    }
    let _ = temp.persist(&target);
}

fn entry_key(salt: &str, key_material: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(salt.as_bytes());
    hasher.update([0]);
    hasher.update(key_material);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Resolve project identity for `directory` using a private, stat-validated cache
/// in `cache_dir`. Call only after effective collection consent.
pub(crate) fn cached_identify(cache_dir: &Path, directory: &Path) -> Option<ProjectIdentity> {
    let (key_material, fingerprint) = match compute_target(directory) {
        LookupTarget::Empty => return None,
        LookupTarget::Uncacheable => {
            return identify(true, || discover_repository_context(directory));
        }
        LookupTarget::Cacheable {
            key_material,
            fingerprint,
        } => (key_material, fingerprint),
    };

    let now = now_ms().unwrap_or(0);
    let mut cache = load_cache(cache_dir);
    if let Some(ref loaded) = cache {
        let key = entry_key(&loaded.salt, &key_material);
        if let Some(entry) = loaded.entries.get(&key)
            && entry.fingerprint == fingerprint
            && now >= entry.checked_at
            && now.saturating_sub(entry.checked_at) < CACHE_TTL_MS
        {
            return entry
                .project_id
                .as_ref()
                .filter(|id| is_hex64(id))
                .map(|id| ProjectIdentity { hash: id.clone() });
        }
    }

    // Cache miss: fall back to real Git and bounded package.json discovery.
    // Do not cache transient `Origin::Unavailable` lookups (for example a timeout under load).
    let ctx = discover_repository_context(directory);
    let cacheable = !matches!(ctx.origin, super::Origin::Unavailable);
    let identity = identify(true, || ctx);
    if !cacheable {
        return identity;
    }
    let project_id = identity.as_ref().map(|id| id.hash().to_owned());

    let mut cache = cache.take().or_else(|| {
        Some(CacheFile {
            schema_version: 1,
            salt: random_hex64()?,
            entries: BTreeMap::new(),
        })
    })?;
    let key = entry_key(&cache.salt, &key_material);
    cache.entries.insert(
        key,
        CacheEntry {
            fingerprint,
            project_id,
            checked_at: now,
        },
    );
    // Only write if the state directory already exists and is private.
    if fs::symlink_metadata(cache_dir).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink()) {
        save_cache(cache_dir, &mut cache);
    }
    identity
}

/// Remove the private project cache file if present (for example on withdrawal,
/// disabling, or deletion).
pub(crate) fn remove_cache(cache_dir: &Path) {
    let path = cache_dir.join(CACHE_FILE);
    if matches!(is_private_regular(&path), Ok(true)) {
        let _ = fs::remove_file(path);
    }
}
