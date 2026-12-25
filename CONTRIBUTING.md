# Contributing to QuinceJam

This guide covers the toolchain, the dev loop and the checks that run before a commit.

## Toolchain

Pick one of two ways to get the tools.

**Devcontainer.** Open the repository in the devcontainer (`.devcontainer/devcontainer.json`). It provides every tool below and runs `pnpm install` for you.

**Host install.** You need:

- Node 22, at the version in `.node-version`.
- pnpm, through corepack, so that `pnpm` resolves to the `packageManager` version in `package.json`.
- Rust, through `rustup`. A Homebrew `rust` formula does not work: it ignores `rust-toolchain.toml` and has no wasm32 target.
- Go 1.25.
- Docker, for the local Postgres and the self-host stack.

Then run once, from the repository root:

```bash
corepack enable
rustup toolchain install   # installs what rust-toolchain.toml names
pnpm install
```

`wasm-pack` comes with `pnpm install`.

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

Commit messages follow Conventional Commits with the package as scope, for example `feat(api): add board export`.
