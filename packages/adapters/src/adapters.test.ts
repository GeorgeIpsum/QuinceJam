import { createHash } from "node:crypto";
import { createFakeTransport, createNudgeClient } from "@tilli.dev/nudge.js";
import { afterEach, expect, it, vi } from "vitest";
import { createR2Blobs } from "./cloudflare/r2-blobs";
import {
  getAI,
  getBlobs,
  getMessenger,
  type MessageTemplate,
  type MessengerSendInput,
  nudgeMessengerWith,
} from "./index";
import { createMemoryBlobs, createTestAi, getTestOutbox, resetTestOutbox } from "./testing";

const msg: MessengerSendInput = {
  template: "magic-link",
  channel: "email",
  to: "A@B.test",
  tags: { url: "http://web.test/x" },
  idempotencyKey: "magic-link:abc",
};
afterEach(() => {
  resetTestOutbox();
  vi.restoreAllMocks();
});

it("selects every driver by env, never by probing", () => {
  expect(getMessenger({}).driver).toBe("console");
  expect(getMessenger({ NUDGE_API_KEY: "k" }).driver).toBe("nudge");
  expect(getMessenger({ NUDGE_API_KEY: "k", MESSENGER_DRIVER: "console" }).driver).toBe("console");
  expect(() => getMessenger({ MESSENGER_DRIVER: "smtp-relay" })).toThrow(
    "not implemented: plan 07",
  );
  expect(() => getMessenger({ MESSENGER_DRIVER: "pigeon" })).toThrow(/unknown messenger driver/i);
  expect(getBlobs({ BLOB_DRIVER: "memory" })).toBe(getBlobs({ BLOB_DRIVER: "memory" })); // one store per isolate
  expect(getBlobs({ BLOBS: {} }).driver).toBe("r2");
  expect(() => getBlobs({ BLOB_DRIVER: "s3" })).toThrow("not implemented: plan 07");
  expect(getAI({ QJ_RUNTIME: "selfhost", AI: {} }).driver).toBe("none");
  expect(getAI({ QJ_RUNTIME: "cloudflare", AI: {}, QJ_AI_DRIVER: "none" }).driver).toBe("none");
  expect(getAI({ QJ_RUNTIME: "cloudflare", AI: {} }).driver).toBe("workers-ai");
  expect(() => getAI({ QJ_AI_DRIVER: "ai-shim" })).toThrow("not implemented: plan 07");
});
it("maps the port onto sendByTemplate and adds app_name", async () => {
  const fake = createFakeTransport({
    templates: [{ externalRef: "magic-link", channel: "email", mergeTags: ["app_name", "url"] }],
  });
  await nudgeMessengerWith(createNudgeClient({ apiKey: "k", transport: fake }), "nudge").send(msg);
  expect(fake.sent).toEqual([
    {
      externalRef: "magic-link",
      channel: "email",
      to: { email: "A@B.test" },
      mergeTags: { app_name: "QuinceJam", url: "http://web.test/x" },
      idempotencyKey: "magic-link:abc",
    },
  ]);
});
it("test driver knows the six templates and records port inputs", async () => {
  const tags = {
    "magic-link": { url: "u" },
    "email-otp": { code: "123456", purpose: "sign-in" },
    "verify-email": { url: "u" },
    "reset-password": { url: "u" },
    "workspace-invite": { url: "u", workspace_name: "W", inviter_name: "I" },
    mention: { url: "u", board_title: "B", actor_name: "A" },
  };
  const messenger = getMessenger({ MESSENGER_DRIVER: "test" });
  for (const [template, t] of Object.entries(tags))
    await messenger.send({ ...msg, template: template as MessageTemplate, tags: t });
  expect(getTestOutbox().map((m) => [m.template, m.tags])).toEqual(Object.entries(tags));
});
it("console driver prints exactly one line with the link", async () => {
  const lines: string[] = [];
  for (const fn of ["log", "info"] as const)
    vi.spyOn(console, fn).mockImplementation((l: unknown) => void lines.push(String(l)));
  expect(await getMessenger({ MESSENGER_DRIVER: "console" }).send(msg)).toEqual({ id: null });
  const printed = lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "messenger.console");
  expect(printed).toMatchObject([
    { lvl: "info", template: "magic-link", to: "A@B.test", tags: { url: "http://web.test/x" } },
  ]);
});
it("outbox decorator stores the last message per lowercased recipient", async () => {
  const env = { MESSENGER_DRIVER: "test", QJ_OUTBOX: "1", BLOB_DRIVER: "memory" };
  await getMessenger(env).send(msg);
  const key = `outbox/${createHash("sha256").update("a@b.test").digest("hex")}.json`;
  expect(JSON.parse((await (await getBlobs(env).get(key))?.text()) ?? "null")).toEqual(msg);
});
it("memory blobs round trip, list by prefix and paginate; no driver fails at first use", async () => {
  const b = createMemoryBlobs();
  expect(
    await b.put("boards/b1/snap/1.loro", new Uint8Array([1, 2, 3]), {
      contentType: "application/octet-stream",
    }),
  ).toMatchObject({
    key: "boards/b1/snap/1.loro",
    size: 3,
    contentType: "application/octet-stream",
  });
  await b.put("boards/b1/snap/2.loro", "abcd");
  await b.put("boards/b2/snap/1.loro", "x");
  expect(
    new Uint8Array((await (await b.get("boards/b1/snap/1.loro"))?.arrayBuffer()) ?? []),
  ).toEqual(new Uint8Array([1, 2, 3]));
  expect([await b.get("missing"), await b.head("missing")]).toEqual([null, null]);
  const page1 = await b.list({ prefix: "boards/b1/", limit: 1 });
  const page2 = await b.list({ prefix: "boards/b1/", limit: 1, cursor: page1.cursor ?? "" });
  expect([page1.objects[0]?.key, page2.objects[0]?.key, page2.cursor]).toEqual([
    "boards/b1/snap/1.loro",
    "boards/b1/snap/2.loro",
    null,
  ]);
  await b.delete(["boards/b1/snap/1.loro", "boards/b1/snap/2.loro"]);
  expect((await b.list({ prefix: "boards/b1/" })).objects).toEqual([]);
  await expect(getBlobs({}).get("k")).rejects.toThrow(/no blob driver/i);
});
it("r2 presigns only with S3 credentials", async () => {
  await expect(
    createR2Blobs({ BLOBS: {} }).presignGet("k", { expiresIn: 900 }),
  ).rejects.toMatchObject({ code: "CAPABILITY_DISABLED" });
  const signed = createR2Blobs({
    BLOBS: {},
    S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    S3_BUCKET: "qj-blobs",
    S3_ACCESS_KEY_ID: "id",
    S3_SECRET_ACCESS_KEY: "s",
  });
  const put = await signed.presignPut("uploads/w1/a.png", {
    contentType: "image/png",
    expiresIn: 900,
  });
  const url = new URL(put.url);
  expect(url.origin + url.pathname).toBe(
    "https://acct.r2.cloudflarestorage.com/qj-blobs/uploads/w1/a.png",
  );
  expect([url.searchParams.get("X-Amz-Expires"), put.headers]).toEqual([
    "900",
    { "content-type": "image/png" },
  ]);
  expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
});
it("AI port: none is disabled, workers-ai maps run()", async () => {
  const none = getAI({ QJ_RUNTIME: "cloudflare" });
  expect([none.driver, none.enabled]).toEqual(["none", false]);
  await expect(none.run({ messages: [] })).rejects.toMatchObject({
    code: "CAPABILITY_DISABLED",
    status: 501,
  });
  const run = vi.fn(async () => ({
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "hi", refusal: null },
        finish_reason: "stop",
      },
    ],
  }));
  const messages = [{ role: "user" as const, content: "x" }];
  expect(
    await getAI({ QJ_RUNTIME: "cloudflare", AI: { run } }).run({ messages, maxTokens: 64 }),
  ).toEqual({ text: "hi", model: "@cf/google/gemma-4-26b-a4b-it", units: 1 });
  expect(run).toHaveBeenCalledWith("@cf/google/gemma-4-26b-a4b-it", { messages, max_tokens: 64 });
  const legacy = vi.fn(async () => ({ response: "old shape" })); // models that still answer { response }
  expect(
    (
      await getAI({ QJ_RUNTIME: "cloudflare", AI: { run: legacy } }).run({
        messages,
        model: "@cf/other/model",
      })
    ).text,
  ).toBe("old shape");
  expect(await createTestAi("pong").run({ messages })).toMatchObject({ text: "pong", units: 1 });
});
