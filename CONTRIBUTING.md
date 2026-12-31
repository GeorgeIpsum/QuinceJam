# Contributing to QuinceJam

This guide covers the toolchain, the dev loop and the checks that run before a commit.

## Toolchain

Pick one of two ways to get the tools.

**Devcontainer.** Open the repository in the devcontainer (`.devcontainer/devcontainer.json`). It provides every tool below and runs `pnpm install` for you.

**Host install.** You need:

- Node 22, at the version in `.node-version`.
- pnpm, through corepack, so that `pnpm` resolves to the `packageManager` version in `package.json`.
- Rust, through `rustup`. A Homebrew `rust` formula does not work: it ignores `rust-toolchain.toml` and has no wasm32 target.
- Go 1.26.12, the version in `go.work`.
- `wasm-pack` 0.15.2, installed with Cargo (below).
- Docker, for the local Postgres and the self-host stack.

Then run once, from the repository root:

```bash
corepack enable
rustup toolchain install   # installs what rust-toolchain.toml names
cargo install wasm-pack --version 0.15.2 --locked
pnpm install
```

`wasm-pack` builds `packages/doc-engine-wasm`. `cargo install` compiles it from crates whose checksums Cargo verifies. Its npm package is not used: that one downloads the binary with no checksum.

During a build, `wasm-pack` downloads two more tools when it does not find them on `PATH`, also with no checksum: the `wasm-bindgen` CLI, at the version of the `wasm-bindgen` crate in `Cargo.lock`, and `wasm-opt` from binaryen. CI puts checked copies of all three on `PATH` and fails if `wasm-pack` downloaded anything. To do the same on a host install:

```bash
cargo install wasm-bindgen-cli --version 0.2.131 --locked   # the wasm-bindgen version in Cargo.lock
brew install binaryen                                       # or the binaryen package of your system
```

## Run it

```bash
cp apps/api/.dev.vars.example apps/api/.dev.vars
cp apps/rt/.dev.vars.example apps/rt/.dev.vars
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Open `http://localhost:5173`.

`pnpm dev` starts three things:

- One `wrangler dev` process for web, api, rt and jobs on port 8787, with `--persist-to .wrangler/state` at the repository root. It is a single process so that `script_name` Durable Object bindings and service bindings resolve.
- Vite on `http://localhost:5173`, proxying `/api` and `/rt` to port 8787.
- The wasm watcher, which rebuilds `crates/qj-doc` when it changes.

## Postgres

By default the Workers use the local container from `pnpm db:up`. They reach it through the `localConnectionString` of their Hyperdrive bindings in `wrangler.jsonc`: `HYPERDRIVE` on api, rt and jobs, and `HYPERDRIVE_NOCACHE` on api.

To use a Neon dev branch instead, set one variable per binding name, both to the direct URL of the branch, and migrate the same database:

```bash
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="<direct branch URL>"
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_NOCACHE="<the same URL>"
DATABASE_URL="<the same URL>" pnpm db:migrate
pnpm dev --env-mode=loose
```

Wrangler reads one variable per binding name, so both must be set. The `--env-mode=loose` flag is needed because Turborepo otherwise hides variables that `turbo.json` does not list, and wrangler would silently keep using the local container.

Other database commands:

- `pnpm db:down` stops the container.
- `pnpm db:generate` writes a Drizzle migration from the schema.
- `pnpm db:studio` opens Drizzle Studio.

## Blobs, mail and AI

**Blobs.** By default the `BLOBS` binding is the R2 simulator of `wrangler dev`, stored under `.wrangler/state`. It is for development only. To exercise the S3 driver instead, start the local MinIO:

```bash
docker compose -f dev/compose.yml up -d minio
```

Create a bucket named `qj-blobs` in its console at `http://127.0.0.1:9001` (user and password `minioadmin`), then add these lines to `apps/api/.dev.vars` and `apps/rt/.dev.vars`, and to `apps/jobs/.dev.vars` so that background jobs read the same store:

```bash
BLOB_DRIVER=s3
S3_ENDPOINT=http://127.0.0.1:9000
S3_REGION=us-east-1
S3_BUCKET=qj-blobs
S3_ACCESS_KEY_ID=minioadmin
S3_SECRET_ACCESS_KEY=minioadmin
S3_FORCE_PATH_STYLE=true
```

**Mail.** `MESSENGER_DRIVER=console` is the development default. It prints each message as one JSON log line; copy the magic link from the terminal.

**AI.** `QJ_AI_DRIVER=none` is the development default. For a local model, Ollama runs behind the AI shim of the self-host stack (the `ollama` compose profile, described in `docs/selfhost/README.md` once Plan 07 lands).

## Everyday commands

- `pnpm build` builds every package, crate and Go module.
- `pnpm lint` runs Biome, clippy and `go vet`.
- `pnpm check` runs `tsc` on the TypeScript packages and `cargo check` on the crates.
- `pnpm test` runs vitest in the Workers pool, `cargo test` and `go test`.
- `pnpm test:e2e` runs Playwright against `wrangler dev`.
- `pnpm format` formats TypeScript, JSON, Rust and Go.
- `pnpm gen` regenerates the OpenAPI document, the SDKs, the feature types and the protocol types.
- `pnpm gen:check` regenerates everything and fails when the committed output is stale.
- `pnpm size` reports bundle sizes.
- `pnpm selfhost:dev` runs the self-host Miniflare bootstrap locally.
- `pnpm selfhost:up` starts the self-host compose stack.
- `pnpm selfhost:down` stops it.

For the document engine, this reruns the crate's tests on every change, in under a second:

```bash
cargo watch -x 'test -p qj-doc'
```

On a host install, get it first with `cargo install cargo-watch --locked`.

## Before you commit

`pnpm install` installs the lefthook pre-commit hook. It runs Biome on staged files, `cargo fmt --check`, `go vet` and `turbo run check --affected`.

The whole gate, which CI also runs, needs the local Postgres:

```bash
pnpm db:up
pnpm turbo run lint check test build
```

## Dependencies and supply chain

- Every npm version is an exact version in the catalog of `pnpm-workspace.yaml`. A `package.json` says `catalog:` or `workspace:*` and nothing else. The conformance tests in `packages/config/test` pin the catalog entries the design depends on, so a change that moves one of them updates the test in the same pull request.
- Installs use `pnpm install --frozen-lockfile`. When pnpm resolves a version, `pnpm-workspace.yaml` makes it refuse one younger than three days (`minimumReleaseAge`), a trust downgrade (`trustPolicy`) and a transitive dependency that does not come from the registry (`blockExoticSubdeps`). An unreviewed build script fails every install (`strictDepBuilds`).
- A frozen install resolves nothing, so on pnpm 10 it does not apply those three rules to a version the lockfile already holds, and a lockfile written elsewhere under weaker settings would install. The `deps` job of CI closes that with `pnpm dedupe --check`, which resolves every dependency again under the settings. It also fails when `pnpm dedupe` would change the lockfile: run `pnpm dedupe` and commit the result. (pnpm 11.3 and later verify the lockfile on every install.)
- The trust policy has one exception, under `trustPolicyExclude` with its reason: `undici-types@6.21.0`, which every `@types/node` 22 requires and which was published without the provenance of earlier versions. Another exception needs the maintainer's agreement.
- For an urgent fix, add the exact `name@version` to `minimumReleaseAgeExclude` in the same pull request and say why. A name without a version, or a version the lockfile does not hold, fails the conformance tests. Delete the entry once the version is three days old.
- A new dependency with a build script must be added to `allowBuilds` in `pnpm-workspace.yaml` with `true` or `false` and a comment line above it that gives the reason. `package.json` holds no build-script setting. Only lefthook runs one today, to install the pre-commit hook; esbuild and workerd work without theirs.
- Dependabot (`.github/dependabot.yml`) checks every week: npm, the Cargo workspace, the Rust release in `rust-toolchain.toml`, the Go workspace, the Dockerfile and the compose file under `dev/`, the devcontainer features and the GitHub Actions. It proposes a version once it has been out for 7 days (14 for a major of npm, Cargo or Go) and opens one pull request per ecosystem; for npm, Cargo and Go that pull request holds the minor and patch updates, and each major update comes alone. The versions the design freezes (`workerd`, `miniflare`, `@cloudflare/workers-types`, `loro-crdt` and the `loro` crate) are kept out of those grouped pull requests: each gets one of its own, which fails its conformance test until the pin is moved on purpose. So is the `wasm-bindgen` crate: its pull request fails `verify` until the `wasm-bindgen` CLI is moved to the same version in the three places named below. Security updates do not wait. A Dockerfile or compose file in a directory that file does not list fails the conformance tests: add the directory.
- Every image is pinned by tag and digest together (`postgres:18.7@sha256:...`): the `FROM` lines of every Dockerfile, the `image:` lines of every compose file and the base image of the devcontainer. The tag says which release it is, the digest is what gets pulled, and the conformance tests fail on an image without both. To read a digest: `docker buildx imagetools inspect <image>:<tag> --format '{{json .Manifest.Digest}}'`.
- Actions are locked in `.github/workflows/actions.lock`. A `uses:` line names a full release tag (`actions/checkout@v7.0.1`), never a major tag or a branch, and the lockfile records the commit behind it. After adding or changing any `uses:` line, run `gh actions-lock` (GitHub CLI extension `github/gh-actions-lock`) and commit the lockfile. Never edit it by hand. Dependabot regenerates the matching lockfile entry in its own pull requests; if one arrives without it, run `gh actions-lock` on that branch.
- The `workflows` job of CI lints the workflows with actionlint and zizmor (pedantic persona; any finding fails) and checks the lockfile with `gh actions-lock --verify --fail-on-warning`. An ignore goes in `.github/zizmor.yml` with a reason. To run them before pushing: `actionlint`, `uvx zizmor@<the version in ci.yml> --persona pedantic .` and `gh actions-lock --verify`.
- The `deps` job of CI fails on a known advisory: `pnpm audit --audit-level high` for npm (every dependency, development ones included, because they run on developer machines and in CI), `govulncheck` for each Go module (after `go mod verify` and `go mod tidy -diff`), and `cargo deny --locked check advisories sources` for `Cargo.lock`, configured in `deny.toml`, which also fails on a crate that does not come from crates.io (a git dependency or another registry). Every check of the job runs even when an earlier one failed. A new advisory turns the job red on every branch until the version is raised; raise it in a commit of its own. An advisory is ignored only when no fixed version exists, by its id and with the reason in a comment: under `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml` or under `ignore` in `deny.toml`. govulncheck has no ignore list; it reports only vulnerabilities the code calls.
- Versions Dependabot does not update, bumped by hand:
  - `.node-version`, together with the Node version in `.devcontainer/devcontainer.json` and `engines.node` in `package.json`.
  - `packageManager` in `package.json`, together with `pnpmVersion` in the devcontainer.
  - The Go version in `go.work`, in the three `go.mod` files and in the devcontainer: one exact patch release of a line Go still supports, the same in all five places. Raise it when a newer patch is out or when `govulncheck` reports the standard library.
  - The `pnpm.overrides` pair in `package.json`, which must equal the catalog versions of `workerd` and `miniflare`.
  - The three `miniflare>` entries of `pnpm.overrides`. Miniflare 4 requires `sharp`, `undici` and `ws` at exact versions that have high advisories; the entries replace them with patched versions of the same release lines. Raise an entry when `pnpm audit` reports its package again, and delete all three with the move to Miniflare 5.
  - The base image of the devcontainer, tag and digest.
  - The tools of `.devcontainer/post-create.sh` (cargo-watch, uv, and the wasm tools named below), with the SHA-256 of each archive for both architectures.
  - The tools CI downloads, in `.github/workflows/ci.yml`: actionlint, gitleaks, cargo-deny, wasm-pack, wasm-bindgen and binaryen (`wasm-opt`), each with the SHA-256 of its Linux archive (the `digest` of the release asset, `gh api repos/<owner>/<repo>/releases/tags/<tag> --jq '.assets[] | {name, digest}'`), and the versions of zizmor and govulncheck.
  - `wasm-pack` and `wasm-bindgen` in three places each: the CI step, the `cargo install` lines above and the devcontainer. The `wasm-bindgen` CLI must equal the `wasm-bindgen` crate in `Cargo.lock`; the CI step and a conformance test fail when a crate update leaves it behind. binaryen stays at the release `wasm-pack` would download itself.
- `rust-toolchain.toml` names one exact Rust release, which `rustup` installs in CI and on every machine. Dependabot proposes the next one. Crate versions are pinned by `Cargo.lock`.

## Secrets

Never commit credentials, `.dev.vars` or `.env` files, keys or certificates. `.gitignore` covers them, including the per-environment files of Wrangler (`.dev.vars.staging`, `.env.staging`); a conformance test checks the rules with `git check-ignore`. The committed `.dev.vars.example` files hold fixed development values and nothing else.

The `secrets` job of CI runs gitleaks over the whole history with `.gitleaks.toml` (locally: `gitleaks git --redact .`). A confirmed false positive is allowlisted there by its exact value, or by its fingerprint in `.gitleaksignore`, in both cases with a comment that gives the reason. GitHub secret scanning and push protection are enabled on the repository.

## Commits

Commit messages follow Conventional Commits with a scope: `type(scope): subject`, for example `feat(api): add board export`. The scope is the workspace member the change belongs to (`api`, `rt`, `db`, `qj-doc`, `go`), or the area for a change outside one (`ci`, `deps`, `spec`, `plans`, `repo`).

Commits must be signed (GPG or SSH): `main` rejects unsigned commits, force pushes and deletion, and nobody is exempt.

## Pull requests

Changes arrive as pull requests against `main`, with every CI job (`verify`, `deps`, `workflows` and `secrets`) green before the merge. GitHub enforces the pull request and the four checks through the `main-pull-requests` ruleset; the repository admin can bypass it, and every bypass is logged. [docs/repository-settings.md](docs/repository-settings.md) lists every GitHub setting this guide relies on, which of them are in place, and the command that reads each one back. Workflows of pull requests from outside contributors wait for the maintainer's approval before they run. The pull request template lists what to check. Changes are reviewed against the specs and plans in [docs/superpowers/](docs/superpowers/).

## License

QuinceJam is licensed under the GNU General Public License, version 3 only (SPDX `GPL-3.0-only`); the text is in [LICENSE](LICENSE). Every `package.json` and the Cargo workspace declare it, and the conformance tests fail on a manifest that does not. A contribution is accepted under the same license, and a new dependency must be compatible with it.

## Security

Report vulnerabilities as described in [SECURITY.md](SECURITY.md), not in public issues or pull requests.
