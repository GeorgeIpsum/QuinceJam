import type { CommonVars } from "@quincejam/log";
import type { EventsMessage, WebhooksMessage } from "@quincejam/protocol/queue";

export interface ApiEnv extends CommonVars {
  HYPERDRIVE: Hyperdrive; // cached config
  HYPERDRIVE_NOCACHE: Hyperdrive; // caching disabled
  BLOBS?: R2Bucket; // absent in self-host (BLOB_DRIVER=s3)
  EVENTS: Queue<EventsMessage>; // qj-events producer
  WEBHOOKS: Queue<WebhooksMessage>; // qj-webhooks producer
  BOARD_ROOM: DurableObjectNamespace; // class BoardRoom, script_name qj-rt
  WORKSPACE_METER: DurableObjectNamespace; // class WorkspaceMeter, script_name qj-rt
  SIGNALING: DurableObjectNamespace; // class Signaling, script_name qj-rt
  AI?: Ai | Fetcher; // Workers AI binding in the cloud, service binding to ai-shim in self-host
  RL_AUTH: RateLimit; // 20 per 60 s
  RL_API_FREE: RateLimit; // 300 per 60 s
  RL_API_PRO: RateLimit; // 3000 per 60 s
  // variables
  TRUSTED_ORIGINS?: string; // comma-separated; PUBLIC_WEB_URL is always trusted
  COOKIE_DOMAIN?: string; // ".quincejam.com"; empty or unset disables cross-subdomain cookies
  MESSENGER_DRIVER?: "nudge" | "smtp-relay" | "console" | "test";
  BLOB_DRIVER?: "r2" | "s3" | "memory";
  QJ_AI_DRIVER?: "workers-ai" | "ai-shim" | "none";
  QJ_OUTBOX?: "1"; // staging, development, test: enables the outbox decorator and /internal/outbox
  GOOGLE_CLIENT_ID?: string;
  GITHUB_CLIENT_ID?: string;
  TURN_KEY_ID?: string;
  NUDGE_BASE_URL?: string;
  // secrets
  BETTER_AUTH_SECRET: string;
  TICKET_SECRET: string;
  TICKET_SECRET_PREV?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_SECRET?: string;
  NUDGE_API_KEY?: string;
  TURN_API_TOKEN?: string;
  // self-host only (set by apps/selfhost/server.ts)
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_FORCE_PATH_STYLE?: "true" | "false";
  S3_PUBLIC_ENDPOINT?: string;
  MAILRELAY_URL?: string; // http://mailrelay:8025
}
