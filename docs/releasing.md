# Releasing app-tracking

Rust and Node.js are artifacts of one product. They share one version, one
Release Please PR, one `app-tracking-v<VERSION>` tag, one root `CHANGELOG.md`,
and one GitHub release. The Bunny service continues to deploy main-branch
commits through its deployment workflow. The private root Node package contains
build tooling and follows the product version without being published.

The project owns its [Release Please configuration](../release-please-config.json)
and [publication workflow](../.github/workflows/publish.yml). Shared infrastructure
guidance lives in [project-infra](https://github.com/sebastian-software/project-infra).
The native Rust strategy owns the real root Cargo package and `Cargo.lock`.
Rust source stays in `crates/app-tracking` through explicit library and example
paths. Typed JSON extra-file updaters synchronize `package.json` and
`{apps,packages}/*/package.json`. There is no separate Node release component or
`cargo-workspace` plugin.

Release Please owns `CHANGELOG.md`. Its generated Markdown is narrowly excluded
from Oxfmt in `.prettierignore`, since Release Please regenerates that output on
PR updates. All authored Markdown remains subject to formatting checks.

## Normal flow

1. Use Conventional Commit PR titles and squash commits. `fix:` produces a
   patch, `feat:` a minor, and breaking changes follow the configured pre-1.0
   policy. Changes anywhere in the repository contribute to the product release.
   Documentation and CI changes alone do not require a release.
2. After a push to `main`, `.github/workflows/publish.yml` runs Release Please.
   Its release PR updates root `Cargo.toml`, `Cargo.lock`, `CHANGELOG.md`, both
   Node manifests, and `.release-please-manifest.json` together. Review the
   shared version, notes, and CI before merging.
3. Merging the PR creates the tag and GitHub release. Each registry has a build
   job and a publish job. All four consume the same release signal and check
   out that exact tag. The build jobs run without `id-token` and outside the
   `release` environment, so the third-party build tooling they execute never
   holds publishing credentials. `build-crate` packages and verifies the crate
   at the workspace MSRV. `build-npm` builds ESM, CommonJS, declarations, and
   the worker, packs a single JavaScript archive, and runs the client tests
   against that exact archive. Tags through `app-tracking-v0.12.1` predate that
   test hook, so recovering one of them tests a separately packed copy. Those
   versions are already on npm, and recovery only accepts an archive whose
   integrity matches the published one.
   Each uploads its archive as a workflow artifact and records its checksum.
   No platform packages or native binaries are published.
4. The publish jobs hold `id-token: write` and the approval-gated `release`
   environment. They install no project dependencies and compile nothing.
   `publish-npm` downloads the tested archive, checks its SHA-512 integrity against
   the build output, then `scripts/ci/check-npm-archive.ts` requires the
   plain `npm pack` layout (conservative path names only, so npm's path
   normalization can't map a second entry onto the checked manifest) and
   checks the packed name, version, and `publishConfig` against the tag, then publishes exactly
   that file with npm Trusted Publishing and provenance. `cargo publish` can
   only package from source, so `publish-crate` repackages the tag with
   `--no-verify` (no compilation, no build scripts), requires the result to be
   byte-identical to the verified build artifact, and publishes it with
   `--no-verify` through crates.io OIDC. Crate packaging is deterministic;
   recovery already relies on that when it compares checksums.
5. Each publish job verifies its published archive against the registry checksum.
   npm can accept an upload before its processing makes the version readable.
   The npm verification step allows a five-minute processing window, checking
   every ten seconds while the version returns `404`. Registry errors and
   mismatched archives still fail immediately; this wait never republishes.
6. After the build and publish jobs finish (even if one failed), `verify-parity`
   (`scripts/ci/verify-registry-parity.ts`) queries crates.io and npm for the
   released tag version with bounded retries for indexing propagation delay.
   Any divergence between the two registries fails loudly and prints the
   `recover_tag` recovery command. Legacy tags that predate the public Node
   package verify crates.io only.

GitHub release creation, crates.io publication, and npm publication are separate
operations. A failed publish leaves a failed workflow and a GitHub release;
recover it with the same tag rather than another version bump. Tags and
published package versions are never overwritten.

## One-time configuration

- Make the organization Actions secret `RELEASE_PLEASE_TOKEN` available to this
  repository. The dedicated token lets release PRs trigger normal PR CI and needs
  repository contents, issues, and pull-request write permissions.
- Create the GitHub `release` environment with a deployment branch rule for
  `main` only, no tags, and a required release reviewer. Only the two publish
  jobs use it. Approve them after checking the release tag and the passing
  build jobs. Recovery requires approval too.
  Switch both trusted publishers when these workflow changes reach `main`,
  before merging the next release PR. Remove any unrestricted publisher
  for this workflow and verify both publications on the next release.
- In crates.io, open **app-tracking → Settings → Trusted Publishing**. Configure
  owner `sebastian-software`, repository `app-tracking`, workflow `publish.yml`,
  and environment `release`.
- npm requires an existing package before a Trusted Publisher can be configured.
  Publish the one-time `@sebastian-software/app-tracking@0.5.0-bootstrap.0`
  placeholder manually with `--access public --tag bootstrap`. It contains no
  client implementation and is separate from the functional product releases.
  The first functional npm release was `0.6.0`, shared with the Rust crate.
- In npm, open **@sebastian-software/app-tracking → Settings → Trusted Publisher**.
  Select GitHub Actions, organization `sebastian-software`, repository
  `app-tracking`, workflow filename `publish.yml`, and environment `release`. Enable
  **Allow npm publish**, since this workflow publishes directly. Configure it
  shortly before the first automated release: a new publisher must successfully
  publish within two days. See the [npm Trusted Publishing documentation](https://docs.npmjs.com/trusted-publishers/).

Only the two publish jobs use `id-token: write`; neither needs a long-lived
registry token. The build jobs have read-only repository access and no OIDC
permission. Both Node jobs pin the same npm CLI, which packs the archive and
supports Trusted Publishing. A passing PR check does not verify registry-side
publisher configuration.

## Recover a failed publication

Run **Release** on `main` with `recover_tag` set to an existing public stable tag,
for example `app-tracking-v0.6.0`. Recovery validates that the GitHub release is
published and stable. Publication checks require the tag and package versions to
match. Automation is checked out separately from the tagged source so a workflow
fix can recover an older release. Tags that predate the public Node package skip
npm publication and can still recover their crate. Recovery rebuilds both
archives in fresh build jobs; it never reuses artifacts from an earlier run.

If a registry already contains the same usable version and exact archive
checksum, its job skips publication and succeeds. A checksum mismatch,
yanked/deprecated version, network error, or unexpected response fails visibly.
Only an explicit registry `404` permits publication.

Before publishing to npm, `scripts/ci/npm-dist-tag.ts` compares the release
version against the registry's current `latest` dist-tag using strict SemVer
precedence. It publishes with `--tag latest` only when the package is
unpublished or the release version is greater than or equal to the current
`latest`. Recovering an older release tag publishes under `--tag recovery` so
`npm install @sebastian-software/app-tracking` never moves backwards.

After recovery, verify the workflow, GitHub release, both registry versions, and
checksums. A consumer rollout remains a separate step.

## Release history and migration

The existing Rust releases through `app-tracking-v0.5.0` remain unchanged. The
single root manifest starts at `0.5.0`, matching the Cargo package and both Node
manifests. The bootstrap boundary is the existing `0.5.0` release commit,
`4038485ffbd4686c3dc3e11100798aeb393c669a`. The Node feature merged afterward
therefore contributes to the next product release. Moving the existing changelog
to the root preserves its history and links to earlier tags.

The release-plan check runs the action's actual pinned Release Please
implementation. It verifies that Rust, Node, and service feature commits each
produce one release PR, update all versions, respect the previous release
boundary, include future Node packages matched by the glob, and produce a shared
patch after the first automated product release.
