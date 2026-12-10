/**
 * F1-007 (🔴 Tier Rojo) — OrderFulfillmentWorkflow durable e idempotente (RF-06, ADR-009).
 *
 * Cumple 100% Rules of Workflows:
 * - Cada `step.do` es idempotente, determinista, con retry policy explícita y salidas JSON serializables.
 * - Paso 1: Validación estricta (UUID, email, Cents BIGINT enteros, qty >= 1) + reserva idempotente `fulfill:${orderId}`.
 * - Paso 2: Emisión criptográfica QR Ed25519 (`< 3ms`) vía `@eventos/ticketing-domain` (`signTicketQr` + `verifyTicketQr`),
 *   CSPRNG `crypto.getRandomValues`, fail-closed en producción si falta llave privada Ed25519.
 * - Paso 3: Email transaccional con failover automático (Cloudflare Email Service primario -> Resend fallback)
 *   con `Idempotency-Key: email-fulfill-${orderId}`, timeout 8s y plantilla HTML anti-XSS.
 * - Paso 4: WhatsApp Cloud API Utility (`ticket_issued_v1`, opcional con teléfono MX) degradando limpiamente
 *   sin abortar boletos emitidos.
 * - Cero PII, cero secretos y cero llaves privadas en logs JSON estructurados.
 */

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  ZERO_CENTS,
  addCents,
  cents,
  decodeBase64UrlStrict,
  encodeBase64Url,
  formatMxnCents,
  generateEventSigningKeyPair,
  generateQrNonce,
  generateUuidV7,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  isValidUuid,
  signTicketQr,
  verifyTicketQr,
  type Cents,
  type EventSigningKeyPair,
  type LineItemKind,
} from "@eventos/ticketing-domain";

const DEFAULT_FROM_EMAIL = "tickets@eventos.now";
const DEFAULT_HTTP_TIMEOUT_MS = 8_000;
const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const WHATSAPP_GRAPH_BASE_URL = "https://graph.facebook.com/v22.0";
const MAX_ITEMS_PER_ORDER = 50;
const MAX_QTY_PER_ITEM = 50;
const MAX_TICKETS_PER_ORDER = 100;
const MAX_DEV_KEY_CACHE = 64;

const STRICT_EMAIL_RE = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;
const E164_PHONE_RE = /^\+[1-9][0-9]{7,14}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;

const VALID_PROVIDERS = new Set<FulfillmentPaymentProvider>([
  "stripe",
  "stripe_connect",
  "mercadopago",
  "free",
]);

const VALID_ITEM_KINDS = new Set<LineItemKind>([
  "general",
  "seated",
  "table",
  "cortesia",
  "addon",
]);

type FulfillmentPaymentProvider =
  | "stripe"
  | "stripe_connect"
  | "mercadopago"
  | "free";

export interface OrderFulfillmentItem {
  readonly releaseId: string;
  readonly tierName: string;
  readonly kind: LineItemKind;
  readonly qty: number;
  readonly unitPriceCents: number;
  readonly seatLabels?: readonly string[] | undefined;
}

export interface AllocatedFulfillmentTicket {
  readonly ticketId: string;
  readonly qrNonceB64Url: string;
  readonly releaseId?: string | undefined;
  readonly tierName?: string | undefined;
  readonly kind?: LineItemKind | undefined;
  readonly seatLabel?: string | null | undefined;
}

export interface OrderFulfillmentParams {
  readonly orderId: string;
  readonly eventId: string;
  readonly eventTitle?: string | undefined;
  readonly venueName?: string | undefined;
  readonly eventDateLabel?: string | undefined;
  readonly orderCode?: string | undefined;
  readonly provider: FulfillmentPaymentProvider;
  readonly externalTxId: string;
  readonly buyerEmail: string;
  readonly buyerName?: string | undefined;
  readonly buyerPhoneE164?: string | undefined;
  readonly currency?: "MXN" | undefined;
  readonly totalCents?: number | undefined;
  readonly keyVersion?: number | undefined;
  readonly items: readonly OrderFulfillmentItem[];
  readonly allocatedTickets?: readonly AllocatedFulfillmentTicket[] | undefined;
}

export interface IssuedTicketRecord {
  readonly ticketId: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly releaseId: string;
  readonly tierName: string;
  readonly kind: LineItemKind;
  readonly seatLabel: string | null;
  readonly qrNonceB64Url: string;
  readonly qrPayload: string;
  readonly eventShortId: string;
  readonly keyVersion: number;
  readonly issuedAtIso: string;
}

interface TransactionalEmailMessage {
  readonly orderId: string;
  readonly idempotencyKey: string;
  readonly from?: string | undefined;
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

export interface TransactionalEmailResult {
  readonly delivered: true;
  readonly providerUsed: "cloudflare_email" | "resend_fallback";
  readonly idempotencyKey: string;
  readonly messageId: string;
  readonly failoverReason: string | null;
  readonly deduplicated: boolean;
}

interface WhatsAppUtilityResult {
  readonly status: "sent" | "skipped_no_phone" | "skipped_unconfigured" | "degraded_error";
  readonly delivered: boolean;
  readonly messageId: string | null;
  readonly warning: string | null;
  readonly deduplicated: boolean;
}

export interface OrderFulfillmentResult {
  readonly orderId: string;
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly status: "fulfilled";
  readonly tickets: readonly IssuedTicketRecord[];
  readonly publicKeySpkiB64Url: string;
  readonly keyVersion: number;
  readonly maxVerifyMs: number;
  readonly email: TransactionalEmailResult;
  readonly whatsapp: WhatsAppUtilityResult;
  readonly completedAtIso: string;
}

export interface CloudflareEmailSendPayload {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  readonly headers?: Record<string, string> | undefined;
}

export interface CloudflareEmailSender {
  send(
    payload: CloudflareEmailSendPayload,
  ): Promise<{ readonly messageId?: string | undefined } | void>;
}

export type FulfillmentFetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/** Subconjunto tipado de bindings opcionales (evita declarar `interface Env` manual, ADR-010). */
export interface OrderFulfillmentEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly ED25519_SIGNING_PRIVATE_KEY_B64URL?: string | undefined;
  readonly ED25519_SIGNING_PUBLIC_KEY_B64URL?: string | undefined;
  readonly EMAIL_SEND?: CloudflareEmailSender | undefined;
  readonly EMAIL?: CloudflareEmailSender | undefined;
  readonly EMAIL_FROM?: string | undefined;
  readonly RESEND_API_KEY?: string | undefined;
  readonly WHATSAPP_PHONE_NUMBER_ID?: string | undefined;
  readonly WHATSAPP_ACCESS_TOKEN?: string | undefined;
}

interface StoredReservation {
  readonly idempotencyKey: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly provider: FulfillmentPaymentProvider;
  readonly externalTxId: string;
  readonly reservedAtIso: string;
}

interface StoredTicketBatch {
  readonly tickets: readonly IssuedTicketRecord[];
  readonly publicKeySpkiB64Url: string;
  readonly keyVersion: number;
}

export interface FulfillmentStateStore {
  reserveFulfillment(
    idempotencyKey: string,
    reservation: Omit<StoredReservation, "idempotencyKey">,
  ): { readonly reservation: StoredReservation; readonly alreadyReserved: boolean };
  getIssuedTickets(idempotencyKey: string): StoredTicketBatch | null;
  saveIssuedTickets(idempotencyKey: string, batch: StoredTicketBatch): StoredTicketBatch;
  getEmailDelivery(idempotencyKey: string): TransactionalEmailResult | null;
  saveEmailDelivery(
    idempotencyKey: string,
    result: TransactionalEmailResult,
  ): TransactionalEmailResult;
  getWhatsAppDelivery(idempotencyKey: string): WhatsAppUtilityResult | null;
  saveWhatsAppDelivery(
    idempotencyKey: string,
    result: WhatsAppUtilityResult,
  ): WhatsAppUtilityResult;
}

export interface WorkflowStepRunner {
  do<T extends Rpc.Serializable<T>>(
    name: string,
    config: WorkflowStepConfig,
    callback: () => Promise<T>,
  ): Promise<T>;
}

export interface ExecuteOrderFulfillmentDeps {
  readonly stateStore?: FulfillmentStateStore | undefined;
  readonly signingKeyPair?: EventSigningKeyPair | undefined;
  readonly cfEmailSender?: CloudflareEmailSender | undefined;
  readonly fetchImpl?: FulfillmentFetchLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface SendEmailFailoverOptions {
  readonly message: TransactionalEmailMessage;
  readonly env: OrderFulfillmentEnv | Env;
  readonly cfEmailSender?: CloudflareEmailSender | undefined;
  readonly fetchImpl?: FulfillmentFetchLike | undefined;
  readonly timeoutMs?: number | undefined;
}

interface NormalizedAllocatedTicket {
  readonly ticketId: string;
  readonly qrNonceB64Url: string;
  readonly releaseId: string | null;
  readonly tierName: string | null;
  readonly kind: LineItemKind | null;
  readonly seatLabel: string | null;
  readonly hasSeatLabelOverride: boolean;
}

interface ValidatedFulfillmentOrder {
  readonly idempotencyKey: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly eventDateLabel: string;
  readonly orderCode: string;
  readonly provider: FulfillmentPaymentProvider;
  readonly externalTxId: string;
  readonly buyerEmail: string;
  readonly buyerName: string;
  readonly buyerPhoneE164: string | null;
  readonly currency: "MXN";
  readonly totalCents: number;
  readonly keyVersion: number;
  readonly items: readonly {
    readonly releaseId: string;
    readonly tierName: string;
    readonly kind: LineItemKind;
    readonly qty: number;
    readonly unitPriceCents: number;
    readonly seatLabels: readonly string[];
  }[];
  readonly allocatedTickets: readonly NormalizedAllocatedTicket[] | null;
  readonly alreadyReserved: boolean;
}

interface IssuedTicketsStepOutput {
  readonly tickets: readonly IssuedTicketRecord[];
  readonly publicKeySpkiB64Url: string;
  readonly keyVersion: number;
  readonly alreadyIssued: boolean;
  readonly maxVerifyMs: number;
}

interface WhatsAppStepOutput {
  readonly whatsapp: WhatsAppUtilityResult;
  readonly completedAtIso: string;
}

const VALIDATE_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 2, delay: "2 seconds", backoff: "constant" },
  timeout: "10 seconds",
};

const ISSUE_TICKETS_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 3, delay: "3 seconds", backoff: "exponential" },
  timeout: "15 seconds",
};

const DELIVER_EMAIL_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 5, delay: "5 seconds", backoff: "exponential" },
  timeout: "30 seconds",
};

const DELIVER_WHATSAPP_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
  timeout: "15 seconds",
};

const MAX_IN_MEMORY_FULFILLMENT_ENTRIES = 1_000;

function setBoundedEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (!map.has(key) && map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

const DEV_EPHEMERAL_KEYS = new Map<string, EventSigningKeyPair>();

export function createInMemoryFulfillmentStore(): FulfillmentStateStore {
  const reservations = new Map<string, StoredReservation>();
  const issuedTickets = new Map<string, StoredTicketBatch>();
  const emailDeliveries = new Map<string, TransactionalEmailResult>();
  const whatsappDeliveries = new Map<string, WhatsAppUtilityResult>();

  return {
    reserveFulfillment(idempotencyKey, reservation) {
      const existing = reservations.get(idempotencyKey);
      if (existing) {
        return { reservation: existing, alreadyReserved: true };
      }
      const created: StoredReservation = {
        idempotencyKey,
        ...reservation,
      };
      setBoundedEntry(reservations, idempotencyKey, created, MAX_IN_MEMORY_FULFILLMENT_ENTRIES);
      return { reservation: created, alreadyReserved: false };
    },
    getIssuedTickets(idempotencyKey) {
      return issuedTickets.get(idempotencyKey) ?? null;
    },
    saveIssuedTickets(idempotencyKey, batch) {
      const existing = issuedTickets.get(idempotencyKey);
      if (existing) return existing;
      setBoundedEntry(issuedTickets, idempotencyKey, batch, MAX_IN_MEMORY_FULFILLMENT_ENTRIES);
      return batch;
    },
    getEmailDelivery(idempotencyKey) {
      return emailDeliveries.get(idempotencyKey) ?? null;
    },
    saveEmailDelivery(idempotencyKey, result) {
      const existing = emailDeliveries.get(idempotencyKey);
      if (existing) return existing;
      setBoundedEntry(emailDeliveries, idempotencyKey, result, MAX_IN_MEMORY_FULFILLMENT_ENTRIES);
      return result;
    },
    getWhatsAppDelivery(idempotencyKey) {
      return whatsappDeliveries.get(idempotencyKey) ?? null;
    },
    saveWhatsAppDelivery(idempotencyKey, result) {
      const existing = whatsappDeliveries.get(idempotencyKey);
      if (existing) return existing;
      setBoundedEntry(whatsappDeliveries, idempotencyKey, result, MAX_IN_MEMORY_FULFILLMENT_ENTRIES);
      return result;
    },
  };
}

const DEFAULT_FULFILLMENT_STORE = createInMemoryFulfillmentStore();

function readEnvString(env: OrderFulfillmentEnv | Env, key: keyof OrderFulfillmentEnv): string | undefined {
  const value: unknown = Reflect.get(env, key);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readEnvEmailSender(env: OrderFulfillmentEnv | Env): CloudflareEmailSender | undefined {
  for (const key of ["EMAIL_SEND", "EMAIL"] as const) {
    const candidate: unknown = Reflect.get(env, key);
    if (candidate && typeof candidate === "object") {
      const sendFn: unknown = Reflect.get(candidate, "send");
      if (typeof sendFn === "function") {
        return {
          send: async (payload: CloudflareEmailSendPayload) => {
            const result: unknown = await (
              sendFn as (input: CloudflareEmailSendPayload) => Promise<unknown>
            ).call(candidate, payload);
            if (result && typeof result === "object") {
              const messageId: unknown = Reflect.get(result, "messageId");
              const id: unknown = Reflect.get(result, "id");
              if (typeof messageId === "string" && messageId.length > 0) {
                return { messageId };
              }
              if (typeof id === "string" && id.length > 0) {
                return { messageId: id };
              }
            }
            return undefined;
          },
        };
      }
    }
  }
  return undefined;
}

function emitFulfillmentLog(
  level: "info" | "warn",
  payload: {
    readonly event: string;
    readonly orderId: string;
    readonly eventId?: string | undefined;
    readonly idempotencyKey?: string | undefined;
    readonly providerUsed?: string | undefined;
    readonly failoverReason?: string | null | undefined;
    readonly ticketCount?: number | undefined;
    readonly status?: string | undefined;
    readonly warning?: string | null | undefined;
  },
): void {
  // Jamás loggear PII (email, nombre, teléfono), secretos, llaves privadas ni QR nonces (ADR-010)
  const serialized = JSON.stringify({
    service: "eventos-workflows-worker",
    domain: "workflows.order-fulfillment",
    ...payload,
  });
  if (level === "warn") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}

/**
 * Escape estricto HTML anti-XSS para cualquier texto dinámico en correos transaccionales.
 */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHeaderValue(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new NonRetryableError(`Valor de cabecera inválido en ${label}.`);
  }
  return trimmed;
}

function sanitizeFailoverReason(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return "cf_email_timeout";
    }
    const statusMatch = /\bHTTP\s+(\d{3})\b/i.exec(err.message);
    if (statusMatch?.[1]) {
      return `cf_email_http_${statusMatch[1]}`;
    }
    if (/E_DAILY_LIMIT_EXCEEDED|429/i.test(err.message)) {
      return "cf_email_rate_limited";
    }
    return "cf_email_rejected";
  }
  return "cf_email_unknown_error";
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_HTTP_TIMEOUT_MS;
  }
  return Math.max(50, Math.min(30_000, Math.trunc(timeoutMs)));
}

async function withAbortableTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const workPromise = work();
  // Evita unhandledrejection si work() rechaza después de que venza el timeout
  workPromise.catch(() => {});
  try {
    return await Promise.race([
      workPromise,
      new Promise<never>((_resolve, reject) => {
        timerId = setTimeout(() => {
          const timeoutErr = new Error(`Operation timed out after ${timeoutMs}ms`);
          timeoutErr.name = "TimeoutError";
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

function formatShortOrderCode(orderId: string, provided?: unknown): string {
  const trimmed = typeof provided === "string" ? provided.trim() : "";
  if (trimmed && trimmed.length <= 32 && !CONTROL_CHAR_RE.test(trimmed)) {
    return trimmed;
  }
  const suffix = orderId.replace(/-/g, "").slice(-6).toUpperCase();
  return `EV-${suffix}`;
}

function formatShortTicketCode(ticketId: string): string {
  return `TKT-${ticketId.replace(/-/g, "").slice(-8).toUpperCase()}`;
}

export function validateAndNormalizeParams(
  params: OrderFulfillmentParams,
): Omit<ValidatedFulfillmentOrder, "alreadyReserved"> {
  if (!params || typeof params !== "object") {
    throw new NonRetryableError("INVALID_FULFILLMENT_PARAMS: Payload de orden ausente.");
  }

  if (typeof params.orderId !== "string" || !isValidUuid(params.orderId)) {
    throw new NonRetryableError("INVALID_ORDER_ID: orderId debe ser un UUID válido.");
  }
  if (typeof params.eventId !== "string" || !isValidUuid(params.eventId)) {
    throw new NonRetryableError("INVALID_EVENT_ID: eventId debe ser un UUID válido.");
  }
  if (!VALID_PROVIDERS.has(params.provider)) {
    throw new NonRetryableError("INVALID_PROVIDER: Pasarela de pago no soportada.");
  }
  if (
    typeof params.externalTxId !== "string" ||
    params.externalTxId.trim().length === 0 ||
    params.externalTxId.trim().length > 128 ||
    CONTROL_CHAR_RE.test(params.externalTxId)
  ) {
    throw new NonRetryableError("INVALID_EXTERNAL_TX_ID: externalTxId inválido.");
  }

  const buyerEmail = typeof params.buyerEmail === "string" ? params.buyerEmail.trim().toLowerCase() : "";
  if (
    buyerEmail.length === 0 ||
    buyerEmail.length > 254 ||
    CONTROL_CHAR_RE.test(buyerEmail) ||
    !STRICT_EMAIL_RE.test(buyerEmail)
  ) {
    throw new NonRetryableError("INVALID_BUYER_EMAIL: Correo electrónico del comprador inválido.");
  }

  let buyerPhoneE164: string | null = null;
  const rawBuyerPhone: unknown = params.buyerPhoneE164;
  if (rawBuyerPhone !== undefined && rawBuyerPhone !== null) {
    if (typeof rawBuyerPhone !== "string") {
      throw new NonRetryableError("INVALID_BUYER_PHONE: Teléfono E.164 inválido.");
    }
    const normalizedPhone = rawBuyerPhone.trim();
    if (normalizedPhone.length > 0) {
      if (CONTROL_CHAR_RE.test(normalizedPhone) || !E164_PHONE_RE.test(normalizedPhone)) {
        throw new NonRetryableError("INVALID_BUYER_PHONE: Teléfono E.164 inválido.");
      }
      buyerPhoneE164 = normalizedPhone;
    }
  }

  const currency = params.currency ?? "MXN";
  if (currency !== "MXN") {
    throw new NonRetryableError("INVALID_CURRENCY: Solo se soporta moneda MXN.");
  }

  const keyVersion = params.keyVersion ?? 1;
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1 || keyVersion > 32767) {
    throw new NonRetryableError("INVALID_KEY_VERSION: keyVersion fuera de rango [1..32767].");
  }

  if (!Array.isArray(params.items) || params.items.length === 0 || params.items.length > MAX_ITEMS_PER_ORDER) {
    throw new NonRetryableError("INVALID_ORDER_ITEMS: La orden requiere entre 1 y 50 líneas.");
  }

  let totalTickets = 0;
  let computedSubtotalCents: Cents = ZERO_CENTS;
  const normalizedItems: {
    readonly releaseId: string;
    readonly tierName: string;
    readonly kind: LineItemKind;
    readonly qty: number;
    readonly unitPriceCents: number;
    readonly seatLabels: readonly string[];
  }[] = [];

  for (const item of params.items) {
    if (!item || typeof item !== "object") {
      throw new NonRetryableError("INVALID_ORDER_ITEM: Línea de orden malformada.");
    }
    if (typeof item.releaseId !== "string" || !isValidUuid(item.releaseId)) {
      throw new NonRetryableError("INVALID_RELEASE_ID: releaseId debe ser un UUID válido.");
    }
    const tierName = typeof item.tierName === "string" ? item.tierName.trim() : "";
    if (tierName.length === 0 || tierName.length > 120 || CONTROL_CHAR_RE.test(tierName)) {
      throw new NonRetryableError("INVALID_TIER_NAME: Nombre de localidad inválido.");
    }
    if (!VALID_ITEM_KINDS.has(item.kind)) {
      throw new NonRetryableError("INVALID_ITEM_KIND: Tipo de boleto no soportado.");
    }
    if (!Number.isSafeInteger(item.qty) || item.qty < 1 || item.qty > MAX_QTY_PER_ITEM) {
      throw new NonRetryableError("INVALID_ITEM_QTY: qty debe ser entero >= 1 y <= 50.");
    }
    if (!Number.isSafeInteger(item.unitPriceCents) || item.unitPriceCents < 0) {
      throw new NonRetryableError(
        "INVALID_UNIT_PRICE_CENTS: unitPriceCents debe ser un entero en centavos >= 0.",
      );
    }
    const unitCents = cents(item.unitPriceCents);
    if (item.kind === "cortesia" && unitCents > 0n) {
      throw new NonRetryableError("INVALID_COURTESY_PRICE: Una cortesía debe costar 0 centavos.");
    }

    const seatLabels: string[] = [];
    if (item.seatLabels !== undefined) {
      if (!Array.isArray(item.seatLabels) || item.seatLabels.length > item.qty) {
        throw new NonRetryableError("INVALID_SEAT_LABELS: seatLabels excede qty.");
      }
      for (const rawLabel of item.seatLabels) {
        if (
          typeof rawLabel !== "string" ||
          rawLabel.trim().length === 0 ||
          rawLabel.trim().length > 64 ||
          CONTROL_CHAR_RE.test(rawLabel)
        ) {
          throw new NonRetryableError("INVALID_SEAT_LABEL: Etiqueta de asiento inválida.");
        }
        seatLabels.push(rawLabel.trim());
      }
    }

    totalTickets += item.qty;
    if (totalTickets > MAX_TICKETS_PER_ORDER) {
      throw new NonRetryableError("ORDER_TICKET_LIMIT_EXCEEDED: Máximo 100 boletos por orden.");
    }

    const lineSubtotal = (unitCents * BigInt(item.qty)) as Cents;
    computedSubtotalCents = addCents(computedSubtotalCents, lineSubtotal);

    normalizedItems.push({
      releaseId: item.releaseId,
      tierName,
      kind: item.kind,
      qty: item.qty,
      unitPriceCents: item.unitPriceCents,
      seatLabels,
    });
  }

  let validatedTotalCents: number;
  if (params.totalCents !== undefined) {
    if (!Number.isSafeInteger(params.totalCents) || params.totalCents < 0) {
      throw new NonRetryableError("INVALID_TOTAL_CENTS: totalCents debe ser entero >= 0.");
    }
    // Valida estrictamente como marca Cents BIGINT
    cents(params.totalCents);
    validatedTotalCents = params.totalCents;
  } else {
    if (computedSubtotalCents > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new NonRetryableError("TOTAL_CENTS_OVERFLOW: Monto de orden excede entero seguro.");
    }
    validatedTotalCents = Number(computedSubtotalCents);
  }

  if (params.provider === "free" && validatedTotalCents > 0) {
    throw new NonRetryableError(
      "INVALID_FREE_ORDER_TOTAL: Una orden gratuita no puede tener totalCents > 0.",
    );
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
  const rawVenueName = typeof params.venueName === "string" ? params.venueName.trim() : "";
  const venueName =
    rawVenueName.length > 0 && rawVenueName.length <= 160 && !CONTROL_CHAR_RE.test(rawVenueName)
      ? rawVenueName
      : "Recinto oficial";
  const rawDateLabel =
    typeof params.eventDateLabel === "string" ? params.eventDateLabel.trim() : "";
  const eventDateLabel =
    rawDateLabel.length > 0 && rawDateLabel.length <= 80 && !CONTROL_CHAR_RE.test(rawDateLabel)
      ? rawDateLabel
      : "Consulta horario en tu billetera";

  let normalizedAllocatedTickets: NormalizedAllocatedTicket[] | null = null;
  if (params.allocatedTickets !== undefined) {
    if (!Array.isArray(params.allocatedTickets) || params.allocatedTickets.length !== totalTickets) {
      throw new NonRetryableError(
        `INVALID_ALLOCATED_TICKETS_COUNT: allocatedTickets (${Array.isArray(params.allocatedTickets) ? params.allocatedTickets.length : "non-array"}) debe coincidir con la cantidad total de boletos (${totalTickets}).`,
      );
    }
    const seenTicketIds = new Set<string>();
    const seenNonces = new Set<string>();
    normalizedAllocatedTickets = [];

    for (const alloc of params.allocatedTickets) {
      if (!alloc || typeof alloc !== "object") {
        throw new NonRetryableError("INVALID_ALLOCATED_TICKET: Boleto pre-asignado malformado.");
      }
      if (typeof alloc.ticketId !== "string" || !isValidUuid(alloc.ticketId)) {
        throw new NonRetryableError("INVALID_ALLOCATED_TICKET_ID: ticketId debe ser un UUID válido.");
      }
      if (seenTicketIds.has(alloc.ticketId)) {
        throw new NonRetryableError("DUPLICATE_ALLOCATED_TICKET_ID: ticketId duplicado en allocatedTickets.");
      }
      seenTicketIds.add(alloc.ticketId);

      if (typeof alloc.qrNonceB64Url !== "string" || CONTROL_CHAR_RE.test(alloc.qrNonceB64Url)) {
        throw new NonRetryableError("INVALID_ALLOCATED_QR_NONCE: qrNonceB64Url inválido.");
      }
      const nonceBytes = decodeBase64UrlStrict(alloc.qrNonceB64Url);
      if (
        !nonceBytes ||
        nonceBytes.byteLength !== 8 ||
        encodeBase64Url(nonceBytes) !== alloc.qrNonceB64Url
      ) {
        throw new NonRetryableError(
          "INVALID_ALLOCATED_QR_NONCE: qrNonceB64Url debe decodificar a exactamente 8 bytes Base64URL canónicos.",
        );
      }
      if (seenNonces.has(alloc.qrNonceB64Url)) {
        throw new NonRetryableError("DUPLICATE_ALLOCATED_QR_NONCE: qrNonceB64Url duplicado en allocatedTickets.");
      }
      seenNonces.add(alloc.qrNonceB64Url);

      let releaseId: string | null = null;
      if (alloc.releaseId !== undefined) {
        if (typeof alloc.releaseId !== "string" || !isValidUuid(alloc.releaseId)) {
          throw new NonRetryableError("INVALID_ALLOCATED_RELEASE_ID: releaseId inválido en allocatedTickets.");
        }
        releaseId = alloc.releaseId;
      }

      let tierName: string | null = null;
      if (alloc.tierName !== undefined) {
        const trimmedTier = typeof alloc.tierName === "string" ? alloc.tierName.trim() : "";
        if (trimmedTier.length === 0 || trimmedTier.length > 120 || CONTROL_CHAR_RE.test(trimmedTier)) {
          throw new NonRetryableError("INVALID_ALLOCATED_TIER_NAME: tierName inválido en allocatedTickets.");
        }
        tierName = trimmedTier;
      }

      let kind: LineItemKind | null = null;
      if (alloc.kind !== undefined) {
        if (!VALID_ITEM_KINDS.has(alloc.kind)) {
          throw new NonRetryableError("INVALID_ALLOCATED_KIND: kind inválido en allocatedTickets.");
        }
        kind = alloc.kind;
      }

      let seatLabel: string | null = null;
      const hasSeatLabelOverride = alloc.seatLabel !== undefined;
      if (alloc.seatLabel !== undefined && alloc.seatLabel !== null) {
        if (
          typeof alloc.seatLabel !== "string" ||
          alloc.seatLabel.trim().length === 0 ||
          alloc.seatLabel.trim().length > 64 ||
          CONTROL_CHAR_RE.test(alloc.seatLabel)
        ) {
          throw new NonRetryableError("INVALID_ALLOCATED_SEAT_LABEL: seatLabel inválido en allocatedTickets.");
        }
        seatLabel = alloc.seatLabel.trim();
      }

      normalizedAllocatedTickets.push({
        ticketId: alloc.ticketId,
        qrNonceB64Url: alloc.qrNonceB64Url,
        releaseId,
        tierName,
        kind,
        seatLabel,
        hasSeatLabelOverride,
      });
    }
  }

  return {
    idempotencyKey: `fulfill:${params.orderId}`,
    orderId: params.orderId,
    eventId: params.eventId,
    eventTitle,
    venueName,
    eventDateLabel,
    orderCode: formatShortOrderCode(params.orderId, params.orderCode),
    provider: params.provider,
    externalTxId: params.externalTxId.trim(),
    buyerEmail,
    buyerName,
    buyerPhoneE164,
    currency: "MXN",
    totalCents: validatedTotalCents,
    keyVersion,
    items: normalizedItems,
    allocatedTickets: normalizedAllocatedTickets,
  };
}

async function derivePublicKeyFromPkcs8(
  pkcs8Bytes: Uint8Array,
): Promise<{ readonly publicKey: CryptoKey; readonly publicKeySpkiB64Url: string }> {
  const copy = new Uint8Array(pkcs8Bytes);
  const extractablePrivate = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    copy,
    { name: "Ed25519" },
    true,
    ["sign"],
  );
  const jwk = await globalThis.crypto.subtle.exportKey("jwk", extractablePrivate);
  if (typeof jwk.x !== "string" || jwk.x.length === 0) {
    throw new NonRetryableError("ED25519_PUBLIC_KEY_DERIVE_FAILED: Falta coordenada pública x.");
  }
  const publicKey = await globalThis.crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: jwk.x, ext: true },
    { name: "Ed25519" },
    true,
    ["verify"],
  );
  const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", publicKey));
  const nonExtractablePub = await globalThis.crypto.subtle.importKey(
    "spki",
    new Uint8Array(spki),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  return {
    publicKey: nonExtractablePub,
    publicKeySpkiB64Url: encodeBase64Url(spki),
  };
}

async function resolveSigningKeyMaterial(
  env: OrderFulfillmentEnv | Env,
  eventId: string,
  keyVersion: number,
  injected?: EventSigningKeyPair,
): Promise<{
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly publicKeySpkiB64Url: string;
}> {
  if (injected) {
    return {
      privateKey: injected.privateKey,
      publicKey: injected.publicKey,
      publicKeySpkiB64Url: injected.publicKeySpkiB64Url,
    };
  }

  const privateKeyB64Url = readEnvString(env, "ED25519_SIGNING_PRIVATE_KEY_B64URL");
  const publicKeyB64Url = readEnvString(env, "ED25519_SIGNING_PUBLIC_KEY_B64URL");

  if (privateKeyB64Url) {
    const pkcs8Bytes = decodeBase64UrlStrict(privateKeyB64Url);
    if (!pkcs8Bytes || pkcs8Bytes.length < 32) {
      throw new NonRetryableError("ED25519_SIGNING_KEY_INVALID: Formato PKCS#8 Base64URL inválido.");
    }
    try {
      const privateKey = await importEd25519PrivateKey(pkcs8Bytes);
      if (publicKeyB64Url) {
        const publicKey = await importEd25519PublicKey(publicKeyB64Url);
        return { privateKey, publicKey, publicKeySpkiB64Url: publicKeyB64Url };
      }
      const derived = await derivePublicKeyFromPkcs8(pkcs8Bytes);
      return {
        privateKey,
        publicKey: derived.publicKey,
        publicKeySpkiB64Url: derived.publicKeySpkiB64Url,
      };
    } catch (err) {
      if (err instanceof NonRetryableError) throw err;
      throw new NonRetryableError("ED25519_SIGNING_KEY_INVALID: No se pudo importar llave Ed25519.");
    }
  }

  // Fail-closed por defecto: si ENVIRONMENT es "production", "staging" o ausente, rechazar sin llave.
  const environment = readEnvString(env, "ENVIRONMENT") ?? "production";
  if (environment !== "development" && environment !== "test") {
    throw new NonRetryableError(
      "ED25519_SIGNING_KEY_MISSING: Llave privada Ed25519 obligatoria en producción.",
    );
  }

  const cacheKey = `${eventId}:${keyVersion}`;
  const cached = DEV_EPHEMERAL_KEYS.get(cacheKey);
  if (cached) {
    return {
      privateKey: cached.privateKey,
      publicKey: cached.publicKey,
      publicKeySpkiB64Url: cached.publicKeySpkiB64Url,
    };
  }

  const generated = await generateEventSigningKeyPair();
  if (DEV_EPHEMERAL_KEYS.size >= MAX_DEV_KEY_CACHE) {
    const oldestKey = DEV_EPHEMERAL_KEYS.keys().next().value;
    if (oldestKey !== undefined) {
      DEV_EPHEMERAL_KEYS.delete(oldestKey);
    }
  }
  DEV_EPHEMERAL_KEYS.set(cacheKey, generated);
  return {
    privateKey: generated.privateKey,
    publicKey: generated.publicKey,
    publicKeySpkiB64Url: generated.publicKeySpkiB64Url,
  };
}

/**
 * Construye correo HTML + texto plano escapando estrictamente todo texto dinámico (anti-XSS).
 * Jamás expone secretos ni llaves privadas.
 */
export function renderTicketFulfillmentEmail(input: {
  readonly orderCode: string;
  readonly buyerName: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly eventDateLabel: string;
  readonly totalCents: number;
  readonly tickets: readonly IssuedTicketRecord[];
}): { readonly subject: string; readonly html: string; readonly text: string } {
  const safeOrderCode = sanitizeHeaderValue(input.orderCode, "orderCode");
  const safeEventTitleHeader = sanitizeHeaderValue(input.eventTitle, "eventTitle");
  const ticketCount = input.tickets.length;
  const ticketNoun = ticketCount === 1 ? "boleto" : "boletos";
  const formattedTotal = formatMxnCents(cents(input.totalCents));

  const subject = `Tus ${ticketCount} ${ticketNoun} para ${safeEventTitleHeader} · Orden ${safeOrderCode}`;

  const ticketRowsHtml = input.tickets
    .map((ticket, index) => {
      const seatSuffix = ticket.seatLabel ? ` · ${escapeHtml(ticket.seatLabel)}` : "";
      return `<tr>
        <td style="padding:10px 12px;border-bottom:1px solid #222226;color:#fafafa;font-size:14px;">#${index + 1} · ${escapeHtml(ticket.tierName)}${seatSuffix}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #222226;color:#00c853;font-family:monospace;font-size:13px;text-align:right;">${escapeHtml(formatShortTicketCode(ticket.ticketId))}</td>
      </tr>`;
    })
    .join("");

  const html = `<!doctype html>
<html lang="es-MX">
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background:#000000;color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#09090b;border:1px solid #27272a;border-radius:16px;padding:24px;">
    <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#00c853;font-weight:700;">eventos.now · QR Ed25519 verificado</p>
    <h1 style="margin:0 0 12px;font-size:22px;line-height:1.25;color:#ffffff;">Hola, ${escapeHtml(input.buyerName)}</h1>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.5;color:#a1a1aa;">Emitimos tus ${ticketCount} ${ticketNoun} con firma criptográfica offline para <strong style="color:#ffffff;">${escapeHtml(input.eventTitle)}</strong>.</p>
    <div style="background:#111114;border:1px solid #27272a;border-radius:12px;padding:14px 16px;margin-bottom:18px;font-size:13px;color:#d4d4d8;">
      <div><strong>Orden:</strong> ${escapeHtml(safeOrderCode)}</div>
      <div><strong>Recinto:</strong> ${escapeHtml(input.venueName)}</div>
      <div><strong>Fecha:</strong> ${escapeHtml(input.eventDateLabel)}</div>
      <div><strong>Total pagado:</strong> ${escapeHtml(formattedTotal)}</div>
    </div>
    <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:20px;">
      <tbody>${ticketRowsHtml}</tbody>
    </table>
    <a href="https://eventos.now/tickets" style="display:inline-block;background:#ffffff;color:#000000;text-decoration:none;font-weight:700;font-size:14px;padding:12px 20px;border-radius:999px;">Abrir mis boletos en eventos.now</a>
    <p style="margin:20px 0 0;font-size:12px;color:#71717a;">Presenta tu código QR en puerta con brillo alto. Cada pase está firmado con Ed25519 para lectura offline instantánea.</p>
  </div>
</body>
</html>`;

  const ticketLinesText = input.tickets
    .map((ticket, index) => {
      const seatSuffix = ticket.seatLabel ? ` (${ticket.seatLabel})` : "";
      return `- #${index + 1} ${ticket.tierName}${seatSuffix}: ${formatShortTicketCode(ticket.ticketId)}`;
    })
    .join("\n");

  const text = [
    `eventos.now — Confirmación de boletos (${safeOrderCode})`,
    `Hola, ${input.buyerName}.`,
    `Evento: ${input.eventTitle}`,
    `Recinto: ${input.venueName}`,
    `Fecha: ${input.eventDateLabel}`,
    `Total pagado: ${formattedTotal}`,
    "",
    `Boletos emitidos (${ticketCount}):`,
    ticketLinesText,
    "",
    "Abre tu billetera digital: https://eventos.now/tickets",
  ].join("\n");

  return { subject, html, text };
}

/**
 * Adaptador dual de correo transaccional (ADR-009 §3.2):
 * 1) Primario: Cloudflare Email Service (`env.EMAIL_SEND` / `env.EMAIL` / sender inyectable)
 * 2) Fallback automático: Resend HTTP API (`POST https://api.resend.com/emails`) con `Idempotency-Key`
 */
export async function sendTransactionalEmailWithFailover(
  options: SendEmailFailoverOptions,
): Promise<TransactionalEmailResult> {
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const from = sanitizeHeaderValue(
    options.message.from ?? readEnvString(options.env, "EMAIL_FROM") ?? DEFAULT_FROM_EMAIL,
    "from",
  );
  const to = sanitizeHeaderValue(options.message.to, "to");
  if (!STRICT_EMAIL_RE.test(to)) {
    throw new NonRetryableError("INVALID_EMAIL_RECIPIENT: Destinatario de correo inválido.");
  }
  const subject = sanitizeHeaderValue(options.message.subject, "subject");
  const idempotencyKey = sanitizeHeaderValue(options.message.idempotencyKey, "idempotencyKey");

  const cfSender = options.cfEmailSender ?? readEnvEmailSender(options.env);
  let failoverReason: string;

  if (cfSender) {
    try {
      const sendResult = await withAbortableTimeout(
        () =>
          cfSender.send({
            from,
            to,
            subject,
            html: options.message.html,
            text: options.message.text,
            headers: {
              "Idempotency-Key": idempotencyKey,
              "X-Order-Id": options.message.orderId,
            },
          }),
        timeoutMs,
      );

      const messageId =
        sendResult && typeof sendResult.messageId === "string" && sendResult.messageId.length > 0
          ? sendResult.messageId
          : `cf-${idempotencyKey}`;

      emitFulfillmentLog("info", {
        event: "email.delivered",
        orderId: options.message.orderId,
        idempotencyKey,
        providerUsed: "cloudflare_email",
      });

      return {
        delivered: true,
        providerUsed: "cloudflare_email",
        idempotencyKey,
        messageId,
        failoverReason: null,
        deduplicated: false,
      };
    } catch (err) {
      failoverReason = sanitizeFailoverReason(err);
      emitFulfillmentLog("warn", {
        event: "email.failover.triggered",
        orderId: options.message.orderId,
        idempotencyKey,
        providerUsed: "resend_fallback",
        failoverReason,
      });
    }
  } else {
    failoverReason = "cf_email_binding_unconfigured";
  }

  // Failover automático a Resend HTTP con Idempotency-Key
  const resendApiKey = readEnvString(options.env, "RESEND_API_KEY");
  if (!resendApiKey) {
    throw new Error(
      `EMAIL_DELIVERY_FAILED: Failover a Resend no disponible (cf=${failoverReason}, resend=unconfigured).`,
    );
  }

  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  let response: Response;
  try {
    response = await fetchImpl(RESEND_EMAILS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        html: options.message.html,
        text: options.message.text,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const netReason = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network_error";
    throw new Error(
      `EMAIL_DELIVERY_FAILED: Resend falló por ${netReason} tras failover (${failoverReason}).`,
      { cause: err },
    );
  }

  if (!response.ok) {
    throw new Error(
      `EMAIL_DELIVERY_FAILED: Resend respondió HTTP ${response.status} tras failover (${failoverReason}).`,
    );
  }

  let messageId = `resend-${idempotencyKey}`;
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object") {
      const idField: unknown = Reflect.get(parsed, "id");
      if (typeof idField === "string" && idField.trim().length > 0) {
        messageId = idField.trim();
      }
    }
  } catch {
    // Respuesta 2xx sin cuerpo JSON: conservar id determinista
  }

  emitFulfillmentLog("info", {
    event: "email.delivered",
    orderId: options.message.orderId,
    idempotencyKey,
    providerUsed: "resend_fallback",
    failoverReason,
  });

  return {
    delivered: true,
    providerUsed: "resend_fallback",
    idempotencyKey,
    messageId,
    failoverReason,
    deduplicated: false,
  };
}

async function sendWhatsAppTicketUtility(input: {
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventTitle: string;
  readonly ticketCount: number;
  readonly buyerPhoneE164: string | null;
  readonly env: OrderFulfillmentEnv | Env;
  readonly fetchImpl: FulfillmentFetchLike;
  readonly timeoutMs: number;
}): Promise<WhatsAppUtilityResult> {
  if (!input.buyerPhoneE164) {
    return {
      status: "skipped_no_phone",
      delivered: false,
      messageId: null,
      warning: null,
      deduplicated: false,
    };
  }

  const phoneNumberId = readEnvString(input.env, "WHATSAPP_PHONE_NUMBER_ID");
  const accessToken = readEnvString(input.env, "WHATSAPP_ACCESS_TOKEN");
  if (!phoneNumberId || !accessToken) {
    emitFulfillmentLog("warn", {
      event: "whatsapp.delivery.skipped_unconfigured",
      orderId: input.orderId,
      warning: "whatsapp_channel_unconfigured",
    });
    return {
      status: "skipped_unconfigured",
      delivered: false,
      messageId: null,
      warning: "whatsapp_channel_unconfigured",
      deduplicated: false,
    };
  }

  const recipientDigits = input.buyerPhoneE164.replace(/^\+/, "");
  const url = `${WHATSAPP_GRAPH_BASE_URL}/${encodeURIComponent(phoneNumberId)}/messages`;

  try {
    const response = await input.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: recipientDigits,
        type: "template",
        template: {
          name: "ticket_issued_v1",
          language: { code: "es_MX" },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: input.orderCode },
                { type: "text", text: input.eventTitle },
                { type: "text", text: String(input.ticketCount) },
              ],
            },
          ],
        },
      }),
      signal: AbortSignal.timeout(input.timeoutMs),
    });

    if (!response.ok) {
      const warning = `whatsapp_http_${response.status}`;
      emitFulfillmentLog("warn", {
        event: "whatsapp.delivery.degraded",
        orderId: input.orderId,
        warning,
      });
      return {
        status: "degraded_error",
        delivered: false,
        messageId: null,
        warning,
        deduplicated: false,
      };
    }

    let messageId = `wa-${input.orderId}`;
    try {
      const payload: unknown = await response.json();
      if (payload && typeof payload === "object") {
        const messages: unknown = Reflect.get(payload, "messages");
        if (Array.isArray(messages) && messages[0] && typeof messages[0] === "object") {
          const idVal: unknown = Reflect.get(messages[0], "id");
          if (typeof idVal === "string" && idVal.trim().length > 0) {
            messageId = idVal.trim();
          }
        }
      }
    } catch {
      // Conservar identificador determinista si el cuerpo JSON viene vacío
    }

    emitFulfillmentLog("info", {
      event: "whatsapp.delivered",
      orderId: input.orderId,
      status: "sent",
    });

    return {
      status: "sent",
      delivered: true,
      messageId,
      warning: null,
      deduplicated: false,
    };
  } catch (err) {
    const warning =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
        ? "whatsapp_timeout"
        : "whatsapp_network_error";
    emitFulfillmentLog("warn", {
      event: "whatsapp.delivery.degraded",
      orderId: input.orderId,
      warning,
    });
    return {
      status: "degraded_error",
      delivered: false,
      messageId: null,
      warning,
      deduplicated: false,
    };
  }
}

/**
 * Motor durable paso-a-paso inyectable de OrderFulfillmentWorkflow.
 * Permite ejecutar tanto dentro de Cloudflare Workflows (`WorkflowStep`) como en pruebas
 * deterministas de replay tras crash/retry en `workerd`.
 */
export async function executeOrderFulfillment(
  params: OrderFulfillmentParams,
  env: OrderFulfillmentEnv | Env,
  step: WorkflowStepRunner,
  deps: ExecuteOrderFulfillmentDeps = {},
): Promise<OrderFulfillmentResult> {
  const stateStore = deps.stateStore ?? DEFAULT_FULFILLMENT_STORE;
  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const nowFn = deps.now ?? (() => Date.now());
  const timeoutMs = clampTimeoutMs(deps.timeoutMs);

  // Paso 1 — Validación + Reserva Idempotente de Emisión (`fulfill:${orderId}`)
  const validated = await step.do<ValidatedFulfillmentOrder>(
    "validate-and-reserve-fulfillment",
    VALIDATE_STEP_CONFIG,
    async () => {
      const normalized = validateAndNormalizeParams(params);
      const { alreadyReserved } = stateStore.reserveFulfillment(normalized.idempotencyKey, {
        orderId: normalized.orderId,
        eventId: normalized.eventId,
        provider: normalized.provider,
        externalTxId: normalized.externalTxId,
        reservedAtIso: new Date(nowFn()).toISOString(),
      });

      emitFulfillmentLog("info", {
        event: "fulfillment.reserved",
        orderId: normalized.orderId,
        eventId: normalized.eventId,
        idempotencyKey: normalized.idempotencyKey,
        status: alreadyReserved ? "replayed_reservation" : "reserved",
      });

      return {
        ...normalized,
        alreadyReserved,
      };
    },
  );

  // Paso 2 — Emisión de Boletos QR Ed25519 (<3ms) sin duplicar ni rotar nonces en replays
  const issued = await step.do<IssuedTicketsStepOutput>(
    "issue-ed25519-tickets",
    ISSUE_TICKETS_STEP_CONFIG,
    async () => {
      const existing = stateStore.getIssuedTickets(validated.idempotencyKey);
      if (existing && existing.tickets.length > 0) {
        emitFulfillmentLog("info", {
          event: "tickets.issued.idempotent_reuse",
          orderId: validated.orderId,
          eventId: validated.eventId,
          idempotencyKey: validated.idempotencyKey,
          ticketCount: existing.tickets.length,
        });
        return {
          tickets: existing.tickets,
          publicKeySpkiB64Url: existing.publicKeySpkiB64Url,
          keyVersion: existing.keyVersion,
          alreadyIssued: true,
          maxVerifyMs: 0,
        };
      }

      const keyMaterial = await resolveSigningKeyMaterial(
        env,
        validated.eventId,
        validated.keyVersion,
        deps.signingKeyPair,
      );
      const publicKeysByVersion = new Map<number, CryptoKey>([
        [validated.keyVersion, keyMaterial.publicKey],
      ]);

      const issuedAtIso = new Date(nowFn()).toISOString();
      const generatedTickets: IssuedTicketRecord[] = [];
      let maxVerifyMs = 0;
      let allocatedCursor = 0;

      for (const item of validated.items) {
        for (let i = 0; i < item.qty; i += 1) {
          const allocated = validated.allocatedTickets
            ? validated.allocatedTickets[allocatedCursor] ?? null
            : null;
          allocatedCursor += 1;

          let ticketId: string;
          let nonceBytes: Uint8Array;
          if (allocated) {
            const decodedNonce = decodeBase64UrlStrict(allocated.qrNonceB64Url);
            if (!decodedNonce || decodedNonce.byteLength !== 8) {
              throw new NonRetryableError(
                "INVALID_ALLOCATED_QR_NONCE: Nonce pre-asignado debe medir 8 bytes.",
              );
            }
            ticketId = allocated.ticketId;
            nonceBytes = decodedNonce;
          } else {
            ticketId = generateUuidV7(nowFn());
            nonceBytes = generateQrNonce();
          }

          const signed = await signTicketQr({
            ticketId,
            eventId: validated.eventId,
            keyVersion: validated.keyVersion,
            privateKey: keyMaterial.privateKey,
            nonceBytes,
          });

          const verifyStart = performance.now();
          const verified = await verifyTicketQr({
            payload: signed.payload,
            expectedEventId: validated.eventId,
            publicKeysByVersion,
          });
          const verifyElapsedMs = performance.now() - verifyStart;
          if (verifyElapsedMs > maxVerifyMs) {
            maxVerifyMs = verifyElapsedMs;
          }

          if (
            !verified.ok ||
            verified.ticketId !== ticketId ||
            verified.nonceB64Url !== signed.nonceB64Url ||
            (allocated && signed.nonceB64Url !== allocated.qrNonceB64Url)
          ) {
            throw new NonRetryableError(
              "ED25519_SELF_VERIFY_FAILED: La firma Ed25519 emitida no pasó la verificación.",
            );
          }

          generatedTickets.push({
            ticketId,
            orderId: validated.orderId,
            eventId: validated.eventId,
            releaseId: allocated?.releaseId ?? item.releaseId,
            tierName: allocated?.tierName ?? item.tierName,
            kind: allocated?.kind ?? item.kind,
            seatLabel: allocated?.hasSeatLabelOverride
              ? allocated.seatLabel
              : (item.seatLabels[i] ?? null),
            qrNonceB64Url: signed.nonceB64Url,
            qrPayload: signed.payload,
            eventShortId: signed.eventShortId,
            keyVersion: validated.keyVersion,
            issuedAtIso,
          });
        }
      }

      const persisted = stateStore.saveIssuedTickets(validated.idempotencyKey, {
        tickets: generatedTickets,
        publicKeySpkiB64Url: keyMaterial.publicKeySpkiB64Url,
        keyVersion: validated.keyVersion,
      });

      emitFulfillmentLog("info", {
        event: "tickets.issued",
        orderId: validated.orderId,
        eventId: validated.eventId,
        idempotencyKey: validated.idempotencyKey,
        ticketCount: persisted.tickets.length,
      });

      return {
        tickets: persisted.tickets,
        publicKeySpkiB64Url: persisted.publicKeySpkiB64Url,
        keyVersion: persisted.keyVersion,
        alreadyIssued: false,
        maxVerifyMs,
      };
    },
  );

  // Paso 3 — Email transaccional con failover automático (CF Email -> Resend) e idempotencia
  const emailResult = await step.do<TransactionalEmailResult>(
    "deliver-transactional-email",
    DELIVER_EMAIL_STEP_CONFIG,
    async () => {
      const existingDelivery = stateStore.getEmailDelivery(validated.idempotencyKey);
      if (existingDelivery) {
        emitFulfillmentLog("info", {
          event: "email.delivery.idempotent_reuse",
          orderId: validated.orderId,
          idempotencyKey: existingDelivery.idempotencyKey,
          providerUsed: existingDelivery.providerUsed,
        });
        return {
          ...existingDelivery,
          deduplicated: true,
        };
      }

      const rendered = renderTicketFulfillmentEmail({
        orderCode: validated.orderCode,
        buyerName: validated.buyerName,
        eventTitle: validated.eventTitle,
        venueName: validated.venueName,
        eventDateLabel: validated.eventDateLabel,
        totalCents: validated.totalCents,
        tickets: issued.tickets,
      });

      const delivered = await sendTransactionalEmailWithFailover({
        message: {
          orderId: validated.orderId,
          idempotencyKey: `email-fulfill-${validated.orderId}`,
          to: validated.buyerEmail,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        },
        env,
        cfEmailSender: deps.cfEmailSender,
        fetchImpl,
        timeoutMs,
      });

      return stateStore.saveEmailDelivery(validated.idempotencyKey, delivered);
    },
  );

  // Paso 4 — WhatsApp Cloud API Utility (opcional, degradación limpia non-blocking)
  const finalStep = await step.do<WhatsAppStepOutput>(
    "deliver-whatsapp-utility",
    DELIVER_WHATSAPP_STEP_CONFIG,
    async () => {
      const completedAtIso = new Date(nowFn()).toISOString();
      const existingWhatsApp = stateStore.getWhatsAppDelivery(validated.idempotencyKey);
      if (existingWhatsApp) {
        return {
          whatsapp: {
            ...existingWhatsApp,
            deduplicated: true,
          },
          completedAtIso,
        };
      }

      const result = await sendWhatsAppTicketUtility({
        orderId: validated.orderId,
        orderCode: validated.orderCode,
        eventTitle: validated.eventTitle,
        ticketCount: issued.tickets.length,
        buyerPhoneE164: validated.buyerPhoneE164,
        env,
        fetchImpl,
        timeoutMs,
      });

      const saved = result.delivered
        ? stateStore.saveWhatsAppDelivery(validated.idempotencyKey, result)
        : result;
      return {
        whatsapp: saved,
        completedAtIso,
      };
    },
  );

  return {
    orderId: validated.orderId,
    eventId: validated.eventId,
    idempotencyKey: validated.idempotencyKey,
    status: "fulfilled",
    tickets: issued.tickets,
    publicKeySpkiB64Url: issued.publicKeySpkiB64Url,
    keyVersion: issued.keyVersion,
    maxVerifyMs: issued.maxVerifyMs,
    email: emailResult,
    whatsapp: finalStep.whatsapp,
    completedAtIso: finalStep.completedAtIso,
  };
}

export class OrderFulfillmentWorkflow extends WorkflowEntrypoint<Env, OrderFulfillmentParams> {
  override async run(
    event: WorkflowEvent<OrderFulfillmentParams>,
    step: WorkflowStep,
  ): Promise<OrderFulfillmentResult> {
    return executeOrderFulfillment(event.payload, this.env, step);
  }
}
