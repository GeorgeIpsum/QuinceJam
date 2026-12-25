import type { CommonVars } from "@quincejam/log";
import type { EventsMessage } from "@quincejam/protocol/queue";

export interface RtEnv extends CommonVars {
  BOARD_ROOM: DurableObjectNamespace; // self
  WORKSPACE_METER: DurableObjectNamespace; // self
  SIGNALING: DurableObjectNamespace; // self
  BLOBS?: R2Bucket;
  EVENTS: Queue<EventsMessage>;
  HYPERDRIVE: Hyperdrive; // WorkspaceMeter only; points at the nocache config (D8)
  BLOB_DRIVER?: "r2" | "s3" | "memory";
  TICKET_SECRET: string;
  TICKET_SECRET_PREV?: string;
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_FORCE_PATH_STYLE?: "true" | "false";
}
