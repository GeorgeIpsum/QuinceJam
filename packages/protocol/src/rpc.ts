import type { Entitlements, FeatureKey } from "@quincejam/entitlements";

export interface RpcMeta {
  reqId?: string;
}
export type LoroFrontiers = { peer: string; counter: number }[];

export interface BoardRoomStats {
  boardId: string | null; // null until the first ticket has been seen
  workspaceId: string | null;
  sockets: number;
  editors: number;
  pendingBytes: number;
  sizeBytes: number;
  snapshotSeq: number;
  snapshotKey: string | null;
  updateRows: number;
  dbBytes: number;
  engineLoaded: boolean;
}
export interface BoardRoomRpc {
  /** Closes every socket tagged u:{uid} with code 4401. */
  revoke(uid: string, meta?: RpcMeta): Promise<{ closed: number }>;
  /**
   * Closes every live socket with a fatal REVOKED error and code 4401, and from then on refuses
   * every ticket issued up to this moment (`iat` not after the room's clock, in whole seconds).
   */
  revokeAll(meta?: RpcMeta): Promise<{ closed: number }>;
  stats(meta?: RpcMeta): Promise<BoardRoomStats>;
  /** Foundation: frontiers must be null (current state). Forces a snapshot to blobs and returns its key. Non-null throws NOT_IMPLEMENTED. */
  exportAt(
    frontiers: LoroFrontiers | null,
    meta?: RpcMeta,
  ): Promise<{ key: string; seq: number; sizeBytes: number }>;
  /** Re-reads limits from the WorkspaceMeter and rewrites `lim` in every socket attachment. */
  refreshEntitlements(meta?: RpcMeta): Promise<void>;
}

export interface MeterCheckInput {
  workspaceId: string;
  feature: FeatureKey;
  delta: number;
  userId?: string;
}
export interface MeterCheckResult {
  ok: boolean;
  used: number;
  limit: number | null;
}
export interface WorkspaceMeterStats {
  workspaceId: string | null;
  planId: string | null;
  counters: { featureKey: string; periodStart: string; qty: number; dirty: boolean }[];
  entitlementsFetchedAt: number | null;
  alarmAt: number | null;
}
export interface WorkspaceMeterRpc {
  /** If used + delta is within the limit, adds delta to the counter and returns ok: true. delta 0 only reads. A negative delta releases. */
  check(input: MeterCheckInput, meta?: RpcMeta): Promise<MeterCheckResult>;
  getEntitlements(
    input: { workspaceId: string; userId?: string },
    meta?: RpcMeta,
  ): Promise<Entitlements>;
  invalidate(input: { workspaceId: string }, meta?: RpcMeta): Promise<void>;
  flush(meta?: RpcMeta): Promise<{ flushed: number }>;
  stats(meta?: RpcMeta): Promise<WorkspaceMeterStats>;
}

export interface SignalingInfo {
  open: boolean;
  hostUid: string | null;
  workspaceId: string | null;
  peers: number;
}
export interface SignalingRpc {
  info(meta?: RpcMeta): Promise<SignalingInfo>;
  close(reason: string, meta?: RpcMeta): Promise<{ closed: number }>;
}

export interface DoNamespaceLike {
  idFromName(name: string): unknown;
  get(id: never): unknown;
}

export function boardRoomStub(ns: DoNamespaceLike, boardId: string): BoardRoomRpc {
  return ns.get(ns.idFromName(boardId) as never) as BoardRoomRpc;
}

export function workspaceMeterStub(ns: DoNamespaceLike, workspaceId: string): WorkspaceMeterRpc {
  return ns.get(ns.idFromName(workspaceId) as never) as WorkspaceMeterRpc;
}

export function signalingStub(ns: DoNamespaceLike, roomId: string): SignalingRpc {
  return ns.get(ns.idFromName(roomId) as never) as SignalingRpc;
}
