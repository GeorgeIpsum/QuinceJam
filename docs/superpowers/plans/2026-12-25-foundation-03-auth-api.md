# Foundation 03: Auth and API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `packages/auth`, `packages/adapters`, the Plan 03 half of `packages/protocol`, and the `qj-api` Worker (`/auth`, `/v1`, `/healthz`, `/openapi.json`) so that sign-up, board creation and ticket minting work under `@cloudflare/vitest-pool-workers` against a stubbed meter and stubbed Durable Objects.

**Architecture:** One Hono app built by `createApp()` runs in three places: the Worker, the Node OpenAPI emitter, and (later) the MCP server. Each request gets lazily created Drizzle clients per Hyperdrive mode and a Better Auth instance; one `principal()` middleware turns a cookie session, bearer session, API key or share-link token into `c.var.principal`. Strict limits go through the `WorkspaceMeterRpc` interface, everything the realtime Worker needs rides in a 60 second HS256 ticket, and side effects leave the Worker only as `qj-events` and `qj-webhooks` messages.

**Tech Stack:** TypeScript (strict, ESM), Hono 4.13.28, hono-openapi 1.7.0 with zod 4.6.7, Better Auth 1.7.32 with `@better-auth/passkey`, Drizzle 0.45.4 over postgres.js, jose 6.3.1, uuidv7, `@tilli.dev/nudge.js` 0.2.0, aws4fetch, vitest 4.1.12 with `@cloudflare/vitest-pool-workers` 0.19.1.

**Spec:** `/Users/g1n/lib/QuinceJam/docs/superpowers/specs/2026-10-31-foundation-design.md` (sections 6, 7, 9 ports table, 12, 14) and the binding shared contract `/Users/g1n/lib/QuinceJam/docs/superpowers/plans/2026-12-25-foundation-00-index.md` (called "the index" below; sections 4.4, 5.3 to 5.8, 5.12, 5.13, 6.1 to 6.3, 8). Read both before any task. Where this plan says "as index N.N", copy the declarations there character for character.

## Prerequisites and stubs

- **Must land first:** Plan 01 (root tooling, catalog, `@quincejam/config`, `@quincejam/log`, scaffolds of every package, `apps/api/wrangler.jsonc` with every binding of index 4.4) and Plan 02 (`@quincejam/db` with schema, `createDb`, `createDbFromUrl`, `withWorkspace`, `recordUsage`, `blobKeys`, the `@quincejam/db/testing` fixtures and global setup; `@quincejam/entitlements`). If a declaration this plan imports from them is missing, apply index rule 4: create the file with exactly the index declarations and bodies `throw new Error("not implemented: plan NN")`.
- **Stubbed here until later plans land:**
  - Durable Objects (Plan 04): api tests bind `BOARD_ROOM`, `WORKSPACE_METER`, `SIGNALING` to `FakeBoardRoom`, `FakeWorkspaceMeter`, `FakeSignaling` from `@quincejam/protocol/testing` (Task 8).
  - Queue consumers (Plan 05): tests replace `EVENTS` and `WEBHOOKS` with recording producers and assert only what was sent.
  - MCP (Plan 06): `apps/api/src/mcp/index.ts` answers 501 `NOT_IMPLEMENTED` (Task 9).
  - Self-host drivers (Plan 07): three files under `packages/adapters/src/selfhost/` that throw `not implemented: plan 07` (Task 3).
- **Local services for tests:** `pnpm db:up` (Postgres 18 on 127.0.0.1:54329) before any `@quincejam/auth` or `@quincejam/api` test run.

## Global Constraints

- Versions come only from the pnpm catalog as `"catalog:"`. This plan may append catalog entries for dependencies only it uses; it needs none (checked 2026-12-25: the only peer of `hono-openapi@1.7.0` is `hono`, see Task 8) and it never changes an existing entry.
- D1, KV, Pages, Workflows, Vectorize, Browser Rendering and Email Service are not used.
- Postgres is the only system of record for metadata. Nothing uses session-level `SET`, `LISTEN/NOTIFY`, advisory locks or prepared-statement session state; counters that can race use one atomic `UPDATE ... RETURNING`.
- Sessions, ACLs, share links, API keys and single-board reads use `db("nocache")`; only plan lookups and the boards index use `db("cached")`.
- The realtime Worker never opens a database connection. Everything it needs rides in the ticket.
- Ids are `uuidv7()` from the `uuidv7` package, generated in the Worker. No wrapper.
- Public JSON is snake_case and never contains `null`: an unset value is omitted. Internal JSON (queue messages, RPC, ticket claims) uses the names in the index.
- REST errors are `{ code, message, details? }` with the codes and statuses of index 5.5; `ENTITLEMENT_EXCEEDED` is HTTP 429 with `feature_key`, `current`, `limit` at the top level. `/auth/*` returns Better Auth's own bodies.
- Creates return 201 and deletes 204 with no body. This plan also answers 201 for the POSTs that mint something (tickets, TURN credentials, webhook ping).
- The module graph reachable from `createApp()` must not import a `cloudflare:` module at module scope (the emitter runs it under Node).
- `@quincejam/auth/ticket` imports only `jose`, `uuidv7`, `@quincejam/protocol/errors`, `@quincejam/protocol/constants`. `@quincejam/auth/testing` imports only `./ticket`, `uuidv7` and `@quincejam/adapters/testing`.
- Code style: ESM, `strict`, extensionless relative imports, Biome (2 spaces, double quotes, semicolons, trailing commas, width 100). Zod constants are `NameSchema`, inferred types `Name`.
- Package tests live next to the source as `*.test.ts`; api tests live in `apps/api/test/**/*.test.ts`.
- Commits follow Conventional Commits with the package as scope. No em dashes in docs or comments.

## Review Focus

1. **Browser calls from another origin.** The SPA on `quincejam.com` calls `api.quincejam.com` with cookies. A trusted origin must get a credentialed CORS answer; any other origin must get none. Test in Task 8.
2. **A read-only API key minting an edit ticket.** A key with only `boards:read`, owned by a board owner, must get a `viewer` ticket. Test in Task 14.
3. **Quota leaked by a failed write.** A create that passes the meter check and then fails must give its reservation back, and a delete must release one unit, or a workspace is locked out after three failures. Tests in Tasks 10 and 12.
4. **A webhook URL that points inside the network.** In cloud environments `localhost`, IP literals and single-label or `.internal` hosts must be refused at creation. Test in Task 15.
5. **Removing or demoting the last owner of a board.** It must be refused with 409, or nobody can ever delete the board or manage its ACL. Test in Task 13.

## File Structure

```
packages/protocol/src/
  errors.ts constants.ts rpc.ts queue.ts webhooks.ts   index 5.5 to 5.8 (Task 1)
  dto.ts                          REST DTO schemas, index 6.3 (Task 2)
  testing.ts                      fake Durable Object classes and their steering functions (Task 8)
packages/adapters/src/            (Task 3)
  index.ts                        port types, AdaptersEnv, getMessenger, getAI, getBlobs
  outbox.ts                       outbox decorator
  cloudflare/{nudge-messenger,r2-blobs,workers-ai}.ts   console/console-messenger.ts
  test/{memory-blobs,test-messenger,test-ai}.ts         testing.ts re-exports them
  selfhost/{s3-blobs,smtp-relay-messenger,ai-shim}.ts   stubs for Plan 07
packages/auth/src/
  ticket.ts                       mintTicket, verifyTicket, canEdit (Task 4)
  credentials.ts                  API key, share token, webhook secret, PBKDF2 helpers (Task 5)
  create-auth.ts messages.ts workspaces.ts              Better Auth factory and its callbacks (Task 6)
  link-anonymous.ts passkey-user.ts client.ts           (Task 7)
  index.ts testing.ts             public surface of index 5.3
apps/api/src/
  env.ts app-env.ts app.ts index.ts openapi.ts
  middleware/{index,context,errors,principal,require-auth,rate-limit,entitlement}.ts
  lib/{describe,http,access,events,dto,pagination,plan,slug}.ts
  routes/{health,auth,meta,workspaces,boards,acl,share-links,tickets,turn,api-keys,webhooks,admin,internal}.ts
  mcp/index.ts                    501 stub (owned by Plan 06 afterwards)
apps/api/test/{entry.ts,env.d.ts,helpers.ts,*.test.ts}   apps/api/vitest.config.ts
tools/gen/gen-openapi.ts   spec/openapi.json
```

Conventions for the test listings below: import lines are omitted (every identifier comes from the task's Interfaces block, from `./helpers`, or from the package named in Consumes); `UUID_V7` is `/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`, declared locally in package tests and exported from `apps/api/test/helpers.ts`; a route table row reads "method path `operationId`, middleware chain after `op(...)`, notes".

---

### Task 1: protocol errors, constants, rpc, queue, webhooks

**Files:**
- Create: `packages/protocol/src/{errors,constants,rpc,queue,webhooks}.ts`, `packages/protocol/vitest.config.ts` (`export default nodeProject()` from `@quincejam/config/vitest/node`)
- Modify: `packages/protocol/package.json` (dependencies `zod`, `uuidv7`, `@quincejam/entitlements`; exports map of index 3.1)
- Test: `packages/protocol/src/protocol.test.ts`

**Interfaces:**
- Consumes: `Entitlements`, `FeatureKey`, `EntitlementExceededError` from `@quincejam/entitlements`.
- Produces: everything declared in index 5.5 (`ERROR_STATUS`, `ErrorCode`, `ErrorBodySchema`, `QjError`, `isQjError`, `toErrorBody`, `WS_CLOSE`, all constants), 5.6 (RPC interfaces and value types, `boardRoomStub`, `workspaceMeterStub`, `signalingStub`), 5.7 (message schemas, `EventsMessage`, `WebhooksMessage`, `makeMessage`), 5.8 (`WEBHOOK_EVENT_TYPES`, `WebhookPayloadSchema`, `WEBHOOK_HEADERS`, `WEBHOOK_MAX_ATTEMPTS`, `WEBHOOK_DISABLE_AFTER_FAILURES`, `signWebhook`, `verifyWebhookSignature`).

- [ ] **Step 1: Write the failing test**

```ts
it("pins every code to its status", () => {
  expect(ERROR_STATUS).toEqual({
    BAD_REQUEST: 400, VALIDATION_FAILED: 400, BAD_FRAME: 400, BAD_UPDATE: 400, ROOM_MODE_UNSUPPORTED: 400,
    UNAUTHENTICATED: 401, TICKET_INVALID: 401, TICKET_EXPIRED: 401, SHARE_LINK_INVALID: 401,
    SHARE_LINK_PASSWORD_REQUIRED: 401, REVOKED: 401, FORBIDDEN: 403, READ_ONLY: 403, EMAIL_NOT_VERIFIED: 403,
    NOT_FOUND: 404, CONFLICT: 409, ROOM_NOT_OPEN: 409, ROOM_HOST_TAKEN: 409, PAYLOAD_TOO_LARGE: 413,
    RATE_LIMITED: 429, ENTITLEMENT_EXCEEDED: 429, INTERNAL: 500, NOT_IMPLEMENTED: 501,
    CAPABILITY_DISABLED: 501, UPSTREAM_FAILED: 502,
  });
});
it("QjError, entitlement denials and unknown errors share one body shape", () => {
  const e = new QjError("NOT_FOUND", "no board", { details: { id: "x" } });
  expect([e.status, e.toBody()]).toEqual([404, { code: "NOT_FOUND", message: "no board", details: { id: "x" } }]);
  expect(new QjError("CONFLICT").toBody()).toEqual({ code: "CONFLICT", message: "CONFLICT" });
  expect(new QjError("INTERNAL", "x", { status: 503 }).status).toBe(503);
  const denied = new EntitlementExceededError("boards.max_per_workspace", 3, 3);
  expect(isQjError(denied)).toBe(true);
  expect(toErrorBody(denied)).toEqual({
    status: 429,
    body: { code: "ENTITLEMENT_EXCEEDED", message: denied.message, feature_key: "boards.max_per_workspace", current: 3, limit: 3 },
  });
  expect(toErrorBody(new Error("pg password leaked"))).toEqual({ status: 500, body: { code: "INTERNAL", message: "Internal error" } });
  expect(isQjError({ code: "X", status: 400 })).toBe(false);
});
it("close codes and constants", () => {
  expect(WS_CLOSE).toEqual({ UNAUTHORIZED: 4401, ROOM_CLOSED: 4410, RATE: 1008, TOO_LARGE: 1009, INTERNAL: 1011 });
  expect([C.DOC_CODEC, C.DOC_SCHEMA_VERSION, C.PROTOCOL_VERSION, C.MAX_FRAME_BYTES, C.FRAMES_PER_SECOND]).toEqual(["loro-v1", 0, 1, 1_048_576, 120]);
  expect([C.REQUEST_ID_HEADER, C.INTERNAL_TOKEN_HEADER, C.SHARE_TOKEN_HEADER, C.SHARE_PASSWORD_HEADER]).toEqual([
    "X-QJ-Request-Id", "X-QJ-Internal-Token", "X-QJ-Share-Token", "X-QJ-Share-Password",
  ]);
  expect(C.QUEUE_NAMES).toEqual({ events: "qj-events", webhooks: "qj-webhooks", dlq: "qj-dlq" });
});
it("stubs address objects by name and makeMessage fills the envelope", () => {
  const ns = { idFromName: (n: string) => `id:${n}`, get: (id: never) => ({ id }) };
  expect([boardRoomStub(ns, "b1"), workspaceMeterStub(ns, "w1"), signalingStub(ns, "r1")]).toEqual([{ id: "id:b1" }, { id: "id:w1" }, { id: "id:r1" }]);
  const m = makeMessage<Extract<EventsMessage, { type: "health.ping" }>>({ type: "health.ping", reqId: "r" });
  expect(m).toEqual({ type: "health.ping", reqId: "r", id: expect.stringMatching(UUID_V7), v: 1, ts: expect.any(Number) });
  expect(Math.abs(m.ts - Date.now())).toBeLessThan(1000);
  expect(EventsMessageSchema.parse(m)).toEqual(m);
  expect(() => EventsMessageSchema.parse({ ...m, v: 2 })).toThrow();
  expect(() => WebhooksMessageSchema.parse({ ...m, type: "webhook.deliver" })).toThrow();   // deliveryId missing
});
it("webhook constants and signature (HMAC key is the stored hash)", async () => {
  expect(W.WEBHOOK_EVENT_TYPES).toEqual(["ping", "board.created", "board.updated", "board.deleted", "board.snapshotted"]);
  expect(W.WEBHOOK_HEADERS).toEqual({ signature: "X-QJ-Signature", event: "X-QJ-Event", delivery: "X-QJ-Delivery" });
  expect([W.WEBHOOK_MAX_ATTEMPTS, W.WEBHOOK_DISABLE_AFTER_FAILURES]).toEqual([8, 8]);
  const secret = `whsec_${"ab".repeat(32)}`;
  const hash = createHash("sha256").update(secret).digest("hex");   // node:crypto, as an independent implementation
  const body = '{"id":"1"}';
  const mac = createHmac("sha256", Buffer.from(hash, "hex")).update(`1700000000.${body}`).digest("hex");
  const header = await W.signWebhook(hash, 1_700_000_000, body);
  expect(header).toBe(`t=1700000000,v1=${mac}`);
  vi.useFakeTimers();
  vi.setSystemTime(new Date(1_700_000_100_000));
  expect(await W.verifyWebhookSignature(secret, header, body)).toBe(true);
  expect(await W.verifyWebhookSignature(secret, header, `${body} `)).toBe(false);
  expect(await W.verifyWebhookSignature(secret, header, body, 60)).toBe(false);   // 100 s old
  vi.useRealTimers();
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/protocol exec vitest run src/protocol.test.ts`
Expected: FAIL, cannot resolve `./errors`.

- [ ] **Step 3: Implement the five files exactly as index 5.5 to 5.8**

Decisions the index leaves open: `QjError`'s default message is the code string and its default status is `ERROR_STATUS[code]`; `toBody()` omits `details` when undefined; the generic message is `"Internal error"`. Each stub helper is `ns.get(ns.idFromName(name) as never)` cast to its RPC interface. `makeMessage` sets `id: uuidv7()`, `v: 1`, `ts: Date.now()`. Signing uses WebCrypto (`crypto.subtle`), never `node:crypto`; the default `toleranceSeconds` is 300; hex comparison is constant time.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/protocol exec vitest run src/protocol.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol
git commit -m "feat(protocol): errors, constants, rpc interfaces, queue messages, webhook signing"
```

---

### Task 2: protocol REST DTOs

**Files:**
- Create: `packages/protocol/src/dto.ts`
- Test: `packages/protocol/src/dto.test.ts`

**Interfaces:**
- Consumes: `ErrorBodySchema`, `WEBHOOK_EVENT_TYPES`, `TicketRole`, `RoomMode`.
- Produces: one `<Name>Schema` and `<Name>` type per DTO of index 6.3, each with `.meta({ id: "<Name>" })`, plus `EntitlementDtoSchema`, `IceServerSchema`, `ApiScopeSchema = z.enum(["boards:read", "boards:write", "workspace:admin", "mcp"])`, and three query schemas without meta: `ListQuerySchema` (`cursor?`, `limit`), `BoardListQuerySchema` (adds `workspace_id?`), `WorkspaceQuerySchema` (`workspace_id?`).

- [ ] **Step 1: Write the failing test**

```ts
const NAMES = ["Healthz", "Capabilities", "Me", "Workspace", "WorkspaceList", "CreateWorkspaceRequest",
  "UpdateWorkspaceRequest", "Member", "MemberList", "EntitlementDto", "EntitlementsResponse", "Board", "BoardList",
  "CreateBoardRequest", "UpdateBoardRequest", "AclEntry", "AclList", "PutAclRequest", "ShareLink", "ShareLinkList",
  "CreateShareLinkRequest", "ShareLinkCreated", "ShareLinkInfo", "TicketRequest", "RoomTicketRequest", "Ticket",
  "IceServer", "TurnCredentials", "ApiKey", "ApiKeyList", "CreateApiKeyRequest", "ApiKeyCreated", "Webhook",
  "WebhookList", "CreateWebhookRequest", "UpdateWebhookRequest", "WebhookCreated", "WebhookDelivery",
  "WebhookDeliveryList", "BoardStats", "MeterStats"];

it("every DTO is a named component without null", () => {
  for (const name of NAMES) {
    const schema = (dto as unknown as Record<string, z.ZodType>)[`${name}Schema`];
    expect(schema?.meta()?.id, name).toBe(name);
    expect(JSON.stringify(z.toJSONSchema(schema, { io: "input" })), name).not.toContain('"null"');
  }
});
it("pins defaults and bounds", () => {
  expect(dto.ListQuerySchema.parse({})).toEqual({ limit: 50 });
  expect(dto.ListQuerySchema.parse({ limit: "100" }).limit).toBe(100);
  for (const limit of ["0", "101"]) expect(() => dto.ListQuerySchema.parse({ limit })).toThrow();
  expect(dto.CreateBoardRequestSchema.parse({ title: "T" })).toEqual({ title: "T", visibility: "private" });
  expect(() => dto.CreateBoardRequestSchema.parse({ title: "" })).toThrow();
  expect(dto.CreateShareLinkRequestSchema.parse({ role: "viewer" })).toEqual({ role: "viewer", allow_anonymous: false });
  expect(() => dto.CreateShareLinkRequestSchema.parse({ role: "owner" })).toThrow();
  expect(dto.CreateApiKeyRequestSchema.parse({ name: "ci", scopes: ["boards:read"] }).mode).toBe("live");
  expect(() => dto.CreateApiKeyRequestSchema.parse({ name: "ci", scopes: ["root"] })).toThrow();
  expect(() => dto.CreateWebhookRequestSchema.parse({ url: "https://h.example/x", events: [] })).toThrow();
  expect(() => dto.RoomTicketRequestSchema.parse({ mode: "peer", host: true })).toThrow();   // a host needs workspace_id
  expect(dto.RoomTicketRequestSchema.parse({ mode: "peer", host: false })).toEqual({ mode: "peer", host: false });
  expect(() => dto.RoomTicketRequestSchema.parse({ mode: "hosted", host: false })).toThrow();
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/protocol exec vitest run src/dto.test.ts`
Expected: FAIL, cannot resolve `./dto`.

- [ ] **Step 3: Implement `dto.ts` with the fields of the index 6.3 DTO table**

Type decisions the table leaves open: ids `z.uuid()`; timestamps `z.iso.datetime()`; a field marked `?` is `.optional()`, never nullable; counters and sizes `z.number().int().nonnegative()`; `title` and `name` 1 to 200 characters; `slug` matches `/^[a-z0-9][a-z0-9-]{0,62}$/`; `limit` is `z.coerce.number().int().min(1).max(100).default(50)`; `max_uses` an integer of at least 1; `password` 8 to 128 characters; `cid` `z.uuid()`; `Board.visibility` is `private | workspace | link` and `room_mode` `hosted | e2e`; `Ticket.role` is the four `TicketRole` values and `Ticket.mode` the four `RoomMode` values; `RoomTicketRequest` has a `.refine` that requires `workspace_id` when `host` is true; `BoardStats` and `MeterStats` are the snake_case forms of `BoardRoomStats` and `WorkspaceMeterStats` with every nullable field optional; `EntitlementsResponse.entitlements` is `z.record(z.string(), EntitlementDtoSchema)`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/protocol exec vitest run`
Expected: PASS, 7 tests in 2 files.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol
git commit -m "feat(protocol): REST DTO schemas"
```

---

### Task 3: adapters ports and drivers

**Files:**
- Create: `packages/adapters/src/index.ts`, `src/outbox.ts`, `src/testing.ts`, `src/cloudflare/{nudge-messenger,r2-blobs,workers-ai}.ts`, `src/console/console-messenger.ts`, `src/test/{test-messenger,memory-blobs,test-ai}.ts`, `src/selfhost/{s3-blobs,smtp-relay-messenger,ai-shim}.ts`, `packages/adapters/vitest.config.ts` (`nodeProject()`)
- Modify: `packages/adapters/package.json` (dependencies `@tilli.dev/nudge.js`, `aws4fetch`, `@quincejam/protocol`, `@quincejam/log`, `@quincejam/db`)
- Test: `packages/adapters/src/adapters.test.ts`

**Interfaces:**
- Consumes: `createLogger` (`@quincejam/log`), `blobKeys.outbox` (`@quincejam/db/keys`), `QjError`; from `@tilli.dev/nudge.js` (read from the 0.2.0 type declarations): `createNudgeClient({ apiKey, baseUrl?, transport? })`, `client.sendByTemplate({ externalRef, channel, to: { email } | { phone }, mergeTags, idempotencyKey })` returning `{ accepted: true, notificationLogId: string | null }`, `createFakeTransport({ templates: { externalRef, channel, mergeTags: string[] }[] })` whose result has `sent: SendByTemplateInput[]`; `AwsClient` from `aws4fetch`.
- Produces: all types, `AdaptersEnv`, `getMessenger`, `getAI`, `getBlobs` of index 5.4; the driver factories of the index 5.4 file table; `nudgeMessengerWith(client: NudgeClient, driver: MessengerDriver): Messenger`; `withOutbox(inner: Messenger, env: AdaptersEnv): Messenger`; `DEFAULT_AI_MODEL = "@cf/google/gemma-4-26b-a4b-it"` (checked 2026-12-25: `@cf/meta/llama-3.1-8b-instruct` was deprecated on Workers AI on 2026-05-30 and deprecated models answer 410 with error code 5028; the Gemma 4 model is the "smaller model" the Workers AI deprecation notices of 2026-05-08 and 2026-11-05 both recommend, and `@cloudflare/workers-types` 5.20260730.1 types it as `ChatCompletionsInput` / `ChatCompletionsOutput`).

- [ ] **Step 1: Write the failing test**

```ts
const msg: MessengerSendInput = { template: "magic-link", channel: "email", to: "A@B.test", tags: { url: "http://web.test/x" }, idempotencyKey: "magic-link:abc" };
afterEach(() => { resetTestOutbox(); vi.restoreAllMocks(); });

it("selects every driver by env, never by probing", () => {
  expect(getMessenger({}).driver).toBe("console");
  expect(getMessenger({ NUDGE_API_KEY: "k" }).driver).toBe("nudge");
  expect(getMessenger({ NUDGE_API_KEY: "k", MESSENGER_DRIVER: "console" }).driver).toBe("console");
  expect(() => getMessenger({ MESSENGER_DRIVER: "smtp-relay" })).toThrow("not implemented: plan 07");
  expect(() => getMessenger({ MESSENGER_DRIVER: "pigeon" })).toThrow(/unknown messenger driver/i);
  expect(getBlobs({ BLOB_DRIVER: "memory" })).toBe(getBlobs({ BLOB_DRIVER: "memory" }));   // one store per isolate
  expect(getBlobs({ BLOBS: {} }).driver).toBe("r2");
  expect(() => getBlobs({ BLOB_DRIVER: "s3" })).toThrow("not implemented: plan 07");
  expect(getAI({ QJ_RUNTIME: "selfhost", AI: {} }).driver).toBe("none");
  expect(getAI({ QJ_RUNTIME: "cloudflare", AI: {}, QJ_AI_DRIVER: "none" }).driver).toBe("none");
  expect(getAI({ QJ_RUNTIME: "cloudflare", AI: {} }).driver).toBe("workers-ai");
  expect(() => getAI({ QJ_AI_DRIVER: "ai-shim" })).toThrow("not implemented: plan 07");
});
it("maps the port onto sendByTemplate and adds app_name", async () => {
  const fake = createFakeTransport({ templates: [{ externalRef: "magic-link", channel: "email", mergeTags: ["app_name", "url"] }] });
  await nudgeMessengerWith(createNudgeClient({ apiKey: "k", transport: fake }), "nudge").send(msg);
  expect(fake.sent).toEqual([{
    externalRef: "magic-link", channel: "email", to: { email: "A@B.test" },
    mergeTags: { app_name: "QuinceJam", url: "http://web.test/x" }, idempotencyKey: "magic-link:abc",
  }]);
});
it("test driver knows the six templates and records port inputs", async () => {
  const tags = {
    "magic-link": { url: "u" }, "email-otp": { code: "123456", purpose: "sign-in" }, "verify-email": { url: "u" },
    "reset-password": { url: "u" }, "workspace-invite": { url: "u", workspace_name: "W", inviter_name: "I" },
    mention: { url: "u", board_title: "B", actor_name: "A" },
  };
  const messenger = getMessenger({ MESSENGER_DRIVER: "test" });
  for (const [template, t] of Object.entries(tags)) await messenger.send({ ...msg, template: template as MessageTemplate, tags: t });
  expect(getTestOutbox().map((m) => [m.template, m.tags])).toEqual(Object.entries(tags));
});
it("console driver prints exactly one line with the link", async () => {
  const lines: string[] = [];
  for (const fn of ["log", "info"] as const) vi.spyOn(console, fn).mockImplementation((l: unknown) => void lines.push(String(l)));
  expect(await getMessenger({ MESSENGER_DRIVER: "console" }).send(msg)).toEqual({ id: null });
  const printed = lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "messenger.console");
  expect(printed).toMatchObject([{ lvl: "info", template: "magic-link", to: "A@B.test", tags: { url: "http://web.test/x" } }]);
});
it("outbox decorator stores the last message per lowercased recipient", async () => {
  const env = { MESSENGER_DRIVER: "test", QJ_OUTBOX: "1", BLOB_DRIVER: "memory" };
  await getMessenger(env).send(msg);
  const key = `outbox/${createHash("sha256").update("a@b.test").digest("hex")}.json`;
  expect(JSON.parse(await (await getBlobs(env).get(key))!.text())).toEqual(msg);
});
it("memory blobs round trip, list by prefix and paginate; no driver fails at first use", async () => {
  const b = createMemoryBlobs();
  expect(await b.put("boards/b1/snap/1.loro", new Uint8Array([1, 2, 3]), { contentType: "application/octet-stream" }))
    .toMatchObject({ key: "boards/b1/snap/1.loro", size: 3, contentType: "application/octet-stream" });
  await b.put("boards/b1/snap/2.loro", "abcd");
  await b.put("boards/b2/snap/1.loro", "x");
  expect(new Uint8Array(await (await b.get("boards/b1/snap/1.loro"))!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  expect([await b.get("missing"), await b.head("missing")]).toEqual([null, null]);
  const page1 = await b.list({ prefix: "boards/b1/", limit: 1 });
  const page2 = await b.list({ prefix: "boards/b1/", limit: 1, cursor: page1.cursor! });
  expect([page1.objects[0].key, page2.objects[0].key, page2.cursor]).toEqual(["boards/b1/snap/1.loro", "boards/b1/snap/2.loro", null]);
  await b.delete(["boards/b1/snap/1.loro", "boards/b1/snap/2.loro"]);
  expect((await b.list({ prefix: "boards/b1/" })).objects).toEqual([]);
  await expect(getBlobs({}).get("k")).rejects.toThrow(/no blob driver/i);
});
it("r2 presigns only with S3 credentials", async () => {
  await expect(createR2Blobs({ BLOBS: {} }).presignGet("k", { expiresIn: 900 })).rejects.toMatchObject({ code: "CAPABILITY_DISABLED" });
  const signed = createR2Blobs({ BLOBS: {}, S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com", S3_BUCKET: "qj-blobs", S3_ACCESS_KEY_ID: "id", S3_SECRET_ACCESS_KEY: "s" });
  const put = await signed.presignPut("uploads/w1/a.png", { contentType: "image/png", expiresIn: 900 });
  const url = new URL(put.url);
  expect(url.origin + url.pathname).toBe("https://acct.r2.cloudflarestorage.com/qj-blobs/uploads/w1/a.png");
  expect([url.searchParams.get("X-Amz-Expires"), put.headers]).toEqual(["900", { "content-type": "image/png" }]);
  expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
});
it("AI port: none is disabled, workers-ai maps run()", async () => {
  const none = getAI({ QJ_RUNTIME: "cloudflare" });
  expect([none.driver, none.enabled]).toEqual(["none", false]);
  await expect(none.run({ messages: [] })).rejects.toMatchObject({ code: "CAPABILITY_DISABLED", status: 501 });
  const run = vi.fn(async () => ({ choices: [{ index: 0, message: { role: "assistant", content: "hi", refusal: null }, finish_reason: "stop" }] }));
  const messages = [{ role: "user" as const, content: "x" }];
  expect(await getAI({ QJ_RUNTIME: "cloudflare", AI: { run } }).run({ messages, maxTokens: 64 })).toEqual({ text: "hi", model: "@cf/google/gemma-4-26b-a4b-it", units: 1 });
  expect(run).toHaveBeenCalledWith("@cf/google/gemma-4-26b-a4b-it", { messages, max_tokens: 64 });
  const legacy = vi.fn(async () => ({ response: "old shape" }));   // models that still answer { response }
  expect((await getAI({ QJ_RUNTIME: "cloudflare", AI: { run: legacy } }).run({ messages, model: "@cf/other/model" })).text).toBe("old shape");
  expect(await createTestAi("pong").run({ messages })).toMatchObject({ text: "pong", units: 1 });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/adapters exec vitest run`
Expected: FAIL, cannot resolve `./index`.

- [ ] **Step 3: Implement**

- `index.ts`: types and `AdaptersEnv` exactly as index 5.4. Selection rules exactly as the index 5.4 table; an unknown `MESSENGER_DRIVER` throws `Error("unknown messenger driver: <value>")`; `QJ_OUTBOX === "1"` wraps the chosen messenger in `withOutbox`; with no blob driver the result is an object whose every method rejects with `QjError("INTERNAL", "no blob driver configured")`; `BLOB_DRIVER=memory` returns one module-level `createMemoryBlobs()` store.
- `nudgeMessengerWith`: `to` is `{ email }` on channel `email` and `{ phone }` on `sms`; `mergeTags` is `{ app_name: "QuinceJam", ...tags }`; returns `{ id: result.notificationLogId }`. `createNudgeMessenger(env)` builds `createNudgeClient({ apiKey: env.NUDGE_API_KEY, baseUrl: env.NUDGE_BASE_URL })` and throws `Error("NUDGE_API_KEY is not set")` without a key.
- `createTestMessenger()`: `nudgeMessengerWith` over `createFakeTransport` with one template per `MessageTemplate` on channel `email` (merge tags `app_name` plus the tag names of index 5.4), driver `"test"`; after each successful send it pushes the `MessengerSendInput` to the module-level array behind `getTestOutbox()` and `resetTestOutbox()`.
- `createConsoleMessenger`: one `createLogger({ svc: "messenger" }).info("messenger.console", { template, to, tags })`; returns `{ id: null }`.
- `withOutbox`: after the inner send resolves, `getBlobs(env).put(blobKeys.outbox(<sha256 hex of to.toLowerCase()>), JSON.stringify(input), { contentType: "application/json" })`; `driver` is the inner driver.
- `createR2Blobs`: thin mapping over `R2Bucket` (`put` with `httpMetadata.contentType`; `list` with `prefix`, `cursor`, `limit`, cursor `null` when not truncated). Presign: when `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` are all set, `new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: env.S3_REGION ?? "auto" }).sign(new Request(url, { method }), { aws: { signQuery: true } })` on `${S3_ENDPOINT}/${S3_BUCKET}/${key}?X-Amz-Expires=${expiresIn}`; `presignPut` returns `headers: { "content-type": contentType }`. Otherwise both reject with `QjError("CAPABILITY_DISABLED")`.
- `createMemoryBlobs`: a `Map` of key to `{ bytes, contentType, uploadedAt }`; `list` sorts keys, default limit 1000, the cursor is the last key returned; presign rejects with `CAPABILITY_DISABLED`.
- `createWorkersAi`: `env.AI.run(model ?? DEFAULT_AI_MODEL, { messages, max_tokens?, temperature? })` (keys omitted when undefined; `max_tokens` is the one spelling both model families accept: the chat-completions models document it as deprecated in favour of `max_completion_tokens` but still take it, and the older text-generation models know only `max_tokens`), result `{ text, model, units: 1 }` where `text` is `out.choices?.[0]?.message?.content ?? out.response ?? ""`: the current chat models answer in the OpenAI chat-completions shape (`choices[0].message.content`, which can be `null`), older models answer `{ response }`. The `none` port has `enabled: false`; `run` rejects with `QjError("CAPABILITY_DISABLED")`.
- The three `selfhost/*.ts` files: the index 5.4 factory signature with body `throw new Error("not implemented: plan 07");`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/adapters exec vitest run`
Expected: PASS, 8 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/adapters
git commit -m "feat(adapters): messenger, blobs and ai ports with cloudflare, console and test drivers"
```

---

### Task 4: board tickets

**Files:**
- Create: `packages/auth/src/ticket.ts`, `packages/auth/src/testing.ts` (ticket half), `packages/auth/vitest.config.ts` (`export default dbProject()` from `@quincejam/config/vitest/db`)
- Modify: `packages/auth/package.json` (dependencies `jose`, `uuidv7`, `better-auth`, `@better-auth/passkey`, `drizzle-orm`, `zod`, the five workspace packages of index 3.1; exports `.`, `./ticket`, `./client`, `./testing`)
- Test: `packages/auth/src/ticket.test.ts`

**Interfaces:**
- Consumes: `QjError`, `TicketRole`, `RoomMode`.
- Produces: the ticket block of index 5.3 (`TicketLimits`, `TicketClaims`, `MintTicketInput`, `TICKET_TTL_SECONDS`, `TICKET_ISSUER`, `TICKET_AUDIENCE`, `mintTicket`, `verifyTicket`, `canEdit`); from `./testing`: `TEST_TICKET_SECRET`, `mintTestTicket(overrides?, secret?)`. `opts.now` is epoch **seconds** in both functions.

- [ ] **Step 1: Write the failing test**

```ts
const env = { TICKET_SECRET: "s".repeat(48) };
const input: MintTicketInput = { sub: "u1", bid: "b1", wid: "w1", role: "editor", cid: "c1", anon: false, mode: "hosted", lim: { editors: 5, bytes: 10_485_760 } };
const T0 = 1_800_000_000;

it("mints the claims of spec section 6 and expires exactly at exp", async () => {
  const { ticket, claims } = await mintTicket(input, env, { now: T0 });
  expect(claims).toEqual({ ...input, jti: expect.stringMatching(UUID_V7), iat: T0, exp: T0 + 60 });
  expect(decodeProtectedHeader(ticket)).toEqual({ alg: "HS256", typ: "JWT" });
  expect(decodeJwt(ticket)).toMatchObject({ iss: "qj-api", aud: "qj-rt" });
  expect([TICKET_TTL_SECONDS, TICKET_ISSUER, TICKET_AUDIENCE]).toEqual([60, "qj-api", "qj-rt"]);
  expect(await verifyTicket(ticket, env, { now: T0 + 59 })).toEqual(claims);
  await expect(verifyTicket(ticket, env, { now: T0 + 60 })).rejects.toMatchObject({ code: "TICKET_EXPIRED", status: 401 });
});
it("accepts the previous secret during rotation", async () => {
  const { ticket } = await mintTicket(input, env, { now: T0 });
  expect((await verifyTicket(ticket, { TICKET_SECRET: "n".repeat(48), TICKET_SECRET_PREV: env.TICKET_SECRET }, { now: T0 })).sub).toBe("u1");
  await expect(verifyTicket(ticket, { TICKET_SECRET: "n".repeat(48) }, { now: T0 })).rejects.toMatchObject({ code: "TICKET_INVALID" });
});
it("rejects everything that is not a well-formed ticket", async () => {
  const sign = (claims: Record<string, unknown>, aud: string) =>
    new SignJWT(claims).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setIssuer("qj-api").setAudience(aud)
      .setIssuedAt(T0).setExpirationTime(T0 + 60).sign(new TextEncoder().encode(env.TICKET_SECRET));
  const { bid: _bid, ...noBoard } = input;
  const bad = [null, undefined, "", "garbage", await sign({ ...input, jti: "j" }, "other"),
    await sign({ ...noBoard, jti: "j" }, "qj-rt"), await sign({ ...input, role: "root", jti: "j" }, "qj-rt")];
  for (const ticket of bad) await expect(verifyTicket(ticket, env, { now: T0 })).rejects.toMatchObject({ code: "TICKET_INVALID", status: 401 });
});
it("canEdit is owner or editor; the test helper mints verifiable tickets", async () => {
  expect((["owner", "editor", "commenter", "viewer"] as const).map(canEdit)).toEqual([true, true, false, false]);
  expect(TEST_TICKET_SECRET).toBe("test-ticket-secret-0123456789abcdef0123456789abcd");
  expect(await verifyTicket(await mintTestTicket({ role: "viewer" }), { TICKET_SECRET: TEST_TICKET_SECRET })).toMatchObject({ role: "viewer", mode: "hosted", anon: false });
});
it("ticket.ts stays importable without Better Auth or postgres", () => {
  const src = readFileSync(new URL("./ticket.ts", import.meta.url), "utf8");
  const specifiers = new Set([...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]));
  expect([...specifiers].sort()).toEqual(["@quincejam/protocol/constants", "@quincejam/protocol/errors", "jose", "uuidv7"]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/auth exec vitest run src/ticket.test.ts`
Expected: FAIL, cannot resolve `./ticket`.

- [ ] **Step 3: Implement**

- `mintTicket`: `iat = opts.now ?? Math.floor(Date.now() / 1000)`, `exp = iat + (opts.ttlSeconds ?? 60)`, `jti = uuidv7()`; `new SignJWT({ ...input, jti })` with protected header `{ alg: "HS256", typ: "JWT" }`, `setIssuer`, `setAudience`, `setIssuedAt(iat)`, `setExpirationTime(exp)`, key `new TextEncoder().encode(env.TICKET_SECRET)`.
- `verifyTicket`: `jwtVerify(ticket, key, { algorithms: ["HS256"], issuer: TICKET_ISSUER, audience: TICKET_AUDIENCE, currentDate: new Date(now * 1000) })` with `TICKET_SECRET`, then `TICKET_SECRET_PREV` when the first attempt failed on the signature. `jose.errors.JWTExpired` maps to `QjError("TICKET_EXPIRED")`; a missing value and every other failure map to `QjError("TICKET_INVALID")`. Then validate the payload by hand (this file may not import zod): `sub`, `bid`, `wid`, `cid`, `jti` non-empty strings; `role` and `mode` in their unions; `anon` boolean; `lim.editors` and `lim.bytes` each a number or `null`; `iat`, `exp` numbers. Return exactly the `TicketClaims` fields (no `iss`, no `aud`).
- `mintTestTicket(overrides, secret = TEST_TICKET_SECRET)`: defaults `sub`, `bid`, `wid`, `cid` to fresh `uuidv7()` values, `role: "editor"`, `anon: false`, `mode: "hosted"`, `lim: { editors: 5, bytes: 10_485_760 }`; returns the ticket string.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/auth exec vitest run src/ticket.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/auth
git commit -m "feat(auth): HS256 board tickets with secret rotation"
```

---

### Task 5: credential helpers

**Files:**
- Create: `packages/auth/src/credentials.ts`
- Test: `packages/auth/src/credentials.test.ts`

**Interfaces:**
- Produces (re-exported from `@quincejam/auth` in Task 6):

```ts
export function sha256Hex(input: string): Promise<string>;
export function timingSafeEqual(a: string, b: string): boolean;
export function generateApiKey(mode: "live" | "test"): Promise<{ key: string; prefix: string; keyHash: string }>;
export function parseApiKey(value: string): { mode: "live" | "test"; prefix: string } | null;
export function generateShareToken(): Promise<{ token: string; tokenHash: string }>;
export function generateWebhookSecret(): Promise<{ secret: string; secretHash: string }>;
export const SHARE_PASSWORD_ITERATIONS = 100_000;   // the WebCrypto PBKDF2 ceiling in Workers
export function hashSharePassword(password: string): Promise<string>;   // pbkdf2$sha256$100000$<salt b64url>$<hash b64url>
export function verifySharePassword(password: string, stored: string): Promise<boolean>;
```

- [ ] **Step 1: Write the failing test**

```ts
it("API keys are qj_<mode>_<8 chars>_<64 hex> and hash the whole string", async () => {
  expect(await cred.sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const live = await cred.generateApiKey("live");
  expect(live.key).toMatch(/^qj_live_[a-z0-9]{8}_[0-9a-f]{64}$/);
  expect([live.prefix, live.keyHash]).toEqual([live.key.split("_")[2], await cred.sha256Hex(live.key)]);
  expect((await cred.generateApiKey("test")).key).toMatch(/^qj_test_[a-z0-9]{8}_[0-9a-f]{64}$/);
  expect(cred.parseApiKey(live.key)).toEqual({ mode: "live", prefix: live.prefix });
  for (const bad of ["qj_live_short_00", `qj_prod_abcdefgh_${"0".repeat(64)}`, "session-token", ""]) expect(cred.parseApiKey(bad)).toBeNull();
});
it("share tokens are 32 random bytes in base64url; webhook secrets are whsec_<64 hex>; both stored as SHA-256", async () => {
  const { token, tokenHash } = await cred.generateShareToken();
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(tokenHash).toBe(await cred.sha256Hex(token));
  const { secret, secretHash } = await cred.generateWebhookSecret();
  expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);
  expect(secretHash).toBe(await cred.sha256Hex(secret));
});
it("link passwords use salted PBKDF2", async () => {
  const stored = await cred.hashSharePassword("hunter2hunter2");
  expect(stored).toMatch(/^pbkdf2\$sha256\$100000\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
  expect(await cred.hashSharePassword("hunter2hunter2")).not.toBe(stored);
  expect([await cred.verifySharePassword("hunter2hunter2", stored), await cred.verifySharePassword("hunter3hunter3", stored),
    await cred.verifySharePassword("x", "not-a-hash")]).toEqual([true, false, false]);
  expect([cred.timingSafeEqual("ab", "ab"), cred.timingSafeEqual("ab", "ac"), cred.timingSafeEqual("ab", "abc")]).toEqual([true, false, false]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/auth exec vitest run src/credentials.test.ts`
Expected: FAIL, cannot resolve `./credentials`.

- [ ] **Step 3: Implement with WebCrypto only (no `node:` imports)**

The API key prefix is 8 characters drawn uniformly from `a-z0-9` with `crypto.getRandomValues`; the key secret is 32 random bytes as hex. PBKDF2: SHA-256, 16 byte salt, 100,000 iterations, 256 bit output through `crypto.subtle.deriveBits`. `timingSafeEqual` runs in constant time over the longer length.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/auth exec vitest run src/credentials.test.ts`
Expected: PASS, 3 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/auth
git commit -m "feat(auth): api key, share token, webhook secret and link password helpers"
```

---

### Task 6: createAuth core (password, OTP, magic link, personal workspace)

**Files:**
- Create: `packages/auth/src/create-auth.ts`, `src/messages.ts`, `src/workspaces.ts`, `src/index.ts`
- Test: `packages/auth/src/create-auth.test.ts`, shared setup `packages/auth/src/test-setup.ts` (needs `pnpm db:up`)

**Interfaces:**
- Consumes: `createDb`, `createDbFromUrl`, `authSchema`, `workspace`, `member`, `session`, `type Db`, `type DbEnv` (`@quincejam/db`); `getMessenger`, `type AdaptersEnv`, `type MessengerSendInput`; `sha256Hex`.
- Produces:

```ts
// index.ts: AuthEnv, PrincipalType, ApiScope, API_SCOPES, Principal exactly as index 5.3, plus re-exports of ./credentials
export const API_SCOPES = ["boards:read", "boards:write", "workspace:admin", "mcp"] as const;
export function createAuth(env: AuthEnv & AdaptersEnv, opts?: { db?: Db; waitUntil?: (p: Promise<unknown>) => void }): Auth;
export type Auth = ReturnType<typeof createAuth>;
// messages.ts
export function sendAuthMessage(env: AdaptersEnv, input: Pick<MessengerSendInput, "template" | "to" | "tags"> & { secret: string }, waitUntil?: (p: Promise<unknown>) => void): Promise<void>;
// workspaces.ts
export function createWorkspace(db: Db, input: { name: string; slug: string; ownerId: string; metadata?: Record<string, unknown> }): Promise<typeof workspace.$inferSelect>;
export function createPersonalWorkspace(db: Db, user: { id: string }): Promise<typeof workspace.$inferSelect>;
export function firstWorkspaceId(db: Db, userId: string): Promise<string | null>;
// test-setup.ts (tests only)
export const { db, close }: DbClient;                // createDbFromUrl(inject("databaseUrl"))
export const env: AuthEnv & AdaptersEnv;             // see Step 1
export const auth: Auth;                             // createAuth(env, { db })
export function post(a: Auth, path: string, body: unknown, headers?: Record<string, string>): Promise<Response>;
export function lastMail(to: string): MessengerSendInput;   // last getTestOutbox() entry for that address
export function fresh(tag: string): string;                 // `${tag}-${uuidv7()}@example.test`
export function otpSignIn(a: Auth, email: string, headers?: Record<string, string>): Promise<Response>;
export function cookiesOf(res: Response): string;           // the response cookies as one Cookie header value
```

- [ ] **Step 1: Write the setup and the failing test**

`test-setup.ts`: `env` is `{ HYPERDRIVE: { connectionString: url }, BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef", PUBLIC_API_URL: "http://api.test", PUBLIC_WEB_URL: "http://web.test", MESSENGER_DRIVER: "test", QJ_ENV: "test" }`. `post` calls `a.handler(new Request("http://api.test/auth" + path, { method: "POST", headers: { "content-type": "application/json", origin: "http://web.test", ...headers }, body: JSON.stringify(body) }))`. `otpSignIn` posts `/email-otp/send-verification-otp` `{ email, type: "sign-in" }`, then `/sign-in/email-otp` `{ email, otp: lastMail(email).tags.code }` with the given headers, and returns the second response.

```ts
it("password sign-up yields no session until the email is verified", async () => {
  const creds = { email: fresh("pw"), password: "correct horse battery" };
  const up = await post(auth, "/sign-up/email", { ...creds, name: "Pat" });
  expect([up.status, up.headers.get("set-auth-token")]).toEqual([200, null]);
  expect((await post(auth, "/sign-in/email", creds)).status).toBe(403);
  const mail = lastMail(creds.email);
  expect(mail).toMatchObject({ template: "verify-email", channel: "email", idempotencyKey: expect.stringMatching(/^verify-email:[0-9a-f]{64}$/) });
  expect(mail.tags.url).toMatch(/^http:\/\/api\.test\/auth\/verify-email\?token=/);
  await auth.handler(new Request(mail.tags.url));
  const signedIn = await post(auth, "/sign-in/email", creds);
  expect([signedIn.status, typeof signedIn.headers.get("set-auth-token")]).toEqual([200, "string"]);
});
it("email OTP signs in, with UUIDv7 ids, one personal workspace and an active workspace", async () => {
  const email = fresh("otp");
  const { user } = (await (await otpSignIn(auth, email)).json()) as { user: { id: string; emailVerified: boolean } };
  expect(lastMail(email)).toMatchObject({ template: "email-otp", tags: { purpose: "sign-in", code: expect.stringMatching(/^\d{6}$/) } });
  expect([user.id, user.emailVerified]).toEqual([expect.stringMatching(UUID_V7), true]);
  await otpSignIn(auth, email);   // a second sign-in creates no second workspace
  const memberships = await db.select().from(member).where(eq(member.userId, user.id));
  expect(memberships).toMatchObject([{ role: "owner" }]);
  const [ws] = await db.select().from(workspace).where(eq(workspace.id, memberships[0].workspaceId));
  expect(ws).toMatchObject({ name: "Personal", slug: `personal-${user.id.replaceAll("-", "").slice(-12)}` });
  const [s] = await db.select().from(session).where(eq(session.userId, user.id));
  expect([s.id, s.activeOrganizationId]).toEqual([expect.stringMatching(UUID_V7), ws.id]);
});
it("magic link and password reset go through the messenger", async () => {
  const email = fresh("ml");
  await post(auth, "/sign-in/magic-link", { email, callbackURL: "http://web.test/" });
  expect(lastMail(email)).toMatchObject({ template: "magic-link", tags: { url: expect.stringMatching(/^http:\/\/api\.test\/auth\/magic-link\/verify\?token=/) } });
  await otpSignIn(auth, email);
  await post(auth, "/request-password-reset", { email, redirectTo: "http://web.test/reset" });
  expect(lastMail(email)).toMatchObject({ template: "reset-password", tags: { url: expect.stringContaining("/auth/reset-password/") } });
});
it("email OTP also verifies an address and resets a password", async () => {
  // spec 6: "Email OTP for sign-in, verification and password reset"; the test above covers only sign-in
  const creds = { email: fresh("ov"), password: "correct horse battery" };
  await post(auth, "/sign-up/email", { ...creds, name: "Vee" });
  expect((await post(auth, "/sign-in/email", creds)).status).toBe(403);                      // not verified yet
  await post(auth, "/email-otp/send-verification-otp", { email: creds.email, type: "email-verification" });
  expect(lastMail(creds.email)).toMatchObject({ template: "email-otp", tags: { purpose: "email-verification", code: expect.stringMatching(/^\d{6}$/) } });
  expect((await post(auth, "/email-otp/verify-email", { email: creds.email, otp: lastMail(creds.email).tags.code })).status).toBe(200);
  expect((await post(auth, "/sign-in/email", creds)).status).toBe(200);                      // verified by the code; no link was opened

  await post(auth, "/email-otp/send-verification-otp", { email: creds.email, type: "forget-password" });
  expect(lastMail(creds.email)).toMatchObject({ template: "email-otp", tags: { purpose: "forget-password" } });
  const next = "another correct horse";
  const reset = await post(auth, "/email-otp/reset-password", { email: creds.email, otp: lastMail(creds.email).tags.code, password: next });
  expect(reset.status).toBe(200);
  expect((await post(auth, "/sign-in/email", creds)).status).toBe(401);                      // the old password no longer works
  expect((await post(auth, "/sign-in/email", { ...creds, password: next })).status).toBe(200);
});
it("cookies cross subdomains only with COOKIE_DOMAIN and single-host off", async () => {
  const cookieOf = async (extra: object) => (await otpSignIn(createAuth({ ...env, ...extra }, { db }), fresh("ck"))).headers.get("set-cookie") ?? "";
  expect(await cookieOf({})).not.toMatch(/domain=/i);
  expect(await cookieOf({ COOKIE_DOMAIN: ".quincejam.com" })).toMatch(/domain=\.?quincejam\.com/i);
  expect(await cookieOf({ COOKIE_DOMAIN: ".quincejam.com", QJ_SINGLE_HOST: "true" })).not.toMatch(/domain=/i);
});
it("pins the options the spec fixes", () => {
  const o = createAuth({ ...env, TRUSTED_ORIGINS: "https://a.example, https://b.example" }, { db }).options;
  expect([o.baseURL, o.basePath]).toEqual(["http://api.test/auth", "/auth"]);
  expect(o.session?.cookieCache).toEqual({ enabled: true, maxAge: 300 });
  expect(o.trustedOrigins).toEqual(["http://web.test", "https://a.example", "https://b.example"]);
  expect(o.emailAndPassword).toMatchObject({ enabled: true, requireEmailVerification: true });
  expect([o.rateLimit?.enabled, createAuth({ ...env, QJ_ENV: "production" }, { db }).options.rateLimit?.enabled]).toEqual([false, true]);
});
it("hands messenger sends to waitUntil when one is given", async () => {
  const waitUntil = vi.fn((p: Promise<unknown>) => void p);
  const email = fresh("wu");
  await post(createAuth(env, { db, waitUntil }), "/email-otp/send-verification-otp", { email, type: "sign-in" });
  expect(waitUntil).toHaveBeenCalled();
  await Promise.all(waitUntil.mock.calls.map(([p]) => p));
  expect(lastMail(email).template).toBe("email-otp");
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm db:up && pnpm --filter @quincejam/auth exec vitest run src/create-auth.test.ts`
Expected: FAIL, `createAuth` is not exported from `./index`.

- [ ] **Step 3: Implement `createAuth` with these options (names checked against the Better Auth 1.7 docs and index 5.3)**

```ts
betterAuth({
  secret: env.BETTER_AUTH_SECRET,
  baseURL: `${env.PUBLIC_API_URL}/auth`,
  basePath: "/auth",
  trustedOrigins: [env.PUBLIC_WEB_URL, ...splitCsv(env.TRUSTED_ORIGINS)],
  database: drizzleAdapter(db, { provider: "pg", schema: authSchema, transaction: true }),   // db = opts.db ?? createDb(env, "nocache").db
  advanced: {
    database: { generateId: () => uuidv7() },
    crossSubDomainCookies: crossDomain ? { enabled: true, domain: env.COOKIE_DOMAIN } : { enabled: false },
  },
  session: { cookieCache: { enabled: true, maxAge: 300 } },
  rateLimit: { enabled: env.QJ_ENV !== "test" },   // Better Auth's own limiter stays on outside tests
  user: { additionalFields: { handle: { type: "string", required: false, unique: true, input: false } } },
  emailAndPassword: { enabled: true, requireEmailVerification: true, sendResetPassword },
  emailVerification: { sendOnSignUp: true, autoSignInAfterVerification: true, sendVerificationEmail },
  databaseHooks: { user: { create: { after } }, session: { create: { before } } },
  plugins: [emailOTP({ sendVerificationOTP }), magicLink({ sendMagicLink }), bearer(), openAPI()],
});
```

- `crossDomain` is `Boolean(env.COOKIE_DOMAIN) && env.QJ_SINGLE_HOST !== "true"`.
- Callbacks: `sendVerificationEmail({ user, url, token })` sends `verify-email` `{ url }`; `sendResetPassword({ user, url, token })` sends `reset-password` `{ url }`; `sendMagicLink({ email, url, token })` sends `magic-link` `{ url }`; `sendVerificationOTP({ email, otp, type })` sends `email-otp` `{ code: otp, purpose: type }` with secret `${email}:${otp}`. The others use `token` as the secret.
- `sendAuthMessage` sends on channel `email` with `idempotencyKey = "<template>:" + sha256Hex(secret)`, so the token itself never leaves the Worker as a key. With `waitUntil` it hands the send promise over and returns at once; without it the send is awaited.
- `user.create.after`: unless `user.isAnonymous`, `createPersonalWorkspace(db, user)`, which calls `createWorkspace` with name `"Personal"`, slug `"personal-" + <last 12 hex characters of the id without dashes>`, metadata `{ personal: true }`. `createWorkspace` inserts the `workspace` row and the owner `member` row (ids `uuidv7()`, `metadata` as a JSON string) in one transaction.
- `session.create.before`: returns `{ data: { ...session, activeOrganizationId: await firstWorkspaceId(db, session.userId) } }` (oldest membership, `null` when there is none).

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/auth exec vitest run src/create-auth.test.ts`
Expected: PASS, 7 tests. The three OTP purposes are the `type` values of `/email-otp/send-verification-otp` in Better Auth 1.7 (`sign-in`, `email-verification`, `forget-password`). If 1.7.32 refuses `forget-password` on that route, request the code with `POST /auth/email-otp/request-password-reset` `{ email }` instead, add that route to the Email OTP row of contract 6.2, and keep the rest of the test as written.

- [ ] **Step 5: Commit**

```bash
git add packages/auth
git commit -m "feat(auth): Better Auth factory with password, OTP, magic link and personal workspaces"
```

---

### Task 7: workspaces plugin, anonymous linking, passkeys, social, client

**Files:**
- Create: `packages/auth/src/link-anonymous.ts`, `src/passkey-user.ts`, `src/client.ts`
- Modify: `packages/auth/src/create-auth.ts`, `src/testing.ts` (add `signInTestUser`)
- Test: `packages/auth/src/plugins.test.ts`

**Interfaces:**
- Consumes: Task 6 `test-setup.ts`; `boards`, `boardAcl`, `shareLinks`, `usageEvents`, `user`, `passkey`, `member` tables; `makeUser`, `makeWorkspace`, `makeBoard` (`@quincejam/db/testing`); `recordUsage`.
- Produces:

```ts
export function linkAnonymousUser(db: Db, anonymousUserId: string, newUserId: string): Promise<void>;
export function resolvePasskeyUser(db: Db, context: string | null | undefined): Promise<{ id: string; name: string }>;
export function passkeyOptions(env: AuthEnv, db: Db): { rpID: string; rpName: "QuinceJam"; origin: string; registration: { requireSession: false; resolveUser(args: { context?: string | null }): Promise<{ id: string; name: string }> } };
export function createQjAuthClient(apiUrl: string): ReturnType<typeof createAuthClient>;   // ./client
export function signInTestUser(                                                              // ./testing
  app: { request(input: string, init?: RequestInit, env?: unknown): Response | Promise<Response> },
  env: { PUBLIC_API_URL: string },
  opts?: { email?: string },
): Promise<{ userId: string; headers: Headers }>;
```

- [ ] **Step 1: Write the failing test**

```ts
it("anonymous guests are real users who cannot create workspaces", async () => {
  const res = await post(auth, "/sign-in/anonymous", {});
  const { user: guest } = (await res.json()) as { user: { id: string } };
  expect((await db.select().from(user).where(eq(user.id, guest.id)))[0].isAnonymous).toBe(true);
  expect(await db.select().from(member).where(eq(member.userId, guest.id))).toEqual([]);
  expect((await post(auth, "/organization/create", { name: "X", slug: `x-${uuidv7()}` }, { cookie: cookiesOf(res) })).status).toBe(403);
});
it("linking re-points boards, ACL rows and usage to the real user", async () => {
  const email = fresh("link");
  const { user: real } = (await (await otpSignIn(auth, email)).json()) as { user: { id: string } };
  const anonRes = await post(auth, "/sign-in/anonymous", {});
  const { user: guest } = (await anonRes.json()) as { user: { id: string } };
  const owner = await makeUser(db);
  const ws = await makeWorkspace(db, { ownerId: owner.id });
  const b1 = await makeBoard(db, { workspaceId: ws.id, createdBy: guest.id });
  const b2 = await makeBoard(db, { workspaceId: ws.id, createdBy: owner.id });
  const acl = (boardId: string, principalId: string, role: "editor" | "viewer") => ({ boardId, principalType: "user" as const, principalId, role, grantedBy: owner.id });
  await db.insert(boardAcl).values([acl(b1.id, guest.id, "editor"), acl(b2.id, guest.id, "editor"), acl(b2.id, real.id, "viewer")]);
  const key = uuidv7();
  await recordUsage(db, { workspaceId: ws.id, featureKey: "board.session", qty: 1, idempotencyKey: key, userId: guest.id });

  await otpSignIn(auth, email, { cookie: cookiesOf(anonRes) });   // sign in as the real user from the guest session

  expect((await db.select().from(boards).where(eq(boards.id, b1.id)))[0].createdBy).toBe(real.id);
  expect(await db.select().from(boardAcl).where(eq(boardAcl.principalId, guest.id))).toEqual([]);
  const mine = await db.select().from(boardAcl).where(eq(boardAcl.principalId, real.id));
  expect(mine.map((r) => [r.boardId, r.role]).sort()).toEqual([[b1.id, "editor"], [b2.id, "editor"]].sort());   // the higher role wins a conflict
  expect((await db.select().from(usageEvents).where(eq(usageEvents.idempotencyKey, key)))[0].userId).toBe(real.id);
  expect(await db.select().from(user).where(eq(user.id, guest.id))).toEqual([]);
});
it("invitations expire after 48 hours and go out as workspace-invite", async () => {
  const res = await otpSignIn(auth, fresh("inv"));
  const { user: inviter } = (await res.json()) as { user: { id: string; name: string; email: string } };
  const [m] = await db.select().from(member).where(eq(member.userId, inviter.id));
  const invitee = fresh("guest");
  const invited = await post(auth, "/organization/invite-member", { email: invitee, role: "member", organizationId: m.workspaceId }, { cookie: cookiesOf(res) });
  const inv = (await invited.json()) as { id: string; expiresAt: string };
  expect(Math.abs(new Date(inv.expiresAt).getTime() - Date.now() - 172_800_000)).toBeLessThan(60_000);
  expect(lastMail(invitee)).toEqual({
    template: "workspace-invite", channel: "email", to: invitee, idempotencyKey: `workspace-invite:${inv.id}`,
    tags: { url: `http://web.test/invite/${inv.id}`, workspace_name: "Personal", inviter_name: inviter.name || inviter.email },
  });
});
it("social sign-in exists only with both the id and the secret", async () => {
  const providers = (extra: object) => Object.keys(createAuth({ ...env, ...extra }, { db }).options.socialProviders ?? {});
  expect([providers({}), providers({ GOOGLE_CLIENT_ID: "id" })]).toEqual([[], []]);
  const both = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s", GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" };
  expect(providers(both)).toEqual(["google", "github"]);
  const res = await post(createAuth({ ...env, ...both }, { db }), "/sign-in/social", { provider: "google", callbackURL: "http://web.test/" });
  expect(((await res.json()) as { url: string }).url).toMatch(/^https:\/\/accounts\.google\.com\//);
});
it("a passkey can be the first credential, and a used handle cannot add a second one", async () => {
  expect(passkeyOptions(env, db)).toMatchObject({ rpID: "web.test", rpName: "QuinceJam", origin: "http://web.test", registration: { requireSession: false } });
  const handle = crypto.randomUUID();
  const first = await resolvePasskeyUser(db, handle);
  expect(await resolvePasskeyUser(db, handle)).toEqual(first);   // a repeated options call (a cancelled ceremony retried) resolves the same user
  const [row] = await db.select().from(user).where(eq(user.id, first.id));
  expect(row).toMatchObject({ id: expect.stringMatching(UUID_V7), email: `pk-${handle}@passkey.invalid`, emailVerified: true, isAnonymous: false });
  expect(await db.select().from(member).where(eq(member.userId, first.id))).toHaveLength(1);
  await db.insert(passkey).values({ id: uuidv7(), userId: first.id, publicKey: "pk", credentialID: uuidv7(), counter: 0, deviceType: "singleDevice", backedUp: false, createdAt: new Date() });
  for (const bad of [handle, null, undefined, "", "someone@example.test"]) await expect(resolvePasskeyUser(db, bad)).rejects.toThrow();
});
it("the browser client targets <api>/auth", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(null));
  await createQjAuthClient("http://api.test").getSession();
  expect(String(fetchSpy.mock.calls[0][0])).toMatch(/^http:\/\/api\.test\/auth\/get-session/);
  fetchSpy.mockRestore();
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/auth exec vitest run src/plugins.test.ts`
Expected: FAIL, cannot resolve `./link-anonymous`.

- [ ] **Step 3: Implement**

Add to the `plugins` array of `createAuth`:

```ts
organization({
  schema: { organization: { modelName: "workspace" }, member: { fields: { organizationId: "workspaceId" } }, invitation: { fields: { organizationId: "workspaceId" } } },
  creatorRole: "owner",
  allowUserToCreateOrganization: (user) => !user.isAnonymous,
  invitationExpiresIn: 172_800,
  sendInvitationEmail,
}),
anonymous({ onLinkAccount: ({ anonymousUser, newUser }) => linkAnonymousUser(db, anonymousUser.user.id, newUser.user.id) }),
passkey(passkeyOptions(env, db)),
```

and `socialProviders`: `google` only when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are both set, then `github` likewise, each `{ clientId, clientSecret }`.

- `sendInvitationEmail(data)`: template `workspace-invite` to `data.email`, tags `{ url: PUBLIC_WEB_URL + "/invite/" + data.id, workspace_name: data.organization.name, inviter_name: data.inviter.user.name || data.inviter.user.email }`, `idempotencyKey: "workspace-invite:" + data.id` (the invitation id itself, not a hash), through `getMessenger(env)` with the same `waitUntil` rule as `sendAuthMessage`.
- `linkAnonymousUser`, one transaction: update `boards.created_by`, `board_acl.granted_by`, `share_links.created_by`, `usage_events.user_id` from the anonymous id to the new id. For `board_acl` rows whose principal is the anonymous user: when the new user already has a row for that board, keep one row with the higher role (rank viewer 1, commenter 2, editor 3, owner 4) and delete the other; otherwise update `principal_id`.
- `resolvePasskeyUser`: `context` must be a UUID (the browser generates it with `crypto.randomUUID()` and passes it as `context` to the passkey registration options call), else throw `new APIError("BAD_REQUEST")` from `better-auth/api`. The user is the one with the placeholder address `pk-<context>@passkey.invalid`: if it exists and already has a `passkey` row, throw (a leaked handle must not add a credential); if it exists without one, return it; otherwise insert `{ id: uuidv7(), name: "Passkey user", email, emailVerified: true, isAnonymous: false }`, call `createPersonalWorkspace`, and return `{ id, name }`. The insert bypasses Better Auth's user hook, which is why the workspace is created here.
- `passkeyOptions`: `rpID` is the hostname of `PUBLIC_WEB_URL`, `origin` is `PUBLIC_WEB_URL`, `resolveUser: ({ context }) => resolvePasskeyUser(db, context)`. Checked in `@better-auth/passkey` 1.7.32 (types and `dist/index.mjs`): `resolveUser` receives `{ ctx: GenericEndpointContext; context?: string | null }` and returns `{ id: string; name: string; displayName?: string }`; `context` is the query parameter `context` of `GET /auth/passkey/generate-register-options` (`passkeyClient` sends it when `addPasskey({ context })` is given one); the plugin calls `resolveUser` once, in that options call, and only when the request has no session. `POST /auth/passkey/verify-registration` does not call it again: it reads the user id from the signed challenge the options call stored, and passes the same `context` to `registration.afterVerification`.
- `createQjAuthClient`: `createAuthClient({ baseURL: apiUrl + "/auth", plugins: [organizationClient(), magicLinkClient(), emailOTPClient(), anonymousClient(), passkeyClient()] })`; `createAuthClient` from `better-auth/client`, the first four plugins from `better-auth/client/plugins`, `passkeyClient` from `@better-auth/passkey/client`.
- `signInTestUser`: email defaults to `user-<uuidv7>@example.test`; POST `${env.PUBLIC_API_URL}/auth/email-otp/send-verification-otp` `{ email, type: "sign-in" }`, read `tags.code` of the last `getTestOutbox()` entry for that address, POST `/auth/sign-in/email-otp` `{ email, otp }`; returns `userId` from the JSON `user.id` and headers `Authorization: Bearer <set-auth-token response header>` plus `Content-Type: application/json`. It passes `env` as the third argument of every `app.request` call. Task 8 exercises it.

- [ ] **Step 4: Run the package**

Run: `pnpm --filter @quincejam/auth exec vitest run`
Expected: PASS, 21 tests in 4 files.

- [ ] **Step 5: Commit**

```bash
git add packages/auth
git commit -m "feat(auth): workspaces, anonymous linking, passkey-first users, social sign-in, client"
```

---

### Task 8: api skeleton, test harness, errors, CORS, `/auth`, `/healthz`

**Files:**
- Create: `packages/protocol/src/testing.ts`; `apps/api/src/{env,app-env,app,index}.ts`; `apps/api/src/middleware/{index,context,errors}.ts`; `apps/api/src/lib/{describe,http}.ts`; `apps/api/src/routes/{health,auth}.ts`; `apps/api/vitest.config.ts`; `apps/api/test/{entry.ts,env.d.ts,helpers.ts}`
- Modify: `apps/api/package.json` (dependencies `hono`, `hono-openapi`, `zod`, `uuidv7`, `drizzle-orm`, the six workspace packages of index 3.1; scripts `test`, `check`, `lint`, `build`)
- Test: `apps/api/test/app.test.ts`

**Interfaces:**
- Consumes: `requestId`, `healthz`, `metric`, `withSentry` (`@quincejam/log`); `createDb`; `createAuth`, `signInTestUser`; `getBlobs`; `toErrorBody`, `QjError`; `makeMessage`; `resolveEntitlements`.
- Produces:

```ts
// apps/api/src: ApiEnv (index 4.4), AppEnv and createApp() (index 5.13)
// middleware/context.ts
export function context(): MiddlewareHandler<AppEnv>;                     // sets c.var.db and c.var.auth
export function defer(c: Context<AppEnv>, work: Promise<unknown>): void;  // runs past the response; awaited inline without an ExecutionContext
// middleware/errors.ts
export function onError(err: Error, c: Context): Response;
export function notFound(c: Context): Response;
export function validate(target: "json" | "query" | "param", schema: z.ZodType): MiddlewareHandler;   // typed like validator() from hono-openapi
// lib/describe.ts
export function op(meta: {
  operationId: string; tag: string;
  ok: { status: 200 | 201; schema: z.ZodType } | { status: 204 };
  errors?: number[];                               // default [400, 401, 403, 404, 429], each documented with ErrorBodySchema
  mcp?: { tool: string; readOnly: boolean };       // emitted as "x-mcp"
  public?: boolean;                                // true: security: []
  hide?: boolean;
}): MiddlewareHandler;
// lib/http.ts
export function clientIp(c: Context): string;      // CF-Connecting-IP, else the first X-Forwarded-For entry, else "unknown"
export function externalAuthUrl(requestUrl: string, publicApiUrl: string): string;
export function versionOf(env: ApiEnv): string;    // env.VERSION?.id ?? env.QJ_VERSION ?? "dev"
// packages/protocol/src/testing.ts
export class FakeBoardRoom extends DurableObject implements BoardRoomRpc {}
export class FakeWorkspaceMeter extends DurableObject implements WorkspaceMeterRpc {}
export class FakeSignaling extends DurableObject implements SignalingRpc {}
export function setFakeMeter(behaviour: { limits?: Partial<Record<FeatureKey, number | null>>; entitlements?: Entitlements }): void;   // {} restores the defaults
export function setFakeSignaling(info: Partial<SignalingInfo>): void;
export function getFakeCalls(): { kind: "board" | "meter" | "signaling"; method: string; args: unknown[] }[];
export function resetFakes(): void;
// apps/api/test/helpers.ts
export const UUID_V7: RegExp;
export const sent: { events: EventsMessage[]; webhooks: WebhooksMessage[] };
export const rl: { auth: string[]; free: string[]; pro: string[]; deny: Set<"auth" | "free" | "pro"> };
export type Res = { status: number; json: any; text: string; headers: Headers };   // json is undefined for an empty or non-JSON body
export function testEnv(overrides?: Partial<ApiEnv>): ApiEnv;
export function call(method: string, path: string, opts?: { body?: unknown; headers?: HeadersInit; env?: Partial<ApiEnv> }): Promise<Res>;
export const api: {
  get(path: string, headers?: HeadersInit, env?: Partial<ApiEnv>): Promise<Res>;       // del has the same shape
  post(path: string, body?: unknown, headers?: HeadersInit, env?: Partial<ApiEnv>): Promise<Res>;   // put and patch too
};
export function signIn(email?: string): Promise<{ userId: string; workspaceId: string; email: string; headers: Record<string, string> }>;
export function testDb(): Db;                 // createDb(env, "nocache").db
export function audits(): string[];           // actions of the audit.record messages sent so far
export function reset(): void;                // empties sent and rl, resetFakes(), resetTestOutbox()
```

- [ ] **Step 1: Write the harness and the failing test**

`apps/api/vitest.config.ts`:

```ts
import { workersProject } from "@quincejam/config/vitest/workers";

export default workersProject({
  wranglerConfigPath: "./wrangler.jsonc",
  main: "./test/entry.ts",
  database: true,
  miniflare: {
    durableObjects: { BOARD_ROOM: "FakeBoardRoom", WORKSPACE_METER: "FakeWorkspaceMeter", SIGNALING: "FakeSignaling" },
    bindings: {
      QJ_ENV: "test", MESSENGER_DRIVER: "test", QJ_AI_DRIVER: "none", QJ_RUNTIME: "cloudflare", QJ_OUTBOX: "1",
      INTERNAL_TOKEN: "test-internal-token",
      PUBLIC_API_URL: "http://api.test", PUBLIC_WEB_URL: "http://web.test", PUBLIC_RT_URL: "http://rt.test",
      BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef",
      TICKET_SECRET: "test-ticket-secret-0123456789abcdef0123456789abcd",
    },
  },
});
```

`test/entry.ts`: `export { default } from "../src/index"; export { FakeBoardRoom, FakeWorkspaceMeter, FakeSignaling } from "@quincejam/protocol/testing";`. `test/env.d.ts`: the `Cloudflare.Env extends ApiEnv` declaration of index 4.1.

`test/helpers.ts`: `call` requests `http://api.test${path}` with default headers `CF-Connecting-IP: 203.0.113.9` and `User-Agent: vitest` (plus `Content-Type: application/json` and a JSON body when `body` is given) through `createApp().request(url, init, testEnv(opts.env), ctx)` with `ctx = createExecutionContext()`, awaits `waitOnExecutionContext(ctx)`, and reads the body once into `text` and `json`. `testEnv` starts from `env` of `cloudflare:workers`, replaces `EVENTS` and `WEBHOOKS` with `{ send(m), sendBatch(ms) }` objects that push the message bodies to `sent`, and replaces `RL_AUTH`, `RL_API_FREE`, `RL_API_PRO` with `{ limit({ key }) }` objects that push the key to `rl.auth`, `rl.free`, `rl.pro` and resolve `{ success: !rl.deny.has(name) }`; `overrides` are spread last. `signIn` runs `signInTestUser(createApp(), testEnv(), { email })`, turns the headers into a plain object, and reads the personal workspace id from the `member` table. The `Res.json` field carries one `biome-ignore lint/suspicious/noExplicitAny` comment.

`apps/api/test/app.test.ts`:

```ts
beforeEach(() => reset());

it("healthz is shallow by default, deep on request, 503 when a check fails", async () => {
  const shallow = await api.get("/healthz");
  expect(shallow.json).toMatchObject({ version: expect.any(String), runtime: "cloudflare" });
  expect(Object.keys(shallow.json.checks).sort()).toEqual(["blobs", "postgres", "queue"]);
  const deep = await api.get("/healthz?deep=1", {}, { EVENTS: env.EVENTS });   // the real queue producer
  expect([deep.status, deep.json.checks]).toEqual([200, { postgres: "ok", blobs: "ok", queue: "ok" }]);
  const broken = await api.get("/healthz?deep=1", {}, { BLOB_DRIVER: "s3", EVENTS: env.EVENTS });
  expect([broken.status, broken.json.checks.blobs]).toEqual([503, "fail"]);
});
it("errors use the standard body", async () => {
  const missing = await api.get("/v1/nope");
  expect([missing.status, missing.json]).toEqual([404, { code: "NOT_FOUND", message: "Not found" }]);
  const app = new Hono().onError(onError)
    .get("/boom", () => { throw new Error("secret detail"); })
    .get("/taken", () => { throw new QjError("CONFLICT", "taken"); })
    .get("/quota", () => { throw new EntitlementExceededError("webhooks.max", 2, 2); })
    .post("/v", validate("json", z.object({ title: z.string() })), (c) => c.json({ ok: true }));
  const get = async (path: string) => { const r = await app.request(path); return [r.status, await r.json()]; };
  const post = async (body: string) => {
    const r = await app.request("/v", { method: "POST", headers: { "content-type": "application/json" }, body });
    return [r.status, (await r.json()) as { code: string; details?: { issues: { path: unknown[] }[] } }] as const;
  };
  expect(await get("/boom")).toEqual([500, { code: "INTERNAL", message: "Internal error" }]);
  expect(await get("/taken")).toEqual([409, { code: "CONFLICT", message: "taken" }]);
  expect(await get("/quota")).toEqual([429, { code: "ENTITLEMENT_EXCEEDED", message: expect.any(String), feature_key: "webhooks.max", current: 2, limit: 2 }]);
  const [status, invalid] = await post(JSON.stringify({ title: 1 }));
  expect([status, invalid.code, invalid.details?.issues[0].path]).toEqual([400, "VALIDATION_FAILED", ["title"]]);
  expect((await post("{"))[1].code).toBe("BAD_REQUEST");
});
it("echoes the request id and refuses bodies over 1 MiB", async () => {
  expect((await api.get("/healthz", { "X-QJ-Request-Id": "req-1" })).headers.get("X-QJ-Request-Id")).toBe("req-1");
  const big = await call("POST", "/v1/boards", { headers: { "content-type": "application/json", "content-length": "1048577" }, body: {} });
  expect([big.status, big.json.code]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
});
it("answers CORS for trusted origins only", async () => {
  const preflight = (origin: string) => call("OPTIONS", "/v1/boards", {
    headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-qj-share-token" },
  });
  const ok = await preflight("http://web.test");
  expect([ok.headers.get("access-control-allow-origin"), ok.headers.get("access-control-allow-credentials")]).toEqual(["http://web.test", "true"]);
  expect(ok.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("x-qj-share-token");
  expect((await preflight("https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
  expect((await api.get("/healthz", { origin: "http://web.test" })).headers.get("access-control-expose-headers")?.toLowerCase()).toContain("set-auth-token");
});
it("serves Better Auth under /auth behind any front-door prefix", async () => {
  expect((await api.get("/auth/get-session")).status).toBe(200);
  expect((await api.get("/auth/get-session", {}, { PUBLIC_API_URL: "http://localhost:5173/api" })).status).toBe(200);
  expect(externalAuthUrl("http://internal/auth/get-session?x=1", "http://localhost:5173/api")).toBe("http://localhost:5173/api/auth/get-session?x=1");
  const u = await signIn();
  expect([u.userId, u.workspaceId, u.headers.authorization]).toEqual([expect.stringMatching(UUID_V7), expect.stringMatching(UUID_V7), expect.stringMatching(/^Bearer .+/)]);
  expect((await api.get("/auth/get-session", u.headers)).json.user.id).toBe(u.userId);
});
it("emits hyperdrive_ms only for requests that opened a client", async () => {
  const writeDataPoint = vi.fn();
  const METRICS = { writeDataPoint } as unknown as AnalyticsEngineDataset;
  await api.get("/healthz", {}, { METRICS });
  expect(writeDataPoint).not.toHaveBeenCalled();
  await api.get("/auth/get-session", {}, { METRICS });
  expect(writeDataPoint.mock.calls).toMatchObject([[{ indexes: ["hyperdrive_ms"] }]]);
});
it("fake meter enforces free-plan defaults and can be steered", async () => {
  const meter = workspaceMeterStub(env.WORKSPACE_METER, "w1");
  const input = { workspaceId: "w1", feature: "boards.max_per_workspace" as const, delta: 1 };
  for (let i = 0; i < 3; i++) expect((await meter.check(input)).ok).toBe(true);
  expect(await meter.check(input)).toEqual({ ok: false, used: 3, limit: 3 });
  expect(await meter.check({ ...input, delta: -1 })).toEqual({ ok: true, used: 2, limit: 3 });
  setFakeMeter({ limits: { "boards.max_per_workspace": null } });
  expect(await meter.check({ ...input, delta: 5 })).toEqual({ ok: true, used: 7, limit: null });
  expect((await meter.getEntitlements({ workspaceId: "w1" }))["board.max_concurrent_editors"].limit).toBe(5);
  expect(getFakeCalls().filter((c) => c.kind === "meter" && c.method === "check")).toHaveLength(6);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/app.test.ts`
Expected: FAIL, cannot resolve `../src/app`.

- [ ] **Step 3: Implement**

- Catalog: nothing to append. Checked against the published `hono-openapi@1.7.0` manifest on 2026-12-25: its only peer is `hono` (`^4.11.2 || ^5.0.0`, already in the catalog); `@hono/standard-validator`, `@standard-community/standard-json`, `@standard-community/standard-openapi`, `@standard-schema/spec` and `openapi-types` are its regular dependencies and install with it; for zod 4 schemas the JSON Schema comes from zod itself (`zod/v4/core` `toJSONSchema`), so the optional peers `zod-to-json-schema` and `zod-openapi` (zod 3 only) are not installed. Confirm with `pnpm info hono-openapi@1.7.0 peerDependencies`, which must print only `hono`; if it prints anything else, stop and report instead of adding a package.
- `env.ts`: `ApiEnv` exactly as index 4.4. `app-env.ts`: `AppEnv` exactly as index 5.13. `index.ts`: `const app = createApp(); export default withSentry({ fetch: (req, env, ctx) => app.fetch(req, env, ctx) });`.
- `createApp()` registers in this order: `requestId("api")`; `onError`, `notFound`; `cors` from `hono/cors` (an origin is allowed when it equals `PUBLIC_WEB_URL` or an entry of `TRUSTED_ORIGINS`; `credentials: true`; `allowHeaders` `Content-Type`, `Authorization`, `X-QJ-Request-Id`, `X-QJ-Share-Token`, `X-QJ-Share-Password`; `exposeHeaders` `set-auth-token`, `X-QJ-Request-Id`; `maxAge: 600`); `bodyLimit({ maxSize: 1_048_576, onError })` from `hono/body-limit` whose `onError` throws `QjError("PAYLOAD_TOO_LARGE")`; `GET /healthz`; `context()`; `ALL /auth/*`. Later tasks add routes after `context()` unless they say otherwise.
- `onError`: `isQjError` errors answer `toErrorBody`; a Hono `HTTPException` maps by status (400 `BAD_REQUEST`, 401 `UNAUTHENTICATED`, 403 `FORBIDDEN`, 404 `NOT_FOUND`, 413 `PAYLOAD_TOO_LARGE`, anything else `INTERNAL`) with the exception's message; everything else is logged through `c.var.log` when present and answered as `INTERNAL` with the generic message. `notFound` answers `QjError("NOT_FOUND", "Not found")`.
- `validate`: `validator(target, schema, hook)` from `hono-openapi`; on failure the hook throws `QjError("VALIDATION_FAILED", "Request validation failed", { details: { issues } })`, where `issues` is `result.error` when that is an array and `result.error.issues` otherwise.
- `context()`: `c.set("db", ...)` with a function that creates one `createDb(c.env, mode)` client per mode per request; `c.set("auth", createAuth(c.env, { db: c.var.db("nocache"), waitUntil: (p) => defer(c, p) }))`. `defer` collects promises per request in a `WeakMap<Request, Promise<unknown>[]>`. After `await next()`: `metric(c.env, "hyperdrive_ms", <ms since the middleware started>)`, then `finalize = Promise.allSettled(pending).then(() => close every client)`; with an `ExecutionContext` call `waitUntil(finalize)`, without one `await finalize` (reading `c.executionCtx` throws when there is none, so guard it).
- `/healthz`: `healthz(c.req.raw, c.env, checks)` with `postgres` (`select 1` on a `createDb(c.env, "nocache")` client closed afterwards), `blobs` (put, get, delete `blobKeys.health("api")` through `getBlobs`), `queue` (`EVENTS.send(makeMessage({ type: "health.ping", reqId }))`). Each check catches its own error and resolves `false`.
- `/auth/*`: `c.var.auth.handler(new Request(externalAuthUrl(c.req.url, c.env.PUBLIC_API_URL), c.req.raw))`. `externalAuthUrl` keeps the path and query of the request and replaces the origin with the origin plus path prefix of `publicApiUrl`.
- `packages/protocol/src/testing.ts` (the only protocol module that imports `cloudflare:workers`): all state is module-level, so tests and objects share it. Meter counters live in a `Map` keyed `<workspaceId>:<feature>`. Default entitlements are `resolveEntitlements({ plan: { id: "free", features: {} } })`. `check`: `limit` is `limits[feature]` when that key is present, else the entitlement's `limit`; when `limit !== null && used + delta > limit` return `{ ok: false, used, limit }`, else add `delta` (never below 0) and return `{ ok: true, used, limit }`. `getEntitlements` returns the current entitlements with `limits` applied. `invalidate` and `flush` (`{ flushed: 0 }`) only record. Meter `stats()` returns `{ workspaceId: null, planId: null, counters: [], entitlementsFetchedAt: null, alarmAt: null }`. `FakeBoardRoom`: `revoke` returns `{ closed: 0 }`; `stats` returns `{ boardId: null, workspaceId: null, sockets: 0, editors: 0, pendingBytes: 0, sizeBytes: 0, snapshotSeq: 0, snapshotKey: null, updateRows: 0, dbBytes: 0, engineLoaded: false }`; `exportAt` returns `{ key: "boards/fake/snap/0.loro", seq: 0, sizeBytes: 0 }`. `FakeSignaling.info` returns `{ open: false, hostUid: null, workspaceId: null, peers: 0 }` merged with `setFakeSignaling`. Every method pushes `{ kind, method, args }` (args without the trailing `meta`) to the call log; `resetFakes()` clears counters, behaviour, signaling info and the log.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/api exec vitest run test/app.test.ts`
Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api packages/protocol pnpm-workspace.yaml pnpm-lock.yaml
git commit -m "feat(api): app skeleton, error contract, CORS, auth mount, healthz and test harness"
```

---

### Task 9: principal, requireAuth, rate limits, MCP stub

**Files:**
- Create: `apps/api/src/middleware/{principal,require-auth,rate-limit}.ts`, `apps/api/src/mcp/index.ts`
- Modify: `apps/api/src/middleware/index.ts`, `apps/api/src/app.ts`, `apps/api/test/helpers.ts` (add `probe`, `guest`, `bearer`)
- Test: `apps/api/test/principal.test.ts`

**Interfaces:**
- Consumes: `parseApiKey`, `generateApiKey`, `sha256Hex`, `timingSafeEqual`, `verifySharePassword`, `hashSharePassword`, `API_SCOPES`, `type Principal`; `apiKeys`, `shareLinks`, `boards`; `makeApiKey`, `makeShareLink`, `makeBoard`; `workspaceMeterStub`; `SHARE_TOKEN_HEADER`, `SHARE_PASSWORD_HEADER`.
- Produces (index 5.13 plus one additive option, `allowShareLink`):

```ts
export function principal(): MiddlewareHandler<AppEnv>;
export function requireAuth(opts?: { scopes?: ApiScope[]; allowAnonymous?: boolean; allowShareLink?: boolean }): MiddlewareHandler<AppEnv>;
export function rateLimit(tier: "auth" | "api"): MiddlewareHandler<AppEnv>;
export function forgetTier(workspaceId: string): void;   // drops the cached api.rpm_tier of one workspace
export const mcpApp: Hono<AppEnv>;                        // apps/api/src/mcp/index.ts
// test/helpers.ts
export function probe(routes: (app: Hono<AppEnv>) => unknown): (path: string, opts?: { method?: string; body?: unknown; headers?: HeadersInit; env?: Partial<ApiEnv> }) => Promise<Res>;
export function guest(): Promise<Record<string, string>>;   // bearer headers of a fresh anonymous session (POST /auth/sign-in/anonymous with {})
export function bearer(token: string): Record<string, string>;   // { Authorization: "Bearer <token>", "Content-Type": "application/json" }
```

`probe` builds `new Hono<AppEnv>().onError(onError).use(requestId("api"), context(), principal())`, lets the callback add routes, and returns a caller with the same defaults as `call` (GET unless `method` is given).

- [ ] **Step 1: Write the failing test**

```ts
const who = probe((app) => app.get("/p", rateLimit("api"), (c) => c.json(c.var.principal)));
beforeEach(() => reset());

it("resolves a bearer session; no credentials is null", async () => {
  const u = await signIn();
  expect((await who("/p", { headers: u.headers })).json).toEqual({
    type: "user", userId: u.userId, workspaceId: u.workspaceId, anonymous: false, sessionId: expect.any(String),
    scopes: ["boards:read", "boards:write", "workspace:admin", "mcp"],
  });
  expect((await who("/p")).json).toBeNull();
  expect(rl.free).toEqual([`u:${u.userId}`, "ip:203.0.113.9"]);
});
it("resolves an API key and refuses tampered, expired, revoked and production test keys", async () => {
  const u = await signIn();
  const { row, key } = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId, scopes: ["boards:read"] });
  expect((await who("/p", { headers: bearer(key) })).json).toEqual({
    type: "api_key", userId: u.userId, workspaceId: u.workspaceId, anonymous: false, scopes: ["boards:read"], apiKeyId: row.id, apiKeyPrefix: row.prefix,
  });
  expect(rl.free).toEqual([`k:${row.prefix}`]);
  expect((await testDb().select().from(apiKeys).where(eq(apiKeys.id, row.id)))[0].lastUsedAt).toBeInstanceOf(Date);
  const tampered = `${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}`;
  expect((await who("/p", { headers: bearer(tampered) })).json.code).toBe("UNAUTHENTICATED");
  for (const dead of [{ expiresAt: new Date(Date.now() - 1000) }, { expiresAt: null, revokedAt: new Date() }]) {
    await testDb().update(apiKeys).set(dead).where(eq(apiKeys.id, row.id));
    expect((await who("/p", { headers: bearer(key) })).status).toBe(401);
  }
  const test = await generateApiKey("test");
  await testDb().insert(apiKeys).values({ id: uuidv7(), workspaceId: u.workspaceId, userId: u.userId, name: "t", prefix: test.prefix, keyHash: test.keyHash, scopes: ["mcp"] });
  expect((await who("/p", { headers: bearer(test.key) })).status).toBe(200);
  expect((await who("/p", { headers: bearer(test.key), env: { QJ_ENV: "production" } })).status).toBe(401);
});
it("resolves share-link tokens from the query or the header, with the link password", async () => {
  const u = await signIn();
  const board = await makeBoard(testDb(), { workspaceId: u.workspaceId, createdBy: u.userId });
  const { row, token } = await makeShareLink(testDb(), { boardId: board.id, createdBy: u.userId, role: "viewer" });
  const shareLink = { id: row.id, boardId: board.id, role: "viewer" };
  const anonymous = { type: "share_link", userId: null, workspaceId: u.workspaceId, anonymous: true, scopes: [], shareLink };
  expect((await who(`/p?share=${token}`)).json).toEqual(anonymous);
  expect((await who("/p", { headers: { "X-QJ-Share-Token": token } })).json).toEqual(anonymous);
  expect((await who("/p", { headers: { ...u.headers, "X-QJ-Share-Token": token } })).json).toMatchObject({ type: "user", userId: u.userId, shareLink });
  expect((await who("/p", { headers: { "X-QJ-Share-Token": "A".repeat(43) } })).json.code).toBe("SHARE_LINK_INVALID");
  for (const dead of [{ revokedAt: new Date() }, { revokedAt: null, expiresAt: new Date(Date.now() - 1000) }, { expiresAt: null, maxUses: 1, useCount: 1 }]) {
    await testDb().update(shareLinks).set(dead).where(eq(shareLinks.id, row.id));
    expect((await who(`/p?share=${token}`)).status).toBe(401);
  }
  const locked = await makeShareLink(testDb(), { boardId: board.id, createdBy: u.userId, passwordHash: await hashSharePassword("open sesame") });
  const withPassword = (password?: string) => who("/p", { headers: { "X-QJ-Share-Token": locked.token, ...(password ? { "X-QJ-Share-Password": password } : {}) } });
  expect([(await withPassword()).json.code, (await withPassword("wrong one")).json.code]).toEqual(["SHARE_LINK_PASSWORD_REQUIRED", "SHARE_LINK_PASSWORD_REQUIRED"]);
  expect((await withPassword("open sesame")).json.type).toBe("share_link");
});
it("picks the limiter by api.rpm_tier, answers 429 when denied, and counts api.requests_per_day for keys only", async () => {
  const [u, pro] = [await signIn(), await signIn()];
  const { key } = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId });
  setFakeMeter({ limits: { "api.requests_per_day": 1 } });
  expect((await who("/p", { headers: bearer(key) })).status).toBe(200);
  const over = await who("/p", { headers: bearer(key) });
  expect([over.status, over.json]).toEqual([429, { code: "ENTITLEMENT_EXCEEDED", message: expect.any(String), feature_key: "api.requests_per_day", current: 1, limit: 1 }]);
  expect((await who("/p", { headers: u.headers })).status).toBe(200);   // sessions are not counted
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "pro", features: {} } }) });
  await who("/p", { headers: pro.headers });
  expect(rl.pro).toEqual([`u:${pro.userId}`]);
  rl.deny.add("pro");
  const denied = await who("/p", { headers: pro.headers });
  expect([denied.status, denied.json.code, denied.headers.get("Retry-After")]).toEqual([429, "RATE_LIMITED", "60"]);
});
it("limiter budgets match spec section 7 and /auth sits behind RL_AUTH", async () => {
  const budget = async (binding: RateLimit, key: string) => { let n = 0; while (n < 5000 && (await binding.limit({ key })).success) n++; return n; };
  expect([await budget(env.RL_AUTH, "ip:203.0.113.50"), await budget(env.RL_API_FREE, "t:free"), await budget(env.RL_API_PRO, "t:pro")]).toEqual([20, 300, 3000]);
  const real = (ip: string) => createApp().request("http://api.test/auth/get-session", { headers: { "CF-Connecting-IP": ip } }, env);   // real bindings
  expect([(await real("203.0.113.50")).status, (await real("203.0.113.51")).status]).toEqual([429, 200]);
  await api.get("/auth/get-session");
  expect(rl.auth).toEqual(["ip:203.0.113.9"]);
});
it("guards /mcp with the mcp scope and answers 501 until Plan 06", async () => {
  const u = await signIn();
  const read = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId, scopes: ["boards:read"] });
  const mcp = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId, scopes: ["mcp"] });
  const answer = async (headers?: HeadersInit) => { const r = await api.post("/mcp", {}, headers); return [r.status, r.json.code]; };
  expect(await answer()).toEqual([401, "UNAUTHENTICATED"]);
  expect(await answer(bearer(read.key))).toEqual([403, "FORBIDDEN"]);
  expect(await answer(await guest())).toEqual([403, "FORBIDDEN"]);
  expect(await answer(bearer(mcp.key))).toEqual([501, "NOT_IMPLEMENTED"]);
  expect(await answer(u.headers)).toEqual([501, "NOT_IMPLEMENTED"]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/principal.test.ts`
Expected: FAIL, `principal` is not exported from `../src/middleware`.

- [ ] **Step 3: Implement**

`principal()` resolves in this order and sets `c.var.principal` (or `null`):

1. An `Authorization: Bearer` value starting `qj_live_` or `qj_test_`: `parseApiKey`; reject `qj_test_` when `QJ_ENV === "production"`; load the `api_keys` row by `prefix` through `db("nocache")`; compare `sha256Hex(value)` with `key_hash` using `timingSafeEqual`; reject when `revoked_at` is set or `expires_at` is past. Every rejection is `QjError("UNAUTHENTICATED")`. On success `defer` this statement: `UPDATE api_keys SET last_used_at = now() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`.
2. Otherwise `c.var.auth.api.getSession({ headers })`, which covers cookies and bearer session tokens. A session whose user is neither `emailVerified` nor `isAnonymous` throws `QjError("EMAIL_NOT_VERIFIED")`. The principal is `{ type: "user", userId, workspaceId: session.activeOrganizationId ?? null, scopes: [...API_SCOPES], anonymous: user.isAnonymous === true, sessionId: session.id }`.
3. A share token from query `share` or header `X-QJ-Share-Token`: look up `share_links` by `sha256Hex(token)` joined to a board that is not deleted. Missing, revoked, expired, or `use_count >= max_uses` is `QjError("SHARE_LINK_INVALID")`. When `password_hash` is set, a missing or wrong `X-QJ-Share-Password` is `QjError("SHARE_LINK_PASSWORD_REQUIRED")`. With a principal from step 1 or 2, attach `shareLink: { id, boardId, role }` to it; without one the principal is `{ type: "share_link", userId: null, workspaceId: <the board's workspace>, scopes: [], anonymous: true, shareLink }`.

`requireAuth`: no principal is `UNAUTHENTICATED`; a `share_link` principal without `allowShareLink` is `UNAUTHENTICATED` with `details: { hint: "anonymous_sign_in" }`; an anonymous `user` principal without `allowAnonymous` is `FORBIDDEN`; an `api_key` principal missing any of `scopes` is `FORBIDDEN` with `details: { required: scopes }`.

`rateLimit("auth")`: `RL_AUTH.limit({ key: "ip:" + clientIp(c) })`. `rateLimit("api")`: the key is `k:<prefix>` for an API key, `u:<userId>` for a user, else `ip:<ip>` (also when `principal()` has not run); the binding is `RL_API_PRO` when the caller's `api.rpm_tier` value is `"pro"`, else `RL_API_FREE`. The tier comes from `workspaceMeterStub(c.env.WORKSPACE_METER, workspaceId).getEntitlements({ workspaceId, userId }, { reqId })` and is cached per isolate in a `Map` by workspace and user for 300 seconds; no workspace means `free`. A refused call throws `QjError("RATE_LIMITED")`, and `onError` adds `Retry-After: 60` for that code. For `api_key` principals it then calls `check({ workspaceId, feature: "api.requests_per_day", delta: 1, userId })` with the key's owner and throws `EntitlementExceededError("api.requests_per_day", used, limit)` when not ok.

`createApp()`: `rateLimit("auth")` on `/auth/*`, registered ahead of the `/auth/*` handler; `principal()` then `rateLimit("api")` on `/v1/*` and `/mcp/*`; `app.use("/mcp/*", requireAuth({ scopes: ["mcp"] }))` and `app.route("/mcp", mcpApp)`. `mcp/index.ts`: `export const mcpApp = new Hono<AppEnv>().all("*", () => { throw new QjError("NOT_IMPLEMENTED", "MCP arrives with Plan 06"); });`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/api exec vitest run test/principal.test.ts`
Expected: PASS, 6 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api
git commit -m "feat(api): principal resolution, scope checks, rate limit tiers and MCP stub"
```

---

### Task 10: requireEntitlement, audit and domain events, access rules

**Files:**
- Create: `apps/api/src/middleware/entitlement.ts`, `apps/api/src/lib/{access,events}.ts`
- Modify: `apps/api/src/middleware/index.ts`
- Test: `apps/api/test/entitlement.test.ts`

**Interfaces:**
- Consumes: `FEATURES`, `assertEntitlement`, `EntitlementExceededError`, `resolveEntitlements`; `workspaceMeterStub`; `makeMessage`; `member`, `boards`, `boardAcl`; `makeMember`, `makeBoard`, `makeUser`, `makeWorkspace`.
- Produces:

```ts
export function requireEntitlement(key: FeatureKey, opts?: { delta?: number }): MiddlewareHandler<AppEnv>;
export function releaseEntitlement(c: Context<AppEnv>, workspaceId: string, key: FeatureKey, delta?: number): Promise<void>;
export function entitlementsOf(c: Context<AppEnv>, workspaceId: string): Promise<Entitlements>;
// lib/access.ts
export type WorkspaceRole = "owner" | "admin" | "member";
export const ROLE_RANK: Record<TicketRole, number>;   // viewer 1, commenter 2, editor 3, owner 4
export function workspaceRole(db: DbOrTx, workspaceId: string, userId: string): Promise<WorkspaceRole | null>;
export function requireWorkspace(c: Context<AppEnv>, requested: string | undefined, min: WorkspaceRole): Promise<{ workspaceId: string; role: WorkspaceRole }>;
export type BoardRow = typeof boards.$inferSelect;
export function boardRole(db: DbOrTx, input: { board: BoardRow; userId: string | null; shareLink?: Principal["shareLink"] }): Promise<TicketRole | null>;
export function requireBoard(c: Context<AppEnv>, boardId: string, min: TicketRole): Promise<{ board: BoardRow; role: TicketRole }>;
// lib/events.ts
export function audit(c: Context<AppEnv>, input: { workspaceId: string; action: string; targetType: string; targetId: string; meta?: Record<string, unknown> }): void;
export function domainEvent(c: Context<AppEnv>, input: { workspaceId: string; eventType: WebhookEventType; data: Record<string, unknown> }): void;
```

- [ ] **Step 1: Write the failing test**

```ts
const send = probe((app) => app
  .post("/limit", requireAuth(), requireEntitlement("webhooks.max"), async (c) => {
    if ((await c.req.json<{ fail?: boolean }>()).fail) throw new QjError("CONFLICT");
    return c.json({ ok: true }, 201);
  })
  .post("/flag", requireAuth(), requireEntitlement("sharelinks.password"), (c) => c.json({ ok: true }))
  .post("/audit", requireAuth(), async (c) => {
    audit(c, { workspaceId: c.var.principal!.workspaceId!, action: "board.create", targetType: "board", targetId: "b1" });
    return c.body(null, 204);
  }));
const post = (path: string, body: unknown, headers: Record<string, string>) => send(path, { method: "POST", body, headers: { ...headers, "X-QJ-Request-Id": "req-1" } });
const deltas = () => getFakeCalls().filter((c) => c.method === "check").map((c) => (c.args[0] as { delta: number }).delta);
beforeEach(() => reset());

it("denies past the limit with the standard 429 body", async () => {
  const u = await signIn();
  expect([(await post("/limit", {}, u.headers)).status, (await post("/limit", {}, u.headers)).status]).toEqual([201, 201]);
  const res = await post("/limit", {}, u.headers);
  expect([res.status, res.json]).toEqual([429, { code: "ENTITLEMENT_EXCEEDED", message: expect.any(String), feature_key: "webhooks.max", current: 2, limit: 2 }]);
  expect(getFakeCalls().find((c) => c.method === "check")!.args[0]).toEqual({ workspaceId: u.workspaceId, feature: "webhooks.max", delta: 1, userId: u.userId });
});
it("gives the reservation back when the handler fails, and reserves nothing for a foreign workspace", async () => {
  const [u, other] = [await signIn(), await signIn()];
  expect((await post("/limit", { workspace_id: other.workspaceId }, u.headers)).status).toBe(404);
  expect(deltas()).toEqual([]);
  expect((await post("/limit", { fail: true }, u.headers)).status).toBe(409);
  expect(deltas()).toEqual([1, -1]);
  expect([(await post("/limit", {}, u.headers)).status, (await post("/limit", {}, u.headers)).status]).toEqual([201, 201]);
});
it("checks flags through the resolved entitlements", async () => {
  const u = await signIn();
  const denied = await post("/flag", {}, u.headers);   // free plan: sharelinks.password is false
  expect([denied.status, denied.json.feature_key]).toEqual([429, "sharelinks.password"]);
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "pro", features: {} } }) });
  expect((await post("/flag", {}, u.headers)).status).toBe(200);
});
it("audit sends one audit.record with actor, ip, user agent and request id", async () => {
  const u = await signIn();
  await post("/audit", {}, u.headers);
  expect(sent.events).toEqual([{
    id: expect.stringMatching(UUID_V7), v: 1, ts: expect.any(Number), reqId: "req-1", type: "audit.record",
    workspaceId: u.workspaceId, actorType: "user", actorId: u.userId, action: "board.create", targetType: "board", targetId: "b1",
    ip: "203.0.113.9", userAgent: "vitest", createdAt: expect.any(Number),
  }]);
});
it("board role is the highest of user ACL, workspace ACL, visibility and share link", async () => {
  const db = testDb();
  const [owner, mate, outsider] = [await makeUser(db), await makeUser(db), await makeUser(db)];
  const ws = await makeWorkspace(db, { ownerId: owner.id });
  await makeMember(db, { workspaceId: ws.id, userId: mate.id, role: "member" });
  const priv = await makeBoard(db, { workspaceId: ws.id, createdBy: owner.id, visibility: "private" });
  const open = await makeBoard(db, { workspaceId: ws.id, createdBy: owner.id, visibility: "workspace" });
  await db.insert(boardAcl).values([
    { boardId: priv.id, principalType: "user", principalId: owner.id, role: "owner", grantedBy: owner.id },
    { boardId: priv.id, principalType: "user", principalId: outsider.id, role: "commenter", grantedBy: owner.id },
    { boardId: open.id, principalType: "workspace", principalId: ws.id, role: "viewer", grantedBy: owner.id },
  ]);
  const link = (boardId: string, role: "editor" | "viewer") => ({ id: "l", boardId, role });
  const role = (board: typeof priv, userId: string | null, shareLink?: ReturnType<typeof link>) => boardRole(db, { board, userId, shareLink });
  expect(await role(priv, owner.id)).toBe("owner");
  expect(await role(priv, mate.id)).toBeNull();                               // private, no ACL entry
  expect(await role(priv, outsider.id)).toBe("commenter");                    // a user entry works without membership
  expect(await role(open, mate.id)).toBe("editor");                           // visibility workspace beats the workspace entry
  expect(await role(open, outsider.id)).toBeNull();                           // workspace entry and visibility are for members
  expect(await role(priv, outsider.id, link(priv.id, "editor"))).toBe("editor");
  expect(await role(priv, mate.id, link(open.id, "editor"))).toBeNull();      // a link for another board
  expect(await role(priv, null, link(priv.id, "viewer"))).toBe("viewer");
  expect([await workspaceRole(db, ws.id, owner.id), await workspaceRole(db, ws.id, mate.id), await workspaceRole(db, ws.id, outsider.id)]).toEqual(["owner", "member", null]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/entitlement.test.ts`
Expected: FAIL, `requireEntitlement` is not exported from `../src/middleware`.

- [ ] **Step 3: Implement**

- `requireEntitlement(key, { delta = 1 })`: resolve the workspace with `requireWorkspace(c, <workspace_id from the JSON body or the query>, "member")`. For a `limit` key whose `FEATURES[key].period` is not `none`: `check({ workspaceId, feature: key, delta, userId }, { reqId })`; not ok throws `EntitlementExceededError(key, used, limit)`; then run the rest of the chain, and when it throws or the response status is 400 or above call `releaseEntitlement` before rethrowing or returning. For every other key: `assertEntitlement(await entitlementsOf(c, workspaceId), key)`. Routes place `validate(...)` before `requireEntitlement`, so an invalid body reserves nothing.
- `releaseEntitlement`: `check` with `-delta` (default 1). It never throws, because its callers have already deleted the row or are answering with their own error: a call that fails is tried once more, and a second failure or an `ok: false` answer is logged with `log.error` (final review, finding 1 and 2). `entitlementsOf`: `getEntitlements({ workspaceId, userId }, { reqId })`.
- `requireWorkspace`: the id is `requested ?? principal.workspaceId`; none is `QjError("BAD_REQUEST", "workspace_id is required")`; an `api_key` principal may only name its own workspace; a caller who is not a member gets `NOT_FOUND`; a member below `min` (rank member 1, admin 2, owner 3) gets `FORBIDDEN`.
- `boardRole`: the maximum by `ROLE_RANK` of the `board_acl` user entry; for workspace members only, the `board_acl` workspace entry and `editor` when `visibility === "workspace"`; the share link's role when `shareLink.boardId === board.id`. `visibility = "link"` grants nothing by itself.
- `requireBoard`: load the board by id through `db("nocache")`; missing or `deleted_at` set is `NOT_FOUND`; for an `api_key` principal a board outside the key's workspace is `NOT_FOUND`; no role at all is `NOT_FOUND`; a role below `min` is `FORBIDDEN`.
- `audit`: `defer(c, c.env.EVENTS.send(makeMessage({ type: "audit.record", reqId, workspaceId, actorType, actorId, action, targetType, targetId, ip: clientIp(c), userAgent, meta, createdAt: Date.now() })))`, undefined fields left out; the actor is `user` and `userId`, `api_key` and `apiKeyId`, or `share_link` and `shareLink.id`. `domainEvent` sends the `domain.event` message of index 5.7 the same way. Both hand the send to `defer()` and catch its failure with `log.error("could not queue an event", ...)`: the caller has committed its row, so a failed send must not answer 500 or give the quota back (final review, finding 1).

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/api exec vitest run test/entitlement.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api
git commit -m "feat(api): entitlement middleware with release, audit events and access rules"
```

---

### Task 11: capabilities, me, workspaces

**Files:**
- Create: `apps/api/src/routes/{meta,workspaces}.ts`, `apps/api/src/lib/{dto,plan,slug}.ts`
- Modify: `apps/api/src/app.ts`
- Test: `apps/api/test/workspaces.test.ts`

**Interfaces:**
- Consumes: `createWorkspace` (`@quincejam/auth`), `selectPlanId`, `plans`, `subscriptions`, `workspace`, `member`, `user`; `getAI`, `getMessenger`; DTO schemas.
- Produces:

```ts
export function compact<T extends Record<string, unknown>>(value: T): T;   // lib/dto.ts: drops null and undefined keys, Dates become ISO strings
export function toWorkspace(row: typeof workspace.$inferSelect, role: WorkspaceRole, planId: PlanId): Workspace;
export function toEntitlementDto(e: Entitlement): EntitlementDto;
export function planIds(c: Context<AppEnv>, workspaceIds: string[]): Promise<Map<string, PlanId>>;   // lib/plan.ts
export function slugify(input: string, fallback: string): string;   // lib/slug.ts: lowercase, runs of non a-z0-9 become "-", trimmed, at most 48 characters
export function isUniqueViolation(e: unknown): boolean;              // Postgres code 23505 on the error or on its cause
```

| Route | Chain | Notes |
|---|---|---|
| GET `/v1/capabilities` `capabilitiesGet` | `rateLimit("api")` | public; mcp `capabilities_get` read-only; registered before `context()` |
| GET `/v1/me` `meGet` | `requireAuth({ allowAnonymous: true })` | mcp `whoami` read-only |
| GET `/v1/workspaces` `workspacesList` | `requireAuth()` | mcp `workspaces_list` read-only |
| POST `/v1/workspaces` `workspacesCreate` | `requireAuth()`, `validate("json", CreateWorkspaceRequestSchema)` | 201 |
| GET `/v1/workspaces/:workspaceId` `workspacesGet` | `requireAuth()` | member |
| PATCH `/v1/workspaces/:workspaceId` `workspacesUpdate` | `requireAuth({ scopes: ["workspace:admin"] })`, `validate("json", UpdateWorkspaceRequestSchema)` | admin |
| GET `/v1/workspaces/:workspaceId/members` `workspaceMembersList` | `requireAuth()` | member |
| GET `/v1/workspaces/:workspaceId/entitlements` `workspaceEntitlementsGet` | `requireAuth()` | member |

- [ ] **Step 1: Write the failing test**

```ts
beforeEach(() => reset());

it("capabilities is public and reports the runtime honestly", async () => {
  expect((await api.get("/v1/capabilities")).json).toEqual({
    runtime: "cloudflare", version: expect.any(String), api_url: "http://api.test", rt_url: "http://rt.test",
    ai: { enabled: false, driver: "none" },
    auth: { email_password: true, email_otp: true, magic_link: true, passkey: true, anonymous: true, google: false, github: false },
    messenger: { driver: "test" },
    realtime: { protocol_version: 1, codecs: ["loro-v1"], modes: ["hosted", "peer"] },
  });
  expect(rl.free).toEqual(["ip:203.0.113.9"]);
  const social = await api.get("/v1/capabilities", {}, { GOOGLE_CLIENT_ID: "i", GOOGLE_CLIENT_SECRET: "s" });
  expect([social.json.auth.google, social.json.auth.github]).toEqual([true, false]);
});
it("me returns the user, the principal and the workspaces, without null", async () => {
  const u = await signIn();
  const me = await api.get("/v1/me", u.headers);
  expect(me.text).not.toContain("null");
  expect(me.json).toEqual({
    user: { id: u.userId, name: expect.any(String), email: u.email, email_verified: true, is_anonymous: false },
    principal: { type: "user", workspace_id: u.workspaceId, scopes: ["boards:read", "boards:write", "workspace:admin", "mcp"] },
    workspaces: [{ id: u.workspaceId, name: "Personal", slug: expect.stringMatching(/^personal-[0-9a-f]{12}$/), role: "owner", plan_id: "free", created_at: expect.any(String) }],
  });
  const anon = await guest();
  expect((await api.get("/v1/me", anon)).json).toMatchObject({ user: { is_anonymous: true }, workspaces: [] });
  expect((await api.get("/v1/workspaces", anon)).status).toBe(403);
});
it("creates, reads and updates workspaces", async () => {
  const [u, other] = [await signIn(), await signIn()];
  const created = await api.post("/v1/workspaces", { name: "Acme Inc" }, u.headers);
  expect([created.status, created.json]).toMatchObject([201, { role: "owner", plan_id: "free", slug: expect.stringMatching(/^acme-inc-[0-9a-f]{6}$/) }]);
  const path = `/v1/workspaces/${created.json.id}`;
  expect((await api.post("/v1/workspaces", { name: "Dup", slug: created.json.slug }, u.headers)).status).toBe(409);
  expect((await api.get("/v1/workspaces", u.headers)).json.items).toHaveLength(2);
  expect((await api.get(path, other.headers)).status).toBe(404);
  await makeMember(testDb(), { workspaceId: created.json.id, userId: other.userId, role: "member" });
  expect((await api.patch(path, { name: "New" }, other.headers)).status).toBe(403);
  expect((await api.patch(path, { name: "New" }, u.headers)).json.name).toBe("New");
  const members = (await api.get(`${path}/members`, other.headers)).json.items as { user_id: string; role: string }[];
  expect(members.map((m) => [m.user_id, m.role]).sort()).toEqual([[u.userId, "owner"], [other.userId, "member"]].sort());
  expect(audits()).toEqual(["workspace.create", "workspace.update"]);
});
it("reports the plan and the resolved entitlements", async () => {
  const u = await signIn();
  const path = `/v1/workspaces/${u.workspaceId}/entitlements`;
  const free = (await api.get(path, u.headers)).json;
  expect(free.plan_id).toBe("free");
  expect(free.entitlements["boards.max_per_workspace"]).toEqual({ kind: "limit", limit: 3, used: 0, remaining: 3, enabled: true, source: "plan" });
  expect(free.entitlements["api.rpm_tier"]).toEqual({ kind: "enum", used: 0, enabled: true, value: "free", source: "plan" });
  const comped = await makeWorkspace(testDb(), { ownerId: u.userId, planId: "pro" });
  expect((await api.get(`/v1/workspaces/${comped.id}`, u.headers)).json.plan_id).toBe("pro");
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "selfhost", features: {} } }) });
  const selfhost = (await api.get(path, u.headers, { SELFHOST: "1" })).json;
  expect(selfhost.plan_id).toBe("selfhost");
  expect(selfhost.entitlements["boards.max_per_workspace"]).toEqual({ kind: "limit", used: 0, enabled: true, source: "plan" });   // unlimited: no limit, no remaining
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/workspaces.test.ts`
Expected: FAIL, 404 `NOT_FOUND` from `/v1/capabilities`.

- [ ] **Step 3: Implement**

- Capabilities: `auth.google` is true when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are both set, likewise `github`; the other five auth flags are `true`; `ai` from `getAI(env)`; `messenger.driver` from `getMessenger(env).driver`; `realtime` is `{ protocol_version: PROTOCOL_VERSION, codecs: [DOC_CODEC], modes: ["hosted", "peer"] }`; `version` is `versionOf(env)`.
- `planIds`: subscriptions of those workspaces through `db("nocache")`, the default plan (`plans.is_default`) through `db("cached")`, then `selectPlanId({ selfhost: env.SELFHOST === "1", selfhostPlan: env.SELFHOST_PLAN, subscription, defaultPlanId })` per workspace.
- `POST /v1/workspaces`: the slug is the given one, else `slugify(name, "workspace") + "-" + <6 random hex characters>`; `createWorkspace(db, { name, slug, ownerId })`; a unique violation is `QjError("CONFLICT", "slug is taken")`; audit `workspace.create`. `PATCH` updates `name`, `slug`, `logo` with the same conflict rule and audits `workspace.update`.
- The three reads call `requireWorkspace(c, workspaceId, "member")`. `me` for an `api_key` principal loads the user row by `userId`. `toEntitlementDto` is `compact({ kind, limit, used, remaining, enabled, value, source })`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/api exec vitest run test/workspaces.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api
git commit -m "feat(api): capabilities, me and workspace routes"
```

---

### Task 12: boards

**Files:**
- Create: `apps/api/src/routes/boards.ts`, `apps/api/src/lib/pagination.ts`
- Modify: `apps/api/src/app.ts`, `apps/api/src/lib/dto.ts`
- Test: `apps/api/test/boards.test.ts`

**Interfaces:**
- Consumes: `withWorkspace`, `boards`, `boardAcl`; Task 10 helpers; `DOC_CODEC`, `DOC_SCHEMA_VERSION`.
- Produces: `toBoard(row: BoardRow): Board`; `encodeCursor(parts: string[]): string` and `decodeCursor(cursor: string, length: number): string[]` (base64url of a JSON array; anything else is `QjError("BAD_REQUEST", "invalid cursor")`).

| Route | Chain | Notes |
|---|---|---|
| GET `/v1/boards` `boardsList` | `requireAuth({ scopes: ["boards:read"] })`, `validate("query", BoardListQuerySchema)` | mcp `boards_list` read-only |
| POST `/v1/boards` `boardsCreate` | `requireAuth({ scopes: ["boards:write"] })`, `validate("json", CreateBoardRequestSchema)`, `requireEntitlement("boards.max_per_workspace")` | 201; mcp `boards_create` |
| GET `/v1/boards/:boardId` `boardsGet` | `requireAuth({ scopes: ["boards:read"], allowAnonymous: true, allowShareLink: true })` | viewer; mcp `boards_get` read-only |
| PATCH `/v1/boards/:boardId` `boardsUpdate` | `requireAuth({ scopes: ["boards:write"] })`, `validate("json", UpdateBoardRequestSchema)` | editor; mcp `boards_update` |
| DELETE `/v1/boards/:boardId` `boardsDelete` | `requireAuth({ scopes: ["boards:write"] })` | 204; owner; mcp `boards_delete` |

- [ ] **Step 1: Write the failing test**

```ts
const create = (u: { headers: Record<string, string> }, body: object = { title: "Roadmap Q1" }) => api.post("/v1/boards", body, u.headers);
const titles = (r: Res) => (r.json.items as { title: string }[]).map((b) => b.title);
beforeEach(() => reset());

it("creates a hosted loro board owned by its creator", async () => {
  const u = await signIn();
  const res = await create(u);
  expect([res.status, res.json]).toEqual([201, {
    id: expect.stringMatching(UUID_V7), workspace_id: u.workspaceId, title: "Roadmap Q1", slug: expect.stringMatching(/^roadmap-q1-[0-9a-f]{6}$/),
    visibility: "private", room_mode: "hosted", doc_codec: "loro-v1", doc_schema_version: 0, snapshot_seq: 0, size_bytes: 0,
    created_by: u.userId, created_at: expect.any(String), updated_at: expect.any(String),
  }]);
  expect(await testDb().select().from(boardAcl).where(eq(boardAcl.boardId, res.json.id)))
    .toMatchObject([{ principalType: "user", principalId: u.userId, role: "owner", grantedBy: u.userId }]);
  expect(sent.events).toMatchObject([
    { type: "audit.record", action: "board.create", targetId: res.json.id },
    { type: "domain.event", workspaceId: u.workspaceId, eventType: "board.created", data: { board: res.json } },
  ]);
});
it("stops at boards.max_per_workspace and never charges for a rejected request", async () => {
  const u = await signIn();
  expect((await create(u, {})).status).toBe(400);
  for (let i = 0; i < 3; i++) expect((await create(u)).status).toBe(201);
  const res = await create(u);
  expect([res.status, res.json]).toEqual([429, { code: "ENTITLEMENT_EXCEEDED", message: expect.any(String), feature_key: "boards.max_per_workspace", current: 3, limit: 3 }]);
});
it("lists newest first with an opaque cursor, hiding private boards of others", async () => {
  setFakeMeter({ limits: { "boards.max_per_workspace": null } });
  const [u, mate] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "member" });
  for (const title of ["a", "b", "c"]) await create(u, { title, visibility: title === "a" ? "private" : "workspace" });
  const page1 = await api.get("/v1/boards?limit=2", u.headers);
  const page2 = await api.get(`/v1/boards?limit=2&cursor=${page1.json.next_cursor}`, u.headers);
  expect([titles(page1), titles(page2), "next_cursor" in page2.json]).toEqual([["c", "b"], ["a"], false]);
  expect(titles(await api.get(`/v1/boards?workspace_id=${u.workspaceId}`, mate.headers))).toEqual(["c", "b"]);
  expect((await api.get("/v1/boards?cursor=not-a-cursor", u.headers)).status).toBe(400);
  const read = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId, scopes: ["boards:read"] });
  const mcp = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId, scopes: ["mcp"] });
  expect([(await api.get("/v1/boards", bearer(read.key))).status, (await api.get("/v1/boards", bearer(mcp.key))).status,
    (await api.post("/v1/boards", { title: "x" }, bearer(read.key))).status]).toEqual([200, 403, 403]);
});
it("reads by role or share link and hides everything else", async () => {
  const [u, stranger] = [await signIn(), await signIn()];
  const [board, other] = [(await create(u)).json, (await create(u, { title: "Other" })).json];
  const { token } = await makeShareLink(testDb(), { boardId: board.id, createdBy: u.userId, role: "viewer" });
  const status = async (path: string, headers?: HeadersInit) => (await api.get(path, headers)).status;
  expect(await status(`/v1/boards/${board.id}`, u.headers)).toBe(200);
  expect(await status(`/v1/boards/${board.id}`, stranger.headers)).toBe(404);
  expect(await status(`/v1/boards/${board.id}`)).toBe(401);
  expect(await status(`/v1/boards/${board.id}?share=${token}`)).toBe(200);
  expect(await status(`/v1/boards/${other.id}?share=${token}`)).toBe(404);
});
it("updates, archives and deletes by board role, releasing the quota on delete", async () => {
  const [u, mate] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "member" });
  const path = `/v1/boards/${(await create(u, { title: "T", visibility: "workspace" })).json.id}`;
  expect((await api.patch(path, { title: "T2", archived: true }, mate.headers)).json).toMatchObject({ title: "T2", archived_at: expect.any(String) });
  expect("archived_at" in (await api.patch(path, { archived: false }, u.headers)).json).toBe(false);
  expect((await api.del(path, mate.headers)).status).toBe(403);   // editor, not owner
  const gone = await api.del(path, u.headers);
  expect([gone.status, gone.text, (await api.get(path, u.headers)).status]).toEqual([204, "", 404]);
  expect(getFakeCalls().filter((c) => c.method === "check").map((c) => (c.args[0] as { delta: number }).delta)).toEqual([1, -1]);
  expect(audits()).toEqual(["board.create", "board.update", "board.update", "board.delete"]);
  expect(sent.events.flatMap((m) => (m.type === "domain.event" ? [m.eventType] : []))).toEqual(["board.created", "board.updated", "board.updated", "board.deleted"]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/boards.test.ts`
Expected: FAIL, 404 from `POST /v1/boards`.

- [ ] **Step 3: Implement**

- Create: inside `withWorkspace(db("nocache"), { workspaceId, userId }, tx => ...)` insert the board (`id: uuidv7()`, `slug: slugify(title, "board") + "-" + <last 6 hex characters of the id>`, `roomMode: "hosted"`, `docCodec: DOC_CODEC`, `docSchemaVersion: DOC_SCHEMA_VERSION`, `createdBy`, `createdAt` and `updatedAt` from one `new Date()`) and the `board_acl` row `(board, "user", creator, "owner", grantedBy creator)`; then `audit` `board.create` and `domainEvent` `board.created` with `data: { board: toBoard(row) }`.
- List: `requireWorkspace(c, query.workspace_id, "member")`; read through `db("nocache")` the ids of boards in that workspace that have a `board_acl` entry for the user or for the workspace; then through `db("cached")` select boards `WHERE workspace_id = $1 AND deleted_at IS NULL AND (visibility = 'workspace' OR id = ANY($ids))`, ordered by `date_trunc('milliseconds', updated_at) DESC, id DESC`, with the keyset predicate on the same two expressions, fetching `limit + 1` rows; `next_cursor = encodeCursor([updatedAt.toISOString(), id])` of the last returned row only when a further row exists. Hyperdrive caching facts for this query (Cloudflare query-caching and metrics docs, checked 2026-12-25): only read queries whose functions are all `IMMUTABLE` are cached (a `STABLE` or `VOLATILE` function gives cache status `volatile`), the check is a text match on function names, even inside SQL comments, and the metrics list a separate cache status `transaction`, which the docs do not describe further; treat a statement inside `BEGIN ... COMMIT` as uncached. Defaults: `max_age` 60 s, `stale_while_revalidate` 15 s. So this select must stay outside `withWorkspace` (it runs as the owner role, which is why the workspace and ACL filters are in the SQL), it must not call `now()` or `current_setting`, and `date_trunc(text, timestamptz)` is `STABLE` in Postgres, so Hyperdrive may classify the query as uncacheable. That costs only the cache hit, never correctness; whether the list is served from cache can only be seen on a deployed Hyperdrive config (the `cacheStatus` dimension of its query metrics), not in tests, where Miniflare does not cache. If it is not cached, the owner decides between storing `updated_at` at millisecond precision (which removes the function) and accepting an uncached index.
- Get: `requireBoard(c, id, "viewer")`. Patch: `requireBoard(c, id, "editor")`; `archived: true` sets `archived_at`, `false` clears it; always sets `updated_at`; audit `board.update`, event `board.updated`. Delete: `requireBoard(c, id, "owner")`; sets `deleted_at`; `releaseEntitlement(c, workspaceId, "boards.max_per_workspace")`; audit `board.delete`, event `board.deleted`. Every write runs inside `withWorkspace`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/api exec vitest run test/boards.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api
git commit -m "feat(api): board CRUD with entitlement, cursor pagination and domain events"
```

---

### Task 13: board ACL and share links

**Files:**
- Create: `apps/api/src/routes/{acl,share-links}.ts`
- Modify: `apps/api/src/app.ts`, `apps/api/src/lib/dto.ts` (`toAclEntry`, `toShareLink`)
- Test: `apps/api/test/sharing.test.ts`

**Interfaces:**
- Consumes: `boardRoomStub`; `generateShareToken`, `hashSharePassword`, `sha256Hex`; `entitlementsOf`, `assertEntitlement`; `shareLinks`, `boardAcl`, `user`.

| Route | Chain | Notes |
|---|---|---|
| GET `/v1/boards/:boardId/acl` `boardAclList` | `requireAuth()` | board owner |
| PUT `/v1/boards/:boardId/acl` `boardAclPut` | `requireAuth()`, `validate("json", PutAclRequestSchema)` | 200; owner |
| DELETE `/v1/boards/:boardId/acl/:principalType/:principalId` `boardAclDelete` | `requireAuth()` | 204; owner |
| GET `/v1/boards/:boardId/share-links` `shareLinksList` | `requireAuth()` | owner |
| POST `/v1/boards/:boardId/share-links` `shareLinksCreate` | `requireAuth()`, `validate("json", CreateShareLinkRequestSchema)` | 201; owner |
| DELETE `/v1/boards/:boardId/share-links/:shareLinkId` `shareLinksRevoke` | `requireAuth()` | 204; owner |
| GET `/v1/share/:token` `shareLinksResolve` | `rateLimit("auth")` | public |

- [ ] **Step 1: Write the failing test**

```ts
const revoked = () => getFakeCalls().filter((c) => c.kind === "board" && c.method === "revoke").map((c) => c.args[0]);
async function setup() {
  const [u, mate] = [await signIn(), await signIn()];
  const board = (await api.post("/v1/boards", { title: "T" }, u.headers)).json;
  return { u, mate, board, acl: `/v1/boards/${board.id}/acl`, links: `/v1/boards/${board.id}/share-links` };
}
beforeEach(() => reset());

it("grants, downgrades and removes ACL entries, revoking live sockets", async () => {
  const { u, mate, board, acl } = await setup();
  const entry = { principal_type: "user", principal_id: mate.userId, role: "editor" };
  const put = await api.put(acl, entry, u.headers);
  expect([put.status, put.json]).toEqual([200, { board_id: board.id, ...entry, granted_by: u.userId, created_at: expect.any(String) }]);
  expect(revoked()).toEqual([]);
  expect((await api.put(acl, { ...entry, role: "viewer" }, u.headers)).status).toBe(200);   // a downgrade
  expect(revoked()).toEqual([mate.userId]);
  expect([(await api.get(acl, u.headers)).json.items.length, (await api.get(acl, mate.headers)).status]).toEqual([2, 403]);
  expect((await api.del(`${acl}/user/${mate.userId}`, u.headers)).status).toBe(204);
  expect(revoked()).toEqual([mate.userId, mate.userId]);
  expect((await api.del(`${acl}/user/${mate.userId}`, u.headers)).status).toBe(404);
  expect(audits().slice(1)).toEqual(["acl.put", "acl.put", "acl.delete"]);
});
it("validates ACL principals and never leaves a board without an owner", async () => {
  const { u, mate, acl } = await setup();
  const put = async (principal_type: string, principal_id: string, role: string) => (await api.put(acl, { principal_type, principal_id, role }, u.headers)).status;
  expect(await put("user", uuidv7(), "viewer")).toBe(404);
  expect(await put("workspace", mate.workspaceId, "viewer")).toBe(400);
  expect(await put("workspace", u.workspaceId, "owner")).toBe(400);
  expect(await put("workspace", u.workspaceId, "viewer")).toBe(200);
  expect((await api.del(`${acl}/user/${u.userId}`, u.headers)).status).toBe(409);
  expect(await put("user", u.userId, "editor")).toBe(409);
  expect(await put("user", mate.userId, "owner")).toBe(200);
  expect(await put("user", u.userId, "editor")).toBe(200);   // a second owner exists now
});
it("creates a share link once, stores only hashes, and resolves it publicly", async () => {
  const { u, board, links } = await setup();
  const res = await api.post(links, { role: "viewer", allow_anonymous: true, max_uses: 5 }, u.headers);
  const link = res.json;
  expect([res.status, link]).toMatchObject([201, { role: "viewer", has_password: false, allow_anonymous: true, max_uses: 5, use_count: 0, created_by: u.userId }]);
  expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(link.url).toBe(`http://web.test/s/${link.token}`);
  expect((await testDb().select().from(shareLinks).where(eq(shareLinks.id, link.id)))[0].tokenHash).toBe(await sha256Hex(link.token));
  const listed = await api.get(links, u.headers);
  expect([listed.json.items.length, listed.text.includes(link.token)]).toEqual([1, false]);
  rl.auth.length = 0;
  expect((await api.get(`/v1/share/${link.token}`)).json).toEqual({ board_id: board.id, board_title: "T", role: "viewer", requires_password: false, allow_anonymous: true });
  expect(rl.auth).toEqual(["ip:203.0.113.9"]);
  expect((await api.del(`${links}/${link.id}`, u.headers)).status).toBe(204);
  const dead = await api.get(`/v1/share/${link.token}`);
  expect([dead.status, dead.json.code]).toEqual([401, "SHARE_LINK_INVALID"]);
  expect(audits().slice(1)).toEqual(["sharelink.create", "sharelink.revoke"]);
});
it("gates passwords and share links by entitlement and rejects a past expiry", async () => {
  const { u, links } = await setup();
  const denied = await api.post(links, { role: "viewer", password: "open sesame" }, u.headers);
  expect([denied.status, denied.json.feature_key]).toEqual([429, "sharelinks.password"]);
  expect((await api.post(links, { role: "viewer", expires_at: new Date(Date.now() - 1000).toISOString() }, u.headers)).status).toBe(400);
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "pro", features: {} } }) });
  const ok = (await api.post(links, { role: "editor", password: "open sesame" }, u.headers)).json;
  expect(ok.has_password).toBe(true);
  expect((await testDb().select().from(shareLinks).where(eq(shareLinks.id, ok.id)))[0].passwordHash).toMatch(/^pbkdf2\$sha256\$100000\$/);
  expect((await api.get(`/v1/share/${ok.token}`)).json.requires_password).toBe(true);
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "free", features: { "sharelinks.enabled": { kind: "flag", value: false } } } }) });
  expect((await api.post(links, { role: "viewer" }, u.headers)).json.feature_key).toBe("sharelinks.enabled");
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/sharing.test.ts`
Expected: FAIL, 404 from `PUT /v1/boards/:id/acl`.

- [ ] **Step 3: Implement**

- The six board routes call `requireBoard(c, boardId, "owner")` and write inside `withWorkspace`.
- `PUT acl`: a `user` principal must exist in `user` (`NOT_FOUND` otherwise); a `workspace` principal must be the board's own workspace and its role may not be `owner` (`BAD_REQUEST` otherwise); upsert on the primary key, keeping `created_at`, updating `role` and `granted_by`. Refuse with `QjError("CONFLICT", "a board needs at least one owner")` when the change would leave no `user` entry with role `owner`; the same rule guards `DELETE` (which answers `NOT_FOUND` for a missing entry). After a `user` entry is removed or its rank is lowered: `boardRoomStub(c.env.BOARD_ROOM, boardId).revoke(principalId, { reqId })`. Audits `acl.put`, `acl.delete`.
- `POST share-links`: with `ents = await entitlementsOf(c, board.workspaceId)`, `assertEntitlement(ents, "sharelinks.enabled")`, and `assertEntitlement(ents, "sharelinks.password")` when a password is given; an `expires_at` in the past is `BAD_REQUEST`; store `tokenHash` and `passwordHash: await hashSharePassword(password)`; answer `ShareLinkCreated` with `token` and `url = PUBLIC_WEB_URL + "/s/" + token`; `has_password` is `passwordHash !== null`. Revoke sets `revoked_at` (`NOT_FOUND` when the link is not on this board). Audits `sharelink.create`, `sharelink.revoke`.
- `GET /v1/share/:token`: look up by `sha256Hex(token)`; missing, revoked, expired, used up, or on a deleted board is `QjError("SHARE_LINK_INVALID")`; it neither asks for the password nor counts a use.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/api exec vitest run test/sharing.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api
git commit -m "feat(api): board ACL with revocation and share links"
```

---

### Task 14: tickets for boards and rooms, TURN credentials

**Files:**
- Create: `apps/api/src/routes/{tickets,turn}.ts`
- Modify: `apps/api/src/app.ts`
- Test: `apps/api/test/tickets.test.ts`

**Interfaces:**
- Consumes: `mintTicket`, `verifyTicket`, `TEST_TICKET_SECRET`; `ticketLimits`, `assertEntitlement`; `recordUsage`; `signalingStub`, `setFakeSignaling`; `usageEvents`, `shareLinks`.
- Produces: `wsUrl(publicRtUrl: string, path: string, ticket: string): string` in `routes/tickets.ts` (`http` becomes `ws`, `https` becomes `wss`, a path prefix of `PUBLIC_RT_URL` is kept).

| Route | Chain | Notes |
|---|---|---|
| POST `/v1/boards/:boardId/ticket` `boardTicketCreate` | `rateLimit("auth")`, `requireAuth({ scopes: ["boards:read"], allowAnonymous: true })`, `validate("json", TicketRequestSchema)` | 201 |
| POST `/v1/rooms/:roomId/ticket` `roomTicketCreate` | `rateLimit("auth")`, `requireAuth({ allowAnonymous: true })`, `validate("json", RoomTicketRequestSchema)` | 201; errors add 409 |
| POST `/v1/turn/credentials` `turnCredentialsCreate` | `requireAuth({ allowAnonymous: true })` | 201; errors add 501, 502 |

- [ ] **Step 1: Write the failing test**

```ts
const claimsOf = (r: Res) => verifyTicket(r.json.ticket, { TICKET_SECRET: TEST_TICKET_SECRET });
const ents = (features: object) => ({ entitlements: resolveEntitlements({ plan: { id: "free", features } }) });
async function setup() {
  const u = await signIn();
  const board = (await api.post("/v1/boards", { title: "T" }, u.headers)).json;
  return { u, board, url: `/v1/boards/${board.id}/ticket` };
}
beforeEach(() => { reset(); vi.restoreAllMocks(); });

it("mints a 60 second ticket with embedded limits and records board.session", async () => {
  const { u, board, url } = await setup();
  const cid = uuidv7();
  const res = await api.post(url, { cid }, u.headers);
  const claims = await claimsOf(res);
  expect(claims).toMatchObject({ sub: u.userId, bid: board.id, wid: u.workspaceId, role: "owner", cid, anon: false, mode: "hosted", lim: { editors: 5, bytes: 10_485_760 } });
  expect(claims.exp - claims.iat).toBe(60);
  expect([res.status, res.json]).toEqual([201, {
    ticket: res.json.ticket, expires_at: new Date(claims.exp * 1000).toISOString(), ws_url: `ws://rt.test/v1/boards/${board.id}/ws?ticket=${res.json.ticket}`,
    board_id: board.id, workspace_id: u.workspaceId, role: "owner", mode: "hosted", cid,
  }]);
  expect(await testDb().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, claims.jti)))
    .toMatchObject([{ featureKey: "board.session", qty: 1, workspaceId: u.workspaceId, userId: u.userId, boardId: board.id }]);
  expect(rl.auth).toContain("ip:203.0.113.9");
  expect((await api.post(url, {}, u.headers)).json.cid).toMatch(UUID_V7);
  const wsUrlWith = async (PUBLIC_RT_URL: string) => (await api.post(url, {}, u.headers, { PUBLIC_RT_URL })).json.ws_url.split("?")[0];
  expect(await wsUrlWith("https://rt.quincejam.com")).toBe(`wss://rt.quincejam.com/v1/boards/${board.id}/ws`);
  expect(await wsUrlWith("http://localhost:5173/rt")).toBe(`ws://localhost:5173/rt/v1/boards/${board.id}/ws`);
  setFakeMeter({ entitlements: resolveEntitlements({ plan: { id: "selfhost", features: {} } }) });
  expect((await claimsOf(await api.post(url, {}, u.headers))).lim).toEqual({ editors: null, bytes: null });   // unlimited rides as null
});
it("hides boards from strangers and caps read-only keys and archived boards at viewer", async () => {
  const { u, board, url } = await setup();
  expect((await api.post(url, {}, (await signIn()).headers)).status).toBe(404);
  const read = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId, scopes: ["boards:read"] });
  const write = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId, scopes: ["boards:read", "boards:write"] });
  expect([(await api.post(url, {}, bearer(read.key))).json.role, (await api.post(url, {}, bearer(write.key))).json.role]).toEqual(["viewer", "owner"]);
  await api.patch(`/v1/boards/${board.id}`, { archived: true }, u.headers);
  expect((await api.post(url, {}, u.headers)).json.role).toBe("viewer");
});
it("share links: sign in first, respect allow_anonymous and guests.allowed, count uses atomically", async () => {
  const { u, board, url } = await setup();
  const link = (extra: object) => makeShareLink(testDb(), { boardId: board.id, createdBy: u.userId, ...extra });
  const [open, members, once] = [await link({ role: "editor", allowAnonymous: true }), await link({ role: "viewer", allowAnonymous: false }),
    await link({ role: "viewer", allowAnonymous: true, maxUses: 1 })];
  const noSession = await api.post(`${url}?share=${open.token}`, {});
  expect([noSession.status, noSession.json]).toMatchObject([401, { code: "UNAUTHENTICATED", details: { hint: "anonymous_sign_in" } }]);
  const anon = await guest();
  expect(await claimsOf(await api.post(`${url}?share=${open.token}`, {}, anon))).toMatchObject({ role: "editor", anon: true, wid: u.workspaceId });
  expect((await testDb().select().from(shareLinks).where(eq(shareLinks.id, open.row.id)))[0].useCount).toBe(1);
  expect((await api.post(`${url}?share=${members.token}`, {}, anon)).status).toBe(403);
  expect((await api.post(url, {}, anon)).status).toBe(404);   // anonymous without a link
  expect((await api.post(`${url}?share=${members.token}`, {}, (await signIn()).headers)).json.role).toBe("viewer");
  setFakeMeter(ents({ "guests.allowed": { kind: "flag", value: false } }));
  expect((await api.post(`${url}?share=${open.token}`, {}, anon)).json.feature_key).toBe("guests.allowed");
  setFakeMeter({});
  const race = await Promise.all([1, 2].map(() => api.post(`${url}?share=${once.token}`, {}, anon)));
  expect(race.map((r) => r.status).sort()).toEqual([201, 401]);
});
it("room tickets: the host opens, guests join only an open room", async () => {
  const [host, other] = [await signIn(), await signIn()];
  const roomId = uuidv7();
  const url = `/v1/rooms/${roomId}/ticket`;
  const asHost = { mode: "peer", host: true, workspace_id: host.workspaceId };
  expect((await api.post(url, { mode: "peer", host: true }, host.headers)).status).toBe(400);
  const hosted = await api.post(url, asHost, host.headers);
  expect(await claimsOf(hosted)).toMatchObject({ sub: host.userId, bid: roomId, wid: host.workspaceId, role: "owner", mode: "peer", lim: { editors: 5, bytes: 10_485_760 } });
  expect([hosted.status, hosted.json.ws_url]).toEqual([201, `ws://rt.test/v1/rooms/${roomId}/signal?ticket=${hosted.json.ticket}`]);
  expect((await api.post(url, asHost, await guest())).status).toBe(403);
  const closed = await api.post(url, { mode: "peer", host: false }, other.headers);
  expect([closed.status, closed.json.code]).toEqual([409, "ROOM_NOT_OPEN"]);
  setFakeSignaling({ open: true, hostUid: host.userId, workspaceId: host.workspaceId, peers: 1 });
  expect(await claimsOf(await api.post(url, { mode: "peer", host: false }, await guest()))).toMatchObject({ role: "editor", anon: true, wid: host.workspaceId, mode: "peer" });
  const taken = await api.post(url, { ...asHost, workspace_id: other.workspaceId }, other.headers);
  expect([taken.status, taken.json.code]).toEqual([409, "ROOM_HOST_TAKEN"]);
  expect((await claimsOf(await api.post(`/v1/rooms/${uuidv7()}/ticket`, { ...asHost, mode: "ephemeral" }, host.headers))).mode).toBe("ephemeral");
  setFakeMeter(ents({ "rooms.peer_enabled": { kind: "flag", value: false } }));
  expect((await api.post(url, asHost, host.headers)).json.feature_key).toBe("rooms.peer_enabled");
});
it("TURN credentials come from Cloudflare and degrade cleanly", async () => {
  const u = await signIn();
  const turn = { TURN_KEY_ID: "key1", TURN_API_TOKEN: "tok" };
  const mint = (env?: Partial<ApiEnv>) => api.post("/v1/turn/credentials", undefined, u.headers, env);
  const off = await mint();
  expect([off.status, off.json.code]).toEqual([501, "CAPABILITY_DISABLED"]);
  const iceServers = [{ urls: ["stun:stun.cloudflare.com:3478"] }, { urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "n", credential: "c" }];
  const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ iceServers }, { status: 201 }));
  const ok = await mint(turn);
  expect([ok.status, ok.json]).toEqual([201, { ice_servers: iceServers, ttl: 3600 }]);
  const [target, init] = spy.mock.calls[0] as [string, RequestInit];
  expect(String(target)).toBe("https://rtc.live.cloudflare.com/v1/turn/keys/key1/credentials/generate-ice-servers");
  expect([init.method, init.body, new Headers(init.headers).get("authorization")]).toEqual(["POST", JSON.stringify({ ttl: 3600 }), "Bearer tok"]);
  spy.mockResolvedValueOnce(Response.json({ iceServers: { urls: "turn:t.example:3478", username: "n", credential: "c" } }, { status: 201 }));
  expect((await mint(turn)).json.ice_servers).toEqual([{ urls: ["turn:t.example:3478"], username: "n", credential: "c" }]);
  spy.mockResolvedValueOnce(new Response("nope", { status: 500 }));
  const bad = await mint(turn);
  expect([bad.status, bad.json.code]).toEqual([502, "UPSTREAM_FAILED"]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/tickets.test.ts`
Expected: FAIL, 404 from `POST /v1/boards/:id/ticket`.

- [ ] **Step 3: Implement**

Board ticket, in this order:

1. Load the board through `db("nocache")`: `NOT_FOUND` when missing or deleted, and for an `api_key` principal when it is outside the key's workspace.
2. `role = boardRole(db, { board, userId, shareLink: principal.shareLink })`; `null` is `NOT_FOUND`.
3. Anonymous callers: the share link must be for this board and have `allow_anonymous` (`FORBIDDEN` otherwise); then `assertEntitlement(ents, "guests.allowed")`, with `ents = await entitlementsOf(c, board.workspaceId)`.
4. Caps: an `api_key` principal without `boards:write` gets at most `viewer`; an archived board gives at most `viewer`.
5. When a share link for this board was presented, count the use with one statement: `UPDATE share_links SET use_count = use_count + 1 WHERE id = $1 AND revoked_at IS NULL AND (max_uses IS NULL OR use_count < max_uses) RETURNING id`; zero rows is `QjError("SHARE_LINK_INVALID")`.
6. `mintTicket({ sub: userId, bid: board.id, wid: board.workspaceId, role, cid: body.cid ?? uuidv7(), anon: principal.anonymous, mode: board.roomMode, lim: ticketLimits(ents) }, c.env)`.
7. `recordUsage(db, { workspaceId, featureKey: "board.session", qty: 1, idempotencyKey: claims.jti, userId, boardId })`.
8. Answer 201 `Ticket` with `expires_at = new Date(claims.exp * 1000).toISOString()` and `ws_url = wsUrl(PUBLIC_RT_URL, "/v1/boards/" + id + "/ws", ticket)`.

Room ticket: `info = await signalingStub(c.env.SIGNALING, roomId).info({ reqId })`. `host: true` needs a non-anonymous caller (`FORBIDDEN` otherwise) and `requireWorkspace(c, body.workspace_id, "member")`; `info.open` with another `hostUid` is `QjError("ROOM_HOST_TAKEN")`; role `owner`, `wid` the workspace. `host: false`: `info.open` false or `workspaceId` null is `QjError("ROOM_NOT_OPEN")`; role `editor`, `wid = info.workspaceId`; anonymous callers need `guests.allowed`. Both: `assertEntitlement(ents, "rooms.peer_enabled")` on the room's workspace; `bid = roomId`; `mode` from the body; `lim = ticketLimits(ents)`; `recordUsage` with `boardId: null` and `meta: { roomId, mode }`; `ws_url = wsUrl(PUBLIC_RT_URL, "/v1/rooms/" + roomId + "/signal", ticket)`; `board_id` in the DTO is the room id.

TURN: a missing `TURN_KEY_ID` or `TURN_API_TOKEN` is `QjError("CAPABILITY_DISABLED")`. Call the global `fetch` at request time: `fetch("https://rtc.live.cloudflare.com/v1/turn/keys/" + TURN_KEY_ID + "/credentials/generate-ice-servers", { method: "POST", headers: { authorization: "Bearer " + TURN_API_TOKEN, "content-type": "application/json" }, body: JSON.stringify({ ttl: 3600 }) })`. A non-2xx answer is `QjError("UPSTREAM_FAILED")`. `iceServers` may be an array or one object and `urls` a string or an array; normalize to `IceServer[]` with `urls: string[]`. Answer `{ ice_servers, ttl: 3600 }`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/api exec vitest run test/tickets.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api
git commit -m "feat(api): board and room tickets, TURN credentials"
```

---

### Task 15: API keys and webhook management

**Files:**
- Create: `apps/api/src/routes/{api-keys,webhooks}.ts`
- Modify: `apps/api/src/app.ts`, `apps/api/src/lib/dto.ts` (`toApiKey`, `toWebhook`, `toWebhookDelivery`)
- Test: `apps/api/test/programmatic.test.ts`

**Interfaces:**
- Consumes: `generateApiKey`, `generateWebhookSecret`, `sha256Hex`; `apiKeys`, `webhooks`, `webhookDeliveries`; `makeWebhook`; `WebhookPayloadSchema`, `makeMessage`; `requireEntitlement`, `releaseEntitlement`.
- Produces: `isPublicWebhookUrl(url: string, qjEnv: string): boolean` in `routes/webhooks.ts`.

`hooks` below stands for `requireAuth({ scopes: ["workspace:admin"] })`; every webhook route needs workspace role admin.

| Route | Chain | Notes |
|---|---|---|
| GET `/v1/api-keys` `apiKeysList` | `requireAuth({ scopes: ["workspace:admin"] })`, `validate("query", WorkspaceQuerySchema)` | admin |
| POST `/v1/api-keys` `apiKeysCreate` | `requireAuth()`, `validate("json", CreateApiKeyRequestSchema)` | 201; admin; session only |
| DELETE `/v1/api-keys/:apiKeyId` `apiKeysRevoke` | `requireAuth({ scopes: ["workspace:admin"] })` | 204; admin |
| GET `/v1/webhooks` `webhooksList` | `hooks`, `validate("query", WorkspaceQuerySchema)` | |
| POST `/v1/webhooks` `webhooksCreate` | `hooks`, `validate("json", CreateWebhookRequestSchema)`, URL check, `requireEntitlement("webhooks.max")` | 201 |
| GET `/v1/webhooks/:webhookId` `webhooksGet` | `hooks` | |
| PATCH `/v1/webhooks/:webhookId` `webhooksUpdate` | `hooks`, `validate("json", UpdateWebhookRequestSchema)` | |
| DELETE `/v1/webhooks/:webhookId` `webhooksDelete` | `hooks` | 204 |
| GET `/v1/webhooks/:webhookId/deliveries` `webhookDeliveriesList` | `hooks`, `validate("query", ListQuerySchema)` | |
| POST `/v1/webhooks/:webhookId/ping` `webhooksPing` | `hooks` | 201 |

- [ ] **Step 1: Write the failing test**

```ts
beforeEach(() => reset());

it("issues an API key once, stores its hash, and the key works until revoked", async () => {
  const [u, mate] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "member" });
  const res = await api.post("/v1/api-keys", { name: "ci", scopes: ["boards:read"] }, u.headers);
  const created = res.json;
  expect(created.key).toMatch(/^qj_live_[a-z0-9]{8}_[0-9a-f]{64}$/);
  expect([res.status, created]).toMatchObject([201, { prefix: created.key.split("_")[2], scopes: ["boards:read"], name: "ci", workspace_id: u.workspaceId, user_id: u.userId }]);
  expect((await testDb().select().from(apiKeys).where(eq(apiKeys.id, created.id)))[0].keyHash).toBe(await sha256Hex(created.key));
  expect((await api.get("/v1/boards", bearer(created.key))).status).toBe(200);
  expect((await api.post("/v1/api-keys", { name: "nested", scopes: ["mcp"] }, bearer(created.key))).status).toBe(403);   // never with an API key
  const list = await api.get("/v1/api-keys", u.headers);
  expect([list.json.items.length, list.text.includes(created.key)]).toEqual([1, false]);
  expect((await api.post("/v1/api-keys", { name: "t", scopes: ["mcp"], mode: "test" }, u.headers)).json.key).toMatch(/^qj_test_/);
  expect((await api.post("/v1/api-keys", { name: "t", scopes: ["mcp"], mode: "test" }, u.headers, { QJ_ENV: "production" })).status).toBe(400);
  expect((await api.post("/v1/api-keys", { name: "t", scopes: ["mcp"], workspace_id: u.workspaceId }, mate.headers)).status).toBe(403);
  expect((await api.del(`/v1/api-keys/${created.id}`, u.headers)).status).toBe(204);
  expect((await api.get("/v1/boards", bearer(created.key))).status).toBe(401);
  expect(audits()).toEqual(["apikey.create", "apikey.create", "apikey.revoke"]);
});
it("creates a webhook with a one-time secret, enforces webhooks.max, and releases on delete", async () => {
  const u = await signIn();
  const res = await api.post("/v1/webhooks", { url: "http://hooks.test/a", events: ["board.created"] }, u.headers);
  const hook = res.json;
  expect([res.status, hook]).toMatchObject([201, { workspace_id: u.workspaceId, url: "http://hooks.test/a", events: ["board.created"], active: true, failure_count: 0 }]);
  expect(hook.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
  expect((await testDb().select().from(webhooks).where(eq(webhooks.id, hook.id)))[0].secretHash).toBe(await sha256Hex(hook.secret));
  expect((await api.get(`/v1/webhooks/${hook.id}`, u.headers)).text).not.toContain("secret");
  const more = (path: string) => api.post("/v1/webhooks", { url: `http://hooks.test/${path}`, events: ["ping"] }, u.headers);
  expect((await more("b")).status).toBe(201);
  const third = await more("c");
  expect([third.status, third.json]).toEqual([429, { code: "ENTITLEMENT_EXCEEDED", message: expect.any(String), feature_key: "webhooks.max", current: 2, limit: 2 }]);
  expect((await api.del(`/v1/webhooks/${hook.id}`, u.headers)).status).toBe(204);
  expect((await more("c")).status).toBe(201);
  expect(audits()).toEqual(["webhook.create", "webhook.create", "webhook.delete", "webhook.create"]);
});
it("refuses internal and insecure targets outside development, test and self-host", async () => {
  const u = await signIn();
  const prod = (url: string) => api.post("/v1/webhooks", { url, events: ["ping"] }, u.headers, { QJ_ENV: "production" });
  for (const url of ["http://example.com/h", "https://localhost/h", "https://127.0.0.1/h", "https://10.0.0.5/h", "https://[::1]/h",
    "https://169.254.169.254/latest", "https://intranet/h", "https://svc.internal/h", "https://printer.local/h"]) {
    const res = await prod(url);
    expect([url, res.status, res.json.code]).toEqual([url, 400, "VALIDATION_FAILED"]);
  }
  expect((await prod("https://hooks.example.com/h")).status).toBe(201);
});
it("re-enables, pings and lists deliveries; admins with the right scope only", async () => {
  const [u, mate] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "member" });
  const { row } = await makeWebhook(testDb(), { workspaceId: u.workspaceId, events: ["ping"], active: false, failureCount: 8 });
  const read = await makeApiKey(testDb(), { workspaceId: u.workspaceId, userId: u.userId, scopes: ["boards:read"] });
  expect([(await api.get(`/v1/webhooks?workspace_id=${u.workspaceId}`, mate.headers)).status, (await api.get("/v1/webhooks", bearer(read.key))).status]).toEqual([403, 403]);
  expect((await api.patch(`/v1/webhooks/${row.id}`, { active: true }, u.headers)).json).toMatchObject({ active: true, failure_count: 0 });
  const ping = await api.post(`/v1/webhooks/${row.id}/ping`, undefined, u.headers);
  expect([ping.status, ping.json]).toEqual([201, { id: expect.stringMatching(UUID_V7), webhook_id: row.id, event_type: "ping", status: "pending", attempts: 0, created_at: expect.any(String) }]);
  expect(sent.webhooks).toEqual([{ id: expect.stringMatching(UUID_V7), v: 1, ts: expect.any(Number), reqId: expect.any(String), type: "webhook.deliver", deliveryId: ping.json.id }]);
  const [stored] = await testDb().select().from(webhookDeliveries).where(eq(webhookDeliveries.id, ping.json.id));
  expect(WebhookPayloadSchema.parse(stored.payload)).toMatchObject({ id: ping.json.id, type: "ping", workspace_id: u.workspaceId, data: {} });
  expect((await api.get(`/v1/webhooks/${row.id}/deliveries`, u.headers)).json.items).toMatchObject([{ id: ping.json.id }]);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/programmatic.test.ts`
Expected: FAIL, 404 from `POST /v1/api-keys`.

- [ ] **Step 3: Implement**

- API keys: every route calls `requireWorkspace(c, <workspace_id, or the key row's workspace>, "admin")`. Create refuses a principal whose `type` is not `"user"` with `FORBIDDEN`, and `mode: "test"` with `BAD_REQUEST` when `QJ_ENV === "production"`; it inserts `prefix`, `keyHash`, `scopes`, `expiresAt` and answers `ApiKeyCreated`. Revoke sets `revoked_at` (`NOT_FOUND` for an unknown or foreign id). Audits `apikey.create`, `apikey.revoke`.
- `isPublicWebhookUrl`: when `qjEnv` is `development`, `test` or `selfhost`, any `http:` or `https:` URL passes. Otherwise the scheme must be `https:` and the hostname must contain a dot, must not be an IPv4 or IPv6 literal, must not be `localhost`, and must not end in `.localhost`, `.local` or `.internal`. The URL check is a small middleware between `validate` and `requireEntitlement` that throws `QjError("VALIDATION_FAILED", ..., { details: { issues: [{ path: ["url"], message: "webhook URL must be a public https URL" }] } })`; `PATCH` applies the same check to a new `url`.
- Webhooks: every route resolves the workspace from the query, the body, or the webhook row and calls `requireWorkspace(..., "admin")`; a foreign id is `NOT_FOUND`. Create stores `secretHash` from `generateWebhookSecret()` and answers `WebhookCreated`. Patch: `active: true` also sets `failure_count = 0`. Delete removes the row and calls `releaseEntitlement(c, workspaceId, "webhooks.max")`. Deliveries: `created_at DESC, id DESC` with the cursor helpers. Ping: insert `webhook_deliveries` `{ id: uuidv7(), webhookId, eventType: "ping", status: "pending", attempts: 0, payload: { id, type: "ping", created_at, workspace_id, data: {} } }`, then `WEBHOOKS.send(makeMessage({ type: "webhook.deliver", deliveryId: id, reqId }))`. Audits `webhook.create`, `webhook.update`, `webhook.delete`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/api exec vitest run test/programmatic.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api
git commit -m "feat(api): api keys and webhook management"
```

---

### Task 16: admin endpoints and the internal outbox

**Files:**
- Create: `apps/api/src/routes/{admin,internal}.ts`
- Modify: `apps/api/src/app.ts`
- Test: `apps/api/test/admin.test.ts`

**Interfaces:**
- Consumes: `boardRoomStub`, `workspaceMeterStub`, `forgetTier`, `getBlobs`, `blobKeys.outbox`, `sha256Hex`, `timingSafeEqual`, `INTERNAL_TOKEN_HEADER`.

| Route | Chain | Notes |
|---|---|---|
| GET `/v1/admin/boards/:boardId/stats` `adminBoardStats` | `requireAuth({ scopes: ["workspace:admin"] })` | workspace owner |
| GET `/v1/admin/workspaces/:workspaceId/meter` `adminWorkspaceMeter` | `requireAuth({ scopes: ["workspace:admin"] })` | owner |
| POST `/v1/admin/workspaces/:workspaceId/meter/invalidate` `adminWorkspaceMeterInvalidate` | `requireAuth({ scopes: ["workspace:admin"] })` | 204; owner |
| GET `/internal/outbox` | none | hidden from OpenAPI; registered before `context()` |

- [ ] **Step 1: Write the failing test**

```ts
beforeEach(() => reset());

it("owner-only stats come from the Durable Objects in snake_case", async () => {
  const [u, admin] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: admin.userId, role: "admin" });
  const stats = `/v1/admin/boards/${(await api.post("/v1/boards", { title: "T" }, u.headers)).json.id}/stats`;
  const meter = `/v1/admin/workspaces/${u.workspaceId}/meter`;
  expect((await api.get(stats, u.headers)).json).toEqual({ sockets: 0, editors: 0, pending_bytes: 0, size_bytes: 0, snapshot_seq: 0, update_rows: 0, db_bytes: 0, engine_loaded: false });
  expect((await api.get(meter, u.headers)).json).toEqual({ counters: [] });
  expect([(await api.get(stats, admin.headers)).status, (await api.get(meter, admin.headers)).status]).toEqual([403, 403]);
  expect((await api.post(`${meter}/invalidate`, undefined, u.headers)).status).toBe(204);
  expect(getFakeCalls().filter((c) => c.method === "invalidate").map((c) => c.args)).toEqual([[{ workspaceId: u.workspaceId }]]);
  expect(audits()).toEqual(["board.create", "meter.invalidate"]);
});
it("the outbox returns the last message for a recipient, only with the token, never in production", async () => {
  const email = `out-${uuidv7()}@example.test`;
  await api.post("/auth/sign-in/magic-link", { email, callbackURL: "http://web.test/" });
  const path = `/internal/outbox?to=${encodeURIComponent(email.toUpperCase())}`;
  const token = { "X-QJ-Internal-Token": "test-internal-token" };
  const ok = await api.get(path, token);
  expect([ok.status, ok.json]).toEqual([200, {
    template: "magic-link", channel: "email", to: email, idempotencyKey: expect.any(String),
    tags: { url: expect.stringContaining("/auth/magic-link/verify?token=") },
  }]);
  expect([(await api.get(path)).status, (await api.get(path, { "X-QJ-Internal-Token": "wrong" })).status]).toEqual([401, 401]);
  expect((await api.get("/internal/outbox?to=nobody@example.test", token)).status).toBe(404);
  for (const off of [{ QJ_ENV: "production" as const }, { QJ_OUTBOX: undefined }, { INTERNAL_TOKEN: undefined }]) {
    expect((await api.get(path, token, off)).status).toBe(404);
  }
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/admin.test.ts`
Expected: FAIL, 404 from `/v1/admin/boards/:id/stats`.

- [ ] **Step 3: Implement**

- Stats: load the board (`NOT_FOUND` when missing), `requireWorkspace(c, board.workspaceId, "owner")`, `boardRoomStub(c.env.BOARD_ROOM, boardId).stats({ reqId })`, answer `compact` of the snake_case object (`board_id`, `workspace_id`, `sockets`, `editors`, `pending_bytes`, `size_bytes`, `snapshot_seq`, `snapshot_key`, `update_rows`, `db_bytes`, `engine_loaded`).
- Meter: `requireWorkspace(c, workspaceId, "owner")`, `workspaceMeterStub(...).stats({ reqId })`, answer `compact({ workspace_id, plan_id, counters: counters.map(({ featureKey, periodStart, qty, dirty }) => ({ feature_key: featureKey, period_start: periodStart, qty, dirty })), entitlements_fetched_at, alarm_at })`.
- Invalidate: `invalidate({ workspaceId }, { reqId })`, `forgetTier(workspaceId)`, audit `meter.invalidate` (target type `workspace`), 204.
- `/internal/outbox` answers `NOT_FOUND` unless `QJ_OUTBOX === "1"`, `QJ_ENV !== "production"` and `INTERNAL_TOKEN` is set; then `UNAUTHENTICATED` unless the `X-QJ-Internal-Token` header equals `INTERNAL_TOKEN` (`timingSafeEqual`); then the JSON stored at `blobKeys.outbox(await sha256Hex(to.toLowerCase()))` through `getBlobs(c.env)`, or `NOT_FOUND`.

- [ ] **Step 4: Run it and see it pass**

Run: `pnpm --filter @quincejam/api exec vitest run test/admin.test.ts`
Expected: PASS, 2 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api
git commit -m "feat(api): owner admin endpoints and internal outbox"
```

---

### Task 17: OpenAPI document and the gen:openapi emitter

**Files:**
- Create: `apps/api/src/openapi.ts`, `tools/gen/gen-openapi.ts`, `spec/openapi.json` (generated, committed)
- Modify: `apps/api/src/app.ts` (`GET /openapi.json`), `apps/api/package.json` (scripts `"gen:openapi": "tsx ../../tools/gen/gen-openapi.ts"`, `"gen": "pnpm run gen:openapi"`)
- Test: `apps/api/test/openapi.test.ts`

**Interfaces:**
- Consumes: `generateSpecs` from `hono-openapi`; `auth.api.generateOpenAPISchema()` (Better Auth `openAPI()` plugin); `createApp`, `createAuth`.
- Produces:

```ts
export const OPENAPI_INFO = { title: "QuinceJam API", version: "1.0.0" } as const;
export function buildOpenApiDocument(app: Hono<AppEnv>, auth: Auth, opts: { serverUrl: string }): Promise<Record<string, unknown>>;
export function sortKeys<T>(value: T): T;   // recursive; object keys in code-point order, arrays untouched
```

- [ ] **Step 1: Write the failing test**

```ts
type Op = { operationId?: string; tags?: string[]; security?: unknown[]; "x-mcp"?: { tool: string; readOnly: boolean } };
type Doc = { openapi: string; info: unknown; servers: unknown; paths: Record<string, Record<string, Op>>; components: { schemas: Record<string, unknown>; securitySchemes: unknown } };
const doc = (await buildOpenApiDocument(createApp(), createAuth(env), { serverUrl: "https://api.quincejam.com" })) as Doc;
const W = "/v1/workspaces/{workspaceId}", B = "/v1/boards/{boardId}", H = "/v1/webhooks/{webhookId}";

// [method, path, operationId, x-mcp tool, readOnly]: index section 6.3
const ROUTES: [string, string, string, string?, boolean?][] = [
  ["get", "/healthz", "healthz"], ["get", "/v1/capabilities", "capabilitiesGet", "capabilities_get", true],
  ["get", "/v1/me", "meGet", "whoami", true], ["get", "/v1/workspaces", "workspacesList", "workspaces_list", true],
  ["post", "/v1/workspaces", "workspacesCreate"], ["get", W, "workspacesGet"], ["patch", W, "workspacesUpdate"],
  ["get", `${W}/members`, "workspaceMembersList"], ["get", `${W}/entitlements`, "workspaceEntitlementsGet"],
  ["get", "/v1/boards", "boardsList", "boards_list", true], ["post", "/v1/boards", "boardsCreate", "boards_create", false],
  ["get", B, "boardsGet", "boards_get", true], ["patch", B, "boardsUpdate", "boards_update", false], ["delete", B, "boardsDelete", "boards_delete", false],
  ["get", `${B}/acl`, "boardAclList"], ["put", `${B}/acl`, "boardAclPut"], ["delete", `${B}/acl/{principalType}/{principalId}`, "boardAclDelete"],
  ["get", `${B}/share-links`, "shareLinksList"], ["post", `${B}/share-links`, "shareLinksCreate"],
  ["delete", `${B}/share-links/{shareLinkId}`, "shareLinksRevoke"], ["get", "/v1/share/{token}", "shareLinksResolve"],
  ["post", `${B}/ticket`, "boardTicketCreate"], ["post", "/v1/rooms/{roomId}/ticket", "roomTicketCreate"],
  ["post", "/v1/turn/credentials", "turnCredentialsCreate"],
  ["get", "/v1/api-keys", "apiKeysList"], ["post", "/v1/api-keys", "apiKeysCreate"], ["delete", "/v1/api-keys/{apiKeyId}", "apiKeysRevoke"],
  ["get", "/v1/webhooks", "webhooksList"], ["post", "/v1/webhooks", "webhooksCreate"], ["get", H, "webhooksGet"],
  ["patch", H, "webhooksUpdate"], ["delete", H, "webhooksDelete"], ["get", `${H}/deliveries`, "webhookDeliveriesList"], ["post", `${H}/ping`, "webhooksPing"],
  ["get", "/v1/admin/boards/{boardId}/stats", "adminBoardStats"], ["get", "/v1/admin/workspaces/{workspaceId}/meter", "adminWorkspaceMeter"],
  ["post", "/v1/admin/workspaces/{workspaceId}/meter/invalidate", "adminWorkspaceMeterInvalidate"],
];
const ours = (path: string) => path === "/healthz" || path.startsWith("/v1/");

it("declares exactly the routes of the contract with their operationId and x-mcp tool", () => {
  for (const [method, path, operationId, tool, readOnly] of ROUTES) {
    const o = doc.paths[path]?.[method];
    expect([o?.operationId, o?.["x-mcp"]], `${method} ${path}`).toEqual([operationId, tool ? { tool, readOnly } : undefined]);
  }
  const declared = Object.entries(doc.paths).filter(([p]) => ours(p)).flatMap(([p, item]) => Object.keys(item).map((m) => `${m} ${p}`));
  expect(declared.sort()).toEqual(ROUTES.map(([m, p]) => `${m} ${p}`).sort());
  expect([doc.paths["/internal/outbox"], doc.paths["/mcp"], doc.paths["/openapi.json"]]).toEqual([undefined, undefined, undefined]);
});
it("is OpenAPI 3.1 with unique operation ids, named components and bearer security", () => {
  expect([doc.openapi, doc.info, doc.servers]).toEqual(["3.1.0", { title: "QuinceJam API", version: "1.0.0" }, [{ url: "https://api.quincejam.com" }]]);
  const ids = Object.values(doc.paths).flatMap((item) => Object.values(item).map((o) => o.operationId));
  expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
  for (const name of ["Error", "Board", "BoardList", "Ticket", "Workspace", "Capabilities", "ApiKeyCreated", "WebhookCreated", "ShareLinkCreated", "MeterStats"]) {
    expect(doc.components.schemas[name], name).toBeDefined();
  }
  expect(doc.components.securitySchemes).toEqual({ bearer: { type: "http", scheme: "bearer" } });
  expect([doc.paths["/v1/capabilities"].get.security, doc.paths["/v1/boards"].get.security]).toEqual([[], undefined]);
});
it("keeps /v1 inside the conservative subset and carries /auth with prefixed components", () => {
  const mine = JSON.stringify({
    paths: Object.fromEntries(Object.entries(doc.paths).filter(([p]) => ours(p))),
    schemas: Object.fromEntries(Object.entries(doc.components.schemas).filter(([n]) => !n.startsWith("Auth"))),
  });
  expect([mine.includes('"oneOf"'), mine.includes('"null"')]).toEqual([false, false]);
  for (const path of ["/auth/sign-up/email", "/auth/sign-in/email", "/auth/get-session", "/auth/sign-in/magic-link", "/auth/sign-in/anonymous", "/auth/organization/create"]) {
    expect(doc.paths[path], path).toBeDefined();
  }
  const authOps = Object.entries(doc.paths).filter(([p]) => p.startsWith("/auth/")).flatMap(([, item]) => Object.values(item));
  expect(authOps.every((o) => o.tags?.length === 1 && o.tags[0] === "auth")).toBe(true);
  expect(JSON.stringify(doc)).not.toMatch(/"#\/components\/schemas\/(User|Session|Account|Verification)"/);
});
it("serves the same document at /openapi.json, publicly", async () => {
  const served = (await api.get("/openapi.json")).json as Doc;
  expect(served.servers).toEqual([{ url: "http://api.test" }]);
  expect(Object.keys(served.paths).sort()).toEqual(Object.keys(doc.paths).sort());
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `pnpm --filter @quincejam/api exec vitest run test/openapi.test.ts`
Expected: FAIL, cannot resolve `../src/openapi`.

- [ ] **Step 3: Implement**

- `op()` output: `tags: [meta.tag]`; `"x-mcp": meta.mcp` only when given; `security: []` only when `public`; the success response is `{ description: "OK", content: { "application/json": { schema: resolver(schema) } } }` (204: `{ description: "No Content" }`); each error status documents `ErrorBodySchema` through `resolver`. The health route is `op({ operationId: "healthz", tag: "meta", public: true, ok: { status: 200, schema: HealthzSchema }, errors: [] })`.
- `buildOpenApiDocument`:
  1. `ours = await generateSpecs(app, { documentation: { openapi: "3.1.0", info: OPENAPI_INFO, servers: [{ url: opts.serverUrl }], security: [{ bearer: [] }], components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } } }, defaultValidationErrorResponse: false })`; drop every path that is not `/healthz` or under `/v1/`. The option matters: without it hono-openapi 1.7.0 adds its own `400` response (`{ success, error, data }`, description `Validation Error`) to every operation that has a `validator` and documents no `400` itself, and that is not the body `validate` sends (`ErrorBodySchema`). A `400` declared through `op()` always wins either way.
  2. `theirs = await auth.api.generateOpenAPISchema()`. Every path `p` becomes `/auth${p}`; every operation gets `tags: ["auth"]`; every component schema name gets the prefix `Auth` and every `$ref` to `#/components/schemas/<Name>` is rewritten to match; an operation whose `operationId` is missing or already used gets `"auth" + PascalCase(method + path segments)`; their `security` and `securitySchemes` are dropped.
  3. Merge their paths and component schemas into `ours` and return `sortKeys(result)`.
- `GET /openapi.json` (public, hidden from the document, registered after `context()`): `buildOpenApiDocument(app, c.var.auth, { serverUrl: c.env.PUBLIC_API_URL })`, memoized per isolate by `serverUrl`.
- `tools/gen/gen-openapi.ts` runs under Node through `tsx` with `apps/api` as the working directory. It imports only `node:` modules and three relative paths (`../../apps/api/src/app`, `../../apps/api/src/openapi`, `../../packages/auth/src/index`), builds the app and `createAuth(env)` from the fixed environment below, and writes `JSON.stringify(doc, null, 2) + "\n"` to `spec/openapi.json`, resolved from the script's own location.

```ts
const env = {
  HYPERDRIVE: { connectionString: "postgres://gen:gen@127.0.0.1:1/gen" },   // never connected: postgres.js connects on the first query
  BETTER_AUTH_SECRET: "gen-openapi-secret-0123456789abcdef0123456789",
  PUBLIC_API_URL: "https://api.quincejam.com", PUBLIC_WEB_URL: "https://quincejam.com",
  GOOGLE_CLIENT_ID: "gen", GOOGLE_CLIENT_SECRET: "gen", GITHUB_CLIENT_ID: "gen", GITHUB_CLIENT_SECRET: "gen",
  MESSENGER_DRIVER: "console", QJ_ENV: "development",
};
```

- [ ] **Step 4: Run the test, then the emitter twice**

Run: `pnpm --filter @quincejam/api exec vitest run test/openapi.test.ts`
Expected: PASS, 4 tests.

Run: `pnpm --filter @quincejam/api gen:openapi && shasum spec/openapi.json && pnpm --filter @quincejam/api gen:openapi && shasum spec/openapi.json`
Expected: the two checksums are identical (the output is deterministic).

Run: `node -e "const d=require('./spec/openapi.json');console.log(d.openapi,Object.keys(d.paths).filter(p=>p.startsWith('/v1/')).length,Object.keys(d.paths).some(p=>p.startsWith('/auth/')))"`
Expected: `3.1.0 25 true`

- [ ] **Step 5: Commit**

```bash
git add apps/api tools/gen/gen-openapi.ts spec/openapi.json
git commit -m "feat(api): OpenAPI 3.1 document with x-mcp extensions and the gen:openapi emitter"
```

---

### Task 18: Done criterion, end to end

**Files:**
- Test: `apps/api/test/done.test.ts`

**Interfaces:**
- Consumes: everything above through HTTP only (`api`), plus `verifyTicket`, `TEST_TICKET_SECRET`, `getTestOutbox`, `getFakeCalls`, `usageEvents`.

- [ ] **Step 1: Write the test**

```ts
it("sign-up, verify, sign-in, create a board, mint a ticket", async () => {
  reset();
  const creds = { email: `done-${uuidv7()}@example.test`, password: "correct horse battery" };

  expect((await api.post("/auth/sign-up/email", { ...creds, name: "Dana" })).status).toBe(200);
  expect((await api.post("/auth/sign-in/email", creds)).status).toBe(403);
  const mail = getTestOutbox().findLast((m) => m.to === creds.email)!;
  expect(mail.template).toBe("verify-email");
  const link = new URL(mail.tags.url);
  await api.get(link.pathname + link.search);
  const signedIn = await api.post("/auth/sign-in/email", creds);
  expect(signedIn.status).toBe(200);
  const headers = bearer(signedIn.headers.get("set-auth-token")!);

  const me = (await api.get("/v1/me", headers)).json;
  expect(me).toMatchObject({ user: { email_verified: true }, workspaces: [{ role: "owner", plan_id: "free" }] });
  const workspaceId = me.workspaces[0].id;

  const created = await api.post("/v1/boards", { title: "First board" }, headers);
  const board = created.json;
  expect([created.status, board.workspace_id, board.room_mode, board.doc_codec]).toEqual([201, workspaceId, "hosted", "loro-v1"]);
  expect((await api.get("/v1/boards", headers)).json.items).toMatchObject([{ id: board.id }]);

  const minted = await api.post(`/v1/boards/${board.id}/ticket`, {}, headers);
  const claims = await verifyTicket(minted.json.ticket, { TICKET_SECRET: TEST_TICKET_SECRET });
  expect(minted.status).toBe(201);
  expect(claims).toMatchObject({ sub: me.user.id, bid: board.id, wid: workspaceId, role: "owner", anon: false, mode: "hosted", lim: { editors: 5, bytes: 10_485_760 } });
  expect([claims.exp - claims.iat, claims.jti]).toEqual([60, expect.stringMatching(UUID_V7)]);
  expect(minted.json.ws_url).toBe(`ws://rt.test/v1/boards/${board.id}/ws?ticket=${minted.json.ticket}`);

  expect(await testDb().select().from(usageEvents).where(eq(usageEvents.idempotencyKey, claims.jti))).toHaveLength(1);
  expect(getFakeCalls().filter((c) => c.kind === "meter").map((c) => c.method)).toEqual(expect.arrayContaining(["check", "getEntitlements"]));
  expect(sent.events.map((m) => (m.type === "audit.record" ? m.action : m.type === "domain.event" ? m.eventType : m.type))).toEqual(["board.create", "board.created"]);
});
```

- [ ] **Step 2: Run it**

Run: `pnpm db:up && pnpm --filter @quincejam/api exec vitest run test/done.test.ts`
Expected: PASS, 1 test. A failing assertion names the task to revisit; fix it there, not in this test.

- [ ] **Step 3: Run the whole plan's verification**

```bash
pnpm db:up
pnpm turbo run lint check test --filter=@quincejam/protocol --filter=@quincejam/adapters --filter=@quincejam/auth --filter=@quincejam/api
pnpm --filter @quincejam/api gen:openapi && git diff --exit-code spec/openapi.json
pnpm --filter @quincejam/api build
```

Expected: turbo ends with `0 failed`; the vitest summaries show no failed test (protocol 2 files and 7 tests, adapters 1 file and 8 tests, auth 4 files and 20 tests, api 11 files and 47 tests); `git diff --exit-code` exits 0, so the committed document matches the routes; the build writes `apps/api/dist/index.js`.

- [ ] **Step 4: Check the constraints that no test can see**

```bash
grep -rn 'from "cloudflare:' apps/api/src packages/auth/src packages/adapters/src packages/protocol/src | grep -v "packages/protocol/src/testing.ts"
grep -rn "$(printf '\xe2\x80\x94')" apps/api packages/auth packages/adapters packages/protocol tools/gen/gen-openapi.ts
```

Expected: both commands print nothing (no `cloudflare:` import in the graph the emitter loads, no em dash).

- [ ] **Step 5: Commit**

```bash
git add apps/api/test/done.test.ts
git commit -m "test(api): sign-up to board to ticket end to end"
```
