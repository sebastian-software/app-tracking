# Contributing

Thanks for helping with app-tracking. Questions, corrections, and integration
ideas are welcome in [GitHub issues](https://github.com/sebastian-software/app-tracking/issues).
Please report security problems privately as described in the
[security policy](SECURITY.md), not in a public issue.

## Ground rules

The [repository instructions](AGENTS.md) apply to every change. In short:

- **Use US English** for code comments, documentation, commit messages,
  issues, and pull requests.
- **Keep the Rust and Node.js clients in step.** The crate in
  `crates/app-tracking` and the package in `packages/node-client` implement
  the same client contracts. Before you change a client feature, bug fix,
  default, or service contract, look at both, and implement shared behavior in
  both in the same PR. API names and runtime mechanisms may differ; observable
  behavior must agree.
- **Test the same scenarios in both clients.** Prefer shared fixtures in
  `contracts/` for language-independent contracts. Keep runtime-specific tests
  local to each client.
- **Make gaps visible.** If a justified exception or staged delivery leaves a
  difference, record its reason, affected behavior, acceptance criteria, and
  tracking issue in [the parity notes](docs/client-parity.md), and mention it
  in the PR.
- **Keep the entry points current.** Update the
  [README capability table](README.md#rust-and-nodejs-side-by-side) and the
  [paired examples](docs/client-comparison.md) in the same PR as a client
  capability or API change, with examples for both languages.
- **Describe both clients in the PR.** Report the Rust and Node.js
  implementation and validation status separately, or say that one isn't
  affected.

Both clients share one product version, release PR, tag, and changelog. See
the [release guide](docs/releasing.md).

## Set up

Use the Node.js version in [`.node-version`](.node-version) and the pnpm
version in the `packageManager` field of [`package.json`](package.json). The
Rust toolchain version is the workspace `rust-version` in
[`Cargo.toml`](Cargo.toml); CI installs that exact version.

```sh
pnpm install --frozen-lockfile --ignore-scripts
```

`pnpm dev` starts the service locally on `http://127.0.0.1:8787`. The
[README](README.md#try-the-service-locally) shows a first request.

## Checks

### Service and repository

```sh
pnpm check
```

This runs `pnpm format:check`, `pnpm typecheck`, `pnpm test`, and `pnpm build`,
then the build and storage bundle checks. Run `pnpm format` to fix formatting.
CI also runs `node scripts/check-reporting-browser.ts` after
`pnpm exec playwright install --with-deps chromium`.

### Node.js client

```sh
pnpm test:node-client
```

This builds and packs the npm artifact, installs it, and runs the package
tests against it. Some tests build the Rust `unified-client-fixture` example,
so they need Cargo. See the
[Node client guide](packages/node-client/README.md#build-and-verify).

### Rust client

From the repository root, with the toolchain from `Cargo.toml`:

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets --all-features -- -D warnings
cargo test --locked --workspace
cargo build --locked --examples
node scripts/check-rust-consumer.ts
node scripts/check-rust-telemetry.ts
node scripts/check-rust-background.ts
RUSTDOCFLAGS="-D warnings" cargo doc --locked --workspace --no-deps
cargo package --locked -p app-tracking
```

The [Rust client guide](docs/rust-client.md#verification-and-release) explains
what the consumer checks cover.

### Storage

The PostgreSQL integration suite needs a disposable database with a migration
owner and an unprivileged runtime role:

```sh
MIGRATION_DATABASE_URL=... MIGRATION_OWNER_ROLE=app_tracking_owner RUNTIME_DATABASE_URL=... RUNTIME_ROLE=... pnpm test:storage
```

CI runs it against a PostgreSQL service container. See
[storage proof](docs/storage-proof.md#reproducible-database-tests) for the setup.

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/) such as
`fix(clients): ...`, `feat: ...`, or `docs: ...`. Release Please builds the
changelog and the next version from them, so write a title that explains the
user-visible change. Use synthetic identifiers in examples and tests, never
real telemetry or private infrastructure details.
