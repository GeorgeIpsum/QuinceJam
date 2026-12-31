// Stand-ins for the realtime Worker's Durable Objects. All state is module-level, so a test and the
// objects it talks to share it. This is the only protocol module that imports `cloudflare:workers`.
import { DurableObject } from "cloudflare:workers";
import { type Entitlements, type FeatureKey, resolveEntitlements } from "@quincejam/entitlements";
import type {
  BoardRoomRpc,
  BoardRoomStats,
  LoroFrontiers,
  MeterCheckInput,
  MeterCheckResult,
  SignalingInfo,
  SignalingRpc,
  WorkspaceMeterRpc,
  WorkspaceMeterStats,
} from "./rpc";

type FakeCall = { kind: "board" | "meter" | "signaling"; method: string; args: unknown[] };
type MeterBehaviour = {
  limits?: Partial<Record<FeatureKey, number | null>>;
  entitlements?: Entitlements;
};

const calls: FakeCall[] = [];
const counters = new Map<string, number>();
let meterBehaviour: MeterBehaviour = {};
let signalingInfo: Partial<SignalingInfo> = {};

/** Replaces the meter's limits and entitlements; `{}` restores the free plan. */
export function setFakeMeter(behaviour: MeterBehaviour): void {
  meterBehaviour = behaviour;
}

export function setFakeSignaling(info: Partial<SignalingInfo>): void {
  signalingInfo = info;
}

/** Every RPC so far, oldest first, without the trailing `meta` argument. */
export function getFakeCalls(): FakeCall[] {
  return calls;
}

export function resetFakes(): void {
  calls.length = 0;
  counters.clear();
  meterBehaviour = {};
  signalingInfo = {};
}

function record(kind: FakeCall["kind"], method: string, ...args: unknown[]): void {
  calls.push({ kind, method, args });
}

function currentEntitlements(): Entitlements {
  const entitlements = {
    ...(meterBehaviour.entitlements ?? resolveEntitlements({ plan: { id: "free", features: {} } })),
  };
  for (const [key, limit] of Object.entries(meterBehaviour.limits ?? {})) {
    const entitlement = entitlements[key as FeatureKey];
    entitlements[key as FeatureKey] = {
      ...entitlement,
      limit,
      remaining: limit === null ? null : Math.max(0, limit - entitlement.used),
      enabled: limit === null || limit > 0,
    };
  }
  return entitlements;
}

export class FakeBoardRoom extends DurableObject implements BoardRoomRpc {
  async revoke(uid: string): Promise<{ closed: number }> {
    record("board", "revoke", uid);
    return { closed: 0 };
  }

  async revokeAll(): Promise<{ closed: number }> {
    record("board", "revokeAll");
    return { closed: 0 };
  }

  async stats(): Promise<BoardRoomStats> {
    record("board", "stats");
    return {
      boardId: null,
      workspaceId: null,
      sockets: 0,
      editors: 0,
      pendingBytes: 0,
      sizeBytes: 0,
      snapshotSeq: 0,
      snapshotKey: null,
      updateRows: 0,
      dbBytes: 0,
      engineLoaded: false,
    };
  }

  async exportAt(
    frontiers: LoroFrontiers | null,
  ): Promise<{ key: string; seq: number; sizeBytes: number }> {
    record("board", "exportAt", frontiers);
    return { key: "boards/fake/snap/0.loro", seq: 0, sizeBytes: 0 };
  }

  async refreshEntitlements(): Promise<void> {
    record("board", "refreshEntitlements");
  }
}

export class FakeWorkspaceMeter extends DurableObject implements WorkspaceMeterRpc {
  async check(input: MeterCheckInput): Promise<MeterCheckResult> {
    record("meter", "check", input);
    const { workspaceId, feature, delta } = input;
    const { limit } = currentEntitlements()[feature];
    const counter = `${workspaceId}:${feature}`;
    const used = counters.get(counter) ?? 0;
    // Only an addition can be refused: a release must work above a limit that was lowered.
    if (limit !== null && delta > 0 && used + delta > limit) return { ok: false, used, limit };
    const next = Math.max(0, used + delta);
    counters.set(counter, next);
    return { ok: true, used: next, limit };
  }

  async getEntitlements(input: { workspaceId: string; userId?: string }): Promise<Entitlements> {
    record("meter", "getEntitlements", input);
    return currentEntitlements();
  }

  async invalidate(input: { workspaceId: string }): Promise<void> {
    record("meter", "invalidate", input);
  }

  async flush(): Promise<{ flushed: number }> {
    record("meter", "flush");
    return { flushed: 0 };
  }

  async stats(): Promise<WorkspaceMeterStats> {
    record("meter", "stats");
    return {
      workspaceId: null,
      planId: null,
      counters: [],
      entitlementsFetchedAt: null,
      alarmAt: null,
    };
  }
}

export class FakeSignaling extends DurableObject implements SignalingRpc {
  async info(): Promise<SignalingInfo> {
    record("signaling", "info");
    return { open: false, hostUid: null, workspaceId: null, peers: 0, ...signalingInfo };
  }

  async close(reason: string): Promise<{ closed: number }> {
    record("signaling", "close", reason);
    return { closed: 0 };
  }
}
