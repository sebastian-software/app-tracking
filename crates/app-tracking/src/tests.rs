use super::*;
use serde_json::{Value, json};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::mpsc;
use std::thread;
use std::time::Instant;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../fixtures/version.json")).unwrap()
}
fn now() -> u64 {
    OffsetDateTime::parse(fixture()["checked_at"].as_str().unwrap(), &Rfc3339)
        .unwrap()
        .unix_timestamp()
        .try_into()
        .unwrap()
}
fn tool(installed: &str) -> Tool {
    Tool::new("dalo", installed, "npm", "stable").unwrap()
}
fn client(base: &str, dir: &Path, installed: &str) -> UpdateClient {
    UpdateClient::new(base, dir, tool(installed)).unwrap()
}
use std::path::Path;

// A real TCP/HTTP boundary catches parser, header, timeout, and redirect behavior.
pub(crate) fn server(
    status: u16,
    body: String,
    extra: &str,
    delay: Duration,
) -> (String, mpsc::Receiver<String>, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let headers = extra.to_owned();
    let (tx, rx) = mpsc::channel();
    let join = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut request = Vec::new();
        let mut byte = [0];
        while !request.ends_with(b"\r\n\r\n") {
            if stream.read(&mut byte).unwrap_or(0) == 0 {
                break;
            }
            request.push(byte[0]);
        }
        let _ = tx.send(String::from_utf8(request).unwrap());
        thread::sleep(delay);
        let response = format!(
            "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes());
    });
    (origin, rx, join)
}

#[test]
fn silent_ci_update_check_uses_separate_cache_and_does_not_consume_notices() {
    let dir = tempfile::tempdir().unwrap();
    let (base, request, join) = server(200, fixture().to_string(), "", Duration::ZERO);
    let ci_client = UpdateClient::for_ci(&base, dir.path(), tool("1.0.0")).unwrap();
    ci_client
        .check_at_with_origin_mode(Mode::Enabled, now(), || project::Origin::Unavailable, false)
        .unwrap();
    let _ = request.recv().unwrap();
    join.join().unwrap();

    // The CI cache is isolated in `<dir>/ci` and has not recorded a notice.
    assert!(dir.path().join("ci").exists());
    let notice = ci_client.check_at(Mode::Enabled, now() + 1).unwrap();
    assert!(notice.is_some(), "silent check must not consume notices");
    // The local cache root remains untouched.
    assert!(!dir.path().join("dalo.npm.stable.json").exists());
}

#[test]
fn service_statistics_opt_out_preserves_update_delivery() {
    let (base, request, join) = server(200, fixture().to_string(), "", Duration::ZERO);
    let dir = tempfile::tempdir().unwrap();
    assert!(
        client(&base, dir.path(), "1.0.0")
            .with_service_metrics(false)
            .check_at(Mode::Enabled, now())
            .unwrap()
            .is_some()
    );
    let request = request.recv().unwrap().to_lowercase();
    assert!(request.contains("dnt: 1\r\n"));
    assert!(!request.contains("authorization:"));
    assert!(!request.contains("cookie:"));
    join.join().unwrap();
}

#[test]
fn repository_device_origin_is_lazy_and_respects_the_statistics_opt_out() {
    let dir = tempfile::tempdir().unwrap();
    let mut release = fixture();
    release["tool_id"] = json!("palamedes");
    release["distribution"] = json!("github");
    let (base, request, join) = server(200, release.to_string(), "", Duration::ZERO);
    let updates = UpdateClient::new(
        &base,
        dir.path(),
        Tool::new("palamedes", "1.0.0", "github", "stable").unwrap(),
    )
    .unwrap();
    for mode in [Mode::Disabled, Mode::Offline] {
        assert!(
            updates
                .check_at_with_origin(mode, now(), || panic!("disabled"))
                .unwrap()
                .is_none()
        );
    }
    let updates = updates.with_service_metrics(false);
    updates
        .check_at_with_origin(Mode::Enabled, now(), || panic!("statistics disabled"))
        .unwrap();
    let request = request.recv().unwrap().to_lowercase();
    assert!(request.contains("dnt: 1\r\n"));
    assert!(!request.contains("app-tracking-repository-device:"));
    updates
        .with_service_metrics(true)
        .check_at_with_origin(Mode::Enabled, now() + 1, || panic!("cached"))
        .unwrap();
    join.join().unwrap();
}

#[test]
fn update_sends_tool_scoped_combined_hash_without_its_inputs() {
    let origin = "git@github.com:example-org/test-repository.git";
    for tool_id in ["palamedes", "dalo"] {
        let Some(pair) = repository_device::pair(
            tool_id,
            project::Origin::Present(origin.into()),
            repository_device::machine_id,
        ) else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let mut release = fixture();
        release["tool_id"] = json!(tool_id);
        release["distribution"] = json!("github");
        let (base, request, join) = server(200, release.to_string(), "", Duration::ZERO);
        let updates = UpdateClient::new(
            &base,
            dir.path(),
            Tool::new(tool_id, "1.0.0", "github", "stable").unwrap(),
        )
        .unwrap();
        updates
            .check_at_with_origin(Mode::Enabled, now(), || {
                project::Origin::Present(origin.into())
            })
            .unwrap();
        let request = request.recv().unwrap().to_lowercase();
        assert!(request.contains(&format!("app-tracking-repository-device: {pair}\r\n")));
        assert!(!request.contains(origin));
        join.join().unwrap();
    }
}

#[test]
fn update_ci_uses_only_the_shared_flags() {
    let contract: Value =
        serde_json::from_str(include_str!("../fixtures/update-client.json")).unwrap();
    for case in contract["update_ci"].as_array().unwrap() {
        let actual = wire::detect_ci(|name| case["env"][name].as_str().map(str::to_owned));
        assert_eq!(actual, case["expected"].as_bool().unwrap(), "{case}");
    }
    for value in ["024", "+24", "24.1", "24 suffix", "1000", "0"] {
        assert_eq!(wire::nodejs_major(value), None);
    }
    assert_eq!(wire::nodejs_major("24"), Some(24));
    // Standard APP_TRACKING_NPM_NODE_MAJOR applies to all tools; PALAMEDES_NPM_NODE_MAJOR only falls back for palamedes.
    assert_eq!(
        wire::launcher_nodejs_major("dalo", |name| match name {
            "APP_TRACKING_NPM_NODE_MAJOR" => Some("24".into()),
            "PALAMEDES_NPM_NODE_MAJOR" => Some("22".into()),
            _ => None,
        }),
        Some(24)
    );
    assert_eq!(
        wire::launcher_nodejs_major("dalo", |name| match name {
            "PALAMEDES_NPM_NODE_MAJOR" => Some("22".into()),
            _ => None,
        }),
        None
    );
    assert_eq!(
        wire::launcher_nodejs_major("palamedes", |name| match name {
            "PALAMEDES_NPM_NODE_MAJOR" => Some("22".into()),
            _ => None,
        }),
        Some(22)
    );
    assert_eq!(
        wire::launcher_nodejs_major("palamedes", |name| match name {
            "APP_TRACKING_NPM_NODE_MAJOR" => Some("24".into()),
            "PALAMEDES_NPM_NODE_MAJOR" => Some("22".into()),
            _ => None,
        }),
        Some(24)
    );
}

#[test]
fn catalog_tool_versions_are_sent_only_for_eligible_service_statistics() {
    let contract: Value =
        serde_json::from_str(include_str!("../fixtures/update-client.json")).unwrap();
    for case in contract["tool_user_agents"].as_array().unwrap() {
        let tool_id = case["tool"].as_str().unwrap();
        let installed = case["installed"].as_str().unwrap();
        let enabled = case["service_metrics"].as_bool().unwrap();
        let expected = case["user_agent"].as_str().unwrap();
        let expected = if expected != "app-tracking-update-client" {
            let ci = u8::from(wire::env_ci());
            let nodejs = wire::launcher_nodejs_major(tool_id, |name| std::env::var(name).ok())
                .map(|value| format!("; nodejs/{value}"))
                .unwrap_or_default();
            format!(
                "{expected} ({}; ci={ci}{nodejs})",
                crate::client::update_platform()
            )
        } else {
            expected.into()
        };
        let mut release = fixture();
        release["tool_id"] = json!(tool_id);
        release["distribution"] = json!("github");
        release["latest_version"] = json!("3.0.0");
        release["release_url"] = json!(format!(
            "https://github.com/sebastian-software/{tool_id}/releases/tag/{tool_id}-v3.0.0"
        ));
        let (base, request, join) = server(200, release.to_string(), "", Duration::ZERO);
        let dir = tempfile::tempdir().unwrap();
        let tool = Tool::new(tool_id, installed, "github", "stable").unwrap();
        UpdateClient::new(&base, dir.path(), tool)
            .unwrap()
            .with_service_metrics(enabled)
            .check_at(Mode::Enabled, now())
            .unwrap();
        let request = request.recv().unwrap();
        assert!(
            request.lines().any(
                |line| line
                    .split_once(": ")
                    .is_some_and(|(name, value)| name.eq_ignore_ascii_case("user-agent")
                        && value == expected)
            ),
            "expected {expected} in {request}"
        );
        assert_eq!(
            request.to_ascii_lowercase().contains("dnt: 1\r\n"),
            !enabled
        );
        join.join().unwrap();
    }
}

#[test]
fn semver_precedence_is_local_and_build_metadata_does_not_create_updates() {
    for (installed, expected) in [
        ("1.2.2", true),
        ("1.2.3-beta.1", true),
        ("1.2.3", false),
        ("1.2.3+local", false),
        ("1.3.0-beta.1", false),
        ("2.0.0", false),
    ] {
        let (base, request, join) = server(
            200,
            fixture().to_string(),
            "ETag: W/\"fixture\"\r\n",
            Duration::ZERO,
        );
        let dir = tempfile::tempdir().unwrap();
        let result = client(&base, dir.path(), installed)
            .with_service_metrics(false)
            .check_at(Mode::Enabled, now())
            .unwrap();
        assert_eq!(result.is_some(), expected, "{installed}");
        let request = request.recv().unwrap().to_lowercase();
        assert!(request.starts_with("get /v1/versions/dalo/npm/stable http/1.1\r\n"));
        assert!(!request.contains(installed));
        assert!(!request.contains("authorization:"));
        assert!(!request.contains("cookie:"));
        assert!(request.contains("user-agent: app-tracking-update-client\r\n"));
        join.join().unwrap();
    }
}

#[test]
fn cached_result_and_notice_are_shared_across_invocations_and_survive_upgrades() {
    let (base, _, join) = server(200, fixture().to_string(), "", Duration::ZERO);
    let dir = tempfile::tempdir().unwrap();
    assert!(
        client(&base, dir.path(), "1.0.0")
            .check_at(Mode::Enabled, now())
            .unwrap()
            .is_some()
    );
    join.join().unwrap(); // Further calls must not need the now-closed listener.
    assert!(
        client(&base, dir.path(), "1.0.0")
            .check_at(Mode::Enabled, now() + 1)
            .unwrap()
            .is_none()
    );
    assert!(
        client(&base, dir.path(), "1.2.3")
            .check_at(Mode::Enabled, now() + 2)
            .unwrap()
            .is_none()
    );
}

#[test]
fn disabled_and_offline_have_no_network_or_filesystem_side_effect() {
    let dir = tempfile::tempdir().unwrap();
    let absent = dir.path().join("absent");
    let client = client("http://127.0.0.1:1", &absent, "1.0.0");
    for mode in [Mode::Disabled, Mode::Offline] {
        assert!(client.check(mode).unwrap().is_none());
    }
    assert!(!absent.exists());
}

#[test]
fn stale_result_uses_failure_backoff_and_expired_or_mismatched_payloads_are_rejected() {
    let mut stale = fixture();
    stale["stale"] = json!(true);
    let (base, _, join) = server(200, stale.to_string(), "", Duration::ZERO);
    let dir = tempfile::tempdir().unwrap();
    let client = client(&base, dir.path(), "1.0.0");
    let notice = client
        .check_at(Mode::Enabled, now() + HOUR)
        .unwrap()
        .unwrap();
    assert!(notice.stale);
    let state: Value =
        serde_json::from_slice(&fs::read(dir.path().join("dalo.npm.stable.json")).unwrap())
            .unwrap();
    assert_eq!(state["next_check"], now() + HOUR + RETRY_BASE);
    join.join().unwrap();
    let mut invalid = Vec::new();
    let mut prerelease = fixture();
    prerelease["latest_version"] = json!("2.0.0-beta.1");
    invalid.push(prerelease);
    let mut wrong = fixture();
    wrong["tool_id"] = json!("another-tool");
    invalid.push(wrong);
    let mut schema = fixture();
    schema["schema_version"] = json!(2);
    invalid.push(schema);
    let mut unsafe_link = fixture();
    unsafe_link["release_url"] = json!("https://example.com/\u{1b}[31m");
    invalid.push(unsafe_link);
    for payload in invalid {
        let release: crate::wire::Release = serde_json::from_value(payload).unwrap();
        assert!(release.validate(&tool("1.0.0"), now()).is_err());
    }
    let release: crate::wire::Release = serde_json::from_value(stale).unwrap();
    assert!(release.validate(&tool("1.0.0"), now() + DAY).is_err());
    assert!(
        release
            .validate(&tool("1.0.0"), now() - CLOCK_SKEW - 1)
            .is_err()
    );
}

#[test]
fn unsupported_non_json_and_redirect_responses_back_off_without_retries() {
    for status in [404, 429, 503, 302] {
        let (base, _, join) = server(
            status,
            "not JSON".into(),
            "Location: https://example.invalid/\r\n",
            Duration::ZERO,
        );
        let dir = tempfile::tempdir().unwrap();
        let c = client(&base, dir.path(), "1.0.0");
        assert!(
            matches!(c.check_at(Mode::Enabled, now()), Err(Error::HttpStatus(s)) if s == status)
        );
        join.join().unwrap();
        assert!(c.check_at(Mode::Enabled, now() + 1).unwrap().is_none());
    }
}

#[test]
fn truncated_corrupt_and_future_schema_caches_recover() {
    for cache in ["{", "null", "{\"schema_version\":999}"] {
        let (base, _, join) = server(200, fixture().to_string(), "", Duration::ZERO);
        let dir = tempfile::tempdir().unwrap();
        write_private(&dir.path().join("dalo.npm.stable.json"), cache);
        assert!(
            client(&base, dir.path(), "1.0.0")
                .check_at(Mode::Enabled, now())
                .unwrap()
                .is_some()
        );
        let state: Value =
            serde_json::from_slice(&fs::read(dir.path().join("dalo.npm.stable.json")).unwrap())
                .unwrap();
        assert_eq!(state["schema_version"], 1);
        join.join().unwrap();
    }
}

fn write_private(path: &Path, contents: &str) {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .unwrap()
        .write_all(contents.as_bytes())
        .unwrap();
}

/// Run an update check on a worker thread so a blocking open fails the test
/// instead of hanging it.
#[cfg(unix)]
fn check_without_blocking(c: UpdateClient) -> Result<Option<Update>, Error> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(c.check_at(Mode::Enabled, now()));
    });
    rx.recv_timeout(Duration::from_secs(5))
        .expect("an unsafe cache entry must not block the update check")
}

#[cfg(unix)]
fn mode_of(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    // Ignore setgid inherited from a BSD-group-style `TMPDIR` on Linux.
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(unix)]
#[test]
fn fifo_cache_entries_fail_the_check_without_blocking() {
    for name in ["dalo.npm.stable.json", "dalo.npm.stable.lock"] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(name);
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&path)
                .status()
                .unwrap()
                .success()
        );
        let c = client("http://127.0.0.1:1", dir.path(), "1.0.0");
        assert!(
            matches!(check_without_blocking(c), Err(Error::Cache)),
            "{name}"
        );
    }
}

#[cfg(unix)]
#[test]
fn symlinked_cache_entries_are_never_followed() {
    for name in ["dalo.npm.stable.json", "dalo.npm.stable.lock"] {
        let dir = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let target = elsewhere.path().join("target");
        write_private(&target, "unchanged");
        std::os::unix::fs::symlink(&target, dir.path().join(name)).unwrap();
        let c = client("http://127.0.0.1:1", dir.path(), "1.0.0");
        assert!(
            matches!(check_without_blocking(c), Err(Error::Cache)),
            "{name}"
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), "unchanged");

        // A dangling link must not create its target either.
        let dangling = elsewhere.path().join("missing");
        fs::remove_file(dir.path().join(name)).unwrap();
        std::os::unix::fs::symlink(&dangling, dir.path().join(name)).unwrap();
        let c = client("http://127.0.0.1:1", dir.path(), "1.0.0");
        assert!(matches!(check_without_blocking(c), Err(Error::Cache)));
        assert!(!dangling.exists());
    }
}

#[cfg(unix)]
#[test]
fn permissive_cache_entries_and_directories_are_rejected() {
    // A readable or writable cache entry is not trusted.
    let dir = tempfile::tempdir().unwrap();
    let entry = dir.path().join("dalo.npm.stable.json");
    write_private(&entry, "{}");
    set_mode(&entry, 0o644);
    let c = client("http://127.0.0.1:1", dir.path(), "1.0.0");
    assert!(matches!(check_without_blocking(c), Err(Error::Cache)));

    // Another user could plant entries in a world-writable cache directory.
    let dir = tempfile::tempdir().unwrap();
    let shared = dir.path().join("shared");
    fs::create_dir(&shared).unwrap();
    set_mode(&shared, 0o777);
    let c = client("http://127.0.0.1:1", &shared, "1.0.0");
    assert!(matches!(check_without_blocking(c), Err(Error::Cache)));
    assert!(!shared.join("dalo.npm.stable.lock").exists());

    // The cache directory itself must not be a symlink, however it is spelled.
    let dir = tempfile::tempdir().unwrap();
    let real = dir.path().join("real");
    fs::create_dir(&real).unwrap();
    let link = dir.path().join("link");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let mut spellings = vec![link.clone(), link.join(".")];
    let mut trailing = link.clone().into_os_string();
    trailing.push("/");
    spellings.push(trailing.into());
    for spelling in spellings {
        let c = client("http://127.0.0.1:1", &spelling, "1.0.0");
        assert!(
            matches!(check_without_blocking(c), Err(Error::Cache)),
            "{}",
            spelling.display()
        );
    }
    assert!(!real.join("dalo.npm.stable.lock").exists());
}

#[cfg(unix)]
#[test]
fn symlinked_ancestors_are_checked_where_they_resolve() {
    let dir = tempfile::tempdir().unwrap();
    let open = dir.path().join("open");
    fs::create_dir_all(open.join("real")).unwrap();
    set_mode(&open, 0o777);
    let link = dir.path().join("link");
    std::os::unix::fs::symlink(open.join("real"), &link).unwrap();
    let c = client("http://127.0.0.1:1", &link.join("cache"), "1.0.0");
    assert!(matches!(check_without_blocking(c), Err(Error::Cache)));
    assert!(!open.join("real/cache").exists());

    // A link that resolves to a private location stays usable.
    let private = dir.path().join("private");
    fs::create_dir(&private).unwrap();
    let alias = dir.path().join("alias");
    std::os::unix::fs::symlink(&private, &alias).unwrap();
    assert!(
        Store::claim(&alias.join("cache"), "dalo.npm.stable")
            .unwrap()
            .is_some()
    );
}

#[cfg(unix)]
#[test]
fn links_reached_through_a_link_target_are_checked() {
    // `alias` resolves through `open/hop`, which anyone could replace because
    // `open` is world-writable, even though it ends in a private directory.
    let dir = tempfile::tempdir().unwrap();
    let private = dir.path().join("private");
    fs::create_dir(&private).unwrap();
    let open = dir.path().join("open");
    fs::create_dir(&open).unwrap();
    std::os::unix::fs::symlink(&private, open.join("hop")).unwrap();
    set_mode(&open, 0o777);
    let alias = dir.path().join("alias");
    std::os::unix::fs::symlink(open.join("hop"), &alias).unwrap();
    assert!(matches!(
        Store::claim(&alias.join("cache"), "dalo.npm.stable"),
        Err(Error::Cache)
    ));
    assert!(!private.join("cache").exists());
}

#[cfg(unix)]
#[test]
fn dotted_cache_paths_check_every_ancestor() {
    let dir = tempfile::tempdir().unwrap();
    let open = dir.path().join("open");
    fs::create_dir(&open).unwrap();
    set_mode(&open, 0o777);

    // `missing/..` returns to `dir`, so `open` is still an ancestor.
    let dotted = dir
        .path()
        .join("missing")
        .join("..")
        .join("open")
        .join("cache");
    assert!(matches!(
        Store::claim(&dotted, "dalo.npm.stable"),
        Err(Error::Cache)
    ));
    assert!(!open.join("cache").exists());
}

#[cfg(unix)]
#[test]
fn hard_linked_legacy_locks_leave_the_other_file_alone() {
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("cache");
    fs::create_dir(&cache).unwrap();
    let other = dir.path().join("other");
    fs::write(&other, "unchanged").unwrap();
    set_mode(&other, 0o644);
    let lock = cache.join("dalo.npm.stable.lock");
    fs::hard_link(&other, &lock).unwrap();
    assert!(Store::claim(&cache, "dalo.npm.stable").unwrap().is_some());
    assert_eq!(mode_of(&other), 0o644);
    assert_eq!(fs::read_to_string(&other).unwrap(), "unchanged");
    assert_eq!(mode_of(&lock), 0o600);
    assert_eq!(fs::read(&lock).unwrap(), b"");
}

#[cfg(unix)]
#[test]
fn new_cache_directories_are_private_and_legacy_locks_are_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("cache").join("ci");
    drop(Store::claim(&cache, "dalo.npm.stable").unwrap().unwrap());
    assert_eq!(mode_of(&dir.path().join("cache")), 0o700);
    assert_eq!(mode_of(&cache), 0o700);
    assert_eq!(mode_of(&cache.join("dalo.npm.stable.lock")), 0o600);

    // Earlier releases created the lock with the default umask. It is
    // replaced with a new, empty private file rather than narrowed.
    use std::os::unix::fs::MetadataExt;
    let legacy = dir.path().join("legacy");
    fs::create_dir(&legacy).unwrap();
    set_mode(&legacy, 0o775);
    let lock = legacy.join("dalo.npm.stable.lock");
    fs::write(&lock, "{\"written\":\"by someone else\"}").unwrap();
    set_mode(&lock, 0o664);
    let old = fs::File::open(&lock).unwrap();
    assert!(Store::claim(&legacy, "dalo.npm.stable").unwrap().is_some());
    assert_eq!(mode_of(&lock), 0o600);
    assert_eq!(fs::read(&lock).unwrap(), b"");
    assert_ne!(
        fs::metadata(&lock).unwrap().ino(),
        old.metadata().unwrap().ino()
    );
    assert_eq!(mode_of(&legacy), 0o775);
}

#[test]
fn a_busy_check_never_waits_for_another_holder() {
    let dir = tempfile::tempdir().unwrap();
    let _held = Store::claim(dir.path(), "dalo.npm.stable")
        .unwrap()
        .unwrap();
    let c = client("http://127.0.0.1:1", dir.path(), "1.0.0");
    let start = Instant::now();
    assert!(c.check(Mode::Enabled).unwrap().is_none());
    assert!(start.elapsed() < Duration::from_millis(100));
}

#[test]
fn network_deadline_completes_the_check_and_retains_a_retry_claim() {
    let (base, request, join) = server(200, fixture().to_string(), "", Duration::from_millis(400));
    let dir = tempfile::tempdir().unwrap();
    let c = client(&base, dir.path(), "1.0.0");
    let start = Instant::now();
    assert!(matches!(
        c.check_at(Mode::Enabled, now()),
        Err(Error::Network)
    ));
    let elapsed = start.elapsed();
    assert!(
        elapsed >= Duration::from_millis(150) && elapsed < Duration::from_secs(1),
        "{elapsed:?}"
    );
    request.recv().unwrap();
    join.join().unwrap();
    assert!(c.check_at(Mode::Enabled, now() + 1).unwrap().is_none());
    // Failed requests grow their durable backoff without exceeding one hour.
    for (failures, delay) in [
        (1, 300),
        (2, 600),
        (3, 1200),
        (4, 2400),
        (5, 3600),
        (6, 3600),
    ] {
        let mut state = State {
            schema_version: 1,
            resource: base.clone(),
            next_check: 0,
            failures: failures - 1,
            release: None,
            etag: None,
            noticed_version: None,
            noticed_at: 0,
        };
        state.defer(now());
        assert_eq!(state.next_check, now() + delay);
    }
}

#[test]
fn notice_throttle_is_per_version_and_retained_data_expires() {
    let c = client("http://127.0.0.1:1", Path::new("unused"), "1.0.0");
    let mut state = State {
        schema_version: 1,
        resource: c.resource.clone(),
        next_check: 0,
        failures: 0,
        release: Some(serde_json::from_value(fixture()).unwrap()),
        etag: None,
        noticed_version: None,
        noticed_at: 0,
    };
    assert!(c.notice(&mut state, now()).is_some());
    assert!(c.notice(&mut state, now() + HOUR).is_none());
    let mut newer = fixture();
    newer["latest_version"] = json!("1.2.4");
    state.release = Some(serde_json::from_value(newer).unwrap());
    assert!(c.notice(&mut state, now() + HOUR).unwrap().stale);
    state.release = Some(serde_json::from_value(fixture()).unwrap());
    assert!(c.notice(&mut state, now() + HOUR + 1).is_none());
    assert!(c.notice(&mut state, now() + DAY).is_none());
}

#[test]
fn rejects_credentials_queries_and_path_injection_in_host_configuration() {
    for origin in [
        "http://example.com",
        "https://user:secret@example.com",
        "https://example.com?x=1",
        "https://example.com/private",
        "https://example.com#x",
    ] {
        assert!(UpdateClient::new(origin, "unused", tool("1.0.0")).is_err());
    }
    assert!(UpdateClient::new("http://[::1]:8787", "unused", tool("1.0.0")).is_ok());
    for id in ["../dalo", "Dalo", "dalo?x", "", "a.b"] {
        assert!(Tool::new(id, "1.0.0", "npm", "stable").is_err());
    }
    assert!(Tool::new("dalo", "v1.0.0", "npm", "stable").is_err());
}

#[test]
fn weak_etags_are_opaque_and_304_needs_a_valid_cached_representation() {
    let (base, request, join) =
        server(304, String::new(), "ETag: W/\"opaque\"\r\n", Duration::ZERO);
    let dir = tempfile::tempdir().unwrap();
    let c = client(&base, dir.path(), "1.2.3");
    let store = Store::claim(dir.path(), "dalo.npm.stable")
        .unwrap()
        .unwrap();
    let mut state = store.load(&c.resource, now()).unwrap();
    state.release = Some(serde_json::from_value(fixture()).unwrap());
    state.etag = Some("W/\"opaque\"".into());
    store.save(&state).unwrap();
    drop(store);
    assert!(
        c.check_at(Mode::Enabled, now() + HOUR + 1)
            .unwrap()
            .is_none()
    );
    assert!(
        request
            .recv()
            .unwrap()
            .contains("if-none-match: W/\"opaque\"\r\n")
    );
    join.join().unwrap();
    let (base, _, join) = server(304, String::new(), "", Duration::ZERO);
    let dir = tempfile::tempdir().unwrap();
    assert!(matches!(
        client(&base, dir.path(), "1.0.0").check_at(Mode::Enabled, now()),
        Err(Error::InvalidResponse)
    ));
    join.join().unwrap();
}

#[test]
fn deadline_includes_body_streaming_and_body_size_is_bounded() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let worker = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut request = Vec::new();
        let mut byte = [0];
        while !request.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            request.push(byte[0]);
        }
        stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 999\r\n\r\n{").unwrap();
        thread::sleep(Duration::from_millis(400));
    });
    let dir = tempfile::tempdir().unwrap();
    let start = Instant::now();
    assert!(matches!(
        client(&base, dir.path(), "1.0.0").check_at(Mode::Enabled, now()),
        Err(Error::Network)
    ));
    assert!(start.elapsed() < Duration::from_secs(1));
    worker.join().unwrap();
    let (base, _, join) = server(200, "x".repeat(16_385), "", Duration::ZERO);
    let dir = tempfile::tempdir().unwrap();
    assert!(
        client(&base, dir.path(), "1.0.0")
            .check_at(Mode::Enabled, now())
            .is_err()
    );
    join.join().unwrap();
}

#[test]
fn shared_update_contract_fixtures() {
    let contract: Value =
        serde_json::from_str(include_str!("../fixtures/update-client.json")).unwrap();
    let at = contract["now"].as_u64().unwrap();
    let t = Tool::new("ardo", "1.0.0", "github", "stable").unwrap();
    for case in contract["origins"].as_array().unwrap() {
        assert_eq!(
            UpdateClient::new(case["value"].as_str().unwrap(), "unused", t.clone()).is_ok(),
            case["valid"].as_bool().unwrap(),
            "{case}"
        );
    }
    for case in contract["precedence"].as_array().unwrap() {
        let installed = Version::parse(case["installed"].as_str().unwrap()).unwrap();
        let latest = Version::parse(case["latest"].as_str().unwrap()).unwrap();
        assert_eq!(
            latest.cmp_precedence(&installed).is_gt(),
            case["greater"].as_bool().unwrap(),
            "{case}"
        );
    }
    for v in contract["invalid_versions"].as_array().unwrap() {
        assert!(
            Tool::new("ardo", v.as_str().unwrap(), "github", "stable").is_err(),
            "{v}"
        );
    }
    for case in contract["validation"].as_array().unwrap() {
        let mut value = contract["release"].clone();
        value
            .as_object_mut()
            .unwrap()
            .extend(case["patch"].as_object().unwrap().clone());
        let release: wire::Release = serde_json::from_value(value).unwrap();
        let now = at
            .checked_add_signed(case["offset"].as_i64().unwrap())
            .unwrap();
        assert_eq!(
            release.validate(&t, now).is_ok(),
            case["valid"].as_bool().unwrap(),
            "{case}"
        );
        if case["valid"] == true {
            let fresh = release.stale
                || now.saturating_sub(release.checked_seconds().unwrap()) < HOUR + CLOCK_SKEW;
            assert_eq!(fresh, case["fresh"].as_bool().unwrap(), "{case}");
        }
    }
    let c = UpdateClient::new("https://example.com", "unused", t).unwrap();
    let mut state: State = serde_json::from_value(json!({
        "schema_version": 1, "resource": c.resource, "next_check": 0, "failures": 0,
        "release": null, "etag": null, "noticed_version": null, "noticed_at": 0
    }))
    .unwrap();
    for delay in contract["backoff_seconds"].as_array().unwrap() {
        state.defer(at);
        assert_eq!(state.next_check, at + delay.as_u64().unwrap());
    }
    for case in contract["notices"].as_array().unwrap() {
        let mut value = contract["release"].clone();
        value["latest_version"] = case["latest"].clone();
        state.release = Some(serde_json::from_value(value).unwrap());
        state.noticed_version = case["noticed"].as_str().map(str::to_owned);
        state.noticed_at = at;
        let result = c.notice(&mut state, at + case["offset"].as_u64().unwrap());
        assert_eq!(result.is_some(), case["offer"].as_bool().unwrap(), "{case}");
        if let Some(result) = result {
            assert_eq!(result.stale, case["stale"].as_bool().unwrap());
        }
    }
}

#[test]
fn shared_conditional_response_fixtures() {
    let contract: Value =
        serde_json::from_str(include_str!("../fixtures/update-client.json")).unwrap();
    let at = contract["now"].as_u64().unwrap();
    for case in contract["conditional"].as_array().unwrap() {
        let extra = case["response_etag"]
            .as_str()
            .map(|s| format!("ETag: {s}\r\n"))
            .unwrap_or_default();
        let (base, request, join) = server(304, String::new(), &extra, Duration::ZERO);
        let directory = tempfile::tempdir().unwrap();
        let c = UpdateClient::new(
            &base,
            directory.path(),
            Tool::new("ardo", "1.2.3", "github", "stable").unwrap(),
        )
        .unwrap();
        let store = Store::claim(directory.path(), "ardo.github.stable")
            .unwrap()
            .unwrap();
        let mut state = store.load(&c.resource, at).unwrap();
        if case["cached"] == true {
            state.release = Some(serde_json::from_value(contract["release"].clone()).unwrap());
        }
        state.etag = case["etag"].as_str().map(str::to_owned);
        store.save(&state).unwrap();
        drop(store);
        let result = c.check_at(Mode::Enabled, at + case["offset"].as_u64().unwrap());
        assert_eq!(
            result.is_ok(),
            case["accepted"].as_bool().unwrap(),
            "{case}"
        );
        let request = request.recv().unwrap();
        if let Some(tag) = case["sent"].as_str() {
            assert!(request.contains(&format!("if-none-match: {tag}\r\n")));
        } else {
            assert!(!request.contains("if-none-match:"));
        }
        if result.is_ok() {
            let store = Store::claim(directory.path(), "ardo.github.stable")
                .unwrap()
                .unwrap();
            let saved = store.load(&c.resource, at).unwrap();
            assert_eq!(
                saved.etag.as_deref(),
                case["response_etag"].as_str().or(case["etag"].as_str())
            );
            assert_eq!(
                serde_json::to_value(saved.release).unwrap()["checked_at"],
                contract["release"]["checked_at"]
            );
        }
        join.join().unwrap();
    }
}

#[test]
fn slow_repository_origin_callback_counts_toward_the_200ms_update_budget() {
    let dir = tempfile::tempdir().unwrap();
    let c = client("http://127.0.0.1:1", dir.path(), "1.0.0");
    let start = Instant::now();
    let result = c.check_at_with_origin(Mode::Enabled, now(), || {
        thread::sleep(Duration::from_millis(220));
        project::Origin::Unavailable
    });
    assert!(matches!(result, Err(Error::Network)));
    assert!(start.elapsed() < Duration::from_secs(1));
}

#[test]
fn release_url_rejects_backslashes_bidi_controls_and_non_ascii() {
    let at = now();
    let t = tool("1.0.0");
    for bad_url in [
        "https://example.com/releases\\v2",
        "https://example.com/releases/\u{202E}v2",
        "https://example.com/releases/v2\u{0085}",
        "https://example.com/releases/caf\u{00E9}",
        "https://example.com/releases/with space",
        "https:///missing-host",
    ] {
        let mut value = fixture();
        value["release_url"] = json!(bad_url);
        let release: wire::Release = serde_json::from_value(value).unwrap();
        assert!(
            matches!(release.validate(&t, at), Err(Error::InvalidResponse)),
            "expected InvalidResponse for {bad_url:?}"
        );
    }
}
