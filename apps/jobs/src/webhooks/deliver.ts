import { webhookDeliveries, webhooks } from "@quincejam/db";
import type { LogFields } from "@quincejam/log";
import { REQUEST_ID_HEADER } from "@quincejam/protocol/constants";
import {
  signWebhook,
  WEBHOOK_DISABLE_AFTER_FAILURES,
  WEBHOOK_HEADERS,
  WEBHOOK_MAX_ATTEMPTS,
} from "@quincejam/protocol/webhooks";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { JobsDeps } from "../deps";
import { webhookRetryDelaySeconds } from "./backoff";

export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_USER_AGENT = "QuinceJam-Webhooks/1";

export type DeliveryResult =
  | { status: "ok"; attempts: number; responseCode: number }
  | { status: "failed"; attempts: number; responseCode: number | null; retryAfterSeconds: number }
  | {
      status: "dead";
      attempts: number;
      responseCode: number | null;
      reason: "max_attempts" | "webhook_disabled" | "webhook_inactive";
    }
  | { status: "skipped"; reason: "not_found" | "already_final" };

/** Why an attempt got no response code. Log only; the URL itself is never logged. */
type NoResponse = "url_refused" | "fetch_error";

/**
 * A stored URL that jobs will send to: it parses, is http or https, and carries no username or
 * password (the signature header is the credential). The api's rule at registration decides
 * everything else.
 */
function sendableUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  return raw;
}

/**
 * One attempt of one delivery: `pending -> ok | failed -> dead`. The body is the stored payload,
 * signed with the webhook's secret hash at the time of sending. Only a 2xx answer is a success; a
 * redirect is not followed, and a request that throws or is cut at the timeout is a failed attempt
 * with no response code. A failure counts against the webhook, which is disabled at the 8th in a
 * row. Throws only for an error of ours (the database), which counts no attempt.
 */
export async function deliverWebhook(
  deps: JobsDeps,
  deliveryId: string,
  reqId?: string,
): Promise<DeliveryResult> {
  const started = Date.now();
  const [found] = await deps.db
    .select({
      delivery: webhookDeliveries,
      webhook: {
        id: webhooks.id,
        workspaceId: webhooks.workspaceId,
        url: webhooks.url,
        secretHash: webhooks.secretHash,
        active: webhooks.active,
      },
    })
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
    .where(eq(webhookDeliveries.id, deliveryId))
    .limit(1);

  const report = (result: DeliveryResult, noResponse?: NoResponse): DeliveryResult => {
    const fields: LogFields = { deliveryId, status: result.status, ms: Date.now() - started };
    if (found) {
      fields.webhookId = found.webhook.id;
      fields.wid = found.webhook.workspaceId;
    }
    if (result.status !== "skipped") {
      fields.attempts = result.attempts;
      if (result.responseCode !== null) fields.code = result.responseCode;
    }
    if ("reason" in result) fields.reason = result.reason;
    else if (noResponse) fields.reason = noResponse;
    if (reqId !== undefined) fields.reqId = reqId;
    deps.log.info("webhook.delivery", fields);
    return result;
  };

  if (!found) return report({ status: "skipped", reason: "not_found" });
  const { delivery, webhook } = found;
  if (delivery.status === "ok" || delivery.status === "dead") {
    return report({ status: "skipped", reason: "already_final" });
  }

  /** Every update of the delivery leaves a final row alone. */
  const open = and(
    eq(webhookDeliveries.id, delivery.id),
    inArray(webhookDeliveries.status, ["pending", "failed"]),
  );

  if (!webhook.active) {
    await deps.db
      .update(webhookDeliveries)
      .set({ status: "dead", nextAttemptAt: null })
      .where(open);
    return report({
      status: "dead",
      attempts: delivery.attempts,
      responseCode: null,
      reason: "webhook_inactive",
    });
  }

  const url = sendableUrl(webhook.url);
  let responseCode: number | null = null;
  let noResponse: NoResponse | undefined;
  if (url === null) {
    noResponse = "url_refused";
  } else {
    const body = JSON.stringify(delivery.payload);
    const timestamp = Math.floor(deps.now().getTime() / 1000);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": WEBHOOK_USER_AGENT,
      [WEBHOOK_HEADERS.signature]: await signWebhook(webhook.secretHash, timestamp, body),
      [WEBHOOK_HEADERS.event]: delivery.eventType,
      [WEBHOOK_HEADERS.delivery]: delivery.id,
    };
    if (reqId !== undefined) headers[REQUEST_ID_HEADER] = reqId;
    try {
      const res = await deps.fetch(url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        headers,
        body,
      });
      responseCode = res.status;
      // Unread: nothing a receiver answers is kept, and an open body would hold the connection.
      await res.body?.cancel().catch(() => undefined);
    } catch {
      // A timeout, a refused connection, a TLS failure. The error text can name the URL, so it
      // is not logged. An answer that was already read stands.
      if (responseCode === null) noResponse = "fetch_error";
    }
  }

  const attempts = delivery.attempts + 1;
  const attempted = { attempts: sql`${webhookDeliveries.attempts} + 1`, responseCode };

  if (responseCode !== null && responseCode >= 200 && responseCode < 300) {
    await deps.db.transaction(async (tx) => {
      await tx
        .update(webhookDeliveries)
        .set({ ...attempted, status: "ok", nextAttemptAt: null })
        .where(open);
      await tx.update(webhooks).set({ failureCount: 0 }).where(eq(webhooks.id, webhook.id));
    });
    return report({ status: "ok", attempts, responseCode });
  }

  const result = await deps.db.transaction(async (tx): Promise<DeliveryResult> => {
    // One statement counts the failure and disables the webhook at the limit. `active AND` keeps
    // a webhook that was switched off during the request switched off.
    const [counted] = await tx
      .update(webhooks)
      .set({
        failureCount: sql`${webhooks.failureCount} + 1`,
        active: sql`${webhooks.active} AND ${webhooks.failureCount} + 1 < ${WEBHOOK_DISABLE_AFTER_FAILURES}`,
      })
      .where(eq(webhooks.id, webhook.id))
      .returning({ active: webhooks.active });

    let reason: "max_attempts" | "webhook_disabled" | undefined;
    if (attempts >= WEBHOOK_MAX_ATTEMPTS) reason = "max_attempts";
    else if (!counted?.active) reason = "webhook_disabled";

    if (reason) {
      await tx
        .update(webhookDeliveries)
        .set({ ...attempted, status: "dead", nextAttemptAt: null })
        .where(open);
      return { status: "dead", attempts, responseCode, reason };
    }
    const retryAfterSeconds = webhookRetryDelaySeconds(attempts);
    await tx
      .update(webhookDeliveries)
      .set({
        ...attempted,
        status: "failed",
        nextAttemptAt: new Date(deps.now().getTime() + retryAfterSeconds * 1000),
      })
      .where(open);
    return { status: "failed", attempts, responseCode, retryAfterSeconds };
  });
  return report(result, noResponse);
}
