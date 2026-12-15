use crate::project::{Origin, normalize};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

pub(crate) fn pair(
    tool: &str,
    origin: Origin,
    read_machine_id: impl FnOnce() -> Option<String>,
) -> Option<String> {
    if !crate::slug(tool, 64) {
        return None;
    }
    let Origin::Present(raw) = origin else {
        return None;
    };
    let repository = normalize(&raw)?;
    let raw = read_machine_id()?;
    let machine = normalize_machine(&raw)?;
    let mut digest = Sha256::new();
    digest.update(tool.as_bytes());
    digest.update(b"-repository-device-v1\0");
    digest.update(machine.as_bytes());
    digest.update([0]);
    digest.update(repository.as_bytes());
    Some(
        digest
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    )
}

fn normalize_machine(machine: &str) -> Option<String> {
    let machine = machine.trim_ascii();
    if machine.len() != 32
        && !(machine.len() == 36
            && [8, 13, 18, 23]
                .iter()
                .all(|i| machine.as_bytes()[*i] == b'-'))
    {
        return None;
    }
    let hex = machine.replace('-', "");
    (hex.len() == 32
        && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
        && hex.bytes().any(|byte| byte != b'0'))
    .then(|| hex.to_ascii_lowercase())
}

static CACHED_MACHINE_ID: OnceLock<Option<String>> = OnceLock::new();

pub(crate) fn machine_id() -> Option<String> {
    CACHED_MACHINE_ID.get_or_init(read_machine_id).clone()
}

#[cfg(target_os = "linux")]
fn read_machine_id() -> Option<String> {
    use std::{fs::File, io::Read};
    let path = "/etc/machine-id";
    if !std::fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut value = String::new();
    File::open(path)
        .ok()?
        .take(65)
        .read_to_string(&mut value)
        .ok()?;
    (value.len() <= 64).then_some(value)
}

#[cfg(target_os = "macos")]
fn read_machine_id() -> Option<String> {
    use std::{
        io::{Read, Seek},
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    let mut output = tempfile::tempfile().ok()?;
    let mut child = Command::new("/usr/sbin/ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::from(output.try_clone().ok()?))
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_millis(100);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(1)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    output.rewind().ok()?;
    let mut value = String::new();
    output.take(16_385).read_to_string(&mut value).ok()?;
    if value.len() > 16_384 {
        return None;
    }
    value.lines().find_map(|line| {
        let (_, uuid) = line.split_once("\"IOPlatformUUID\" = \"")?;
        uuid.strip_suffix('"').map(str::to_owned)
    })
}

#[cfg(target_os = "windows")]
fn read_machine_id() -> Option<String> {
    use winreg::{
        RegKey,
        enums::{HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY},
    };
    RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey_with_flags(
            r"SOFTWARE\Microsoft\Cryptography",
            KEY_READ | KEY_WOW64_64KEY,
        )
        .ok()?
        .get_value("MachineGuid")
        .ok()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn read_machine_id() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_shared_repository_device_contract() {
        let fixtures: serde_json::Value = serde_json::from_str(include_str!(
            "../../../contracts/repository-device.fixture.json"
        ))
        .unwrap();
        for case in fixtures.as_array().unwrap() {
            let tool = case["tool"].as_str().unwrap();
            let origin = case["origin"]
                .as_str()
                .map_or(Origin::Unavailable, |url| Origin::Present(url.into()));
            let digest = pair(tool, origin, || case["machine"].as_str().map(str::to_owned));
            assert_eq!(
                digest.as_deref(),
                case["digest"].as_str(),
                "{}",
                case["name"]
            );
        }
        assert!(
            pair("palamedes", Origin::Absent, || panic!(
                "must not read the machine ID"
            ))
            .is_none()
        );
        assert!(
            pair(
                "InvalidTool",
                Origin::Present("https://github.com/test-team/example".into()),
                || { panic!("must not read machine ID for invalid tool") }
            )
            .is_none()
        );
    }
}
