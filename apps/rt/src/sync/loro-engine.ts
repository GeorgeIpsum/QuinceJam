import { DOC_CODEC } from "@quincejam/protocol/constants";
import { QjError } from "@quincejam/protocol/errors";
import { LoroDoc, VersionVector } from "loro-crdt/web";
import type { SyncEngine, SyncEngineFactory } from "./engine";
import { ensureLoro } from "./loro-wasm";

export class LoroEngine implements SyncEngine {
  private constructor(private readonly doc: LoroDoc) {}

  /** Throws when the snapshot or an update cannot be imported. */
  static loadFrom(snapshot: Uint8Array | null, updates: Uint8Array[]): LoroEngine {
    ensureLoro();
    const doc = new LoroDoc();
    doc.importBatch([...(snapshot ? [snapshot] : []), ...updates]);
    return new LoroEngine(doc);
  }

  /** `author` is for engines that order by author; Loro does not need it. */
  ingest(bytes: Uint8Array, _author: string): { accepted: boolean; broadcast: boolean } {
    try {
      const status = this.doc.import(bytes);
      const duplicate = status.success.size === 0 && status.pending === null;
      return { accepted: true, broadcast: !duplicate };
    } catch {
      return { accepted: false, broadcast: false };
    }
  }

  since(vv: Uint8Array): Uint8Array | null {
    const requested = decodeVersionVector(vv);
    if (this.doc.isShallow()) {
      // The history before the shallow root is gone, so a peer behind it cannot catch up by update.
      const order = requested.compare(this.doc.shallowSinceVV());
      if (order === undefined || order < 0) return null;
    }
    return this.doc.export({ mode: "update", from: requested });
  }

  snapshot(): Uint8Array {
    return this.doc.export({ mode: "snapshot" });
  }

  versionVector(): Uint8Array {
    return this.doc.oplogVersion().encode();
  }

  frontiers(): unknown {
    return this.doc.oplogFrontiers();
  }
}

export const LoroEngineFactory: SyncEngineFactory = {
  codec: DOC_CODEC,
  loadFrom: (snapshot, updates) => LoroEngine.loadFrom(snapshot, updates),
};

/** Zero-length bytes mean "I have nothing"; Loro itself does not decode them. */
function decodeVersionVector(bytes: Uint8Array): VersionVector {
  if (bytes.length === 0) return new VersionVector(null);
  try {
    return VersionVector.decode(bytes);
  } catch (cause) {
    throw new QjError("BAD_FRAME", "Invalid version vector", { cause });
  }
}
