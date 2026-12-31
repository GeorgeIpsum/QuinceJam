import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  ErrorFrameBodySchema,
  HelloBodySchema,
  LeaveBodySchema,
  PeerSchema,
  PresenceBodySchema,
  SignalBodySchema,
} from "../../packages/protocol/src/frames";
import {
  AuditRecordMessageSchema,
  BoardSnapshottedMessageSchema,
  DomainEventMessageSchema,
  EventsMessageSchema,
  HealthPingMessageSchema,
  UsageRecordMessageSchema,
  WebhookDeliverMessageSchema,
} from "../../packages/protocol/src/queue";
import { WebhookPayloadSchema } from "../../packages/protocol/src/webhooks";

const OUTPUT_DIR = "packages/protocol/json-schema";
const DIALECT = "https://json-schema.org/draft/2020-12/schema";
const ID_BASE = "https://quincejam.com/schemas/";
const root = fileURLToPath(new URL("../../", import.meta.url));

type Defs = Record<string, Record<string, unknown>>;

const defRef = (id: string) => `#/$defs/${id}`;

/** `z.instanceof(Uint8Array)` has no JSON Schema equivalent; generators map this shape to bytes. */
const bytesJsonSchema = () => ({
  type: "array" as const,
  items: { type: "integer" as const, minimum: 0, maximum: 255 },
  "x-msgpack": "bin",
});

/** One `$defs` entry per schema, with every use of a listed schema turned into a local `$ref`. */
function toDefs(schemas: Record<string, z.ZodType>): Defs {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of Object.entries(schemas)) registry.add(schema, { id });
  const result = z.toJSONSchema(registry, {
    target: "draft-2020-12",
    // The output mode closes every object, but a receiver must ignore keys it does not know.
    io: "input",
    uri: defRef,
    unrepresentable: ({ zodSchema }) =>
      zodSchema._zod.def.type === "custom" ? bytesJsonSchema() : "throw",
  });
  return Object.fromEntries(
    Object.entries(result.schemas).map(([id, { $schema: _dialect, $id: _id, ...def }]) => [
      id,
      def,
    ]),
  );
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries.map(([key, child]) => [key, sortKeys(child)]));
}

function write(name: string, defs: Defs): void {
  const file = `${name}.schema.json`;
  const document = sortKeys({ $schema: DIALECT, $id: ID_BASE + file, $defs: defs });
  writeFileSync(`${root}${OUTPUT_DIR}/${file}`, `${JSON.stringify(document, null, 2)}\n`);
  console.log(`gen-protocol: wrote ${OUTPUT_DIR}/${file}`);
}

mkdirSync(root + OUTPUT_DIR, { recursive: true });
write(
  "frames",
  toDefs({
    HelloBody: HelloBodySchema,
    Peer: PeerSchema,
    PresenceBody: PresenceBodySchema,
    LeaveBody: LeaveBodySchema,
    SignalBody: SignalBodySchema,
    ErrorFrameBody: ErrorFrameBodySchema,
  }),
);
write("queue", {
  ...toDefs({
    BoardSnapshottedMessage: BoardSnapshottedMessageSchema,
    UsageRecordMessage: UsageRecordMessageSchema,
    AuditRecordMessage: AuditRecordMessageSchema,
    DomainEventMessage: DomainEventMessageSchema,
    HealthPingMessage: HealthPingMessageSchema,
    EventsMessage: EventsMessageSchema,
    WebhookDeliverMessage: WebhookDeliverMessageSchema,
  }),
  // The same schema object as WebhookDeliverMessage, and a registry holds one id per schema.
  WebhooksMessage: { $ref: defRef("WebhookDeliverMessage") },
});
write("webhooks", toDefs({ WebhookPayload: WebhookPayloadSchema }));
