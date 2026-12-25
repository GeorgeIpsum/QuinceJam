import { QjError } from "@quincejam/protocol/errors";
import { createNudgeMessenger } from "./cloudflare/nudge-messenger";
import { createR2Blobs } from "./cloudflare/r2-blobs";
import { createWorkersAi } from "./cloudflare/workers-ai";
import { createConsoleMessenger } from "./console/console-messenger";
import { withOutbox } from "./outbox";
import { createAiShim } from "./selfhost/ai-shim";
import { createS3Blobs } from "./selfhost/s3-blobs";
import { createSmtpRelayMessenger } from "./selfhost/smtp-relay-messenger";
import { createMemoryBlobs } from "./test/memory-blobs";
import { createTestMessenger } from "./test/test-messenger";

export { nudgeMessengerWith } from "./cloudflare/nudge-messenger";
export { DEFAULT_AI_MODEL } from "./cloudflare/workers-ai";
export { withOutbox } from "./outbox";

export type MessageTemplate =
  "magic-link" | "email-otp" | "verify-email" | "reset-password" | "workspace-invite" | "mention";
export type MessageChannel = "email" | "sms";
export type MessengerDriver = "nudge" | "smtp-relay" | "console" | "test";
export interface MessengerSendInput {
  template: MessageTemplate;
  channel: MessageChannel;
  to: string; // email address or E.164 phone
  tags: Record<string, string>;
  idempotencyKey: string;
}
export interface Messenger {
  readonly driver: MessengerDriver;
  send(input: MessengerSendInput): Promise<{ id: string | null }>;
}

export type AiDriver = "workers-ai" | "ai-shim" | "none";
export interface AiRunInput {
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  model?: string;
  maxTokens?: number;
  temperature?: number;
}
export interface AiRunResult {
  text: string;
  model: string;
  units: number;
}
export interface AiPort {
  readonly driver: AiDriver;
  readonly enabled: boolean;
  run(input: AiRunInput): Promise<AiRunResult>; // driver "none" throws QjError("CAPABILITY_DISABLED")
}

export type BlobDriver = "r2" | "s3" | "memory";
export type BlobBody = ArrayBuffer | Uint8Array | string;
export interface BlobHead {
  key: string;
  size: number;
  etag: string | null;
  contentType: string | null;
  uploadedAt: Date | null;
}
export interface BlobObject extends BlobHead {
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}
export interface Blobs {
  readonly driver: BlobDriver;
  get(key: string): Promise<BlobObject | null>;
  head(key: string): Promise<BlobHead | null>;
  put(key: string, body: BlobBody, opts?: { contentType?: string }): Promise<BlobHead>;
  delete(keys: string | string[]): Promise<void>;
  list(opts: {
    prefix: string;
    cursor?: string;
    limit?: number;
  }): Promise<{ objects: BlobHead[]; cursor: string | null }>;
  presignPut(
    key: string,
    opts: { contentType: string; expiresIn: number },
  ): Promise<{ url: string; headers: Record<string, string> }>;
  presignGet(key: string, opts: { expiresIn: number }): Promise<{ url: string }>;
}

export interface AdaptersEnv {
  QJ_RUNTIME?: string;
  QJ_ENV?: string;
  QJ_OUTBOX?: string;
  MESSENGER_DRIVER?: string;
  NUDGE_API_KEY?: string;
  NUDGE_BASE_URL?: string;
  MAILRELAY_URL?: string;
  QJ_AI_DRIVER?: string;
  AI?: unknown;
  BLOB_DRIVER?: string;
  BLOBS?: unknown;
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_FORCE_PATH_STYLE?: string;
  S3_PUBLIC_ENDPOINT?: string;
}

// Drivers are chosen from env values only, never by probing a binding for methods: a
// service-binding stub answers to every method name. An empty variable counts as unset.

export function getMessenger(env: AdaptersEnv): Messenger {
  const messenger = selectMessenger(env);
  return env.QJ_OUTBOX === "1" ? withOutbox(messenger, env) : messenger;
}

function selectMessenger(env: AdaptersEnv): Messenger {
  const driver = env.MESSENGER_DRIVER || (env.NUDGE_API_KEY ? "nudge" : "console");
  switch (driver) {
    case "nudge":
      return createNudgeMessenger(env);
    case "smtp-relay":
      return createSmtpRelayMessenger(env);
    case "console":
      return createConsoleMessenger(env);
    case "test":
      return createTestMessenger();
    default:
      throw new Error(`unknown messenger driver: ${driver}`);
  }
}

const disabledAi: AiPort = {
  driver: "none",
  enabled: false,
  async run() {
    throw new QjError("CAPABILITY_DISABLED");
  },
};

export function getAI(env: AdaptersEnv): AiPort {
  const driver =
    env.QJ_AI_DRIVER || (env.QJ_RUNTIME === "cloudflare" && env.AI ? "workers-ai" : "none");
  switch (driver) {
    case "workers-ai":
      return createWorkersAi(env);
    case "ai-shim":
      return createAiShim(env);
    case "none":
      return disabledAi;
    default:
      throw new Error(`unknown ai driver: ${driver}`);
  }
}

const memoryBlobs = createMemoryBlobs();

async function noBlobDriver(): Promise<never> {
  throw new QjError("INTERNAL", "no blob driver configured");
}

const unconfiguredBlobs: Blobs = {
  driver: "r2", // the port has no "none" driver; this is the one a BLOBS binding would select
  get: noBlobDriver,
  head: noBlobDriver,
  put: noBlobDriver,
  delete: noBlobDriver,
  list: noBlobDriver,
  presignPut: noBlobDriver,
  presignGet: noBlobDriver,
};

export function getBlobs(env: AdaptersEnv): Blobs {
  const driver = env.BLOB_DRIVER || (env.BLOBS ? "r2" : undefined);
  switch (driver) {
    case "r2":
      return createR2Blobs(env);
    case "s3":
      return createS3Blobs(env);
    case "memory":
      return memoryBlobs;
    case undefined:
      return unconfiguredBlobs;
    default:
      throw new Error(`unknown blob driver: ${driver}`);
  }
}
