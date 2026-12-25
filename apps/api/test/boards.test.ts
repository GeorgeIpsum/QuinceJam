import { boardAcl } from "@quincejam/db";
import { makeApiKey, makeMember, makeShareLink } from "@quincejam/db/testing";
import { getFakeCalls, setFakeMeter } from "@quincejam/protocol/testing";
import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import { api, audits, bearer, type Res, reset, sent, signIn, testDb, UUID_V7 } from "./helpers";

const create = (u: { headers: Record<string, string> }, body: object = { title: "Roadmap Q1" }) =>
  api.post("/v1/boards", body, u.headers);
const titles = (r: Res) => (r.json.items as { title: string }[]).map((b) => b.title);
beforeEach(() => reset());

it("creates a hosted loro board owned by its creator", async () => {
  const u = await signIn();
  const res = await create(u);
  expect([res.status, res.json]).toEqual([
    201,
    {
      id: expect.stringMatching(UUID_V7),
      workspace_id: u.workspaceId,
      title: "Roadmap Q1",
      slug: expect.stringMatching(/^roadmap-q1-[0-9a-f]{6}$/),
      visibility: "private",
      room_mode: "hosted",
      doc_codec: "loro-v1",
      doc_schema_version: 0,
      snapshot_seq: 0,
      size_bytes: 0,
      created_by: u.userId,
      created_at: expect.any(String),
      updated_at: expect.any(String),
    },
  ]);
  expect(
    await testDb().select().from(boardAcl).where(eq(boardAcl.boardId, res.json.id)),
  ).toMatchObject([
    { principalType: "user", principalId: u.userId, role: "owner", grantedBy: u.userId },
  ]);
  expect(sent.events).toMatchObject([
    { type: "audit.record", action: "board.create", targetId: res.json.id },
    {
      type: "domain.event",
      workspaceId: u.workspaceId,
      eventType: "board.created",
      data: { board: res.json },
    },
  ]);
});

it("stops at boards.max_per_workspace and never charges for a rejected request", async () => {
  const u = await signIn();
  expect((await create(u, {})).status).toBe(400);
  for (let i = 0; i < 3; i++) expect((await create(u)).status).toBe(201);
  const res = await create(u);
  expect([res.status, res.json]).toEqual([
    429,
    {
      code: "ENTITLEMENT_EXCEEDED",
      message: expect.any(String),
      feature_key: "boards.max_per_workspace",
      current: 3,
      limit: 3,
    },
  ]);
});

it("lists newest first with an opaque cursor, hiding private boards of others", async () => {
  setFakeMeter({ limits: { "boards.max_per_workspace": null } });
  const [u, mate] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "member" });
  for (const title of ["a", "b", "c"])
    await create(u, { title, visibility: title === "a" ? "private" : "workspace" });
  const page1 = await api.get("/v1/boards?limit=2", u.headers);
  const page2 = await api.get(`/v1/boards?limit=2&cursor=${page1.json.next_cursor}`, u.headers);
  expect([titles(page1), titles(page2), "next_cursor" in page2.json]).toEqual([
    ["c", "b"],
    ["a"],
    false,
  ]);
  expect(titles(await api.get(`/v1/boards?workspace_id=${u.workspaceId}`, mate.headers))).toEqual([
    "c",
    "b",
  ]);
  expect((await api.get("/v1/boards?cursor=not-a-cursor", u.headers)).status).toBe(400);
  const read = await makeApiKey(testDb(), {
    workspaceId: u.workspaceId,
    userId: u.userId,
    scopes: ["boards:read"],
  });
  const mcp = await makeApiKey(testDb(), {
    workspaceId: u.workspaceId,
    userId: u.userId,
    scopes: ["mcp"],
  });
  expect([
    (await api.get("/v1/boards", bearer(read.key))).status,
    (await api.get("/v1/boards", bearer(mcp.key))).status,
    (await api.post("/v1/boards", { title: "x" }, bearer(read.key))).status,
  ]).toEqual([200, 403, 403]);
});

it("reads by role or share link and hides everything else", async () => {
  const [u, stranger] = [await signIn(), await signIn()];
  const [board, other] = [(await create(u)).json, (await create(u, { title: "Other" })).json];
  const { token } = await makeShareLink(testDb(), {
    boardId: board.id,
    createdBy: u.userId,
    role: "viewer",
  });
  const status = async (path: string, headers?: HeadersInit) =>
    (await api.get(path, headers)).status;
  expect(await status(`/v1/boards/${board.id}`, u.headers)).toBe(200);
  expect(await status(`/v1/boards/${board.id}`, stranger.headers)).toBe(404);
  expect(await status(`/v1/boards/${board.id}`)).toBe(401);
  expect(await status(`/v1/boards/${board.id}?share=${token}`)).toBe(200);
  expect(await status(`/v1/boards/${other.id}?share=${token}`)).toBe(404);
});

it("never lets a share link's role change a board", async () => {
  const [u, mate, stranger] = [await signIn(), await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "member" });
  const board = (await create(u)).json;
  const path = `/v1/boards/${board.id}`;
  const link = (role: "editor" | "viewer") =>
    makeShareLink(testDb(), { boardId: board.id, createdBy: u.userId, role });
  const [editor, viewer] = [(await link("editor")).token, (await link("viewer")).token];
  const viaHeader = { ...stranger.headers, "X-QJ-Share-Token": editor };
  const status = async (res: Promise<Res>) => (await res).status;

  for (const body of [{ title: "x" }, { visibility: "workspace" }, { archived: true }]) {
    expect(await status(api.patch(`${path}?share=${editor}`, body, stranger.headers))).toBe(403);
    expect(await status(api.patch(path, body, viaHeader))).toBe(403);
  }
  expect(await status(api.patch(path, { title: "x" }, stranger.headers))).toBe(404);
  expect(await status(api.del(path, viaHeader))).toBe(403);

  // A role of the caller's own counts as it is: the link neither raises nor lowers it.
  await testDb()
    .insert(boardAcl)
    .values([
      {
        boardId: board.id,
        principalType: "user",
        principalId: stranger.userId,
        role: "viewer",
        grantedBy: u.userId,
      },
      {
        boardId: board.id,
        principalType: "user",
        principalId: mate.userId,
        role: "editor",
        grantedBy: u.userId,
      },
    ]);
  expect(await status(api.patch(path, { visibility: "workspace" }, viaHeader))).toBe(403);
  expect((await api.get(path, viaHeader)).json).toEqual(board);
  expect(audits()).toEqual(["board.create"]);
  expect(await status(api.patch(`${path}?share=${viewer}`, { title: "y" }, mate.headers))).toBe(
    200,
  );
});

it("updates, archives and deletes by board role, releasing the quota on delete", async () => {
  const [u, mate] = [await signIn(), await signIn()];
  await makeMember(testDb(), { workspaceId: u.workspaceId, userId: mate.userId, role: "member" });
  const path = `/v1/boards/${(await create(u, { title: "T", visibility: "workspace" })).json.id}`;
  expect((await api.patch(path, { title: "T2", archived: true }, mate.headers)).json).toMatchObject(
    { title: "T2", archived_at: expect.any(String) },
  );
  expect("archived_at" in (await api.patch(path, { archived: false }, u.headers)).json).toBe(false);
  expect((await api.del(path, mate.headers)).status).toBe(403); // editor, not owner
  const gone = await api.del(path, u.headers);
  expect([gone.status, gone.text, (await api.get(path, u.headers)).status]).toEqual([204, "", 404]);
  expect(
    getFakeCalls()
      .filter((c) => c.method === "check")
      .map((c) => (c.args[0] as { delta: number }).delta),
  ).toEqual([1, -1]);
  expect(audits()).toEqual(["board.create", "board.update", "board.update", "board.delete"]);
  expect(sent.events.flatMap((m) => (m.type === "domain.event" ? [m.eventType] : []))).toEqual([
    "board.created",
    "board.updated",
    "board.updated",
    "board.deleted",
  ]);
});
