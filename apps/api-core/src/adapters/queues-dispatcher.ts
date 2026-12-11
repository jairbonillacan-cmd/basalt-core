/**
 * Cloudflare Queues publisher helper for `apps/api-core`.
 * Dispatches JSON events to bound staging/production Queues without throwing in dev/test when unbound.
 */

export type EventosQueueBindingName =
  | "WEBHOOKS_QUEUE"
  | "CAPI_QUEUE"
  | "SEARCH_INDEX_QUEUE"
  | "WAITLIST_QUEUE";

interface QueueSendLike {
  send(message: unknown): Promise<void>;
}

function resolveQueueBinding(
  env: Env | undefined,
  bindingName: EventosQueueBindingName,
): QueueSendLike | null {
  if (!env) return null;
  const candidate: unknown = Reflect.get(env, bindingName);
  if (candidate && typeof candidate === "object") {
    const sendFn: unknown = Reflect.get(candidate, "send");
    if (typeof sendFn === "function") {
      return candidate as QueueSendLike;
    }
  }
  return null;
}

export async function publishToQueueIfBound(
  env: Env | undefined,
  bindingName: EventosQueueBindingName,
  payload: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const queue = resolveQueueBinding(env, bindingName);
  if (!queue) return false;
  await queue.send(payload);
  return true;
}
