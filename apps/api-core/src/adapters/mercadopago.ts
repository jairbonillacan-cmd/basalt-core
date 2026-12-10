/**
 * F1-006 (🔴 Tier Rojo) — Adaptador Mercado Pago Split No Custodio + Verificador HMAC `x-signature`.
 *
 * Cumple RF-05, ADR-005 y ADR-010:
 * - Cero dependencias npm externas: usa `fetch` nativo de Cloudflare Workers con `AbortSignal.timeout(10_000)`.
 * - Descifra el bundle OAuth del organizador exclusivamente vía `decryptOAuthTokenBundle`
 *   (AES-256-GCM + HKDF-SHA-256 con AAD `${orgId}:mercadopago:v1`), impidiendo swap cross-tenant.
 * - Serialización decimal exacta desde enteros `Cents` BIGINT (`centsToDecimalString`) sin acumulación `float`,
 *   y parseo inverso estricto (`decimalToCentsStrict`) sin `amount * 100` flotante.
 * - Verificador HMAC-SHA256 oficial Mercado Pago (`id:${dataId};request-id:${requestId};ts:${ts};`)
 *   con sanitización anti-inyección de delimitadores, comparación en tiempo constante y ventana `<= 300s`.
 * - JAMÁS loggea ni expone el token OAuth descifrado ni el secreto de webhook.
 */

import { cents, toSafeNumber, type Cents } from "@eventos/ticketing-domain";
import { timingSafeEqualFixedBytes, utf8Encode } from "../auth/crypto";
import { decryptOAuthTokenBundle } from "../routes/v1/orgs-onboarding";

const MP_API_BASE_URL = "https://api.mercadopago.com";
const MP_DEFAULT_TIMEOUT_MS = 10_000;
const MP_MIN_TIMEOUT_MS = 50;
const MP_MAX_TIMEOUT_MS = 10_000;
const MP_MAX_SIGNATURE_HEADER_LEN = 1_024;
const MP_MAX_SIGNATURE_PARTS = 16;
const MP_MAX_V1_CANDIDATES = 5;
const MP_DEFAULT_TOLERANCE_SECONDS = 300;
const MP_MAX_TOLERANCE_SECONDS = 300;
// Tope seguro donde `Number("whole.frac")` preserva representación exacta al centavo (<= 9e13 MXN)
const MAX_EXACT_JSON_DECIMAL_CENTS = 9_000_000_000_000_000n;

const MP_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,255}$/;
const MP_DATA_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MP_REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MP_TS_SECONDS_RE = /^[0-9]{9,10}$/;
const MP_TS_MILLIS_RE = /^[0-9]{13}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const STRICT_DECIMAL_AMOUNT_RE = /^([0-9]{1,12})(?:\.([0-9]{1,2}))?$/;

export type MercadoPagoFetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type MercadoPagoCheckoutMode = "preference" | "payment";

export interface CreateMercadoPagoSplitInput {
  readonly organizationId: string;
  readonly oauthTokensEnc: Uint8Array | null;
  readonly encryptionMasterKey: string;
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerTotalCents: Cents;
  readonly applicationFeeCents: Cents;
  readonly buyerEmail: string;
  readonly buyerName: string;
  readonly idempotencyKey: string;
  readonly mode?: MercadoPagoCheckoutMode | undefined;
  readonly notificationUrl?: string | undefined;
  readonly requestId?: string | undefined;
  readonly fetchImpl?: MercadoPagoFetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface MercadoPagoSplitResult {
  readonly mode: MercadoPagoCheckoutMode;
  readonly providerId: string;
  readonly preferenceId?: string | undefined;
  readonly initPoint?: string | undefined;
  readonly status: string;
  readonly buyerTotalCents: number;
  readonly applicationFeeCents: number;
  readonly applicationFeeDecimal: string;
  readonly currency: "MXN";
}

export type MercadoPagoAdapterErrorCode =
  | "MP_CONFIG_MISSING"
  | "MP_OAUTH_DECRYPT_FAILED"
  | "MP_OAUTH_TOKEN_EXPIRED"
  | "MP_INVALID_INPUT"
  | "GATEWAY_UNAVAILABLE"
  | "GATEWAY_RESPONSE_INVALID";

export class MercadoPagoAdapterError extends Error {
  readonly code: MercadoPagoAdapterErrorCode;
  readonly retryable: boolean;
  readonly httpStatus: 400 | 502 | 503;

  constructor(
    code: MercadoPagoAdapterErrorCode,
    message: string,
    retryable: boolean,
    httpStatus: 400 | 502 | 503,
  ) {
    super(message);
    this.name = "MercadoPagoAdapterError";
    this.code = code;
    this.retryable = retryable;
    this.httpStatus = httpStatus;
  }
}

export interface VerifyMercadoPagoSignatureInput {
  readonly signatureHeader: string | null | undefined;
  readonly requestIdHeader: string | null | undefined;
  readonly dataId: string | null | undefined;
  readonly webhookSecret: string | null | undefined;
  readonly nowMs?: number | undefined;
  readonly toleranceSeconds?: number | undefined;
}

type MercadoPagoSignatureFailureReason =
  | "missing_webhook_secret"
  | "missing_signature_header"
  | "missing_data_id"
  | "malformed_manifest_field"
  | "malformed_signature_header"
  | "timestamp_out_of_window"
  | "signature_mismatch";

export type VerifyMercadoPagoSignatureResult =
  | { readonly ok: true; readonly timestampSec: number; readonly manifest: string }
  | { readonly ok: false; readonly reason: MercadoPagoSignatureFailureReason };

/**
 * Convierte enteros `Cents` BIGINT a cadena decimal exacta con 2 decimales (`"123.45"`)
 * usando aritmética puramente entera (cero divisiones de punto flotante).
 */
export function centsToDecimalString(amount: Cents): string {
  const whole = amount / 100n;
  const frac = (amount % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}`;
}

/**
 * Parsea un monto decimal recibido de Mercado Pago (`104.4`, `"104.40"`, `1000`) a `Cents` BIGINT
 * sin usar aritmética flotante (`amount * 100` prohibido por deriva IEEE-754).
 */
export function decimalToCentsStrict(raw: unknown): Cents | null {
  let normalized: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    normalized = raw.toString();
  } else if (typeof raw === "string") {
    normalized = raw.trim();
  } else {
    return null;
  }

  const match = STRICT_DECIMAL_AMOUNT_RE.exec(normalized);
  if (!match) return null;

  const wholePart = match[1];
  if (!wholePart) return null;
  const fracPart = (match[2] ?? "").padEnd(2, "0");

  try {
    return cents(BigInt(wholePart) * 100n + BigInt(fracPart));
  } catch {
    return null;
  }
}

function centsToExactJsonNumber(amount: Cents): number {
  if (amount > MAX_EXACT_JSON_DECIMAL_CENTS) {
    throw new MercadoPagoAdapterError(
      "MP_INVALID_INPUT",
      "Monto excede el límite seguro para serialización JSON.",
      false,
      400,
    );
  }
  const decimalStr = centsToDecimalString(amount);
  return Number(decimalStr);
}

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

function readStringOrNumericId(obj: Record<string, unknown>, key: string): string | undefined {
  const val: unknown = Reflect.get(obj, key);
  if (typeof val === "string" && val.trim().length > 0) return val.trim();
  if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) return String(val);
  return undefined;
}

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const val: unknown = Reflect.get(obj, key);
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function emitMpAdapterLog(payload: {
  readonly event: string;
  readonly outcome: "ok" | "error";
  readonly orderId: string;
  readonly organizationId: string;
  readonly mode: MercadoPagoCheckoutMode;
  readonly providerId?: string | undefined;
  readonly httpStatus?: number | undefined;
  readonly code?: string | undefined;
  readonly requestId?: string | undefined;
  readonly timestamp: string;
}): void {
  // Jamás loggear accessToken, refreshToken, ciphertext ni PII del comprador (ADR-010)
  console.info(
    JSON.stringify({
      service: "eventos-api-core",
      domain: "payments.mercadopago",
      ...payload,
    }),
  );
}

/**
 * Crea una preferencia Checkout Pro (`/checkout/preferences` con `marketplace_fee`) o un pago
 * directo split (`/v1/payments` con `application_fee`) usando el token OAuth descifrado del
 * organizador con AAD ligado a `${organizationId}:mercadopago:v1`.
 */
export async function createMercadoPagoSplitCheckout(
  input: CreateMercadoPagoSplitInput,
): Promise<MercadoPagoSplitResult> {
  const nowMs = input.nowMs ?? Date.now();
  const timestamp = new Date(nowMs).toISOString();
  const mode: MercadoPagoCheckoutMode = input.mode ?? "preference";

  if (!input.oauthTokensEnc || input.oauthTokensEnc.byteLength === 0) {
    throw new MercadoPagoAdapterError(
      "MP_CONFIG_MISSING",
      "La organización no tiene credenciales OAuth de Mercado Pago conectadas.",
      false,
      503,
    );
  }

  const masterKey = input.encryptionMasterKey.trim();
  if (masterKey.length === 0) {
    throw new MercadoPagoAdapterError(
      "MP_CONFIG_MISSING",
      "Clave maestra de cifrado OAuth no configurada.",
      false,
      503,
    );
  }

  if (!MP_IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
    throw new MercadoPagoAdapterError(
      "MP_INVALID_INPUT",
      "X-Idempotency-Key inválido para Mercado Pago.",
      false,
      400,
    );
  }

  if (input.buyerTotalCents <= 0n) {
    throw new MercadoPagoAdapterError(
      "MP_INVALID_INPUT",
      "El monto a cobrar en Mercado Pago debe ser mayor a 0 centavos.",
      false,
      400,
    );
  }

  if (input.applicationFeeCents < 0n || input.applicationFeeCents > input.buyerTotalCents) {
    throw new MercadoPagoAdapterError(
      "MP_INVALID_INPUT",
      "application_fee fuera de rango respecto al total de la orden.",
      false,
      400,
    );
  }

  // Descifrar token OAuth del organizador con verificación AAD `${organizationId}:mercadopago:v1`
  let decryptedAccessToken: string;
  try {
    const bundle = await decryptOAuthTokenBundle({
      masterKey,
      orgId: input.organizationId,
      provider: "mercadopago",
      ciphertext: input.oauthTokensEnc,
    });

    if (bundle.expiresAt) {
      const expMs = Date.parse(bundle.expiresAt);
      if (!Number.isNaN(expMs) && expMs <= nowMs) {
        emitMpAdapterLog({
          event: "mp.oauth.decrypt",
          outcome: "error",
          orderId: input.orderId,
          organizationId: input.organizationId,
          mode,
          code: "MP_OAUTH_TOKEN_EXPIRED",
          requestId: input.requestId,
          timestamp,
        });
        throw new MercadoPagoAdapterError(
          "MP_OAUTH_TOKEN_EXPIRED",
          "El token OAuth de Mercado Pago del organizador expiró y requiere renovación.",
          false,
          503,
        );
      }
    }

    decryptedAccessToken = bundle.accessToken;
  } catch (err) {
    if (err instanceof MercadoPagoAdapterError) throw err;
    emitMpAdapterLog({
      event: "mp.oauth.decrypt",
      outcome: "error",
      orderId: input.orderId,
      organizationId: input.organizationId,
      mode,
      code: "MP_OAUTH_DECRYPT_FAILED",
      requestId: input.requestId,
      timestamp,
    });
    throw new MercadoPagoAdapterError(
      "MP_OAUTH_DECRYPT_FAILED",
      "No fue posible autenticar la cuenta conectada de Mercado Pago.",
      false,
      503,
    );
  }

  const buyerTotalDecimal = centsToDecimalString(input.buyerTotalCents);
  const applicationFeeDecimal = centsToDecimalString(input.applicationFeeCents);
  const buyerTotalJson = centsToExactJsonNumber(input.buyerTotalCents);
  const applicationFeeJson = centsToExactJsonNumber(input.applicationFeeCents);
  const buyerTotalNum = toSafeNumber(input.buyerTotalCents);
  const applicationFeeNum = toSafeNumber(input.applicationFeeCents);

  const safeNotificationUrl =
    input.notificationUrl && input.notificationUrl.startsWith("https://")
      ? input.notificationUrl
      : undefined;

  const metadata = {
    order_id: input.orderId,
    order_code: input.orderCode,
    event_id: input.eventId,
    organization_id: input.organizationId,
    buyer_total_cents: input.buyerTotalCents.toString(),
    buyer_total_decimal: buyerTotalDecimal,
    application_fee_cents: input.applicationFeeCents.toString(),
    application_fee_decimal: applicationFeeDecimal,
  };

  const endpoint =
    mode === "payment"
      ? `${MP_API_BASE_URL}/v1/payments`
      : `${MP_API_BASE_URL}/checkout/preferences`;

  const requestBody: Record<string, unknown> =
    mode === "payment"
      ? {
          transaction_amount: buyerTotalJson,
          application_fee: applicationFeeJson,
          description: `${input.eventTitle} · Orden ${input.orderCode}`,
          external_reference: input.orderId,
          payer: {
            email: input.buyerEmail,
            first_name: input.buyerName,
          },
          metadata,
          ...(safeNotificationUrl ? { notification_url: safeNotificationUrl } : {}),
        }
      : {
          items: [
            {
              id: input.orderCode,
              title: `${input.eventTitle} · Orden ${input.orderCode}`,
              quantity: 1,
              currency_id: "MXN",
              unit_price: buyerTotalJson,
            },
          ],
          marketplace_fee: applicationFeeJson,
          external_reference: input.orderId,
          payer: {
            email: input.buyerEmail,
            name: input.buyerName,
          },
          metadata,
          ...(safeNotificationUrl ? { notification_url: safeNotificationUrl } : {}),
        };

  const boundedTimeoutMs = Math.min(
    Math.max(input.timeoutMs ?? MP_DEFAULT_TIMEOUT_MS, MP_MIN_TIMEOUT_MS),
    MP_MAX_TIMEOUT_MS,
  );
  const fetchFn: MercadoPagoFetchLike = input.fetchImpl ?? globalThis.fetch.bind(globalThis);

  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${decryptedAccessToken}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": input.idempotencyKey,
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(boundedTimeoutMs),
    });
  } catch {
    emitMpAdapterLog({
      event: "mp.split.create",
      outcome: "error",
      orderId: input.orderId,
      organizationId: input.organizationId,
      mode,
      code: "GATEWAY_UNAVAILABLE",
      requestId: input.requestId,
      timestamp,
    });
    throw new MercadoPagoAdapterError(
      "GATEWAY_UNAVAILABLE",
      "No fue posible conectar con Mercado Pago en este momento. Intenta nuevamente.",
      true,
      503,
    );
  }

  if (!response.ok) {
    const retryable = response.status >= 500 || response.status === 429;
    emitMpAdapterLog({
      event: "mp.split.create",
      outcome: "error",
      orderId: input.orderId,
      organizationId: input.organizationId,
      mode,
      httpStatus: response.status,
      code: "GATEWAY_UNAVAILABLE",
      requestId: input.requestId,
      timestamp,
    });
    throw new MercadoPagoAdapterError(
      "GATEWAY_UNAVAILABLE",
      "Mercado Pago rechazó temporalmente la creación del checkout.",
      retryable,
      503,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = await response.json();
  } catch {
    throw new MercadoPagoAdapterError(
      "GATEWAY_RESPONSE_INVALID",
      "Respuesta JSON inválida recibida desde Mercado Pago.",
      true,
      502,
    );
  }

  if (!isPlainRecord(parsedJson)) {
    throw new MercadoPagoAdapterError(
      "GATEWAY_RESPONSE_INVALID",
      "Estructura de respuesta inválida recibida desde Mercado Pago.",
      true,
      502,
    );
  }

  const providerId = readStringOrNumericId(parsedJson, "id");
  if (!providerId) {
    throw new MercadoPagoAdapterError(
      "GATEWAY_RESPONSE_INVALID",
      "Mercado Pago no devolvió un identificador de operación válido.",
      false,
      502,
    );
  }

  const status = readStringField(parsedJson, "status") ?? "pending";
  const rawInitPoint = readStringField(parsedJson, "init_point");
  const initPoint = rawInitPoint && rawInitPoint.startsWith("https://") ? rawInitPoint : undefined;

  emitMpAdapterLog({
    event: "mp.split.create",
    outcome: "ok",
    orderId: input.orderId,
    organizationId: input.organizationId,
    mode,
    providerId,
    requestId: input.requestId,
    timestamp,
  });

  return {
    mode,
    providerId,
    ...(mode === "preference" ? { preferenceId: providerId } : {}),
    ...(initPoint ? { initPoint } : {}),
    status,
    buyerTotalCents: buyerTotalNum,
    applicationFeeCents: applicationFeeNum,
    applicationFeeDecimal,
    currency: "MXN",
  };
}

/**
 * Verificador HMAC-SHA256 oficial de Mercado Pago (`x-signature` + `x-request-id` + `data.id`).
 * - Manifest canónico: `id:${dataId};request-id:${requestId};ts:${ts};` (omitiendo `request-id`
 *   únicamente cuando viene ausente/vacío, rechazando fail-closed si faltan `ts`, `v1` o `data.id`).
 * - Bloquea inyección de delimitadores `;` en `data.id` / `x-request-id`.
 * - Comparación en tiempo constante + ventana anti-replay estricta `<= 300s`.
 */
export async function verifyMercadoPagoWebhookSignature(
  input: VerifyMercadoPagoSignatureInput,
): Promise<VerifyMercadoPagoSignatureResult> {
  const secret = input.webhookSecret?.trim() ?? "";
  if (secret.length === 0) {
    return { ok: false, reason: "missing_webhook_secret" };
  }

  const rawHeader = input.signatureHeader?.trim() ?? "";
  if (rawHeader.length === 0) {
    return { ok: false, reason: "missing_signature_header" };
  }
  if (rawHeader.length > MP_MAX_SIGNATURE_HEADER_LEN) {
    return { ok: false, reason: "malformed_signature_header" };
  }

  const rawDataId = input.dataId?.trim() ?? "";
  if (rawDataId.length === 0) {
    return { ok: false, reason: "missing_data_id" };
  }
  if (!MP_DATA_ID_RE.test(rawDataId)) {
    return { ok: false, reason: "malformed_manifest_field" };
  }
  const normalizedDataId = rawDataId.toLowerCase();

  const rawRequestId = input.requestIdHeader?.trim() ?? "";
  if (rawRequestId.length > 0 && !MP_REQUEST_ID_RE.test(rawRequestId)) {
    return { ok: false, reason: "malformed_manifest_field" };
  }

  const segments = rawHeader.split(",");
  if (segments.length > MP_MAX_SIGNATURE_PARTS) {
    return { ok: false, reason: "malformed_signature_header" };
  }

  let tsRaw: string | null = null;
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

    if (key === "ts") {
      if (tsRaw !== null) {
        return { ok: false, reason: "malformed_signature_header" };
      }
      if (!MP_TS_SECONDS_RE.test(val) && !MP_TS_MILLIS_RE.test(val)) {
        return { ok: false, reason: "malformed_signature_header" };
      }
      tsRaw = val;
    } else if (key === "v1") {
      if (v1Candidates.length >= MP_MAX_V1_CANDIDATES) {
        return { ok: false, reason: "malformed_signature_header" };
      }
      const decoded = hex64ToBytes(val);
      if (!decoded) {
        return { ok: false, reason: "malformed_signature_header" };
      }
      v1Candidates.push(decoded);
    }
  }

  if (tsRaw === null || v1Candidates.length === 0) {
    return { ok: false, reason: "malformed_signature_header" };
  }

  const parsedTs = Number(tsRaw);
  if (!Number.isSafeInteger(parsedTs) || parsedTs <= 0) {
    return { ok: false, reason: "malformed_signature_header" };
  }
  const timestampSec = tsRaw.length === 13 ? Math.floor(parsedTs / 1_000) : parsedTs;

  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1_000);
  const toleranceSec = Math.min(
    Math.max(
      Math.floor(input.toleranceSeconds ?? MP_DEFAULT_TOLERANCE_SECONDS),
      1,
    ),
    MP_MAX_TOLERANCE_SECONDS,
  );

  if (Math.abs(nowSec - timestampSec) > toleranceSec) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }

  // Manifest canónico MP: omitir `request-id` solo si está vacío; `id` y `ts` son obligatorios
  const manifestParts: string[] = [`id:${normalizedDataId};`];
  if (rawRequestId.length > 0) {
    manifestParts.push(`request-id:${rawRequestId};`);
  }
  manifestParts.push(`ts:${tsRaw};`);
  const manifest = manifestParts.join("");

  const expectedMac = await computeHmacSha256Raw(secret, manifest);
  let matched = 0;
  for (const candidate of v1Candidates) {
    if (timingSafeEqualFixedBytes(expectedMac, candidate)) {
      matched |= 1;
    }
  }

  if (matched !== 1) {
    return { ok: false, reason: "signature_mismatch" };
  }

  return { ok: true, timestampSec, manifest };
}
