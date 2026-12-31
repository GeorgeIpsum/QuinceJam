import { env } from "cloudflare:workers";
import { boardAcl } from "@quincejam/db";
import { makeApiKey, makeMember, makeShareLink } from "@quincejam/db/testing";
import { type MeterCheckInput, workspaceMeterStub } from "@quincejam/protocol/rpc";
import { getFakeCalls, setFakeMeter } from "@quincejam/protocol/testing";
import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import type { ApiEnv } from "../src/env";
import {
  api,
  audits,
  bearer,
  intercept,
  meterDeltas,
  type Res,
  reset,
  sent,
  signIn,
  testDb,
  UUID_V7,
  withLogs,
} from "./helpers";

const QUOTA = "boards.max_per_workspace";

const create = (
  u: { headers: Record<string, string> },
  body: object = { title: "Roadmap Q1" },
  bindings?: Partial<ApiEnv>,
) => api.post("/v1/boards", body, u.headers, bindings);
const titles = (r: Res) => (r.json.items as { title: string }[]).map((b) => b.title);
/** How often every socket of a board was closed since the last `reset()`. */
const revocations = () =>
  getFakeCalls().filter((c) => c.kind === "board" && c.method === "revokeAll").length;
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
  expect(meterDeltas()).toEqual([1, -1]);
  expect(audits()).toEqual(["board.create", "board.update", "board.update", "board.delete"]);
  expect(sent.events.flatMap((m) => (m.type === "domain.event" ? [m.eventType] : []))).toEqual([
    "board.created",
    "board.updated",
    "board.updated",
    "board.deleted",
  ]);
});

it("answers 201 and keeps the unit when the events queue fails after the board is committed", async () => {
  const u = await signIn();
  const EVENTS = {
    async send() {
      throw new Error("queue down");
    },
  } as unknown as Queue<never>;
  const { res, errors } = await withLogs(() => create(u, { title: "T" }, { EVENTS }));
  expect([res.status, res.json.title]).toEqual([201, "T"]);
  expect(meterDeltas()).toEqual([1]);
  expect((await api.get(`/v1/boards/${res.json.id}`, u.headers)).status).toBe(200);
  const lost = {
    msg: "could not queue an event",
    wid: u.workspaceId,
    err: { message: "queue down" },
  };
  expect(errors).toMatchObject([
    { ...lost, type: "audit.record", name: "board.create" },
    { ...lost, type: "domain.event", name: "board.created" },
  ]);
});

it("answers 204 when the meter fails after the board is deleted, and logs the unit it could not release", async () => {
  const u = await signIn();
  const paths: string[] = [];
  for (const title of ["a", "b", "c"])
    paths.push(`/v1/boards/${(await create(u, { title })).json.id}`);
  const del = (path: string, release: (attempt: number) => Promise<unknown> | undefined) => {
    let attempts = 0;
    const WORKSPACE_METER = intercept(env.WORKSPACE_METER, "check", ({ delta }: MeterCheckInput) =>
      delta < 0 ? release(++attempts) : undefined,
    );
    return withLogs(() => api.del(path, u.headers, { WORKSPACE_METER }));
  };
  const unit = { wid: u.workspaceId, feature: QUOTA, delta: 1 };
  const down = () => Promise.reject(new Error("meter down"));

  const failed = await del(paths[0] ?? "", down);
  expect([failed.res.status, (await api.get(paths[0] ?? "", u.headers)).status]).toEqual([
    204, 404,
  ]);
  expect(failed.errors).toMatchObject([
    { msg: "could not release an entitlement unit", ...unit, err: { message: "meter down" } },
  ]);
  expect(audits().at(-1)).toBe("board.delete");

  // One failure is retried, and the release goes through.
  const retried = await del(paths[1] ?? "", (attempt) => (attempt === 1 ? down() : undefined));
  expect([retried.res.status, retried.errors, meterDeltas()]).toEqual([204, [], [1, 1, 1, -1]]);

  const refused = await del(paths[2] ?? "", async () => ({ ok: false, used: 3, limit: 1 }));
  expect(refused.res.status).toBe(204);
  expect(refused.errors).toMatchObject([
    { msg: "the meter refused a release", ...unit, used: 3, limit: 1 },
  ]);
});

it("releases a unit on delete while the workspace is above a lowered limit", async () => {
  const u = await signIn();
  const paths: string[] = [];
  for (const title of ["a", "b", "c"])
    paths.push(`/v1/boards/${(await create(u, { title })).json.id}`);
  setFakeMeter({ limits: { [QUOTA]: 1 } }); // as after a downgrade
  const { res, errors } = await withLogs(() => api.del(paths[0] ?? "", u.headers));
  expect([res.status, errors]).toEqual([204, []]);
  const meter = workspaceMeterStub(env.WORKSPACE_METER, u.workspaceId);
  expect(await meter.check({ workspaceId: u.workspaceId, feature: QUOTA, delta: 0 })).toEqual({
    ok: true,
    used: 2,
    limit: 1,
  });
  const over = await create(u);
  expect([over.status, over.json.current, over.json.limit]).toEqual([429, 2, 1]);
});

it("closes the sockets of a board once when it is deleted", async () => {
  const u = await signIn();
  const path = `/v1/boards/${(await create(u)).json.id}`;
  expect(revocations()).toBe(0);
  expect([(await api.del(path, u.headers)).status, revocations()]).toEqual([204, 1]);
  expect([(await api.del(path, u.headers)).status, revocations()]).toEqual([404, 1]);
});

it("closes the sockets of a board when it leaves the workspace's view or is archived, and only then", async () => {
  setFakeMeter({ limits: { [QUOTA]: null } });
  const u = await signIn();
  /** The number of revocations that the PATCHes cause, one after the other, on a new board. */
  const caused = async (visibility: string, ...bodies: object[]) => {
    const path = `/v1/boards/${(await create(u, { title: "T", visibility })).json.id}`;
    const counts: number[] = [];
    for (const body of bodies) {
      const before = revocations();
      expect((await api.patch(path, body, u.headers)).status).toBe(200);
      counts.push(revocations() - before);
    }
    return counts;
  };

  expect(await caused("workspace", { visibility: "private" })).toEqual([1]);
  expect(await caused("workspace", { visibility: "link" })).toEqual([1]);
  expect(
    await caused(
      "workspace",
      { title: "T2" },
      { visibility: "workspace" },
      { title: "T3", visibility: "workspace" },
    ),
  ).toEqual([0, 0, 0]);
  expect(
    await caused(
      "private",
      { visibility: "workspace" },
      { visibility: "private" },
      { visibility: "link" }, // private to link: no member had a role through the visibility
      { visibility: "private" },
    ),
  ).toEqual([0, 1, 0, 0]);

  expect(
    await caused("private", { archived: true }, { archived: true }, { archived: false }),
  ).toEqual([1, 0, 0]);
  // Both reasons in one request are one call.
  expect(await caused("workspace", { archived: true, visibility: "private" })).toEqual([1]);
  expect(await caused("workspace", { archived: true }, { visibility: "private" })).toEqual([1, 1]);
});

it("answers and audits a delete, an archive and a change of visibility when the room cannot be reached, retrying once", async () => {
  setFakeMeter({ limits: { [QUOTA]: null } });
  const u = await signIn();
  const down = () => Promise.reject(new Error("room down"));
  const room = (revokeAll: (attempt: number) => Promise<unknown> | undefined) => {
    let attempts = 0;
    return { BOARD_ROOM: intercept(env.BOARD_ROOM, "revokeAll", () => revokeAll(++attempts)) };
  };
  const requests: [status: number, send: (path: string, env: Partial<ApiEnv>) => Promise<Res>][] = [
    [200, (path, bindings) => api.patch(path, { visibility: "private" }, u.headers, bindings)],
    [200, (path, bindings) => api.patch(path, { archived: true }, u.headers, bindings)],
    [204, (path, bindings) => api.del(path, u.headers, bindings)],
  ];
  for (const [status, send] of requests) {
    const id = (await create(u, { title: "T", visibility: "workspace" })).json.id;
    const failed = await withLogs(() => send(`/v1/boards/${id}`, room(down)));
    expect(failed.res.status).toBe(status);
    expect(failed.errors).toMatchObject([
      { msg: "could not revoke board sockets", bid: id, err: { message: "room down" } },
    ]);
    expect(audits().at(-1)).toBe(status === 204 ? "board.delete" : "board.update");
    expect(revocations()).toBe(0);
  }

  // One failure is retried, and the call goes through.
  const id = (await create(u)).json.id;
  const retried = await withLogs(() =>
    api.del(
      `/v1/boards/${id}`,
      u.headers,
      room((attempt) => (attempt === 1 ? down() : undefined)),
    ),
  );
  expect([retried.res.status, retried.errors, revocations()]).toEqual([204, [], 1]);
});

it("sees one before and one after of a board in every change, so that concurrent changes revoke once", async () => {
  const u = await signIn();
  const path = `/v1/boards/${(await create(u, { title: "T", visibility: "workspace" })).json.id}`;
  const all = await Promise.all(
    Array.from({ length: 4 }, () => api.patch(path, { visibility: "private" }, u.headers)),
  );
  expect(all.map((res) => res.status)).toEqual([200, 200, 200, 200]);
  expect(revocations()).toBe(1);
});
