import type { DocCodec } from "@quincejam/protocol/constants";

export interface SyncEngine {
  ingest(bytes: Uint8Array, author: string): { accepted: boolean; broadcast: boolean };
  since(vv: Uint8Array): Uint8Array | null; // null => caller sends a full snapshot
  snapshot(): Uint8Array;
  versionVector(): Uint8Array;
  frontiers(): unknown;
}
export interface SyncEngineFactory {
  readonly codec: DocCodec;
  loadFrom(snapshot: Uint8Array | null, updates: Uint8Array[]): SyncEngine;
}
