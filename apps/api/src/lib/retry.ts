/**
 * Runs `attempt` again, once and at once, when it fails. `attempt` must build what it calls anew:
 * a Durable Object stub that has thrown may stay broken.
 */
export async function retryOnce<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch {
    return attempt();
  }
}
