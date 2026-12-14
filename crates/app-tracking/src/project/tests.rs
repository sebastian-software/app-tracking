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
    assert!(matches!(
        git_origin(&temp.path().join("missing")),
        Origin::Unavailable
    ));
    let regular_file = temp.path().join("regular-file");
    std::fs::write(&regular_file, "").unwrap();
    assert!(matches!(git_origin(&regular_file), Origin::Unavailable));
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

#[derive(Deserialize)]
struct ConfigFixtures {
    cases: Vec<ConfigCase>,
}

#[derive(Deserialize)]
struct ConfigCase {
    name: String,
    config: Option<String>,
    config_hex: Option<String>,
    worktree_config: Option<String>,
    expected: String,
    url: Option<String>,
    #[serde(default = "compared")]
    compare_with_git: bool,
}

fn compared() -> bool {
    true
}

impl ConfigCase {
    fn config(&self) -> Option<Vec<u8>> {
        match &self.config_hex {
            Some(hex) => Some(
                (0..hex.len())
                    .step_by(2)
                    .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
                    .collect(),
            ),
            None => self.config.clone().map(String::into_bytes),
        }
    }

    fn expected(&self) -> (&str, Option<&str>) {
        (&self.expected, self.url.as_deref())
    }
}

fn config_cases() -> Vec<ConfigCase> {
    serde_json::from_str::<ConfigFixtures>(include_str!("../../fixtures/git-config-origin.json"))
        .unwrap()
        .cases
}

fn outcome(origin: &Origin) -> (&str, Option<&str>) {
    match origin {
        Origin::Present(url) => ("present", Some(url)),
        Origin::Absent => ("absent", None),
        Origin::Unavailable => ("unavailable", None),
    }
}

/// The smallest directory Git accepts as a repository.
fn bare_git_dir(git_dir: &std::path::Path) {
    std::fs::create_dir_all(git_dir.join("objects")).unwrap();
    std::fs::create_dir_all(git_dir.join("refs")).unwrap();
    std::fs::write(git_dir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
}

/// What the Git-process lookup this reader replaced answers.
fn git_says(root: &std::path::Path) -> Origin {
    let run = |arguments: &[&str]| {
        let mut command = Command::new("git");
        command.arg("-C").arg(root).arg("config").args(arguments);
        command
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_NOSYSTEM", "1");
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
        command.output().unwrap()
    };
    let unset = |output: &std::process::Output| {
        output.status.code() == Some(1) && output.stdout.is_empty() && output.stderr.is_empty()
    };
    let scope = |flag: &str| {
        let output = run(&[
            flag,
            "--no-includes",
            "--null",
            "--get-all",
            "remote.origin.url",
        ]);
        if unset(&output) {
            return Some(Origin::Absent);
        }
        if !output.status.success() {
            return None;
        }
        let raw = output.stdout.strip_suffix(&[0])?;
        if raw.is_empty() || raw.len() > MAX_URL_BYTES || raw.contains(&0) {
            return None;
        }
        Some(Origin::Present(String::from_utf8(raw.to_vec()).ok()?))
    };
    let switch = run(&[
        "--local",
        "--no-includes",
        "--bool",
        "--get",
        "extensions.worktreeConfig",
    ]);
    let enabled = if unset(&switch) {
        false
    } else {
        match String::from_utf8_lossy(&switch.stdout).trim() {
            "true" if switch.status.success() => true,
            "false" if switch.status.success() => false,
            _ => return Origin::Unavailable,
        }
    };
    (|| {
        let local = scope("--local")?;
        if !enabled {
            return Some(local);
        }
        combine(local, scope("--worktree")?)
    })()
    .unwrap_or(Origin::Unavailable)
}

#[test]
fn git_config_parser_follows_the_shared_fixtures() {
    for case in config_cases() {
        let scan = |bytes: Option<Vec<u8>>| match bytes {
            Some(bytes) => git_config::Scan::parse(&bytes),
            None => Some(git_config::Scan::default()),
        };
        let origin = (|| {
            let local = scan(case.config())?;
            let origin = local.origin()?;
            if !local.worktree_config()? {
                return Some(origin);
            }
            let worktree = scan(case.worktree_config.clone().map(String::into_bytes))?;
            combine(origin, worktree.origin()?)
        })()
        .unwrap_or(Origin::Unavailable);
        assert_eq!(outcome(&origin), case.expected(), "{}", case.name);
    }
}

#[test]
fn git_origin_and_the_installed_git_agree_with_the_shared_fixtures() {
    let temp = tempfile::tempdir().unwrap();
    for (index, case) in config_cases().into_iter().enumerate() {
        let root = temp.path().join(index.to_string());
        let git_dir = root.join(".git");
        bare_git_dir(&git_dir);
        if let Some(bytes) = case.config() {
            std::fs::write(git_dir.join("config"), bytes).unwrap();
        }
        if let Some(text) = &case.worktree_config {
            std::fs::write(git_dir.join("config.worktree"), text).unwrap();
        }
        // On Windows `git_origin` is the Git process itself, with a deadline.
        if cfg!(unix) {
            assert_eq!(
                outcome(&git_origin(&root)),
                case.expected(),
                "{}",
                case.name
            );
            let nested = root.join("nested");
            std::fs::create_dir(&nested).unwrap();
            assert_eq!(
                outcome(&git_origin_from_dir(&nested)),
                case.expected(),
                "{}",
                case.name
            );
        }
        if case.compare_with_git {
            assert_eq!(
                outcome(&git_says(&root)),
                case.expected(),
                "Git: {}",
                case.name
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn git_origin_resolves_git_files_and_refuses_unsafe_configuration() {
    use std::os::unix::fs::symlink;
    let temp = tempfile::tempdir().unwrap();
    let url = "https://example.com/example-org/example-project.git";
    let origin = format!("[remote \"origin\"]\n\turl = {url}\n");
    let present = |root: &std::path::Path| {
        assert_eq!(outcome(&git_origin(root)), ("present", Some(url)));
        assert_eq!(outcome(&git_says(root)), ("present", Some(url)));
    };
    let unavailable =
        |root: &std::path::Path| assert!(matches!(git_origin(root), Origin::Unavailable));
    let checkout = |name: &str| {
        let root = temp.path().join(name);
        std::fs::create_dir(&root).unwrap();
        root
    };

    // A `.git` file with a relative, then an absolute `gitdir`.
    let separate = temp.path().join("separate.git");
    bare_git_dir(&separate);
    std::fs::write(separate.join("config"), &origin).unwrap();
    let relative = checkout("relative");
    std::fs::write(relative.join(".git"), "gitdir: ../separate.git\n").unwrap();
    present(&relative);
    let absolute = checkout("absolute");
    std::fs::write(
        absolute.join(".git"),
        format!("gitdir: {}\r\n", separate.display()),
    )
    .unwrap();
    present(&absolute);

    let other = checkout("other");
    bare_git_dir(&other.join(".git"));
    std::fs::write(
        other.join(".git/config"),
        "[remote \"origin\"]\n\turl = https://example.com/other.git\n",
    )
    .unwrap();
    let subdirectory = absolute.join("subdirectory");
    std::fs::create_dir(&subdirectory).unwrap();
    let linked_subdirectory = other.join("linked-subdirectory");
    symlink(subdirectory, &linked_subdirectory).unwrap();
    present(&linked_subdirectory);

    let bare = other.join("nested.git");
    bare_git_dir(&bare);
    std::fs::write(bare.join("config"), &origin).unwrap();
    present(&bare);

    let broken = checkout("broken");
    bare_git_dir(&broken.join(".git"));
    std::fs::write(broken.join(".git/HEAD"), "").unwrap();
    std::fs::write(
        broken.join("package.json"),
        r#"{"repository":"wrong/upstream"}"#,
    )
    .unwrap();
    unavailable(&broken);
    let context = discover_repository_context(&broken);
    assert!(matches!(context.origin, Origin::Unavailable));
    assert!(context.package_json.is_none());

    // A linked worktree reads the shared configuration through `commondir`.
    let primary = checkout("primary");
    bare_git_dir(&primary.join(".git"));
    std::fs::write(primary.join(".git/config"), &origin).unwrap();
    let linked_git_dir = primary.join(".git/worktrees/linked");
    std::fs::create_dir_all(&linked_git_dir).unwrap();
    std::fs::write(linked_git_dir.join("HEAD"), "ref: refs/heads/linked\n").unwrap();
    std::fs::write(linked_git_dir.join("commondir"), "../..\n").unwrap();
    let linked = checkout("linked");
    std::fs::write(
        linked_git_dir.join("gitdir"),
        format!("{}\n", linked.join(".git").display()),
    )
    .unwrap();
    std::fs::write(
        linked.join(".git"),
        format!("gitdir: {}\n", linked_git_dir.display()),
    )
    .unwrap();
    present(&linked);

    // A `.git` file that names nothing usable.
    for (name, text) in [
        ("no-prefix", "../separate.git\n".to_owned()),
        ("empty-pointer", "gitdir: \n".to_owned()),
        ("missing-target", "gitdir: ../missing.git\n".to_owned()),
    ] {
        let root = checkout(name);
        std::fs::write(root.join(".git"), text).unwrap();
        unavailable(&root);
    }

    // A `.git` directory that is not a repository.
    let hollow = checkout("hollow");
    std::fs::create_dir(hollow.join(".git")).unwrap();
    std::fs::write(hollow.join(".git/config"), &origin).unwrap();
    unavailable(&hollow);

    // A symlinked configuration file is not followed.
    let symlinked = checkout("symlinked");
    bare_git_dir(&symlinked.join(".git"));
    symlink(separate.join("config"), symlinked.join(".git/config")).unwrap();
    unavailable(&symlinked);

    // A FIFO in place of the configuration file must not block.
    let fifo = checkout("fifo");
    bare_git_dir(&fifo.join(".git"));
    assert!(
        Command::new("mkfifo")
            .arg(fifo.join(".git/config"))
            .status()
            .unwrap()
            .success()
    );
    let started = std::time::Instant::now();
    unavailable(&fifo);
    assert!(started.elapsed() < std::time::Duration::from_secs(1));

    // The origin and the file are bounded.
    let sized = |name: &str, length: usize, padding: usize| {
        let root = checkout(name);
        bare_git_dir(&root.join(".git"));
        let url = format!("https://example.com/{}", "a".repeat(length - 20));
        std::fs::write(
            root.join(".git/config"),
            format!(
                "#{}\n[remote \"origin\"]\n\turl = {url}\n",
                " ".repeat(padding)
            ),
        )
        .unwrap();
        (root, url)
    };
    let (longest, url) = sized("longest", MAX_URL_BYTES, 0);
    assert!(matches!(git_origin(&longest), Origin::Present(raw) if raw == url));
    unavailable(&sized("too-long", MAX_URL_BYTES + 1, 0).0);
    unavailable(&sized("too-large", 64, 1_048_576).0);

    // Git's ownership rule: the user, or under sudo, root or the caller.
    assert!(git_config::owner_allowed(501, 501, None));
    assert!(!git_config::owner_allowed(0, 501, None));
    assert!(!git_config::owner_allowed(502, 501, Some(502)));
    assert!(git_config::owner_allowed(0, 0, None));
    assert!(git_config::owner_allowed(501, 0, Some(501)));
    assert!(!git_config::owner_allowed(501, 0, None));
    assert!(!git_config::owner_allowed(502, 0, Some(501)));
}
