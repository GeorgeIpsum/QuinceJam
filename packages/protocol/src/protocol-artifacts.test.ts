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

/** Paths of the objects that forbid unknown keys, nested ones included. */
const closedObjects = (v: unknown, path = "#"): string[] => {
  if (typeof v !== "object" || v === null) return [];
  const here = "additionalProperties" in v && v.additionalProperties === false ? [path] : [];
  return [...here, ...Object.entries(v).flatMap(([k, x]) => closedObjects(x, `${path}/${k}`))];
};

describe("json-schema", () => {
  it.each([
    ["frames", ["ErrorFrameBody", "HelloBody", "LeaveBody", "Peer", "PresenceBody", "SignalBody"]],
    [
      "queue",
      [
        "AuditRecordMessage",
        "BoardSnapshottedMessage",
        "DomainEventMessage",
        "EventsMessage",
        "HealthPingMessage",
        "UsageRecordMessage",
        "WebhookDeliverMessage",
        "WebhooksMessage",
      ],
    ],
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
  it.each(["frames", "queue", "webhooks"])(
    "%s.schema.json lets every object gain keys, as the versioning rule requires",
    (name) => {
      expect(closedObjects(schema(name))).toEqual([]);
    },
  );
  it("byte fields are marked as msgpack bin", () => {
    expect(schema("frames").$defs.HelloBody.properties.vv).toEqual({
      type: "array",
      items: { type: "integer", minimum: 0, maximum: 255 },
      "x-msgpack": "bin",
    });
  });
  it("HelloBody refs Peer; EventsMessage is a oneOf of refs; WebhooksMessage is an alias", () => {
    expect(schema("frames").$defs.HelloBody.properties.peers.items).toEqual({
      $ref: "#/$defs/Peer",
    });
    expect(schema("queue").$defs.EventsMessage.oneOf).toHaveLength(5);
    expect(schema("queue").$defs.WebhooksMessage).toEqual({
      $ref: "#/$defs/WebhookDeliverMessage",
    });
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
    for (const s of [
      "1,048,576 bytes",
      "120 frames per second",
      "`ping`",
      "`pong`",
      "protocol version is `1`",
      "/v1/boards/{boardId}/ws?ticket=",
      "/v1/rooms/{roomId}/signal?ticket=",
      "/v1/boards/{boardId}/snapshot",
      "/v1/boards/{boardId}/updates",
      "2 seconds",
      "50 to 100 ms",
    ]) {
      expect(doc).toContain(s);
    }
  });
});
