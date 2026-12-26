<!-- One-line summary of the change -->

## Checklist

- [ ] `pnpm turbo run lint check test build` passes (start Postgres first with `pnpm db:up`)
- [ ] Generators rerun and their output committed if a route, a schema, `spec/features.yaml` or a protocol frame changed (`spec/openapi.json`, `packages/entitlements/src/types.ts`, `packages/db/src/seed.ts`, `packages/protocol/json-schema/`); no generated file edited by hand. CI does not check this yet, and `pnpm gen` fails at its SDK step until that step exists: run `pnpm turbo run gen --filter=@quincejam/api --filter=@quincejam/protocol --filter=@quincejam/entitlements`
- [ ] `spec/ws-protocol.md` updated if a frame, a close code or a realtime REST status changed
- [ ] Every new npm version comes from the catalog in `pnpm-workspace.yaml`; a dependency with a build script is listed under `allowBuilds` with a reason
- [ ] `gh actions-lock` rerun if a `uses:` line changed
- [ ] No secrets, credentials or deployment data
