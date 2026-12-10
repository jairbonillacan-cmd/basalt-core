/**
 * F1-011 (🔴 Tier Rojo) — RefundAndRevokeWorkflow durable e idempotente (RF-05, RF-10, ADR-005, ADR-009).
 *
 * Cumple 100% Rules of Workflows:
 * - Cada `step.do` es idempotente, determinista, con retry policy explícita y salidas JSON serializables.
 * - Paso 1 (`revoke-qr-nonces-immediately`): Validación estricta (UUIDs, enteros `Cents` BIGINT,
 *   nonces Base64URL canónicos de 8 bytes) + REVOCACIÓN ATÓMICA INMEDIATA de todos los `qrNonce`
 *   ANTES de llamar a Stripe o Mercado Pago, impidiendo entrada en puerta incluso ante reintentos de pasarela.
 * - Paso 2 (`execute-gateway-refund`): Reembolso idempotente con `Idempotency-Key: refund-${orderId}`:
 *   - Stripe Connect: `POST https://api.stripe.com/v1/refunds` (`reverse_transfer=true`, `refund_application_fee`,
 *     `amount` en centavos enteros BIGINT, `AbortSignal.timeout(10_000)`).
 *   - Mercado Pago: `POST https://api.mercadopago.com/v1/payments/{id}/refunds` (`X-Idempotency-Key`,
 *     serialización decimal exacta desde `BigInt`, cero `float`, `AbortSignal.timeout(10_000)`).
 *   - Disputas (`reason === "chargeback_dispute"`): omite crear un segundo refund, marca orden `disputed`
 *     y mantiene los `qrNonce` revocados permanentemente.
 *   - En replays tras crash en paso 2/3, jamás ejecuta doble reembolso ni des-revoca QRs.
 * - Paso 3 (`record-audit-and-notify`): Escribe `audit_logs` inmutable sin PII/secretos y notifica al comprador
 *   con degradación limpia si falta canal de correo.
 */

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  cents,
  decodeBase64UrlStrict,
  formatMxnCents,
  generateUuidV7,
  isValidUuid,
  verifyTicketQr,
  type Cents,
} from "@eventos/ticketing-domain";
import {
  escapeHtml,
  sendTransactionalEmailWithFailover,
  type CloudflareEmailSender,
  type FulfillmentFetchLike,
  type OrderFulfillmentEnv,
} from "./order-fulfillment";

const STRIPE_REFUNDS_URL = "https://api.stripe.com/v1/refunds";
const MERCADOPAGO_PAYMENTS_BASE_URL = "https://api.mercadopago.com/v1/payments";
const DEFAULT_GATEWAY_TIMEOUT_MS = 10_000;
const MIN_GATEWAY_TIMEOUT_MS = 50;
const MAX_GATEWAY_TIMEOUT_MS = 10_000;
const MAX_TICKETS_PER_REFUND = 10_000;
const MAX_NOTE_LENGTH = 280;

const CONTROL_CHAR_RE = /[\r\n\0]/;
const STRICT_EMAIL_RE = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;
const STRIPE_PAYMENT_ID_RE = /^(?:pi|ch|py)_[A-Za-z0-9_]{6,128}$/;
const STRIPE_ACCOUNT_ID_RE = /^acct_[A-Za-z0-9_]{6,64}$/;
const MP_PAYMENT_ID_RE = /^[0-9]{1,32}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,255}$/;

type RefundRevokeReason =
  | "refund"
  | "event_cancelled"
  | "chargeback_dispute"
  | "oversell_prevented";
type RefundGatewayProvider = "stripe_connect" | "mercadopago" | "free";
type RefundOrderFinalStatus = "refunded" | "disputed";
type RefundAuditAction =
  | "order.refunded_and_revoked"
  | "event.cancelled_order_revoked"
  | "order.disputed_and_revoked"
  | "order.oversell_auto_refunded";

type RefundStripeChargeMode = "destination" | "direct";

const VALID_REASONS = new Set<RefundRevokeReason>([
  "refund",
  "event_cancelled",
  "chargeback_dispute",
  "oversell_prevented",
]);

const VALID_PROVIDERS = new Set<RefundGatewayProvider>([
  "stripe_connect",
  "mercadopago",
  "free",
]);

const VALID_STRIPE_CHARGE_MODES = new Set<RefundStripeChargeMode>(["destination", "direct"]);

export interface RefundTicketTarget {
  readonly ticketId: string;
  readonly qrNonceB64Url: string;
}

export interface RefundRevokeParams {
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly reason: RefundRevokeReason;
  readonly provider: RefundGatewayProvider;
  readonly externalPaymentId: string;
  readonly stripeAccountId?: string | undefined;
  readonly chargeMode?: RefundStripeChargeMode | undefined;
  readonly refundApplicationFee?: boolean | undefined;
  readonly amountCents: number;
  readonly originalAmountCents: number;
  readonly currency?: "MXN" | undefined;
  readonly orderCode?: string | undefined;
  readonly eventTitle?: string | undefined;
  readonly buyerEmail?: string | undefined;
  readonly buyerName?: string | undefined;
  readonly note?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly tickets: readonly RefundTicketTarget[];
}

interface RevokedQrNonceRecord {
  readonly qrNonceB64Url: string;
  readonly ticketId: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly revokedAtIso: string;
  readonly reason: RefundRevokeReason;
  readonly actorUserId: string;
}

interface GatewayRefundExecutionResult {
  readonly provider: RefundGatewayProvider;
  readonly orderStatus: RefundOrderFinalStatus;
  readonly gatewayStatus:
    | "succeeded"
    | "pending"
    | "disputed_no_second_refund"
    | "skipped_zero_amount";
  readonly gatewayRefundId: string | null;
  readonly amountCents: number;
  readonly idempotencyKey: string;
  readonly reverseTransfer: boolean;
  readonly refundApplicationFee: boolean;
  readonly executedAtIso: string;
  readonly deduplicated: boolean;
}

interface RefundAuditLogRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly orderId: string;
  readonly actorUserId: string;
  readonly action: RefundAuditAction;
  readonly reason: RefundRevokeReason;
  readonly provider: RefundGatewayProvider;
  readonly orderStatus: RefundOrderFinalStatus;
  readonly amountCents: number;
  readonly revokedNoncesCount: number;
  readonly gatewayRefundId: string | null;
  readonly idempotencyKey: string;
  readonly occurredAtIso: string;
}

interface RefundNotificationResult {
  readonly status: "sent" | "skipped_no_email" | "skipped_unconfigured" | "degraded_error";
  readonly delivered: boolean;
  readonly providerUsed: "cloudflare_email" | "resend_fallback" | null;
  readonly messageId: string | null;
  readonly warning: string | null;
  readonly deduplicated: boolean;
}

export interface RefundRevokeResult {
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly idempotencyKey: string;
  readonly reason: RefundRevokeReason;
  readonly status: RefundOrderFinalStatus;
  readonly revokedNonces: readonly RevokedQrNonceRecord[];
  readonly gatewayRefund: GatewayRefundExecutionResult;
  readonly auditLog: RefundAuditLogRecord;
  readonly notification: RefundNotificationResult;
  readonly completedAtIso: string;
}

export interface RefundRevokeEnv extends OrderFulfillmentEnv {
  readonly STRIPE_SECRET_KEY?: string | undefined;
  readonly MERCADOPAGO_ACCESS_TOKEN?: string | undefined;
}

export type RefundFetchLike = FulfillmentFetchLike;

export interface RefundWorkflowStepRunner {
  do<T extends Rpc.Serializable<T>>(
    name: string,
    config: WorkflowStepConfig,
    callback: () => Promise<T>,
  ): Promise<T>;
}

export interface RefundRevokeStateStore {
  revokeQrNonces(
    records: readonly RevokedQrNonceRecord[],
  ): { readonly records: readonly RevokedQrNonceRecord[]; readonly newlyRevokedCount: number };
  getRevokedNonce(eventId: string, qrNonceB64Url: string): RevokedQrNonceRecord | null;
  listRevokedNoncesByOrder(orderId: string): readonly RevokedQrNonceRecord[];
  listRevokedNoncesByEvent(eventId: string): readonly RevokedQrNonceRecord[];
  getGatewayRefund(idempotencyKey: string): GatewayRefundExecutionResult | null;
  saveGatewayRefund(
    idempotencyKey: string,
    result: GatewayRefundExecutionResult,
  ): GatewayRefundExecutionResult;
  getAuditLogByIdempotencyKey(idempotencyKey: string): RefundAuditLogRecord | null;
  appendAuditLog(entry: RefundAuditLogRecord): RefundAuditLogRecord;
  listAuditLogsByOrganization(organizationId: string): readonly RefundAuditLogRecord[];
  getNotificationResult(idempotencyKey: string): RefundNotificationResult | null;
  saveNotificationResult(
    idempotencyKey: string,
    result: RefundNotificationResult,
  ): RefundNotificationResult;
}

export interface ExecuteRefundRevokeDeps {
  readonly stateStore?: RefundRevokeStateStore | undefined;
  readonly cfEmailSender?: CloudflareEmailSender | undefined;
  readonly fetchImpl?: RefundFetchLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly mercadoPagoAccessToken?: string | undefined;
}

interface ValidatedRevocationStepOutput {
  readonly idempotencyKey: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly reason: RefundRevokeReason;
  readonly provider: RefundGatewayProvider;
  readonly externalPaymentId: string;
  readonly stripeAccountId: string | null;
  readonly chargeMode: RefundStripeChargeMode;
  readonly refundApplicationFee: boolean;
  readonly amountCents: number;
  readonly originalAmountCents: number;
  readonly orderCode: string;
  readonly eventTitle: string;
  readonly buyerEmail: string | null;
  readonly buyerName: string;
  readonly revokedNonces: readonly RevokedQrNonceRecord[];
  readonly newlyRevokedCount: number;
}

interface AuditAndNotifyStepOutput {
  readonly auditLog: RefundAuditLogRecord;
  readonly notification: RefundNotificationResult;
  readonly completedAtIso: string;
}

export type QrRevocationVerificationResult =
  | {
      readonly ok: true;
      readonly ticketId: string;
      readonly nonceB64Url: string;
      readonly keyVersion: number;
    }
  | {
      readonly ok: false;
      readonly code: "QR_REVOKED" | "QR_INVALID";
      readonly reason: string;
      readonly revokedAtIso?: string | undefined;
      readonly revocationReason?: RefundRevokeReason | undefined;
    };

const REVOKE_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
  timeout: "15 seconds",
};

const GATEWAY_REFUND_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 5, delay: "5 seconds", backoff: "exponential" },
  timeout: "30 seconds",
};

const AUDIT_AND_NOTIFY_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "20 seconds",
};

const MAX_IN_MEMORY_REFUND_ENTRIES = 2_000;
const MAX_IN_MEMORY_REVOKED_NONCES = 20_000;

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (!map.has(key) && map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

export function createInMemoryRefundRevokeStore(): RefundRevokeStateStore {
  const revokedByKey = new Map<string, RevokedQrNonceRecord>();
  const gatewayRefunds = new Map<string, GatewayRefundExecutionResult>();
  const auditLogsByKey = new Map<string, RefundAuditLogRecord>();
  const auditLogsOrdered: RefundAuditLogRecord[] = [];
  const notificationsByKey = new Map<string, RefundNotificationResult>();

  const makeNonceKey = (eventId: string, qrNonceB64Url: string): string =>
    `${eventId}:${qrNonceB64Url}`;

  return {
    revokeQrNonces(records) {
      let newlyRevokedCount = 0;
      const persisted: RevokedQrNonceRecord[] = [];
      for (const record of records) {
        const key = makeNonceKey(record.eventId, record.qrNonceB64Url);
        const existing = revokedByKey.get(key);
        if (existing) {
          // Jamás des-revocar ni sobrescribir el timestamp original de revocación
          persisted.push(existing);
        } else {
          setBoundedMapEntry(revokedByKey, key, record, MAX_IN_MEMORY_REVOKED_NONCES);
          persisted.push(record);
          newlyRevokedCount += 1;
        }
      }
      return { records: persisted, newlyRevokedCount };
    },
    getRevokedNonce(eventId, qrNonceB64Url) {
      return revokedByKey.get(makeNonceKey(eventId, qrNonceB64Url)) ?? null;
    },
    listRevokedNoncesByOrder(orderId) {
      const out: RevokedQrNonceRecord[] = [];
      for (const record of revokedByKey.values()) {
        if (record.orderId === orderId) out.push(record);
      }
      return out;
    },
    listRevokedNoncesByEvent(eventId) {
      const out: RevokedQrNonceRecord[] = [];
      for (const record of revokedByKey.values()) {
        if (record.eventId === eventId) out.push(record);
      }
      return out;
    },
    getGatewayRefund(idempotencyKey) {
      return gatewayRefunds.get(idempotencyKey) ?? null;
    },
    saveGatewayRefund(idempotencyKey, result) {
      const existing = gatewayRefunds.get(idempotencyKey);
      if (existing) return existing;
      setBoundedMapEntry(gatewayRefunds, idempotencyKey, result, MAX_IN_MEMORY_REFUND_ENTRIES);
      return result;
    },
    getAuditLogByIdempotencyKey(idempotencyKey) {
      return auditLogsByKey.get(idempotencyKey) ?? null;
    },
    appendAuditLog(entry) {
      const existing = auditLogsByKey.get(entry.idempotencyKey);
      if (existing) return existing;
      if (auditLogsOrdered.length >= MAX_IN_MEMORY_REFUND_ENTRIES) {
        const dropped = auditLogsOrdered.shift();
        if (dropped) {
          auditLogsByKey.delete(dropped.idempotencyKey);
        }
      }
      auditLogsByKey.set(entry.idempotencyKey, entry);
      auditLogsOrdered.push(entry);
      return entry;
    },
    listAuditLogsByOrganization(organizationId) {
      return auditLogsOrdered.filter((entry) => entry.organizationId === organizationId);
    },
    getNotificationResult(idempotencyKey) {
      return notificationsByKey.get(idempotencyKey) ?? null;
    },
    saveNotificationResult(idempotencyKey, result) {
      const existing = notificationsByKey.get(idempotencyKey);
      if (existing) return existing;
      setBoundedMapEntry(notificationsByKey, idempotencyKey, result, MAX_IN_MEMORY_REFUND_ENTRIES);
      return result;
    },
  };
}

const DEFAULT_REFUND_REVOKE_STORE = createInMemoryRefundRevokeStore();

function readEnvString(env: RefundRevokeEnv | Env, key: keyof RefundRevokeEnv): string | undefined {
  const value: unknown = Reflect.get(env, key);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_GATEWAY_TIMEOUT_MS;
  }
  return Math.max(MIN_GATEWAY_TIMEOUT_MS, Math.min(MAX_GATEWAY_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

/**
 * Convierte enteros `Cents` BIGINT a cadena decimal exacta con 2 decimales (`"1900.00"`)
 * sin aritmética flotante (ADR-005).
 */
function centsToExactDecimalJsonNumber(amount: Cents): string {
  const whole = amount / 100n;
  const frac = (amount % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}`;
}

function emitRefundLog(
  level: "info" | "warn",
  payload: {
    readonly event: string;
    readonly orderId: string;
    readonly eventId?: string | undefined;
    readonly organizationId?: string | undefined;
    readonly actorUserId?: string | undefined;
    readonly reason?: RefundRevokeReason | undefined;
    readonly provider?: RefundGatewayProvider | undefined;
    readonly idempotencyKey?: string | undefined;
    readonly revokedCount?: number | undefined;
    readonly amountCents?: number | undefined;
    readonly status?: string | undefined;
    readonly warning?: string | null | undefined;
  },
): void {
  // Cero PII (jamás buyerEmail, buyerName, tokens, secretos ni qrNonce crudo) (ADR-010)
  const serialized = JSON.stringify({
    service: "eventos-workflows-worker",
    domain: "workflows.refund-revoke",
    ...payload,
  });
  if (level === "warn") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}

function formatShortOrderCode(orderId: string, provided?: unknown): string {
  const trimmed = typeof provided === "string" ? provided.trim() : "";
  if (trimmed && trimmed.length <= 32 && !CONTROL_CHAR_RE.test(trimmed)) {
    return trimmed;
  }
  return `EV-${orderId.replace(/-/g, "").slice(-6).toUpperCase()}`;
}

function resolveAuditAction(reason: RefundRevokeReason): RefundAuditAction {
  switch (reason) {
    case "chargeback_dispute":
      return "order.disputed_and_revoked";
    case "event_cancelled":
      return "event.cancelled_order_revoked";
    case "oversell_prevented":
      return "order.oversell_auto_refunded";
    case "refund":
      return "order.refunded_and_revoked";
  }
}

export function validateRefundParams(params: RefundRevokeParams): {
  readonly idempotencyKey: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly reason: RefundRevokeReason;
  readonly provider: RefundGatewayProvider;
  readonly externalPaymentId: string;
  readonly stripeAccountId: string | null;
  readonly chargeMode: RefundStripeChargeMode;
  readonly refundApplicationFee: boolean;
  readonly amountCents: number;
  readonly originalAmountCents: number;
  readonly orderCode: string;
  readonly eventTitle: string;
  readonly buyerEmail: string | null;
  readonly buyerName: string;
  readonly tickets: readonly RefundTicketTarget[];
} {
  if (!params || typeof params !== "object") {
    throw new NonRetryableError("INVALID_REFUND_PARAMS: Payload de reembolso ausente.");
  }

  if (typeof params.orderId !== "string" || !isValidUuid(params.orderId)) {
    throw new NonRetryableError("INVALID_ORDER_ID: orderId debe ser un UUID válido.");
  }
  if (typeof params.eventId !== "string" || !isValidUuid(params.eventId)) {
    throw new NonRetryableError("INVALID_EVENT_ID: eventId debe ser un UUID válido.");
  }
  if (typeof params.organizationId !== "string" || !isValidUuid(params.organizationId)) {
    throw new NonRetryableError("INVALID_ORG_ID: organizationId debe ser un UUID válido.");
  }
  if (typeof params.actorUserId !== "string" || !isValidUuid(params.actorUserId)) {
    throw new NonRetryableError("INVALID_ACTOR_USER_ID: actorUserId debe ser un UUID válido.");
  }
  if (!VALID_REASONS.has(params.reason)) {
    throw new NonRetryableError("INVALID_REFUND_REASON: Motivo de reembolso/revocación no soportado.");
  }
  if (!VALID_PROVIDERS.has(params.provider)) {
    throw new NonRetryableError("INVALID_GATEWAY_PROVIDER: Pasarela no soportada.");
  }

  const currency = params.currency ?? "MXN";
  if (currency !== "MXN") {
    throw new NonRetryableError("INVALID_CURRENCY: Solo se soporta moneda MXN.");
  }

  if (!Number.isSafeInteger(params.originalAmountCents) || params.originalAmountCents < 0) {
    throw new NonRetryableError(
      "INVALID_ORIGINAL_AMOUNT: originalAmountCents debe ser entero >= 0.",
    );
  }
  if (!Number.isSafeInteger(params.amountCents) || params.amountCents < 0) {
    throw new NonRetryableError("INVALID_REFUND_AMOUNT: amountCents debe ser entero >= 0.");
  }
  const originalCents = cents(params.originalAmountCents);
  const refundCents = cents(params.amountCents);
  if (refundCents > originalCents) {
    throw new NonRetryableError(
      "INVALID_REFUND_AMOUNT: El monto a reembolsar excede el monto original pagado.",
    );
  }
  if (params.provider !== "free" && params.reason !== "chargeback_dispute" && refundCents <= 0n) {
    throw new NonRetryableError(
      "INVALID_REFUND_AMOUNT: El monto a reembolsar para pasarela pagada debe ser > 0 centavos.",
    );
  }

  const externalPaymentId =
    typeof params.externalPaymentId === "string" ? params.externalPaymentId.trim() : "";
  if (externalPaymentId.length === 0 || CONTROL_CHAR_RE.test(externalPaymentId)) {
    throw new NonRetryableError("INVALID_EXTERNAL_PAYMENT_ID: externalPaymentId inválido.");
  }
  if (params.provider === "stripe_connect" && !STRIPE_PAYMENT_ID_RE.test(externalPaymentId)) {
    throw new NonRetryableError(
      "INVALID_STRIPE_PAYMENT_ID: externalPaymentId Stripe debe iniciar con pi_/ch_/py_.",
    );
  }
  if (params.provider === "mercadopago" && !MP_PAYMENT_ID_RE.test(externalPaymentId)) {
    throw new NonRetryableError(
      "INVALID_MP_PAYMENT_ID: externalPaymentId Mercado Pago debe ser numérico.",
    );
  }

  let stripeAccountId: string | null = null;
  const rawStripeAccountId: unknown = params.stripeAccountId;
  if (rawStripeAccountId !== undefined && rawStripeAccountId !== null) {
    if (typeof rawStripeAccountId !== "string") {
      throw new NonRetryableError("INVALID_STRIPE_ACCOUNT_ID: stripeAccountId inválido.");
    }
    const trimmedAcct = rawStripeAccountId.trim();
    if (trimmedAcct.length > 0) {
      if (!STRIPE_ACCOUNT_ID_RE.test(trimmedAcct)) {
        throw new NonRetryableError("INVALID_STRIPE_ACCOUNT_ID: stripeAccountId inválido.");
      }
      stripeAccountId = trimmedAcct;
    }
  }

  const chargeMode: RefundStripeChargeMode = params.chargeMode ?? "destination";
  if (!VALID_STRIPE_CHARGE_MODES.has(chargeMode)) {
    throw new NonRetryableError(
      "INVALID_STRIPE_CHARGE_MODE: chargeMode debe ser 'destination' o 'direct'.",
    );
  }
  if (params.provider === "stripe_connect" && chargeMode === "direct" && !stripeAccountId) {
    throw new NonRetryableError(
      "MISSING_STRIPE_ACCOUNT_ID: chargeMode='direct' requiere stripeAccountId válido.",
    );
  }

  const rawIdempotencyKey: unknown = params.idempotencyKey;
  if (rawIdempotencyKey !== undefined && rawIdempotencyKey !== null && typeof rawIdempotencyKey !== "string") {
    throw new NonRetryableError("INVALID_IDEMPOTENCY_KEY: Idempotency-Key inválida.");
  }
  const idempotencyKey = (
    typeof rawIdempotencyKey === "string" ? rawIdempotencyKey : `refund-${params.orderId}`
  ).trim();
  if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    throw new NonRetryableError("INVALID_IDEMPOTENCY_KEY: Idempotency-Key inválida.");
  }

  const rawNote: unknown = params.note;
  if (rawNote !== undefined && rawNote !== null) {
    if (typeof rawNote !== "string" || rawNote.length > MAX_NOTE_LENGTH || CONTROL_CHAR_RE.test(rawNote)) {
      throw new NonRetryableError("INVALID_REFUND_NOTE: Nota de reembolso inválida.");
    }
  }

  let buyerEmail: string | null = null;
  const rawBuyerEmail: unknown = params.buyerEmail;
  if (rawBuyerEmail !== undefined && rawBuyerEmail !== null) {
    if (typeof rawBuyerEmail !== "string") {
      throw new NonRetryableError("INVALID_BUYER_EMAIL: Correo electrónico del comprador inválido.");
    }
    const trimmedEmail = rawBuyerEmail.trim();
    if (trimmedEmail.length > 0) {
      const normalizedEmail = trimmedEmail.toLowerCase();
      if (
        normalizedEmail.length > 254 ||
        CONTROL_CHAR_RE.test(normalizedEmail) ||
        !STRICT_EMAIL_RE.test(normalizedEmail)
      ) {
        throw new NonRetryableError("INVALID_BUYER_EMAIL: Correo electrónico del comprador inválido.");
      }
      buyerEmail = normalizedEmail;
    }
  }

  const allowEmptyTickets = params.reason === "oversell_prevented";
  if (
    !Array.isArray(params.tickets) ||
    (!allowEmptyTickets && params.tickets.length === 0) ||
    params.tickets.length > MAX_TICKETS_PER_REFUND
  ) {
    throw new NonRetryableError(
      "INVALID_REFUND_TICKETS: Se requiere entre 1 y 10,000 boletos para revocación QR.",
    );
  }

  const seenNonces = new Set<string>();
  const validatedTickets: RefundTicketTarget[] = [];
  for (const ticket of params.tickets) {
    if (!ticket || typeof ticket !== "object") {
      throw new NonRetryableError("INVALID_TICKET_TARGET: Registro de boleto malformado.");
    }
    if (typeof ticket.ticketId !== "string" || !isValidUuid(ticket.ticketId)) {
      throw new NonRetryableError("INVALID_TICKET_ID: ticketId debe ser un UUID válido.");
    }
    const nonceStr = typeof ticket.qrNonceB64Url === "string" ? ticket.qrNonceB64Url.trim() : "";
    const decodedNonce = decodeBase64UrlStrict(nonceStr);
    if (!decodedNonce || decodedNonce.byteLength !== 8) {
      throw new NonRetryableError(
        "INVALID_QR_NONCE: qrNonceB64Url debe ser Base64URL canónico de exactamente 8 bytes.",
      );
    }
    if (!seenNonces.has(nonceStr)) {
      seenNonces.add(nonceStr);
      validatedTickets.push({
        ticketId: ticket.ticketId,
        qrNonceB64Url: nonceStr,
      });
    }
  }

  const rawBuyerName = typeof params.buyerName === "string" ? params.buyerName.trim() : "";
  const buyerName =
    rawBuyerName.length > 0 && rawBuyerName.length <= 120 && !CONTROL_CHAR_RE.test(rawBuyerName)
      ? rawBuyerName
      : "Asistente eventos.now";

  const rawEventTitle = typeof params.eventTitle === "string" ? params.eventTitle.trim() : "";
  const eventTitle =
    rawEventTitle.length > 0 && rawEventTitle.length <= 160 && !CONTROL_CHAR_RE.test(rawEventTitle)
      ? rawEventTitle
      : "Evento en eventos.now";

  return {
    idempotencyKey,
    orderId: params.orderId,
    eventId: params.eventId,
    organizationId: params.organizationId,
    actorUserId: params.actorUserId,
    reason: params.reason,
    provider: params.provider,
    externalPaymentId,
    stripeAccountId,
    chargeMode,
    refundApplicationFee: Boolean(params.refundApplicationFee),
    amountCents: params.amountCents,
    originalAmountCents: params.originalAmountCents,
    orderCode: formatShortOrderCode(params.orderId, params.orderCode),
    eventTitle,
    buyerEmail,
    buyerName,
    tickets: validatedTickets,
  };
}

async function executeStripeRefundCall(input: {
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly reason: RefundRevokeReason;
  readonly externalPaymentId: string;
  readonly stripeAccountId: string | null;
  readonly chargeMode: RefundStripeChargeMode;
  readonly refundApplicationFee: boolean;
  readonly amountCents: Cents;
  readonly idempotencyKey: string;
  readonly stripeSecretKey: string;
  readonly fetchImpl: RefundFetchLike;
  readonly timeoutMs: number;
  readonly nowMs: number;
}): Promise<GatewayRefundExecutionResult> {
  const isDirectCharge = input.chargeMode === "direct";
  const form = new URLSearchParams();
  if (input.externalPaymentId.startsWith("pi_")) {
    form.set("payment_intent", input.externalPaymentId);
  } else {
    form.set("charge", input.externalPaymentId);
  }
  form.set("amount", input.amountCents.toString());
  // Stripe Connect: Destination Charges usan reverse_transfer=true SIN cabecera Stripe-Account;
  // Direct Charges usan cabecera Stripe-Account SIN reverse_transfer (mutuamente excluyentes en Stripe API).
  if (!isDirectCharge) {
    form.set("reverse_transfer", "true");
  }
  form.set("refund_application_fee", input.refundApplicationFee ? "true" : "false");
  form.set("reason", "requested_by_customer");
  form.set("metadata[order_id]", input.orderId);
  form.set("metadata[event_id]", input.eventId);
  form.set("metadata[organization_id]", input.organizationId);
  form.set("metadata[refund_reason]", input.reason);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.stripeSecretKey}`,
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "Idempotency-Key": input.idempotencyKey,
  };
  if (isDirectCharge && input.stripeAccountId) {
    headers["Stripe-Account"] = input.stripeAccountId;
  }

  let response: Response;
  try {
    response = await input.fetchImpl(STRIPE_REFUNDS_URL, {
      method: "POST",
      headers,
      body: form.toString(),
      signal: AbortSignal.timeout(input.timeoutMs),
    });
  } catch (err) {
    const netReason =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
        ? "timeout"
        : "network_error";
    throw new Error(`STRIPE_REFUND_RETRYABLE: Fallo de red (${netReason}) al reembolsar en Stripe.`, {
      cause: err,
    });
  }

  if (!response.ok) {
    if (response.status >= 400 && response.status < 500 && response.status !== 409 && response.status !== 429) {
      throw new NonRetryableError(
        `STRIPE_REFUND_REJECTED: Stripe rechazó el reembolso con HTTP ${response.status}.`,
      );
    }
    throw new Error(
      `STRIPE_REFUND_RETRYABLE: Stripe respondió HTTP ${response.status}; se reintentará con Idempotency-Key.`,
    );
  }

  let refundId = `re_${input.orderId.replace(/-/g, "").slice(0, 20)}`;
  let gatewayStatus: "succeeded" | "pending" = "succeeded";
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    // Respuesta 2xx sin JSON detallado: mantener ID determinista
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const idVal: unknown = Reflect.get(parsed, "id");
    if (typeof idVal === "string" && idVal.trim().length > 0) {
      refundId = idVal.trim();
    }
    const statusVal: unknown = Reflect.get(parsed, "status");
    if (
      statusVal === "failed" ||
      statusVal === "canceled" ||
      statusVal === "cancelled" ||
      statusVal === "rejected" ||
      statusVal === "requires_action"
    ) {
      throw new NonRetryableError(
        `STRIPE_REFUND_FAILED_STATUS: Stripe devolvió estado no exitoso '${statusVal}'.`,
      );
    }
    if (statusVal === "pending") {
      gatewayStatus = "pending";
    }
  }

  return {
    provider: "stripe_connect",
    orderStatus: "refunded",
    gatewayStatus,
    gatewayRefundId: refundId,
    amountCents: Number(input.amountCents),
    idempotencyKey: input.idempotencyKey,
    reverseTransfer: !isDirectCharge,
    refundApplicationFee: input.refundApplicationFee,
    executedAtIso: new Date(input.nowMs).toISOString(),
    deduplicated: false,
  };
}

async function executeMercadoPagoRefundCall(input: {
  readonly orderId: string;
  readonly externalPaymentId: string;
  readonly amountCents: Cents;
  readonly idempotencyKey: string;
  readonly accessToken: string;
  readonly fetchImpl: RefundFetchLike;
  readonly timeoutMs: number;
  readonly nowMs: number;
}): Promise<GatewayRefundExecutionResult> {
  const url = `${MERCADOPAGO_PAYMENTS_BASE_URL}/${encodeURIComponent(input.externalPaymentId)}/refunds`;
  // Serialización JSON decimal directa desde BigInt (cero float IEEE-754)
  const decimalAmountLiteral = centsToExactDecimalJsonNumber(input.amountCents);
  const bodyJson = `{"amount":${decimalAmountLiteral}}`;

  let response: Response;
  try {
    response = await input.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Idempotency-Key": input.idempotencyKey,
      },
      body: bodyJson,
      signal: AbortSignal.timeout(input.timeoutMs),
    });
  } catch (err) {
    const netReason =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
        ? "timeout"
        : "network_error";
    throw new Error(
      `MP_REFUND_RETRYABLE: Fallo de red (${netReason}) al reembolsar en Mercado Pago.`,
      { cause: err },
    );
  }

  if (!response.ok) {
    if (response.status >= 400 && response.status < 500 && response.status !== 409 && response.status !== 429) {
      throw new NonRetryableError(
        `MP_REFUND_REJECTED: Mercado Pago rechazó el reembolso con HTTP ${response.status}.`,
      );
    }
    throw new Error(
      `MP_REFUND_RETRYABLE: Mercado Pago respondió HTTP ${response.status}; se reintentará con X-Idempotency-Key.`,
    );
  }

  let refundId = `mp_ref_${input.orderId.replace(/-/g, "").slice(0, 16)}`;
  let gatewayStatus: "succeeded" | "pending" = "succeeded";
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    // Respuesta 2xx sin cuerpo JSON: conservar identificador determinista
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const idVal: unknown = Reflect.get(parsed, "id");
    if (typeof idVal === "string" && idVal.trim().length > 0) {
      refundId = idVal.trim();
    } else if (typeof idVal === "number" && Number.isSafeInteger(idVal)) {
      refundId = String(idVal);
    }
    const statusVal: unknown = Reflect.get(parsed, "status");
    if (
      statusVal === "failed" ||
      statusVal === "canceled" ||
      statusVal === "cancelled" ||
      statusVal === "rejected" ||
      statusVal === "requires_action"
    ) {
      throw new NonRetryableError(
        `MP_REFUND_FAILED_STATUS: Mercado Pago devolvió estado no exitoso '${statusVal}'.`,
      );
    }
    if (statusVal === "in_process" || statusVal === "pending") {
      gatewayStatus = "pending";
    }
  }

  return {
    provider: "mercadopago",
    orderStatus: "refunded",
    gatewayStatus,
    gatewayRefundId: refundId,
    amountCents: Number(input.amountCents),
    idempotencyKey: input.idempotencyKey,
    reverseTransfer: false,
    refundApplicationFee: false,
    executedAtIso: new Date(input.nowMs).toISOString(),
    deduplicated: false,
  };
}

function renderRefundNotificationEmail(input: {
  readonly orderCode: string;
  readonly buyerName: string;
  readonly eventTitle: string;
  readonly reason: RefundRevokeReason;
  readonly amountCents: number;
  readonly revokedCount: number;
}): { readonly subject: string; readonly html: string; readonly text: string } {
  const formattedAmount = formatMxnCents(cents(input.amountCents));
  const heading =
    input.reason === "chargeback_dispute"
      ? `Actualización de disputa en tu orden ${input.orderCode}`
      : input.reason === "event_cancelled"
        ? `Evento cancelado y reembolso iniciado · Orden ${input.orderCode}`
        : input.reason === "oversell_prevented"
          ? `Reembolso automático por inventario agotado · Orden ${input.orderCode}`
          : `Reembolso confirmado · Orden ${input.orderCode}`;

  const bodyCopy =
    input.reason === "chargeback_dispute"
      ? `Registramos un contracargo bancario en la orden ${input.orderCode} para ${input.eventTitle}. Tus ${input.revokedCount} código(s) QR fueron revocados de forma permanente.`
      : input.reason === "oversell_prevented"
        ? `Tu reserva para ${input.eventTitle} expiró antes de confirmarse el pago, por lo que iniciamos el reembolso automático íntegro por ${formattedAmount} en la orden ${input.orderCode}.`
        : `Procesamos tu reembolso por ${formattedAmount} de la orden ${input.orderCode} para ${input.eventTitle}. Tus ${input.revokedCount} código(s) QR anteriores han sido revocados de inmediato y ya no permiten acceso.`;

  const html = `<!doctype html>
<html lang="es-MX">
<head><meta charset="utf-8"><title>${escapeHtml(heading)}</title></head>
<body style="margin:0;padding:24px;background:#000000;color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#09090b;border:1px solid #27272a;border-radius:16px;padding:24px;">
    <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#00c853;font-weight:700;">eventos.now · Notificación de orden</p>
    <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;color:#ffffff;">Hola, ${escapeHtml(input.buyerName)}</h1>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#d4d4d8;">${escapeHtml(bodyCopy)}</p>
    <div style="background:#111114;border:1px solid #27272a;border-radius:12px;padding:14px 16px;font-size:13px;color:#d4d4d8;">
      <div><strong>Orden:</strong> ${escapeHtml(input.orderCode)}</div>
      <div><strong>Evento:</strong> ${escapeHtml(input.eventTitle)}</div>
      <div><strong>Monto:</strong> ${escapeHtml(formattedAmount)}</div>
      <div><strong>QR revocados:</strong> ${input.revokedCount}</div>
    </div>
  </div>
</body>
</html>`;

  const text = [
    `eventos.now — ${heading}`,
    `Hola, ${input.buyerName}.`,
    bodyCopy,
    `Orden: ${input.orderCode}`,
    `Evento: ${input.eventTitle}`,
    `Monto: ${formattedAmount}`,
    `QR revocados: ${input.revokedCount}`,
  ].join("\n");

  return { subject: heading, html, text };
}

/**
 * Verificación de puerta (online u offline manifest delta): valida criptográficamente Ed25519
 * y rechaza de inmediato con `QR_REVOKED` si el `qrNonce` figura en `revokedNonces`.
 */
export async function verifyQrAgainstRevocationRegistry(input: {
  readonly payload: string;
  readonly expectedEventId: string;
  readonly publicKeysByVersion: ReadonlyMap<number, CryptoKey>;
  readonly stateStore: RefundRevokeStateStore;
}): Promise<QrRevocationVerificationResult> {
  const verified = await verifyTicketQr({
    payload: input.payload,
    expectedEventId: input.expectedEventId,
    publicKeysByVersion: input.publicKeysByVersion,
  });
  if (!verified.ok) {
    return {
      ok: false,
      code: "QR_INVALID",
      reason: verified.reason,
    };
  }

  const revoked = input.stateStore.getRevokedNonce(input.expectedEventId, verified.nonceB64Url);
  if (revoked) {
    return {
      ok: false,
      code: "QR_REVOKED",
      reason: "qr_nonce_revoked",
      revokedAtIso: revoked.revokedAtIso,
      revocationReason: revoked.reason,
    };
  }

  return {
    ok: true,
    ticketId: verified.ticketId,
    nonceB64Url: verified.nonceB64Url,
    keyVersion: verified.keyVersion,
  };
}

/**
 * Motor durable paso-a-paso inyectable de RefundAndRevokeWorkflow.
 * Garantiza revocación QR ANTES del reembolso en pasarela e idempotencia total en replays.
 */
export async function executeRefundAndRevoke(
  params: RefundRevokeParams,
  env: RefundRevokeEnv | Env,
  step: RefundWorkflowStepRunner,
  deps: ExecuteRefundRevokeDeps = {},
): Promise<RefundRevokeResult> {
  const stateStore = deps.stateStore ?? DEFAULT_REFUND_REVOKE_STORE;
  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const nowFn = deps.now ?? (() => Date.now());
  const timeoutMs = clampTimeoutMs(deps.timeoutMs);

  // Paso 1 — Validación estricta + Revocación INMEDIATA de todos los qrNonce (ANTES de Stripe/MP)
  const revokedStep = await step.do<ValidatedRevocationStepOutput>(
    "revoke-qr-nonces-immediately",
    REVOKE_STEP_CONFIG,
    async () => {
      const validated = validateRefundParams(params);
      const revokedAtIso = new Date(nowFn()).toISOString();

      const revocationRecords: RevokedQrNonceRecord[] = validated.tickets.map((ticket) => ({
        qrNonceB64Url: ticket.qrNonceB64Url,
        ticketId: ticket.ticketId,
        orderId: validated.orderId,
        eventId: validated.eventId,
        organizationId: validated.organizationId,
        revokedAtIso,
        reason: validated.reason,
        actorUserId: validated.actorUserId,
      }));

      const persisted = stateStore.revokeQrNonces(revocationRecords);

      emitRefundLog("info", {
        event: "qr_nonces.revoked_immediately",
        orderId: validated.orderId,
        eventId: validated.eventId,
        organizationId: validated.organizationId,
        actorUserId: validated.actorUserId,
        reason: validated.reason,
        idempotencyKey: validated.idempotencyKey,
        revokedCount: persisted.records.length,
        status: persisted.newlyRevokedCount === 0 ? "already_revoked" : "revoked",
      });

      return {
        idempotencyKey: validated.idempotencyKey,
        orderId: validated.orderId,
        eventId: validated.eventId,
        organizationId: validated.organizationId,
        actorUserId: validated.actorUserId,
        reason: validated.reason,
        provider: validated.provider,
        externalPaymentId: validated.externalPaymentId,
        stripeAccountId: validated.stripeAccountId,
        chargeMode: validated.chargeMode,
        refundApplicationFee: validated.refundApplicationFee,
        amountCents: validated.amountCents,
        originalAmountCents: validated.originalAmountCents,
        orderCode: validated.orderCode,
        eventTitle: validated.eventTitle,
        buyerEmail: validated.buyerEmail,
        buyerName: validated.buyerName,
        revokedNonces: persisted.records,
        newlyRevokedCount: persisted.newlyRevokedCount,
      };
    },
  );

  // Paso 2 — Reembolso en Pasarela con Idempotency-Key (o marcado `disputed` sin doble refund)
  const gatewayResult = await step.do<GatewayRefundExecutionResult>(
    "execute-gateway-refund",
    GATEWAY_REFUND_STEP_CONFIG,
    async () => {
      const existing = stateStore.getGatewayRefund(revokedStep.idempotencyKey);
      if (existing) {
        emitRefundLog("info", {
          event: "gateway_refund.idempotent_reuse",
          orderId: revokedStep.orderId,
          eventId: revokedStep.eventId,
          organizationId: revokedStep.organizationId,
          provider: existing.provider,
          idempotencyKey: revokedStep.idempotencyKey,
          amountCents: existing.amountCents,
          status: existing.gatewayStatus,
        });
        return {
          ...existing,
          deduplicated: true,
        };
      }

      // En disputas/contracargos, el banco ya debitó: NUNCA emitir segundo refund, marcar `disputed`
      if (revokedStep.reason === "chargeback_dispute") {
        const disputeOutcome: GatewayRefundExecutionResult = {
          provider: revokedStep.provider,
          orderStatus: "disputed",
          gatewayStatus: "disputed_no_second_refund",
          gatewayRefundId: null,
          amountCents: revokedStep.amountCents,
          idempotencyKey: revokedStep.idempotencyKey,
          reverseTransfer: false,
          refundApplicationFee: false,
          executedAtIso: new Date(nowFn()).toISOString(),
          deduplicated: false,
        };
        const saved = stateStore.saveGatewayRefund(revokedStep.idempotencyKey, disputeOutcome);
        emitRefundLog("warn", {
          event: "order.disputed_second_refund_skipped",
          orderId: revokedStep.orderId,
          eventId: revokedStep.eventId,
          organizationId: revokedStep.organizationId,
          reason: revokedStep.reason,
          provider: revokedStep.provider,
          idempotencyKey: revokedStep.idempotencyKey,
          amountCents: revokedStep.amountCents,
          status: "disputed",
        });
        return saved;
      }

      // Órdenes gratuitas ($0) o monto cero: sin llamada HTTP a pasarela
      if (revokedStep.provider === "free" || revokedStep.amountCents === 0) {
        const zeroOutcome: GatewayRefundExecutionResult = {
          provider: revokedStep.provider,
          orderStatus: "refunded",
          gatewayStatus: "skipped_zero_amount",
          gatewayRefundId: null,
          amountCents: 0,
          idempotencyKey: revokedStep.idempotencyKey,
          reverseTransfer: false,
          refundApplicationFee: false,
          executedAtIso: new Date(nowFn()).toISOString(),
          deduplicated: false,
        };
        return stateStore.saveGatewayRefund(revokedStep.idempotencyKey, zeroOutcome);
      }

      const refundCents = cents(revokedStep.amountCents);
      let executed: GatewayRefundExecutionResult;

      if (revokedStep.provider === "stripe_connect") {
        const stripeSecretKey = readEnvString(env, "STRIPE_SECRET_KEY");
        if (!stripeSecretKey) {
          throw new NonRetryableError(
            "STRIPE_CONFIG_MISSING: STRIPE_SECRET_KEY no configurada para ejecutar reembolso.",
          );
        }
        executed = await executeStripeRefundCall({
          orderId: revokedStep.orderId,
          eventId: revokedStep.eventId,
          organizationId: revokedStep.organizationId,
          reason: revokedStep.reason,
          externalPaymentId: revokedStep.externalPaymentId,
          stripeAccountId: revokedStep.stripeAccountId,
          chargeMode: revokedStep.chargeMode,
          refundApplicationFee: revokedStep.refundApplicationFee,
          amountCents: refundCents,
          idempotencyKey: revokedStep.idempotencyKey,
          stripeSecretKey,
          fetchImpl,
          timeoutMs,
          nowMs: nowFn(),
        });
      } else {
        const mpToken =
          deps.mercadoPagoAccessToken?.trim() || readEnvString(env, "MERCADOPAGO_ACCESS_TOKEN");
        if (!mpToken) {
          throw new NonRetryableError(
            "MP_CONFIG_MISSING: MERCADOPAGO_ACCESS_TOKEN no configurada para ejecutar reembolso.",
          );
        }
        executed = await executeMercadoPagoRefundCall({
          orderId: revokedStep.orderId,
          externalPaymentId: revokedStep.externalPaymentId,
          amountCents: refundCents,
          idempotencyKey: revokedStep.idempotencyKey,
          accessToken: mpToken,
          fetchImpl,
          timeoutMs,
          nowMs: nowFn(),
        });
      }

      const saved = stateStore.saveGatewayRefund(revokedStep.idempotencyKey, executed);
      emitRefundLog("info", {
        event: "gateway_refund.executed",
        orderId: revokedStep.orderId,
        eventId: revokedStep.eventId,
        organizationId: revokedStep.organizationId,
        reason: revokedStep.reason,
        provider: saved.provider,
        idempotencyKey: revokedStep.idempotencyKey,
        amountCents: saved.amountCents,
        status: saved.gatewayStatus,
      });
      return saved;
    },
  );

  // Paso 3 — Registro inmutable en `audit_logs` (sin PII/secretos) + notificación degradable
  const finalStep = await step.do<AuditAndNotifyStepOutput>(
    "record-audit-and-notify",
    AUDIT_AND_NOTIFY_STEP_CONFIG,
    async () => {
      const completedAtIso = new Date(nowFn()).toISOString();

      const existingAudit = stateStore.getAuditLogByIdempotencyKey(revokedStep.idempotencyKey);
      const auditLog =
        existingAudit ??
        stateStore.appendAuditLog({
          id: generateUuidV7(nowFn()),
          organizationId: revokedStep.organizationId,
          eventId: revokedStep.eventId,
          orderId: revokedStep.orderId,
          actorUserId: revokedStep.actorUserId,
          action: resolveAuditAction(revokedStep.reason),
          reason: revokedStep.reason,
          provider: gatewayResult.provider,
          orderStatus: gatewayResult.orderStatus,
          amountCents: gatewayResult.amountCents,
          revokedNoncesCount: revokedStep.revokedNonces.length,
          gatewayRefundId: gatewayResult.gatewayRefundId,
          idempotencyKey: revokedStep.idempotencyKey,
          occurredAtIso: completedAtIso,
        });

      const existingNotif = stateStore.getNotificationResult(revokedStep.idempotencyKey);
      if (existingNotif) {
        return {
          auditLog,
          notification: {
            ...existingNotif,
            deduplicated: true,
          },
          completedAtIso,
        };
      }

      let notification: RefundNotificationResult;
      if (!revokedStep.buyerEmail) {
        notification = {
          status: "skipped_no_email",
          delivered: false,
          providerUsed: null,
          messageId: null,
          warning: null,
          deduplicated: false,
        };
      } else {
        const hasEmailChannel =
          Boolean(deps.cfEmailSender) ||
          Boolean(Reflect.get(env, "EMAIL_SEND")) ||
          Boolean(Reflect.get(env, "EMAIL")) ||
          Boolean(readEnvString(env, "RESEND_API_KEY"));

        if (!hasEmailChannel) {
          notification = {
            status: "skipped_unconfigured",
            delivered: false,
            providerUsed: null,
            messageId: null,
            warning: "email_channel_unconfigured",
            deduplicated: false,
          };
        } else {
          const emailPayload = renderRefundNotificationEmail({
            orderCode: revokedStep.orderCode,
            buyerName: revokedStep.buyerName,
            eventTitle: revokedStep.eventTitle,
            reason: revokedStep.reason,
            amountCents: gatewayResult.amountCents,
            revokedCount: revokedStep.revokedNonces.length,
          });
          try {
            const delivered = await sendTransactionalEmailWithFailover({
              message: {
                orderId: revokedStep.orderId,
                idempotencyKey: `email-refund-${revokedStep.orderId}`,
                to: revokedStep.buyerEmail,
                subject: emailPayload.subject,
                html: emailPayload.html,
                text: emailPayload.text,
              },
              env,
              cfEmailSender: deps.cfEmailSender,
              fetchImpl,
              timeoutMs,
            });
            notification = {
              status: "sent",
              delivered: true,
              providerUsed: delivered.providerUsed,
              messageId: delivered.messageId,
              warning: null,
              deduplicated: false,
            };
          } catch {
            // Degradación limpia: nunca revertir revocación QR ni re-disparar refund en pasarela
            notification = {
              status: "degraded_error",
              delivered: false,
              providerUsed: null,
              messageId: null,
              warning: "notification_delivery_degraded",
              deduplicated: false,
            };
            emitRefundLog("warn", {
              event: "refund.notification.degraded",
              orderId: revokedStep.orderId,
              organizationId: revokedStep.organizationId,
              idempotencyKey: revokedStep.idempotencyKey,
              warning: "notification_delivery_degraded",
            });
          }
        }
      }

      const persistedNotif = stateStore.saveNotificationResult(
        revokedStep.idempotencyKey,
        notification,
      );

      emitRefundLog("info", {
        event: "refund.workflow.completed",
        orderId: revokedStep.orderId,
        eventId: revokedStep.eventId,
        organizationId: revokedStep.organizationId,
        actorUserId: revokedStep.actorUserId,
        reason: revokedStep.reason,
        provider: gatewayResult.provider,
        idempotencyKey: revokedStep.idempotencyKey,
        revokedCount: revokedStep.revokedNonces.length,
        amountCents: gatewayResult.amountCents,
        status: gatewayResult.orderStatus,
      });

      return {
        auditLog,
        notification: persistedNotif,
        completedAtIso,
      };
    },
  );

  return {
    orderId: revokedStep.orderId,
    eventId: revokedStep.eventId,
    organizationId: revokedStep.organizationId,
    idempotencyKey: revokedStep.idempotencyKey,
    reason: revokedStep.reason,
    status: gatewayResult.orderStatus,
    revokedNonces: revokedStep.revokedNonces,
    gatewayRefund: gatewayResult,
    auditLog: finalStep.auditLog,
    notification: finalStep.notification,
    completedAtIso: finalStep.completedAtIso,
  };
}

export class RefundAndRevokeWorkflow extends WorkflowEntrypoint<Env, RefundRevokeParams> {
  override async run(
    event: WorkflowEvent<RefundRevokeParams>,
    step: WorkflowStep,
  ): Promise<RefundRevokeResult> {
    return executeRefundAndRevoke(event.payload, this.env, step);
  }
}
