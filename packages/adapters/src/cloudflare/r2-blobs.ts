import { QjError } from "@quincejam/protocol/errors";
import { AwsClient } from "aws4fetch";
import type { AdaptersEnv, BlobHead, Blobs } from "../index";

function toHead(object: R2Object): BlobHead {
  return {
    key: object.key,
    size: object.size,
    etag: object.etag,
    contentType: object.httpMetadata?.contentType ?? null,
    uploadedAt: object.uploaded,
  };
}

type Presign = (method: "GET" | "PUT", key: string, expiresIn: number) => Promise<string>;

/** Presigned URLs go through R2's S3 API, which needs credentials that the binding does not carry. */
function createPresign(env: AdaptersEnv): Presign {
  const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = env;
  if (!S3_ENDPOINT || !S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
    return async () => {
      throw new QjError("CAPABILITY_DISABLED");
    };
  }
  const client = new AwsClient({
    accessKeyId: S3_ACCESS_KEY_ID,
    secretAccessKey: S3_SECRET_ACCESS_KEY,
    service: "s3",
    region: env.S3_REGION ?? "auto",
  });
  return async (method, key, expiresIn) => {
    const url = `${S3_ENDPOINT}/${S3_BUCKET}/${key}?X-Amz-Expires=${expiresIn}`;
    const signed = await client.sign(new Request(url, { method }), { aws: { signQuery: true } });
    return signed.url;
  };
}

export function createR2Blobs(env: AdaptersEnv): Blobs {
  const bucket = env.BLOBS as R2Bucket;
  const presign = createPresign(env);
  return {
    driver: "r2",
    async get(key) {
      const object = await bucket.get(key);
      if (!object) return null;
      return {
        ...toHead(object),
        arrayBuffer: () => object.arrayBuffer(),
        text: () => object.text(),
      };
    },
    async head(key) {
      const object = await bucket.head(key);
      return object && toHead(object);
    },
    async put(key, body, opts) {
      const contentType = opts?.contentType;
      return toHead(
        await bucket.put(key, body, contentType ? { httpMetadata: { contentType } } : {}),
      );
    },
    async delete(keys) {
      await bucket.delete(keys);
    },
    // R2 leaves httpMetadata out of listings, so contentType is null here.
    async list({ prefix, cursor, limit }) {
      const page = await bucket.list({ prefix, cursor, limit });
      return { objects: page.objects.map(toHead), cursor: page.truncated ? page.cursor : null };
    },
    async presignPut(key, { contentType, expiresIn }) {
      const url = await presign("PUT", key, expiresIn);
      return { url, headers: { "content-type": contentType } };
    },
    async presignGet(key, { expiresIn }) {
      return { url: await presign("GET", key, expiresIn) };
    },
  };
}
