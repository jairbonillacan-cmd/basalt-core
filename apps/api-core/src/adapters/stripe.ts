/**
 * F1-006 (🔴 Tier Rojo) — Adaptador Stripe Connect No Custodio + Verificador HMAC `Stripe-Signature`.
 *
 * Cumple RF-05, ADR-005 y ADR-010:
 * - Cero dependencias npm externas: usa `fetch` nativo de Cloudflare Workers con `AbortSignal.timeout(10_000)`.
 * - Destination Charges (`transfer_data[destination]` + `application_fee_amount`) 100 % en enteros `Cents` BIGINT
 *   (cero `float`), soportando `card`, `apple_pay`, `google_pay` (`automatic_payment_methods`) y `spei`
 *   (`customer_balance` + `mx_bank_transfer`).
 * - Cabecera `Idempotency-Key` en cada llamada mutante y `Stripe-Account` cuando corresponda.
 * - Verificador HMAC-SHA256 WebCrypto sobre raw body `${t}.${rawBody}` con comparación en tiempo constante,
 *   soporte de rotación de secretos (múltiples `v1`), ventana anti-replay estricta `<= 300s` y fail-closed absoluto.
 * - Cero secretos, cero `client_secret` y cero CLABEs completas en logs estructurados.
 */

import { toSafeNumber, type Cents } from "@eventos/ticketing-domain";
import { timingSafeEqualFixedBytes, utf8Encode } from "../auth/crypto";

const STRIPE_API_BASE_URL = "https://api.stripe.com/v1";
const STRIPE_DEFAULT_TIMEOUT_MS = 10_000;
const STRIPE_MIN_TIMEOUT_MS = 50;
const STRIPE_MAX_TIMEOUT_MS = 10_000;
const STRIPE_MAX_SIGNATURE_HEADER_LEN = 4_096;
const STRIPE_MAX_SIGNATURE_PARTS = 32;
const STRIPE_MAX_V1_CANDIDATES = 10;
const STRIPE_DEFAULT_TOLERANCE_SECONDS = 300;
const STRIPE_MAX_TOLERANCE_SECONDS = 300;
const STRIPE_DEFAULT_SPEI_EXPIRATION_SECONDS = 900; // 15 min por defecto (ADR-005 drops)
const STRIPE_MIN_SPEI_EXPIRATION_SECONDS = 300;
const STRIPE_MAX_SPEI_EXPIRATION_SECONDS = 86_400;

const STRIPE_ACCOUNT_ID_RE = /^acct_[A-Za-z0-9_]{6,64}$/;
const STRIPE_CUSTOMER_ID_RE = /^cus_[A-Za-z0-9_]{6,64}$/;
const STRIPE_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,255}$/;
const STRIPE_TIMESTAMP_RE = /^[0-9]{9,12}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MX_CLABE_RE = /^[0-9]{18}$/;

export type StripeFetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type StripeCheckoutMethod = "card" | "apple_pay" | "google_pay" | "spei";

export interface SpeiTransferInstructions {
  readonly clabe: string;
  readonly bankName: string;
  readonly reference: string;
  readonly amountCents: number;
  readonly currency: "MXN";
  readonly expiresAt: string;
  readonly hostedInstructionsUrl?: string | undefined;
}

export interface CreateStripePaymentIntentInput {
  readonly secretKey: string;
  readonly stripeAccountId: string;
  readonly chargeMode?: "destination" | "direct" | undefined;
  readonly stripeAccountHeader?: string | undefined;
  readonly paymentMethod: StripeCheckoutMethod;
  readonly amountCents: Cents;
  readonly applicationFeeCents: Cents;
  readonly currency?: "mxn" | undefined;
  readonly idempotencyKey: string;
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly buyerEmail: string;
  readonly description?: string | undefined;
  readonly stripeCustomerId?: string | undefined;
  readonly speiExpirationSeconds?: number | undefined;
  readonly requestId?: string | undefined;
  readonly fetchImpl?: StripeFetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface StripePaymentIntentResult {
  readonly paymentIntentId: string;
  readonly clientSecret: string | null;
  readonly status: string;
  readonly amountCents: number;
  readonly applicationFeeCents: number;
  readonly currency: "MXN";
  readonly spei?: SpeiTransferInstructions | undefined;
}

export type StripeAdapterErrorCode =
  | "STRIPE_CONFIG_MISSING"
  | "STRIPE_INVALID_INPUT"
  | "GATEWAY_UNAVAILABLE"
  | "GATEWAY_RESPONSE_INVALID";

export class StripeAdapterError extends Error {
  readonly code: StripeAdapterErrorCode;
  readonly retryable: boolean;
  readonly httpStatus: 400 | 502 | 503;

  constructor(
    code: StripeAdapterErrorCode,
    message: string,
    retryable: boolean,
    httpStatus: 400 | 502 | 503,
  ) {
    super(message);
    this.name = "StripeAdapterError";
    this.code = code;
    this.retryable = retryable;
    this.httpStatus = httpStatus;
  }
}

export interface VerifyStripeWebhookSignatureInput {
  readonly rawBody: string;
  readonly signatureHeader: string | null | undefined;
  readonly webhookSecret: string | readonly string[] | null | undefined;
  readonly nowMs?: number | undefined;
  readonly toleranceSeconds?: number | undefined;
}

type StripeSignatureFailureReason =
  | "missing_webhook_secret"
  | "missing_signature_header"
  | "malformed_signature_header"
  | "timestamp_out_of_window"
  | "signature_mismatch";

export type VerifyStripeWebhookSignatureResult =
  | { readonly ok: true; readonly timestampSec: number }
  | { readonly ok: false; readonly reason: StripeSignatureFailureReason };

function hex64ToBytes(hex: string): Uint8Array | null {
  if (!HEX_64_RE.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    const byteVal = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byteVal)) return null;
    out[i] = byteVal;
  }
  return out;
}

async function computeHmacSha256Raw(
  secret: string,
  payload: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    utf8Encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, utf8Encode(payload));
  return new Uint8Array(sig);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const val: unknown = Reflect.get(obj, key);
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function readSafeIntField(obj: Record<string, unknown>, key: string): number | undefined {
  const val: unknown = Reflect.get(obj, key);
  return typeof val === "number" && Number.isSafeInteger(val) ? val : undefined;
}

function extractSpeiInstructions(
  parsed: Record<string, unknown>,
  expectedAmountCents: number,
  expiresAtIso: string,
): SpeiTransferInstructions | undefined {
  const nextAction: unknown = Reflect.get(parsed, "next_action");
  if (!isPlainRecord(nextAction)) return undefined;

  const display: unknown = Reflect.get(nextAction, "display_bank_transfer_instructions");
  if (!isPlainRecord(display)) return undefined;

  const addressesRaw: unknown = Reflect.get(display, "financial_addresses");
  if (!Array.isArray(addressesRaw)) return undefined;

  let clabe: string | undefined;
  let bankName = "STP / SPEI México";

  for (const entry of addressesRaw) {
    if (!isPlainRecord(entry)) continue;
    const entryType = readStringField(entry, "type");
    if (entryType !== "spei") continue;
    const speiObj: unknown = Reflect.get(entry, "spei");
    if (!isPlainRecord(speiObj)) continue;
    const rawClabe = readStringField(speiObj, "clabe");
    if (rawClabe && MX_CLABE_RE.test(rawClabe)) {
      clabe = rawClabe;
      const parsedBank = readStringField(speiObj, "bank_name");
      if (parsedBank) bankName = parsedBank;
      break;
    }
  }

  if (!clabe) return undefined;

  const reference = readStringField(display, "reference") ?? "";
  const amountRemaining = readSafeIntField(display, "amount_remaining");
  const hostedUrl = readStringField(display, "hosted_instructions_url");
  const safeHostedUrl =
    hostedUrl && hostedUrl.startsWith("https://") ? hostedUrl : undefined;

  return {
    clabe,
    bankName,
    reference,
    amountCents:
      amountRemaining !== undefined && amountRemaining >= 0
        ? amountRemaining
        : expectedAmountCents,
    currency: "MXN",
    expiresAt: expiresAtIso,
    ...(safeHostedUrl ? { hostedInstructionsUrl: safeHostedUrl } : {}),
  };
}

function emitStripeAdapterLog(payload: {
  readonly event: string;
  readonly outcome: "ok" | "error";
  readonly orderId: string;
  readonly organizationId: string;
  readonly paymentMethod: StripeCheckoutMethod;
  readonly paymentIntentId?: string | undefined;
  readonly httpStatus?: number | undefined;
  readonly code?: string | undefined;
  readonly requestId?: string | undefined;
  readonly timestamp: string;
}): void {
  // Jamás loggear secretKey, client_secret, CLABEs completas ni PII del comprador (ADR-010)
  console.info(
    JSON.stringify({
      service: "eventos-api-core",
      domain: "payments.stripe",
      ...payload,
    }),
  );
}

/**
 * Crea un PaymentIntent en Stripe Connect bajo modelo No Custodio (Destination Charges por defecto,
 * con soporte de `Stripe-Account` para Direct Charges cuando se indique explícitamente).
 * Toda aritmética monetaria viaja en enteros `Cents` BIGINT calculados por `@eventos/ticketing-domain`.
 */
export async function createStripePaymentIntent(
  input: CreateStripePaymentIntentInput,
): Promise<StripePaymentIntentResult> {
  const nowMs = input.nowMs ?? Date.now();
  const timestamp = new Date(nowMs).toISOString();
  const secretKey = input.secretKey.trim();

  if (secretKey.length === 0) {
    throw new StripeAdapterError(
      "STRIPE_CONFIG_MISSING",
      "Configuración de pasarela Stripe no disponible.",
      false,
      503,
    );
  }

  if (!STRIPE_ACCOUNT_ID_RE.test(input.stripeAccountId)) {
    throw new StripeAdapterError(
      "STRIPE_INVALID_INPUT",
      "Identificador de cuenta conectada Stripe inválido.",
      false,
      400,
    );
  }

  if (
    input.stripeAccountHeader !== undefined &&
    !STRIPE_ACCOUNT_ID_RE.test(input.stripeAccountHeader)
  ) {
    throw new StripeAdapterError(
      "STRIPE_INVALID_INPUT",
      "Cabecera Stripe-Account inválida.",
      false,
      400,
    );
  }

  if (!STRIPE_IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
    throw new StripeAdapterError(
      "STRIPE_INVALID_INPUT",
      "Idempotency-Key inválido para Stripe API.",
      false,
      400,
    );
  }

  if (input.amountCents <= 0n) {
    throw new StripeAdapterError(
      "STRIPE_INVALID_INPUT",
      "El monto a cobrar en Stripe debe ser mayor a 0 centavos.",
      false,
      400,
    );
  }

  if (input.applicationFeeCents < 0n || input.applicationFeeCents > input.amountCents) {
    throw new StripeAdapterError(
      "STRIPE_INVALID_INPUT",
      "application_fee_amount fuera de rango respecto al monto total.",
      false,
      400,
    );
  }

  const amountNumber = toSafeNumber(input.amountCents);
  const applicationFeeNumber = toSafeNumber(input.applicationFeeCents);
  const currency = input.currency ?? "mxn";
  const chargeMode = input.chargeMode ?? "destination";

  const speiExpSeconds = Math.min(
    Math.max(
      input.speiExpirationSeconds ?? STRIPE_DEFAULT_SPEI_EXPIRATION_SECONDS,
      STRIPE_MIN_SPEI_EXPIRATION_SECONDS,
    ),
    STRIPE_MAX_SPEI_EXPIRATION_SECONDS,
  );
  const speiExpiresAtIso = new Date(nowMs + speiExpSeconds * 1_000).toISOString();

  const bodyParams = new URLSearchParams();
  bodyParams.set("amount", input.amountCents.toString());
  bodyParams.set("currency", currency);

  if (input.applicationFeeCents > 0n) {
    bodyParams.set("application_fee_amount", input.applicationFeeCents.toString());
  }

  if (chargeMode === "destination") {
    bodyParams.set("transfer_data[destination]", input.stripeAccountId);
  }

  bodyParams.set("receipt_email", input.buyerEmail);
  bodyParams.set("description", input.description ?? `eventos.now Orden ${input.orderCode}`);
  bodyParams.set("metadata[order_id]", input.orderId);
  bodyParams.set("metadata[order_code]", input.orderCode);
  bodyParams.set("metadata[event_id]", input.eventId);
  bodyParams.set("metadata[organization_id]", input.organizationId);
  bodyParams.set("metadata[payment_method]", input.paymentMethod);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
    "Content-Type": "application/x-www-form-urlencoded",
    "Idempotency-Key": input.idempotencyKey,
  };

  const effectiveStripeAccountHeader =
    input.stripeAccountHeader ?? (chargeMode === "direct" ? input.stripeAccountId : undefined);
  if (effectiveStripeAccountHeader) {
    headers["Stripe-Account"] = effectiveStripeAccountHeader;
  }

  const boundedTimeoutMs = Math.min(
    Math.max(input.timeoutMs ?? STRIPE_DEFAULT_TIMEOUT_MS, STRIPE_MIN_TIMEOUT_MS),
    STRIPE_MAX_TIMEOUT_MS,
  );
  const fetchFn: StripeFetchLike = input.fetchImpl ?? globalThis.fetch.bind(globalThis);

  if (input.paymentMethod === "spei") {
    bodyParams.set("payment_method_types[0]", "customer_balance");
    bodyParams.set("payment_method_data[type]", "customer_balance");
    bodyParams.set("payment_method_options[customer_balance][funding_type]", "bank_transfer");
    bodyParams.set(
      "payment_method_options[customer_balance][bank_transfer][type]",
      "mx_bank_transfer",
    );
    bodyParams.set("metadata[spei_expires_at]", speiExpiresAtIso);
    bodyParams.set("metadata[spei_expiration_seconds]", String(speiExpSeconds));

    let resolvedCustomerId = input.stripeCustomerId;
    if (resolvedCustomerId !== undefined) {
      if (!STRIPE_CUSTOMER_ID_RE.test(resolvedCustomerId)) {
        throw new StripeAdapterError(
          "STRIPE_INVALID_INPUT",
          "stripeCustomerId inválido para transferencia SPEI.",
          false,
          400,
        );
      }
    } else {
      // Guest SPEI: Stripe customer_balance exige `customer` + `confirm=true` para emitir CLABE
      const customerBody = new URLSearchParams();
      customerBody.set("email", input.buyerEmail);
      customerBody.set("metadata[order_id]", input.orderId);
      customerBody.set("metadata[organization_id]", input.organizationId);
      const customerHeaders: Record<string, string> = {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `${input.idempotencyKey}:customer`,
      };
      if (effectiveStripeAccountHeader) {
        customerHeaders["Stripe-Account"] = effectiveStripeAccountHeader;
      }

      let customerRes: Response;
      try {
        customerRes = await fetchFn(`${STRIPE_API_BASE_URL}/customers`, {
          method: "POST",
          headers: customerHeaders,
          body: customerBody.toString(),
          signal: AbortSignal.timeout(boundedTimeoutMs),
        });
      } catch {
        throw new StripeAdapterError(
          "GATEWAY_UNAVAILABLE",
          "No se pudo aprovisionar el cliente SPEI en Stripe.",
          true,
          503,
        );
      }
      if (!customerRes.ok) {
        throw new StripeAdapterError(
          "GATEWAY_UNAVAILABLE",
          "Stripe rechazó la creación del cliente SPEI para pago invitado.",
          customerRes.status >= 500 || customerRes.status === 429,
          customerRes.status >= 500 ? 502 : 400,
        );
      }
      let parsedCust: unknown;
      try {
        parsedCust = await customerRes.json();
      } catch {
        throw new StripeAdapterError(
          "GATEWAY_UNAVAILABLE",
          "Respuesta inválida al crear cliente SPEI en Stripe.",
          true,
          502,
        );
      }
      const createdCustId =
        parsedCust && typeof parsedCust === "object" && !Array.isArray(parsedCust)
          ? Reflect.get(parsedCust, "id")
          : undefined;
      if (typeof createdCustId !== "string" || !STRIPE_CUSTOMER_ID_RE.test(createdCustId)) {
        throw new StripeAdapterError(
          "GATEWAY_UNAVAILABLE",
          "Stripe no devolvió un identificador de cliente válido para SPEI.",
          true,
          502,
        );
      }
      resolvedCustomerId = createdCustId;
    }

    bodyParams.set("customer", resolvedCustomerId);
    bodyParams.set("confirm", "true");
  } else if (input.paymentMethod === "card") {
    bodyParams.set("payment_method_types[0]", "card");
  } else {
    // apple_pay / google_pay vía PaymentIntent automatic_payment_methods (sin redirects)
    bodyParams.set("automatic_payment_methods[enabled]", "true");
    bodyParams.set("automatic_payment_methods[allow_redirects]", "never");
    bodyParams.set("metadata[wallet_hint]", input.paymentMethod);
  }

  let response: Response;
  try {
    response = await fetchFn(`${STRIPE_API_BASE_URL}/payment_intents`, {
      method: "POST",
      headers,
      body: bodyParams.toString(),
      signal: AbortSignal.timeout(boundedTimeoutMs),
    });
  } catch {
    emitStripeAdapterLog({
      event: "stripe.payment_intent.create",
      outcome: "error",
      orderId: input.orderId,
      organizationId: input.organizationId,
      paymentMethod: input.paymentMethod,
      code: "GATEWAY_UNAVAILABLE",
      requestId: input.requestId,
      timestamp,
    });
    throw new StripeAdapterError(
      "GATEWAY_UNAVAILABLE",
      "No fue posible conectar con Stripe en este momento. Intenta nuevamente.",
      true,
      503,
    );
  }

  if (!response.ok) {
    const retryable = response.status >= 500 || response.status === 429;
    emitStripeAdapterLog({
      event: "stripe.payment_intent.create",
      outcome: "error",
      orderId: input.orderId,
      organizationId: input.organizationId,
      paymentMethod: input.paymentMethod,
      httpStatus: response.status,
      code: "GATEWAY_UNAVAILABLE",
      requestId: input.requestId,
      timestamp,
    });
    throw new StripeAdapterError(
      "GATEWAY_UNAVAILABLE",
      "Stripe rechazó temporalmente la creación del intento de pago.",
      retryable,
      503,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = await response.json();
  } catch {
    throw new StripeAdapterError(
      "GATEWAY_RESPONSE_INVALID",
      "Respuesta JSON inválida recibida desde Stripe.",
      true,
      502,
    );
  }

  if (!isPlainRecord(parsedJson)) {
    throw new StripeAdapterError(
      "GATEWAY_RESPONSE_INVALID",
      "Estructura de PaymentIntent inválida recibida desde Stripe.",
      true,
      502,
    );
  }

  const paymentIntentId = readStringField(parsedJson, "id");
  const status = readStringField(parsedJson, "status");
  const returnedAmount = readSafeIntField(parsedJson, "amount");
  const returnedCurrency = readStringField(parsedJson, "currency");
  const rawClientSecret: unknown = Reflect.get(parsedJson, "client_secret");
  const clientSecret =
    typeof rawClientSecret === "string" && rawClientSecret.length > 0 ? rawClientSecret : null;

  if (
    !paymentIntentId ||
    !status ||
    returnedAmount === undefined ||
    returnedAmount !== amountNumber ||
    !returnedCurrency ||
    returnedCurrency.toLowerCase() !== currency
  ) {
    emitStripeAdapterLog({
      event: "stripe.payment_intent.create",
      outcome: "error",
      orderId: input.orderId,
      organizationId: input.organizationId,
      paymentMethod: input.paymentMethod,
      code: "GATEWAY_RESPONSE_INVALID",
      requestId: input.requestId,
      timestamp,
    });
    throw new StripeAdapterError(
      "GATEWAY_RESPONSE_INVALID",
      "La respuesta de Stripe no coincide con el monto o moneda autorizados.",
      false,
      502,
    );
  }

  const spei =
    input.paymentMethod === "spei"
      ? extractSpeiInstructions(parsedJson, amountNumber, speiExpiresAtIso)
      : undefined;

  emitStripeAdapterLog({
    event: "stripe.payment_intent.create",
    outcome: "ok",
    orderId: input.orderId,
    organizationId: input.organizationId,
    paymentMethod: input.paymentMethod,
    paymentIntentId,
    requestId: input.requestId,
    timestamp,
  });

  return {
    paymentIntentId,
    clientSecret,
    status,
    amountCents: amountNumber,
    applicationFeeCents: applicationFeeNumber,
    currency: "MXN",
    ...(spei ? { spei } : {}),
  };
}

/**
 * Verificador criptográfico fail-closed de `Stripe-Signature` (`t=<unix>,v1=<hex>`).
 * - Verifica HMAC-SHA256 sobre `${t}.${rawBody}` exacto (raw body sin re-serializar).
 * - Comparación en tiempo constante (XOR acumulador sin retorno temprano).
 * - Soporta rotación de secretos (múltiples `v1` en cabecera y/o múltiples secretos configurados).
 * - Ventana anti-replay estricta `|now - t| <= 300s`.
 */
export async function verifyStripeWebhookSignature(
  input: VerifyStripeWebhookSignatureInput,
): Promise<VerifyStripeWebhookSignatureResult> {
  const secretList: string[] = [];
  if (typeof input.webhookSecret === "string") {
    const trimmed = input.webhookSecret.trim();
    if (trimmed.length > 0) secretList.push(trimmed);
  } else if (Array.isArray(input.webhookSecret)) {
    for (const candidate of input.webhookSecret) {
      if (typeof candidate === "string") {
        const trimmed = candidate.trim();
        if (trimmed.length > 0) secretList.push(trimmed);
      }
    }
  }

  if (secretList.length === 0) {
    return { ok: false, reason: "missing_webhook_secret" };
  }

  const rawHeader = input.signatureHeader?.trim() ?? "";
  if (rawHeader.length === 0) {
    return { ok: false, reason: "missing_signature_header" };
  }
  if (rawHeader.length > STRIPE_MAX_SIGNATURE_HEADER_LEN) {
    return { ok: false, reason: "malformed_signature_header" };
  }

  const segments = rawHeader.split(",");
  if (segments.length > STRIPE_MAX_SIGNATURE_PARTS) {
    return { ok: false, reason: "malformed_signature_header" };
  }

  let timestampRaw: string | null = null;
  const v1Candidates: Uint8Array[] = [];

  for (const segment of segments) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      return { ok: false, reason: "malformed_signature_header" };
    }
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim();

    if (key === "t") {
      // Rechazar timestamps duplicados para impedir ambigüedad de parser
      if (timestampRaw !== null || !STRIPE_TIMESTAMP_RE.test(val)) {
        return { ok: false, reason: "malformed_signature_header" };
      }
      timestampRaw = val;
    } else if (key === "v1") {
      if (v1Candidates.length >= STRIPE_MAX_V1_CANDIDATES) {
        return { ok: false, reason: "malformed_signature_header" };
      }
      const decoded = hex64ToBytes(val);
      if (!decoded) {
        return { ok: false, reason: "malformed_signature_header" };
      }
      v1Candidates.push(decoded);
    }
  }

  if (timestampRaw === null || v1Candidates.length === 0) {
    return { ok: false, reason: "malformed_signature_header" };
  }

  const timestampSec = Number(timestampRaw);
  if (!Number.isSafeInteger(timestampSec) || timestampSec <= 0) {
    return { ok: false, reason: "malformed_signature_header" };
  }

  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1_000);
  const toleranceSec = Math.min(
    Math.max(
      Math.floor(input.toleranceSeconds ?? STRIPE_DEFAULT_TOLERANCE_SECONDS),
      1,
    ),
    STRIPE_MAX_TOLERANCE_SECONDS,
  );

  if (Math.abs(nowSec - timestampSec) > toleranceSec) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }

  const signedPayload = `${timestampRaw}.${input.rawBody}`;
  let matched = 0;

  for (const secret of secretList) {
    const expectedMac = await computeHmacSha256Raw(secret, signedPayload);
    for (const candidate of v1Candidates) {
      if (timingSafeEqualFixedBytes(expectedMac, candidate)) {
        matched |= 1;
      }
    }
  }

  if (matched !== 1) {
    return { ok: false, reason: "signature_mismatch" };
  }

  return { ok: true, timestampSec };
}
