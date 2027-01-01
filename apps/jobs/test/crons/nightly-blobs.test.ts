import { boards, recordAudit } from "@quincejam/db";
import { blobKeys } from "@quincejam/db/keys";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { exportAudit } from "../../src/crons/audit-export";
import {
  gcSnapshots,
  SNAPSHOT_GC_GRACE_HOURS,
  SNAPSHOT_GC_LOOKBACK_DAYS,
  SNAPSHOT_KEEP_PREVIOUS,
  snapshotKeysToDelete,
} from "../../src/crons/snapshot-gc";
import { type Harness, harness, listKeys, NOW, readBlobText, seedWorkspace } from "../helpers";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(() => h.close());

const old = new Date(NOW.getTime() - 25 * 3_600_000);
const fresh = new Date(NOW.getTime() - 23 * 3_600_000);
const key = (seq: number) => `boards/b1/snap/${seq}.loro`;

it("keeps the current snapshot, newer ones and two predecessors; honours the 24 h grace", () => {
  const objects = [1, 2, 3, 4, 5, 6].map((seq) => ({ key: key(seq), uploadedAt: old }));
  expect(snapshotKeysToDelete(objects, 5, NOW)).toEqual([key(1), key(2)]);
  expect(
    snapshotKeysToDelete([{ key: key(1), uploadedAt: fresh }, ...objects.slice(1)], 5, NOW),
  ).toEqual([key(2)]);
  expect(
    snapshotKeysToDelete(
      [
        { key: key(1), uploadedAt: null },
        { key: "boards/b1/thumb.png", uploadedAt: old },
        ...objects.slice(1),
      ],
      5,
      NOW,
    ),
  ).toEqual([key(2)]);
  expect([SNAPSHOT_KEEP_PREVIOUS, SNAPSHOT_GC_GRACE_HOURS, SNAPSHOT_GC_LOOKBACK_DAYS]).toEqual([
    2, 24, 2,
  ]);
});

it("deletes superseded snapshot blobs of recently edited boards only", async () => {
  // Makes blobs uploaded just now older than the grace.
  const later = new Date(Date.now() + 48 * 3_600_000);
  h = await harness({ now: () => later });
  const active = await seedWorkspace(h.db);
  const idle = await seedWorkspace(h.db);
  for (const [w, edited] of [
    [active, new Date(later.getTime() - 3_600_000)],
    [idle, new Date(later.getTime() - 3 * 86_400_000)],
  ] as const) {
    for (const seq of [1, 2, 3, 4]) {
      await h.deps.blobs.put(blobKeys.boardSnapshot(w.boardId, seq), "x");
    }
    await h.db
      .update(boards)
      .set({
        snapshotSeq: 4,
        snapshotKey: blobKeys.boardSnapshot(w.boardId, 4),
        lastEditedAt: edited,
      })
      .where(eq(boards.id, w.boardId));
  }
  expect(await gcSnapshots(h.deps)).toEqual({ boards: 1, deleted: 1 });
  expect(await listKeys(h.deps, `boards/${active.boardId}/snap/`)).toEqual(
    [2, 3, 4].map((s) => `boards/${active.boardId}/snap/${s}.loro`),
  );
  expect(await listKeys(h.deps, `boards/${idle.boardId}/snap/`)).toHaveLength(4);
});

it("exports each workspace's audit day as ndjson and is repeatable", async () => {
  const a = await seedWorkspace(h.db);
  const b = await seedWorkspace(h.db);
  const audit = (w: typeof a, action: string, at: string) =>
    recordAudit(h.db, {
      workspaceId: w.workspaceId,
      actorType: "user",
      actorId: w.userId,
      action,
      targetType: "board",
      targetId: w.boardId,
      createdAt: new Date(at),
    });
  await audit(a, "board.update", "2026-12-24T23:59:59.000Z");
  await audit(a, "board.create", "2026-12-24T00:00:00.000Z");
  await audit(b, "webhook.create", "2026-12-23T12:00:00.000Z");
  await audit(a, "board.delete", "2026-12-25T00:00:00.000Z"); // today: not exported

  expect(await exportAudit(h.deps)).toEqual({ days: ["2026-12-23", "2026-12-24"], rows: 3 });
  const lines = ((await readBlobText(h.deps, `audit/${a.workspaceId}/2026-12-24.ndjson`)) ?? "")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(lines.map((l) => [l.action, l.created_at])).toEqual([
    ["board.create", "2026-12-24T00:00:00.000Z"],
    ["board.update", "2026-12-24T23:59:59.000Z"],
  ]);
  expect(lines[0]).toMatchObject({
    workspace_id: a.workspaceId,
    actor_type: "user",
    actor_id: a.userId,
    target_type: "board",
    target_id: a.boardId,
    meta: {},
  });
  expect(lines[0]).not.toHaveProperty("ip");
  expect(await listKeys(h.deps, "audit/")).toEqual(
    [`audit/${a.workspaceId}/2026-12-24.ndjson`, `audit/${b.workspaceId}/2026-12-23.ndjson`].sort(),
  );

  const before = await readBlobText(h.deps, `audit/${a.workspaceId}/2026-12-24.ndjson`);
  await exportAudit(h.deps);
  expect(await readBlobText(h.deps, `audit/${a.workspaceId}/2026-12-24.ndjson`)).toBe(before);
});
