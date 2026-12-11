/**
 * F1-006 (🔴 Tier Rojo) — Motor de Checkout Multi-Pasarela No Custodio y Consulta de Órdenes.
 *
 * Cumple RF-05, ADR-005, ADR-010 y docs/architecture/api-contracts.md §2.3:
 * - `POST /api/v1/checkout/sessions`:
 *   - Deduplicación atómica anti-TOCTOU por `Idempotency-Key` + bloqueo atómico por `holdId`
 *     (resiste ráfagas concurrentes `Promise.all` sin doble cobro ni doble orden).
 *   - Validación anti-IDOR en tiempo constante de posesión del hold (`X-Hold-Token` + `X-Session-Id`).
 *   - Rechazo `409 HOLD_EXPIRED` si el hold expiró o fue liberado.
 *   - Enforcement de Trust Tier >= 2 + pasarela activa vía `assertOrgCanPublishEvent` (`403 TIER_PAYMENTS_LOCKED`).
 *   - Desglose centavo-exacto 100 % delegado en `calculateOrderBreakdown` (`@eventos/ticketing-domain`, BIGINT, cero float).
 *   - Eventos gratuitos (`buyerTotalCents === 0`) confirmados sin cobrar a pasarela (`status: "paid"` + `onOrderPaid`).
 *   - Delegación no custodia a `createStripePaymentIntent` (card / apple_pay / google_pay / spei)
 *     o `createMercadoPagoSplitCheckout` (OAuth cifrado AES-256-GCM con AAD por organización).
 * - `GET /api/v1/orders/:orderId`:
 *   - Verificación anti-IDOR en tiempo constante (`X-Order-Token` / `Authorization: Bearer` o `X-Session-Id`).
 *   - Nunca expone secretos, `clientSecret`, tokens OAuth ni credenciales internas.
 */

import {
  MoneyDomainError,
  ZERO_CENTS,
  basisPoints,
  calculateOrderBreakdown,
  cents,
  e164PhoneSchema,
  formatMxnCents,
  generateUuidV7,
  isValidUuid,
  lineItemKindSchema,
  nonNegativeIntCentsSchema,
  toSafeNumber,
  uuidSchema,
  type Cents,
  type FeeBearer,
  type LineItemKind,
  type OrderPricingBreakdown,
  type PaymentMethod,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  MercadoPagoAdapterError,
  createMercadoPagoSplitCheckout,
  type MercadoPagoCheckoutMode,
  type MercadoPagoFetchLike,
} from "../../adapters/mercadopago";
import {
  StripeAdapterError,
  createStripePaymentIntent,
  type SpeiTransferInstructions,
  type StripeCheckoutMethod,
  type StripeFetchLike,
} from "../../adapters/stripe";
import {
  randomBase64Url,
  sha256Bytes,
  timingSafeEqualFixedBytes,
} from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import { isValidEmail, parseStrictJsonObject, readOptionalEnvValue } from "../../auth/types";
import {
  InMemoryTurnstileReplayStore,
  verifyTurnstileAssertion,
  type TurnstileFetchLike,
  type TurnstileReplayStore,
} from "../../middleware/turnstile";
import {
  assertOrgCanPublishEvent,
  type OnboardingOrganizationRecord,
  type OnboardingStore,
  type PaymentGatewayProvider,
  type StoredPaymentAccountRecord,
} from "./orgs-onboarding";

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{6,128}$/;
const RP_CODE_RE = /^[a-z0-9_-]{3,40}$/i;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_IDEMPOTENCY_ENTRIES = 10_000;
const MAX_STORED_HOLDS = 20_000;
const MAX_STORED_ORDERS = 50_000;
const MAX_WEBHOOK_EVENTS = 50_000;
const DEFAULT_SPEI_EXPIRATION_SECONDS = 900;

export type CheckoutAppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

type CheckoutPaymentMethod =
  | "card"
  | "apple_pay"
  | "google_pay"
  | "spei"
  | "mercadopago"
  | "free";

export type CheckoutOrderStatus =
  | "pending_payment"
  | "pending_spei"
  | "paid"
  | "failed"
  | "expired"
  | "disputed"
  | "refunded";

export type CheckoutOrderGateway = "stripe_connect" | "mercadopago" | "free";

type WebhookProviderName = "stripe" | "mercadopago";

interface CheckoutHoldItem {
  readonly releaseId: string;
  readonly ticketTypeId: string;
  readonly name: string;
  readonly kind: LineItemKind;
  readonly qty: number;
  readonly unitPriceCents: Cents;
}

interface CheckoutHoldRecord {
  readonly holdId: string;
  readonly holdTokenHash: Uint8Array;
  readonly sessionIdHash: Uint8Array;
  readonly orderCode: string;
  readonly eventId: string;
  readonly eventSlug: string;
  readonly eventTitle: string;
  readonly organizationId: string;
  status: "active" | "converting" | "converted" | "released" | "expired";
  expiresAtMs: number;
  readonly feeBearer: FeeBearer;
  readonly splitBuyerBps?: number | undefined;
  readonly discountCents: Cents;
  readonly rpCode?: string | null | undefined;
  readonly items: readonly CheckoutHoldItem[];
  convertedOrderId?: string | undefined;
}

interface RegisterCheckoutHoldInput {
  readonly holdId: string;
  readonly holdToken: string;
  readonly sessionId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly eventSlug: string;
  readonly eventTitle: string;
  readonly organizationId: string;
  readonly status?: "active" | "released" | "expired" | undefined;
  readonly expiresAtMs: number;
  readonly feeBearer?: FeeBearer | undefined;
  readonly splitBuyerBps?: number | undefined;
  readonly discountCents?: Cents | undefined;
  readonly rpCode?: string | null | undefined;
  readonly items: readonly CheckoutHoldItem[];
}

interface CheckoutBreakdownDto {
  readonly subtotalCents: number;
  readonly discountCents: number;
  readonly netTicketCents: number;
  readonly platformFeeCents: number;
  readonly platformVatCents: number;
  readonly gatewayFeeCents: number;
  readonly gatewayVatCents: number;
  readonly totalFeesCents: number;
  readonly buyerTotalCents: number;
  readonly organizerNetCents: number;
  readonly applicationFeeCents: number;
  readonly speiSavingsCents: number;
  readonly formatted: {
    readonly subtotal: string;
    readonly discount: string;
    readonly netTicket: string;
    readonly totalFees: string;
    readonly buyerTotal: string;
    readonly organizerNet: string;
    readonly speiSavings: string;
  };
}

export interface CheckoutOrderRecord {
  readonly id: string;
  readonly orderCode: string;
  readonly holdId: string;
  readonly eventId: string;
  readonly eventSlug: string;
  readonly organizationId: string;
  readonly buyerUserId?: string | null | undefined;
  readonly buyerEmail: string;
  readonly buyerName: string;
  readonly buyerPhoneE164: string | null;
  readonly marketingOptIn: boolean;
  readonly rpCode: string | null;
  readonly sessionIdHash: Uint8Array;
  readonly orderAccessTokenHash: Uint8Array;
  status: CheckoutOrderStatus;
  readonly gateway: CheckoutOrderGateway;
  readonly paymentMethod: CheckoutPaymentMethod;
  readonly gatewayIntentId: string | null;
  readonly expectedCollectorId?: string | null | undefined;
  readonly currency: "MXN";
  readonly buyerTotalCents: Cents;
  readonly applicationFeeCents: Cents;
  readonly organizerNetCents: Cents;
  readonly breakdown: CheckoutBreakdownDto;
  readonly spei?: SpeiTransferInstructions | undefined;
  readonly mpPreferenceId?: string | undefined;
  readonly mpInitPoint?: string | undefined;
  readonly createdAt: string;
  updatedAt: string;
  paidAt: string | null;
  readonly expiresAt: string | null;
  externalPaymentTxId: string | null;
}

export interface OrderPaidEvent {
  readonly orderId: string;
  readonly orderCode: string;
  readonly holdId?: string | undefined;
  readonly eventId: string;
  readonly organizationId: string;
  readonly gateway: CheckoutOrderGateway;
  readonly externalTxId: string;
  readonly buyerTotalCents: Cents;
  readonly applicationFeeCents: Cents;
  readonly organizerNetCents: Cents;
  readonly rpCode?: string | null | undefined;
  readonly buyerUserId?: string | null | undefined;
  readonly buyerEmail?: string | undefined;
  readonly buyerName?: string | undefined;
  readonly paidAt: string;
}

export interface OrderDisputedEvent {
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly provider: WebhookProviderName;
  readonly externalEventId: string;
  readonly reason: string;
  readonly disputedAt: string;
}

export interface OrderRefundedEvent {
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly provider: WebhookProviderName;
  readonly externalEventId: string;
  readonly refundedAt: string;
}

interface ResalePaymentSettledEvent {
  readonly resaleOrderId: string;
  readonly provider: WebhookProviderName;
  readonly externalEventId: string;
  readonly externalTxId: string;
  readonly receivedAmountCents: Cents;
  readonly currency: string;
  readonly paidAt: string;
  readonly paidAtMs: number;
}

interface ResalePaymentFailedEvent {
  readonly resaleOrderId: string;
  readonly provider: WebhookProviderName;
  readonly externalEventId: string;
  readonly reason: string;
  readonly failedAt: string;
  readonly failedAtMs: number;
}

export type OnResalePaymentSettledCallback = (
  event: ResalePaymentSettledEvent,
  env?: Env,
) => Promise<
  | { readonly handled: false }
  | { readonly handled: true; readonly ok: true; readonly listingId: string; readonly newTicketId: string }
  | { readonly handled: true; readonly ok: false; readonly status: ContentfulStatusCode; readonly code: string; readonly message: string; readonly retryable: boolean }
>;

export type OnResalePaymentFailedCallback = (
  event: ResalePaymentFailedEvent,
  env?: Env,
) => void | Promise<void>;

export type OnOrderPaidCallback = (event: OrderPaidEvent, env?: Env) => void | Promise<void>;
export type OnOrderDisputedCallback = (event: OrderDisputedEvent, env?: Env) => void | Promise<void>;
export type OnOrderRefundedCallback = (event: OrderRefundedEvent, env?: Env) => void | Promise<void>;

export interface StoredWebhookEventRecord {
  readonly id: string;
  readonly provider: WebhookProviderName;
  readonly externalEventId: string;
  readonly eventType: string;
  readonly orderId: string | null;
  readonly processedAt: string;
}

export type WebhookInFlightResult =
  | {
      readonly ok: true;
      readonly eventId: string;
      readonly eventType: string;
      readonly orderId: string | null;
      readonly orderStatus: CheckoutOrderStatus | null;
      readonly ignored?: boolean | undefined;
    }
  | {
      readonly ok: false;
      readonly status: ContentfulStatusCode;
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly details?: Record<string, unknown> | undefined;
    };

type WebhookAcquireResult =
  | { readonly status: "duplicate"; readonly record: StoredWebhookEventRecord }
  | { readonly status: "in_flight"; readonly promise: Promise<WebhookInFlightResult> }
  | {
      readonly status: "acquired";
      readonly complete: (
        result: WebhookInFlightResult,
        recordToPersist?: StoredWebhookEventRecord,
      ) => void;
    };

interface OrderTransitionResult {
  readonly transitioned: boolean;
  readonly previousStatus: CheckoutOrderStatus;
  readonly order: CheckoutOrderRecord;
}

export interface CheckoutStore {
  registerHold(input: RegisterCheckoutHoldInput): Promise<CheckoutHoldRecord>;
  getHold(holdId: string): CheckoutHoldRecord | null;
  markHoldStatus(
    holdId: string,
    status: CheckoutHoldRecord["status"],
    convertedOrderId?: string,
  ): CheckoutHoldRecord | null;

  upsertOrganization(org: OnboardingOrganizationRecord): void;
  getOrganizationById(orgId: string): OnboardingOrganizationRecord | null;
  upsertPaymentAccount(account: StoredPaymentAccountRecord): void;
  getPaymentAccount(
    orgId: string,
    provider: PaymentGatewayProvider,
  ): StoredPaymentAccountRecord | null;
  listPaymentAccountsByOrg(orgId: string): readonly StoredPaymentAccountRecord[];
  deletePaymentAccount(orgId: string, provider: PaymentGatewayProvider): boolean;

  createOrder(order: CheckoutOrderRecord): CheckoutOrderRecord;
  getOrderById(orderId: string): CheckoutOrderRecord | null;
  getOrderByGatewayIntentId(gatewayIntentId: string): CheckoutOrderRecord | null;
  transitionOrderStatus(
    orderId: string,
    nextStatus: CheckoutOrderStatus,
    meta: {
      readonly updatedAt: string;
      readonly paidAt?: string | undefined;
      readonly externalPaymentTxId?: string | undefined;
    },
  ): OrderTransitionResult | null;
  revertPaidTransitionOnCallbackError(
    orderId: string,
    previousStatus: "pending_payment" | "pending_spei",
    updatedAt: string,
  ): void;
  revertTerminalTransitionOnCallbackError(
    orderId: string,
    previousStatus: CheckoutOrderStatus,
    updatedAt: string,
  ): void;
  revertFreeOrderOnCallbackError(orderId: string, holdId: string): void;

  beginWebhookProcessing(
    provider: WebhookProviderName,
    externalEventId: string,
  ): WebhookAcquireResult;
  getWebhookEvent(
    provider: WebhookProviderName,
    externalEventId: string,
  ): StoredWebhookEventRecord | null;
}

export interface CheckoutSessionResponseDto {
  readonly orderId: string;
  readonly orderCode: string;
  readonly orderAccessToken: string;
  readonly holdId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly status: CheckoutOrderStatus;
  readonly gateway: CheckoutOrderGateway;
  readonly paymentMethod: CheckoutPaymentMethod;
  readonly currency: "MXN";
  readonly rpCode: string | null;
  readonly clientSecret?: string | undefined;
  readonly providerPaymentId?: string | undefined;
  readonly mpPreferenceId?: string | undefined;
  readonly mpInitPoint?: string | undefined;
  readonly spei?: SpeiTransferInstructions | undefined;
  readonly freeFulfilled: boolean;
  readonly breakdown: CheckoutBreakdownDto;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export interface OrderDetailDto {
  readonly orderId: string;
  readonly orderCode: string;
  readonly holdId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly status: CheckoutOrderStatus;
  readonly gateway: CheckoutOrderGateway;
  readonly paymentMethod: CheckoutPaymentMethod;
  readonly currency: "MXN";
  readonly rpCode: string | null;
  readonly ticketsReady: boolean;
  readonly breakdown: CheckoutBreakdownDto;
  readonly spei?: SpeiTransferInstructions | undefined;
  readonly mpPreferenceId?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly paidAt: string | null;
  readonly expiresAt: string | null;
}

interface ExtendHoldResult {
  readonly extended: boolean;
  readonly expiresAtMs?: number | undefined;
  readonly reason?: string | undefined;
}

interface OrderCreatedHookInput {
  readonly order: CheckoutOrderRecord;
  readonly holdItems: readonly CheckoutHoldItem[];
  readonly env?: Env | undefined;
}

interface OrderCreatedHookResult {
  readonly buyerUserId?: string | null | undefined;
}

export interface CreateCheckoutRoutesOptions {
  readonly store?: CheckoutStore | undefined;
  readonly onboardingStore?: OnboardingStore | undefined;
  readonly authService?: AuthService | undefined;
  readonly extendHold?:
    | ((holdId: string, newTtlSeconds: number, env?: Env) => Promise<ExtendHoldResult>)
    | undefined;
  readonly stripeSecretKeyOverride?: string | undefined;
  readonly oauthEncryptionKeyOverride?: string | undefined;
  readonly stripeFetchImpl?: StripeFetchLike | undefined;
  readonly mpFetchImpl?: MercadoPagoFetchLike | undefined;
  readonly mpNotificationUrl?: string | undefined;
  readonly onOrderCreated?:
    | ((input: OrderCreatedHookInput) => void | OrderCreatedHookResult | Promise<void | OrderCreatedHookResult>)
    | undefined;
  readonly onOrderPaid?: OnOrderPaidCallback | undefined;
  readonly enforceTurnstile?: boolean | undefined;
  readonly turnstileReplayStore?: TurnstileReplayStore | undefined;
  readonly turnstileFetchImpl?: TurnstileFetchLike | undefined;
  readonly turnstileSecretOverride?: string | undefined;
  readonly turnstileAllowedHostnamesOverride?: string | undefined;
  readonly turnstileEnvironmentOverride?: string | undefined;
  readonly turnstileTimeoutMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

interface ParsedCheckoutSessionRequest {
  readonly holdId: string;
  readonly paymentMethod: CheckoutPaymentMethod;
  readonly buyerUserId?: string | null | undefined;
  readonly buyerEmail: string;
  readonly buyerName: string;
  readonly buyerPhoneE164?: string | undefined;
  readonly rpCode?: string | undefined;
  readonly expectedTotalCents?: number | undefined;
  readonly marketingOptIn?: boolean | undefined;
  readonly speiExpirationSeconds?: number | undefined;
  readonly mpMode?: MercadoPagoCheckoutMode | undefined;
}

interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

const ALLOWED_CHECKOUT_SESSION_KEYS = new Set<string>([
  "holdId",
  "paymentMethod",
  "buyerEmail",
  "buyerName",
  "buyerPhoneE164",
  "rpCode",
  "expectedTotalCents",
  "marketingOptIn",
  "speiExpirationSeconds",
  "mpMode",
  "turnstileToken",
]);

const ALLOWED_PAYMENT_METHODS = new Set<CheckoutPaymentMethod>([
  "card",
  "apple_pay",
  "google_pay",
  "spei",
  "mercadopago",
  "free",
]);

function isCheckoutPaymentMethod(value: unknown): value is CheckoutPaymentMethod {
  return typeof value === "string" && ALLOWED_PAYMENT_METHODS.has(value as CheckoutPaymentMethod);
}

function parseCheckoutSessionRequest(
  rawInput: unknown,
):
  | { readonly success: true; readonly data: ParsedCheckoutSessionRequest }
  | { readonly success: false; readonly issues: readonly ValidationIssue[] } {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return {
      success: false,
      issues: [{ path: "", message: "El cuerpo debe ser un objeto JSON." }],
    };
  }

  for (const key of Object.keys(rawInput)) {
    if (!ALLOWED_CHECKOUT_SESSION_KEYS.has(key)) {
      return {
        success: false,
        issues: [{ path: key, message: `Campo no permitido: "${key}".` }],
      };
    }
  }

  const obj = parseStrictJsonObject(rawInput, ALLOWED_CHECKOUT_SESSION_KEYS);
  if (!obj) {
    return {
      success: false,
      issues: [{ path: "", message: "Objeto JSON de checkout inválido." }],
    };
  }

  const issues: ValidationIssue[] = [];

  const holdIdRes = uuidSchema.safeParse(obj.holdId);
  if (!holdIdRes.success) {
    issues.push({ path: "holdId", message: "holdId debe ser un UUID válido." });
  }

  if (!isCheckoutPaymentMethod(obj.paymentMethod)) {
    issues.push({
      path: "paymentMethod",
      message: "paymentMethod debe ser card, apple_pay, google_pay, spei, mercadopago o free.",
    });
  }

  const rawEmail = typeof obj.buyerEmail === "string" ? obj.buyerEmail.trim() : "";
  if (
    rawEmail.length === 0 ||
    rawEmail.length > 254 ||
    hasControlChars(rawEmail) ||
    !isValidEmail(rawEmail)
  ) {
    issues.push({ path: "buyerEmail", message: "Correo electrónico inválido." });
  }

  const rawName = typeof obj.buyerName === "string" ? obj.buyerName.trim() : "";
  if (rawName.length < 1 || rawName.length > 120 || hasControlChars(rawName)) {
    issues.push({
      path: "buyerName",
      message: "buyerName es obligatorio (1–120 caracteres sin caracteres de control).",
    });
  }

  let buyerPhoneE164: string | undefined;
  if (obj.buyerPhoneE164 !== undefined) {
    const phoneRes = e164PhoneSchema.safeParse(obj.buyerPhoneE164);
    if (!phoneRes.success) {
      issues.push({ path: "buyerPhoneE164", message: "Teléfono E.164 inválido." });
    } else {
      buyerPhoneE164 = phoneRes.data;
    }
  }

  let rpCode: string | undefined;
  if (obj.rpCode !== undefined) {
    if (typeof obj.rpCode !== "string" || !RP_CODE_RE.test(obj.rpCode.trim())) {
      issues.push({
        path: "rpCode",
        message: "rpCode inválido (solo alfanumérico, guion y guion bajo, 3–40 caracteres).",
      });
    } else {
      rpCode = obj.rpCode.trim();
    }
  }

  let expectedTotalCents: number | undefined;
  if (obj.expectedTotalCents !== undefined) {
    const expRes = nonNegativeIntCentsSchema.safeParse(obj.expectedTotalCents);
    if (!expRes.success) {
      issues.push({
        path: "expectedTotalCents",
        message: "expectedTotalCents debe ser un entero no negativo en centavos.",
      });
    } else {
      expectedTotalCents = expRes.data;
    }
  }

  let marketingOptIn: boolean | undefined;
  if (obj.marketingOptIn !== undefined) {
    if (typeof obj.marketingOptIn !== "boolean") {
      issues.push({ path: "marketingOptIn", message: "marketingOptIn debe ser booleano." });
    } else {
      marketingOptIn = obj.marketingOptIn;
    }
  }

  let speiExpirationSeconds: number | undefined;
  if (obj.speiExpirationSeconds !== undefined) {
    if (
      typeof obj.speiExpirationSeconds !== "number" ||
      !Number.isSafeInteger(obj.speiExpirationSeconds) ||
      obj.speiExpirationSeconds < 300 ||
      obj.speiExpirationSeconds > 86_400
    ) {
      issues.push({
        path: "speiExpirationSeconds",
        message: "speiExpirationSeconds debe ser un entero entre 300 y 86400.",
      });
    } else {
      speiExpirationSeconds = obj.speiExpirationSeconds;
    }
  }

  let mpMode: MercadoPagoCheckoutMode | undefined;
  if (obj.mpMode !== undefined) {
    if (obj.mpMode !== "preference" && obj.mpMode !== "payment") {
      issues.push({ path: "mpMode", message: 'mpMode debe ser "preference" o "payment".' });
    } else {
      mpMode = obj.mpMode;
    }
  }

  if (issues.length > 0 || !holdIdRes.success || !isCheckoutPaymentMethod(obj.paymentMethod)) {
    return { success: false, issues };
  }

  return {
    success: true,
    data: {
      holdId: holdIdRes.data,
      paymentMethod: obj.paymentMethod,
      buyerEmail: rawEmail,
      buyerName: rawName,
      ...(buyerPhoneE164 !== undefined ? { buyerPhoneE164 } : {}),
      ...(rpCode !== undefined ? { rpCode } : {}),
      ...(expectedTotalCents !== undefined ? { expectedTotalCents } : {}),
      ...(marketingOptIn !== undefined ? { marketingOptIn } : {}),
      ...(speiExpirationSeconds !== undefined ? { speiExpirationSeconds } : {}),
      ...(mpMode !== undefined ? { mpMode } : {}),
    },
  };
}

const ALLOWED_ORDER_TRANSITIONS: Readonly<
  Record<CheckoutOrderStatus, ReadonlySet<CheckoutOrderStatus>>
> = {
  pending_payment: new Set(["paid", "failed", "expired"]),
  pending_spei: new Set(["paid", "failed", "expired"]),
  paid: new Set(["disputed", "refunded"]),
  failed: new Set(),
  expired: new Set(),
  disputed: new Set(),
  refunded: new Set(),
};

class InMemoryCheckoutStore implements CheckoutStore {
  private readonly holds = new Map<string, CheckoutHoldRecord>();
  private readonly orgs = new Map<string, OnboardingOrganizationRecord>();
  private readonly paymentAccounts = new Map<string, StoredPaymentAccountRecord>();
  private readonly orders = new Map<string, CheckoutOrderRecord>();
  private readonly orderIdByGatewayIntent = new Map<string, string>();
  private readonly webhookEvents = new Map<string, StoredWebhookEventRecord>();
  private readonly inFlightWebhooks = new Map<string, Promise<WebhookInFlightResult>>();

  async registerHold(input: RegisterCheckoutHoldInput): Promise<CheckoutHoldRecord> {
    if (!isValidUuid(input.holdId)) {
      throw new RangeError("holdId debe ser un UUID válido.");
    }
    for (const item of input.items) {
      lineItemKindSchema.parse(item.kind);
    }

    const [holdTokenHash, sessionIdHash] = await Promise.all([
      sha256Bytes(`hold-token:v1:${input.holdToken}`),
      sha256Bytes(`session:v1:${input.sessionId}`),
    ]);

    const record: CheckoutHoldRecord = {
      holdId: input.holdId,
      holdTokenHash,
      sessionIdHash,
      orderCode: input.orderCode,
      eventId: input.eventId,
      eventSlug: input.eventSlug,
      eventTitle: input.eventTitle,
      organizationId: input.organizationId,
      status: input.status ?? "active",
      expiresAtMs: input.expiresAtMs,
      feeBearer: input.feeBearer ?? "buyer",
      ...(input.splitBuyerBps !== undefined ? { splitBuyerBps: input.splitBuyerBps } : {}),
      discountCents: input.discountCents ?? ZERO_CENTS,
      ...(input.rpCode !== undefined ? { rpCode: input.rpCode } : {}),
      items: input.items,
    };
    if (this.holds.size >= MAX_STORED_HOLDS) {
      const nowMs = Date.now();
      for (const [k, existing] of this.holds.entries()) {
        if (existing.status !== "active" || existing.expiresAtMs <= nowMs) {
          this.holds.delete(k);
        }
      }
      while (this.holds.size >= MAX_STORED_HOLDS) {
        const oldest = this.holds.keys().next().value;
        if (oldest === undefined) break;
        this.holds.delete(oldest);
      }
    }
    this.holds.set(record.holdId, record);
    return record;
  }

  getHold(holdId: string): CheckoutHoldRecord | null {
    return this.holds.get(holdId) ?? null;
  }

  markHoldStatus(
    holdId: string,
    status: CheckoutHoldRecord["status"],
    convertedOrderId?: string,
  ): CheckoutHoldRecord | null {
    const hold = this.holds.get(holdId);
    if (!hold) return null;
    hold.status = status;
    if (convertedOrderId !== undefined) {
      hold.convertedOrderId = convertedOrderId;
    }
    return hold;
  }

  upsertOrganization(org: OnboardingOrganizationRecord): void {
    this.orgs.set(org.id, org);
  }

  getOrganizationById(orgId: string): OnboardingOrganizationRecord | null {
    return this.orgs.get(orgId) ?? null;
  }

  upsertPaymentAccount(account: StoredPaymentAccountRecord): void {
    this.paymentAccounts.set(`${account.organizationId}:${account.provider}`, account);
  }

  getPaymentAccount(
    orgId: string,
    provider: PaymentGatewayProvider,
  ): StoredPaymentAccountRecord | null {
    return this.paymentAccounts.get(`${orgId}:${provider}`) ?? null;
  }

  listPaymentAccountsByOrg(orgId: string): readonly StoredPaymentAccountRecord[] {
    const out: StoredPaymentAccountRecord[] = [];
    for (const acct of this.paymentAccounts.values()) {
      if (acct.organizationId === orgId) out.push(acct);
    }
    return out;
  }

  deletePaymentAccount(orgId: string, provider: PaymentGatewayProvider): boolean {
    const key = `${orgId}:${provider}`;
    const existing = this.paymentAccounts.get(key);
    if (!existing) return false;
    if (existing.oauthTokensEnc) {
      existing.oauthTokensEnc.fill(0);
    }
    return this.paymentAccounts.delete(key);
  }

  createOrder(order: CheckoutOrderRecord): CheckoutOrderRecord {
    if (this.orders.size >= MAX_STORED_ORDERS) {
      const oldest = this.orders.entries().next().value;
      if (oldest) {
        this.orders.delete(oldest[0]);
        if (oldest[1].gatewayIntentId) {
          this.orderIdByGatewayIntent.delete(oldest[1].gatewayIntentId);
        }
      }
    }
    this.orders.set(order.id, order);
    if (order.gatewayIntentId) {
      this.orderIdByGatewayIntent.set(order.gatewayIntentId, order.id);
    }
    return order;
  }

  getOrderById(orderId: string): CheckoutOrderRecord | null {
    return this.orders.get(orderId) ?? null;
  }

  getOrderByGatewayIntentId(gatewayIntentId: string): CheckoutOrderRecord | null {
    const orderId = this.orderIdByGatewayIntent.get(gatewayIntentId);
    if (!orderId) return null;
    return this.orders.get(orderId) ?? null;
  }

  transitionOrderStatus(
    orderId: string,
    nextStatus: CheckoutOrderStatus,
    meta: {
      readonly updatedAt: string;
      readonly paidAt?: string | undefined;
      readonly externalPaymentTxId?: string | undefined;
    },
  ): OrderTransitionResult | null {
    const order = this.orders.get(orderId);
    if (!order) return null;

    const previousStatus = order.status;
    const allowed = ALLOWED_ORDER_TRANSITIONS[previousStatus];
    if (!allowed.has(nextStatus)) {
      return { transitioned: false, previousStatus, order };
    }

    order.status = nextStatus;
    order.updatedAt = meta.updatedAt;
    if (nextStatus === "paid") {
      order.paidAt = meta.paidAt ?? meta.updatedAt;
    }
    if (meta.externalPaymentTxId !== undefined) {
      order.externalPaymentTxId = meta.externalPaymentTxId;
    }

    return { transitioned: true, previousStatus, order };
  }

  revertPaidTransitionOnCallbackError(
    orderId: string,
    previousStatus: "pending_payment" | "pending_spei",
    updatedAt: string,
  ): void {
    const order = this.orders.get(orderId);
    if (!order || order.status !== "paid") return;
    order.status = previousStatus;
    order.paidAt = null;
    order.externalPaymentTxId = null;
    order.updatedAt = updatedAt;
  }

  revertTerminalTransitionOnCallbackError(
    orderId: string,
    previousStatus: CheckoutOrderStatus,
    updatedAt: string,
  ): void {
    const order = this.orders.get(orderId);
    if (!order) return;
    order.status = previousStatus;
    order.updatedAt = updatedAt;
  }

  revertFreeOrderOnCallbackError(orderId: string, holdId: string): void {
    const existingOrder = this.orders.get(orderId);
    if (existingOrder?.gatewayIntentId) {
      this.orderIdByGatewayIntent.delete(existingOrder.gatewayIntentId);
    }
    this.orders.delete(orderId);
    const hold = this.holds.get(holdId);
    if (hold && hold.convertedOrderId === orderId) {
      hold.status = "active";
      hold.convertedOrderId = undefined;
    }
  }

  beginWebhookProcessing(
    provider: WebhookProviderName,
    externalEventId: string,
  ): WebhookAcquireResult {
    const key = `${provider}:${externalEventId}`;

    const existing = this.webhookEvents.get(key);
    if (existing) {
      return { status: "duplicate", record: existing };
    }

    const inFlight = this.inFlightWebhooks.get(key);
    if (inFlight) {
      return { status: "in_flight", promise: inFlight };
    }

    // Sección síncrona anti-TOCTOU: registrar promesa ANTES de retornar al caller
    let resolveInFlight!: (result: WebhookInFlightResult) => void;
    const promise = new Promise<WebhookInFlightResult>((resolve) => {
      resolveInFlight = resolve;
    });
    this.inFlightWebhooks.set(key, promise);

    let finalized = false;
    return {
      status: "acquired",
      complete: (result, recordToPersist) => {
        if (finalized) return;
        finalized = true;
        if (recordToPersist) {
          if (this.webhookEvents.size >= MAX_WEBHOOK_EVENTS) {
            const oldestKey = this.webhookEvents.keys().next().value;
            if (oldestKey !== undefined) this.webhookEvents.delete(oldestKey);
          }
          this.webhookEvents.set(key, recordToPersist);
        }
        this.inFlightWebhooks.delete(key);
        resolveInFlight(result);
      },
    };
  }

  getWebhookEvent(
    provider: WebhookProviderName,
    externalEventId: string,
  ): StoredWebhookEventRecord | null {
    return this.webhookEvents.get(`${provider}:${externalEventId}`) ?? null;
  }
}

export function createCheckoutStore(): CheckoutStore {
  return new InMemoryCheckoutStore();
}

interface CheckoutIdempotencyRecord {
  readonly holdTokenHash: Uint8Array;
  readonly sessionIdHash: Uint8Array;
  readonly payloadHash: Uint8Array;
  readonly responseBody: CheckoutSessionResponseDto;
  readonly expiresAtMs: number;
}

type InFlightCheckoutOutcome =
  | { readonly ok: true; readonly responseBody: CheckoutSessionResponseDto }
  | {
      readonly ok: false;
      readonly status: ContentfulStatusCode;
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly details?: Record<string, unknown> | undefined;
    };

interface InFlightCheckoutEntry {
  readonly holdTokenHash: Uint8Array;
  readonly sessionIdHash: Uint8Array;
  readonly payloadHash: Uint8Array;
  readonly promise: Promise<InFlightCheckoutOutcome>;
}

function resolveRequestId(c: Context<CheckoutAppEnv>): string {
  const existing = c.get("requestId");
  if (typeof existing === "string" && existing.length > 0) return existing;
  const fresh = generateUuidV7();
  c.set("requestId", fresh);
  return fresh;
}

function checkoutErrorResponse(
  c: Context<CheckoutAppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, unknown>,
): Response {
  const requestId = resolveRequestId(c);
  c.header("X-Request-Id", requestId);
  c.header("Cache-Control", "private, no-store");
  return c.json(
    {
      error: {
        code,
        message,
        retryable,
        request_id: requestId,
        ...(details ? { details } : {}),
      },
    },
    status,
  );
}

function extractHoldToken(c: Context<CheckoutAppEnv>): string | null {
  const headerToken = c.req.header("X-Hold-Token")?.trim();
  if (headerToken && headerToken.length > 0) return headerToken;
  const authHeader = c.req.header("Authorization")?.trim();
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

function extractOrderToken(c: Context<CheckoutAppEnv>): string | null {
  const headerToken = c.req.header("X-Order-Token")?.trim();
  if (headerToken && headerToken.length > 0) return headerToken;
  const authHeader = c.req.header("Authorization")?.trim();
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

function mapCheckoutMethodToDomainMethod(method: CheckoutPaymentMethod): PaymentMethod {
  if (method === "mercadopago") return "mp_wallet";
  return method;
}

function isStripeMethod(method: CheckoutPaymentMethod): method is StripeCheckoutMethod {
  return (
    method === "card" ||
    method === "apple_pay" ||
    method === "google_pay" ||
    method === "spei"
  );
}

function serializeCheckoutBreakdown(breakdown: OrderPricingBreakdown): CheckoutBreakdownDto {
  return {
    subtotalCents: toSafeNumber(breakdown.ticketSubtotalCents),
    discountCents: toSafeNumber(breakdown.discountCents),
    netTicketCents: toSafeNumber(breakdown.netTicketCents),
    platformFeeCents: toSafeNumber(breakdown.platformFeeCents),
    platformVatCents: toSafeNumber(breakdown.platformVatCents),
    gatewayFeeCents: toSafeNumber(breakdown.gatewayFeeCents),
    gatewayVatCents: toSafeNumber(breakdown.gatewayVatCents),
    totalFeesCents: toSafeNumber(breakdown.totalFeesCents),
    buyerTotalCents: toSafeNumber(breakdown.buyerTotalCents),
    organizerNetCents: toSafeNumber(breakdown.organizerNetCents),
    applicationFeeCents: toSafeNumber(breakdown.applicationFeeCents),
    speiSavingsCents: toSafeNumber(breakdown.speiSavingsCents),
    formatted: {
      subtotal: formatMxnCents(breakdown.ticketSubtotalCents),
      discount: formatMxnCents(breakdown.discountCents),
      netTicket: formatMxnCents(breakdown.netTicketCents),
      totalFees: formatMxnCents(breakdown.totalFeesCents),
      buyerTotal: formatMxnCents(breakdown.buyerTotalCents),
      organizerNet: formatMxnCents(breakdown.organizerNetCents),
      speiSavings: formatMxnCents(breakdown.speiSavingsCents),
    },
  };
}

function toOrderDetailDto(order: CheckoutOrderRecord): OrderDetailDto {
  return {
    orderId: order.id,
    orderCode: order.orderCode,
    holdId: order.holdId,
    eventId: order.eventId,
    organizationId: order.organizationId,
    status: order.status,
    gateway: order.gateway,
    paymentMethod: order.paymentMethod,
    currency: order.currency,
    rpCode: order.rpCode,
    ticketsReady: order.status === "paid",
    breakdown: order.breakdown,
    ...(order.spei ? { spei: order.spei } : {}),
    ...(order.mpPreferenceId ? { mpPreferenceId: order.mpPreferenceId } : {}),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    paidAt: order.paidAt,
    expiresAt: order.expiresAt,
  };
}

function emitCheckoutAuditLog(payload: {
  readonly event: string;
  readonly outcome: "allow" | "deny" | "error";
  readonly orderId?: string | undefined;
  readonly holdId?: string | undefined;
  readonly organizationId?: string | undefined;
  readonly gateway?: CheckoutOrderGateway | undefined;
  readonly paymentMethod?: CheckoutPaymentMethod | undefined;
  readonly code?: string | undefined;
  readonly requestId: string;
  readonly timestamp: string;
}): void {
  // Prohibido incluir email, nombre, tokens, clientSecret, CLABE o secretos en logs (ADR-010)
  console.info(
    JSON.stringify({
      service: "eventos-api-core",
      domain: "checkout",
      ...payload,
    }),
  );
}

/**
 * Router Hono de F1-006 listo para montarse en `/api/v1` dentro de `apps/api-core/src/index.ts`:
 * - `POST /api/v1/checkout/sessions`
 * - `GET /api/v1/orders/:orderId`
 */
export function createCheckoutRoutes(
  options: CreateCheckoutRoutesOptions = {},
): Hono<CheckoutAppEnv> {
  const store = options.store ?? createCheckoutStore();
  const onboardingStore = options.onboardingStore;
  const nowFn = options.now ?? (() => Date.now());
  const turnstileReplayStore = options.turnstileReplayStore ?? new InMemoryTurnstileReplayStore();

  const idempotencyStore = new Map<string, CheckoutIdempotencyRecord>();
  const inFlightIdempotency = new Map<string, InFlightCheckoutEntry>();
  const inFlightHoldIds = new Set<string>();
  // AUD1-05: Si una orden gratuita ($0) falla en onOrderPaid tras iniciar materialización,
  // NO se revierte el hold a "active"; los reintentos con la misma Idempotency-Key reutilizan el mismo orderId.
  const pendingFreeRetries = new Map<
    string,
    {
      readonly holdTokenHash: Uint8Array;
      readonly sessionIdHash: Uint8Array;
      readonly payloadHash: Uint8Array;
      readonly order: CheckoutOrderRecord;
      readonly orderAccessToken: string;
    }
  >();

  const storeIdempotencyRecord = (
    key: string,
    entry: CheckoutIdempotencyRecord,
    nowMs: number,
  ): void => {
    if (idempotencyStore.size >= MAX_IDEMPOTENCY_ENTRIES) {
      for (const [k, v] of idempotencyStore) {
        if (v.expiresAtMs <= nowMs) idempotencyStore.delete(k);
      }
      while (idempotencyStore.size >= MAX_IDEMPOTENCY_ENTRIES) {
        const oldest = idempotencyStore.keys().next().value;
        if (oldest === undefined) break;
        idempotencyStore.delete(oldest);
      }
    }
    idempotencyStore.set(key, entry);
  };

  const resolveOrgAndAccounts = (
    orgId: string,
  ): {
    readonly org: OnboardingOrganizationRecord | null;
    readonly accounts: readonly StoredPaymentAccountRecord[];
  } => {
    const org =
      onboardingStore?.getOrganizationById(orgId) ?? store.getOrganizationById(orgId);
    // AUD1-03: Cuando onboardingStore está conectado, nunca caer a copias obsoletas en checkoutStore
    const accounts = onboardingStore
      ? onboardingStore.listPaymentAccountsByOrg(orgId)
      : store.listPaymentAccountsByOrg(orgId);
    return { org, accounts };
  };

  const router = new Hono<CheckoutAppEnv>();

  // 1. POST /checkout/sessions — Checkout Multi-Pasarela No Custodio con Idempotency-Key anti-TOCTOU
  router.post("/checkout/sessions", async (c) => {
    const requestId = resolveRequestId(c);
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();

    // 1.1 Validar Idempotency-Key obligatorio
    const rawIdemKey = c.req.header("Idempotency-Key")?.trim() ?? "";
    if (!IDEMPOTENCY_KEY_RE.test(rawIdemKey)) {
      return checkoutErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Header Idempotency-Key obligatorio (8–128 caracteres alfanuméricos o UUID).",
        false,
      );
    }

    // 1.2 Exigir credenciales de posesión del hold (X-Hold-Token + X-Session-Id) ANTES de lookup (anti-IDOR)
    const providedHoldToken = extractHoldToken(c);
    const providedSessionId = c.req.header("X-Session-Id")?.trim() ?? "";
    if (!providedHoldToken || !SESSION_ID_RE.test(providedSessionId)) {
      return checkoutErrorResponse(
        c,
        403,
        "HOLD_ACCESS_DENIED",
        "Se requieren X-Hold-Token y X-Session-Id válidos para iniciar checkout.",
        false,
      );
    }

    // 1.3 Parsear JSON y validar payload estricto Zod
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return checkoutErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    // 1.3b Verificación Turnstile fail-closed (`checkout_submit`) en producción/staging o si está habilitado
    const environment =
      options.turnstileEnvironmentOverride ??
      readOptionalEnvValue(c.env, "ENVIRONMENT") ??
      "production";
    const isLocalDev = environment === "development" || environment === "test";
    const turnstileSecret =
      options.turnstileSecretOverride ?? readOptionalEnvValue(c.env, "TURNSTILE_SECRET");
    const shouldVerifyTurnstile =
      options.enforceTurnstile === true ||
      !isLocalDev ||
      turnstileSecret !== undefined;

    if (shouldVerifyTurnstile) {
      const headerTurnstile = c.req.header("X-Turnstile-Token");
      const bodyTurnstile =
        rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? Reflect.get(rawBody, "turnstileToken")
          : undefined;
      const turnstileToken =
        headerTurnstile ?? (typeof bodyTurnstile === "string" ? bodyTurnstile : undefined);
      const allowedHostnamesRaw =
        options.turnstileAllowedHostnamesOverride ??
        readOptionalEnvValue(c.env, "TURNSTILE_ALLOWED_HOSTNAMES");
      const turnstileRes = await verifyTurnstileAssertion({
        token: turnstileToken,
        expectedAction: "checkout_submit",
        secret: turnstileSecret,
        allowedHostnamesRaw,
        environment,
        remoteIp: c.req.header("CF-Connecting-IP") ?? undefined,
        requestId,
        replayStore: turnstileReplayStore,
        fetchImpl: options.turnstileFetchImpl,
        timeoutMs: options.turnstileTimeoutMs,
        nowMs,
      });
      if (!turnstileRes.ok) {
        const message =
          turnstileRes.code === "TURNSTILE_TOKEN_REPLAYED"
            ? "El token de verificación anti-bot ya fue utilizado. Completa un nuevo reto."
            : "La verificación anti-bot falló o expiró. Intenta nuevamente.";
        return checkoutErrorResponse(c, 403, turnstileRes.code, message, true);
      }
    }

    const parsed = parseCheckoutSessionRequest(rawBody);
    if (!parsed.success) {
      return checkoutErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Payload de checkout inválido.",
        false,
        {
          issues: parsed.issues,
        },
      );
    }

    const reqData = parsed.data;
    const normalizedEmail = reqData.buyerEmail.toLowerCase();
    const sanitizedRpCode = reqData.rpCode ? reqData.rpCode.toLowerCase() : null;

    // 1.4 Hash de credenciales y payload para verificación anti-TOCTOU en tiempo constante
    const [holdTokenHash, sessionIdHash, payloadHash] = await Promise.all([
      sha256Bytes(`hold-token:v1:${providedHoldToken}`),
      sha256Bytes(`session:v1:${providedSessionId}`),
      sha256Bytes(
        JSON.stringify({
          holdId: reqData.holdId,
          paymentMethod: reqData.paymentMethod,
          buyerEmail: normalizedEmail,
          buyerName: reqData.buyerName,
          buyerPhoneE164: reqData.buyerPhoneE164 ?? null,
          rpCode: sanitizedRpCode,
          expectedTotalCents: reqData.expectedTotalCents ?? null,
          marketingOptIn: reqData.marketingOptIn ?? false,
          speiExpirationSeconds: reqData.speiExpirationSeconds ?? null,
          mpMode: reqData.mpMode ?? null,
        }),
      ),
    ]);

    // 1.5 Verificar caché de idempotencia completada (exigiendo holdToken + session + payload idénticos)
    const existingIdem = idempotencyStore.get(rawIdemKey);
    if (existingIdem && existingIdem.expiresAtMs > nowMs) {
      const sameHoldToken = timingSafeEqualFixedBytes(existingIdem.holdTokenHash, holdTokenHash);
      const sameSession = timingSafeEqualFixedBytes(existingIdem.sessionIdHash, sessionIdHash);
      const samePayload = timingSafeEqualFixedBytes(existingIdem.payloadHash, payloadHash);
      if (!sameHoldToken || !sameSession || !samePayload) {
        return checkoutErrorResponse(
          c,
          409,
          "IDEMPOTENCY_KEY_CONFLICT",
          "La llave Idempotency-Key ya fue usada con una sesión o solicitud diferente.",
          false,
        );
      }
      c.header("X-Request-Id", requestId);
      c.header("Cache-Control", "private, no-store");
      c.header("Idempotent-Replayed", "true");
      return c.json(existingIdem.responseBody, 201);
    }

    // 1.6 Deduplicación atómica anti-TOCTOU para solicitudes concurrentes (`Promise.all`)
    const existingInFlight = inFlightIdempotency.get(rawIdemKey);
    if (existingInFlight) {
      const sameHoldToken = timingSafeEqualFixedBytes(existingInFlight.holdTokenHash, holdTokenHash);
      const sameSession = timingSafeEqualFixedBytes(existingInFlight.sessionIdHash, sessionIdHash);
      const samePayload = timingSafeEqualFixedBytes(existingInFlight.payloadHash, payloadHash);
      if (!sameHoldToken || !sameSession || !samePayload) {
        return checkoutErrorResponse(
          c,
          409,
          "IDEMPOTENCY_KEY_CONFLICT",
          "La llave Idempotency-Key ya está en curso con una sesión o solicitud diferente.",
          false,
        );
      }
      const sharedOutcome = await existingInFlight.promise;
      if (sharedOutcome.ok) {
        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        c.header("Idempotent-Replayed", "true");
        return c.json(sharedOutcome.responseBody, 201);
      }
      return checkoutErrorResponse(
        c,
        sharedOutcome.status,
        sharedOutcome.code,
        sharedOutcome.message,
        sharedOutcome.retryable,
        sharedOutcome.details,
      );
    }

    // Registrar bloqueo síncrono ANTES de cualquier `await`
    let resolveInFlight!: (outcome: InFlightCheckoutOutcome) => void;
    const inFlightPromise = new Promise<InFlightCheckoutOutcome>((resolve) => {
      resolveInFlight = resolve;
    });
    inFlightIdempotency.set(rawIdemKey, {
      holdTokenHash,
      sessionIdHash,
      payloadHash,
      promise: inFlightPromise,
    });

    const failOutcome = (
      status: ContentfulStatusCode,
      code: string,
      message: string,
      retryable: boolean,
      details?: Record<string, unknown>,
    ): InFlightCheckoutOutcome => ({
      ok: false,
      status,
      code,
      message,
      retryable,
      ...(details ? { details } : {}),
    });

    let finalOutcome: InFlightCheckoutOutcome = failOutcome(
      500,
      "INTERNAL_ERROR",
      "Error interno al procesar el checkout.",
      true,
    );
    let acquiredHoldLockId: string | null = null;
    let holdCommittedOrMaterializing = false;

    try {
      // 1.6b Reintento idempotente de orden gratuita que falló en onOrderPaid sin reactivar el hold (AUD1-05)
      const pendingFreeRetry = pendingFreeRetries.get(rawIdemKey);
      if (pendingFreeRetry) {
        const sameHoldToken = timingSafeEqualFixedBytes(
          pendingFreeRetry.holdTokenHash,
          holdTokenHash,
        );
        const sameSession = timingSafeEqualFixedBytes(
          pendingFreeRetry.sessionIdHash,
          sessionIdHash,
        );
        const samePayload = timingSafeEqualFixedBytes(pendingFreeRetry.payloadHash, payloadHash);
        if (!sameHoldToken || !sameSession || !samePayload) {
          finalOutcome = failOutcome(
            409,
            "IDEMPOTENCY_KEY_CONFLICT",
            "La llave Idempotency-Key ya fue usada con una sesión o solicitud diferente.",
            false,
          );
          return checkoutErrorResponse(
            c,
            409,
            "IDEMPOTENCY_KEY_CONFLICT",
            "La llave Idempotency-Key ya fue usada con una sesión o solicitud diferente.",
            false,
          );
        }

        const freeOrder = pendingFreeRetry.order;
        if (options.onOrderPaid) {
          await options.onOrderPaid(
            {
              orderId: freeOrder.id,
              orderCode: freeOrder.orderCode,
              holdId: freeOrder.holdId,
              eventId: freeOrder.eventId,
              organizationId: freeOrder.organizationId,
              gateway: "free",
              externalTxId: `free:${freeOrder.id}`,
              buyerTotalCents: ZERO_CENTS,
              applicationFeeCents: ZERO_CENTS,
              organizerNetCents: ZERO_CENTS,
              rpCode: freeOrder.rpCode,
              buyerUserId: freeOrder.buyerUserId ?? null,
              buyerEmail: freeOrder.buyerEmail,
              buyerName: freeOrder.buyerName,
              paidAt: freeOrder.paidAt ?? nowIso,
            },
            c.env,
          );
        }
        pendingFreeRetries.delete(rawIdemKey);
        const retryResponseBody: CheckoutSessionResponseDto = {
          orderId: freeOrder.id,
          orderCode: freeOrder.orderCode,
          orderAccessToken: pendingFreeRetry.orderAccessToken,
          holdId: freeOrder.holdId,
          eventId: freeOrder.eventId,
          organizationId: freeOrder.organizationId,
          status: "paid",
          gateway: "free",
          paymentMethod: "free",
          currency: "MXN",
          rpCode: freeOrder.rpCode,
          freeFulfilled: true,
          breakdown: freeOrder.breakdown,
          createdAt: freeOrder.createdAt,
          expiresAt: null,
        };
        storeIdempotencyRecord(
          rawIdemKey,
          {
            holdTokenHash,
            sessionIdHash,
            payloadHash,
            responseBody: retryResponseBody,
            expiresAtMs: nowMs + IDEMPOTENCY_TTL_MS,
          },
          nowMs,
        );
        finalOutcome = { ok: true, responseBody: retryResponseBody };
        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(retryResponseBody, 201);
      }

      // 1.7 Cargar y autenticar posesión del hold en tiempo constante
      const hold = store.getHold(reqData.holdId);
      if (!hold) {
        finalOutcome = failOutcome(404, "HOLD_NOT_FOUND", "Reserva no encontrada.", false);
        return checkoutErrorResponse(c, 404, "HOLD_NOT_FOUND", "Reserva no encontrada.", false);
      }

      const tokenMatches = timingSafeEqualFixedBytes(holdTokenHash, hold.holdTokenHash);
      const sessionMatches = timingSafeEqualFixedBytes(sessionIdHash, hold.sessionIdHash);
      if (!tokenMatches || !sessionMatches) {
        emitCheckoutAuditLog({
          event: "checkout.hold_access_denied",
          outcome: "deny",
          holdId: hold.holdId,
          organizationId: hold.organizationId,
          code: "HOLD_ACCESS_DENIED",
          requestId,
          timestamp: nowIso,
        });
        finalOutcome = failOutcome(
          403,
          "HOLD_ACCESS_DENIED",
          "No tienes permiso para pagar esta reserva.",
          false,
        );
        return checkoutErrorResponse(
          c,
          403,
          "HOLD_ACCESS_DENIED",
          "No tienes permiso para pagar esta reserva.",
          false,
        );
      }

      // 1.8 Validar vigencia y estado del hold (409 HOLD_EXPIRED / HOLD_ALREADY_CONVERTED / HOLD_CHECKOUT_IN_PROGRESS)
      if (hold.status === "expired" || hold.status === "released" || nowMs >= hold.expiresAtMs) {
        if (hold.status === "active") {
          store.markHoldStatus(hold.holdId, "expired");
        }
        finalOutcome = failOutcome(
          409,
          "HOLD_EXPIRED",
          "Tu reserva expiró o fue liberada. Selecciona tus boletos nuevamente.",
          false,
        );
        return checkoutErrorResponse(
          c,
          409,
          "HOLD_EXPIRED",
          "Tu reserva expiró o fue liberada. Selecciona tus boletos nuevamente.",
          false,
        );
      }

      if (hold.status === "converted") {
        finalOutcome = failOutcome(
          409,
          "HOLD_ALREADY_CONVERTED",
          "Esta reserva ya generó una sesión de checkout activa.",
          false,
          hold.convertedOrderId ? { order_id: hold.convertedOrderId } : undefined,
        );
        return checkoutErrorResponse(
          c,
          409,
          "HOLD_ALREADY_CONVERTED",
          "Esta reserva ya generó una sesión de checkout activa.",
          false,
          hold.convertedOrderId ? { order_id: hold.convertedOrderId } : undefined,
        );
      }

      // AUD2-04: Transición síncrona ANTES de cualquier `await` a `"converting"` para impedir TOCTOU con DELETE /holds/:holdId
      if (hold.status === "converting" || inFlightHoldIds.has(hold.holdId)) {
        finalOutcome = failOutcome(
          409,
          "HOLD_CHECKOUT_IN_PROGRESS",
          "Ya existe una solicitud de pago en curso para esta reserva.",
          true,
        );
        return checkoutErrorResponse(
          c,
          409,
          "HOLD_CHECKOUT_IN_PROGRESS",
          "Ya existe una solicitud de pago en curso para esta reserva.",
          true,
        );
      }
      inFlightHoldIds.add(hold.holdId);
      acquiredHoldLockId = hold.holdId;
      store.markHoldStatus(hold.holdId, "converting");

      // 1.9 Calcular desglose centavo-exacto con @eventos/ticketing-domain (cero float)
      const domainMethod = mapCheckoutMethodToDomainMethod(reqData.paymentMethod);
      const splitOpt =
        hold.feeBearer === "split" && hold.splitBuyerBps !== undefined
          ? { splitBuyerBps: basisPoints(hold.splitBuyerBps) }
          : {};

      let breakdown: OrderPricingBreakdown;
      try {
        breakdown = calculateOrderBreakdown({
          items: hold.items.map((item) => ({
            kind: item.kind,
            unitPriceCents: item.unitPriceCents,
            quantity: item.qty,
          })),
          method: domainMethod,
          feeBearer: hold.feeBearer,
          ...splitOpt,
          discountCents: hold.discountCents,
        });
      } catch (err) {
        if (err instanceof MoneyDomainError) {
          finalOutcome = failOutcome(422, err.code, err.message, false);
          return checkoutErrorResponse(c, 422, err.code, err.message, false);
        }
        throw err;
      }

      const serializedBreakdown = serializeCheckoutBreakdown(breakdown);

      // Si el cliente envió expectedTotalCents, verificar coincidencia exacta al centavo (PROFECO)
      if (
        reqData.expectedTotalCents !== undefined &&
        cents(reqData.expectedTotalCents) !== breakdown.buyerTotalCents
      ) {
        const details = {
          expected_total_cents: reqData.expectedTotalCents,
          authoritative_total_cents: serializedBreakdown.buyerTotalCents,
        };
        finalOutcome = failOutcome(
          422,
          "FEE_CALCULATION_MISMATCH",
          "El total esperado no coincide con el cálculo autorizado en centavos.",
          false,
          details,
        );
        return checkoutErrorResponse(
          c,
          422,
          "FEE_CALCULATION_MISMATCH",
          "El total esperado no coincide con el cálculo autorizado en centavos.",
          false,
          details,
        );
      }

      // 1.10 Verificar Trust Tier + estado de la organización (fail-closed)
      const isPaidOrder = breakdown.buyerTotalCents > 0n;
      const { org, accounts } = resolveOrgAndAccounts(hold.organizationId);
      if (!org) {
        finalOutcome = failOutcome(
          403,
          "TIER_PAYMENTS_LOCKED",
          "Organización no habilitada para procesar órdenes.",
          false,
        );
        return checkoutErrorResponse(
          c,
          403,
          "TIER_PAYMENTS_LOCKED",
          "Organización no habilitada para procesar órdenes.",
          false,
        );
      }

      const capability = assertOrgCanPublishEvent({
        org,
        paymentAccounts: accounts,
        maxPriceCents: breakdown.netTicketCents,
        isPaid: isPaidOrder,
      });

      if (!capability.allowed) {
        emitCheckoutAuditLog({
          event: "checkout.tier_blocked",
          outcome: "deny",
          holdId: hold.holdId,
          organizationId: org.id,
          paymentMethod: reqData.paymentMethod,
          code: capability.code,
          requestId,
          timestamp: nowIso,
        });
        finalOutcome = failOutcome(
          capability.status,
          capability.code,
          capability.message,
          false,
          capability.details ? { ...capability.details } : undefined,
        );
        return checkoutErrorResponse(
          c,
          capability.status,
          capability.code,
          capability.message,
          false,
          capability.details ? { ...capability.details } : undefined,
        );
      }

      const orderId = generateUuidV7(nowMs);
      const orderAccessToken = randomBase64Url(32);
      const orderAccessTokenHash = await sha256Bytes(`order-token:v1:${orderAccessToken}`);
      const effectiveRpCode = sanitizedRpCode ?? hold.rpCode ?? null;
      let buyerUserId: string | null = null;
      if (options.authService) {
        const authResult = await options.authService.authenticateRequest(c.req.raw, c.env);
        if (authResult.authenticated) {
          buyerUserId = authResult.user.id;
        }
      }

      // 1.11 Flujo de orden gratuita (`buyerTotalCents === 0`): confirmar sin cobrar a pasarela
      if (!isPaidOrder) {
        const freeOrder: CheckoutOrderRecord = {
          id: orderId,
          orderCode: hold.orderCode,
          holdId: hold.holdId,
          eventId: hold.eventId,
          eventSlug: hold.eventSlug,
          organizationId: hold.organizationId,
          buyerUserId,
          buyerEmail: normalizedEmail,
          buyerName: reqData.buyerName,
          buyerPhoneE164: reqData.buyerPhoneE164 ?? null,
          marketingOptIn: reqData.marketingOptIn ?? false,
          rpCode: effectiveRpCode,
          sessionIdHash,
          orderAccessTokenHash,
          status: "paid",
          gateway: "free",
          paymentMethod: "free",
          gatewayIntentId: null,
          currency: "MXN",
          buyerTotalCents: ZERO_CENTS,
          applicationFeeCents: ZERO_CENTS,
          organizerNetCents: ZERO_CENTS,
          breakdown: serializedBreakdown,
          createdAt: nowIso,
          updatedAt: nowIso,
          paidAt: nowIso,
          expiresAt: null,
          externalPaymentTxId: `free:${orderId}`,
        };

        const freeOrderCreated = await options.onOrderCreated?.({
          order: freeOrder,
          holdItems: hold.items,
          env: c.env,
        });
        const resolvedFreeBuyerUserId = freeOrderCreated?.buyerUserId ?? buyerUserId;
        const persistedFreeOrder: CheckoutOrderRecord =
          resolvedFreeBuyerUserId !== freeOrder.buyerUserId
            ? { ...freeOrder, buyerUserId: resolvedFreeBuyerUserId }
            : freeOrder;

        store.createOrder(persistedFreeOrder);
        store.markHoldStatus(hold.holdId, "converted", orderId);
        holdCommittedOrMaterializing = true;

        if (options.onOrderPaid) {
          // Registrar reintento idempotente ligado al mismo orderId ANTES de invocar onOrderPaid (AUD1-05):
          // si onOrderPaid falla tras iniciar materialización, jamás reactivamos el hold a "active".
          pendingFreeRetries.set(rawIdemKey, {
            holdTokenHash,
            sessionIdHash,
            payloadHash,
            order: persistedFreeOrder,
            orderAccessToken,
          });
          await options.onOrderPaid({
            orderId: persistedFreeOrder.id,
            orderCode: persistedFreeOrder.orderCode,
            holdId: persistedFreeOrder.holdId,
            eventId: persistedFreeOrder.eventId,
            organizationId: persistedFreeOrder.organizationId,
            gateway: "free",
            externalTxId: `free:${orderId}`,
            buyerTotalCents: ZERO_CENTS,
            applicationFeeCents: ZERO_CENTS,
            organizerNetCents: ZERO_CENTS,
            rpCode: persistedFreeOrder.rpCode,
            buyerUserId: resolvedFreeBuyerUserId,
            buyerEmail: persistedFreeOrder.buyerEmail,
            buyerName: persistedFreeOrder.buyerName,
            paidAt: nowIso,
          }, c.env);
          pendingFreeRetries.delete(rawIdemKey);
        }

        const responseBody: CheckoutSessionResponseDto = {
          orderId: freeOrder.id,
          orderCode: freeOrder.orderCode,
          orderAccessToken,
          holdId: freeOrder.holdId,
          eventId: freeOrder.eventId,
          organizationId: freeOrder.organizationId,
          status: "paid",
          gateway: "free",
          paymentMethod: "free",
          currency: "MXN",
          rpCode: freeOrder.rpCode,
          freeFulfilled: true,
          breakdown: serializedBreakdown,
          createdAt: nowIso,
          expiresAt: null,
        };

        storeIdempotencyRecord(
          rawIdemKey,
          {
            holdTokenHash,
            sessionIdHash,
            payloadHash,
            responseBody,
            expiresAtMs: nowMs + IDEMPOTENCY_TTL_MS,
          },
          nowMs,
        );
        finalOutcome = { ok: true, responseBody };

        emitCheckoutAuditLog({
          event: "checkout.free_order.confirmed",
          outcome: "allow",
          orderId: freeOrder.id,
          holdId: hold.holdId,
          organizationId: org.id,
          gateway: "free",
          paymentMethod: "free",
          requestId,
          timestamp: nowIso,
        });

        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(responseBody, 201);
      }

      // 1.12 Orden pagada: validar pasarela específica conectada y habilitada
      const gatewayIdempotencyKey = `order:${orderId}:attempt:1`;

      if (isStripeMethod(reqData.paymentMethod)) {
        const stripeAccount = accounts.find(
          (a) => a.organizationId === org.id && a.provider === "stripe_connect",
        );

        if (
          !stripeAccount ||
          !stripeAccount.chargesEnabled ||
          !stripeAccount.payoutsEnabled ||
          (reqData.paymentMethod === "spei" && !stripeAccount.speiEnabled)
        ) {
          const details = {
            required_provider: "stripe_connect",
            payment_method: reqData.paymentMethod,
            spei_required: reqData.paymentMethod === "spei",
          };
          finalOutcome = failOutcome(
            403,
            "TIER_PAYMENTS_LOCKED",
            "La organización no tiene Stripe Connect habilitado para este método de pago.",
            false,
            details,
          );
          return checkoutErrorResponse(
            c,
            403,
            "TIER_PAYMENTS_LOCKED",
            "La organización no tiene Stripe Connect habilitado para este método de pago.",
            false,
            details,
          );
        }

        const stripeSecretKey =
          options.stripeSecretKeyOverride ?? readOptionalEnvValue(c.env, "STRIPE_SECRET_KEY") ?? "";

        // AUD2-04: Para SPEI, extender el hold en DO al TTL solicitado o acotar expiresAt al TTL del hold activo
        let effectiveSpeiExpSeconds = reqData.speiExpirationSeconds ?? DEFAULT_SPEI_EXPIRATION_SECONDS;
        if (reqData.paymentMethod === "spei") {
          const remainingHoldSeconds = Math.max(60, Math.floor((hold.expiresAtMs - nowMs) / 1_000));
          if (effectiveSpeiExpSeconds > remainingHoldSeconds) {
            if (options.extendHold) {
              const ext = await options.extendHold(hold.holdId, effectiveSpeiExpSeconds, c.env);
              if (ext.extended) {
                hold.expiresAtMs = ext.expiresAtMs ?? nowMs + effectiveSpeiExpSeconds * 1_000;
              } else {
                effectiveSpeiExpSeconds = remainingHoldSeconds;
              }
            } else {
              effectiveSpeiExpSeconds = remainingHoldSeconds;
            }
          }
        }

        let piResult;
        try {
          piResult = await createStripePaymentIntent({
            secretKey: stripeSecretKey,
            stripeAccountId: stripeAccount.externalAccountId,
            paymentMethod: reqData.paymentMethod,
            amountCents: breakdown.buyerTotalCents,
            applicationFeeCents: breakdown.applicationFeeCents,
            idempotencyKey: gatewayIdempotencyKey,
            orderId,
            orderCode: hold.orderCode,
            eventId: hold.eventId,
            organizationId: org.id,
            buyerEmail: normalizedEmail,
            description: `${hold.eventTitle} · Orden ${hold.orderCode}`,
            speiExpirationSeconds:
              reqData.paymentMethod === "spei" ? effectiveSpeiExpSeconds : undefined,
            requestId,
            fetchImpl: options.stripeFetchImpl,
            timeoutMs: options.timeoutMs,
            nowMs,
          });
        } catch (err) {
          if (err instanceof StripeAdapterError) {
            finalOutcome = failOutcome(err.httpStatus, err.code, err.message, err.retryable);
            return checkoutErrorResponse(c, err.httpStatus, err.code, err.message, err.retryable);
          }
          throw err;
        }

        const orderStatus: CheckoutOrderStatus =
          reqData.paymentMethod === "spei" ? "pending_spei" : "pending_payment";
        const rawSpeiExpMs = piResult.spei?.expiresAt
          ? Date.parse(piResult.spei.expiresAt)
          : nowMs + effectiveSpeiExpSeconds * 1_000;
        const cappedSpeiExpMs = Math.min(
          Number.isFinite(rawSpeiExpMs) ? rawSpeiExpMs : nowMs + effectiveSpeiExpSeconds * 1_000,
          hold.expiresAtMs,
        );
        const cappedSpeiInstructions = piResult.spei
          ? {
              ...piResult.spei,
              expiresAt: new Date(cappedSpeiExpMs).toISOString(),
            }
          : undefined;
        const orderExpiresAt =
          reqData.paymentMethod === "spei"
            ? new Date(cappedSpeiExpMs).toISOString()
            : new Date(hold.expiresAtMs).toISOString();

        const createdOrder: CheckoutOrderRecord = {
          id: orderId,
          orderCode: hold.orderCode,
          holdId: hold.holdId,
          eventId: hold.eventId,
          eventSlug: hold.eventSlug,
          organizationId: org.id,
          buyerUserId,
          buyerEmail: normalizedEmail,
          buyerName: reqData.buyerName,
          buyerPhoneE164: reqData.buyerPhoneE164 ?? null,
          marketingOptIn: reqData.marketingOptIn ?? false,
          rpCode: effectiveRpCode,
          sessionIdHash,
          orderAccessTokenHash,
          status: orderStatus,
          gateway: "stripe_connect",
          paymentMethod: reqData.paymentMethod,
          gatewayIntentId: piResult.paymentIntentId,
          currency: "MXN",
          buyerTotalCents: breakdown.buyerTotalCents,
          applicationFeeCents: breakdown.applicationFeeCents,
          organizerNetCents: breakdown.organizerNetCents,
          breakdown: serializedBreakdown,
          ...(cappedSpeiInstructions ? { spei: cappedSpeiInstructions } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          paidAt: null,
          expiresAt: orderExpiresAt,
          externalPaymentTxId: null,
        };

        const orderCreatedRes = await options.onOrderCreated?.({
          order: createdOrder,
          holdItems: hold.items,
          env: c.env,
        });
        const persistedOrder: CheckoutOrderRecord =
          orderCreatedRes?.buyerUserId && orderCreatedRes.buyerUserId !== createdOrder.buyerUserId
            ? { ...createdOrder, buyerUserId: orderCreatedRes.buyerUserId }
            : createdOrder;

        store.createOrder(persistedOrder);
        store.markHoldStatus(hold.holdId, "converted", orderId);
        holdCommittedOrMaterializing = true;

        const responseBody: CheckoutSessionResponseDto = {
          orderId: createdOrder.id,
          orderCode: createdOrder.orderCode,
          orderAccessToken,
          holdId: createdOrder.holdId,
          eventId: createdOrder.eventId,
          organizationId: createdOrder.organizationId,
          status: createdOrder.status,
          gateway: "stripe_connect",
          paymentMethod: reqData.paymentMethod,
          currency: "MXN",
          rpCode: createdOrder.rpCode,
          ...(piResult.clientSecret ? { clientSecret: piResult.clientSecret } : {}),
          providerPaymentId: piResult.paymentIntentId,
          ...(cappedSpeiInstructions ? { spei: cappedSpeiInstructions } : {}),
          freeFulfilled: false,
          breakdown: serializedBreakdown,
          createdAt: nowIso,
          expiresAt: orderExpiresAt,
        };

        storeIdempotencyRecord(
          rawIdemKey,
          {
            holdTokenHash,
            sessionIdHash,
            payloadHash,
            responseBody,
            expiresAtMs: nowMs + IDEMPOTENCY_TTL_MS,
          },
          nowMs,
        );
        finalOutcome = { ok: true, responseBody };

        emitCheckoutAuditLog({
          event: "checkout.session.created",
          outcome: "allow",
          orderId: createdOrder.id,
          holdId: hold.holdId,
          organizationId: org.id,
          gateway: "stripe_connect",
          paymentMethod: reqData.paymentMethod,
          requestId,
          timestamp: nowIso,
        });

        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(responseBody, 201);
      }

      if (reqData.paymentMethod === "mercadopago") {
        const mpAccount = accounts.find(
          (a) => a.organizationId === org.id && a.provider === "mercadopago",
        );

        if (
          !mpAccount ||
          !mpAccount.chargesEnabled ||
          !mpAccount.payoutsEnabled ||
          !mpAccount.oauthTokensEnc
        ) {
          const details = {
            required_provider: "mercadopago",
            payment_method: "mercadopago",
          };
          finalOutcome = failOutcome(
            403,
            "TIER_PAYMENTS_LOCKED",
            "La organización no tiene Mercado Pago OAuth conectado y habilitado.",
            false,
            details,
          );
          return checkoutErrorResponse(
            c,
            403,
            "TIER_PAYMENTS_LOCKED",
            "La organización no tiene Mercado Pago OAuth conectado y habilitado.",
            false,
            details,
          );
        }

        const encryptionKey =
          options.oauthEncryptionKeyOverride ??
          readOptionalEnvValue(c.env, "OAUTH_TOKEN_ENCRYPTION_KEY") ??
          "";
        const mpMode: MercadoPagoCheckoutMode = reqData.mpMode ?? "preference";

        let mpResult;
        try {
          mpResult = await createMercadoPagoSplitCheckout({
            organizationId: org.id,
            oauthTokensEnc: mpAccount.oauthTokensEnc,
            encryptionMasterKey: encryptionKey,
            orderId,
            orderCode: hold.orderCode,
            eventId: hold.eventId,
            eventTitle: hold.eventTitle,
            buyerTotalCents: breakdown.buyerTotalCents,
            applicationFeeCents: breakdown.applicationFeeCents,
            buyerEmail: normalizedEmail,
            buyerName: reqData.buyerName,
            idempotencyKey: gatewayIdempotencyKey,
            mode: mpMode,
            notificationUrl: options.mpNotificationUrl,
            requestId,
            fetchImpl: options.mpFetchImpl,
            timeoutMs: options.timeoutMs,
            nowMs,
          });
        } catch (err) {
          if (err instanceof MercadoPagoAdapterError) {
            finalOutcome = failOutcome(err.httpStatus, err.code, err.message, err.retryable);
            return checkoutErrorResponse(c, err.httpStatus, err.code, err.message, err.retryable);
          }
          throw err;
        }

        const orderExpiresAt = new Date(hold.expiresAtMs).toISOString();
        const createdOrder: CheckoutOrderRecord = {
          id: orderId,
          orderCode: hold.orderCode,
          holdId: hold.holdId,
          eventId: hold.eventId,
          eventSlug: hold.eventSlug,
          organizationId: org.id,
          buyerUserId,
          buyerEmail: normalizedEmail,
          buyerName: reqData.buyerName,
          buyerPhoneE164: reqData.buyerPhoneE164 ?? null,
          marketingOptIn: reqData.marketingOptIn ?? false,
          rpCode: effectiveRpCode,
          sessionIdHash,
          orderAccessTokenHash,
          status: "pending_payment",
          gateway: "mercadopago",
          paymentMethod: "mercadopago",
          gatewayIntentId: mpResult.providerId,
          expectedCollectorId: mpAccount.externalAccountId,
          currency: "MXN",
          buyerTotalCents: breakdown.buyerTotalCents,
          applicationFeeCents: breakdown.applicationFeeCents,
          organizerNetCents: breakdown.organizerNetCents,
          breakdown: serializedBreakdown,
          ...(mpResult.preferenceId ? { mpPreferenceId: mpResult.preferenceId } : {}),
          ...(mpResult.initPoint ? { mpInitPoint: mpResult.initPoint } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          paidAt: null,
          expiresAt: orderExpiresAt,
          externalPaymentTxId: null,
        };

        const orderCreatedRes = await options.onOrderCreated?.({
          order: createdOrder,
          holdItems: hold.items,
          env: c.env,
        });
        const persistedOrder: CheckoutOrderRecord =
          orderCreatedRes?.buyerUserId && orderCreatedRes.buyerUserId !== createdOrder.buyerUserId
            ? { ...createdOrder, buyerUserId: orderCreatedRes.buyerUserId }
            : createdOrder;

        store.createOrder(persistedOrder);
        store.markHoldStatus(hold.holdId, "converted", orderId);
        holdCommittedOrMaterializing = true;

        const responseBody: CheckoutSessionResponseDto = {
          orderId: createdOrder.id,
          orderCode: createdOrder.orderCode,
          orderAccessToken,
          holdId: createdOrder.holdId,
          eventId: createdOrder.eventId,
          organizationId: createdOrder.organizationId,
          status: "pending_payment",
          gateway: "mercadopago",
          paymentMethod: "mercadopago",
          currency: "MXN",
          rpCode: createdOrder.rpCode,
          providerPaymentId: mpResult.providerId,
          ...(mpResult.preferenceId ? { mpPreferenceId: mpResult.preferenceId } : {}),
          ...(mpResult.initPoint ? { mpInitPoint: mpResult.initPoint } : {}),
          freeFulfilled: false,
          breakdown: serializedBreakdown,
          createdAt: nowIso,
          expiresAt: orderExpiresAt,
        };

        storeIdempotencyRecord(
          rawIdemKey,
          {
            holdTokenHash,
            sessionIdHash,
            payloadHash,
            responseBody,
            expiresAtMs: nowMs + IDEMPOTENCY_TTL_MS,
          },
          nowMs,
        );
        finalOutcome = { ok: true, responseBody };

        emitCheckoutAuditLog({
          event: "checkout.session.created",
          outcome: "allow",
          orderId: createdOrder.id,
          holdId: hold.holdId,
          organizationId: org.id,
          gateway: "mercadopago",
          paymentMethod: "mercadopago",
          requestId,
          timestamp: nowIso,
        });

        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(responseBody, 201);
      }

      // Fallback defensivo: `free` con monto > 0 ya fue rechazado por `calculateOrderBreakdown`
      finalOutcome = failOutcome(
        422,
        "INVALID_PAYMENT_METHOD_FOR_AMOUNT",
        "Método de pago incompatible con el monto de la orden.",
        false,
      );
      return checkoutErrorResponse(
        c,
        422,
        "INVALID_PAYMENT_METHOD_FOR_AMOUNT",
        "Método de pago incompatible con el monto de la orden.",
        false,
      );
    } catch {
      finalOutcome = failOutcome(
        500,
        "INTERNAL_ERROR",
        "Error interno al procesar la sesión de checkout.",
        true,
      );
      return checkoutErrorResponse(
        c,
        500,
        "INTERNAL_ERROR",
        "Error interno al procesar la sesión de checkout.",
        true,
      );
    } finally {
      if (acquiredHoldLockId) {
        if (
          !holdCommittedOrMaterializing &&
          store.getHold(acquiredHoldLockId)?.status === "converting"
        ) {
          store.markHoldStatus(acquiredHoldLockId, "active");
        }
        inFlightHoldIds.delete(acquiredHoldLockId);
      }
      inFlightIdempotency.delete(rawIdemKey);
      resolveInFlight(finalOutcome);
    }
  });

  // 2. GET /orders/:orderId — Consulta estado, breakdown cent-exact e instrucciones SPEI (AUD1-08 anti-enumeración)
  router.get("/orders/:orderId", async (c) => {
    const requestId = resolveRequestId(c);
    const orderId = c.req.param("orderId")?.trim() ?? "";
    if (!isValidUuid(orderId)) {
      return checkoutErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Identificador orderId inválido.",
        false,
      );
    }

    const order = store.getOrderById(orderId);
    const providedOrderToken = extractOrderToken(c);

    let authorized = false;
    if (order && providedOrderToken) {
      const providedTokenHash = await sha256Bytes(`order-token:v1:${providedOrderToken}`);
      authorized = timingSafeEqualFixedBytes(providedTokenHash, order.orderAccessTokenHash);
    }

    if (!authorized && order && order.buyerUserId && options.authService) {
      const auth = await options.authService.authenticateRequest(c.req.raw, c.env);
      if (auth.authenticated && auth.user.id === order.buyerUserId) {
        authorized = true;
      }
    }

    // AUD1-08: Respuesta uniforme 404 ORDER_NOT_FOUND cuando la orden no existe o el token/sesión no autoriza
    // (elimina oráculo de existencia 403 vs 404 y prohíbe polling únicamente con X-Session-Id).
    if (!order || !authorized) {
      return checkoutErrorResponse(c, 404, "ORDER_NOT_FOUND", "Orden no encontrada.", false);
    }

    c.header("X-Request-Id", requestId);
    c.header("Cache-Control", "private, no-store");
    return c.json(toOrderDetailDto(order), 200);
  });

  return router;
}
