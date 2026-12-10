/**
 * F1-007 (🔴 Tier Rojo) — Queue Consumer Idempotente de Webhooks de Pago (`webhooks-queue`).
 * Cumple RF-06 y ADR-009 §3.1:
 * - Valida estrictamente cada mensaje (`provider: "stripe" | "mercadopago"`, `externalEventId`,
 *   `orderId` UUID, `eventType`, `amountCents` entero Cents >= 0, `currency: "MXN"`).
 * - Deduplica atómicamente por `(provider, externalEventId)` y por `orderId` antes de disparar
 *   `env.ORDER_FULFILLMENT_WF.create({ id: "fulfill-" + orderId, params })`.
 * - Workflow ya existente (`already_exists`) -> `msg.ack()` limpio sin reintentos infinitos.
 * - Fallos transitorios -> libera reserva de deduplicación y hace `msg.retry({ delaySeconds: 15 })`.
 * - Mensajes malformados -> log JSON estructurado dead-letter (CERO PII / body crudo) + `msg.ack()`.
 */

import { cents, isValidUuid, type LineItemKind } from "@eventos/ticketing-domain";
import type {
  OrderFulfillmentItem,
  OrderFulfillmentParams,
} from "../workflows/order-fulfillment";

const DEFAULT_RETRY_DELAY_SECONDS = 15;
const MAX_ID_LEN = 128;
const MAX_ITEMS_PER_ORDER = 50;
const MAX_QTY_PER_ITEM = 50;
const MAX_TICKETS_PER_ORDER = 100;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const STRICT_EMAIL_RE = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;
const E164_PHONE_RE = /^\+[1-9][0-9]{7,14}$/;

const VALID_ITEM_KINDS = new Set<LineItemKind>([
  "general",
  "seated",
  "table",
  "cortesia",
  "addon",
]);

const FULFILLMENT_TRIGGER_EVENTS: ReadonlySet<string> = new Set([
  "payment_intent.succeeded",
  "payment.approved",
  "payment.succeeded",
  "order.paid",
]);

type WebhookQueueProvider = "stripe" | "mercadopago";

export interface WebhookQueueMessage {
  readonly provider: WebhookQueueProvider;
  readonly externalEventId: string;
  readonly orderId: string;
  readonly eventType: string;
  readonly amountCents: number;
  readonly currency: "MXN";
  readonly externalTxId?: string | undefined;
  readonly eventId?: string | undefined;
  readonly eventTitle?: string | undefined;
  readonly venueName?: string | undefined;
  readonly eventDateLabel?: string | undefined;
  readonly orderCode?: string | undefined;
  readonly buyerEmail?: string | undefined;
  readonly buyerName?: string | undefined;
  readonly buyerPhoneE164?: string | undefined;
  readonly keyVersion?: number | undefined;
  readonly items?: readonly OrderFulfillmentItem[] | undefined;
}

export interface FulfillmentWorkflowTrigger {
  create(options: {
    readonly id: string;
    readonly params: OrderFulfillmentParams;
  }): Promise<{ readonly id: string }>;
}

/** Subconjunto tipado de bindings (evita declarar `interface Env` manual, ADR-010). */
export interface WebhooksConsumerEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly ORDER_FULFILLMENT_WF?: FulfillmentWorkflowTrigger | undefined;
}

export interface WebhookDeduplicationStore {
  tryAcquireEvent(eventKey: string): boolean;
  releaseEvent(eventKey: string): void;
  tryAcquireOrder(orderId: string): boolean;
  releaseOrder(orderId: string): void;
}

export interface WebhooksConsumerOptions {
  readonly deduplicationStore?: WebhookDeduplicationStore | undefined;
  readonly resolveFulfillmentParams?:
    | ((message: WebhookQueueMessage) => Promise<OrderFulfillmentParams | null>)
    | undefined;
  readonly retryDelaySeconds?: number | undefined;
}

export interface WebhooksBatchResult {
  readonly triggeredOrderIds: readonly string[];
  readonly alreadyExistsOrderIds: readonly string[];
  readonly deduplicatedCount: number;
  readonly ignoredCount: number;
  readonly invalidCount: number;
  readonly retriedCount: number;
}

export function createInMemoryWebhookDeduplicationStore(): WebhookDeduplicationStore {
  const seenEvents = new Set<string>();
  const seenOrders = new Set<string>();

  return {
    tryAcquireEvent(eventKey: string): boolean {
      if (seenEvents.has(eventKey)) return false;
      seenEvents.add(eventKey);
      return true;
    },
    releaseEvent(eventKey: string): void {
      seenEvents.delete(eventKey);
    },
    tryAcquireOrder(orderId: string): boolean {
      if (seenOrders.has(orderId)) return false;
      seenOrders.add(orderId);
      return true;
    },
    releaseOrder(orderId: string): void {
      seenOrders.delete(orderId);
    },
  };
}

const DEFAULT_WEBHOOK_DEDUP_STORE = createInMemoryWebhookDeduplicationStore();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCleanString(
  obj: Record<string, unknown>,
  key: string,
  maxLen: number,
): string | undefined {
  const raw: unknown = Reflect.get(obj, key);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function parseOptionalItems(
  rawItems: unknown,
): { readonly ok: true; readonly items: readonly OrderFulfillmentItem[] | undefined } | { readonly ok: false; readonly reason: string } {
  if (rawItems === undefined) {
    return { ok: true, items: undefined };
  }
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_ITEMS_PER_ORDER) {
    return { ok: false, reason: "invalid_items_array" };
  }

  let totalTickets = 0;
  const parsed: OrderFulfillmentItem[] = [];

  for (const entry of rawItems) {
    if (!isRecord(entry)) return { ok: false, reason: "invalid_item_entry" };
    const releaseId = readCleanString(entry, "releaseId", 64);
    const tierName = readCleanString(entry, "tierName", 120);
    const rawKind: unknown = Reflect.get(entry, "kind");
    const rawQty: unknown = Reflect.get(entry, "qty");
    const rawUnitPrice: unknown = Reflect.get(entry, "unitPriceCents");
    const rawSeatLabels: unknown = Reflect.get(entry, "seatLabels");

    if (!releaseId || !isValidUuid(releaseId) || !tierName) {
      return { ok: false, reason: "invalid_item_identity" };
    }
    if (typeof rawKind !== "string" || !VALID_ITEM_KINDS.has(rawKind as LineItemKind)) {
      return { ok: false, reason: "invalid_item_kind" };
    }
    if (typeof rawQty !== "number" || !Number.isSafeInteger(rawQty) || rawQty < 1 || rawQty > MAX_QTY_PER_ITEM) {
      return { ok: false, reason: "invalid_item_qty" };
    }
    if (typeof rawUnitPrice !== "number" || !Number.isSafeInteger(rawUnitPrice) || rawUnitPrice < 0) {
      return { ok: false, reason: "invalid_item_unit_price" };
    }
    const unitCents = cents(rawUnitPrice);
    if (rawKind === "cortesia" && unitCents > 0n) {
      return { ok: false, reason: "invalid_courtesy_price" };
    }

    let seatLabels: readonly string[] | undefined;
    if (rawSeatLabels !== undefined) {
      if (!Array.isArray(rawSeatLabels) || rawSeatLabels.length > rawQty) {
        return { ok: false, reason: "invalid_item_seat_labels" };
      }
      const cleanLabels: string[] = [];
      for (const lbl of rawSeatLabels) {
        if (typeof lbl !== "string" || lbl.trim().length === 0 || lbl.trim().length > 64 || CONTROL_CHAR_RE.test(lbl)) {
          return { ok: false, reason: "invalid_item_seat_label" };
        }
        cleanLabels.push(lbl.trim());
      }
      seatLabels = cleanLabels;
    }

    totalTickets += rawQty;
    if (totalTickets > MAX_TICKETS_PER_ORDER) {
      return { ok: false, reason: "order_ticket_limit_exceeded" };
    }

    parsed.push({
      releaseId,
      tierName,
      kind: rawKind as LineItemKind,
      qty: rawQty,
      unitPriceCents: rawUnitPrice,
      ...(seatLabels !== undefined ? { seatLabels } : {}),
    });
  }

  return { ok: true, items: parsed };
}

type ParseMessageResult =
  | { readonly ok: true; readonly message: WebhookQueueMessage }
  | { readonly ok: false; readonly reason: string };

function parseWebhookQueueMessage(raw: unknown): ParseMessageResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: "body_not_object" };
  }

  const provider: unknown = Reflect.get(raw, "provider");
  if (provider !== "stripe" && provider !== "mercadopago") {
    return { ok: false, reason: "invalid_provider" };
  }

  const externalEventId = readCleanString(raw, "externalEventId", MAX_ID_LEN);
  if (!externalEventId) {
    return { ok: false, reason: "invalid_external_event_id" };
  }

  const orderId = readCleanString(raw, "orderId", 64);
  if (!orderId || !isValidUuid(orderId)) {
    return { ok: false, reason: "invalid_order_id" };
  }

  const eventType = readCleanString(raw, "eventType", MAX_ID_LEN);
  if (!eventType) {
    return { ok: false, reason: "invalid_event_type" };
  }

  const rawAmount: unknown = Reflect.get(raw, "amountCents");
  if (typeof rawAmount !== "number" || !Number.isSafeInteger(rawAmount) || rawAmount < 0) {
    return { ok: false, reason: "invalid_amount_cents" };
  }
  // Valida brand entero Cents (BIGINT)
  cents(rawAmount);

  const currency: unknown = Reflect.get(raw, "currency");
  if (currency !== "MXN") {
    return { ok: false, reason: "invalid_currency" };
  }

  const rawEventId: unknown = Reflect.get(raw, "eventId");
  let eventId: string | undefined;
  if (rawEventId !== undefined) {
    eventId = readCleanString(raw, "eventId", 64);
    if (!eventId || !isValidUuid(eventId)) {
      return { ok: false, reason: "invalid_event_id" };
    }
  }

  const rawBuyerEmail: unknown = Reflect.get(raw, "buyerEmail");
  let buyerEmail: string | undefined;
  if (rawBuyerEmail !== undefined) {
    const cleanEmail = readCleanString(raw, "buyerEmail", 254)?.toLowerCase();
    if (!cleanEmail || !STRICT_EMAIL_RE.test(cleanEmail)) {
      return { ok: false, reason: "invalid_buyer_email" };
    }
    buyerEmail = cleanEmail;
  }

  const rawBuyerPhone: unknown = Reflect.get(raw, "buyerPhoneE164");
  let buyerPhoneE164: string | undefined;
  if (rawBuyerPhone !== undefined && rawBuyerPhone !== null && rawBuyerPhone !== "") {
    const cleanPhone = readCleanString(raw, "buyerPhoneE164", 20);
    if (!cleanPhone || !E164_PHONE_RE.test(cleanPhone)) {
      return { ok: false, reason: "invalid_buyer_phone" };
    }
    buyerPhoneE164 = cleanPhone;
  }

  const rawKeyVersion: unknown = Reflect.get(raw, "keyVersion");
  let keyVersion: number | undefined;
  if (rawKeyVersion !== undefined) {
    if (
      typeof rawKeyVersion !== "number" ||
      !Number.isSafeInteger(rawKeyVersion) ||
      rawKeyVersion < 1 ||
      rawKeyVersion > 32767
    ) {
      return { ok: false, reason: "invalid_key_version" };
    }
    keyVersion = rawKeyVersion;
  }

  const itemsResult = parseOptionalItems(Reflect.get(raw, "items"));
  if (!itemsResult.ok) {
    return itemsResult;
  }

  const externalTxId = readCleanString(raw, "externalTxId", MAX_ID_LEN);
  const eventTitle = readCleanString(raw, "eventTitle", 160);
  const venueName = readCleanString(raw, "venueName", 160);
  const eventDateLabel = readCleanString(raw, "eventDateLabel", 80);
  const orderCode = readCleanString(raw, "orderCode", 32);
  const buyerName = readCleanString(raw, "buyerName", 120);

  return {
    ok: true,
    message: {
      provider,
      externalEventId,
      orderId,
      eventType,
      amountCents: rawAmount,
      currency: "MXN",
      ...(externalTxId !== undefined ? { externalTxId } : {}),
      ...(eventId !== undefined ? { eventId } : {}),
      ...(eventTitle !== undefined ? { eventTitle } : {}),
      ...(venueName !== undefined ? { venueName } : {}),
      ...(eventDateLabel !== undefined ? { eventDateLabel } : {}),
      ...(orderCode !== undefined ? { orderCode } : {}),
      ...(buyerEmail !== undefined ? { buyerEmail } : {}),
      ...(buyerName !== undefined ? { buyerName } : {}),
      ...(buyerPhoneE164 !== undefined ? { buyerPhoneE164 } : {}),
      ...(keyVersion !== undefined ? { keyVersion } : {}),
      ...(itemsResult.items !== undefined ? { items: itemsResult.items } : {}),
    },
  };
}

function isWorkflowAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code: unknown = Reflect.get(err, "code");
  if (typeof code === "string" && /already[_\s-]?exists/i.test(code)) {
    return true;
  }
  const message: unknown = Reflect.get(err, "message");
  if (
    typeof message === "string" &&
    /(already[_\s-]?exists|instance.*exists|duplicate.*instance|idempotent.*conflict)/i.test(
      message,
    )
  ) {
    return true;
  }
  return false;
}

function emitWebhooksConsumerLog(
  level: "info" | "warn",
  payload: {
    readonly event: string;
    readonly messageId: string;
    readonly provider?: WebhookQueueProvider | undefined;
    readonly externalEventId?: string | undefined;
    readonly orderId?: string | undefined;
    readonly workflowId?: string | undefined;
    readonly eventType?: string | undefined;
    readonly reason?: string | undefined;
  },
): void {
  // Jamás loggear body crudo, PII ni secretos (ADR-010)
  const serialized = JSON.stringify({
    service: "eventos-workflows-worker",
    domain: "consumers.webhooks",
    ...payload,
  });
  if (level === "warn") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}

async function resolveParamsForFulfillment(
  msg: WebhookQueueMessage,
  options: WebhooksConsumerOptions,
): Promise<OrderFulfillmentParams | null> {
  if (options.resolveFulfillmentParams) {
    return options.resolveFulfillmentParams(msg);
  }

  if (!msg.eventId || !msg.buyerEmail || !msg.items || msg.items.length === 0) {
    return null;
  }

  return {
    orderId: msg.orderId,
    eventId: msg.eventId,
    ...(msg.eventTitle !== undefined ? { eventTitle: msg.eventTitle } : {}),
    ...(msg.venueName !== undefined ? { venueName: msg.venueName } : {}),
    ...(msg.eventDateLabel !== undefined ? { eventDateLabel: msg.eventDateLabel } : {}),
    ...(msg.orderCode !== undefined ? { orderCode: msg.orderCode } : {}),
    provider: msg.provider,
    externalTxId: msg.externalTxId ?? msg.externalEventId,
    buyerEmail: msg.buyerEmail,
    ...(msg.buyerName !== undefined ? { buyerName: msg.buyerName } : {}),
    ...(msg.buyerPhoneE164 !== undefined ? { buyerPhoneE164: msg.buyerPhoneE164 } : {}),
    currency: "MXN",
    totalCents: msg.amountCents,
    ...(msg.keyVersion !== undefined ? { keyVersion: msg.keyVersion } : {}),
    items: msg.items,
  };
}

/**
 * Consumidor idempotente de Cloudflare Queues (`webhooks-queue`).
 * Puede invocarse directamente desde `WorkflowsWorkerEntrypoint.queue(batch)`.
 */
export async function handleWebhooksQueueBatch(
  batch: MessageBatch<unknown>,
  env: WebhooksConsumerEnv,
  options: WebhooksConsumerOptions = {},
): Promise<WebhooksBatchResult> {
  const dedup = options.deduplicationStore ?? DEFAULT_WEBHOOK_DEDUP_STORE;
  const retryDelaySeconds =
    typeof options.retryDelaySeconds === "number" &&
    Number.isSafeInteger(options.retryDelaySeconds) &&
    options.retryDelaySeconds >= 1
      ? options.retryDelaySeconds
      : DEFAULT_RETRY_DELAY_SECONDS;

  const triggeredOrderIds: string[] = [];
  const alreadyExistsOrderIds: string[] = [];
  let deduplicatedCount = 0;
  let ignoredCount = 0;
  let invalidCount = 0;
  let retriedCount = 0;

  for (const msg of batch.messages) {
    const parsedResult = parseWebhookQueueMessage(msg.body);
    if (!parsedResult.ok) {
      invalidCount += 1;
      emitWebhooksConsumerLog("warn", {
        event: "webhook.message.malformed_dlq",
        messageId: msg.id,
        reason: parsedResult.reason,
      });
      msg.ack();
      continue;
    }

    const parsed = parsedResult.message;
    const eventKey = `${parsed.provider}:${parsed.externalEventId}`;

    // 1. Deduplicación atómica por (provider, externalEventId)
    if (!dedup.tryAcquireEvent(eventKey)) {
      deduplicatedCount += 1;
      emitWebhooksConsumerLog("info", {
        event: "webhook.message.deduplicated_event",
        messageId: msg.id,
        provider: parsed.provider,
        externalEventId: parsed.externalEventId,
        orderId: parsed.orderId,
        eventType: parsed.eventType,
      });
      msg.ack();
      continue;
    }

    // 2. Eventos válidos no orientados a emisión (ej. payment_failed / refunded) -> ack limpio
    if (!FULFILLMENT_TRIGGER_EVENTS.has(parsed.eventType)) {
      ignoredCount += 1;
      emitWebhooksConsumerLog("info", {
        event: "webhook.message.ignored_non_fulfillment",
        messageId: msg.id,
        provider: parsed.provider,
        externalEventId: parsed.externalEventId,
        orderId: parsed.orderId,
        eventType: parsed.eventType,
      });
      msg.ack();
      continue;
    }

    // 3. Deduplicación atómica por orderId (evita doble disparo con distintos externalEventId)
    if (!dedup.tryAcquireOrder(parsed.orderId)) {
      deduplicatedCount += 1;
      emitWebhooksConsumerLog("info", {
        event: "webhook.message.deduplicated_order",
        messageId: msg.id,
        provider: parsed.provider,
        externalEventId: parsed.externalEventId,
        orderId: parsed.orderId,
        eventType: parsed.eventType,
      });
      msg.ack();
      continue;
    }

    // 4. Resolver parámetros completos de fulfillment (inline o resolver inyectado)
    let fulfillmentParams: OrderFulfillmentParams | null;
    try {
      fulfillmentParams = await resolveParamsForFulfillment(parsed, options);
    } catch {
      dedup.releaseOrder(parsed.orderId);
      dedup.releaseEvent(eventKey);
      retriedCount += 1;
      emitWebhooksConsumerLog("warn", {
        event: "webhook.resolver.retry_scheduled",
        messageId: msg.id,
        provider: parsed.provider,
        externalEventId: parsed.externalEventId,
        orderId: parsed.orderId,
        reason: "resolver_transient_error",
      });
      msg.retry({ delaySeconds: retryDelaySeconds });
      continue;
    }

    if (!fulfillmentParams) {
      dedup.releaseOrder(parsed.orderId);
      invalidCount += 1;
      emitWebhooksConsumerLog("warn", {
        event: "webhook.message.malformed_dlq",
        messageId: msg.id,
        provider: parsed.provider,
        externalEventId: parsed.externalEventId,
        orderId: parsed.orderId,
        reason: "missing_fulfillment_context",
      });
      msg.ack();
      continue;
    }

    // 5. Disparar OrderFulfillmentWorkflow con ID determinista `fulfill-${orderId}`
    const workflowBinding = env.ORDER_FULFILLMENT_WF;
    if (!workflowBinding) {
      dedup.releaseOrder(parsed.orderId);
      dedup.releaseEvent(eventKey);
      retriedCount += 1;
      emitWebhooksConsumerLog("warn", {
        event: "webhook.workflow.retry_scheduled",
        messageId: msg.id,
        provider: parsed.provider,
        externalEventId: parsed.externalEventId,
        orderId: parsed.orderId,
        reason: "workflow_binding_unavailable",
      });
      msg.retry({ delaySeconds: retryDelaySeconds });
      continue;
    }

    const workflowId = `fulfill-${parsed.orderId}`;
    try {
      await workflowBinding.create({
        id: workflowId,
        params: fulfillmentParams,
      });
      triggeredOrderIds.push(parsed.orderId);
      emitWebhooksConsumerLog("info", {
        event: "webhook.workflow.triggered",
        messageId: msg.id,
        provider: parsed.provider,
        externalEventId: parsed.externalEventId,
        orderId: parsed.orderId,
        workflowId,
        eventType: parsed.eventType,
      });
      msg.ack();
    } catch (err) {
      if (isWorkflowAlreadyExistsError(err)) {
        alreadyExistsOrderIds.push(parsed.orderId);
        emitWebhooksConsumerLog("info", {
          event: "webhook.workflow.already_exists",
          messageId: msg.id,
          provider: parsed.provider,
          externalEventId: parsed.externalEventId,
          orderId: parsed.orderId,
          workflowId,
        });
        msg.ack();
        continue;
      }

      // Fallo transitorio: liberar dedup para permitir el reintento legítimo del mensaje
      dedup.releaseOrder(parsed.orderId);
      dedup.releaseEvent(eventKey);
      retriedCount += 1;
      emitWebhooksConsumerLog("warn", {
        event: "webhook.workflow.retry_scheduled",
        messageId: msg.id,
        provider: parsed.provider,
        externalEventId: parsed.externalEventId,
        orderId: parsed.orderId,
        workflowId,
        reason: "workflow_create_transient_error",
      });
      msg.retry({ delaySeconds: retryDelaySeconds });
    }
  }

  return {
    triggeredOrderIds,
    alreadyExistsOrderIds,
    deduplicatedCount,
    ignoredCount,
    invalidCount,
    retriedCount,
  };
}
