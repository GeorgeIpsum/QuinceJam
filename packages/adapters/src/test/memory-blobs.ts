import { QjError } from "@quincejam/protocol/errors";
import type { BlobBody, BlobHead, Blobs } from "../index";

const DEFAULT_LIST_LIMIT = 1000;

interface StoredBlob {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string | null;
  uploadedAt: Date;
}

/** Always a copy, so a caller that reuses its buffer does not change the stored blob. */
function copyBytes(body: BlobBody): Uint8Array<ArrayBuffer> {
  const source = typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  return copy;
}

async function presignDisabled(): Promise<never> {
  throw new QjError("CAPABILITY_DISABLED");
}

export function createMemoryBlobs(): Blobs {
  const store = new Map<string, StoredBlob>();

  const toHead = (key: string, { bytes, contentType, uploadedAt }: StoredBlob): BlobHead => ({
    key,
    size: bytes.byteLength,
    etag: null,
    contentType,
    uploadedAt,
  });

  return {
    driver: "memory",
    async get(key) {
      const blob = store.get(key);
      if (!blob) return null;
      return {
        ...toHead(key, blob),
        arrayBuffer: async () => blob.bytes.slice().buffer,
        text: async () => new TextDecoder().decode(blob.bytes),
      };
    },
    async head(key) {
      const blob = store.get(key);
      return blob ? toHead(key, blob) : null;
    },
    async put(key, body, opts) {
      const blob: StoredBlob = {
        bytes: copyBytes(body),
        contentType: opts?.contentType ?? null,
        uploadedAt: new Date(),
      };
      store.set(key, blob);
      return toHead(key, blob);
    },
    async delete(keys) {
      for (const key of typeof keys === "string" ? [keys] : keys) store.delete(key);
    },
    async list({ prefix, cursor, limit = DEFAULT_LIST_LIMIT }) {
      const matches = [...store]
        .filter(([key]) => key.startsWith(prefix) && (cursor === undefined || key > cursor))
        .sort(([a], [b]) => (a < b ? -1 : 1));
      const objects = matches.slice(0, limit).map(([key, blob]) => toHead(key, blob));
      const more = matches.length > objects.length;
      return { objects, cursor: more ? (objects.at(-1)?.key ?? null) : null };
    },
    presignPut: presignDisabled,
    presignGet: presignDisabled,
  };
}
