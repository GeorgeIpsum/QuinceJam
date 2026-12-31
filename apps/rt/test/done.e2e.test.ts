import { env, exports } from "cloudflare:workers";
import { frame } from "@quincejam/protocol/frames";
import { BoardSnapshottedMessageSchema } from "@quincejam/protocol/queue";
import { uuidv7 } from "uuidv7";
import { expect, it, vi } from "vitest";
import { edit, newDoc, textOf } from "./helpers/loro";
import { boardDo, ticket, type Who } from "./helpers/room";
import { TestSocket } from "./helpers/socket";
import { captureEvents } from "./helpers/spies";

const blobs = env.BLOBS as R2Bucket;

const connect = async (id: string, who: Who) => {
  const res = await exports.default.fetch(
    `http://rt.test/v1/boards/${id}/ws?ticket=${await ticket(id, who)}`,
    { headers: { Upgrade: "websocket" } },
  );
  return res.status === 101 ? new TestSocket(res.webSocket as WebSocket) : res;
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
    code: "ENTITLEMENT_EXCEEDED",
    message: expect.any(String),
    feature_key: "board.max_concurrent_editors",
    current: 2,
    limit: 2,
  });

  // byte-limit rejection: the standard error as a non-fatal ERROR frame
  a.send(frame.update(edit(docA, "x".repeat(8_000))));
  const err = await a.next("error");
  expect(err.fatal).toBe(false);
  expect(err.error).toMatchObject({
    code: "ENTITLEMENT_EXCEEDED",
    feature_key: "board.max_bytes",
    limit: 4_096,
  });
  await b.none("update");

  // a snapshot lands in blobs and jobs is told about it
  a.close();
  b.close();
  const key = `boards/${id}/snap/1.loro`;
  await vi.waitFor(async () => expect(await blobs.head(key)).not.toBeNull(), {
    timeout: 5_000,
  });
  expect(
    textOf([new Uint8Array(await ((await blobs.get(key)) as R2ObjectBody).arrayBuffer())]),
  ).toBe("hello world");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  const msg = BoardSnapshottedMessageSchema.parse(events[0]);
  expect(msg).toMatchObject({ boardId: id, workspaceId: wid, key, seq: 1 });
});
