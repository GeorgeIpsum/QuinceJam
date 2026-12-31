# Foundation Plan 04: Realtime (protocol frames, DO schema, BoardRoom, WorkspaceMeter, Signaling) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the `qj-rt` Worker: two clients exchange Loro updates through a `BoardRoom` Durable Object, snapshots land in blob storage, per-workspace quotas are metered, peer rooms can signal, and every limit is rejected with the standard error.

**Architecture:** `packages/protocol` gains the binary frame codec (type byte plus raw engine bytes or plain MessagePack) and its JSON Schema export. `apps/rt` is one Hono router in front of three SQLite-backed Durable Objects. `BoardRoom` treats document bytes as opaque behind a `SyncEngine` seam (`LoroEngine` is the only engine), keeps all per-socket state in WebSocket attachments so it can hibernate, and persists only from its alarm: one coalesced update row per flush, a chunked snapshot plus a blob object plus a `board.snapshotted` queue message when a threshold is hit. `WorkspaceMeter` holds strict counters in SQLite, caches entitlement inputs from Postgres for 5 minutes and flushes dirty counters on a 60 second alarm. `Signaling` relays `SIGNAL` frames and holds nothing.

**Tech Stack:** TypeScript (strict, ESM), Cloudflare Workers and Durable Objects (SQLite storage, WebSocket Hibernation API, alarms, RPC), Hono 4.13.28, `loro-crdt` 1.17.1 (`loro-crdt/web` entry, wasm imported as a module), `msgpackr` 2.1.5, zod 4.6.7, Drizzle 0.45.4 over postgres.js through Hyperdrive (WorkspaceMeter only), vitest 4.1.12 with `@cloudflare/vitest-pool-workers` 0.19.1.

**Spec:** `/Users/g1n/lib/QuinceJam/docs/superpowers/specs/2026-10-31-foundation-design.md` (sections 5.2, 7, 8, 14) and the binding contract `/Users/g1n/lib/QuinceJam/docs/superpowers/plans/2026-12-25-foundation-00-index.md` (sections 4.5, 5.5, 5.6, 5.7, 5.9, 5.10, 5.11, 5.12, 6.4, 8). Read both before starting. Where they disagree the contract wins.

## Order and stubs

Plans 01 (monorepo, `apps/rt` skeleton, `wrangler.jsonc`, `@quincejam/config`, `@quincejam/log`), 02 (`@quincejam/db`, `@quincejam/entitlements`, `dev/compose.yml`) and 03 (`@quincejam/auth/ticket`, `@quincejam/auth/testing`, `@quincejam/adapters`, `@quincejam/protocol/{errors,constants,rpc,queue,webhooks}`) must land first. Nothing in this plan edits their files except `packages/protocol/package.json` (one dependency) and `apps/rt/**`, which this plan owns.

If this plan runs before one of them, use the contract-first fallback (contract rule 4): create the missing file with exactly the declarations in the contract and bodies `throw new Error("not implemented: plan NN")`. Tests that need the real thing (ticket signing, Postgres) cannot pass until the owner lands.

What stays stubbed in this plan's tests, per contract section 1.2:

- The jobs consumer of `board.snapshotted`: tests assert only the message handed to the `EVENTS` queue.
- The api: tickets come from `mintTestTicket` in `@quincejam/auth/testing` (and `mintTicket` from `@quincejam/auth/ticket` for the expired case).

## Global Constraints

- Package names, binding names, signatures, routes and error codes come from the contract and are copied exactly. `RtEnv` is contract 4.5 verbatim.
- All npm versions are `"catalog:"`. This plan adds no catalog entry.
- Compatibility date `2026-07-30`, flags `["nodejs_compat"]`. `web_socket_auto_reply_to_close` is therefore on: the runtime answers Close frames itself.
- Durable Objects are `storage: "sqlite"`. No `migrations` array. D1 and KV are not used anywhere.
- "The realtime Worker never opens a database connection. Everything it needs rides in the ticket." The only code in `apps/rt` that may import `@quincejam/db` (other than `@quincejam/db/keys`) is `apps/rt/src/meter/**`.
- "The BoardRoom treats document bytes as opaque." Only `apps/rt/src/sync/loro-*.ts` imports `loro-crdt`.
- `LoroEngine` uses only JavaScript export modes of `loro-crdt` (`snapshot`, `update` from a version vector). `loro-crdt` stays on the same minor as the Rust `loro` crate (1.17).
- Persistence is alarm-driven only. No `setTimeout` or `setInterval` in any Durable Object (timers block hibernation).
- In-memory state is assumed lost at any time. Everything needed after a wake comes from SQLite or the socket attachment.
- Platform limits honored: 16,384 byte attachments, 10 tags per socket, 2 MB SQLite rows (900 KB chunks), 1 MiB incoming frames by policy (the platform allows 32 MiB).
- Frame type bytes: `HELLO 0x01, UPDATE 0x02, SYNC 0x03, SYNC_REPLY 0x04, SNAPSHOT_REQ 0x05, SNAPSHOT 0x06, PRESENCE 0x10, JOIN 0x11, LEAVE 0x12, SIGNAL 0x20, ERROR 0x7f`. MessagePack bodies are plain MessagePack: maps with string keys, `bin` for bytes, no extension types, no msgpackr records.
- Close codes: 4401 (revoked or unauthorized), 4410 (room closed), 1008 (rate), 1009 (too large), 1011 (internal). Denials use `ENTITLEMENT_EXCEEDED` with `feature_key`, `current`, `limit`, HTTP 429.
- Blob key for snapshots: `boards/{board_id}/snap/{seq}.loro`, always built with `blobKeys.boardSnapshot` from `@quincejam/db/keys`.
- A ticket is a bearer credential. No log line may contain a request query string or an `Authorization` header.
- Every default-export handler is wrapped with `withSentry`, every DO class is exported through `sentryDurableObject` (both from `@quincejam/log`).
- Conventional Commits with the package as scope. No em dashes in code comments or docs. Biome: 2 spaces, double quotes, semicolons, trailing commas, width 100.

## Review Focus

Failure modes the spec implies but does not spell out, most likely first. Each has a pinned test in the named task.

1. **Ghost sockets on reconnect.** A client on a flaky network reconnects before its old socket is seen as closed. Expected: a new socket with the same `cid` and `uid` replaces the old one, takes no second editor slot, causes no `LEAVE`, and (for a Signaling host) does not tear the room down. Tests: Task 6 "a reconnect with the same cid", Task 11 "a host reconnect".
2. **Blob store down during a snapshot.** Expected: the board keeps working, the snapshot stays in SQLite, no `board.snapshotted` is sent, and the upload is retried from the alarm. On first open with an empty SQLite, a failed blob probe must refuse the connection instead of starting an empty document over an existing snapshot. Tests: Task 8 "keeps the snapshot in SQLite and retries", "a failed blob probe".
3. **An update that arrives while the alarm is awaiting I/O.** Expected: it is neither lost nor folded silently into a snapshot it was not part of, and a new flush alarm is armed. Test: Task 8 "an update that arrives while the snapshot is uploading".
4. **Postgres unavailable to the meter.** Expected: an expired cache entry is served stale; with no cache the check fails with `UPSTREAM_FAILED` and counts nothing; a counter changed while a flush is in flight stays dirty. Tests: Task 9 "Postgres down", "a check that lands during a flush".
5. **Malformed input on an open socket.** Text frames, unknown type bytes, truncated MessagePack, server-only frame types, a garbage version vector, a zero-length message. Expected: a non-fatal `BAD_FRAME`, the connection stays up, never a 1011. Test: Task 7 "malformed input is a non-fatal BAD_FRAME".

## Values this plan fixes

The spec gives these loosely or not at all. They live in `apps/rt/src/constants.ts` and are asserted in Task 5.

| Constant | Value | Source |
|---|---|---|
| `FLUSH_DELAY_MS` | `2_000` | spec 8.2 "schedule a flush alarm in 2 s" |
| `SNAPSHOT_MAX_UPDATE_ROWS` | `200` | spec 8.2 |
| `SNAPSHOT_MAX_UPDATE_BYTES` | `1_000_000` | spec 8.2 "1 MB" (decimal chosen) |
| `SNAPSHOT_ACTIVITY_MS` | `60_000` | spec 8.2 "60 s of activity": age of the oldest unsnapshotted update row |
| `SNAPSHOT_CHUNK_BYTES` | `900_000` | spec 5.2 "900 KB chunks" (decimal chosen) |
| `BLOB_RETRY_MS` | `30_000` | this plan |
| `ATTACHMENT_MAX_BYTES` | `16_384` | spec 8.2, platform limit |
| `ENT_CACHE_TTL_MS` | `300_000` | spec 7 "cached 5 minutes" |
| `METER_FLUSH_MS` | `60_000` | spec 7 "60-second alarm" |
| `LIFETIME_PERIOD_START` | `"1970-01-01"` | contract 5.1 |

`MAX_FRAME_BYTES` (1,048,576) and `FRAMES_PER_SECOND` (120) come from `@quincejam/protocol/constants`.

Behavioral decisions (each is implemented and tested in the task named):

- A snapshot also runs when the alarm finds no sockets and at least one update row (Task 8). Without it a session shorter than 60 s would never reach blobs and `boards.snapshot_key` would stay stale.
- A coalesced flush larger than `SNAPSHOT_CHUNK_BYTES` is written as a snapshot, not as an update row, because the 2 MB row limit applies to update rows too (Task 8).
- `updates.seq` is assigned explicitly as `max(snapshot_seq, MAX(seq)) + 1` so it stays monotonic after a restore from blobs (Task 5).
- `updates.author` is the uid when one user contributed to the flush, otherwise the literal `"multi"` (Task 8).
- `size_bytes` is the persisted size: snapshot bytes plus update row bytes (Task 5).
- The meter caches entitlement inputs (plan, features, overrides), not the resolved object, so `used` is always live (Task 9).
- Errors thrown across Durable Object RPC lose their class and prototype methods (the caller gets a plain `Error`, so `isQjError` is false for it). Own properties such as `code` survive only because compatibility date `2026-07-30` turns on `enhanced_error_serialization` (default from 2026-04-21, Workers RPC error-handling docs); the contract must not depend on that flag, so every `QjError` thrown from an RPC method has a message that starts with `"<CODE>: "` (Tasks 9, 10).
- Verified library facts this plan relies on (checked 2026-12-25 against the pinned packages): `loro-crdt@1.17.1` exports `loro-crdt/web` and `loro-crdt/web/*`; `initSync({ module })` takes a `WebAssembly.Module`; `doc.import` throws on undecodable bytes, returns `{ success: Map(0), pending: null }` for a duplicate and `{ success: Map(0), pending: Map(n) }` for missing dependencies; an empty `VersionVector` encodes to one byte `[0]` and zero-length bytes do not decode; exporting an update from the current version yields a 22 byte no-op; a shallow document exports an update from an empty vector without throwing. `msgpackr` `pack` with `useRecords: false` writes `Uint8Array` as `bin`, and `unpack` returns `Buffer` (a `Uint8Array` subclass) for `bin` and does not throw on every malformed input. `z.toJSONSchema(registry, { uri })` returns `{ schemas }` where each schema carries its own `$schema` and `$id`. `evictDurableObject(stub, { webSockets })` defaults to `"hibernate"`. Alarms that throw are retried from 2 s with backoff, 6 times at most.

## File structure

```
packages/protocol/
  src/msgpack.ts                 plain-MessagePack pack/unpack (internal, no export subpath)
  src/frames.ts                  FRAME, Frame, encodeFrame, decodeFrame, frameType, frame.*, body schemas
  src/frames.test.ts
  src/protocol-artifacts.test.ts checks the committed JSON Schema files and spec/ws-protocol.md
  json-schema/{frames,queue,webhooks}.schema.json   generated, committed
tools/gen/gen-protocol.ts        writes the three JSON Schema files
spec/ws-protocol.md              frame catalogue, limits, close codes, versioning
packages/do-schema/src/index.ts  DDL and migrate functions for the three DO classes
apps/rt/
  vitest.config.ts  test/env.d.ts
  src/env.ts                     RtEnv (contract 4.5)
  src/constants.ts               the table above
  src/index.ts                   default export (withSentry) and the three DO class exports
  src/app.ts                     createRtApp(): Hono router, ticket gate, CORS, healthz
  src/internal.ts                POST /internal/evict
  src/http.ts                    errorResponse, requestIdOf
  src/ticket.ts                  ticketFromRequest, authenticate
  src/ws/bucket.ts               per-socket token bucket
  src/ws/sockets.ts              attachment type, fan-out and error helpers
  src/sync/engine.ts             SyncEngine, SyncEngineFactory (contract 5.10)
  src/sync/loro-wasm.ts          one-time wasm initialisation
  src/sync/loro-engine.ts        LoroEngine, LoroEngineFactory
  src/sync/wasm.d.ts             ambient declaration for the wasm import
  src/board/store.ts             BoardStore: meta, updates, snapshot chunks
  src/board/policy.ts            shouldSnapshot
  src/board/room.ts              BoardRoom
  src/meter/period.ts            periodStart
  src/meter/load.ts              the only Postgres code in rt
  src/meter/meter.ts             WorkspaceMeter
  src/signaling/signaling.ts     Signaling
  test/helpers/{room,socket,loro,spies}.ts
  test/*.test.ts                 one file per task, named in each task
```

Test commands used throughout (Postgres must be up: `pnpm db:up`):

- protocol: `pnpm --filter @quincejam/protocol exec vitest run <file>`
- rt: `pnpm --filter @quincejam/rt exec vitest run <file>`

---

### Task 1: MessagePack helper and frame codec

**Files:**
- Create: `packages/protocol/src/msgpack.ts`, `packages/protocol/src/frames.ts`
- Test: `packages/protocol/src/frames.test.ts`
- Modify: `packages/protocol/package.json` (add dependency `"msgpackr": "catalog:"`; confirm the `./frames` export points at `./src/frames.ts`; if `vitest.config.ts` is missing create it as `export default nodeProject();` from `@quincejam/config/vitest/node`)

**Interfaces:**
- Consumes: `ErrorBody`, `ErrorBodySchema`, `QjError` from `./errors`; `TicketRole`, `RoomMode`, `PROTOCOL_VERSION` (1) from `./constants`.
- Produces (`./frames`, exactly contract 5.9): `FRAME`, `FrameType`, `Peer`, `Frame`, `encodeFrame(frame: Frame): Uint8Array`, `decodeFrame(data: ArrayBuffer | Uint8Array): Frame`, `frameType(data: ArrayBuffer | Uint8Array): FrameType | null`, `frame.{hello,update,sync,syncReply,snapshotReq,snapshot,presence,join,leave,signal,error}`, and the zod schemas `PeerSchema`, `HelloBodySchema`, `PresenceBodySchema`, `LeaveBodySchema`, `SignalBodySchema`, `ErrorFrameBodySchema`.
- Produces (`./msgpack`, internal): `pack(value: unknown): Uint8Array`, `unpack(bytes: Uint8Array): unknown`.

- [ ] **Step 1: Write the failing test** in `packages/protocol/src/frames.test.ts`

```ts
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "./constants";
import { decodeFrame, encodeFrame, FRAME, type Frame, frame, frameType, type Peer } from "./frames";

const peer: Peer = { cid: "c1", uid: "u1", role: "editor", anon: false };
const bytes = new Uint8Array([1, 2, 3]);
const codeOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { return (e as { code?: string }).code ?? "threw"; }
  return null;
};

it("type bytes match spec 8.3", () => {
  expect(FRAME).toEqual({
    HELLO: 0x01, UPDATE: 0x02, SYNC: 0x03, SYNC_REPLY: 0x04, SNAPSHOT_REQ: 0x05, SNAPSHOT: 0x06,
    PRESENCE: 0x10, JOIN: 0x11, LEAVE: 0x12, SIGNAL: 0x20, ERROR: 0x7f,
  });
});

describe("round trip", () => {
  const cases: Frame[] = [
    { t: "hello", v: PROTOCOL_VERSION, seq: 7, vv: bytes, codec: "loro-v1", peers: [peer], cid: "c1", role: "editor", mode: "hosted" },
    { t: "update", bytes },
    { t: "sync", vv: bytes },
    { t: "sync", vv: new Uint8Array(0) },
    { t: "syncReply", bytes: new Uint8Array(0) },
    { t: "snapshotReq" },
    { t: "snapshot", bytes },
    { t: "presence", cid: "c1", data: { x: 1, y: [2, "z"] } },
    { t: "join", peer },
    { t: "leave", cid: "c1" },
    { t: "signal", kind: "offer", to: "c2", from: "c1", data: { sdp: "v=0" } },
    { t: "signal", kind: "bye", data: null },
    { t: "error", error: { code: "ENTITLEMENT_EXCEEDED", message: "m", feature_key: "board.max_bytes", current: 11, limit: 10 }, fatal: false },
  ];
  it.each(cases)("$t", (f) => {
    expect(decodeFrame(encodeFrame(f))).toEqual(f);
    expect(decodeFrame(encodeFrame(f).slice().buffer)).toEqual(f); // ArrayBuffer input
  });
  it("decoded byte fields are plain Uint8Array", () => {
    const f = decodeFrame(encodeFrame(cases[0]!));
    expect(f.t === "hello" && f.vv.constructor).toBe(Uint8Array);
  });
});

describe("wire format", () => {
  it("HELLO is type, version byte, then a plain msgpack map with bin", () => {
    const b = frame.hello({ seq: 0, vv: new Uint8Array([9]), codec: "loro-v1", peers: [], cid: "c", role: "viewer", mode: "hosted" });
    expect(b[0]).toBe(0x01);
    expect(b[1]).toBe(1);
    expect(b[2]).toBe(0x87);                    // fixmap of 7 keys: no record extension
    expect(Array.from(b)).toContain(0xc4);      // vv is bin8
  });
  it("raw frames are the type byte plus the payload", () => {
    expect(Array.from(frame.update(bytes))).toEqual([0x02, 1, 2, 3]);
    expect(Array.from(frame.sync(bytes))).toEqual([0x03, 1, 2, 3]);
    expect(Array.from(frame.syncReply(bytes))).toEqual([0x04, 1, 2, 3]);
    expect(Array.from(frame.snapshotReq())).toEqual([0x05]);
    expect(Array.from(frame.snapshot(bytes))).toEqual([0x06, 1, 2, 3]);
  });
  it("optional keys are omitted, never nil", () => {
    const b = frame.signal({ kind: "ice", data: 1 });
    expect(b[1]).toBe(0x82);                    // two keys: kind, data
  });
  it("frame.error defaults fatal to false", () => {
    expect(decodeFrame(frame.error({ code: "READ_ONLY", message: "m" }))).toMatchObject({ t: "error", fatal: false });
  });
  it("frameType peeks byte 0", () => {
    expect(frameType(new Uint8Array([0x10, 9]))).toBe(0x10);
    expect(frameType(new Uint8Array([0x55]))).toBeNull();
    expect(frameType(new Uint8Array(0))).toBeNull();
  });
});

describe("decodeFrame rejects with BAD_FRAME", () => {
  it.each([
    ["an empty message", new Uint8Array(0)],
    ["an unknown type byte", Uint8Array.of(0x7e, 1)],
    ["HELLO with another version", Uint8Array.of(0x01, 2, 0x80)],
    ["truncated msgpack", Uint8Array.of(0x10, 0x82, 0xa1)],
    ["a JOIN without uid", Uint8Array.of(0x11, 0x81, 0xa3, 0x63, 0x69, 0x64, 0xa1, 0x61)],
    ["SNAPSHOT_REQ with a body", Uint8Array.of(0x05, 1)],
    ["a body that is not a map", Uint8Array.of(0x12, 0xc1)],
  ])("%s", (_name, data) => {
    expect(codeOf(() => decodeFrame(data))).toBe("BAD_FRAME");
  });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/protocol exec vitest run src/frames.test.ts`
Expected: FAIL, `Cannot find module './frames'` (or `not implemented: plan 04` if Plan 03 left a stub).

- [ ] **Step 3: Implement `packages/protocol/src/msgpack.ts`**

One `Packr` and one `Unpackr` at module scope: `new Packr({ useRecords: false, variableMapSize: true, encodeUndefinedAsNil: true })` and `new Unpackr({ useRecords: false, int64AsType: "number", copyBuffers: true })`. `pack` returns a fresh `Uint8Array` copy. Imports only `msgpackr`.

- [ ] **Step 4: Implement `packages/protocol/src/frames.ts`** with the exact exports of contract 5.9

Decisions the signatures do not carry:

- Byte fields in schemas are `z.instanceof(Uint8Array)`. `PeerSchema`: `{ cid: z.string(), uid: z.string(), role: z.enum(["owner","editor","commenter","viewer"]), anon: z.boolean() }`. `HelloBodySchema`: `{ seq: z.number().int().nonnegative(), vv, codec: z.string(), peers: z.array(PeerSchema), cid: z.string(), role, mode: z.enum(["hosted","e2e","ephemeral","peer"]) }`. `PresenceBodySchema`: `{ cid: z.string(), data: z.unknown() }`. `LeaveBodySchema`: `{ cid: z.string() }`. `SignalBodySchema`: `{ kind: z.enum(["offer","answer","ice","bye"]), to: z.string().optional(), from: z.string().optional(), data: z.unknown() }`. `ErrorFrameBodySchema = ErrorBodySchema.extend({ fatal: z.boolean() })`. None of them gets `.meta({ id })`.
- Encoders drop keys whose value is `undefined` before packing.
- `decodeFrame` unpacks, validates with the schema (`safeParse`), and converts every byte field with `new Uint8Array(value)` so callers never see a `Buffer`. Any unpack error, schema failure, unknown type byte, HELLO version other than `PROTOCOL_VERSION`, or a non-empty `SNAPSHOT_REQ` throws `new QjError("BAD_FRAME")`.
- The `error` frame flattens: wire body is `{ ...error, fatal }`; decode splits it back into `{ error, fatal }`.
- Imports only `zod`, `./msgpack`, `./errors`, `./constants`.

- [ ] **Step 5: Run the test and see it pass**

Run: `pnpm --filter @quincejam/protocol exec vitest run src/frames.test.ts`
Expected: PASS, all tests green.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/package.json packages/protocol/src/msgpack.ts packages/protocol/src/frames.ts packages/protocol/src/frames.test.ts pnpm-lock.yaml
git commit -m "feat(protocol): binary frame codec over plain MessagePack"
```

---

### Task 2: JSON Schema export and `spec/ws-protocol.md`

**Files:**
- Create: `tools/gen/gen-protocol.ts`, `spec/ws-protocol.md`
- Create (generated, committed): `packages/protocol/json-schema/frames.schema.json`, `queue.schema.json`, `webhooks.schema.json`
- Test: `packages/protocol/src/protocol-artifacts.test.ts`
- Modify: `packages/protocol/package.json` (scripts `"gen:protocol": "tsx ../../tools/gen/gen-protocol.ts"` and `"gen": "pnpm run gen:protocol"`. Spec section 10 names the generator `gen:protocol`; `gen` stays, because it is the name of the turbo task that `@quincejam/gen#gen` depends on. Plan 01 scaffolds both; add whichever is absent)

**Interfaces:**
- Consumes: the six body schemas from Task 1; `BoardSnapshottedMessageSchema`, `UsageRecordMessageSchema`, `AuditRecordMessageSchema`, `DomainEventMessageSchema`, `HealthPingMessageSchema`, `EventsMessageSchema`, `WebhookDeliverMessageSchema` from `packages/protocol/src/queue.ts`; `WebhookPayloadSchema` from `packages/protocol/src/webhooks.ts`.
- Produces: three files, each `{ "$schema": "https://json-schema.org/draft/2020-12/schema", "$id": "https://quincejam.com/schemas/<file name>", "$defs": { ... } }` with `$defs` named after the schema constant without the `Schema` suffix. Plan 06 feeds them to typify. Byte fields appear as `{ "type": "array", "items": { "type": "integer", "minimum": 0, "maximum": 255 }, "x-msgpack": "bin" }`.

- [ ] **Step 1: Write the failing test** in `packages/protocol/src/protocol-artifacts.test.ts`

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WS_CLOSE } from "./errors";
import { FRAME } from "./frames";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const schema = (name: string) => JSON.parse(read(`../json-schema/${name}.schema.json`));
const refs = (v: unknown, out: string[] = []): string[] => {
  if (Array.isArray(v)) for (const x of v) refs(x, out);
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) k === "$ref" ? out.push(x as string) : refs(x, out);
  return out;
};

describe("json-schema", () => {
  it.each([
    ["frames", ["ErrorFrameBody", "HelloBody", "LeaveBody", "Peer", "PresenceBody", "SignalBody"]],
    ["queue", ["AuditRecordMessage", "BoardSnapshottedMessage", "DomainEventMessage", "EventsMessage",
      "HealthPingMessage", "UsageRecordMessage", "WebhookDeliverMessage", "WebhooksMessage"]],
    ["webhooks", ["WebhookPayload"]],
  ])("%s.schema.json has exactly the contract $defs and only local refs", (name, defs) => {
    const s = schema(name);
    expect(s.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(s.$id).toBe(`https://quincejam.com/schemas/${name}.schema.json`);
    expect(Object.keys(s.$defs).sort()).toEqual(defs);
    for (const r of refs(s)) {
      expect(r.startsWith("#/$defs/")).toBe(true);
      expect(s.$defs).toHaveProperty(r.slice("#/$defs/".length));
    }
    for (const d of Object.values<Record<string, unknown>>(s.$defs)) {
      expect(d).not.toHaveProperty("$id");
      expect(d).not.toHaveProperty("$schema");
    }
  });
  it("byte fields are marked as msgpack bin", () => {
    expect(schema("frames").$defs.HelloBody.properties.vv).toEqual({
      type: "array", items: { type: "integer", minimum: 0, maximum: 255 }, "x-msgpack": "bin",
    });
  });
  it("HelloBody refs Peer; EventsMessage is a oneOf of refs; WebhooksMessage is an alias", () => {
    expect(schema("frames").$defs.HelloBody.properties.peers.items).toEqual({ $ref: "#/$defs/Peer" });
    expect(schema("queue").$defs.EventsMessage.oneOf).toHaveLength(5);
    expect(schema("queue").$defs.WebhooksMessage).toEqual({ $ref: "#/$defs/WebhookDeliverMessage" });
  });
});

describe("spec/ws-protocol.md", () => {
  const doc = read("../../../spec/ws-protocol.md");
  it.each(Object.entries(FRAME))("has a catalogue row for %s", (name, byte) => {
    expect(doc).toContain(`| \`${name}\` | \`0x${byte.toString(16).padStart(2, "0")}\` |`);
  });
  it.each(Object.values(WS_CLOSE))("documents close code %i", (code) => {
    expect(doc).toContain(`| ${code} |`);
  });
  it("states the limits, the keepalive and the URLs", () => {
    for (const s of ["1,048,576 bytes", "120 frames per second", "`ping`", "`pong`", "protocol version is `1`",
      "/v1/boards/{boardId}/ws?ticket=", "/v1/rooms/{roomId}/signal?ticket=",
      "/v1/boards/{boardId}/snapshot", "/v1/boards/{boardId}/updates", "2 seconds", "50 to 100 ms"]) {
      expect(doc).toContain(s);
    }
  });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/protocol exec vitest run src/protocol-artifacts.test.ts`
Expected: FAIL with `ENOENT` for `frames.schema.json`.

- [ ] **Step 3: Implement `tools/gen/gen-protocol.ts`**

For each output file build a private `z.registry<{ id: string }>()`, add each schema with its `$defs` name as `id`, and call `z.toJSONSchema(registry, { target: "draft-2020-12", uri: (id) => "#/$defs/" + id, unrepresentable })` where `unrepresentable` returns the `x-msgpack: "bin"` schema above when `zodSchema._zod.def.type === "custom"` and `"throw"` otherwise. Take `result.schemas`, delete `$schema` and `$id` from each entry, add `WebhooksMessage: { $ref: "#/$defs/WebhookDeliverMessage" }` to the queue file by hand (it is the same schema object and a registry holds one id per schema), sort object keys recursively, and write with two-space indentation and a trailing newline to `packages/protocol/json-schema/` resolved from `import.meta.url`. The script must be deterministic: `check-drift.sh` (Plan 06) diffs its output.

- [ ] **Step 4: Generate the files**

Run: `pnpm --filter @quincejam/protocol gen:protocol`
Expected: three files written under `packages/protocol/json-schema/`; running it a second time leaves `git status` unchanged.

Run: `node -e 'const s = require("./packages/protocol/package.json").scripts; console.log(s["gen:protocol"], "|", s.gen)'`
Expected: `tsx ../../tools/gen/gen-protocol.ts | pnpm run gen:protocol` (the turbo task `gen` and the spec's `gen:protocol` run the same generator).

- [ ] **Step 5: Write `spec/ws-protocol.md`**

Sections, in this order, with these exact facts (the test checks the quoted strings):

1. **Transport.** `GET {rt_url}/v1/boards/{boardId}/ws?ticket=<jwt>` and `GET {rt_url}/v1/rooms/{roomId}/signal?ticket=<jwt>`; `{rt_url}` and the ticket come from the api `Ticket` DTO (`ws_url` is used as given). Binary messages only. The single text message is `ping`, answered `pong` without waking the room. The request id is taken from `X-QJ-Request-Id` or query `rid`.
2. **Frame catalogue.** One table row per frame, formatted `| \`HELLO\` | \`0x01\` | server to client | body |`, with the directions and bodies of contract 5.9, including `Peer`.
3. **Versioning.** "The protocol version is `1`", carried in byte 1 of `HELLO`. A client that reads another value closes the socket. New frame types take new type bytes; existing MessagePack bodies only gain optional keys.
4. **MessagePack rules.** Plain MessagePack, string keys, `bin` for bytes, no extension types, absent optional keys are omitted and never `nil`.
5. **Session.** After `HELLO` the client sends `SYNC` with its encoded Loro version vector (zero length means "I have nothing") and gets `SYNC_REPLY` (possibly a no-op update) or `SNAPSHOT`. There are no acknowledgements. Clients batch local operations every 50 to 100 ms. The server persists every 2 seconds; after any reconnect a client sends `SYNC` and re-sends local updates it has not seen reflected in the server's version vector. Receivers must tolerate an undecodable `PRESENCE`.
6. **Limits.** A frame may be at most 1,048,576 bytes (close 1009). At most 120 frames per second per socket (close 1008). `lim.editors` is enforced before the upgrade with HTTP 429. `lim.bytes` is enforced per `UPDATE` with a non-fatal `ERROR`.
7. **Errors.** The `ERROR` body. A table of non-fatal codes (`READ_ONLY`, `BAD_FRAME`, `BAD_UPDATE`, `ENTITLEMENT_EXCEEDED`, `NOT_FOUND` on Signaling). A close-code table with rows `| 4401 |`, `| 4410 |`, `| 1008 |`, `| 1009 |`, `| 1011 |`, plus `| 1000 |` with reason `replaced`.
8. **Roles and identity.** `owner` and `editor` may send `UPDATE`; every role may send `SYNC`, `SNAPSHOT_REQ`, `PRESENCE`. A new socket with the same `cid` and user replaces the old one.
9. **Signaling rooms.** Ticket `mode: "peer"`; `owner` is the host, `editor` a guest. `HELLO` there has `seq: 0`, an empty `vv` and `codec: "loro-v1"`. `SIGNAL` routing: with `to`, to that client; without `to`, guest to host and host to every guest; the server always sets `from`. When the host leaves, every guest is closed with 4410.
10. **REST on rt.** `GET /v1/boards/{boardId}/snapshot` (ticket as `Authorization: Bearer` or query `ticket`, `application/octet-stream`); `POST /v1/boards/{boardId}/updates` (raw update bytes, 202 `{ "accepted": true }`, or the standard error: 400 `BAD_UPDATE`, 401, 403 `READ_ONLY`, 413 `PAYLOAD_TOO_LARGE`, 429 `ENTITLEMENT_EXCEEDED`).

- [ ] **Step 6: Run the test and see it pass**

Run: `pnpm --filter @quincejam/protocol exec vitest run src/protocol-artifacts.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add tools/gen/gen-protocol.ts packages/protocol/json-schema packages/protocol/src/protocol-artifacts.test.ts packages/protocol/package.json spec/ws-protocol.md
git commit -m "feat(protocol): JSON Schema export and ws-protocol.md"
```

---

### Task 3: `@quincejam/do-schema` and the rt test harness

**Files:**
- Create: `packages/do-schema/src/index.ts`
- Create: `apps/rt/vitest.config.ts`, `apps/rt/test/env.d.ts`, `apps/rt/test/helpers/room.ts`, `apps/rt/test/helpers/socket.ts`
- Create: `apps/rt/src/board/room.ts`, `apps/rt/src/meter/meter.ts`, `apps/rt/src/signaling/signaling.ts` (move the three empty skeleton classes out of `src/index.ts`, each as `export class X extends DurableObject<RtEnv> {}`; `src/index.ts` re-exports them)
- Modify: `apps/rt/src/env.ts` (must equal contract 4.5 exactly; create if missing), `apps/rt/package.json`, `apps/rt/tsconfig.json` (add `test` to `include` and `"@cloudflare/vitest-pool-workers/types"` to `types`), `packages/do-schema/package.json` (devDependency `"@cloudflare/workers-types": "catalog:"`)
- Test: `apps/rt/test/do-schema.test.ts`, `apps/rt/test/harness.test.ts`

`apps/rt/package.json` dependencies: `@quincejam/adapters`, `@quincejam/auth`, `@quincejam/db`, `@quincejam/do-schema`, `@quincejam/entitlements`, `@quincejam/log`, `@quincejam/protocol` as `"workspace:*"`; `hono`, `loro-crdt`, `drizzle-orm`, `uuidv7`, `zod` as `"catalog:"`. Scripts: `build` (`wrangler deploy --dry-run --outdir dist`), `lint` (`biome check .`), `check` (`tsc --noEmit`), `test` (`vitest run`).

**Interfaces:**
- Consumes: `workersProject` from `@quincejam/config/vitest/workers`; `mintTestTicket`, `TEST_TICKET_SECRET` from `@quincejam/auth/testing`; `MintTicketInput` from `@quincejam/auth/ticket`; `decodeFrame`, `Frame` from `@quincejam/protocol/frames`.
- Produces (`@quincejam/do-schema`, contract 5.11): `BOARD_ROOM_SCHEMA_VERSION = 1`, `WORKSPACE_METER_SCHEMA_VERSION = 1`, `migrateBoardRoom(sql: SqlStorage): void`, `migrateWorkspaceMeter(sql: SqlStorage): void`, `migrateSignaling(sql: SqlStorage): void`.
- Produces (test helpers used by every later task):

```ts
// apps/rt/test/helpers/socket.ts
export class TestSocket {
  constructor(ws: WebSocket);                 // calls ws.accept() and buffers every message
  readonly texts: string[];                   // text messages in arrival order
  closed: { code: number; reason: string } | null;
  send(data: Uint8Array | string): void;
  /** Resolves with the oldest unconsumed frame of type t and consumes it. Rejects after timeoutMs (default 2000). */
  next<T extends Frame["t"]>(t: T, timeoutMs?: number): Promise<Extract<Frame, { t: T }>>;
  /** Resolves if no unconsumed frame of type t exists after waitMs (default 150). Rejects otherwise. */
  none(t: Frame["t"], waitMs?: number): Promise<void>;
  waitClosed(timeoutMs?: number): Promise<{ code: number; reason: string }>;
  close(code?: number): void;
}

// apps/rt/test/helpers/room.ts
export type Who = Partial<Omit<MintTicketInput, "bid">>;
export function boardDo(boardId: string): DurableObjectStub<BoardRoom>;
export function meterDo(workspaceId: string): DurableObjectStub<WorkspaceMeter>;
export function signalDo(roomId: string): DurableObjectStub<Signaling>;
/** Defaults: sub, wid, cid = uuidv7(); role "editor"; anon false; mode "hosted"; lim { editors: null, bytes: null }. */
export function claims(bid: string, who?: Who): MintTicketInput;
export function ticket(bid: string, who?: Who, secret?: string): Promise<string>;   // mintTestTicket(claims(bid, who), secret)
/** stub.fetch(`http://rt.test${path}?ticket=${ticket}` plus `&rid=` when given, { headers: { Upgrade: "websocket" } }). */
export function upgrade(stub: DurableObjectStub, path: string, ticket: string, rid?: string): Promise<Response>;
/** Upgrades on /v1/boards/{boardId}/ws, asserts status 101, returns the socket with HELLO unread. */
export function open(boardId: string, who?: Who, rid?: string): Promise<TestSocket>;
/** Same on /v1/rooms/{roomId}/signal; who.mode defaults to "peer". */
export function openSignal(roomId: string, who?: Who): Promise<TestSocket>;
/** Runs a query inside the object; BLOB columns come back as Uint8Array. */
export function sqlAll<T = Record<string, unknown>>(stub: DurableObjectStub, query: string, ...bindings: unknown[]): Promise<T[]>;
/** Milliseconds until the armed alarm, or null. */
export function alarmIn(stub: DurableObjectStub): Promise<number | null>;
```

- [ ] **Step 1: Write `apps/rt/vitest.config.ts` and `apps/rt/test/env.d.ts`**

```ts
// apps/rt/vitest.config.ts
import { workersProject } from "@quincejam/config/vitest/workers";

export default workersProject({
  wranglerConfigPath: "./wrangler.jsonc",
  database: true,
  miniflare: {
    // `miniflare` is merged last, so this object replaces the preset's bindings: QJ_ENV must be repeated.
    bindings: {
      QJ_ENV: "test",
      QJ_RUNTIME: "cloudflare",
      PUBLIC_WEB_URL: "http://web.test",
      PUBLIC_API_URL: "http://api.test",
      PUBLIC_RT_URL: "http://rt.test",
      TICKET_SECRET: "test-ticket-secret-0123456789abcdef0123456789abcd", // TEST_TICKET_SECRET
      TICKET_SECRET_PREV: "prev-ticket-secret-0123456789abcdef0123456789abcd",
      INTERNAL_TOKEN: "test-internal-token",
    },
  },
});
```

`test/env.d.ts`: `declare global { namespace Cloudflare { interface Env extends RtEnv {} } }` with `import type { RtEnv } from "../src/env"` and `export {}`.

- [ ] **Step 2: Write the failing tests**

```ts
// apps/rt/test/do-schema.test.ts
import { runInDurableObject } from "cloudflare:test";
import {
  BOARD_ROOM_SCHEMA_VERSION, migrateBoardRoom, migrateSignaling, migrateWorkspaceMeter,
  WORKSPACE_METER_SCHEMA_VERSION,
} from "@quincejam/do-schema";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { boardDo, meterDo, signalDo } from "./helpers/room";

const cols = (sql: SqlStorage, table: string) =>
  sql.exec(`PRAGMA table_info(${table})`).toArray().map(({ name, type, pk }) => ({ name, type, pk }));
const version = (sql: SqlStorage) => sql.exec("SELECT version FROM schema_version").toArray();
const tables = (sql: SqlStorage) =>
  sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .toArray().map((r) => r.name);

it("BoardRoom tables match spec 5.2 and migrate is idempotent", async () => {
  await runInDurableObject(boardDo(uuidv7()), (_i, state) => {
    const sql = state.storage.sql;
    migrateBoardRoom(sql);
    migrateBoardRoom(sql);
    expect(version(sql)).toEqual([{ version: BOARD_ROOM_SCHEMA_VERSION }]);
    expect(BOARD_ROOM_SCHEMA_VERSION).toBe(1);
    expect(tables(sql)).toEqual(["meta", "schema_version", "snapshot", "updates"]);
    expect(cols(sql, "meta")).toEqual([{ name: "k", type: "TEXT", pk: 1 }, { name: "v", type: "BLOB", pk: 0 }]);
    expect(cols(sql, "updates")).toEqual([
      { name: "seq", type: "INTEGER", pk: 1 }, { name: "bytes", type: "BLOB", pk: 0 },
      { name: "author", type: "TEXT", pk: 0 }, { name: "ts", type: "INTEGER", pk: 0 },
    ]);
    expect(cols(sql, "snapshot")).toEqual([{ name: "part", type: "INTEGER", pk: 1 }, { name: "bytes", type: "BLOB", pk: 0 }]);
    expect(String(sql.exec("SELECT sql FROM sqlite_master WHERE name = 'updates'").one().sql)).toContain("AUTOINCREMENT");
  });
});

it("WorkspaceMeter tables match spec 5.2", async () => {
  await runInDurableObject(meterDo(uuidv7()), (_i, state) => {
    const sql = state.storage.sql;
    migrateWorkspaceMeter(sql);
    migrateWorkspaceMeter(sql);
    expect(version(sql)).toEqual([{ version: WORKSPACE_METER_SCHEMA_VERSION }]);
    expect(cols(sql, "counters")).toEqual([
      { name: "feature_key", type: "TEXT", pk: 1 }, { name: "period_start", type: "TEXT", pk: 2 },
      { name: "qty", type: "INTEGER", pk: 0 }, { name: "dirty", type: "INTEGER", pk: 0 },
    ]);
    expect(cols(sql, "ent_cache")).toEqual([
      { name: "k", type: "TEXT", pk: 1 }, { name: "json", type: "TEXT", pk: 0 }, { name: "fetched_at", type: "INTEGER", pk: 0 },
    ]);
  });
});

it("Signaling persists nothing but schema_version", async () => {
  await runInDurableObject(signalDo(uuidv7()), (_i, state) => {
    migrateSignaling(state.storage.sql);
    expect(tables(state.storage.sql)).toEqual(["schema_version"]);
  });
});
```

```ts
// apps/rt/test/harness.test.ts
import { env } from "cloudflare:workers";
import { TEST_TICKET_SECRET } from "@quincejam/auth/testing";
import { verifyTicket } from "@quincejam/auth/ticket";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { ticket } from "./helpers/room";

it("test bindings are in place and tickets verify with them", async () => {
  expect(env.QJ_ENV).toBe("test");
  expect(env.TICKET_SECRET).toBe(TEST_TICKET_SECRET);
  expect(env.INTERNAL_TOKEN).toBe("test-internal-token");
  const bid = uuidv7();
  const c = await verifyTicket(await ticket(bid, { role: "viewer" }), env);
  expect(c).toMatchObject({ bid, role: "viewer", mode: "hosted", anon: false, lim: { editors: null, bytes: null } });
  expect(c.exp - c.iat).toBe(60);
});
```

- [ ] **Step 3: Run them and see them fail**

Run: `pnpm db:up && pnpm --filter @quincejam/rt exec vitest run test/do-schema.test.ts test/harness.test.ts`
Expected: FAIL, `migrateBoardRoom is not a function` (or module not found for `./helpers/room`).

- [ ] **Step 4: Implement `packages/do-schema/src/index.ts`**

`schema_version` is `CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)`. Each `migrate*` reads the stored version (0 when the row is missing), runs the statements of every migration above it in order, then upserts the row. Version 1 DDL:

```sql
-- BoardRoom
CREATE TABLE meta (k TEXT PRIMARY KEY, v BLOB);
CREATE TABLE updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, bytes BLOB NOT NULL, author TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE snapshot (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL);
-- WorkspaceMeter
CREATE TABLE counters (feature_key TEXT NOT NULL, period_start TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (feature_key, period_start));
CREATE TABLE ent_cache (k TEXT PRIMARY KEY, json TEXT NOT NULL, fetched_at INTEGER NOT NULL);
-- Signaling: schema_version only
```

The package imports nothing at runtime.

- [ ] **Step 5: Implement the helpers** `test/helpers/socket.ts` and `test/helpers/room.ts` to the signatures above, and move the skeleton classes into their final files.

- [ ] **Step 6: Run the tests and see them pass**

Run: `pnpm --filter @quincejam/rt exec vitest run test/do-schema.test.ts test/harness.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 7: Commit**

```bash
git add packages/do-schema apps/rt/package.json apps/rt/tsconfig.json apps/rt/vitest.config.ts apps/rt/src apps/rt/test pnpm-lock.yaml
git commit -m "feat(do-schema): SQLite DDL for the three Durable Objects, rt test harness"
```

---

### Task 4: `SyncEngine` seam and `LoroEngine`

**Files:**
- Create: `apps/rt/src/sync/engine.ts`, `apps/rt/src/sync/loro-wasm.ts`, `apps/rt/src/sync/loro-engine.ts`, `apps/rt/src/sync/wasm.d.ts`, `apps/rt/test/helpers/loro.ts`
- Test: `apps/rt/test/loro-engine.test.ts`

**Interfaces:**
- Consumes: `DOC_CODEC`, `DocCodec` from `@quincejam/protocol/constants`; `QjError` from `@quincejam/protocol/errors`.
- Produces:

```ts
// apps/rt/src/sync/engine.ts (contract 5.10, verbatim)
export interface SyncEngine {
  ingest(bytes: Uint8Array, author: string): { accepted: boolean; broadcast: boolean };
  since(vv: Uint8Array): Uint8Array | null;   // null => caller sends a full snapshot
  snapshot(): Uint8Array;
  versionVector(): Uint8Array;
  frontiers(): unknown;
}
export interface SyncEngineFactory {
  readonly codec: DocCodec;
  loadFrom(snapshot: Uint8Array | null, updates: Uint8Array[]): SyncEngine;
}
// apps/rt/src/sync/loro-wasm.ts
export function ensureLoro(): void;            // idempotent; must run before any loro-crdt/web class is constructed
// apps/rt/src/sync/loro-engine.ts
export class LoroEngine implements SyncEngine { /* private constructor(doc) */ }
export const LoroEngineFactory: SyncEngineFactory;   // codec "loro-v1"
// apps/rt/test/helpers/loro.ts
export function newDoc(peer: number): LoroDoc;                 // ensureLoro(); new LoroDoc(); setPeerId(BigInt(peer))
export function edit(doc: LoroDoc, text: string): Uint8Array;  // appends to doc.getText("t"), commits, returns export({ mode: "update", from: <version before the edit> })
export function textOf(parts: Uint8Array[]): string;           // fresh doc, importBatch(parts), getText("t").toString()
```

- [ ] **Step 1: Write the failing test** in `apps/rt/test/loro-engine.test.ts`

```ts
import { expect, it } from "vitest";
import { LoroEngineFactory } from "../src/sync/loro-engine";
import { edit, newDoc, textOf } from "./helpers/loro";

const codeOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { return (e as { code?: string }).code ?? "threw"; }
  return null;
};

it("codec is loro-v1", () => expect(LoroEngineFactory.codec).toBe("loro-v1"));

it("ingest accepts a new update, ignores a duplicate, rejects garbage", () => {
  const e = LoroEngineFactory.loadFrom(null, []);
  const u = edit(newDoc(1), "hello");
  expect(e.ingest(u, "u1")).toEqual({ accepted: true, broadcast: true });
  expect(e.ingest(u, "u1")).toEqual({ accepted: true, broadcast: false });
  expect(e.ingest(new Uint8Array([1, 2, 3, 4]), "u1")).toEqual({ accepted: false, broadcast: false });
  expect(e.ingest(new Uint8Array(0), "u1")).toEqual({ accepted: false, broadcast: false });
  expect(e.ingest(u.slice(0, u.length - 3), "u1")).toEqual({ accepted: false, broadcast: false });
  expect(textOf([e.snapshot()])).toBe("hello");
});

it("an update with missing dependencies is relayed but does not advance the version", () => {
  const d = newDoc(1);
  edit(d, "a");
  const second = edit(d, "b");
  const e = LoroEngineFactory.loadFrom(null, []);
  const before = e.versionVector();
  expect(e.ingest(second, "u1")).toEqual({ accepted: true, broadcast: true });
  expect(e.versionVector()).toEqual(before);
});

it("since returns what the peer lacks; zero-length bytes mean nothing", () => {
  const d = newDoc(1);
  const u1 = edit(d, "one ");
  const e = LoroEngineFactory.loadFrom(null, [u1]);
  const after1 = e.versionVector();
  e.ingest(edit(d, "two"), "u1");
  expect(textOf([u1, e.since(after1)!])).toBe("one two");
  expect(textOf([e.since(new Uint8Array(0))!])).toBe("one two");
  expect(codeOf(() => e.since(Uint8Array.of(255, 255, 255)))).toBe("BAD_FRAME");
});

it("since returns null when the vector predates a shallow snapshot", () => {
  const d = newDoc(1);
  edit(d, "old ");
  edit(d, "new");
  const e = LoroEngineFactory.loadFrom(d.export({ mode: "shallow-snapshot", frontiers: d.oplogFrontiers() }), []);
  expect(e.since(new Uint8Array(0))).toBeNull();
  expect(e.since(e.versionVector())).not.toBeNull();
});

it("loadFrom(snapshot, updates) reproduces state with contract-shaped frontiers and vector", () => {
  const d = newDoc(7);
  const e1 = LoroEngineFactory.loadFrom(null, [edit(d, "x")]);
  const e2 = LoroEngineFactory.loadFrom(e1.snapshot(), [edit(d, "y")]);
  expect(textOf([e2.snapshot()])).toBe("xy");
  expect(e2.frontiers()).toEqual([{ peer: "7", counter: 1 }]);
  expect(e2.versionVector()).toEqual(d.oplogVersion().encode());
  expect(() => LoroEngineFactory.loadFrom(new Uint8Array([9, 9, 9]), [])).toThrow();
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/rt exec vitest run test/loro-engine.test.ts`
Expected: FAIL, `Cannot find module '../src/sync/loro-engine'`.

- [ ] **Step 3: Implement the wasm loader**

`loro-wasm.ts` imports `{ initSync }` from `"loro-crdt/web"` and the module as `import wasmModule from "loro-crdt/web/loro_wasm_bg.wasm"`, and calls `initSync({ module: wasmModule })` once behind a module-level flag. Wrangler's default module rules (active under the test pool because `wrangler.configPath` is set) turn the `.wasm` import into a `WebAssembly.Module`; workerd forbids compiling wasm from bytes at runtime, so `loro-crdt/base64` and the default bundler entry are not usable. `wasm.d.ts` declares exactly that specifier: `declare module "loro-crdt/web/loro_wasm_bg.wasm" { const module: WebAssembly.Module; export default module; }`. Every other file imports Loro classes from `"loro-crdt/web"`, never from `"loro-crdt"`.

- [ ] **Step 4: Implement `engine.ts` (verbatim above) and `LoroEngine`**

- `loadFrom`: `ensureLoro()`, `new LoroDoc()`, `doc.importBatch([...(snapshot ? [snapshot] : []), ...updates])`. Corrupt input throws; the caller decides.
- `ingest`: `doc.import(bytes)` inside try/catch. A throw gives `{ accepted: false, broadcast: false }`. `status.success.size === 0 && status.pending === null` (a duplicate) gives `{ accepted: true, broadcast: false }`. Anything else gives `{ accepted: true, broadcast: true }`. `author` is unused by this engine and stays in the signature for engines that order by author.
- `since`: zero-length input is `new VersionVector(null)`, otherwise `VersionVector.decode(vv)`; a decode error throws `new QjError("BAD_FRAME")`. If `doc.isShallow()` and `requested.compare(doc.shallowSinceVV())` is `undefined` or negative, return `null`. Otherwise `doc.export({ mode: "update", from: requested })`.
- `snapshot`: `doc.export({ mode: "snapshot" })`. `versionVector`: `doc.oplogVersion().encode()`. `frontiers`: `doc.oplogFrontiers()`.

- [ ] **Step 5: Run the test and see it pass**

Run: `pnpm --filter @quincejam/rt exec vitest run test/loro-engine.test.ts`
Expected: PASS (6 tests). This run is also the proof that the wasm module loads inside workerd.

- [ ] **Step 6: Commit**

```bash
git add apps/rt/src/sync apps/rt/test/helpers/loro.ts apps/rt/test/loro-engine.test.ts
git commit -m "feat(rt): SyncEngine seam and LoroEngine"
```

---

### Task 5: BoardRoom building blocks: constants, `BoardStore`, snapshot policy, token bucket

**Files:**
- Create: `apps/rt/src/constants.ts`, `apps/rt/src/board/store.ts`, `apps/rt/src/board/policy.ts`, `apps/rt/src/ws/bucket.ts`
- Test: `apps/rt/test/board-store.test.ts`, `apps/rt/test/policy-bucket.test.ts`

**Interfaces:**
- Consumes: `migrateBoardRoom` (Task 3); `DOC_CODEC`, `DOC_SCHEMA_VERSION`, `FRAMES_PER_SECOND` from `@quincejam/protocol/constants`; `blobKeys` from `@quincejam/db/keys`; `QjError`.
- Produces:

```ts
// apps/rt/src/board/store.ts
export interface BoardMeta {
  boardId: string | null; workspaceId: string | null; codec: string | null; schemaVersion: number | null;
  snapshotSeq: number; snapshotVv: Uint8Array | null; snapshotKey: string | null;
  sizeBytes: number; flushedVv: Uint8Array | null; snapshotAt: number | null;
}
export class BoardStore {
  constructor(storage: DurableObjectStorage);
  meta(): BoardMeta;
  /** Writes board_id, workspace_id, codec = DOC_CODEC, schema_version = DOC_SCHEMA_VERSION. Idempotent for the same ids; throws QjError("TICKET_INVALID") when a different board_id or workspace_id is stored. */
  setIdentity(boardId: string, workspaceId: string): void;
  lastSeq(): number;                                                   // max(snapshot_seq, MAX(updates.seq)); 0 when empty
  load(): { snapshot: Uint8Array | null; updates: Uint8Array[] };     // chunks joined in part order; updates in seq order
  /** One transactionSync: inserts the row at lastSeq() + 1, sets flushed_vv, adds bytes.length to size_bytes. Returns the seq. */
  appendUpdate(bytes: Uint8Array, author: string, flushedVv: Uint8Array, ts: number): number;
  /** One transactionSync: replaces all chunks (SNAPSHOT_CHUNK_BYTES each), deletes updates with seq <= seq, sets snapshot_seq, snapshot_vv, flushed_vv = vv, snapshot_at = ts, size_bytes = bytes.length + remaining update bytes. Does not touch snapshot_key. */
  writeSnapshot(bytes: Uint8Array, seq: number, vv: Uint8Array, ts: number): void;
  setSnapshotKey(key: string): void;
  snapshotBytes(): Uint8Array | null;
  /** True when chunks exist and snapshot_key differs from blobKeys.boardSnapshot(boardId, snapshotSeq). */
  snapshotUploadPending(): boolean;
  updateStats(): { rows: number; bytes: number; oldestTs: number | null };
}
// apps/rt/src/board/policy.ts
export function shouldSnapshot(i: { rows: number; bytes: number; oldestTs: number | null; now: number; sockets: number }): boolean;
// apps/rt/src/ws/bucket.ts
export interface Bucket { t: number; at: number }                      // tokens left, time of last refill (ms)
export function newBucket(now: number): Bucket;                        // { t: 120, at: now }
export function takeToken(b: Bucket, now: number): { ok: boolean; bucket: Bucket };
```

`meta.v` holds a natural SQLite value per key: TEXT for `board_id`, `workspace_id`, `codec`, `snapshot_key`; INTEGER for `schema_version`, `snapshot_seq`, `size_bytes`, `snapshot_at`; BLOB for `snapshot_vv`, `flushed_vv`. A missing row reads as `null` (0 for `snapshot_seq` and `size_bytes`).

- [ ] **Step 1: Write the failing tests**

```ts
// apps/rt/test/policy-bucket.test.ts
import { expect, it } from "vitest";
import { shouldSnapshot } from "../src/board/policy";
import * as C from "../src/constants";
import { newBucket, takeToken } from "../src/ws/bucket";

it("constants carry the spec values", () => {
  expect(C).toMatchObject({
    FLUSH_DELAY_MS: 2_000, SNAPSHOT_MAX_UPDATE_ROWS: 200, SNAPSHOT_MAX_UPDATE_BYTES: 1_000_000,
    SNAPSHOT_ACTIVITY_MS: 60_000, SNAPSHOT_CHUNK_BYTES: 900_000, BLOB_RETRY_MS: 30_000,
    ATTACHMENT_MAX_BYTES: 16_384, ENT_CACHE_TTL_MS: 300_000, METER_FLUSH_MS: 60_000,
    LIFETIME_PERIOD_START: "1970-01-01",
  });
});

it("shouldSnapshot: 200 rows, 1 MB, 60 s of activity, or an empty room with rows", () => {
  const base = { rows: 1, bytes: 10, oldestTs: 1_000, now: 2_000, sockets: 1 };
  expect(shouldSnapshot(base)).toBe(false);
  expect(shouldSnapshot({ ...base, rows: 199 })).toBe(false);
  expect(shouldSnapshot({ ...base, rows: 200 })).toBe(true);
  expect(shouldSnapshot({ ...base, bytes: 999_999 })).toBe(false);
  expect(shouldSnapshot({ ...base, bytes: 1_000_000 })).toBe(true);
  expect(shouldSnapshot({ ...base, now: 60_999 })).toBe(false);
  expect(shouldSnapshot({ ...base, now: 61_000 })).toBe(true);
  expect(shouldSnapshot({ ...base, sockets: 0 })).toBe(true);
  expect(shouldSnapshot({ rows: 0, bytes: 0, oldestTs: null, now: 9e12, sockets: 0 })).toBe(false);
});

it("token bucket: 120 frames per second, capped at 120, never refills backwards", () => {
  let b = newBucket(0);
  expect(b).toEqual({ t: 120, at: 0 });
  for (let i = 0; i < 120; i++) {
    const r = takeToken(b, 0);
    expect(r.ok).toBe(true);
    b = r.bucket;
  }
  expect(takeToken(b, 0)).toEqual({ ok: false, bucket: { t: 0, at: 0 } });
  expect(takeToken(b, 500)).toEqual({ ok: true, bucket: { t: 59, at: 500 } });
  expect(takeToken(b, 10_000)).toEqual({ ok: true, bucket: { t: 119, at: 10_000 } });
  expect(takeToken({ t: 0, at: 1_000 }, 900)).toEqual({ ok: false, bucket: { t: 0, at: 1_000 } });
});
```

```ts
// apps/rt/test/board-store.test.ts
import { runInDurableObject } from "cloudflare:test";
import { migrateBoardRoom } from "@quincejam/do-schema";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { BoardStore } from "../src/board/store";
import { boardDo } from "./helpers/room";

const withStore = <R>(fn: (s: BoardStore, sql: SqlStorage) => R) =>
  runInDurableObject(boardDo(uuidv7()), (_i, state) => {
    migrateBoardRoom(state.storage.sql);
    return fn(new BoardStore(state.storage), state.storage.sql);
  });
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as { code?: string }).code; } return null; };

it("starts empty, records identity, appends update rows with explicit seq", () =>
  withStore((s, sql) => {
    expect(s.meta()).toEqual({
      boardId: null, workspaceId: null, codec: null, schemaVersion: null, snapshotSeq: 0, snapshotVv: null,
      snapshotKey: null, sizeBytes: 0, flushedVv: null, snapshotAt: null,
    });
    expect(s.load()).toEqual({ snapshot: null, updates: [] });
    const [b, w] = [uuidv7(), uuidv7()];
    s.setIdentity(b, w);
    s.setIdentity(b, w);
    expect(s.meta()).toMatchObject({ boardId: b, workspaceId: w, codec: "loro-v1", schemaVersion: 0 });
    expect(code(() => s.setIdentity(uuidv7(), w))).toBe("TICKET_INVALID");
    expect(code(() => s.setIdentity(b, uuidv7()))).toBe("TICKET_INVALID");
    expect(s.appendUpdate(Uint8Array.of(1, 2, 3), "u1", Uint8Array.of(9), 1_000)).toBe(1);
    expect(s.appendUpdate(Uint8Array.of(4), "multi", Uint8Array.of(8), 2_000)).toBe(2);
    expect(sql.exec("SELECT seq, author, ts, length(bytes) AS n FROM updates ORDER BY seq").toArray()).toEqual([
      { seq: 1, author: "u1", ts: 1_000, n: 3 }, { seq: 2, author: "multi", ts: 2_000, n: 1 },
    ]);
    expect(s.meta()).toMatchObject({ sizeBytes: 4, flushedVv: Uint8Array.of(8) });
    expect(s.updateStats()).toEqual({ rows: 2, bytes: 4, oldestTs: 1_000 });
    expect(s.lastSeq()).toBe(2);
    expect(s.load()).toEqual({ snapshot: null, updates: [Uint8Array.of(1, 2, 3), Uint8Array.of(4)] });
  }));

it("writeSnapshot chunks at 900,000 bytes, drops folded rows, keeps seq monotonic", () =>
  withStore((s, sql) => {
    const b = uuidv7();
    s.setIdentity(b, uuidv7());
    s.appendUpdate(Uint8Array.of(1), "u1", Uint8Array.of(1), 1_000);
    s.appendUpdate(Uint8Array.of(2), "u1", Uint8Array.of(2), 2_000);
    const snap = new Uint8Array(2_000_001).fill(7);
    s.writeSnapshot(snap, 2, Uint8Array.of(5), 3_000);
    expect(sql.exec("SELECT part, length(bytes) AS n FROM snapshot ORDER BY part").toArray()).toEqual([
      { part: 0, n: 900_000 }, { part: 1, n: 900_000 }, { part: 2, n: 200_001 },
    ]);
    expect(s.updateStats()).toEqual({ rows: 0, bytes: 0, oldestTs: null });
    expect(s.meta()).toMatchObject({
      snapshotSeq: 2, snapshotVv: Uint8Array.of(5), flushedVv: Uint8Array.of(5), sizeBytes: 2_000_001,
      snapshotAt: 3_000, snapshotKey: null,
    });
    expect(s.load()).toEqual({ snapshot: snap, updates: [] });
    expect(s.snapshotUploadPending()).toBe(true);
    s.setSnapshotKey(`boards/${b}/snap/2.loro`);
    expect(s.snapshotUploadPending()).toBe(false);
    expect(s.appendUpdate(Uint8Array.of(3), "u1", Uint8Array.of(6), 4_000)).toBe(3);   // not 1
    expect(s.meta().sizeBytes).toBe(2_000_002);
    s.writeSnapshot(Uint8Array.of(1, 2), 3, Uint8Array.of(6), 5_000);
    expect(sql.exec("SELECT count(*) AS n FROM snapshot").one().n).toBe(1);
    expect(s.snapshotUploadPending()).toBe(true);
    expect(sql.exec("SELECT k FROM meta ORDER BY k").toArray().map((r) => r.k)).toEqual([
      "board_id", "codec", "flushed_vv", "schema_version", "size_bytes", "snapshot_at", "snapshot_key",
      "snapshot_seq", "snapshot_vv", "workspace_id",
    ]);
  }));
```

- [ ] **Step 2: Run them and see them fail**

Run: `pnpm --filter @quincejam/rt exec vitest run test/policy-bucket.test.ts test/board-store.test.ts`
Expected: FAIL, modules `../src/constants`, `../src/board/store` not found.

- [ ] **Step 3: Implement `constants.ts`** with the ten exports of the "Values this plan fixes" table.

- [ ] **Step 4: Implement `policy.ts` and `bucket.ts`**

`shouldSnapshot` is `rows >= 200 || bytes >= 1_000_000 || (oldestTs !== null && now - oldestTs >= 60_000) || (sockets === 0 && rows > 0)` using the constants. `takeToken` refills `(now - at) * FRAMES_PER_SECOND / 1000` tokens when `now > at`, caps at `FRAMES_PER_SECOND`, then takes one if at least one is available; when the clock has not advanced `at` is kept.

- [ ] **Step 5: Implement `BoardStore`** to the signatures and comments above. Every multi-statement write runs inside `storage.transactionSync`. BLOB columns are returned by SQLite as `ArrayBuffer`; convert to `Uint8Array`.

- [ ] **Step 6: Run the tests and see them pass**

Run: `pnpm --filter @quincejam/rt exec vitest run test/policy-bucket.test.ts test/board-store.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 7: Commit**

```bash
git add apps/rt/src/constants.ts apps/rt/src/board/store.ts apps/rt/src/board/policy.ts apps/rt/src/ws/bucket.ts apps/rt/test/policy-bucket.test.ts apps/rt/test/board-store.test.ts
git commit -m "feat(rt): BoardStore, snapshot policy and token bucket"
```

---

### Task 6: BoardRoom upgrade, HELLO, JOIN and LEAVE

**Files:**
- Create: `apps/rt/src/ticket.ts`, `apps/rt/src/http.ts`, `apps/rt/src/ws/sockets.ts`
- Modify: `apps/rt/src/board/room.ts`
- Test: `apps/rt/test/board-upgrade.test.ts`

**Interfaces:**
- Consumes: `verifyTicket`, `canEdit`, `TicketClaims`, `TicketLimits` from `@quincejam/auth/ticket`; `QjError`, `toErrorBody`, `WS_CLOSE` from `@quincejam/protocol/errors`; `EntitlementExceededError` from `@quincejam/entitlements`; `frame`, `Peer` from `@quincejam/protocol/frames`; `BoardRoomRpc` from `@quincejam/protocol/rpc`; `getBlobs`, `Blobs` from `@quincejam/adapters`; `metric`, `createLogger` from `@quincejam/log`; `BoardStore`, `newBucket`, `LoroEngineFactory`, `migrateBoardRoom`.
- Produces:

```ts
// apps/rt/src/ticket.ts
export function ticketFromRequest(request: Request): string | null;   // query "ticket", else "Authorization: Bearer <ticket>"
/** Throws QjError: TICKET_INVALID (missing, bad signature, claims.bid !== expect.id), TICKET_EXPIRED, ROOM_MODE_UNSUPPORTED (claims.mode not in expect.modes). */
export function authenticate(
  request: Request,
  env: { TICKET_SECRET: string; TICKET_SECRET_PREV?: string },
  expect: { id: string; modes: readonly RoomMode[] },
): Promise<TicketClaims>;

// apps/rt/src/http.ts
export function errorResponse(e: unknown): Response;      // Response.json(toErrorBody(e).body, { status: toErrorBody(e).status })
export function requestIdOf(request: Request): string;    // header X-QJ-Request-Id, else query "rid", else uuidv7()
export function upgradeRequired(request: Request): void;  // throws new QjError("BAD_REQUEST", "expected a WebSocket upgrade", { status: 426 }) unless Upgrade is "websocket"

// apps/rt/src/ws/sockets.ts
export interface SocketAttachment {
  uid: string; cid: string; role: TicketRole; anon: boolean; lim: TicketLimits; bucket: Bucket; rid: string;
}
export function attachmentOf<T = SocketAttachment>(ws: WebSocket): T;
export function peerOf(a: Pick<SocketAttachment, "cid" | "uid" | "role" | "anon">): Peer;
/** Open sockets only (readyState 1), optionally by tag, optionally excluding one. */
export function liveSockets(ctx: DurableObjectState, tag?: string, except?: WebSocket): WebSocket[];
/** A send that throws on one socket is swallowed so the fan-out continues. Returns the number delivered. */
export function sendAll(sockets: Iterable<WebSocket>, bytes: Uint8Array, except?: WebSocket): number;
export function sendError(ws: WebSocket, e: unknown, fatal?: boolean): void;   // frame.error(toErrorBody(e).body, fatal ?? false)

// apps/rt/src/board/room.ts
export class BoardRoom extends DurableObject<RtEnv> implements BoardRoomRpc {
  engine: SyncEngine | null;                               // public so tests can inspect and replace it
  blobs: Blobs;                                            // getBlobs(env); public so tests can spy
  events: { send(message: EventsMessage): Promise<void> }; // env.EVENTS; public so tests can spy
  fetch(request: Request): Promise<Response>;              // routes by the last path segment: "ws" here; "snapshot" and "updates" in Task 10
  webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void>;
  webSocketError(ws: WebSocket, error: unknown): Promise<void>;
  // revoke, stats, exportAt, refreshEntitlements: throw QjError("NOT_IMPLEMENTED") until Task 10
}
```

- [ ] **Step 1: Write the failing test** in `apps/rt/test/board-upgrade.test.ts`

```ts
import { runInDurableObject } from "cloudflare:test";
import { TEST_TICKET_SECRET } from "@quincejam/auth/testing";
import { mintTicket } from "@quincejam/auth/ticket";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import type { SocketAttachment } from "../src/ws/sockets";
import { newDoc } from "./helpers/loro";
import { boardDo, claims, open, sqlAll, ticket, upgrade } from "./helpers/room";

const path = (id: string) => `/v1/boards/${id}/ws`;
const PREV = "prev-ticket-secret-0123456789abcdef0123456789abcd";

it("rejects a missing, forged, wrong-board or expired ticket with 401", async () => {
  const id = uuidv7();
  const expired = (await mintTicket(claims(id), { TICKET_SECRET: TEST_TICKET_SECRET }, { ttlSeconds: -5 })).ticket;
  const cases: [string, string][] = [
    ["", "TICKET_INVALID"],
    ["not-a-jwt", "TICKET_INVALID"],
    [await ticket(id, {}, "wrong-secret-0123456789abcdef0123456789abcdef01"), "TICKET_INVALID"],
    [await ticket(uuidv7()), "TICKET_INVALID"],
    [expired, "TICKET_EXPIRED"],
  ];
  for (const [t, code] of cases) {
    const res = await upgrade(boardDo(id), path(id), t);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe(code);
  }
  expect(await sqlAll(boardDo(id), "SELECT k FROM meta")).toEqual([]);
});

it("accepts a ticket signed with TICKET_SECRET_PREV", async () => {
  const id = uuidv7();
  expect((await upgrade(boardDo(id), path(id), await ticket(id, {}, PREV))).status).toBe(101);
});

it("answers 426 without an Upgrade header and 400 ROOM_MODE_UNSUPPORTED for other modes", async () => {
  const id = uuidv7();
  const plain = await boardDo(id).fetch(`http://rt.test${path(id)}?ticket=${await ticket(id)}`);
  expect(plain.status).toBe(426);
  expect(((await plain.json()) as { code: string }).code).toBe("BAD_REQUEST");
  for (const mode of ["e2e", "ephemeral", "peer"] as const) {
    const res = await upgrade(boardDo(id), path(id), await ticket(id, { mode }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("ROOM_MODE_UNSUPPORTED");
  }
});

it("sends HELLO, tags the socket, stores a small attachment, learns its identity", async () => {
  const id = uuidv7();
  const who = { sub: uuidv7(), cid: uuidv7(), wid: uuidv7(), role: "editor" as const, lim: { editors: 5, bytes: 100 } };
  const a = await open(id, who);
  const hello = await a.next("hello");
  expect(hello).toMatchObject({ v: 1, seq: 0, codec: "loro-v1", peers: [], cid: who.cid, role: "editor", mode: "hosted" });
  expect(hello.vv).toEqual(newDoc(1).oplogVersion().encode());
  await runInDurableObject(boardDo(id), (_i, state) => {
    const [ws] = state.getWebSockets();
    expect(state.getTags(ws!).sort()).toEqual([`c:${who.cid}`, "cap:edit", "r:editor", `u:${who.sub}`]);
    const att = ws!.deserializeAttachment() as SocketAttachment;
    expect(att).toMatchObject({ uid: who.sub, cid: who.cid, role: "editor", anon: false, lim: { editors: 5, bytes: 100 } });
    expect(att.bucket.t).toBe(120);
    expect(JSON.stringify(att).length).toBeLessThan(16_384);
  });
  expect(await sqlAll(boardDo(id), "SELECT k, v FROM meta WHERE k IN ('board_id','workspace_id','codec') ORDER BY k")).toEqual([
    { k: "board_id", v: id }, { k: "codec", v: "loro-v1" }, { k: "workspace_id", v: who.wid },
  ]);
  // a ticket for the same board in another workspace is refused
  expect((await upgrade(boardDo(id), path(id), await ticket(id, { wid: uuidv7() }))).status).toBe(401);
});

it("lists peers in HELLO, broadcasts JOIN and LEAVE, answers ping without a frame", async () => {
  const id = uuidv7();
  const A = { sub: uuidv7(), cid: uuidv7(), role: "editor" as const };
  const B = { sub: uuidv7(), cid: uuidv7(), role: "viewer" as const, anon: true };
  const a = await open(id, A);
  const b = await open(id, B);
  expect((await b.next("hello")).peers).toEqual([{ cid: A.cid, uid: A.sub, role: "editor", anon: false }]);
  expect((await a.next("join")).peer).toEqual({ cid: B.cid, uid: B.sub, role: "viewer", anon: true });
  await runInDurableObject(boardDo(id), (_i, state) => {
    expect(state.getTags(state.getWebSockets(`u:${B.sub}`)[0]!).sort()).toEqual([`c:${B.cid}`, "r:viewer", `u:${B.sub}`]);
  });
  a.send("ping");
  await expect.poll(() => a.texts).toEqual(["pong"]);
  b.close();
  expect((await a.next("leave")).cid).toBe(B.cid);
});

it("enforces board.max_concurrent_editors from the ticket with HTTP 429", async () => {
  const id = uuidv7();
  const lim = { editors: 2, bytes: null };
  await open(id, { role: "editor", lim });
  await open(id, { role: "owner", lim });                       // owners count: tag cap:edit
  const res = await upgrade(boardDo(id), path(id), await ticket(id, { role: "editor", lim }));
  expect(res.status).toBe(429);
  expect(await res.json()).toMatchObject({
    code: "ENTITLEMENT_EXCEEDED", feature_key: "board.max_concurrent_editors", current: 2, limit: 2,
  });
  for (const role of ["viewer", "commenter"] as const) {
    expect((await upgrade(boardDo(id), path(id), await ticket(id, { role, lim }))).status).toBe(101);
  }
  // null means unlimited
  expect((await upgrade(boardDo(id), path(id), await ticket(id, { role: "editor" }))).status).toBe(101);
});

it("a reconnect with the same cid and user replaces the old socket (Review Focus 1)", async () => {
  const id = uuidv7();
  const who = { sub: uuidv7(), cid: uuidv7(), role: "editor" as const, lim: { editors: 1, bytes: null } };
  const first = await open(id, who);
  const watcher = await open(id, { role: "viewer" });
  await watcher.next("hello");
  const second = await open(id, who);                           // 101, not 429
  expect(await first.waitClosed()).toMatchObject({ code: 1000, reason: "replaced" });
  await watcher.none("leave", 300);                             // the cid never left the room
  expect((await second.next("hello")).peers.map((p) => p.role)).toEqual(["viewer"]);
  await runInDurableObject(boardDo(id), (_i, state) => {
    expect(state.getWebSockets("cap:edit").filter((ws) => ws.readyState === 1)).toHaveLength(1);
  });
  // the same cid presented by another user is refused
  const stolen = await upgrade(boardDo(id), path(id), await ticket(id, { cid: who.cid, sub: uuidv7() }));
  expect(stolen.status).toBe(409);
  expect(((await stolen.json()) as { code: string }).code).toBe("CONFLICT");
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/rt exec vitest run test/board-upgrade.test.ts`
Expected: FAIL, the first upgrade returns a non-401 status (the skeleton class has no `fetch`).

- [ ] **Step 3: Implement `ticket.ts`, `http.ts`, `ws/sockets.ts`** to the signatures above.

- [ ] **Step 4: Implement the BoardRoom constructor and upgrade path**

Constructor: `ctx.blockConcurrencyWhile(async () => migrateBoardRoom(ctx.storage.sql))`, then `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))`, then build `store`, `blobs`, `events`.

`fetch` wraps everything in try/catch and returns `errorResponse(e)`. For `.../ws`, in this order:

1. `upgradeRequired(request)`.
2. `claims = await authenticate(request, this.env, { id: <boardId from the path>, modes: ["hosted"] })`.
3. `await this.ensureLoaded(claims)`: `store.setIdentity(claims.bid, claims.wid)` and, when `engine` is null, `engine = LoroEngineFactory.loadFrom(...store.load())`. Guard with one in-flight promise so concurrent first requests load once. (Task 8 adds the blob probe here.)
4. Replacement: for each live socket tagged `c:{cid}`, if its attachment `uid` differs from `claims.sub` throw `new QjError("CONFLICT", "client id in use")`; otherwise remember it as replaced.
5. Editor limit: when `canEdit(claims.role)` and `claims.lim.editors !== null`, count live sockets tagged `cap:edit` excluding the replaced ones; if the count is `>= lim.editors` throw `new EntitlementExceededError("board.max_concurrent_editors", count, lim.editors)`.
6. Close every replaced socket with `close(1000, "replaced")`.
7. `new WebSocketPair()`, `ctx.acceptWebSocket(server, tags)` with tags `u:{sub}`, `r:{role}`, `c:{cid}` and `cap:edit` when `canEdit(role)`; `server.serializeAttachment({ uid, cid, role, anon, lim, bucket: newBucket(Date.now()), rid: requestIdOf(request) })`.
8. Send `frame.hello({ seq: store.lastSeq(), vv: engine.versionVector(), codec: DOC_CODEC, peers, cid, role, mode })` where `peers` are the other live sockets; `sendAll` a `frame.join(peer)` to the others; `metric(env, "ws_connect", 1, { wid, bid })`.
9. Return `new Response(null, { status: 101, webSocket: client })`.

`webSocketClose` and `webSocketError` share one path: read the attachment, and if no other live socket carries tag `c:{cid}`, `sendAll` a `frame.leave(cid)` to the rest. Do not call `ws.close` for a peer-initiated close (the runtime replies by itself on this compatibility date).

- [ ] **Step 5: Run the test and see it pass**

Run: `pnpm --filter @quincejam/rt exec vitest run test/board-upgrade.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 6: Commit**

```bash
git add apps/rt/src/ticket.ts apps/rt/src/http.ts apps/rt/src/ws/sockets.ts apps/rt/src/board/room.ts apps/rt/test/board-upgrade.test.ts
git commit -m "feat(rt): BoardRoom upgrade with ticket auth, editor limit and presence"
```

---

### Task 7: BoardRoom frames: UPDATE, SYNC, SNAPSHOT_REQ, PRESENCE, limits

**Files:**
- Modify: `apps/rt/src/board/room.ts`
- Test: `apps/rt/test/board-messages.test.ts`

**Interfaces:**
- Consumes: everything from Task 6; `takeToken` (Task 5); `frameType`, `FRAME`, `frame` from `@quincejam/protocol/frames`; `MAX_FRAME_BYTES` from `@quincejam/protocol/constants`; `FLUSH_DELAY_MS`.
- Produces on `BoardRoom`:

```ts
webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void>;
/** Shared by the socket path and POST /updates (Task 10). Throws QjError("READ_ONLY"), EntitlementExceededError("board.max_bytes", ...), QjError("BAD_UPDATE"). On accept: updates pending, fans out to every live socket except `except`, arms the flush alarm. */
acceptUpdate(bytes: Uint8Array, from: { uid: string; role: TicketRole; lim: TicketLimits; rid: string }, except?: WebSocket): Promise<void>;
readonly pending: { bytes: number; authors: Set<string>; dirty: boolean; rid: string | null };
```

- [ ] **Step 1: Write the failing test** in `apps/rt/test/board-messages.test.ts`

```ts
import { runInDurableObject } from "cloudflare:test";
import { frame } from "@quincejam/protocol/frames";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { edit, newDoc, textOf } from "./helpers/loro";
import { alarmIn, boardDo, open, sqlAll } from "./helpers/room";

it("relays Loro updates between two clients in both directions and arms a 2 s flush", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  const docA = newDoc(1);
  const u1 = edit(docA, "hello");
  a.send(frame.update(u1));
  expect(textOf([(await b.next("update")).bytes])).toBe("hello");
  await a.none("update");                                        // no echo, no ack
  const ms = await alarmIn(boardDo(id));
  expect(ms).toBeGreaterThan(1_000);
  expect(ms).toBeLessThanOrEqual(2_000);
  const docB = newDoc(2);
  docB.import(u1);
  b.send(frame.update(edit(docB, " world")));
  expect(textOf([u1, (await a.next("update")).bytes])).toBe("hello world");
  a.send(frame.update(u1));                                      // duplicate: accepted, not rebroadcast
  await b.none("update");
});

it("viewers and commenters get a non-fatal READ_ONLY and stay connected", async () => {
  const id = uuidv7();
  const watcher = await open(id);
  for (const role of ["viewer", "commenter"] as const) {
    const s = await open(id, { role });
    s.send(frame.update(edit(newDoc(1), "x")));
    expect(await s.next("error")).toMatchObject({ fatal: false, error: { code: "READ_ONLY" } });
    s.send(frame.sync(new Uint8Array(0)));
    await s.next("syncReply");
    expect(s.closed).toBeNull();
  }
  await watcher.none("update");
});

it("rejects an update over lim.bytes with ENTITLEMENT_EXCEEDED for board.max_bytes, counting pending bytes", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  const [u1, u2] = [edit(d, "x".repeat(200)), edit(d, "y".repeat(200))];
  const a = await open(id, { lim: { editors: null, bytes: u1.length + u2.length - 1 } });
  const b = await open(id, { role: "viewer" });
  a.send(frame.update(u1));                                      // fits
  await b.next("update");
  a.send(frame.update(u2));                                      // one byte too many
  expect(await a.next("error")).toMatchObject({
    fatal: false,
    error: { code: "ENTITLEMENT_EXCEEDED", feature_key: "board.max_bytes", current: u1.length, limit: u1.length + u2.length - 1 },
  });
  await b.none("update");
  const c = await open(id, { lim: { editors: null, bytes: u1.length + u2.length } });
  c.send(frame.update(u2));                                      // exactly at the limit
  await b.next("update");
});

it("answers BAD_UPDATE for bytes the engine cannot import", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(Uint8Array.of(1, 2, 3, 4)));
  expect(await a.next("error")).toMatchObject({ fatal: false, error: { code: "BAD_UPDATE" } });
  await b.none("update");
  expect(await alarmIn(boardDo(id))).toBeNull();
});

it("SYNC returns what the peer lacks and SNAPSHOT_REQ the whole document", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  const c = await open(id, { role: "viewer" });
  c.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await c.next("syncReply")).bytes])).toBe("hello");
  c.send(frame.snapshotReq());
  expect(textOf([(await c.next("snapshot")).bytes])).toBe("hello");
});

it("relays PRESENCE unchanged to the others and persists nothing", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id, { role: "viewer" }), await open(id)];
  a.send(frame.presence("c-a", { x: 1, y: 2 }));
  expect(await b.next("presence")).toEqual({ t: "presence", cid: "c-a", data: { x: 1, y: 2 } });
  await a.none("presence");
  expect(await sqlAll(boardDo(id), "SELECT count(*) AS n FROM updates")).toEqual([{ n: 0 }]);
  expect(await alarmIn(boardDo(id))).toBeNull();
});

it("closes with 1009 over 1 MiB and accepts exactly 1 MiB", async () => {
  const id = uuidv7();
  const a = await open(id);
  a.send(new Uint8Array(1_048_576).fill(2));                     // an UPDATE frame of the maximum size
  expect((await a.next("error")).error.code).toBe("BAD_UPDATE"); // judged as an update, not closed
  a.send(new Uint8Array(1_048_577).fill(2));
  expect((await a.waitClosed()).code).toBe(1009);
});

it("closes with 1008 after the token bucket is empty", async () => {
  const id = uuidv7();
  const a = await open(id, { role: "viewer" });
  const p = frame.presence("c", 1);
  for (let i = 0; i < 400; i++) a.send(p);
  expect((await a.waitClosed()).code).toBe(1008);
});

it("malformed input is a non-fatal BAD_FRAME (Review Focus 5)", async () => {
  const id = uuidv7();
  const a = await open(id);
  const bad: (Uint8Array | string)[] = [
    "hello",                                                     // a text message other than ping
    Uint8Array.of(0x7e),                                         // unknown type byte
    new Uint8Array(0),                                           // zero-length message
    frame.join({ cid: "c", uid: "u", role: "viewer", anon: false }),   // server-only frame
    frame.hello({ seq: 0, vv: new Uint8Array(0), codec: "x", peers: [], cid: "c", role: "viewer", mode: "hosted" }),
    frame.signal({ kind: "bye", data: null }),                   // Signaling-only frame
    frame.sync(Uint8Array.of(255, 255, 255)),                    // garbage version vector
  ];
  for (const m of bad) {
    a.send(m);
    expect(await a.next("error")).toMatchObject({ fatal: false, error: { code: "BAD_FRAME" } });
  }
  a.send(frame.sync(new Uint8Array(0)));
  await a.next("syncReply");
  expect(a.closed).toBeNull();
});

it("an internal failure sends a fatal INTERNAL and closes with 1011", async () => {
  const id = uuidv7();
  const a = await open(id);
  await runInDurableObject(boardDo(id), (i) => {
    i.engine = { ...i.engine!, ingest: () => { throw new Error("boom"); } };
  });
  a.send(frame.update(edit(newDoc(1), "x")));
  expect(await a.next("error")).toMatchObject({ fatal: true, error: { code: "INTERNAL" } });
  expect((await a.waitClosed()).code).toBe(1011);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/rt exec vitest run test/board-messages.test.ts`
Expected: FAIL, `Timed out waiting for update` in the first test (no `webSocketMessage` yet).

- [ ] **Step 3: Implement `webSocketMessage`**, in this order

1. `takeToken(att.bucket, Date.now())`; write the new bucket back with `serializeAttachment`; when not ok, `ws.close(1008, "rate limit")` and return.
2. A string message: `sendError(ws, new QjError("BAD_FRAME"))`, return.
3. `message.byteLength > MAX_FRAME_BYTES`: `ws.close(1009, "frame too large")`, return.
4. `await this.ensureLoaded()` (after hibernation the engine is null; identity is already in `meta`).
5. Switch on `frameType`: `PRESENCE` relays the raw message to the other live sockets without decoding; `UPDATE` calls `acceptUpdate(payload, att, ws)`; `SYNC` replies `frame.syncReply(bytes)` or, when `engine.since` returns null, `frame.snapshot(engine.snapshot())`; `SNAPSHOT_REQ` (exactly one byte) replies `frame.snapshot(engine.snapshot())`; anything else is `BAD_FRAME`.
6. Errors: anything for which `isQjError(e)` is true goes out with `sendError(ws, e, false)`. Anything else is logged, answered with `sendError(ws, new QjError("INTERNAL"), true)`, and the socket is closed with `1011`.

- [ ] **Step 4: Implement `acceptUpdate`**, in this order

1. `!canEdit(from.role)` throws `QjError("READ_ONLY")`.
2. `from.lim.bytes !== null && store.meta().sizeBytes + pending.bytes + bytes.length > from.lim.bytes` throws `new EntitlementExceededError("board.max_bytes", store.meta().sizeBytes + pending.bytes, from.lim.bytes)`.
3. Take `before = engine.versionVector()`, then `engine.ingest(bytes, from.uid)`. Not accepted throws `QjError("BAD_UPDATE")`.
4. When `broadcast` is true: `pending.bytes += bytes.length`, `sendAll(live sockets, frame.update(bytes), except)`, `metric(env, "update_bytes", bytes.length, { wid, bid })`. When the version vector now differs byte for byte from `before`: `pending.dirty = true`, add `from.uid` to `pending.authors`, set `pending.rid = from.rid`.
5. When `pending.dirty` and no alarm is armed (`await ctx.storage.getAlarm()` is null), `setAlarm(Date.now() + FLUSH_DELAY_MS)`.

- [ ] **Step 5: Run the test and see it pass**

Run: `pnpm --filter @quincejam/rt exec vitest run test/board-messages.test.ts`
Expected: PASS (10 tests).

- [ ] **Step 6: Commit**

```bash
git add apps/rt/src/board/room.ts apps/rt/test/board-messages.test.ts
git commit -m "feat(rt): BoardRoom UPDATE, SYNC, PRESENCE and per-socket limits"
```

---

### Task 8: BoardRoom persistence: flush, snapshot, load, engine drop, eviction

**Files:**
- Modify: `apps/rt/src/board/room.ts`
- Create: `apps/rt/test/helpers/spies.ts`
- Test: `apps/rt/test/board-persistence.test.ts`

**Interfaces:**
- Consumes: `BoardStore`, `shouldSnapshot`, constants (Task 5); `blobKeys`, `parseBoardSnapshotKey` from `@quincejam/db/keys`; `makeMessage`, `BoardSnapshottedMessageSchema`, `EventsMessage`, `EventsMessageSchema` from `@quincejam/protocol/queue`; `Blobs` from `@quincejam/adapters`.
- Produces on `BoardRoom`:

```ts
alarm(): Promise<void>;
/** Synchronous. When pending.dirty and the coalesced update fits one row (<= SNAPSHOT_CHUNK_BYTES): appends it, resets pending, returns its seq. When it does not fit: returns null and leaves pending dirty (the caller must snapshot). When nothing is dirty: returns null. */
flush(now?: number): number | null;
/** Forces a snapshot of the current state: SQLite chunks, blob object, board.snapshotted. Rejects with QjError("UPSTREAM_FAILED") when the blob put or the queue send fails; the SQLite snapshot is already written by then. */
snapshotNow(now?: number): Promise<{ key: string; seq: number; sizeBytes: number }>;
```

```ts
// apps/rt/test/helpers/spies.ts
/** Replaces instance.events.send with a recorder and returns the live array. Call again after an eviction. */
export function captureEvents(stub: DurableObjectStub<BoardRoom>): Promise<EventsMessage[]>;
```

- [ ] **Step 1: Write the failing test** in `apps/rt/test/board-persistence.test.ts`

```ts
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { frame } from "@quincejam/protocol/frames";
import { EventsMessageSchema } from "@quincejam/protocol/queue";
import { boardRoomStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import { expect, it, vi } from "vitest";
import { edit, newDoc, textOf } from "./helpers/loro";
import { alarmIn, boardDo, open, sqlAll, ticket, upgrade } from "./helpers/room";
import { captureEvents } from "./helpers/spies";

const key = (id: string, seq: number) => `boards/${id}/snap/${seq}.loro`;
const blobText = async (k: string) => textOf([new Uint8Array(await (await env.BLOBS!.get(k))!.arrayBuffer())]);
const rows = (id: string) =>
  sqlAll<{ seq: number; author: string; bytes: Uint8Array }>(boardDo(id), "SELECT seq, author, bytes FROM updates ORDER BY seq");
const metaOf = async (id: string) =>
  Object.fromEntries((await sqlAll<{ k: string; v: unknown }>(boardDo(id), "SELECT k, v FROM meta")).map((r) => [r.k, r.v]));

it("writes one coalesced row per alarm and arms nothing when idle", async () => {
  const id = uuidv7();
  const A = { sub: uuidv7() };
  const [a, b] = [await open(id, A), await open(id)];
  const d = newDoc(1);
  for (const ch of ["a", "b", "c"]) a.send(frame.update(edit(d, ch)));
  for (let i = 0; i < 3; i++) await b.next("update");
  expect(await runDurableObjectAlarm(boardDo(id))).toBe(true);
  const first = await rows(id);
  expect(first.map((r) => [r.seq, r.author])).toEqual([[1, A.sub]]);
  expect(textOf([first[0]!.bytes])).toBe("abc");
  expect((await metaOf(id)).size_bytes).toBe(first[0]!.bytes.length);
  expect(await alarmIn(boardDo(id))).toBeNull();
  expect(await runDurableObjectAlarm(boardDo(id))).toBe(false);
  const dB = newDoc(2);
  dB.import(first[0]!.bytes);
  a.send(frame.update(edit(d, "d")));
  b.send(frame.update(edit(dB, "e")));
  await a.next("update");
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  expect((await rows(id)).map((r) => [r.seq, r.author])).toEqual([[1, A.sub], [2, "multi"]]);
  expect(await runInDurableObject(boardDo(id), (i) => i.engine !== null)).toBe(true);   // sockets remain
});

it("snapshots when the last socket leaves: chunks, blob object, board.snapshotted, engine dropped", async () => {
  const id = uuidv7();
  const wid = uuidv7();
  const events = await captureEvents(boardDo(id));
  const [a, b] = [await open(id, { wid }, "rid-a"), await open(id, { wid })];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  a.close();
  b.close();
  await vi.waitFor(async () => expect(await env.BLOBS!.head(key(id, 1))).not.toBeNull());
  expect(await blobText(key(id, 1))).toBe("hello");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  expect(events[0]).toMatchObject({
    v: 1, type: "board.snapshotted", boardId: id, workspaceId: wid, key: key(id, 1), seq: 1,
    sizeBytes: (await env.BLOBS!.head(key(id, 1)))!.size, frontiers: [{ peer: "1", counter: 4 }], reqId: "rid-a",
  });
  expect(EventsMessageSchema.safeParse(events[0]).success).toBe(true);
  expect(await rows(id)).toEqual([]);
  expect(await metaOf(id)).toMatchObject({ snapshot_seq: 1, snapshot_key: key(id, 1), size_bytes: events[0]!.sizeBytes });
  expect(await sqlAll(boardDo(id), "SELECT count(*) AS n FROM snapshot")).toEqual([{ n: 1 }]);
  await vi.waitFor(async () => expect(await runInDurableObject(boardDo(id), (i) => i.engine)).toBeNull());
  expect(await alarmIn(boardDo(id))).toBeNull();
});

it("snapshots after 60 s of activity while clients stay connected", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  const d = newDoc(1);
  a.send(frame.update(edit(d, "one")));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  expect(await env.BLOBS!.head(key(id, 1))).toBeNull();          // one fresh row: no threshold reached
  await runInDurableObject(boardDo(id), (_i, s) => { s.storage.sql.exec("UPDATE updates SET ts = ts - 60000"); });
  a.send(frame.update(edit(d, " two")));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  expect(await blobText(key(id, 2))).toBe("one two");
  expect(await rows(id)).toEqual([]);
});

it("a flush too large for one row becomes a chunked snapshot", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id, { role: "viewer" })];
  const d = newDoc(1);
  const noise = () => Array.from(crypto.getRandomValues(new Uint8Array(700_000)), (n) => String.fromCharCode(33 + (n % 90))).join("");
  a.send(frame.update(edit(d, noise())));
  a.send(frame.update(edit(d, noise())));
  await b.next("update");
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  expect(await rows(id)).toEqual([]);
  const parts = await sqlAll<{ n: number }>(boardDo(id), "SELECT length(bytes) AS n FROM snapshot ORDER BY part");
  expect(parts.length).toBeGreaterThanOrEqual(2);
  expect(Math.max(...parts.map((p) => p.n))).toBeLessThanOrEqual(900_000);
  expect((await metaOf(id)).snapshot_seq).toBe(1);
  expect(await env.BLOBS!.head(key(id, 1))).not.toBeNull();
});

it("reloads from SQLite after a forced eviction; sockets stay connected", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  await evictDurableObject(boardDo(id));
  expect((await boardRoomStub(env.BOARD_ROOM, id).stats()).engineLoaded).toBe(false);
  b.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await b.next("syncReply")).bytes])).toBe("hello");
  expect(a.closed).toBeNull();
});

it("loses only the unflushed tail on eviction and accepts the client's resend", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  const d = newDoc(1);
  const [u1, u2] = [edit(d, "one"), edit(d, " two")];
  a.send(frame.update(u1));
  await b.next("update");
  await runDurableObjectAlarm(boardDo(id));
  a.send(frame.update(u2));                                      // accepted, relayed, not yet flushed
  await b.next("update");
  await evictDurableObject(boardDo(id));
  a.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await a.next("syncReply")).bytes])).toBe("one");   // the documented loss window
  a.send(frame.update(u2));                                      // a local-first client resends
  await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).not.toBeNull());
  await runDurableObjectAlarm(boardDo(id));
  const c = await open(id, { role: "viewer" });
  c.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await c.next("syncReply")).bytes])).toBe("one two");
});

it("restores the newest snapshot from blobs when SQLite is empty, and keeps seq monotonic", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  edit(d, "from blobs");
  await env.BLOBS!.put(key(id, 41), d.export({ mode: "snapshot" }));
  await env.BLOBS!.put(key(id, 7), newDoc(2).export({ mode: "snapshot" }));   // "7" sorts after "41" as text
  const a = await open(id);
  expect((await a.next("hello")).seq).toBe(41);
  a.send(frame.snapshotReq());
  expect(textOf([(await a.next("snapshot")).bytes])).toBe("from blobs");
  expect(await metaOf(id)).toMatchObject({ snapshot_seq: 41, snapshot_key: key(id, 41) });
  a.send(frame.update(edit(d, "!")));
  await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).not.toBeNull());
  await runDurableObjectAlarm(boardDo(id));
  expect((await rows(id)).map((r) => r.seq)).toEqual([42]);
});

it("a stale SYNC against a shallow snapshot gets a full SNAPSHOT", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  edit(d, "old ");
  edit(d, "new");
  await env.BLOBS!.put(key(id, 3), d.export({ mode: "shallow-snapshot", frontiers: d.oplogFrontiers() }));
  const a = await open(id, { role: "viewer" });
  a.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await a.next("snapshot")).bytes])).toBe("old new");
  await a.none("syncReply");
});

it("a failed blob probe on first open returns 502 and leaves the room uninitialised (Review Focus 2)", async () => {
  const id = uuidv7();
  await runInDurableObject(boardDo(id), (i) => { vi.spyOn(i.blobs, "list").mockRejectedValueOnce(new Error("blob store down")); });
  const res = await upgrade(boardDo(id), `/v1/boards/${id}/ws`, await ticket(id));
  expect(res.status).toBe(502);
  expect(((await res.json()) as { code: string }).code).toBe("UPSTREAM_FAILED");
  expect(await sqlAll(boardDo(id), "SELECT k FROM meta")).toEqual([]);
  expect((await upgrade(boardDo(id), `/v1/boards/${id}/ws`, await ticket(id))).status).toBe(101);
});

it("keeps the snapshot in SQLite and retries when the blob put fails (Review Focus 2)", async () => {
  const id = uuidv7();
  const events = await captureEvents(boardDo(id));
  const a = await open(id);
  await a.next("hello");
  await runInDurableObject(boardDo(id), (i) => { vi.spyOn(i.blobs, "put").mockRejectedValueOnce(new Error("down")); });
  a.send(frame.update(edit(newDoc(1), "hello")));
  await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).not.toBeNull());
  a.close();
  await vi.waitFor(async () => expect(await sqlAll(boardDo(id), "SELECT count(*) AS n FROM snapshot")).toEqual([{ n: 1 }]));
  await vi.waitFor(async () => expect(await alarmIn(boardDo(id))).toBeGreaterThan(20_000));   // retry armed BLOB_RETRY_MS out
  expect(await alarmIn(boardDo(id))).toBeLessThanOrEqual(30_000);
  expect(events).toEqual([]);
  expect((await metaOf(id)).snapshot_key).toBeUndefined();
  expect(await env.BLOBS!.head(key(id, 1))).toBeNull();
  expect(await runDurableObjectAlarm(boardDo(id))).toBe(true);
  expect(await blobText(key(id, 1))).toBe("hello");
  expect(events).toHaveLength(1);
  expect((await metaOf(id)).snapshot_key).toBe(key(id, 1));
  expect(await alarmIn(boardDo(id))).toBeNull();
});

it("an update that arrives while the snapshot is uploading is kept and gets its own flush (Review Focus 3)", async () => {
  const id = uuidv7();
  const d = newDoc(1);
  const [u1, u2] = [edit(d, "one"), edit(d, " two")];
  const [a, b] = [await open(id), await open(id, { role: "viewer" })];
  a.send(frame.update(u1));
  await b.next("update");
  await runInDurableObject(boardDo(id), async (i, state) => {
    const put = i.blobs.put.bind(i.blobs);
    vi.spyOn(i.blobs, "put").mockImplementationOnce(async (...args) => {
      const editor = state.getWebSockets("cap:edit")[0]!;
      await i.webSocketMessage(editor, frame.update(u2).slice().buffer);   // lands mid-upload
      return put(...args);
    });
    expect((await i.snapshotNow()).seq).toBe(1);
    expect(i.pending.dirty).toBe(true);
  });
  expect(await blobText(key(id, 1))).toBe("one");                // the snapshot does not claim the late update
  expect(await alarmIn(boardDo(id))).not.toBeNull();
  expect(await runDurableObjectAlarm(boardDo(id))).toBe(true);
  expect((await rows(id)).map((r) => r.seq)).toEqual([2]);
  b.send(frame.sync(new Uint8Array(0)));
  expect(textOf([(await b.next("syncReply")).bytes])).toBe("one two");
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/rt exec vitest run test/board-persistence.test.ts`
Expected: FAIL, the first test reports `runDurableObjectAlarm` ran but `updates` is empty (no `alarm` handler yet).

- [ ] **Step 3: Implement `captureEvents`** in `test/helpers/spies.ts` (inside `runInDurableObject`, `vi.spyOn(instance.events, "send").mockImplementation(async (m) => { out.push(m); })`).

- [ ] **Step 4: Implement `flush`, `snapshotNow` and `alarm`**

`flush(now)`: nothing dirty returns null. Otherwise `bytes = engine.since(store.meta().flushedVv ?? new Uint8Array(0))` (null here is an internal error). If `bytes.length > SNAPSHOT_CHUNK_BYTES` return null without resetting pending. Otherwise `store.appendUpdate(bytes, author, engine.versionVector(), now)` where `author` is the single uid in `pending.authors` or `"multi"`, reset pending (keep `rid` in a local for the snapshot), emit `metric(env, "flush_ms", elapsed, { wid, bid })`, return the seq.

`snapshotNow(now)`: synchronously, before any await: `seq = pending.dirty ? store.lastSeq() + 1 : store.lastSeq()`; `bytes = engine.snapshot()`; `frontiers = engine.frontiers()`; `store.writeSnapshot(bytes, seq, engine.versionVector(), now)`; reset pending. Then `await this.upload(bytes, seq, frontiers, now, rid)`.

`upload`: `key = blobKeys.boardSnapshot(boardId, seq)`; `await blobs.put(key, bytes, { contentType: "application/octet-stream" })`; `await events.send(makeMessage({ type: "board.snapshotted", boardId, workspaceId, key, seq, sizeBytes: bytes.length, frontiers, editedAt, reqId }))`; only then `store.setSnapshotKey(key)`; `metric(env, "snapshot_ms", ...)`. Any failure is rethrown as `new QjError("UPSTREAM_FAILED", "UPSTREAM_FAILED: snapshot upload failed", { cause })`. Both steps are idempotent, so a retry repeats both.

```ts
async alarm(): Promise<void> {
  const now = Date.now();
  try {
    await this.ensureLoaded();                       // SQLite only: identity exists whenever an alarm can be armed
    if (this.store.snapshotUploadPending()) {        // retry path: bytes from SQLite, frontiers from a throwaway engine
      const bytes = this.store.snapshotBytes()!;
      const m = this.store.meta();
      await this.upload(bytes, m.snapshotSeq, LoroEngineFactory.loadFrom(bytes, []).frontiers(), m.snapshotAt ?? now, null);
    }
    this.flush(now);
    const sockets = liveSockets(this.ctx).length;
    if (this.pending.dirty || shouldSnapshot({ ...this.store.updateStats(), now, sockets })) await this.snapshotNow(now);
  } catch (err) {
    this.log.error("board.alarm", { err, bid: this.store.meta().boardId ?? undefined });
    await this.ctx.storage.setAlarm(Date.now() + BLOB_RETRY_MS);   // never rely on the 6 built-in retries
    return;
  }
  if (this.pending.dirty) await this.ctx.storage.setAlarm(Date.now() + FLUSH_DELAY_MS);
  else if (liveSockets(this.ctx).length === 0) this.engine = null;
}
```

- [ ] **Step 5: Extend `ensureLoaded` with the blob probe, and the close path with the immediate flush**

- First ticket only (no `board_id` in `meta`): list `blobKeys.boardSnapshotPrefix(bid)` through every page of `blobs.list`, parse each key with `parseBoardSnapshotKey`, pick the numerically highest `seq`. If one exists: `blobs.get` it, build the engine from it, then in one synchronous run `store.writeSnapshot(bytes, seq, engine.versionVector(), Date.now())`, `store.setSnapshotKey(key)`, `store.setIdentity(bid, wid)`. If none exists: `store.setIdentity`. A blob error throws `new QjError("UPSTREAM_FAILED", "UPSTREAM_FAILED: blob store unavailable", { cause })` and writes nothing, so the next request probes again.
- `ensureLoaded()` without claims (message and alarm paths) only rebuilds the engine from `store.load()`.
- `webSocketClose` and `webSocketError`: when no live socket remains besides the closing one, `await ctx.storage.setAlarm(Date.now())`.

- [ ] **Step 6: Run the test and see it pass**

Run: `pnpm --filter @quincejam/rt exec vitest run test/board-persistence.test.ts`
Expected: PASS (11 tests).

- [ ] **Step 7: Commit**

```bash
git add apps/rt/src/board/room.ts apps/rt/test/helpers/spies.ts apps/rt/test/board-persistence.test.ts
git commit -m "feat(rt): alarm-driven flush, snapshots to blobs, reload and eviction safety"
```

---

### Task 9: WorkspaceMeter

**Files:**
- Create: `apps/rt/src/meter/period.ts`, `apps/rt/src/meter/load.ts`
- Modify: `apps/rt/src/meter/meter.ts`
- Test: `apps/rt/test/meter.test.ts`

**Interfaces:**
- Consumes: `createDb`, `withWorkspace`, tables `plans`, `planFeatures`, `subscriptions`, `entitlementOverrides`, `usageCounters` from `@quincejam/db`; `makeUser`, `makeWorkspace` from `@quincejam/db/testing`; `selectPlanId`, `resolveEntitlements`, `FEATURES`, `PLAN_IDS`, types `Entitlements`, `FeatureKey`, `FeatureValue`, `OverrideInput`, `PlanId`, `FeaturePeriod` from `@quincejam/entitlements`; `WorkspaceMeterRpc`, `MeterCheckInput`, `MeterCheckResult`, `WorkspaceMeterStats`, `RpcMeta` from `@quincejam/protocol/rpc`; `migrateWorkspaceMeter`; `metric`.
- Produces:

```ts
// apps/rt/src/meter/period.ts
/** "day" -> "YYYY-MM-DD" (UTC); "month" -> "YYYY-MM-01" (UTC); "lifetime" -> "1970-01-01"; "none" -> null. */
export function periodStart(period: FeaturePeriod, now: Date): string | null;

// apps/rt/src/meter/load.ts (the only file in rt that talks to Postgres)
export interface EntitlementInputs {
  planId: PlanId;
  features: Partial<Record<FeatureKey, FeatureValue>>;
  overrides: OverrideInput[];
  /** usage_counters rows for today's day key and the lifetime key, for seeding a meter that has no row yet. */
  counters: { featureKey: string; periodStart: string; qty: number }[];
}
export function loadEntitlementInputs(env: RtEnv, input: { workspaceId: string; userId?: string; now: Date }): Promise<EntitlementInputs>;
export interface CounterRow { featureKey: string; period: "day" | "month" | "lifetime"; periodStart: string; qty: number }
/** Upserts absolute values on (workspace_id, feature_key, period, period_start) inside withWorkspace. */
export function writeUsageCounters(env: RtEnv, workspaceId: string, rows: CounterRow[], now: Date): Promise<void>;

// apps/rt/src/meter/meter.ts
export class WorkspaceMeter extends DurableObject<RtEnv> implements WorkspaceMeterRpc {
  loader: typeof loadEntitlementInputs;    // public seams, replaced in tests
  writer: typeof writeUsageCounters;
  check(input: MeterCheckInput, meta?: RpcMeta): Promise<MeterCheckResult>;
  getEntitlements(input: { workspaceId: string; userId?: string }, meta?: RpcMeta): Promise<Entitlements>;
  invalidate(input: { workspaceId: string }, meta?: RpcMeta): Promise<void>;
  flush(meta?: RpcMeta): Promise<{ flushed: number }>;
  stats(meta?: RpcMeta): Promise<WorkspaceMeterStats>;
  alarm(): Promise<void>;
}
```

`ent_cache` keys: `ws` (inputs without a user), `u:{userId}` (inputs for that user), `meta:workspace_id` (the JSON string of the workspace id, written on the first call that carries one). The cached JSON is `{ planId, features, overrides }` with dates as ISO strings.

- [ ] **Step 1: Write the failing test** in `apps/rt/test/meter.test.ts`

```ts
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createDb, entitlementOverrides, usageCounters } from "@quincejam/db";
import { makeUser, makeWorkspace } from "@quincejam/db/testing";
import { workspaceMeterStub } from "@quincejam/protocol/rpc";
import { eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { afterEach, expect, it, vi } from "vitest";
import { loadEntitlementInputs } from "../src/meter/load";
import { periodStart } from "../src/meter/period";
import { alarmIn, meterDo, sqlAll } from "./helpers/room";

const clients: { close(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map((c) => c.close())); });
function pg() {
  const client = createDb(env, "nocache");
  clients.push(client);
  return client.db;
}
async function seed(planId?: "free" | "pro" | "team") {
  const db = pg();
  const owner = await makeUser(db);
  const ws = await makeWorkspace(db, { ownerId: owner.id, planId });
  const meter = workspaceMeterStub(env.WORKSPACE_METER, ws.id);
  const boards = { workspaceId: ws.id, feature: "boards.max_per_workspace" as const };
  return { db, owner, ws, meter, boards };
}
const counters = (wid: string) =>
  sqlAll(meterDo(wid), "SELECT feature_key, period_start, qty, dirty FROM counters ORDER BY feature_key, period_start");
const pgCounters = (db: ReturnType<typeof pg>, wid: string) =>
  db.select({ featureKey: usageCounters.featureKey, period: usageCounters.period, periodStart: usageCounters.periodStart, qty: usageCounters.qty })
    .from(usageCounters).where(eq(usageCounters.workspaceId, wid));

it("periodStart uses UTC day and month keys", () => {
  expect(periodStart("day", new Date("2026-12-31T23:59:59.999Z"))).toBe("2026-12-31");
  expect(periodStart("day", new Date("2027-01-01T00:00:00.000Z"))).toBe("2027-01-01");
  expect(periodStart("month", new Date("2026-12-31T23:59:59.999Z"))).toBe("2026-12-01");
  expect(periodStart("lifetime", new Date())).toBe("1970-01-01");
  expect(periodStart("none", new Date())).toBeNull();
});

it("resolves the default plan and reads Postgres once per 5 minutes", async () => {
  const { ws, meter } = await seed();
  const ents = await meter.getEntitlements({ workspaceId: ws.id });
  expect(ents["boards.max_per_workspace"]).toMatchObject({ kind: "limit", limit: 3, used: 0, remaining: 3, source: "plan" });
  expect(ents["board.max_concurrent_editors"].limit).toBe(5);
  expect(ents["board.max_bytes"].limit).toBe(10_485_760);
  const loads = await runInDurableObject(meterDo(ws.id), (i) => vi.spyOn(i, "loader"));
  await meter.getEntitlements({ workspaceId: ws.id });
  expect(loads).toHaveBeenCalledTimes(0);
  await runInDurableObject(meterDo(ws.id), (_i, s) => {
    s.storage.sql.exec("UPDATE ent_cache SET fetched_at = fetched_at - 300000 WHERE k = 'ws'");
  });
  await meter.getEntitlements({ workspaceId: ws.id });
  expect(loads).toHaveBeenCalledTimes(1);
  expect((await meter.stats()).planId).toBe("free");
});

it("check counts to the limit, refuses beyond it, reads with delta 0, releases with a negative delta", async () => {
  const { ws, meter, boards } = await seed();
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: true, used: 1, limit: 3 });
  expect(await meter.check({ ...boards, delta: 2 })).toEqual({ ok: true, used: 3, limit: 3 });
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: false, used: 3, limit: 3 });
  expect(await meter.check({ ...boards, delta: 0 })).toEqual({ ok: true, used: 3, limit: 3 });
  expect((await meter.getEntitlements({ workspaceId: ws.id }))["boards.max_per_workspace"]).toMatchObject({ used: 3, remaining: 0 });
  expect(await meter.check({ ...boards, delta: -5 })).toEqual({ ok: true, used: 0, limit: 3 });
  expect(await counters(ws.id)).toEqual([{ feature_key: "boards.max_per_workspace", period_start: "1970-01-01", qty: 0, dirty: 1 }]);
});

it("a release goes through while usage is above a lowered limit", async () => {
  const { db, owner, ws, meter, boards } = await seed();
  await meter.check({ ...boards, delta: 3 });
  await db.insert(entitlementOverrides).values({
    id: uuidv7(), scopeType: "workspace", scopeId: ws.id, featureKey: "boards.max_per_workspace",
    value: { kind: "limit", value: 1 }, reason: "downgrade", createdBy: owner.id,
  });
  await meter.invalidate({ workspaceId: ws.id });
  expect(await meter.check({ ...boards, delta: -1 })).toEqual({ ok: true, used: 2, limit: 1 });
  expect(await meter.check({ ...boards, delta: 0 })).toEqual({ ok: true, used: 2, limit: 1 });
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: false, used: 2, limit: 1 });
});

it("daily features use today's UTC key; static caps are not counted; flags answer from their value", async () => {
  const { ws, meter } = await seed();
  const f = (feature: string, delta: number) => meter.check({ workspaceId: ws.id, feature: feature as never, delta });
  expect(await f("api.requests_per_day", 1)).toEqual({ ok: true, used: 1, limit: 10_000 });
  expect(await f("board.max_bytes", 1)).toEqual({ ok: true, used: 0, limit: 10_485_760 });
  expect(await f("board.max_bytes", 10_485_761)).toEqual({ ok: false, used: 0, limit: 10_485_760 });
  expect(await f("sharelinks.enabled", 1)).toEqual({ ok: true, used: 0, limit: null });
  expect(await f("sharelinks.password", 1)).toEqual({ ok: false, used: 0, limit: null });
  expect(await counters(ws.id)).toEqual([
    { feature_key: "api.requests_per_day", period_start: new Date().toISOString().slice(0, 10), qty: 1, dirty: 1 },
  ]);
});

it("a subscription selects the plan and null limits always pass", async () => {
  const { meter, boards } = await seed("team");
  expect(await meter.check({ ...boards, delta: 500 })).toEqual({ ok: true, used: 500, limit: null });
  expect((await meter.stats()).planId).toBe("team");
});

it("overrides apply after invalidate(), per workspace and per user", async () => {
  const { db, owner, ws, meter } = await seed();
  const limitOf = async (userId?: string) =>
    (await meter.getEntitlements({ workspaceId: ws.id, userId }))["boards.max_per_workspace"];
  expect((await limitOf()).limit).toBe(3);
  const base = { featureKey: "boards.max_per_workspace", reason: "test", createdBy: owner.id };
  await db.insert(entitlementOverrides).values([
    { id: uuidv7(), scopeType: "workspace", scopeId: ws.id, value: { kind: "limit", value: 50 }, ...base },
    { id: uuidv7(), scopeType: "user", scopeId: owner.id, value: { kind: "limit", value: 70 }, ...base },
  ]);
  expect((await limitOf()).limit).toBe(3);                       // still cached
  await meter.invalidate({ workspaceId: ws.id });
  expect(await limitOf()).toMatchObject({ limit: 50, source: "override" });
  expect((await limitOf(owner.id)).limit).toBe(70);
  expect((await limitOf(uuidv7())).limit).toBe(50);
});

it("the 60 s alarm writes absolute values to usage_counters and clears itself when clean", async () => {
  const { db, ws, meter, boards } = await seed();
  await meter.check({ ...boards, delta: 2 });
  const ms = await alarmIn(meterDo(ws.id));
  expect(ms).toBeGreaterThan(55_000);
  expect(ms).toBeLessThanOrEqual(60_000);
  await runInDurableObject(meterDo(ws.id), (_i, s) => {
    s.storage.sql.exec("INSERT INTO counters (feature_key, period_start, qty, dirty) VALUES ('api.requests_per_day', '2000-01-01', 5, 0)");
  });
  expect(await runDurableObjectAlarm(meterDo(ws.id))).toBe(true);
  expect(await pgCounters(db, ws.id)).toEqual([
    { featureKey: "boards.max_per_workspace", period: "lifetime", periodStart: "1970-01-01", qty: 2 },
  ]);
  expect(await counters(ws.id)).toEqual([{ feature_key: "boards.max_per_workspace", period_start: "1970-01-01", qty: 2, dirty: 0 }]);
  expect(await alarmIn(meterDo(ws.id))).toBeNull();
  await meter.check({ ...boards, delta: 1 });
  expect(await meter.flush()).toEqual({ flushed: 1 });
  expect((await pgCounters(db, ws.id))[0]!.qty).toBe(3);         // absolute, not 2 + 3
  expect(await meter.flush()).toEqual({ flushed: 0 });
});

it("a fresh meter seeds its counters from usage_counters", async () => {
  const { db, ws, meter, boards } = await seed();
  await db.insert(usageCounters).values({
    workspaceId: ws.id, featureKey: "boards.max_per_workspace", period: "lifetime", periodStart: "1970-01-01", qty: 3, updatedAt: new Date(),
  });
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: false, used: 3, limit: 3 });
});

it("SELFHOST=1 selects the selfhost plan, or SELFHOST_PLAN when valid", async () => {
  const { ws } = await seed();
  const now = new Date();
  expect((await loadEntitlementInputs({ ...env, SELFHOST: "1" }, { workspaceId: ws.id, now })).planId).toBe("selfhost");
  expect((await loadEntitlementInputs({ ...env, SELFHOST: "1", SELFHOST_PLAN: "pro" }, { workspaceId: ws.id, now })).planId).toBe("pro");
  expect((await loadEntitlementInputs(env, { workspaceId: ws.id, now })).planId).toBe("free");
});

it("Postgres down: serves the stale cache; with no cache the check fails and counts nothing (Review Focus 4)", async () => {
  const { ws, meter, boards } = await seed();
  await meter.getEntitlements({ workspaceId: ws.id });
  await runInDurableObject(meterDo(ws.id), (i, s) => {
    s.storage.sql.exec("UPDATE ent_cache SET fetched_at = 0 WHERE k = 'ws'");
    i.loader = async () => { throw new Error("connection refused"); };
  });
  expect(await meter.check({ ...boards, delta: 1 })).toEqual({ ok: true, used: 1, limit: 3 });
  const cold = uuidv7();
  await runInDurableObject(meterDo(cold), (i) => { i.loader = async () => { throw new Error("connection refused"); }; });
  await expect(
    workspaceMeterStub(env.WORKSPACE_METER, cold).check({ workspaceId: cold, feature: "boards.max_per_workspace", delta: 1 }),
  ).rejects.toThrow(/UPSTREAM_FAILED/);
  expect(await counters(cold)).toEqual([]);
});

it("a check that lands during a flush stays dirty; a failed flush re-arms (Review Focus 4)", async () => {
  const { db, ws, meter, boards } = await seed();
  await meter.check({ ...boards, delta: 1 });
  await runInDurableObject(meterDo(ws.id), async (i) => {
    const write = i.writer;
    i.writer = async (...args) => { await i.check({ ...boards, delta: 1 }); return write(...args); };
    expect(await i.flush()).toEqual({ flushed: 1 });
    i.writer = write;
  });
  expect(await counters(ws.id)).toEqual([{ feature_key: "boards.max_per_workspace", period_start: "1970-01-01", qty: 2, dirty: 1 }]);
  expect((await pgCounters(db, ws.id))[0]!.qty).toBe(1);
  await runInDurableObject(meterDo(ws.id), (i) => { i.writer = async () => { throw new Error("down"); }; });
  await runDurableObjectAlarm(meterDo(ws.id));
  expect(await alarmIn(meterDo(ws.id))).toBeGreaterThan(55_000);
  expect((await counters(ws.id))[0]).toMatchObject({ qty: 2, dirty: 1 });
});

it("stats reports the meter and refuses a foreign workspace id", async () => {
  const { ws, meter, boards } = await seed();
  expect(await workspaceMeterStub(env.WORKSPACE_METER, "_health").stats()).toEqual({
    workspaceId: null, planId: null, counters: [], entitlementsFetchedAt: null, alarmAt: null,
  });
  await meter.check({ ...boards, delta: 1 });
  expect(await meter.stats()).toMatchObject({
    workspaceId: ws.id, planId: "free",
    counters: [{ featureKey: "boards.max_per_workspace", periodStart: "1970-01-01", qty: 1, dirty: true }],
    entitlementsFetchedAt: expect.any(Number), alarmAt: expect.any(Number),
  });
  await expect(meter.check({ ...boards, workspaceId: uuidv7(), delta: 1 })).rejects.toThrow(/BAD_REQUEST/);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/rt exec vitest run test/meter.test.ts`
Expected: FAIL, `Cannot find module '../src/meter/load'`.

- [ ] **Step 3: Implement `period.ts` and `load.ts`**

`loadEntitlementInputs`: one `createDb(env, "nocache")` client, closed in `finally`. Queries: the workspace's subscription whose status is one of `active`, `trialing`, `past_due`, `comped`; the default plan id (`plans.is_default`); `selectPlanId({ selfhost: env.SELFHOST === "1", selfhostPlan: env.SELFHOST_PLAN, subscription, defaultPlanId })`; `plan_features` rows of that plan; `entitlement_overrides` where (`scope_type = 'workspace'` and `scope_id = workspaceId`) or, when `userId` is given, (`scope_type = 'user'` and `scope_id = userId`); `usage_counters` rows of the workspace whose (`period`, `period_start`) is (`day`, today) or (`lifetime`, `1970-01-01`), read inside `withWorkspace`. `writeUsageCounters`: one `insert(...).onConflictDoUpdate({ target: [workspaceId, featureKey, period, periodStart], set: { qty: sql\`excluded.qty\`, updatedAt: sql\`excluded.updated_at\` } })` inside `withWorkspace(db, { workspaceId }, ...)`.

- [ ] **Step 4: Implement `WorkspaceMeter`**

- Constructor: `blockConcurrencyWhile(async () => migrateWorkspaceMeter(ctx.storage.sql))`; `loader = loadEntitlementInputs`; `writer = writeUsageCounters`.
- Workspace id: the first call that carries one stores `meta:workspace_id`; a later call with a different id throws `new QjError("BAD_REQUEST", "BAD_REQUEST: wrong workspace for this meter")`.
- `inputs(userId)`: read the cache row (`ws` or `u:{userId}`). Fresh (`now - fetched_at < ENT_CACHE_TTL_MS`): use it. Otherwise call `loader`; on success write the row, delete cache rows other than `meta:workspace_id` older than one hour, and insert each returned counter whose (`feature_key`, `period_start`) has no SQLite row with `dirty = 0`; on failure use the stale row if there is one, else throw `new QjError("UPSTREAM_FAILED", "UPSTREAM_FAILED: entitlements unavailable", { cause })`.
- `getEntitlements`: `resolveEntitlements({ plan: { id, features }, overrides, usage, now })` where `usage[key]` is the SQLite counter at `periodStart(FEATURES[key].period, now)` for every counted key. `used` is therefore always live.
- `check`: resolve as above, take `ent = ents[feature]`. Kind `flag` or `enum`: `{ ok: ent.enabled, used: 0, limit: null }`. Period `none`: `{ ok: ent.limit === null || delta <= ent.limit, used: 0, limit: ent.limit }`, no row written. Otherwise in one `transactionSync`: read `qty` (0 when missing); when `delta > 0`, `ent.limit !== null` and `qty + delta > ent.limit`, return `{ ok: false, used: qty, limit }`; when `delta !== 0`, upsert `qty = max(0, qty + delta)` with `dirty = 1`; return `{ ok: true, used: <new qty>, limit }`. After a write, arm `setAlarm(Date.now() + METER_FLUSH_MS)` when no alarm is armed. Emit `metric(env, "meter_check", 1, { wid, ok })` on every call.
- `flush`: read dirty rows; none returns `{ flushed: 0 }`; no stored workspace id returns `{ flushed: 0 }`. Call `writer(env, wid, rows with period = FEATURES[key].period, now)`, then for each written row `UPDATE counters SET dirty = 0 WHERE feature_key = ? AND period_start = ? AND qty = ?` with the qty that was written, so a row changed meanwhile stays dirty. Return `{ flushed: rows.length }`.
- `alarm`: `flush()` inside try/catch (log on failure); delete rows with `dirty = 0`, a `period_start` that is a day key older than yesterday (UTC) and a feature whose period is `day`; if any dirty row remains, `setAlarm(Date.now() + METER_FLUSH_MS)`.
- `invalidate`: `DELETE FROM ent_cache WHERE k != 'meta:workspace_id'`.
- `stats`: as the contract type; `planId` and `entitlementsFetchedAt` come from the `ws` cache row; `alarmAt` from `getAlarm()`.

- [ ] **Step 5: Run the test and see it pass**

Run: `pnpm --filter @quincejam/rt exec vitest run test/meter.test.ts`
Expected: PASS (13 tests).

- [ ] **Step 6: Commit**

```bash
git add apps/rt/src/meter apps/rt/test/meter.test.ts
git commit -m "feat(rt): WorkspaceMeter with strict counters, cached entitlements and alarm flush"
```

---

### Task 10: BoardRoom RPC and REST

**Files:**
- Modify: `apps/rt/src/board/room.ts`
- Test: `apps/rt/test/board-rpc.test.ts`

**Interfaces:**
- Consumes: `BoardRoomRpc`, `BoardRoomStats`, `LoroFrontiers`, `RpcMeta`, `boardRoomStub`, `workspaceMeterStub` from `@quincejam/protocol/rpc`; `ticketLimits` from `@quincejam/entitlements`; `makeMessage` (`audit.record`); `acceptUpdate`, `snapshotNow`, `flush` from earlier tasks; `WS_CLOSE`.
- Produces on `BoardRoom` (contract 5.6, exact): `revoke(uid, meta?)`, `stats(meta?)`, `exportAt(frontiers, meta?)`, `refreshEntitlements(meta?)`; and in `fetch`: `GET .../snapshot`, `POST .../updates`.

- [ ] **Step 1: Write the failing test** in `apps/rt/test/board-rpc.test.ts`

```ts
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createDb } from "@quincejam/db";
import { makeUser, makeWorkspace } from "@quincejam/db/testing";
import { frame } from "@quincejam/protocol/frames";
import { boardRoomStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import type { SocketAttachment } from "../src/ws/sockets";
import { edit, newDoc, textOf } from "./helpers/loro";
import { alarmIn, boardDo, open, ticket } from "./helpers/room";
import { captureEvents } from "./helpers/spies";

const url = (id: string, leaf: string) => `http://rt.test/v1/boards/${id}/${leaf}`;
const bearer = async (id: string, who = {}) => ({ Authorization: `Bearer ${await ticket(id, who)}` });

it("revoke closes every socket of the user with 4401 and records an audit event", async () => {
  const id = uuidv7();
  const [wid, uid] = [uuidv7(), uuidv7()];
  const events = await captureEvents(boardDo(id));
  const [a1, a2, b] = [await open(id, { sub: uid, wid }), await open(id, { sub: uid, wid }), await open(id, { wid })];
  const rpc = boardRoomStub(env.BOARD_ROOM, id);
  expect(await rpc.revoke(uid, { reqId: "rid-9" })).toEqual({ closed: 2 });
  for (const s of [a1, a2]) {
    expect(await s.next("error")).toMatchObject({ fatal: true, error: { code: "REVOKED" } });
    expect((await s.waitClosed()).code).toBe(4401);
  }
  expect(b.closed).toBeNull();
  expect(events.filter((e) => e.type === "audit.record")).toEqual([
    expect.objectContaining({
      workspaceId: wid, actorType: "system", actorId: "qj-rt", action: "board.revoke", targetType: "board",
      targetId: id, meta: { uid, closed: 2 }, reqId: "rid-9",
    }),
  ]);
  expect(await rpc.revoke(uuidv7())).toEqual({ closed: 0 });
  expect(events.filter((e) => e.type === "audit.record")).toHaveLength(1);
});

it("stats describes an untouched room and a live one", async () => {
  expect(await boardRoomStub(env.BOARD_ROOM, uuidv7()).stats()).toEqual({
    boardId: null, workspaceId: null, sockets: 0, editors: 0, pendingBytes: 0, sizeBytes: 0, snapshotSeq: 0,
    snapshotKey: null, updateRows: 0, dbBytes: expect.any(Number), engineLoaded: false,
  });
  const id = uuidv7();
  const wid = uuidv7();
  const [a, b] = [await open(id, { wid }), await open(id, { wid, role: "viewer" })];
  const u = edit(newDoc(1), "hello");
  a.send(frame.update(u));
  await b.next("update");
  expect(await boardRoomStub(env.BOARD_ROOM, id).stats()).toEqual({
    boardId: id, workspaceId: wid, sockets: 2, editors: 1, pendingBytes: u.length, sizeBytes: 0, snapshotSeq: 0,
    snapshotKey: null, updateRows: 0, dbBytes: expect.any(Number), engineLoaded: true,
  });
});

it("exportAt(null) forces a snapshot; frontiers are NOT_IMPLEMENTED; an unknown room is NOT_FOUND", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  const rpc = boardRoomStub(env.BOARD_ROOM, id);
  const out = await rpc.exportAt(null);
  const head = await env.BLOBS!.head(`boards/${id}/snap/1.loro`);
  expect(out).toEqual({ key: `boards/${id}/snap/1.loro`, seq: 1, sizeBytes: head!.size });
  expect(await rpc.exportAt(null)).toEqual(out);                 // nothing new: same seq, same key
  await expect(rpc.exportAt([{ peer: "1", counter: 0 }])).rejects.toThrow(/NOT_IMPLEMENTED/);
  await expect(boardRoomStub(env.BOARD_ROOM, uuidv7()).exportAt(null)).rejects.toThrow(/NOT_FOUND/);
});

it("refreshEntitlements rewrites lim on every socket from the meter", async () => {
  const client = createDb(env, "nocache");
  const owner = await makeUser(client.db);
  const ws = await makeWorkspace(client.db, { ownerId: owner.id });     // free plan
  await client.close();
  const id = uuidv7();
  await open(id, { wid: ws.id, sub: owner.id, lim: { editors: 1, bytes: 100 } });
  await boardRoomStub(env.BOARD_ROOM, id).refreshEntitlements();
  await runInDurableObject(boardDo(id), (_i, state) => {
    const att = state.getWebSockets()[0]!.deserializeAttachment() as SocketAttachment;
    expect(att.lim).toEqual({ editors: 5, bytes: 10_485_760 });
    expect(att).toMatchObject({ uid: owner.id, role: "editor" });
    expect(att.bucket.t).toBeGreaterThan(0);
  });
  await boardRoomStub(env.BOARD_ROOM, uuidv7()).refreshEntitlements();   // no identity: a no-op
});

it("GET snapshot returns the current document for any role", async () => {
  const id = uuidv7();
  const [a, b] = [await open(id), await open(id)];
  a.send(frame.update(edit(newDoc(1), "hello")));
  await b.next("update");
  const res = await boardDo(id).fetch(url(id, "snapshot"), { headers: await bearer(id, { role: "viewer" }) });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
  expect(textOf([new Uint8Array(await res.arrayBuffer())])).toBe("hello");
  expect((await boardDo(id).fetch(`${url(id, "snapshot")}?ticket=${await ticket(id, { role: "commenter" })}`)).status).toBe(200);
  expect((await boardDo(id).fetch(url(id, "snapshot"))).status).toBe(401);
});

it("POST updates ingests, fans out, schedules a flush, and maps every rejection", async () => {
  const id = uuidv7();
  const watcher = await open(id, { role: "viewer" });
  const u = edit(newDoc(1), "hello");
  const post = async (body: Uint8Array, who = {}) =>
    boardDo(id).fetch(url(id, "updates"), { method: "POST", headers: await bearer(id, who), body });
  const ok = await post(u);
  expect(ok.status).toBe(202);
  expect(await ok.json()).toEqual({ accepted: true });
  expect(textOf([(await watcher.next("update")).bytes])).toBe("hello");
  expect(await alarmIn(boardDo(id))).not.toBeNull();
  const cases: [Response, number, string][] = [
    [await post(u, { role: "viewer" }), 403, "READ_ONLY"],
    [await post(Uint8Array.of(1, 2, 3)), 400, "BAD_UPDATE"],
    [await post(new Uint8Array(1_048_577)), 413, "PAYLOAD_TOO_LARGE"],
    [await post(edit(newDoc(2), "x".repeat(50)), { lim: { editors: null, bytes: 10 } }), 429, "ENTITLEMENT_EXCEEDED"],
  ];
  for (const [res, status, code] of cases) {
    expect(res.status).toBe(status);
    expect(((await res.json()) as { code: string }).code).toBe(code);
  }
  expect(await (await post(edit(newDoc(3), "y".repeat(50)), { lim: { editors: null, bytes: 10 } })).json())
    .toMatchObject({ feature_key: "board.max_bytes", limit: 10 });
  expect((await boardDo(id).fetch(url(id, "nope"), { headers: await bearer(id) })).status).toBe(404);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/rt exec vitest run test/board-rpc.test.ts`
Expected: FAIL, `NOT_IMPLEMENTED` from `revoke`.

- [ ] **Step 3: Implement the RPC methods**

- `revoke(uid, meta)`: for each live socket tagged `u:{uid}`: `sendError(ws, new QjError("REVOKED"), true)` then `ws.close(WS_CLOSE.UNAUTHORIZED, "revoked")`. When at least one was closed and the room has an identity, `events.send(makeMessage({ type: "audit.record", workspaceId, actorType: "system", actorId: "qj-rt", action: "board.revoke", targetType: "board", targetId: boardId, meta: { uid, closed }, createdAt: Date.now(), reqId: meta?.reqId }))`. Returns `{ closed }`.
- `stats`: from `store.meta()`, `store.updateStats().rows`, `liveSockets` (all, and tagged `cap:edit`), `pending.bytes`, `ctx.storage.sql.databaseSize`, `engine !== null`. It must not load the engine.
- `exportAt(frontiers)`: non-null throws `new QjError("NOT_IMPLEMENTED", "NOT_IMPLEMENTED: export at frontiers")`; no identity throws `new QjError("NOT_FOUND", "NOT_FOUND: board room has no state")`; otherwise `await ensureLoaded()`, `flush()`, `return snapshotNow()`.
- `refreshEntitlements(meta)`: no identity returns. For each distinct `uid` among live sockets: `ents = await workspaceMeterStub(env.WORKSPACE_METER, workspaceId).getEntitlements({ workspaceId, userId: uid }, meta)`, then rewrite the attachment of each of that user's sockets with `lim: ticketLimits(ents)` and everything else unchanged.

- [ ] **Step 4: Implement the two REST leaves in `fetch`**

Both: `claims = await authenticate(request, env, { id, modes: ["hosted"] })`, then `ensureLoaded(claims)`.

- `GET .../snapshot`: `new Response(engine.snapshot(), { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } })`.
- `POST .../updates`: read the body as bytes; more than `MAX_FRAME_BYTES` throws `QjError("PAYLOAD_TOO_LARGE")`; `await acceptUpdate(bytes, { uid: claims.sub, role: claims.role, lim: claims.lim, rid: requestIdOf(request) })`; respond `Response.json({ accepted: true }, { status: 202 })`.
- Any other leaf: `QjError("NOT_FOUND")`.

- [ ] **Step 5: Run the test and see it pass**

Run: `pnpm --filter @quincejam/rt exec vitest run test/board-rpc.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 6: Commit**

```bash
git add apps/rt/src/board/room.ts apps/rt/test/board-rpc.test.ts
git commit -m "feat(rt): BoardRoom RPC (revoke, stats, exportAt, refreshEntitlements) and REST leaves"
```

---

### Task 11: Signaling

**Files:**
- Modify: `apps/rt/src/signaling/signaling.ts`
- Test: `apps/rt/test/signaling.test.ts`

**Interfaces:**
- Consumes: `authenticate`, `upgradeRequired`, `errorResponse`, `requestIdOf`; `liveSockets`, `sendAll`, `sendError`, `attachmentOf`, `peerOf`; `takeToken`, `newBucket`; `frame`, `decodeFrame`, `frameType`, `FRAME`; `SignalingRpc`, `SignalingInfo`, `signalingStub` from `@quincejam/protocol/rpc`; `WS_CLOSE`; `migrateSignaling`.
- Produces: `class Signaling extends DurableObject<RtEnv> implements SignalingRpc` with `fetch`, `webSocketMessage`, `webSocketClose`, `webSocketError`, `info(meta?)`, `close(reason, meta?)`. Attachment: `{ uid, cid, role, anon, wid, bucket, rid }`. Tags: `host` or `guest`, `u:{sub}`, `c:{cid}`.

- [ ] **Step 1: Write the failing test** in `apps/rt/test/signaling.test.ts`

```ts
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { frame } from "@quincejam/protocol/frames";
import { signalingStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { alarmIn, openSignal, signalDo, sqlAll, ticket, upgrade } from "./helpers/room";

const path = (id: string) => `/v1/rooms/${id}/signal`;
const host = (o = {}) => ({ sub: uuidv7(), cid: uuidv7(), wid: uuidv7(), role: "owner" as const, mode: "peer" as const, ...o });
const guest = (o = {}) => ({ sub: uuidv7(), cid: uuidv7(), role: "editor" as const, mode: "peer" as const, ...o });
const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;

it("refuses bad tickets, other modes, guests before the host, and a second host", async () => {
  const id = uuidv7();
  const stub = signalDo(id);
  expect((await upgrade(stub, path(id), "")).status).toBe(401);
  const hosted = await upgrade(stub, path(id), await ticket(id, { mode: "hosted" }));
  expect([hosted.status, await codeOf(hosted)]).toEqual([400, "ROOM_MODE_UNSUPPORTED"]);
  const early = await upgrade(stub, path(id), await ticket(id, guest()));
  expect([early.status, await codeOf(early)]).toEqual([409, "ROOM_NOT_OPEN"]);
  expect(await signalingStub(env.SIGNALING, id).info()).toEqual({ open: false, hostUid: null, workspaceId: null, peers: 0 });
  const H = host();
  await openSignal(id, H);
  expect(await signalingStub(env.SIGNALING, id).info()).toEqual({ open: true, hostUid: H.sub, workspaceId: H.wid, peers: 1 });
  const second = await upgrade(stub, path(id), await ticket(id, host()));
  expect([second.status, await codeOf(second)]).toEqual([409, "ROOM_HOST_TAKEN"]);
});

it("forwards SIGNAL between peers and always stamps from", async () => {
  const id = uuidv7();
  const [H, G1, G2] = [host(), guest(), guest()];
  const h = await openSignal(id, H);
  const g1 = await openSignal(id, G1);
  const g2 = await openSignal(id, G2);
  expect(await g1.next("hello")).toMatchObject({
    v: 1, seq: 0, codec: "loro-v1", mode: "peer", role: "editor", cid: G1.cid,
    peers: [{ cid: H.cid, uid: H.sub, role: "owner", anon: false }],
  });
  expect((await h.next("join")).peer.cid).toBe(G1.cid);
  g1.send(frame.signal({ kind: "offer", from: "spoofed", data: { sdp: "o" } }));
  expect(await h.next("signal")).toEqual({ t: "signal", kind: "offer", from: G1.cid, data: { sdp: "o" } });
  await g2.none("signal");
  h.send(frame.signal({ kind: "answer", to: G1.cid, data: { sdp: "a" } }));
  expect(await g1.next("signal")).toEqual({ t: "signal", kind: "answer", to: G1.cid, from: H.cid, data: { sdp: "a" } });
  await g2.none("signal");
  h.send(frame.signal({ kind: "ice", data: 1 }));                // host without `to`: every guest
  expect((await g1.next("signal")).from).toBe(H.cid);
  expect((await g2.next("signal")).from).toBe(H.cid);
  g1.send(frame.signal({ kind: "ice", to: "nobody", data: 1 }));
  expect(await g1.next("error")).toMatchObject({ fatal: false, error: { code: "NOT_FOUND" } });
  g1.send(frame.update(Uint8Array.of(1)));                       // no documents here
  expect(await g1.next("error")).toMatchObject({ fatal: false, error: { code: "BAD_FRAME" } });
  g1.send(new Uint8Array(1_048_577));
  expect((await g1.waitClosed()).code).toBe(1009);
  expect((await h.next("leave")).cid).toBe(G1.cid);
  expect((await signalingStub(env.SIGNALING, id).info()).open).toBe(true);   // a guest leaving keeps the room
});

it("tears down when the host closes: guests get 4410 and nothing persists", async () => {
  const id = uuidv7();
  const h = await openSignal(id, host());
  const [g1, g2] = [await openSignal(id, guest()), await openSignal(id, guest())];
  h.close();
  expect((await g1.waitClosed()).code).toBe(4410);
  expect((await g2.waitClosed()).code).toBe(4410);
  expect(await signalingStub(env.SIGNALING, id).info()).toEqual({ open: false, hostUid: null, workspaceId: null, peers: 0 });
  expect(await sqlAll(signalDo(id), "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'"))
    .toEqual([{ name: "schema_version" }]);
  expect(await alarmIn(signalDo(id))).toBeNull();
  const late = await upgrade(signalDo(id), path(id), await ticket(id, guest()));
  expect(await codeOf(late)).toBe("ROOM_NOT_OPEN");
});

it("a host reconnect with the same cid keeps the room open (Review Focus 1)", async () => {
  const id = uuidv7();
  const H = host();
  const h1 = await openSignal(id, H);
  const g = await openSignal(id, guest());
  const h2 = await openSignal(id, H);
  expect(await h1.waitClosed()).toMatchObject({ code: 1000, reason: "replaced" });
  await g.none("leave", 300);
  expect(g.closed).toBeNull();
  expect(await signalingStub(env.SIGNALING, id).info()).toMatchObject({ open: true, peers: 2 });
  h2.close();
  expect((await g.waitClosed()).code).toBe(4410);
});

it("close(reason) closes everyone with 4410", async () => {
  const id = uuidv7();
  const [h, g] = [await openSignal(id, host()), await openSignal(id, guest())];
  expect(await signalingStub(env.SIGNALING, id).close("admin")).toEqual({ closed: 2 });
  expect(await h.waitClosed()).toMatchObject({ code: 4410, reason: "admin" });
  expect((await g.waitClosed()).code).toBe(4410);
  await runInDurableObject(signalDo(id), (_i, state) => {
    expect(state.getWebSockets().filter((ws) => ws.readyState === 1)).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/rt exec vitest run test/signaling.test.ts`
Expected: FAIL, the first upgrade does not return 401.

- [ ] **Step 3: Implement `Signaling`**

- Constructor: migrate inside `blockConcurrencyWhile`, set the `ping` / `pong` auto response. No instance state: the peer list is always derived from `liveSockets` and their attachments.
- Upgrade: `upgradeRequired`; `authenticate(request, env, { id: roomId, modes: ["peer"] })`; same-`cid` replacement exactly as BoardRoom Task 6 step 4 (another user's `cid` is `CONFLICT`). `role === "owner"`: if a live `host` socket remains after excluding replaced ones, throw `QjError("ROOM_HOST_TAKEN")`. Any other role is a guest: if no live `host` socket exists, throw `QjError("ROOM_NOT_OPEN")`. Close replaced sockets with `1000, "replaced"`. Accept with the tags above, write the attachment, send `frame.hello({ seq: 0, vv: new Uint8Array(0), codec: DOC_CODEC, peers, cid, role, mode: "peer" })`, `sendAll` a `frame.join` to the others.
- `webSocketMessage`: token bucket, text check and size check exactly as BoardRoom Task 7 steps 1 to 3. Only `SIGNAL` is accepted (`decodeFrame`); every other frame is `BAD_FRAME`. Routing: set `from = att.cid`; with `to`, deliver to live sockets tagged `c:{to}`, none found throws `QjError("NOT_FOUND")`; without `to`, a guest's frame goes to the host and the host's to every live guest. Errors are sent non-fatal; non-Qj errors close with 1011.
- `webSocketClose` / `webSocketError`: if another live socket carries the same `cid`, do nothing. Else if the closed socket was the host: close every live socket with `WS_CLOSE.ROOM_CLOSED` and reason `"host left"`. Else `sendAll` a `frame.leave(cid)`.
- `info`: `{ open: <a live host exists>, hostUid, workspaceId: <host attachment wid>, peers: <live socket count> }`, nulls and 0 when closed. `close(reason)`: close every live socket with `WS_CLOSE.ROOM_CLOSED` and the reason; return the count.

- [ ] **Step 4: Run the test and see it pass**

Run: `pnpm --filter @quincejam/rt exec vitest run test/signaling.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add apps/rt/src/signaling/signaling.ts apps/rt/test/signaling.test.ts
git commit -m "feat(rt): Signaling Durable Object for peer rooms"
```

---

### Task 12: Worker routes, health, `/internal/evict`, exports

**Files:**
- Create: `apps/rt/src/app.ts`, `apps/rt/src/internal.ts`
- Modify: `apps/rt/src/index.ts`, `apps/rt/src/board/room.ts`, `apps/rt/src/meter/meter.ts`, `apps/rt/src/signaling/signaling.ts` (one method each)
- Test: `apps/rt/test/routes.test.ts`

**Interfaces:**
- Consumes: `Hono`, `cors` (`hono/cors`); `healthz`, `withSentry`, `sentryDurableObject`, `createLogger`, `Logger` from `@quincejam/log`; `REQUEST_ID_HEADER`, `INTERNAL_TOKEN_HEADER`, `MAX_FRAME_BYTES` from `@quincejam/protocol/constants`; `authenticate`, `requestIdOf`, `upgradeRequired`, `errorResponse`; `boardRoomStub`, `workspaceMeterStub`, `signalingStub`; `getBlobs`; `makeMessage` (`health.ping`); `blobKeys.health`.
- Produces:

```ts
// apps/rt/src/app.ts
export type RtAppEnv = { Bindings: RtEnv; Variables: { reqId: string; log: Logger } };
export function createRtApp(opts?: { sink?: (line: string) => void }): Hono<RtAppEnv>;
// apps/rt/src/internal.ts
export function isInternalEnv(env: { QJ_ENV: string }): boolean;       // staging, development or test
export function registerInternal(app: Hono<RtAppEnv>): void;
// on each of BoardRoom, WorkspaceMeter, Signaling
evictForTest(): void;      // throws QjError("NOT_FOUND") unless isInternalEnv(env); otherwise ctx.abort("evicted by /internal/evict")
// apps/rt/src/index.ts
export default withSentry({ fetch: (req, env, ctx) => createRtApp().fetch(req, env, ctx) });
export const BoardRoom = sentryDurableObject(BoardRoomClass);          // likewise WorkspaceMeter, Signaling
```

Routes, exactly contract 6.4:

| Method | Path | Gate in the Worker | Then |
|---|---|---|---|
| GET | `/healthz` | none | `healthz(request, env, checks)` |
| GET | `/v1/boards/:boardId/ws` | `upgradeRequired`, `authenticate` with `modes: ["hosted"]` | forward to `BOARD_ROOM.idFromName(boardId)` |
| GET | `/v1/boards/:boardId/snapshot` | `authenticate` with `modes: ["hosted"]` | forward |
| POST | `/v1/boards/:boardId/updates` | `authenticate`; `Content-Length` over `MAX_FRAME_BYTES` is 413 | forward |
| GET | `/v1/rooms/:roomId/signal` | `upgradeRequired`, `authenticate` with `modes: ["peer"]` | forward to `SIGNALING.idFromName(roomId)` |
| POST | `/internal/evict` | `isInternalEnv` and a set `INTERNAL_TOKEN`, else the route answers 404; header `X-QJ-Internal-Token` must match | abort the object |

- [ ] **Step 1: Write the failing test** in `apps/rt/test/routes.test.ts`

```ts
import { listDurableObjectIds, runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { frame } from "@quincejam/protocol/frames";
import { boardRoomStub, signalingStub, workspaceMeterStub } from "@quincejam/protocol/rpc";
import { uuidv7 } from "uuidv7";
import { expect, it } from "vitest";
import { createRtApp } from "../src/app";
import { edit, newDoc, textOf } from "./helpers/loro";
import { boardDo, open, ticket } from "./helpers/room";
import { TestSocket } from "./helpers/socket";

const rt = (path: string, init?: RequestInit) => exports.default.fetch(`http://rt.test${path}`, init);
const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;
const ws = { Upgrade: "websocket" };

it("healthz is shallow by default and runs blobs, queue and do checks with deep=1", async () => {
  const shallow = await rt("/healthz");
  expect(shallow.status).toBe(200);
  expect(await shallow.json()).toMatchObject({ runtime: "cloudflare", checks: { postgres: "skip" } });
  const deep = await rt("/healthz?deep=1");
  expect(deep.status).toBe(200);
  expect(await deep.json()).toMatchObject({ checks: { postgres: "skip", blobs: "ok", queue: "ok", do: "ok" } });
  expect(await env.BLOBS!.head("_health/rt.txt")).toBeNull();    // put, get, delete
});

it("gates before the Durable Object: a request without a ticket creates no object", async () => {
  const id = uuidv7();
  const res = await rt(`/v1/boards/${id}/ws`, { headers: ws });
  expect([res.status, await codeOf(res)]).toEqual([401, "TICKET_INVALID"]);
  const ids = await listDurableObjectIds(env.BOARD_ROOM);
  expect(ids.some((i) => i.equals(env.BOARD_ROOM.idFromName(id)))).toBe(false);
  const plain = await rt(`/v1/boards/${id}/ws?ticket=${await ticket(id)}`);
  expect([plain.status, await codeOf(plain)]).toEqual([426, "BAD_REQUEST"]);
  const other = await rt(`/v1/boards/${uuidv7()}/ws?ticket=${await ticket(id)}`, { headers: ws });
  expect(other.status).toBe(401);
});

it("upgrades through the Worker for boards and rooms", async () => {
  const id = uuidv7();
  const res = await rt(`/v1/boards/${id}/ws?ticket=${await ticket(id)}`, { headers: ws });
  expect(res.status).toBe(101);
  expect((await new TestSocket(res.webSocket!).next("hello")).mode).toBe("hosted");
  const room = uuidv7();
  const wrong = await rt(`/v1/rooms/${room}/signal?ticket=${await ticket(room)}`, { headers: ws });
  expect([wrong.status, await codeOf(wrong)]).toEqual([400, "ROOM_MODE_UNSUPPORTED"]);
  const hostRes = await rt(`/v1/rooms/${room}/signal?ticket=${await ticket(room, { mode: "peer", role: "owner" })}`, { headers: ws });
  expect(hostRes.status).toBe(101);
});

it("snapshot and updates work through the Worker, with CORS for the web origin and the request id echoed", async () => {
  const id = uuidv7();
  const auth = { Authorization: `Bearer ${await ticket(id)}` };
  const post = await rt(`/v1/boards/${id}/updates`, {
    method: "POST", body: edit(newDoc(1), "hello"),
    headers: { ...auth, Origin: env.PUBLIC_WEB_URL, "X-QJ-Request-Id": "rid-7" },
  });
  expect(post.status).toBe(202);
  expect(post.headers.get("Access-Control-Allow-Origin")).toBe(env.PUBLIC_WEB_URL);
  expect(post.headers.get("X-QJ-Request-Id")).toBe("rid-7");
  const snap = await rt(`/v1/boards/${id}/snapshot`, { headers: auth });
  expect(textOf([new Uint8Array(await snap.arrayBuffer())])).toBe("hello");
  const preflight = await rt(`/v1/boards/${id}/updates`, {
    method: "OPTIONS", headers: { Origin: env.PUBLIC_WEB_URL, "Access-Control-Request-Method": "POST" },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("POST");
  const foreign = await rt(`/v1/boards/${id}/snapshot`, { headers: { ...auth, Origin: "http://evil.test" } });
  expect(foreign.headers.get("Access-Control-Allow-Origin")).not.toBe("http://evil.test");
  const big = await rt(`/v1/boards/${id}/updates`, { method: "POST", headers: auth, body: new Uint8Array(1_048_577) });
  expect([big.status, await codeOf(big)]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
});

it("unknown paths get the standard 404 body", async () => {
  const res = await rt("/v1/nope");
  expect(res.status).toBe(404);
  expect(await res.json()).toMatchObject({ code: "NOT_FOUND", message: expect.any(String) });
});

it("/internal/evict needs the token, evicts each kind, and does not exist in production", async () => {
  const id = uuidv7();
  const a = await open(id);
  a.send(frame.update(edit(newDoc(1), "hello")));
  await expect.poll(async () => (await boardRoomStub(env.BOARD_ROOM, id).stats()).pendingBytes).toBeGreaterThan(0);
  await runDurableObjectAlarm(boardDo(id));
  const evict = (body: unknown, token?: string, e = env) =>
    createRtApp().request("/internal/evict", {
      method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...(token ? { "X-QJ-Internal-Token": token } : {}) },
    }, e);
  const body = { kind: "board", id };
  expect([(await evict(body)).status, await codeOf(await evict(body))]).toEqual([401, "UNAUTHENTICATED"]);
  expect((await evict(body, "wrong")).status).toBe(401);
  expect((await evict({ kind: "nope", id }, "test-internal-token")).status).toBe(400);
  const ok = await evict(body, "test-internal-token");
  expect(ok.status).toBe(202);
  expect(await ok.json()).toEqual({ evicted: true });
  expect(await boardRoomStub(env.BOARD_ROOM, id).stats()).toMatchObject({ engineLoaded: false, updateRows: 1, boardId: id });
  const wid = uuidv7();
  await workspaceMeterStub(env.WORKSPACE_METER, wid).stats();
  expect((await evict({ kind: "meter", id: wid }, "test-internal-token")).status).toBe(202);
  const room = uuidv7();
  await signalingStub(env.SIGNALING, room).info();
  expect((await evict({ kind: "signaling", id: room }, "test-internal-token")).status).toBe(202);
  expect((await evict(body, "test-internal-token", { ...env, QJ_ENV: "production" })).status).toBe(404);
  expect((await evict(body, "test-internal-token", { ...env, INTERNAL_TOKEN: undefined })).status).toBe(404);
});

it("never logs the ticket", async () => {
  const lines: string[] = [];
  const id = uuidv7();
  const t = await ticket(id);
  const app = createRtApp({ sink: (line) => lines.push(line) });
  await app.request(`/v1/boards/${id}/snapshot?ticket=${t}`, {}, env);
  await app.request(`/v1/boards/${id}/snapshot`, { headers: { Authorization: `Bearer ${t}` } }, env);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join("\n")).not.toContain(t);
  expect(lines.join("\n")).toContain(`/v1/boards/${id}/snapshot`);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/rt exec vitest run test/routes.test.ts`
Expected: FAIL, `Cannot find module '../src/app'`.

- [ ] **Step 3: Implement `createRtApp`**

- Do not use `requestId()` from `@quincejam/log`: it writes a header onto every response and a 101 response from a stub is immutable. A local middleware sets `reqId = requestIdOf(c.req.raw)` and `log = createLogger({ svc: "rt", reqId }, { sink: opts?.sink })`, awaits `next()`, logs one `"request"` line with `path: new URL(c.req.url).pathname`, `status` and `ms` (never the query string, never headers), and, only when `c.res.status !== 101`, sets `c.res = new Response(c.res.body, c.res)` and then the `X-QJ-Request-Id` header.
- CORS only on the two REST routes (never on the upgrade routes): `cors({ origin: (origin, c) => (origin === c.env.PUBLIC_WEB_URL ? origin : null), allowMethods: ["GET", "POST", "OPTIONS"], allowHeaders: ["Authorization", "Content-Type", "X-QJ-Request-Id"], maxAge: 600 })`.
- Forwarding: build `new Request(c.req.raw, { headers })` with `X-QJ-Request-Id` set to `reqId`, and return `stub.fetch(...)` as is.
- `app.notFound` returns `errorResponse(new QjError("NOT_FOUND"))`; `app.onError` returns `errorResponse(err)`.
- `/healthz` checks (run by the helper only with `deep=1`): `blobs` puts, gets and deletes `blobKeys.health("rt")` through `getBlobs(env)`; `queue` sends `makeMessage({ type: "health.ping" })` on `EVENTS`; `do` calls `workspaceMeterStub(env.WORKSPACE_METER, "_health").stats()`. No `postgres` check is passed, so it reports `skip`.

- [ ] **Step 4: Implement `internal.ts` and `evictForTest`**

`registerInternal` adds `POST /internal/evict`. The handler answers 404 `NOT_FOUND` unless `isInternalEnv(c.env)` and `c.env.INTERNAL_TOKEN` is set; compares the `X-QJ-Internal-Token` header to it in constant time (mismatch or missing: `QjError("UNAUTHENTICATED")`); validates the body with `z.object({ kind: z.enum(["board", "meter", "signaling"]), id: z.string().min(1) })` (failure: `QjError("VALIDATION_FAILED")` with the issues in `details.issues`); gets the stub by `idFromName(id)` on the matching namespace and calls `evictForTest()`. The call rejects because the object aborts: catch that rejection and respond `202 { "evicted": true }`. Add `evictForTest()` to the three classes as specified above.

- [ ] **Step 5: Replace `apps/rt/src/index.ts`** with the default export and the three wrapped class exports shown in Interfaces. The export names must stay `BoardRoom`, `WorkspaceMeter`, `Signaling` (they are the keys of `exports` in `wrangler.jsonc`).

- [ ] **Step 6: Run the test, then the whole rt suite**

Run: `pnpm --filter @quincejam/rt exec vitest run test/routes.test.ts`
Expected: PASS (7 tests).
Run: `pnpm --filter @quincejam/rt test`
Expected: PASS, every file from Tasks 3 to 12.

- [ ] **Step 7: Commit**

```bash
git add apps/rt/src apps/rt/test/routes.test.ts
git commit -m "feat(rt): Worker routes, deep health checks and /internal/evict"
```

---

### Task 13: Verify the Done criterion end to end

**Files:**
- Test: `apps/rt/test/done.e2e.test.ts`

**Interfaces:**
- Consumes: the Worker entry (`exports.default.fetch`), every helper from Task 3, `captureEvents`, `BoardSnapshottedMessageSchema`.
- Produces: nothing. This task proves "two clients exchange Loro updates through a BoardRoom, a snapshot lands in blobs, editor-limit and byte-limit rejections return the standard error" through the public surface only.

- [ ] **Step 1: Write the test** in `apps/rt/test/done.e2e.test.ts`

```ts
import { env, exports } from "cloudflare:workers";
import { frame } from "@quincejam/protocol/frames";
import { BoardSnapshottedMessageSchema } from "@quincejam/protocol/queue";
import { uuidv7 } from "uuidv7";
import { expect, it, vi } from "vitest";
import { edit, newDoc, textOf } from "./helpers/loro";
import { boardDo, ticket, type Who } from "./helpers/room";
import { TestSocket } from "./helpers/socket";
import { captureEvents } from "./helpers/spies";

const connect = async (id: string, who: Who) => {
  const res = await exports.default.fetch(`http://rt.test/v1/boards/${id}/ws?ticket=${await ticket(id, who)}`, {
    headers: { Upgrade: "websocket" },
  });
  return res.status === 101 ? new TestSocket(res.webSocket!) : res;
};

it("Foundation Done: exchange, snapshot in blobs, standard rejections", async () => {
  const id = uuidv7();
  const wid = uuidv7();
  const lim = { editors: 2, bytes: 4_096 };
  const events = await captureEvents(boardDo(id));

  // two clients exchange Loro updates through the BoardRoom
  const a = (await connect(id, { wid, lim })) as TestSocket;
  const b = (await connect(id, { wid, lim })) as TestSocket;
  expect((await b.next("hello")).peers).toHaveLength(1);
  const [docA, docB] = [newDoc(1), newDoc(2)];
  const fromA = edit(docA, "hello");
  a.send(frame.update(fromA));
  docB.import((await b.next("update")).bytes);
  b.send(frame.update(edit(docB, " world")));
  docA.import((await a.next("update")).bytes);
  expect(docA.getText("t").toString()).toBe("hello world");
  expect(docB.getText("t").toString()).toBe("hello world");

  // editor-limit rejection: the standard error over HTTP 429
  const third = (await connect(id, { wid, lim })) as Response;
  expect(third.status).toBe(429);
  expect(await third.json()).toEqual({
    code: "ENTITLEMENT_EXCEEDED", message: expect.any(String),
    feature_key: "board.max_concurrent_editors", current: 2, limit: 2,
  });

  // byte-limit rejection: the standard error as a non-fatal ERROR frame
  a.send(frame.update(edit(docA, "x".repeat(8_000))));
  const err = await a.next("error");
  expect(err.fatal).toBe(false);
  expect(err.error).toMatchObject({ code: "ENTITLEMENT_EXCEEDED", feature_key: "board.max_bytes", limit: 4_096 });
  await b.none("update");

  // a snapshot lands in blobs and jobs is told about it
  a.close();
  b.close();
  const key = `boards/${id}/snap/1.loro`;
  await vi.waitFor(async () => expect(await env.BLOBS!.head(key)).not.toBeNull(), { timeout: 5_000 });
  expect(textOf([new Uint8Array(await (await env.BLOBS!.get(key))!.arrayBuffer())])).toBe("hello world");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  const msg = BoardSnapshottedMessageSchema.parse(events[0]);
  expect(msg).toMatchObject({ boardId: id, workspaceId: wid, key, seq: 1 });
});
```

- [ ] **Step 2: Run it**

Run: `pnpm db:up && pnpm --filter @quincejam/rt exec vitest run test/done.e2e.test.ts`
Expected: `Test Files  1 passed (1)` and `Tests  1 passed (1)`. If it fails, the failing assertion names the Done clause that is not met; fix the owning task, not this test.

- [ ] **Step 3: Run the full gates for the three packages**

Run: `pnpm turbo run lint check test build --filter=@quincejam/protocol --filter=@quincejam/do-schema --filter=@quincejam/rt`
Expected: every task `successful`, 0 failed. `ls apps/rt/dist` shows `index.js` and one `.wasm` module (the Loro engine).

- [ ] **Step 4: Check the generated files and the structural rules**

Run: `pnpm --filter @quincejam/protocol gen && git diff --exit-code packages/protocol/json-schema`
Expected: exit code 0, no diff.

Run: `grep -rln '@quincejam/db"' apps/rt/src | grep -v '^apps/rt/src/meter/' ; echo "exit=$?"`
Expected: no file names, then `exit=1` (only the meter talks to Postgres).

Run: `grep -rln 'from "loro-crdt' apps/rt/src | sort`
Expected: exactly `apps/rt/src/sync/loro-engine.ts` and `apps/rt/src/sync/loro-wasm.ts`.

Run: `grep -rhoE '"(ws_connect|update_bytes|flush_ms|snapshot_ms|meter_check)"' apps/rt/src | sort -u`
Expected: five lines, one per metric name.

Run: `grep -rnE 'setTimeout|setInterval' apps/rt/src ; echo "exit=$?"`
Expected: no matches, then `exit=1`.

Run: `grep -rn $'\u2014' spec/ws-protocol.md apps/rt/src packages/protocol/src packages/do-schema/src tools/gen/gen-protocol.ts ; echo "exit=$?"`
Expected: no matches, then `exit=1`.

- [ ] **Step 5: Smoke the dev loop** (needs Plans 01 to 03 in place; `apps/rt/.dev.vars` holds the fixed development secrets of contract 4.8)

Run `pnpm dev` in one terminal, then in another:

```bash
curl -s 'http://localhost:8787/rt/healthz?deep=1'
# {"version":"dev","runtime":"cloudflare","checks":{"postgres":"skip","blobs":"ok","queue":"ok","do":"ok"}}   (key order may differ)
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:8787/rt/v1/boards/0193e0a0-0000-7000-8000-000000000001/ws
# 426
curl -s -H 'Upgrade: websocket' http://localhost:8787/rt/v1/boards/0193e0a0-0000-7000-8000-000000000001/ws
# {"code":"TICKET_INVALID","message":"..."}
curl -s -X POST http://localhost:8787/rt/internal/evict -H 'X-QJ-Internal-Token: dev-internal-token' \
  -H 'Content-Type: application/json' -d '{"kind":"meter","id":"_health"}'
# {"evicted":true}
```

- [ ] **Step 6: Commit**

```bash
git add apps/rt/test/done.e2e.test.ts
git commit -m "test(rt): end-to-end proof of the realtime Done criterion"
```

---

## Self-review record

- **Spec coverage.** 5.2: Task 3 (DDL), Task 5 (meta keys, chunks, one row per flush). 7: Task 9 (meter: check, getEntitlements, invalidate, 60 s alarm), Task 6 (editor limit on upgrade), Task 7 (byte limit on ingest, 120 frames/s, 1 MiB), Task 5 (bucket in the attachment). 8.1: Task 4. 8.2: Tasks 6, 7, 8, 10. 8.3: Tasks 1, 2. 8.4 (Signaling only; ticket enum and TURN are Plan 03, the client transport is Plan 06): Task 11. 8.5: Tasks 6 to 13, including forced eviction through `evictDurableObject` (Task 8) and `/internal/evict` (Task 12). 14 (WS errors): 4401 Task 10, 4410 Task 11, 1008, 1009 and 1011 Task 7. Contract 5.12 call sites: `metric` in Tasks 6, 7, 8, 9; `withSentry` and `sentryDurableObject` in Task 12; health checks in Task 12.
- **Not in this plan by design.** `go/loadgen` (Plan 06) and its staging smoke (Plan 08); the jobs consumer of `board.snapshotted` (Plan 05); `ephemeral` and `e2e` room behavior, shallow-snapshot GC and `exportAt` with frontiers (later milestones, rejected with the standard errors here).
- **Type consistency.** `acceptUpdate`, `flush`, `snapshotNow`, `pending`, `engine`, `blobs`, `events`, `loader`, `writer`, `evictForTest` keep one spelling and one signature across Tasks 6 to 12. Test helpers are defined once in Tasks 3, 4 and 8 and only consumed afterwards.
