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
import {
  validateAndNormalizeParams,
  type AllocatedFulfillmentTicket,
  type OrderFulfillmentItem,
  type OrderFulfillmentParams,
} from "../workflows/order-fulfillment";
import {
  validateRefundParams,
  type RefundRevokeParams,
  type RefundTicketTarget,
} from "../workflows/refund-revoke";

const DEFAULT_RETRY_DELAY_SECONDS = 15;
const MAX_DEDUP_ENTRIES = 10_000;
const MAX_ID_LEN = 128;
const MAX_ITEMS_PER_ORDER = 50;
const MAX_QTY_PER_ITEM = 50;
const MAX_TICKETS_PER_ORDER = 100;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const STRICT_EMAIL_RE = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;
const E164_PHONE_RE = /^\+[1-9][0-9]{7,14}$/;
const B64URL_NONCE_RE = /^[A-Za-z0-9_-]{11}$/;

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

const DISPUTE_TRIGGER_EVENTS: ReadonlySet<string> = new Set([
  "charge.dispute.created",
  "payment.charged_back",
  "chargebacks",
]);

type WebhookQueueProvider = "stripe" | "stripe_connect" | "mercadopago";

export interface WebhookQueueMessage {
  readonly provider: WebhookQueueProvider;
  readonly externalEventId: string;
  readonly orderId: string;
  readonly eventType: string;
  readonly amountCents: number;
  readonly currency: "MXN";
  readonly externalTxId?: string | undefined;
  readonly eventId?: string | undefined;
  readonly organizationId?: string | undefined;
  readonly actorUserId?: string | undefined;
  readonly originalAmountCents?: number | undefined;
  readonly eventTitle?: string | undefined;
  readonly venueName?: string | undefined;
  readonly eventDateLabel?: string | undefined;
  readonly orderCode?: string | undefined;
  readonly buyerEmail?: string | undefined;
  readonly buyerName?: string | undefined;
  readonly buyerPhoneE164?: string | undefined;
  readonly keyVersion?: number | undefined;
  readonly items?: readonly OrderFulfillmentItem[] | undefined;
  readonly allocatedTickets?: readonly AllocatedFulfillmentTicket[] | undefined;
  readonly tickets?: readonly RefundTicketTarget[] | undefined;
}

export interface FulfillmentWorkflowTrigger {
  create(options: {
    readonly id: string;
    readonly params: OrderFulfillmentParams;
  }): Promise<{ readonly id: string }>;
}

export interface RefundWorkflowTrigger {
  create(options: {
    readonly id: string;
    readonly params: RefundRevokeParams;
  }): Promise<{ readonly id: string }>;
}

/** Subconjunto tipado de bindings (evita declarar `interface Env` manual, ADR-010). */
export interface WebhooksConsumerEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly ORDER_FULFILLMENT_WF?: FulfillmentWorkflowTrigger | undefined;
  readonly REFUND_REVOKE_WF?: RefundWorkflowTrigger | undefined;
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
  readonly resolveDisputeParams?:
    | ((message: WebhookQueueMessage) => Promise<RefundRevokeParams | null>)
    | undefined;
  readonly retryDelaySeconds?: number | undefined;
}

export interface WebhooksBatchResult {
  readonly triggeredOrderIds: readonly string[];
  readonly triggeredDisputeOrderIds: readonly string[];
  readonly alreadyExistsOrderIds: readonly string[];
  readonly deduplicatedCount: number;
  readonly ignoredCount: number;
  readonly invalidCount: number;
  readonly retriedCount: number;
}

function addBoundedSetEntry(set: Set<string>, key: string, maxEntries: number): void {
  if (!set.has(key) && set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(key);
}

export function createInMemoryWebhookDeduplicationStore(): WebhookDeduplicationStore {
  const seenEvents = new Set<string>();
  const seenOrders = new Set<string>();

  return {
    tryAcquireEvent(eventKey: string): boolean {
      if (seenEvents.has(eventKey)) return false;
      addBoundedSetEntry(seenEvents, eventKey, MAX_DEDUP_ENTRIES);
      return true;
    },
    releaseEvent(eventKey: string): void {
      seenEvents.delete(eventKey);
    },
    tryAcquireOrder(orderId: string): boolean {
      if (seenOrders.has(orderId)) return false;
      addBoundedSetEntry(seenOrders, orderId, MAX_DEDUP_ENTRIES);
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

function parseOptionalAllocatedTickets(
  rawAllocated: unknown,
):
  | { readonly ok: true; readonly allocatedTickets: readonly AllocatedFulfillmentTicket[] | undefined }
  | { readonly ok: false; readonly reason: string } {
  if (rawAllocated === undefined) {
    return { ok: true, allocatedTickets: undefined };
  }
  if (
    !Array.isArray(rawAllocated) ||
    rawAllocated.length === 0 ||
    rawAllocated.length > MAX_TICKETS_PER_ORDER
  ) {
    return { ok: false, reason: "invalid_allocated_tickets_array" };
  }
  const parsed: AllocatedFulfillmentTicket[] = [];
  for (const entry of rawAllocated) {
    if (!isRecord(entry)) return { ok: false, reason: "invalid_allocated_ticket_entry" };
    const ticketId = readCleanString(entry, "ticketId", 64);
    const qrNonceB64Url = readCleanString(entry, "qrNonceB64Url", 32);
    if (!ticketId || !isValidUuid(ticketId) || !qrNonceB64Url || !B64URL_NONCE_RE.test(qrNonceB64Url)) {
      return { ok: false, reason: "invalid_allocated_ticket_target" };
    }
    const releaseId = readCleanString(entry, "releaseId", 64);
    if (Reflect.get(entry, "releaseId") !== undefined && (!releaseId || !isValidUuid(releaseId))) {
      return { ok: false, reason: "invalid_allocated_release_id" };
    }
    const tierName = readCleanString(entry, "tierName", 120);
    if (Reflect.get(entry, "tierName") !== undefined && !tierName) {
      return { ok: false, reason: "invalid_allocated_tier_name" };
    }
    const rawKind: unknown = Reflect.get(entry, "kind");
    if (rawKind !== undefined && (typeof rawKind !== "string" || !VALID_ITEM_KINDS.has(rawKind as LineItemKind))) {
      return { ok: false, reason: "invalid_allocated_kind" };
    }
    const rawSeatLabel: unknown = Reflect.get(entry, "seatLabel");
    let seatLabel: string | null | undefined;
    if (rawSeatLabel === null) {
      seatLabel = null;
    } else if (rawSeatLabel !== undefined) {
      const cleanSeat = readCleanString(entry, "seatLabel", 64);
      if (!cleanSeat) {
        return { ok: false, reason: "invalid_allocated_seat_label" };
      }
      seatLabel = cleanSeat;
    }
    parsed.push({
      ticketId,
      qrNonceB64Url,
      ...(releaseId !== undefined ? { releaseId } : {}),
      ...(tierName !== undefined ? { tierName } : {}),
      ...(rawKind !== undefined ? { kind: rawKind as LineItemKind } : {}),
      ...(seatLabel !== undefined ? { seatLabel } : {}),
    });
  }
  return { ok: true, allocatedTickets: parsed };
}

function parseOptionalTickets(
  rawTickets: unknown,
):
  | { readonly ok: true; readonly tickets: readonly RefundTicketTarget[] | undefined }
  | { readonly ok: false; readonly reason: string } {
  if (rawTickets === undefined) {
    return { ok: true, tickets: undefined };
  }
  if (!Array.isArray(rawTickets) || rawTickets.length === 0 || rawTickets.length > MAX_TICKETS_PER_ORDER) {
    return { ok: false, reason: "invalid_tickets_array" };
  }
  const parsed: RefundTicketTarget[] = [];
  for (const entry of rawTickets) {
    if (!isRecord(entry)) return { ok: false, reason: "invalid_ticket_entry" };
    const ticketId = readCleanString(entry, "ticketId", 64);
    const qrNonceB64Url = readCleanString(entry, "qrNonceB64Url", 32);
    if (!ticketId || !isValidUuid(ticketId) || !qrNonceB64Url || !B64URL_NONCE_RE.test(qrNonceB64Url)) {
      return { ok: false, reason: "invalid_ticket_target" };
    }
    parsed.push({ ticketId, qrNonceB64Url });
  }
  return { ok: true, tickets: parsed };
}

type ParseMessageResult =
  | { readonly ok: true; readonly message: WebhookQueueMessage }
  | { readonly ok: false; readonly reason: string };

function parseWebhookQueueMessage(raw: unknown): ParseMessageResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: "body_not_object" };
  }

  const provider: unknown = Reflect.get(raw, "provider");
  if (provider !== "stripe" && provider !== "stripe_connect" && provider !== "mercadopago") {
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

  const rawOrgId: unknown = Reflect.get(raw, "organizationId");
  let organizationId: string | undefined;
  if (rawOrgId !== undefined) {
    organizationId = readCleanString(raw, "organizationId", 64);
    if (!organizationId || !isValidUuid(organizationId)) {
      return { ok: false, reason: "invalid_organization_id" };
    }
  }

  const rawActorUserId: unknown = Reflect.get(raw, "actorUserId");
  let actorUserId: string | undefined;
  if (rawActorUserId !== undefined) {
    actorUserId = readCleanString(raw, "actorUserId", 64);
    if (!actorUserId || !isValidUuid(actorUserId)) {
      return { ok: false, reason: "invalid_actor_user_id" };
    }
  }

  const rawOriginalAmount: unknown = Reflect.get(raw, "originalAmountCents");
  let originalAmountCents: number | undefined;
  if (rawOriginalAmount !== undefined) {
    if (
      typeof rawOriginalAmount !== "number" ||
      !Number.isSafeInteger(rawOriginalAmount) ||
      rawOriginalAmount < 0
    ) {
      return { ok: false, reason: "invalid_original_amount_cents" };
    }
    cents(rawOriginalAmount);
    originalAmountCents = rawOriginalAmount;
  }

  const itemsResult = parseOptionalItems(Reflect.get(raw, "items"));
  if (!itemsResult.ok) {
    return itemsResult;
  }

  const allocatedTicketsResult = parseOptionalAllocatedTickets(Reflect.get(raw, "allocatedTickets"));
  if (!allocatedTicketsResult.ok) {
    return allocatedTicketsResult;
  }

  const ticketsResult = parseOptionalTickets(Reflect.get(raw, "tickets"));
  if (!ticketsResult.ok) {
    return ticketsResult;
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
      ...(organizationId !== undefined ? { organizationId } : {}),
      ...(actorUserId !== undefined ? { actorUserId } : {}),
      ...(originalAmountCents !== undefined ? { originalAmountCents } : {}),
      ...(eventTitle !== undefined ? { eventTitle } : {}),
      ...(venueName !== undefined ? { venueName } : {}),
      ...(eventDateLabel !== undefined ? { eventDateLabel } : {}),
      ...(orderCode !== undefined ? { orderCode } : {}),
      ...(buyerEmail !== undefined ? { buyerEmail } : {}),
      ...(buyerName !== undefined ? { buyerName } : {}),
      ...(buyerPhoneE164 !== undefined ? { buyerPhoneE164 } : {}),
      ...(keyVersion !== undefined ? { keyVersion } : {}),
      ...(itemsResult.items !== undefined ? { items: itemsResult.items } : {}),
      ...(allocatedTicketsResult.allocatedTickets !== undefined
        ? { allocatedTickets: allocatedTicketsResult.allocatedTickets }
        : {}),
      ...(ticketsResult.tickets !== undefined ? { tickets: ticketsResult.tickets } : {}),
    },
  };
}

export function isWorkflowAlreadyExistsError(err: unknown): boolean {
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
    ...(msg.allocatedTickets !== undefined ? { allocatedTickets: msg.allocatedTickets } : {}),
  };
}

async function resolveParamsForDispute(
  msg: WebhookQueueMessage,
  options: WebhooksConsumerOptions,
): Promise<RefundRevokeParams | null> {
  if (options.resolveDisputeParams) {
    return options.resolveDisputeParams(msg);
  }

  if (
    !msg.eventId ||
    !msg.organizationId ||
    !msg.actorUserId ||
    !msg.tickets ||
    msg.tickets.length === 0
  ) {
    return null;
  }

  return {
    orderId: msg.orderId,
    eventId: msg.eventId,
    organizationId: msg.organizationId,
    actorUserId: msg.actorUserId,
    reason: "chargeback_dispute",
    provider: msg.provider === "mercadopago" ? "mercadopago" : "stripe_connect",
    externalPaymentId: msg.externalTxId ?? msg.externalEventId,
    amountCents: msg.amountCents,
    originalAmountCents: msg.originalAmountCents ?? msg.amountCents,
    currency: "MXN",
    tickets: msg.tickets,
    ...(msg.orderCode !== undefined ? { orderCode: msg.orderCode } : {}),
    ...(msg.eventTitle !== undefined ? { eventTitle: msg.eventTitle } : {}),
    ...(msg.buyerEmail !== undefined ? { buyerEmail: msg.buyerEmail } : {}),
    ...(msg.buyerName !== undefined ? { buyerName: msg.buyerName } : {}),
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
  const triggeredDisputeOrderIds: string[] = [];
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

    // 2. Disputas / contracargos -> disparar RefundAndRevokeWorkflow para revocación inmediata de QR
    if (DISPUTE_TRIGGER_EVENTS.has(parsed.eventType)) {
      const disputeOrderKey = `dispute:${parsed.orderId}`;
      if (!dedup.tryAcquireOrder(disputeOrderKey)) {
        deduplicatedCount += 1;
        emitWebhooksConsumerLog("info", {
          event: "webhook.message.deduplicated_dispute_order",
          messageId: msg.id,
          provider: parsed.provider,
          externalEventId: parsed.externalEventId,
          orderId: parsed.orderId,
          eventType: parsed.eventType,
        });
        msg.ack();
        continue;
      }

      let disputeParams: RefundRevokeParams | null;
      try {
        disputeParams = await resolveParamsForDispute(parsed, options);
      } catch {
        dedup.releaseOrder(disputeOrderKey);
        dedup.releaseEvent(eventKey);
        retriedCount += 1;
        emitWebhooksConsumerLog("warn", {
          event: "webhook.dispute_resolver.retry_scheduled",
          messageId: msg.id,
          provider: parsed.provider,
          externalEventId: parsed.externalEventId,
          orderId: parsed.orderId,
          eventType: parsed.eventType,
          reason: "dispute_resolver_transient_error",
        });
        msg.retry({ delaySeconds: retryDelaySeconds });
        continue;
      }

      if (!disputeParams) {
        dedup.releaseOrder(disputeOrderKey);
        dedup.releaseEvent(eventKey);
        invalidCount += 1;
        emitWebhooksConsumerLog("warn", {
          event: "webhook.message.malformed_dlq",
          messageId: msg.id,
          provider: parsed.provider,
          externalEventId: parsed.externalEventId,
          orderId: parsed.orderId,
          eventType: parsed.eventType,
          reason: "missing_dispute_context",
        });
        msg.ack();
        continue;
      }

      // Pre-validar estrictamente ANTES de reservar `refund-${orderId}` en Workflows (evita ID poisoning)
      try {
        validateRefundParams(disputeParams);
        if (disputeParams.orderId !== parsed.orderId) {
          throw new RangeError("dispute_order_id_mismatch");
        }
      } catch {
        dedup.releaseOrder(disputeOrderKey);
        dedup.releaseEvent(eventKey);
        invalidCount += 1;
        emitWebhooksConsumerLog("warn", {
          event: "webhook.message.malformed_dlq",
          messageId: msg.id,
          provider: parsed.provider,
          externalEventId: parsed.externalEventId,
          orderId: parsed.orderId,
          eventType: parsed.eventType,
          reason: "invalid_dispute_params",
        });
        msg.ack();
        continue;
      }

      const refundWorkflowBinding = env.REFUND_REVOKE_WF;
      if (!refundWorkflowBinding) {
        dedup.releaseOrder(disputeOrderKey);
        dedup.releaseEvent(eventKey);
        retriedCount += 1;
        emitWebhooksConsumerLog("warn", {
          event: "webhook.dispute_workflow.retry_scheduled",
          messageId: msg.id,
          provider: parsed.provider,
          externalEventId: parsed.externalEventId,
          orderId: parsed.orderId,
          eventType: parsed.eventType,
          reason: "refund_workflow_binding_unavailable",
        });
        msg.retry({ delaySeconds: retryDelaySeconds });
        continue;
      }

      const refundWorkflowId = `refund-${parsed.orderId}`;
      try {
        await refundWorkflowBinding.create({
          id: refundWorkflowId,
          params: disputeParams,
        });
        triggeredDisputeOrderIds.push(parsed.orderId);
        emitWebhooksConsumerLog("info", {
          event: "webhook.dispute_workflow.triggered",
          messageId: msg.id,
          provider: parsed.provider,
          externalEventId: parsed.externalEventId,
          orderId: parsed.orderId,
          workflowId: refundWorkflowId,
          eventType: parsed.eventType,
        });
        msg.ack();
      } catch (err) {
        if (isWorkflowAlreadyExistsError(err)) {
          alreadyExistsOrderIds.push(parsed.orderId);
          emitWebhooksConsumerLog("info", {
            event: "webhook.dispute_workflow.already_exists",
            messageId: msg.id,
            provider: parsed.provider,
            externalEventId: parsed.externalEventId,
            orderId: parsed.orderId,
            workflowId: refundWorkflowId,
            eventType: parsed.eventType,
          });
          msg.ack();
          continue;
        }

        dedup.releaseOrder(disputeOrderKey);
        dedup.releaseEvent(eventKey);
        retriedCount += 1;
        emitWebhooksConsumerLog("warn", {
          event: "webhook.dispute_workflow.retry_scheduled",
          messageId: msg.id,
          provider: parsed.provider,
          externalEventId: parsed.externalEventId,
          orderId: parsed.orderId,
          workflowId: refundWorkflowId,
          eventType: parsed.eventType,
          reason: "refund_workflow_create_transient_error",
        });
        msg.retry({ delaySeconds: retryDelaySeconds });
      }
      continue;
    }

    // 3. Eventos válidos no orientados a emisión ni disputa (ej. payment_failed / charge.refunded) -> ack limpio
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
      dedup.releaseEvent(eventKey);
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

    // Pre-validar estrictamente ANTES de reservar `fulfill-${orderId}` en Workflows (evita ID poisoning)
    try {
      validateAndNormalizeParams(fulfillmentParams);
      if (fulfillmentParams.orderId !== parsed.orderId) {
        throw new RangeError("fulfillment_order_id_mismatch");
      }
    } catch {
      dedup.releaseOrder(parsed.orderId);
      dedup.releaseEvent(eventKey);
      invalidCount += 1;
      emitWebhooksConsumerLog("warn", {
        event: "webhook.message.malformed_dlq",
        messageId: msg.id,
        provider: parsed.provider,
        externalEventId: parsed.externalEventId,
        orderId: parsed.orderId,
        reason: "invalid_fulfillment_params",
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
    triggeredDisputeOrderIds,
    alreadyExistsOrderIds,
    deduplicatedCount,
    ignoredCount,
    invalidCount,
    retriedCount,
  };
}
