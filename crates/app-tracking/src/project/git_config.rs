//! Reads `remote.origin.url` from a checkout's own configuration files, the
//! way `git config --local --no-includes` and `--worktree` answer, without
//! starting a Git process. Includes, URL rewrites, global and system
//! configuration, and `GIT_*` environment variables are never consulted.
//!
//! The parser follows Git's own state machine (`config.c`). A file Git would
//! reject as a whole is unavailable here as well.

use super::{MAX_URL_BYTES, Origin};

const ORIGIN_URL: &[u8] = b"remote.origin.url";
const WORKTREE_CONFIG: &[u8] = b"extensions.worktreeconfig";
const FORMAT_VERSION: &[u8] = b"core.repositoryformatversion";
const BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];

/// The variables this client reads, in file order. A valueless variable
/// (`name` without `=`) is `None`.
#[derive(Default)]
pub(super) struct Scan {
    urls: Vec<Option<Vec<u8>>>,
    worktree_config: Vec<Option<Vec<u8>>>,
    format_version: Vec<Option<Vec<u8>>>,
}

impl Scan {
    /// `None` when Git would fail to parse the file.
    pub(super) fn parse(bytes: &[u8]) -> Option<Self> {
        let mut scan = Self::default();
        parse(bytes, |name, value| {
            let slot = if name == ORIGIN_URL {
                &mut scan.urls
            } else if name == WORKTREE_CONFIG {
                &mut scan.worktree_config
            } else if name == FORMAT_VERSION {
                &mut scan.format_version
            } else {
                return;
            };
            slot.push(value.map(<[u8]>::to_vec));
        })
        .ok()?;
        Some(scan)
    }

    /// One usable value is present, none is absent, anything else is `None`:
    /// several values, an empty or valueless one, an oversized one, or bytes
    /// that are not UTF-8.
    pub(super) fn origin(&self) -> Option<Origin> {
        match self.urls.as_slice() {
            [] => Some(Origin::Absent),
            [Some(url)] if !url.is_empty() && url.len() <= MAX_URL_BYTES && !url.contains(&0) => {
                Some(Origin::Present(String::from_utf8(url.clone()).ok()?))
            }
            _ => None,
        }
    }

    /// Whether the shared configuration turns on `config.worktree`, read the
    /// way Git reads a repository's format: every value must be valid and the
    /// last one wins. Git ignores extensions while
    /// `core.repositoryformatversion` is unset and refuses a repository whose
    /// version it does not know, which is `None` here.
    pub(super) fn worktree_config(&self) -> Option<bool> {
        let mut version = None;
        for value in &self.format_version {
            version = Some(integer(std::str::from_utf8(value.as_deref()?).ok()?)?);
        }
        let mut enabled = false;
        for value in &self.worktree_config {
            enabled = boolean(value.as_deref())?;
        }
        match version {
            // Git itself uses -1 for "no version".
            None | Some(-1) => Some(false),
            Some(version) if version > 1 => None,
            Some(_) => Some(enabled),
        }
    }
}

/// `true`/`yes`/`on` and a valueless variable are true; `false`/`no`/`off`
/// and an empty value are false. Git also accepts integers; only plain
/// decimal ones are accepted here, so octal, hexadecimal, and unit suffixes
/// are not valid here.
fn boolean(value: Option<&[u8]>) -> Option<bool> {
    let Some(value) = value else {
        return Some(true);
    };
    let text = std::str::from_utf8(value).ok()?;
    if text.is_empty() {
        return Some(false);
    }
    for (word, result) in [
        ("true", true),
        ("yes", true),
        ("on", true),
        ("false", false),
        ("no", false),
        ("off", false),
    ] {
        if text.eq_ignore_ascii_case(word) {
            return Some(result);
        }
    }
    Some(integer(text)? != 0)
}

/// A plain decimal `int`, the one integer form read the same way by every
/// Git release.
fn integer(text: &str) -> Option<i32> {
    let digits = text.strip_prefix(['+', '-']).unwrap_or(text);
    if digits.is_empty()
        || !digits.bytes().all(|byte| byte.is_ascii_digit())
        || (digits.len() > 1 && digits.starts_with('0'))
    {
        return None;
    }
    text.parse().ok()
}

struct Malformed;

struct Source<'a> {
    bytes: &'a [u8],
    at: usize,
    eof: bool,
}

impl Source<'_> {
    /// Git's `get_next_char`: CRLF reads as a newline, and the end of the
    /// input reads as one final newline.
    fn next(&mut self) -> u8 {
        let Some(&byte) = self.bytes.get(self.at) else {
            self.eof = true;
            return b'\n';
        };
        self.at += 1;
        if byte == b'\r' && self.bytes.get(self.at) == Some(&b'\n') {
            self.at += 1;
            return b'\n';
        }
        byte
    }
}

fn is_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\r')
}

fn is_key_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-'
}

/// Git's `git_parse_source`. `entry` receives each variable's full lowercase
/// name (`section.subsection.key`, subsection case preserved) and its value.
fn parse(bytes: &[u8], mut entry: impl FnMut(&[u8], Option<&[u8]>)) -> Result<(), Malformed> {
    let mut source = Source {
        bytes,
        at: 0,
        eof: false,
    };
    let mut name = Vec::new();
    let mut stem = 0;
    let mut comment = false;
    let mut bom = Some(0);
    loop {
        let byte = source.next();
        if let Some(matched) = bom
            && matched < BOM.len()
        {
            if !source.eof && byte == BOM[matched] {
                bom = Some(matched + 1);
                continue;
            }
            // A partial byte order mark is not tolerated.
            if matched != 0 {
                return Err(Malformed);
            }
            bom = None;
        }
        if byte == b'\n' {
            if source.eof {
                return Ok(());
            }
            comment = false;
            continue;
        }
        if comment || is_space(byte) {
            continue;
        }
        if byte == b'#' || byte == b';' {
            comment = true;
            continue;
        }
        if byte == b'[' {
            name.clear();
            section(&mut source, &mut name)?;
            if name.is_empty() {
                return Err(Malformed);
            }
            name.push(b'.');
            stem = name.len();
            continue;
        }
        if !byte.is_ascii_alphabetic() {
            return Err(Malformed);
        }
        name.truncate(stem);
        name.push(byte.to_ascii_lowercase());
        let value = variable(&mut source, &mut name)?;
        // Git reports a variable before the first section as an error.
        if stem == 0 {
            return Err(Malformed);
        }
        entry(&name, value.as_deref());
    }
}

/// Git's `get_base_var` and `get_extended_base_var`: `[section]`,
/// `[section.subsection]` (all lowercase), or `[section "subsection"]`.
fn section(source: &mut Source<'_>, name: &mut Vec<u8>) -> Result<(), Malformed> {
    let mut byte;
    loop {
        byte = source.next();
        if source.eof {
            return Err(Malformed);
        }
        if byte == b']' {
            return Ok(());
        }
        if is_space(byte) {
            break;
        }
        if !is_key_byte(byte) && byte != b'.' {
            return Err(Malformed);
        }
        name.push(byte.to_ascii_lowercase());
    }
    loop {
        if byte == b'\n' {
            return Err(Malformed);
        }
        byte = source.next();
        if !is_space(byte) {
            break;
        }
    }
    if byte != b'"' {
        return Err(Malformed);
    }
    name.push(b'.');
    loop {
        let mut byte = source.next();
        if byte == b'\n' {
            return Err(Malformed);
        }
        if byte == b'"' {
            break;
        }
        if byte == b'\\' {
            byte = source.next();
            if byte == b'\n' {
                return Err(Malformed);
            }
        }
        name.push(byte);
    }
    if source.next() != b']' {
        return Err(Malformed);
    }
    Ok(())
}

/// Git's `get_value`: the rest of the key, then `= value` or nothing.
fn variable(source: &mut Source<'_>, name: &mut Vec<u8>) -> Result<Option<Vec<u8>>, Malformed> {
    let mut byte;
    loop {
        byte = source.next();
        if source.eof || !is_key_byte(byte) {
            break;
        }
        name.push(byte.to_ascii_lowercase());
    }
    while byte == b' ' || byte == b'\t' {
        byte = source.next();
    }
    if byte == b'\n' {
        return Ok(None);
    }
    if byte != b'=' {
        return Err(Malformed);
    }
    value(source).map(Some)
}

/// Git's `parse_value`: quotes, escapes, comments, line continuation, and
/// trimming of unquoted trailing whitespace.
fn value(source: &mut Source<'_>) -> Result<Vec<u8>, Malformed> {
    let mut value = Vec::new();
    let mut quote = false;
    let mut comment = false;
    let mut trim = 0;
    loop {
        let mut byte = source.next();
        if byte == b'\n' {
            if quote {
                return Err(Malformed);
            }
            if trim != 0 {
                value.truncate(trim);
            }
            return Ok(value);
        }
        if comment {
            continue;
        }
        if is_space(byte) && !quote {
            if trim == 0 {
                trim = value.len();
            }
            if !value.is_empty() {
                value.push(byte);
            }
            continue;
        }
        if !quote && (byte == b';' || byte == b'#') {
            comment = true;
            continue;
        }
        trim = 0;
        if byte == b'\\' {
            byte = match source.next() {
                b'\n' => continue,
                b't' => b'\t',
                b'b' => 0x08,
                b'n' => b'\n',
                escaped @ (b'\\' | b'"') => escaped,
                _ => return Err(Malformed),
            };
            value.push(byte);
            continue;
        }
        if byte == b'"' {
            quote = !quote;
            continue;
        }
        value.push(byte);
    }
}

#[cfg(unix)]
pub(super) use files::origin;
#[cfg(all(unix, test))]
pub(super) use files::owner_allowed;

#[cfg(unix)]
mod files {
    use super::{Origin, Scan};
    use std::ffi::OsStr;
    use std::fs::{self, File};
    use std::io::{self, Read};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::{Path, PathBuf};

    /// Git reads a `.git` file of at most this size; the same bound keeps a
    /// configuration read small.
    const MAX_FILE_BYTES: u64 = 1_048_576;

    /// Git's rule for a repository it trusts: owned by the effective user,
    /// or, when running as root, by root or by the `sudo` caller.
    pub(in super::super) fn owner_allowed(owner: u32, effective: u32, sudo: Option<u32>) -> bool {
        owner == effective || (effective == 0 && sudo == Some(owner))
    }

    fn trusted(owner: u32) -> bool {
        let sudo = std::env::var("SUDO_UID")
            .ok()
            .and_then(|value| value.parse().ok());
        owner_allowed(owner, rustix::process::geteuid().as_raw(), sudo)
    }

    /// Like Git, judge the path itself, not what a symlink points to.
    fn trusted_path(path: &Path) -> Option<()> {
        trusted(fs::symlink_metadata(path).ok()?.uid()).then_some(())
    }

    /// A missing file is `Ok(None)`. A symlink, a special file, a foreign
    /// owner, an oversized file, or a failed read is an error.
    fn read(path: &Path) -> Result<Option<Vec<u8>>, ()> {
        use rustix::fs::{Mode, OFlags};
        let file = match rustix::fs::open(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(file) => File::from(file),
            Err(error) if io::Error::from(error).kind() == io::ErrorKind::NotFound => {
                return Ok(None);
            }
            Err(_) => return Err(()),
        };
        let meta = file.metadata().map_err(|_| ())?;
        if !meta.is_file() || !trusted(meta.uid()) || meta.len() > MAX_FILE_BYTES {
            return Err(());
        }
        let mut bytes = Vec::new();
        file.take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| ())?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(());
        }
        Ok(Some(bytes))
    }

    /// The path a `.git` or `commondir` file names, relative to `base`.
    fn pointer(bytes: &[u8], base: &Path) -> Option<PathBuf> {
        let end = bytes
            .iter()
            .rposition(|byte| !matches!(byte, b'\n' | b'\r'))?
            + 1;
        Some(base.join(OsStr::from_bytes(&bytes[..end])))
    }

    fn scan(path: &Path) -> Option<Scan> {
        match read(path).ok()? {
            Some(bytes) => Scan::parse(&bytes),
            None => Some(Scan::default()),
        }
    }

    fn valid_head(bytes: &[u8]) -> bool {
        let head = bytes.trim_ascii();
        if let Some(target) = head.strip_prefix(b"ref:") {
            return target
                .trim_ascii()
                .strip_prefix(b"refs/")
                .is_some_and(|name| !name.is_empty() && !name.iter().any(u8::is_ascii_control));
        }
        matches!(head.len(), 40 | 64) && head.iter().all(u8::is_ascii_hexdigit)
    }

    /// The origin of the checkout or bare repository rooted at `root`.
    pub(in super::super) fn origin(root: &Path) -> Option<Origin> {
        trusted_path(root)?;
        let dot_git = root.join(".git");
        let dot_git = match fs::symlink_metadata(&dot_git) {
            Ok(_) => dot_git,
            Err(error) if error.kind() == io::ErrorKind::NotFound => root.to_path_buf(),
            Err(_) => return None,
        };
        trusted_path(&dot_git)?;
        let git_dir = if fs::metadata(&dot_git).ok()?.is_dir() {
            dot_git
        } else {
            let bytes = read(&dot_git).ok()??;
            let git_dir = pointer(bytes.strip_prefix(b"gitdir: ")?, root)?;
            trusted_path(&git_dir)?;
            git_dir
        };
        let common = match read(&git_dir.join("commondir")).ok()? {
            Some(bytes) => {
                let common = pointer(&bytes, &git_dir)?;
                trusted_path(&common)?;
                common
            }
            None => git_dir.clone(),
        };
        // Git ignores a `.git` that is not a repository.
        if !valid_head(&read(&git_dir.join("HEAD")).ok()??)
            || !common.join("objects").is_dir()
            || !common.join("refs").is_dir()
        {
            return None;
        }
        let local = scan(&common.join("config"))?;
        let origin = local.origin()?;
        if !local.worktree_config()? {
            return Some(origin);
        }
        let worktree = scan(&git_dir.join("config.worktree"))?.origin()?;
        super::super::combine(origin, worktree)
    }
}
