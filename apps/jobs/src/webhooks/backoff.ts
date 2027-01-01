/** Webhook delivery backoff: 30 s doubling per attempt made, capped at one hour. */
export function webhookRetryDelaySeconds(attempts: number): number {
  return Math.min(30 * 2 ** (attempts - 1), 3600);
}
