use super::*;
use serde::Deserialize;
use std::process::Command;

#[derive(Deserialize)]
struct Fixtures {
    normalization_version: u8,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    origin: Option<String>,
    #[serde(default)]
    origin_unavailable: bool,
    package: Option<serde_json::Value>,
    canonical: Option<String>,
    project_id: Option<String>,
}

#[test]
fn git_origin_reads_raw_local_configuration_and_rejects_ambiguity() {
    let temp = tempfile::tempdir().unwrap();
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .args(args)
            .current_dir(temp.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{:?}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    assert!(matches!(git_origin(temp.path()), Origin::Unavailable));
    git(&["init", "--quiet"]);
    assert!(matches!(git_origin(temp.path()), Origin::Absent));
    let origin = "alias:example/project.git";
    git(&["config", "--local", "remote.origin.url", origin]);
    git(&[
        "config",
        "--local",
        "url.https://example.com/.insteadOf",
        "alias:",
    ]);
    assert!(matches!(git_origin(temp.path()), Origin::Present(raw) if raw == origin));
    git(&[
        "config",
        "--local",
        "--add",
        "remote.origin.url",
        "alias:example/other.git",
    ]);
    assert!(matches!(git_origin(temp.path()), Origin::Unavailable));
}

#[test]
fn normalization_v1_conformance() {
    let fixtures: Fixtures =
        serde_json::from_str(include_str!("../../fixtures/project-identity-v1.json")).unwrap();
    assert_eq!(fixtures.normalization_version, NORMALIZATION_VERSION);
    for case in fixtures.cases {
        let package = case.package.map(|p| p.to_string());
        let origin = if case.origin_unavailable {
            Origin::Unavailable
        } else {
            case.origin.clone().map_or(Origin::Absent, Origin::Present)
        };
        let context = RepositoryContext {
            origin: origin.clone(),
            package_json: package.clone(),
        };
        let result = identify(true, || context);
        assert_eq!(
            result.as_ref().map(|p| p.hash()),
            case.project_id.as_deref(),
            "{}",
            case.name
        );
        if let Some(result) = result {
            assert_eq!(
                result.normalization_version(),
                fixtures.normalization_version
            );
        }
        let canonical = match origin {
            Origin::Present(url) => normalize(&url),
            Origin::Absent => package.as_deref().and_then(package_repository),
            Origin::Unavailable => None,
        };
        assert_eq!(canonical, case.canonical, "{}", case.name);
    }
}

#[test]
fn no_context_discovery_without_collection_permission() {
    assert_eq!(
        identify(false, || panic!("must not discover context")),
        None
    );
}

#[test]
fn diagnostics_do_not_expose_context() {
    let context = RepositoryContext {
        origin: Origin::Present(
            "https://synthetic-user:synthetic-secret@github.com/synthetic/path?secret".into(),
        ),
        package_json: Some(r#"{"repository":"/synthetic/private/path"}"#.into()),
    };
    assert_eq!(
        format!("{context:?}"),
        "RepositoryContext { origin: Present([redacted]), package_json: Some(\"[redacted]\") }"
    );
    assert_eq!(identify(true, || context), None);
    let known = identify(true, || RepositoryContext {
        origin: Origin::Present(
            "https://synthetic-user:synthetic-secret@github.com/example-org/example-project".into(),
        ),
        package_json: None,
    })
    .unwrap();
    let debug = format!("{known:?}");
    for forbidden in [
        "synthetic-user",
        "synthetic-secret",
        "github.com",
        "example-org",
        "example-project",
    ] {
        assert!(!debug.contains(forbidden));
    }
}

#[test]
fn malformed_and_oversized_metadata_is_unknown() {
    for package in ["{", "[]", "null", &" ".repeat(MAX_PACKAGE_BYTES + 1)] {
        assert_eq!(
            identify(true, || RepositoryContext {
                origin: Origin::Absent,
                package_json: Some(package.into()),
            }),
            None
        );
    }
    assert!(
        normalize(&format!(
            "https://github.com/org/{}",
            "x".repeat(MAX_URL_BYTES)
        ))
        .is_none()
    );
}

fn git(directory: &std::path::Path, arguments: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(directory)
        .args(arguments)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .output()
        .expect("Git must be available for checkout integration tests");
    assert!(output.status.success(), "synthetic Git fixture failed");
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

#[test]
fn primary_clone_worktree_and_monorepo_have_one_identity() {
    let temp = tempfile::tempdir().unwrap();
    let primary = temp.path().join("primary");
    std::fs::create_dir(&primary).unwrap();
    git(&primary, &["init", "-b", "main"]);
    git(
        &primary,
        &[
            "-c",
            "user.name=Synthetic",
            "-c",
            "user.email=synthetic@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "synthetic fixture",
        ],
    );
    git(
        &primary,
        &[
            "remote",
            "add",
            "origin",
            "git@github.com:example-org/example-project.git",
        ],
    );
    let worktree = temp.path().join("worktree");
    git(
        &primary,
        &[
            "worktree",
            "add",
            "-b",
            "fixture",
            worktree.to_str().unwrap(),
        ],
    );
    let clone = temp.path().join("clone");
    git(
        temp.path(),
        &[
            "clone",
            "--no-local",
            primary.to_str().unwrap(),
            clone.to_str().unwrap(),
        ],
    );
    git(
        &clone,
        &[
            "remote",
            "set-url",
            "origin",
            "https://github.com/Example-Org/Example-Project",
        ],
    );
    let nested = worktree.join("packages/one");
    std::fs::create_dir_all(&nested).unwrap();
    let mut results = Vec::new();
    for directory in [&primary, &worktree, &clone, &nested] {
        let origin = git_origin_from_dir(directory);
        results.push(
            identify(true, || RepositoryContext {
                origin,
                package_json: None,
            })
            .unwrap(),
        );
    }
    assert!(results.windows(2).all(|pair| pair[0] == pair[1]));
}

#[test]
fn git_origin_from_dir_handles_worktree_config_and_package_fallback() {
    let temp = tempfile::tempdir().unwrap();
    let plain = temp.path().join("plain");
    let plain_sub = plain.join("nested");
    std::fs::create_dir_all(&plain_sub).unwrap();
    // No .git ancestor => Absent (enabling bounded package.json fallback).
    assert!(matches!(git_origin_from_dir(&plain_sub), Origin::Absent));
    std::fs::write(
        plain.join("package.json"),
        r#"{"name":"example","repository":"github:example-org/fallback-repo"}"#,
    )
    .unwrap();
    let ctx = discover_repository_context(&plain_sub);
    assert!(matches!(ctx.origin, Origin::Absent));
    assert!(ctx.package_json.is_some());
    assert!(identify(true, || ctx).is_some());

    // Symlinked package.json must not be followed.
    #[cfg(unix)]
    {
        let sym_dir = temp.path().join("symlink-pkg");
        std::fs::create_dir(&sym_dir).unwrap();
        std::os::unix::fs::symlink(plain.join("package.json"), sym_dir.join("package.json"))
            .unwrap();
        let sym_ctx = discover_repository_context(&sym_dir);
        assert!(matches!(sym_ctx.origin, Origin::Absent));
        assert!(sym_ctx.package_json.is_none());
    }

    // Linked worktree with extensions.worktreeConfig enabled.
    let repo = temp.path().join("wt-primary");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-b", "main"]);
    git(
        &repo,
        &[
            "-c",
            "user.name=Synthetic",
            "-c",
            "user.email=synthetic@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "init",
        ],
    );
    git(
        &repo,
        &["config", "--local", "extensions.worktreeConfig", "true"],
    );
    let wt = temp.path().join("wt-linked");
    git(
        &repo,
        &["worktree", "add", "-b", "feat", wt.to_str().unwrap()],
    );
    let wt_nested = wt.join("subdir");
    std::fs::create_dir(&wt_nested).unwrap();

    // Neither local nor worktree sets remote.origin.url => Absent.
    assert!(matches!(git_origin_from_dir(&wt_nested), Origin::Absent));

    // Origin set only in worktree config => Present.
    git(
        &wt,
        &[
            "config",
            "--worktree",
            "remote.origin.url",
            "https://github.com/example-org/wt-only.git",
        ],
    );
    assert!(matches!(
        git_origin_from_dir(&wt_nested),
        Origin::Present(ref url) if url == "https://github.com/example-org/wt-only.git"
    ));

    // Matching origin in both local and worktree => still unambiguous Present.
    git(
        &repo,
        &[
            "config",
            "--local",
            "remote.origin.url",
            "https://github.com/example-org/wt-only.git",
        ],
    );
    assert!(matches!(
        git_origin_from_dir(&wt_nested),
        Origin::Present(ref url) if url == "https://github.com/example-org/wt-only.git"
    ));

    // Conflicting origin between local and worktree => ambiguous => Unavailable (no package fallback).
    git(
        &wt,
        &[
            "config",
            "--worktree",
            "remote.origin.url",
            "https://github.com/example-org/wt-override.git",
        ],
    );
    std::fs::write(
        wt.join("package.json"),
        r#"{"repository":"github:example-org/should-not-fallback"}"#,
    )
    .unwrap();
    let ambiguous = discover_repository_context(&wt_nested);
    assert!(matches!(ambiguous.origin, Origin::Unavailable));
    assert!(ambiguous.package_json.is_none());
}

#[test]
fn project_cache_reuses_hashed_identity_invalidates_on_change_and_redacts_paths() {
    let temp = tempfile::tempdir().unwrap();
    let cache_dir = temp.path().join("state");
    std::fs::create_dir(&cache_dir).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cache_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    let repo = temp.path().join("secret-local-project-name");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-b", "main"]);
    let first_url = "https://github.com/example-org/first-repo.git";
    git(&repo, &["remote", "add", "origin", first_url]);

    let first = cache::cached_identify(&cache_dir, &repo).unwrap();
    let expected_first = identify(true, || RepositoryContext {
        origin: Origin::Present(first_url.into()),
        package_json: None,
    })
    .unwrap();
    assert_eq!(first, expected_first);

    // Verify cache file never stores raw URLs or local directory names.
    let cache_file = cache_dir.join("project-cache.json");
    let raw_cache = std::fs::read_to_string(&cache_file).unwrap();
    for forbidden in [
        "first-repo",
        "example-org",
        "github.com",
        "secret-local-project-name",
    ] {
        assert!(!raw_cache.contains(forbidden), "cache leaked {forbidden}");
    }
    assert!(raw_cache.contains(first.hash()));

    // Subdirectory inside the same checkout hits the same cache entry.
    let nested = repo.join("crates/sub");
    std::fs::create_dir_all(&nested).unwrap();
    assert_eq!(cache::cached_identify(&cache_dir, &nested).unwrap(), first);

    // Changing remote.origin.url updates .git/config and immediately invalidates the cache.
    let second_url = "https://github.com/example-org/second-repo.git";
    git(&repo, &["remote", "set-url", "origin", second_url]);
    let second = cache::cached_identify(&cache_dir, &repo).unwrap();
    let expected_second = identify(true, || RepositoryContext {
        origin: Origin::Present(second_url.into()),
        package_json: None,
    })
    .unwrap();
    assert_eq!(second, expected_second);
    assert_ne!(first, second);

    cache::remove_cache(&cache_dir);
    assert!(!cache_file.exists());
}

#[test]
fn package_json_with_utf8_bom_yields_the_same_project_identity() {
    let plain_json = r#"{"name":"example","repository":"github:example-org/bom-repo"}"#;
    let bom_json = format!("\u{feff}{plain_json}");
    let plain = identify(true, || RepositoryContext {
        origin: Origin::Absent,
        package_json: Some(plain_json.into()),
    })
    .unwrap();
    let from_bom = identify(true, || RepositoryContext {
        origin: Origin::Absent,
        package_json: Some(bom_json.clone()),
    })
    .unwrap();
    assert_eq!(plain, from_bom);

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(temp.path().join("package.json"), bom_json.as_bytes()).unwrap();
    let ctx = discover_repository_context(temp.path());
    assert_eq!(identify(true, || ctx).unwrap(), plain);
}

#[test]
fn git_config_command_clears_ambient_environment_and_omits_home() {
    let temp = tempfile::tempdir().unwrap();
    let command = build_git_config_command(temp.path(), &["config", "--local"]).unwrap();
    let envs: std::collections::BTreeMap<String, Option<String>> = command
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert_eq!(
        envs.get("GIT_TERMINAL_PROMPT").and_then(Option::as_deref),
        Some("0")
    );
    assert_eq!(
        envs.get("GIT_CONFIG_NOSYSTEM").and_then(Option::as_deref),
        Some("1")
    );
    assert_eq!(
        envs.get("GIT_CONFIG_GLOBAL").and_then(Option::as_deref),
        Some(if cfg!(windows) { "NUL" } else { "/dev/null" })
    );
    assert!(
        !envs
            .keys()
            .any(|k| k.eq_ignore_ascii_case("HOME") || k.eq_ignore_ascii_case("XDG_CONFIG_HOME")),
        "git config subprocess must not inherit HOME or XDG_CONFIG_HOME: {envs:?}"
    );
    assert!(envs.keys().any(|k| k.eq_ignore_ascii_case("PATH")));
}
