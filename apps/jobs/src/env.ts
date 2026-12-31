import type { CommonVars } from "@quincejam/log";
import type { WebhooksMessage } from "@quincejam/protocol/queue";

export interface JobsEnv extends CommonVars {
  HYPERDRIVE: Hyperdrive; // points at the nocache config (D8)
  BLOBS?: R2Bucket;
  AI?: Ai | Fetcher;
  BOARD_ROOM: DurableObjectNamespace; // script_name qj-rt
  WORKSPACE_METER: DurableObjectNamespace; // script_name qj-rt
  WEBHOOKS: Queue<WebhooksMessage>; // producer, for fan-out (D10)
  BLOB_DRIVER?: "r2" | "s3" | "memory";
  QJ_AI_DRIVER?: "workers-ai" | "ai-shim" | "none";
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_FORCE_PATH_STYLE?: "true" | "false";
}
