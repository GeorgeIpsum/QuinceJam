/** Pass-through until Plan 08 wires @sentry/cloudflare. */
export function withSentry<E extends { SENTRY_DSN?: string }, H extends ExportedHandler<E>>(
  handler: H,
): H {
  return handler;
}

/** Pass-through until Plan 08 wires @sentry/cloudflare. */
export function sentryDurableObject<C extends abstract new (...args: never[]) => object>(
  cls: C,
): C {
  return cls;
}
