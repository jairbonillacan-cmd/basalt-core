/**
 * F3-001 (🔴 Tier Rojo) — `CashlessCloseoutWorkflow` durable e idempotente (PRD RF-13, ADR-007, ADR-009).
 *
 * Cumple Compliance CNBV/Ley Fintech (circuito cerrado de evento único — liquidación a `$0.00` en 48h)
 * y 100% Rules of Workflows:
 * - Pre-validación estricta `validateCashlessCloseoutParams` antes de reservar `closeout-${eventId}` (anti-poisoning).
 * - Paso 1 (`validate-closeout-params`): UUIDs, montos enteros `Cents` BIGINT `>= 0`, bloqueo de bypass en producción.
 * - Paso 2 (`freeze-event-cashless`): Congela nuevas recargas/débitos vía `REALTIME_SVC` (o store/snapshot),
 *   fija instantánea autoritativa y calcula deterministamente la ventana de espera de 48h.
 * - Paso 3 (`wait-48h-dispute-window`): `step.sleep("wait-48h-dispute-window", "48 hours")` (`$0` CPU en espera)
 *   cuando aún no transcurren 48h desde `eventEndedAtIso`.
 * - Paso 4 (`process-auto-refunds`): Reembolso idempotente (`idempotencyKey = "closeout-refund:${eventId}:${ticketId}"`)
 *   para cada cartera con `balanceCents > 0` y no revocada por fraude vía Stripe Connect / Mercado Pago
 *   (`AbortSignal.timeout(8_000)`, fail-closed sin credenciales, cero doble reembolso ante fallos parciales o replays).
 * - Paso 5 (`emit-closeout-audit-summary`): Resumen JSON serializable y log estructurado sin PII ni secretos.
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
  generateUuidV7,
  isValidUuid,
  toSafeNumber,
  type Cents,
} from "@eventos/ticketing-domain";

const STRIPE_REFUNDS_URL = "https://api.stripe.com/v1/refunds";
const MERCADOPAGO_PAYMENTS_BASE_URL = "https://api.mercadopago.com/v1/payments";
const DEFAULT_CLOSEOUT_GRACE_HOURS = 48;
const MAX_CLOSEOUT_GRACE_HOURS = 720;
const MIN_PRODUCTION_GRACE_HOURS = 48;
const MAX_CUSTOM_GRACE_SECONDS = 172_800;
const DEFAULT_GATEWAY_TIMEOUT_MS = 8_000;
const MIN_GATEWAY_TIMEOUT_MS = 50;
const MAX_GATEWAY_TIMEOUT_MS = 8_000;
const MAX_WALLETS_PER_CLOSEOUT = 10_000;
const MAX_WALLETS_PER_REFUND_BATCH = 20;
const MAX_WALLET_BALANCE_CENTS = 50_000_000;
const MAX_IN_MEMORY_CLOSEOUT_ENTRIES = 5_000;

const CONTROL_CHAR_RE = /[\r\n\0]/;
const STRIPE_PAYMENT_ID_RE = /^(?:pi|ch|py)_[A-Za-z0-9_]{6,128}$/;
const STRIPE_ACCOUNT_ID_RE = /^acct_[A-Za-z0-9_]{6,64}$/;
const MP_PAYMENT_ID_RE = /^[0-9]{1,32}$/;

export type CashlessRefundProvider = "stripe_connect" | "mercadopago" | "spei_manual";
type StripeRefundChargeMode = "destination" | "direct";

const VALID_PROVIDERS = new Set<CashlessRefundProvider>([
  "stripe_connect",
  "mercadopago",
  "spei_manual",
]);

const VALID_STRIPE_CHARGE_MODES = new Set<StripeRefundChargeMode>(["destination", "direct"]);

export interface CashlessCloseoutWalletInput {
  readonly ticketId: string;
  readonly balanceCents: number;
  readonly revoked?: boolean | undefined;
  readonly provider: CashlessRefundProvider;
  readonly externalPaymentId?: string | undefined;
  readonly stripeAccountId?: string | undefined;
  readonly chargeMode?: StripeRefundChargeMode | undefined;
}

export interface CashlessCloseoutParams {
  readonly eventId: string;
  readonly organizationId?: string | undefined;
  readonly initiatedBy: string;
  readonly eventEndedAtIso?: string | undefined;
  readonly closeoutGraceHours?: number | undefined;
  readonly graceSeconds?: number | undefined;
  readonly skipGraceSleepForTest?: boolean | undefined;
  readonly wallets?: readonly CashlessCloseoutWalletInput[] | undefined;
}

export interface ValidatedCashlessCloseoutWallet {
  readonly ticketId: string;
  readonly balanceCents: number;
  readonly revoked: boolean;
  readonly provider: CashlessRefundProvider;
  readonly externalPaymentId: string | null;
  readonly stripeAccountId: string | null;
  readonly chargeMode: StripeRefundChargeMode;
}

export interface ValidatedCashlessCloseoutParams {
  readonly eventId: string;
  readonly organizationId: string | null;
  readonly initiatedBy: string;
  readonly eventEndedAtIso: string | null;
  readonly eventEndedAtMs: number | null;
  readonly closeoutGraceHours: number;
  readonly graceSeconds: number | null;
  readonly skipGraceSleepForTest: boolean;
  readonly wallets: readonly ValidatedCashlessCloseoutWallet[];
}

export interface CashlessCloseoutEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly STRIPE_SECRET_KEY?: string | undefined;
  readonly MERCADOPAGO_ACCESS_TOKEN?: string | undefined;
  readonly REALTIME_SVC?: CashlessRealtimeCloseoutClient | CashlessRealtimeRpcBinding | undefined;
  readonly REALTIME?: CashlessRealtimeCloseoutClient | CashlessRealtimeRpcBinding | undefined;
}

export interface CashlessRealtimeWalletSnapshotItem {
  readonly ticketId: string;
  readonly balanceCents: number;
  readonly revoked: boolean;
  readonly eligibleForAutoRefund: boolean;
}

export interface CashlessRealtimeCloseoutClient {
  freezeEventForCloseout(eventId: string): Promise<{
    readonly frozen: true;
    readonly frozenAtMs: number;
  }>;
  exportCloseoutSnapshot(eventId: string): Promise<{
    readonly eventFrozen: boolean;
    readonly invariantM4Ok?: boolean | undefined;
    readonly wallets: readonly CashlessRealtimeWalletSnapshotItem[];
  }>;
  settleCloseoutRefund(
    eventId: string,
    ticketId: string,
    refundCents: number,
    idempotencyKey: string,
  ): Promise<{ readonly ok: boolean; readonly newBalanceCents: number }>;
}

/**
 * Superficie RPC prefijada `cashless*` expuesta por `RealtimeEngineEntrypoint` (`apps/realtime-engine`).
 */
export interface CashlessRealtimeRpcBinding {
  cashlessFreezeEventForCloseout(eventId: string): Promise<{
    readonly frozen: true;
    readonly frozenAtMs: number;
  }>;
  cashlessExportCloseoutSnapshot(eventId: string): Promise<{
    readonly eventFrozen: boolean;
    readonly invariantM4Ok?: boolean | undefined;
    readonly wallets: readonly CashlessRealtimeWalletSnapshotItem[];
  }>;
  cashlessSettleCloseoutRefund(
    eventId: string,
    ticketId: string,
    refundCents: number,
    idempotencyKey: string,
  ): Promise<{ readonly ok: boolean; readonly newBalanceCents: number }>;
}

export interface CashlessGatewayRefundRequest {
  readonly eventId: string;
  readonly organizationId: string | null;
  readonly ticketId: string;
  readonly provider: CashlessRefundProvider;
  readonly externalPaymentId: string | null;
  readonly stripeAccountId: string | null;
  readonly chargeMode: StripeRefundChargeMode;
  readonly amountCents: Cents;
  readonly idempotencyKey: string;
}

export interface CashlessGatewayRefundResponse {
  readonly gatewayRefundId: string | null;
  readonly gatewayStatus: "succeeded" | "pending" | "manual_claim_queued";
}

export type CashlessGatewayRefundAdapter = (
  request: CashlessGatewayRefundRequest,
) => Promise<CashlessGatewayRefundResponse>;

export type CashlessCloseoutFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface CashlessCloseoutStepRunner {
  do<T extends Rpc.Serializable<T>>(
    name: string,
    config: WorkflowStepConfig,
    callback: () => Promise<T>,
  ): Promise<T>;
  sleep(name: string, duration: WorkflowSleepDuration): Promise<void>;
}

export interface CashlessWalletRefundRecord {
  readonly ticketId: string;
  readonly amountCents: number;
  readonly provider: CashlessRefundProvider;
  readonly idempotencyKey: string;
  readonly gatewayRefundId: string | null;
  readonly gatewayStatus: "succeeded" | "pending" | "manual_claim_queued";
  readonly settledInDo: boolean;
  readonly deduplicated: boolean;
  readonly refundedAtIso: string;
}

export interface CashlessWalletRefundFailure {
  readonly ticketId: string;
  readonly amountCents: number;
  readonly provider: CashlessRefundProvider;
  readonly idempotencyKey: string;
  readonly errorCode: string;
  readonly retryable: boolean;
}

export interface CashlessCloseoutAuditRecord {
  readonly auditId: string;
  readonly eventId: string;
  readonly organizationId: string | null;
  readonly initiatedBy: string;
  readonly status: "completed" | "completed_with_failures";
  readonly totalRefundedCents: number;
  readonly refundedWalletsCount: number;
  readonly skippedZeroBalanceCount: number;
  readonly skippedRevokedFraudCount: number;
  readonly failedWalletsCount: number;
  readonly occurredAtIso: string;
}

export interface CashlessCloseoutResult {
  readonly eventId: string;
  readonly organizationId: string | null;
  readonly initiatedBy: string;
  readonly status: "completed" | "completed_with_failures";
  readonly graceWindowWaited: boolean;
  readonly graceWindowDuration: string | null;
  readonly totalRefundedCents: number;
  readonly refundedWalletsCount: number;
  readonly skippedZeroBalanceCount: number;
  readonly skippedRevokedFraudCount: number;
  readonly failedWalletsCount: number;
  readonly refundedWallets: readonly CashlessWalletRefundRecord[];
  readonly failedRefunds: readonly CashlessWalletRefundFailure[];
  readonly auditId: string;
  readonly completedAtIso: string;
}

export interface CashlessCloseoutStateStore {
  freezeEvent(eventId: string, frozenAtMs: number): { readonly frozenAtMs: number; readonly alreadyFrozen: boolean };
  isEventFrozen(eventId: string): boolean;
  getWalletRefund(idempotencyKey: string): CashlessWalletRefundRecord | null;
  saveWalletRefund(idempotencyKey: string, record: CashlessWalletRefundRecord): CashlessWalletRefundRecord;
  markWalletRefundSettledInDo(idempotencyKey: string): CashlessWalletRefundRecord | null;
  getAuditByEventId(eventId: string): CashlessCloseoutAuditRecord | null;
  saveAudit(record: CashlessCloseoutAuditRecord): CashlessCloseoutAuditRecord;
}

export interface ExecuteCashlessCloseoutDeps {
  readonly stateStore?: CashlessCloseoutStateStore | undefined;
  readonly realtimeClient?: CashlessRealtimeCloseoutClient | CashlessRealtimeRpcBinding | undefined;
  readonly gatewayRefundAdapter?: CashlessGatewayRefundAdapter | undefined;
  readonly fetchImpl?: CashlessCloseoutFetchLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
}

interface ValidateStepOutput {
  readonly validated: ValidatedCashlessCloseoutParams;
  readonly environment: string;
  readonly startedAtMs: number;
}

interface FreezeStepOutput {
  readonly eventId: string;
  readonly frozenAtMs: number;
  readonly sleepDuration: WorkflowSleepDuration | null;
  readonly sleepReason:
    | "full_dispute_window"
    | "remaining_dispute_window"
    | "custom_grace_seconds"
    | "grace_window_already_elapsed"
    | "skipped_for_test";
  readonly wallets: readonly ValidatedCashlessCloseoutWallet[];
}

interface ProcessRefundsStepOutput {
  readonly totalRefundedCents: number;
  readonly refundedWallets: readonly CashlessWalletRefundRecord[];
  readonly failedRefunds: readonly CashlessWalletRefundFailure[];
  readonly skippedZeroBalanceCount: number;
  readonly skippedRevokedFraudCount: number;
}

const VALIDATE_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 2, delay: "1 second", backoff: "constant" },
  timeout: "10 seconds",
};

const FREEZE_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 4, delay: "2 seconds", backoff: "exponential" },
  timeout: "15 seconds",
};

const REFUNDS_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 5, delay: "5 seconds", backoff: "exponential" },
  timeout: "60 seconds",
};

const AUDIT_STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
  timeout: "15 seconds",
};

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (!map.has(key) && map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

export function createInMemoryCashlessCloseoutStore(): CashlessCloseoutStateStore {
  const frozenEvents = new Map<string, number>();
  const refundsByKey = new Map<string, CashlessWalletRefundRecord>();
  const auditsByEventId = new Map<string, CashlessCloseoutAuditRecord>();

  return {
    freezeEvent(eventId, frozenAtMs) {
      const existing = frozenEvents.get(eventId);
      if (existing !== undefined) {
        return { frozenAtMs: existing, alreadyFrozen: true };
      }
      setBoundedMapEntry(frozenEvents, eventId, frozenAtMs, MAX_IN_MEMORY_CLOSEOUT_ENTRIES);
      return { frozenAtMs, alreadyFrozen: false };
    },
    isEventFrozen(eventId) {
      return frozenEvents.has(eventId);
    },
    getWalletRefund(idempotencyKey) {
      return refundsByKey.get(idempotencyKey) ?? null;
    },
    saveWalletRefund(idempotencyKey, record) {
      const existing = refundsByKey.get(idempotencyKey);
      if (existing) return existing;
      setBoundedMapEntry(refundsByKey, idempotencyKey, record, MAX_IN_MEMORY_CLOSEOUT_ENTRIES);
      return record;
    },
    markWalletRefundSettledInDo(idempotencyKey) {
      const existing = refundsByKey.get(idempotencyKey);
      if (!existing) return null;
      if (existing.settledInDo) return existing;
      const updated: CashlessWalletRefundRecord = {
        ...existing,
        settledInDo: true,
      };
      refundsByKey.set(idempotencyKey, updated);
      return updated;
    },
    getAuditByEventId(eventId) {
      return auditsByEventId.get(eventId) ?? null;
    },
    saveAudit(record) {
      const existing = auditsByEventId.get(record.eventId);
      if (existing && existing.status === "completed") return existing;
      setBoundedMapEntry(auditsByEventId, record.eventId, record, MAX_IN_MEMORY_CLOSEOUT_ENTRIES);
      return record;
    },
  };
}

const DEFAULT_CLOSEOUT_STORE = createInMemoryCashlessCloseoutStore();

function readEnvString(env: CashlessCloseoutEnv | Env, key: keyof CashlessCloseoutEnv): string | undefined {
  const value: unknown = Reflect.get(env, key);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function adaptRealtimeCandidate(candidate: unknown): CashlessRealtimeCloseoutClient | null {
  if (!candidate || typeof candidate !== "object") return null;

  // 1. Firma RPC prefijada `cashless*` de `RealtimeEngineEntrypoint` (Service Binding REALTIME_SVC / REALTIME)
  if (
    typeof Reflect.get(candidate, "cashlessFreezeEventForCloseout") === "function" &&
    typeof Reflect.get(candidate, "cashlessExportCloseoutSnapshot") === "function" &&
    typeof Reflect.get(candidate, "cashlessSettleCloseoutRefund") === "function"
  ) {
    const rpc = candidate as CashlessRealtimeRpcBinding;
    return {
      freezeEventForCloseout: (eventId) => rpc.cashlessFreezeEventForCloseout(eventId),
      exportCloseoutSnapshot: (eventId) => rpc.cashlessExportCloseoutSnapshot(eventId),
      settleCloseoutRefund: (eventId, ticketId, refundCents, idempotencyKey) =>
        rpc.cashlessSettleCloseoutRefund(eventId, ticketId, refundCents, idempotencyKey),
    };
  }

  // 2. Firma directa `CashlessRealtimeCloseoutClient`
  if (
    typeof Reflect.get(candidate, "freezeEventForCloseout") === "function" &&
    typeof Reflect.get(candidate, "exportCloseoutSnapshot") === "function" &&
    typeof Reflect.get(candidate, "settleCloseoutRefund") === "function"
  ) {
    return candidate as CashlessRealtimeCloseoutClient;
  }

  return null;
}

function resolveRealtimeClient(
  env: CashlessCloseoutEnv | Env,
  explicit?: CashlessRealtimeCloseoutClient | CashlessRealtimeRpcBinding,
): CashlessRealtimeCloseoutClient | null {
  if (explicit) {
    return adaptRealtimeCandidate(explicit);
  }
  const candidate: unknown = Reflect.get(env, "REALTIME_SVC") ?? Reflect.get(env, "REALTIME");
  return adaptRealtimeCandidate(candidate);
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_GATEWAY_TIMEOUT_MS;
  }
  return Math.max(MIN_GATEWAY_TIMEOUT_MS, Math.min(MAX_GATEWAY_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

/**
 * Serialización decimal exacta desde `Cents` BIGINT (`"150.00"`), cero float IEEE-754 (ADR-005).
 */
function centsToExactDecimalJsonNumber(amount: Cents): string {
  const whole = amount / 100n;
  const frac = (amount % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}`;
}

function emitCloseoutLog(
  level: "info" | "warn",
  payload: {
    readonly event: string;
    readonly eventId: string;
    readonly organizationId?: string | null | undefined;
    readonly initiatedBy?: string | undefined;
    readonly status?: string | undefined;
    readonly totalRefundedCents?: number | undefined;
    readonly refundedWalletsCount?: number | undefined;
    readonly skippedZeroBalanceCount?: number | undefined;
    readonly skippedRevokedFraudCount?: number | undefined;
    readonly failedWalletsCount?: number | undefined;
    readonly graceWindowDuration?: string | null | undefined;
    readonly errorCode?: string | undefined;
  },
): void {
  // Cero PII cruda, cero tokens, cero secretos ni externalPaymentId en logs (ADR-010)
  const serialized = JSON.stringify({
    service: "eventos-workflows-worker",
    domain: "workflows.cashless-closeout",
    ...payload,
  });
  if (level === "warn") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}

/**
 * Pre-validación estricta ANTES de reservar el ID determinista `closeout-${eventId}` (anti-poisoning).
 */
export function validateCashlessCloseoutParams(
  input: CashlessCloseoutParams,
  options: { readonly environment?: string | undefined } = {},
): ValidatedCashlessCloseoutParams {
  if (!input || typeof input !== "object") {
    throw new NonRetryableError("INVALID_CLOSEOUT_PARAMS: Payload de closeout ausente.");
  }

  if (typeof input.eventId !== "string" || !isValidUuid(input.eventId)) {
    throw new NonRetryableError("INVALID_EVENT_ID: eventId debe ser un UUID válido.");
  }

  if (typeof input.initiatedBy !== "string" || !isValidUuid(input.initiatedBy)) {
    throw new NonRetryableError("INVALID_INITIATED_BY: initiatedBy debe ser un UUID válido.");
  }

  let organizationId: string | null = null;
  if (input.organizationId !== undefined && input.organizationId !== null) {
    if (typeof input.organizationId !== "string" || !isValidUuid(input.organizationId)) {
      throw new NonRetryableError("INVALID_ORGANIZATION_ID: organizationId debe ser un UUID válido.");
    }
    organizationId = input.organizationId;
  }

  // Fail-closed por defecto: solo "development" y "test" explícitos habilitan overrides no-prod
  const envNormalized = (options.environment ?? "production").trim().toLowerCase();
  const isNonProd = envNormalized === "development" || envNormalized === "test";
  const isProduction = !isNonProd;

  let eventEndedAtIso: string | null = null;
  let eventEndedAtMs: number | null = null;
  if (input.eventEndedAtIso !== undefined && input.eventEndedAtIso !== null) {
    if (typeof input.eventEndedAtIso !== "string" || CONTROL_CHAR_RE.test(input.eventEndedAtIso)) {
      throw new NonRetryableError("INVALID_EVENT_ENDED_AT: eventEndedAtIso inválido.");
    }
    const trimmedIso = input.eventEndedAtIso.trim();
    const parsedMs = Date.parse(trimmedIso);
    if (trimmedIso.length === 0 || Number.isNaN(parsedMs)) {
      throw new NonRetryableError("INVALID_EVENT_ENDED_AT: eventEndedAtIso no es ISO-8601 válido.");
    }
    eventEndedAtIso = new Date(parsedMs).toISOString();
    eventEndedAtMs = parsedMs;
  }

  const closeoutGraceHours =
    input.closeoutGraceHours === undefined ? DEFAULT_CLOSEOUT_GRACE_HOURS : input.closeoutGraceHours;
  if (
    typeof closeoutGraceHours !== "number" ||
    !Number.isSafeInteger(closeoutGraceHours) ||
    closeoutGraceHours < 0 ||
    closeoutGraceHours > MAX_CLOSEOUT_GRACE_HOURS
  ) {
    throw new NonRetryableError(
      `INVALID_GRACE_HOURS: closeoutGraceHours debe ser entero entre 0 y ${MAX_CLOSEOUT_GRACE_HOURS}.`,
    );
  }
  if (isProduction && closeoutGraceHours < MIN_PRODUCTION_GRACE_HOURS) {
    throw new NonRetryableError(
      "PRODUCTION_GRACE_HOURS_TOO_SHORT: En producción la ventana de disputa debe ser >= 48 horas.",
    );
  }

  let graceSeconds: number | null = null;
  if (input.graceSeconds !== undefined && input.graceSeconds !== null) {
    if (isProduction) {
      throw new NonRetryableError(
        "PRODUCTION_GRACE_OVERRIDE_FORBIDDEN: graceSeconds está prohibido en producción.",
      );
    }
    if (
      typeof input.graceSeconds !== "number" ||
      !Number.isSafeInteger(input.graceSeconds) ||
      input.graceSeconds < 1 ||
      input.graceSeconds > MAX_CUSTOM_GRACE_SECONDS
    ) {
      throw new NonRetryableError(
        `INVALID_GRACE_SECONDS: graceSeconds debe ser entero entre 1 y ${MAX_CUSTOM_GRACE_SECONDS}.`,
      );
    }
    graceSeconds = input.graceSeconds;
  }

  const skipGraceSleepForTest = Boolean(input.skipGraceSleepForTest);
  if (skipGraceSleepForTest && isProduction) {
    throw new NonRetryableError(
      "PRODUCTION_BYPASS_FORBIDDEN: skipGraceSleepForTest está prohibido en producción.",
    );
  }

  const validatedWallets: ValidatedCashlessCloseoutWallet[] = [];
  if (input.wallets !== undefined) {
    if (!Array.isArray(input.wallets) || input.wallets.length > MAX_WALLETS_PER_CLOSEOUT) {
      throw new NonRetryableError(
        `INVALID_WALLETS_LIST: wallets debe ser un arreglo de hasta ${MAX_WALLETS_PER_CLOSEOUT} carteras.`,
      );
    }

    const seenTickets = new Set<string>();
    for (const wallet of input.wallets) {
      if (!wallet || typeof wallet !== "object") {
        throw new NonRetryableError("INVALID_WALLET_ITEM: Cartera Cashless malformada.");
      }
      if (typeof wallet.ticketId !== "string" || !isValidUuid(wallet.ticketId)) {
        throw new NonRetryableError("INVALID_WALLET_TICKET_ID: ticketId de cartera debe ser UUID válido.");
      }
      if (seenTickets.has(wallet.ticketId)) {
        throw new NonRetryableError(
          `DUPLICATE_WALLET_TICKET_ID: ticketId duplicado en closeout (${wallet.ticketId}).`,
        );
      }
      seenTickets.add(wallet.ticketId);

      if (
        typeof wallet.balanceCents !== "number" ||
        !Number.isSafeInteger(wallet.balanceCents) ||
        wallet.balanceCents < 0 ||
        wallet.balanceCents > MAX_WALLET_BALANCE_CENTS
      ) {
        throw new NonRetryableError(
          `INVALID_WALLET_BALANCE: balanceCents debe ser entero >= 0 y <= ${MAX_WALLET_BALANCE_CENTS}.`,
        );
      }
      // Ratificación de dominio en Cents BIGINT
      cents(wallet.balanceCents);

      if (!VALID_PROVIDERS.has(wallet.provider)) {
        throw new NonRetryableError("INVALID_WALLET_PROVIDER: Pasarela de reembolso no soportada.");
      }

      const revoked = Boolean(wallet.revoked);
      const chargeMode: StripeRefundChargeMode = wallet.chargeMode ?? "destination";
      if (!VALID_STRIPE_CHARGE_MODES.has(chargeMode)) {
        throw new NonRetryableError(
          "INVALID_STRIPE_CHARGE_MODE: chargeMode debe ser 'destination' o 'direct'.",
        );
      }

      let externalPaymentId: string | null = null;
      if (wallet.externalPaymentId !== undefined && wallet.externalPaymentId !== null) {
        if (
          typeof wallet.externalPaymentId !== "string" ||
          CONTROL_CHAR_RE.test(wallet.externalPaymentId)
        ) {
          throw new NonRetryableError("INVALID_EXTERNAL_PAYMENT_ID: externalPaymentId inválido.");
        }
        const trimmedPay = wallet.externalPaymentId.trim();
        if (trimmedPay.length > 0) {
          externalPaymentId = trimmedPay;
        }
      }

      let stripeAccountId: string | null = null;
      if (wallet.stripeAccountId !== undefined && wallet.stripeAccountId !== null) {
        if (typeof wallet.stripeAccountId !== "string") {
          throw new NonRetryableError("INVALID_STRIPE_ACCOUNT_ID: stripeAccountId inválido.");
        }
        const trimmedAcct = wallet.stripeAccountId.trim();
        if (trimmedAcct.length > 0) {
          if (!STRIPE_ACCOUNT_ID_RE.test(trimmedAcct)) {
            throw new NonRetryableError("INVALID_STRIPE_ACCOUNT_ID: stripeAccountId inválido.");
          }
          stripeAccountId = trimmedAcct;
        }
      }

      // Validar credenciales de destino cuando la cartera es elegible para reembolso automático
      if (wallet.balanceCents > 0 && !revoked) {
        if (wallet.provider === "stripe_connect") {
          if (!externalPaymentId || !STRIPE_PAYMENT_ID_RE.test(externalPaymentId)) {
            throw new NonRetryableError(
              "INVALID_STRIPE_PAYMENT_ID: Cartera Stripe elegible requiere externalPaymentId pi_/ch_/py_.",
            );
          }
          if (chargeMode === "direct" && !stripeAccountId) {
            throw new NonRetryableError(
              "MISSING_STRIPE_ACCOUNT_ID: chargeMode='direct' requiere stripeAccountId válido.",
            );
          }
        } else if (wallet.provider === "mercadopago") {
          if (!externalPaymentId || !MP_PAYMENT_ID_RE.test(externalPaymentId)) {
            throw new NonRetryableError(
              "INVALID_MP_PAYMENT_ID: Cartera Mercado Pago elegible requiere externalPaymentId numérico.",
            );
          }
        }
      }

      validatedWallets.push({
        ticketId: wallet.ticketId,
        balanceCents: wallet.balanceCents,
        revoked,
        provider: wallet.provider,
        externalPaymentId,
        stripeAccountId,
        chargeMode,
      });
    }
  }

  return {
    eventId: input.eventId,
    organizationId,
    initiatedBy: input.initiatedBy,
    eventEndedAtIso,
    eventEndedAtMs,
    closeoutGraceHours,
    graceSeconds,
    skipGraceSleepForTest,
    wallets: validatedWallets,
  };
}

class CloseoutGatewayCallError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "CloseoutGatewayCallError";
    this.code = code;
    this.retryable = retryable;
  }
}

async function executeStripeCloseoutRefund(input: {
  readonly request: CashlessGatewayRefundRequest;
  readonly stripeSecretKey: string;
  readonly fetchImpl: CashlessCloseoutFetchLike;
  readonly timeoutMs: number;
}): Promise<CashlessGatewayRefundResponse> {
  const { request } = input;
  if (!request.externalPaymentId || !STRIPE_PAYMENT_ID_RE.test(request.externalPaymentId)) {
    throw new CloseoutGatewayCallError(
      "INVALID_STRIPE_PAYMENT_ID",
      "externalPaymentId ausente o inválido para reembolso Cashless Stripe.",
      false,
    );
  }
  const isDirectCharge = request.chargeMode === "direct";
  const form = new URLSearchParams();
  if (request.externalPaymentId.startsWith("pi_")) {
    form.set("payment_intent", request.externalPaymentId);
  } else {
    form.set("charge", request.externalPaymentId);
  }
  form.set("amount", request.amountCents.toString());
  if (!isDirectCharge) {
    form.set("reverse_transfer", "true");
  }
  form.set("reason", "requested_by_customer");
  form.set("metadata[event_id]", request.eventId);
  form.set("metadata[ticket_id]", request.ticketId);
  form.set("metadata[closeout_type]", "cashless_48h_auto_refund");

  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.stripeSecretKey}`,
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "Idempotency-Key": request.idempotencyKey,
  };
  if (isDirectCharge && request.stripeAccountId) {
    headers["Stripe-Account"] = request.stripeAccountId;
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
    throw new CloseoutGatewayCallError(
      "STRIPE_NETWORK_ERROR",
      "Fallo de red o timeout al reembolsar saldo Cashless en Stripe.",
      true,
      err,
    );
  }

  if (!response.ok) {
    const retryable = response.status === 409 || response.status === 429 || response.status >= 500;
    throw new CloseoutGatewayCallError(
      retryable ? `STRIPE_HTTP_${response.status}_RETRYABLE` : `STRIPE_HTTP_${response.status}_REJECTED`,
      `Stripe rechazó reembolso Cashless con HTTP ${response.status}.`,
      retryable,
    );
  }

  let refundId = `re_cl_${request.ticketId.replace(/-/g, "").slice(0, 16)}`;
  let gatewayStatus: "succeeded" | "pending" = "succeeded";
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    // Respuesta 2xx sin JSON detallado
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
      statusVal === "rejected"
    ) {
      throw new CloseoutGatewayCallError(
        "STRIPE_REFUND_FAILED_STATUS",
        `Stripe devolvió estado fallido '${statusVal}'.`,
        false,
      );
    }
    if (statusVal === "pending") {
      gatewayStatus = "pending";
    }
  }

  return { gatewayRefundId: refundId, gatewayStatus };
}

async function executeMercadoPagoCloseoutRefund(input: {
  readonly request: CashlessGatewayRefundRequest;
  readonly accessToken: string;
  readonly fetchImpl: CashlessCloseoutFetchLike;
  readonly timeoutMs: number;
}): Promise<CashlessGatewayRefundResponse> {
  const { request } = input;
  if (!request.externalPaymentId || !MP_PAYMENT_ID_RE.test(request.externalPaymentId)) {
    throw new CloseoutGatewayCallError(
      "INVALID_MP_PAYMENT_ID",
      "externalPaymentId ausente o inválido para reembolso Cashless Mercado Pago.",
      false,
    );
  }
  const url = `${MERCADOPAGO_PAYMENTS_BASE_URL}/${encodeURIComponent(request.externalPaymentId)}/refunds`;
  const decimalLiteral = centsToExactDecimalJsonNumber(request.amountCents);
  const bodyJson = `{"amount":${decimalLiteral}}`;

  let response: Response;
  try {
    response = await input.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Idempotency-Key": request.idempotencyKey,
      },
      body: bodyJson,
      signal: AbortSignal.timeout(input.timeoutMs),
    });
  } catch (err) {
    throw new CloseoutGatewayCallError(
      "MP_NETWORK_ERROR",
      "Fallo de red o timeout al reembolsar saldo Cashless en Mercado Pago.",
      true,
      err,
    );
  }

  if (!response.ok) {
    const retryable = response.status === 409 || response.status === 429 || response.status >= 500;
    throw new CloseoutGatewayCallError(
      retryable ? `MP_HTTP_${response.status}_RETRYABLE` : `MP_HTTP_${response.status}_REJECTED`,
      `Mercado Pago rechazó reembolso Cashless con HTTP ${response.status}.`,
      retryable,
    );
  }

  let refundId = `mp_cl_${request.ticketId.replace(/-/g, "").slice(0, 16)}`;
  let gatewayStatus: "succeeded" | "pending" = "succeeded";
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    // Respuesta 2xx sin JSON detallado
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
      statusVal === "rejected"
    ) {
      throw new CloseoutGatewayCallError(
        "MP_REFUND_FAILED_STATUS",
        `Mercado Pago devolvió estado fallido '${statusVal}'.`,
        false,
      );
    }
    if (statusVal === "in_process" || statusVal === "pending") {
      gatewayStatus = "pending";
    }
  }

  return { gatewayRefundId: refundId, gatewayStatus };
}

function computeDeterministicSleepWindow(
  validated: ValidatedCashlessCloseoutParams,
  nowMs: number,
): {
  readonly sleepDuration: WorkflowSleepDuration | null;
  readonly sleepReason: FreezeStepOutput["sleepReason"];
} {
  if (validated.skipGraceSleepForTest) {
    return { sleepDuration: null, sleepReason: "skipped_for_test" };
  }
  if (validated.graceSeconds !== null) {
    return {
      sleepDuration:
        validated.graceSeconds === 1 ? "1 second" : `${validated.graceSeconds} seconds`,
      sleepReason: "custom_grace_seconds",
    };
  }
  if (validated.closeoutGraceHours === 0) {
    return { sleepDuration: null, sleepReason: "grace_window_already_elapsed" };
  }

  const fullDurationLabel: WorkflowSleepDuration =
    validated.closeoutGraceHours === 1 ? "1 hour" : `${validated.closeoutGraceHours} hours`;

  if (validated.eventEndedAtMs === null) {
    return { sleepDuration: fullDurationLabel, sleepReason: "full_dispute_window" };
  }

  const graceDurationMs = validated.closeoutGraceHours * 3_600_000;
  const elapsedMs = nowMs - validated.eventEndedAtMs;
  if (elapsedMs >= graceDurationMs) {
    return { sleepDuration: null, sleepReason: "grace_window_already_elapsed" };
  }
  if (elapsedMs <= 0) {
    return { sleepDuration: fullDurationLabel, sleepReason: "full_dispute_window" };
  }

  const remainingSeconds = Math.max(1, Math.ceil((graceDurationMs - elapsedMs) / 1_000));
  return {
    sleepDuration: remainingSeconds === 1 ? "1 second" : `${remainingSeconds} seconds`,
    sleepReason: "remaining_dispute_window",
  };
}

/**
 * Motor durable paso-a-paso inyectable de `CashlessCloseoutWorkflow`.
 */
export async function executeCashlessCloseout(
  params: CashlessCloseoutParams,
  env: CashlessCloseoutEnv | Env,
  step: CashlessCloseoutStepRunner,
  deps: ExecuteCashlessCloseoutDeps = {},
): Promise<CashlessCloseoutResult> {
  const stateStore = deps.stateStore ?? DEFAULT_CLOSEOUT_STORE;
  const realtimeClient = resolveRealtimeClient(env, deps.realtimeClient);
  const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
  const nowFn = deps.now ?? (() => Date.now());
  const timeoutMs = clampTimeoutMs(deps.timeoutMs);

  // Paso 1 — Validación estricta (UUIDs, enteros Cents >= 0, bloqueo fail-closed de bypass)
  const validateStep = await step.do<ValidateStepOutput>(
    "validate-closeout-params",
    VALIDATE_STEP_CONFIG,
    async () => {
      const environment = readEnvString(env, "ENVIRONMENT") ?? "production";
      const validated = validateCashlessCloseoutParams(params, { environment });
      return {
        validated,
        environment,
        startedAtMs: nowFn(),
      };
    },
  );

  // Paso 2 — Congelar evento Cashless para nuevas recargas/débitos y fijar snapshot determinista
  const freezeStep = await step.do<FreezeStepOutput>(
    "freeze-event-cashless",
    FREEZE_STEP_CONFIG,
    async () => {
      const nowMs = nowFn();
      const paramWalletsByTicket = new Map<string, ValidatedCashlessCloseoutWallet>(
        validateStep.validated.wallets.map((w) => [w.ticketId, w]),
      );

      let frozenAtMs: number;
      let mergedWallets: ValidatedCashlessCloseoutWallet[];

      if (realtimeClient) {
        const frozenRes = await realtimeClient.freezeEventForCloseout(
          validateStep.validated.eventId,
        );
        frozenAtMs = frozenRes.frozenAtMs;
        const doSnapshot = await realtimeClient.exportCloseoutSnapshot(
          validateStep.validated.eventId,
        );
        if (doSnapshot.invariantM4Ok === false) {
          throw new NonRetryableError(
            `CASHLESS_M4_INVARIANT_VIOLATION: Ledger corrupto en CashlessEventDO para evento ${validateStep.validated.eventId}; closeout abortado fail-closed.`,
          );
        }
        if (!doSnapshot.eventFrozen) {
          throw new Error(
            `DO_EVENT_NOT_FROZEN: CashlessEventDO aún no confirmó estado congelado para ${validateStep.validated.eventId}.`,
          );
        }

        mergedWallets = doSnapshot.wallets.map((doWallet) => {
          const meta = paramWalletsByTicket.get(doWallet.ticketId);
          return {
            ticketId: doWallet.ticketId,
            // Saldo y revocación del DO son la fuente de verdad autoritativa
            balanceCents: doWallet.balanceCents,
            revoked: doWallet.revoked || Boolean(meta?.revoked),
            provider: meta?.provider ?? "spei_manual",
            externalPaymentId: meta?.externalPaymentId ?? null,
            stripeAccountId: meta?.stripeAccountId ?? null,
            chargeMode: meta?.chargeMode ?? "destination",
          };
        });
      } else {
        // AUD3-04: Fail-closed fuera de development/test si falta REALTIME_SVC
        const envNorm = validateStep.environment.trim().toLowerCase();
        const isDevOrTest = envNorm === "development" || envNorm === "test";
        if (!isDevOrTest) {
          throw new NonRetryableError(
            "REALTIME_BINDING_MISSING: REALTIME_SVC es obligatorio en producción para congelar y liquidar CashlessEventDO.",
          );
        }
        const freezeRes = stateStore.freezeEvent(validateStep.validated.eventId, nowMs);
        frozenAtMs = freezeRes.frozenAtMs;
        mergedWallets = [...validateStep.validated.wallets];
      }

      mergedWallets.sort((a, b) => a.ticketId.localeCompare(b.ticketId));
      const sleepPlan = computeDeterministicSleepWindow(validateStep.validated, nowMs);

      emitCloseoutLog("info", {
        event: "cashless.closeout.event_frozen",
        eventId: validateStep.validated.eventId,
        organizationId: validateStep.validated.organizationId,
        initiatedBy: validateStep.validated.initiatedBy,
        graceWindowDuration:
          sleepPlan.sleepDuration === null ? null : String(sleepPlan.sleepDuration),
        status: sleepPlan.sleepReason,
      });

      return {
        eventId: validateStep.validated.eventId,
        frozenAtMs,
        sleepDuration: sleepPlan.sleepDuration,
        sleepReason: sleepPlan.sleepReason,
        wallets: mergedWallets,
      };
    },
  );

  // Paso 3 — Ventana durable de 48h post-evento (`$0` CPU en espera)
  const graceWindowWaited = freezeStep.sleepDuration !== null;
  if (freezeStep.sleepDuration !== null) {
    await step.sleep("wait-48h-dispute-window", freezeStep.sleepDuration);
  }

  // Paso 4 — Reembolsos automáticos idempotentes particionados en bloques duraderos (<= 20 carteras por paso)
  // Cumple AUD3-05 (re-verificación live del DO tras el sleep de 48h) y AUD3-06 (chunking + retryable throw).
  let totalRefundedAllBigInt: Cents = ZERO_CENTS;
  let skippedZeroBalanceAll = 0;
  let skippedRevokedFraudAll = 0;
  const allRefundedWallets: CashlessWalletRefundRecord[] = [];
  const allFailedRefunds: CashlessWalletRefundFailure[] = [];

  const walletBatches: ValidatedCashlessCloseoutWallet[][] = [];
  for (let i = 0; i < freezeStep.wallets.length; i += MAX_WALLETS_PER_REFUND_BATCH) {
    walletBatches.push(freezeStep.wallets.slice(i, i + MAX_WALLETS_PER_REFUND_BATCH));
  }

  for (let batchIndex = 0; batchIndex < walletBatches.length; batchIndex += 1) {
    const batchWallets = walletBatches[batchIndex]!;
    const batchResult = await step.do<ProcessRefundsStepOutput>(
      `process-auto-refunds-batch-${batchIndex}`,
      REFUNDS_STEP_CONFIG,
      async () => {
        const stripeSecretKey = readEnvString(env, "STRIPE_SECRET_KEY");
        const mpAccessToken = readEnvString(env, "MERCADOPAGO_ACCESS_TOKEN");

        // AUD3-05: Re-consultar snapshot LIVE del DO tras la ventana de disputa de 48h antes de reembolsar
        let liveWalletsByTicket: Map<string, CashlessRealtimeWalletSnapshotItem> | null = null;
        if (realtimeClient) {
          const liveSnapshot = await realtimeClient.exportCloseoutSnapshot(freezeStep.eventId);
          if (liveSnapshot.invariantM4Ok === false) {
            throw new NonRetryableError(
              `CASHLESS_M4_INVARIANT_VIOLATION: Ledger corrupto en CashlessEventDO tras sleep de 48h para evento ${freezeStep.eventId}.`,
            );
          }
          if (!liveSnapshot.eventFrozen) {
            throw new Error(
              `DO_EVENT_NOT_FROZEN: CashlessEventDO no reporta estado congelado al procesar reembolsos para ${freezeStep.eventId}.`,
            );
          }
          liveWalletsByTicket = new Map<string, CashlessRealtimeWalletSnapshotItem>(
            liveSnapshot.wallets.map((w) => [w.ticketId, w]),
          );
        }

        let totalRefundedBigInt: Cents = ZERO_CENTS;
        let skippedZeroBalanceCount = 0;
        let skippedRevokedFraudCount = 0;
        const refundedWallets: CashlessWalletRefundRecord[] = [];
        const failedRefunds: CashlessWalletRefundFailure[] = [];
        const retryableFailures: CashlessWalletRefundFailure[] = [];

        for (const wallet of batchWallets) {
          const idempotencyKey = `closeout-refund:${freezeStep.eventId}:${wallet.ticketId}`;
          const liveWallet = liveWalletsByTicket?.get(wallet.ticketId);
          const effectiveRevoked = wallet.revoked || Boolean(liveWallet?.revoked);
          const effectiveBalanceCents =
            liveWallet !== undefined ? liveWallet.balanceCents : wallet.balanceCents;

          const existingRefund = stateStore.getWalletRefund(idempotencyKey);

          // AUD3-06: si el saldo LIVE en DO ya está en 0 con closeout refund registrado, omitir sin re-llamar pasarela/DO
          if (realtimeClient && liveWallet !== undefined && liveWallet.balanceCents === 0 && existingRefund) {
            const settled = stateStore.markWalletRefundSettledInDo(idempotencyKey) ?? {
              ...existingRefund,
              settledInDo: true,
            };
            totalRefundedBigInt = addCents(totalRefundedBigInt, cents(settled.amountCents));
            refundedWallets.push({
              ...settled,
              deduplicated: true,
            });
            continue;
          }

          if (effectiveRevoked) {
            skippedRevokedFraudCount += 1;
            continue;
          }
          if (effectiveBalanceCents <= 0) {
            skippedZeroBalanceCount += 1;
            continue;
          }

          // Fail-closed: si la cartera elegible requiere credenciales ausentes (sin adapter inyectado), abortar
          if (!deps.gatewayRefundAdapter) {
            if (wallet.provider === "stripe_connect" && !stripeSecretKey) {
              throw new NonRetryableError(
                "STRIPE_CONFIG_MISSING: STRIPE_SECRET_KEY ausente para auto-refund Cashless.",
              );
            }
            if (wallet.provider === "mercadopago" && !mpAccessToken) {
              throw new NonRetryableError(
                "MP_CONFIG_MISSING: MERCADOPAGO_ACCESS_TOKEN ausente para auto-refund Cashless.",
              );
            }
          }

          const amountBigInt = cents(effectiveBalanceCents);

          // Idempotencia por wallet ante reintentos/crashes parciales: jamás emitir doble reembolso en pasarela
          if (existingRefund) {
            if (realtimeClient && !existingRefund.settledInDo) {
              let settledOk = false;
              try {
                const retrySettle = await realtimeClient.settleCloseoutRefund(
                  freezeStep.eventId,
                  wallet.ticketId,
                  existingRefund.amountCents,
                  idempotencyKey,
                );
                settledOk = retrySettle.ok && retrySettle.newBalanceCents === 0;
              } catch {
                // Error transitorio al liquidar DO: se reporta abajo como retryable
              }

              if (settledOk) {
                const upgraded = stateStore.markWalletRefundSettledInDo(idempotencyKey) ?? {
                  ...existingRefund,
                  settledInDo: true,
                };
                totalRefundedBigInt = addCents(totalRefundedBigInt, cents(upgraded.amountCents));
                refundedWallets.push({
                  ...upgraded,
                  deduplicated: true,
                });
              } else {
                const failure: CashlessWalletRefundFailure = {
                  ticketId: wallet.ticketId,
                  amountCents: existingRefund.amountCents,
                  provider: wallet.provider,
                  idempotencyKey,
                  errorCode: "DO_CLOSEOUT_SETTLE_FAILED",
                  retryable: true,
                };
                failedRefunds.push(failure);
                retryableFailures.push(failure);
                emitCloseoutLog("warn", {
                  event: "cashless.closeout.do_settle_failed",
                  eventId: freezeStep.eventId,
                  organizationId: validateStep.validated.organizationId,
                  errorCode: "DO_CLOSEOUT_SETTLE_FAILED",
                });
              }
              continue;
            }

            totalRefundedBigInt = addCents(totalRefundedBigInt, cents(existingRefund.amountCents));
            refundedWallets.push({
              ...existingRefund,
              deduplicated: true,
            });
            continue;
          }

          const refundReq: CashlessGatewayRefundRequest = {
            eventId: freezeStep.eventId,
            organizationId: validateStep.validated.organizationId,
            ticketId: wallet.ticketId,
            provider: wallet.provider,
            externalPaymentId: wallet.externalPaymentId,
            stripeAccountId: wallet.stripeAccountId,
            chargeMode: wallet.chargeMode,
            amountCents: amountBigInt,
            idempotencyKey,
          };

          try {
            let gwResponse: CashlessGatewayRefundResponse;
            if (deps.gatewayRefundAdapter) {
              gwResponse = await deps.gatewayRefundAdapter(refundReq);
            } else if (wallet.provider === "stripe_connect") {
              gwResponse = await executeStripeCloseoutRefund({
                request: refundReq,
                stripeSecretKey: stripeSecretKey!,
                fetchImpl,
                timeoutMs,
              });
            } else if (wallet.provider === "mercadopago") {
              gwResponse = await executeMercadoPagoCloseoutRefund({
                request: refundReq,
                accessToken: mpAccessToken!,
                fetchImpl,
                timeoutMs,
              });
            } else {
              gwResponse = {
                gatewayRefundId: `spei_claim_${wallet.ticketId.replace(/-/g, "").slice(0, 16)}`,
                gatewayStatus: "manual_claim_queued",
              };
            }

            // Persistir confirmación de pasarela ANTES de liquidar DO (evita doble reembolso si DO falla)
            const gatewaySaved = stateStore.saveWalletRefund(idempotencyKey, {
              ticketId: wallet.ticketId,
              amountCents: effectiveBalanceCents,
              provider: wallet.provider,
              idempotencyKey,
              gatewayRefundId: gwResponse.gatewayRefundId,
              gatewayStatus: gwResponse.gatewayStatus,
              settledInDo: false,
              deduplicated: false,
              refundedAtIso: new Date(nowFn()).toISOString(),
            });

            if (realtimeClient) {
              let doSettled = false;
              try {
                const doSettle = await realtimeClient.settleCloseoutRefund(
                  freezeStep.eventId,
                  wallet.ticketId,
                  effectiveBalanceCents,
                  idempotencyKey,
                );
                doSettled = doSettle.ok && doSettle.newBalanceCents === 0;
              } catch {
                doSettled = false;
              }

              if (!doSettled) {
                const failure: CashlessWalletRefundFailure = {
                  ticketId: wallet.ticketId,
                  amountCents: effectiveBalanceCents,
                  provider: wallet.provider,
                  idempotencyKey,
                  errorCode: "DO_CLOSEOUT_SETTLE_FAILED",
                  retryable: true,
                };
                failedRefunds.push(failure);
                retryableFailures.push(failure);
                emitCloseoutLog("warn", {
                  event: "cashless.closeout.do_settle_failed",
                  eventId: freezeStep.eventId,
                  organizationId: validateStep.validated.organizationId,
                  errorCode: "DO_CLOSEOUT_SETTLE_FAILED",
                });
                continue;
              }

              const settledRecord = stateStore.markWalletRefundSettledInDo(idempotencyKey) ?? {
                ...gatewaySaved,
                settledInDo: true,
              };
              totalRefundedBigInt = addCents(totalRefundedBigInt, amountBigInt);
              refundedWallets.push(settledRecord);
            } else {
              totalRefundedBigInt = addCents(totalRefundedBigInt, amountBigInt);
              refundedWallets.push(gatewaySaved);
            }
          } catch (err) {
            if (err instanceof NonRetryableError) {
              throw err;
            }
            const errorCode =
              err instanceof CloseoutGatewayCallError ? err.code : "GATEWAY_REFUND_FAILED";
            const retryable = err instanceof CloseoutGatewayCallError ? err.retryable : true;
            const failure: CashlessWalletRefundFailure = {
              ticketId: wallet.ticketId,
              amountCents: effectiveBalanceCents,
              provider: wallet.provider,
              idempotencyKey,
              errorCode,
              retryable,
            };
            failedRefunds.push(failure);
            if (retryable) {
              retryableFailures.push(failure);
            }
            emitCloseoutLog("warn", {
              event: "cashless.closeout.wallet_refund_failed",
              eventId: freezeStep.eventId,
              organizationId: validateStep.validated.organizationId,
              errorCode,
            });
          }
        }

        // AUD3-06: Si alguna cartera del bloque sufrió un fallo transitorio (pasarela retryable o DO settle),
        // lanzar Error retryable para que Cloudflare Workflows reintente el bloque en lugar de completar con saldos varados.
        if (retryableFailures.length > 0) {
          const codes = retryableFailures.map((f) => f.errorCode).join(",");
          throw new Error(
            `CLOSEOUT_BATCH_RETRYABLE_FAILURE: batch=${batchIndex} failed=${retryableFailures.length} codes=${codes}`,
          );
        }

        return {
          totalRefundedCents: toSafeNumber(totalRefundedBigInt),
          refundedWallets,
          failedRefunds,
          skippedZeroBalanceCount,
          skippedRevokedFraudCount,
        };
      },
    );

    totalRefundedAllBigInt = addCents(totalRefundedAllBigInt, cents(batchResult.totalRefundedCents));
    skippedZeroBalanceAll += batchResult.skippedZeroBalanceCount;
    skippedRevokedFraudAll += batchResult.skippedRevokedFraudCount;
    allRefundedWallets.push(...batchResult.refundedWallets);
    allFailedRefunds.push(...batchResult.failedRefunds);
  }

  const refundStep: ProcessRefundsStepOutput = {
    totalRefundedCents: toSafeNumber(totalRefundedAllBigInt),
    refundedWallets: allRefundedWallets,
    failedRefunds: allFailedRefunds,
    skippedZeroBalanceCount: skippedZeroBalanceAll,
    skippedRevokedFraudCount: skippedRevokedFraudAll,
  };

  // Paso 5 — Emitir resumen de auditoría JSON serializable (cero PII / cero secretos en logs)
  const auditStep = await step.do<CashlessCloseoutAuditRecord>(
    "emit-closeout-audit-summary",
    AUDIT_STEP_CONFIG,
    async () => {
      const existingAudit = stateStore.getAuditByEventId(freezeStep.eventId);
      if (existingAudit && existingAudit.status === "completed") {
        return existingAudit;
      }

      const occurredAtMs = nowFn();
      const status: CashlessCloseoutAuditRecord["status"] =
        refundStep.failedRefunds.length > 0 ? "completed_with_failures" : "completed";

      const auditRecord: CashlessCloseoutAuditRecord = {
        auditId: generateUuidV7(occurredAtMs),
        eventId: freezeStep.eventId,
        organizationId: validateStep.validated.organizationId,
        initiatedBy: validateStep.validated.initiatedBy,
        status,
        totalRefundedCents: refundStep.totalRefundedCents,
        refundedWalletsCount: refundStep.refundedWallets.length,
        skippedZeroBalanceCount: refundStep.skippedZeroBalanceCount,
        skippedRevokedFraudCount: refundStep.skippedRevokedFraudCount,
        failedWalletsCount: refundStep.failedRefunds.length,
        occurredAtIso: new Date(occurredAtMs).toISOString(),
      };

      const persisted = stateStore.saveAudit(auditRecord);
      emitCloseoutLog(status === "completed" ? "info" : "warn", {
        event: "cashless.closeout.completed",
        eventId: persisted.eventId,
        organizationId: persisted.organizationId,
        initiatedBy: persisted.initiatedBy,
        status: persisted.status,
        totalRefundedCents: persisted.totalRefundedCents,
        refundedWalletsCount: persisted.refundedWalletsCount,
        skippedZeroBalanceCount: persisted.skippedZeroBalanceCount,
        skippedRevokedFraudCount: persisted.skippedRevokedFraudCount,
        failedWalletsCount: persisted.failedWalletsCount,
        graceWindowDuration:
          freezeStep.sleepDuration === null ? null : String(freezeStep.sleepDuration),
      });

      return persisted;
    },
  );

  return {
    eventId: auditStep.eventId,
    organizationId: auditStep.organizationId,
    initiatedBy: auditStep.initiatedBy,
    status: auditStep.status,
    graceWindowWaited,
    graceWindowDuration:
      freezeStep.sleepDuration === null ? null : String(freezeStep.sleepDuration),
    totalRefundedCents: auditStep.totalRefundedCents,
    refundedWalletsCount: auditStep.refundedWalletsCount,
    skippedZeroBalanceCount: auditStep.skippedZeroBalanceCount,
    skippedRevokedFraudCount: auditStep.skippedRevokedFraudCount,
    failedWalletsCount: auditStep.failedWalletsCount,
    refundedWallets: refundStep.refundedWallets,
    failedRefunds: refundStep.failedRefunds,
    auditId: auditStep.auditId,
    completedAtIso: auditStep.occurredAtIso,
  };
}

export class CashlessCloseoutWorkflow extends WorkflowEntrypoint<Env, CashlessCloseoutParams> {
  override async run(
    event: WorkflowEvent<CashlessCloseoutParams>,
    step: WorkflowStep,
  ): Promise<CashlessCloseoutResult> {
    return executeCashlessCloseout(event.payload, this.env, step);
  }
}
