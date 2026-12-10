/**
 * F1-006 (🔴 Tier Rojo) — Webhook Mercado Pago Split Idempotente con Verificación HMAC Fail-Closed.
 *
 * Invariantes de seguridad:
 * 1. Lee `await c.req.text()` raw ANTES de parsear JSON (tamaño máximo acotado 256 KB).
 * 2. Verifica `x-signature` (`ts=<ts>,v1=<hex>`) + `x-request-id` + `data.id` con WebCrypto HMAC-SHA256
 *    sobre el manifest canónico `id:${dataId};request-id:${requestId};ts:${ts};` en tiempo constante
 *    y tolerancia `<= 300s`. Rechaza fail-closed (`401 WEBHOOK_SIGNATURE_INVALID`) si falta secreto,
 *    firma, timestamp fuera de ventana, `data.id` ausente o discrepancia entre query `?data.id=` y body `data.id`.
 * 3. Deduplicación atómica anti-TOCTOU por `("mercadopago", externalEventId)` resistente a ráfagas `Promise.all`.
 * 4. Validación estricta de monto (`decimalToCentsStrict(transaction_amount) === order.buyerTotalCents`, cero float)
 *    y moneda (`MXN`) antes de marcar `paid` -> `422 AMOUNT_MISMATCH` + audit log sin marcar `paid`.
 * 5. Cero PII y cero secretos en logs JSON estructurados.
 */

import { generateUuidV7, isValidUuid } from "@eventos/ticketing-domain";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  centsToDecimalString,
  decimalToCentsStrict,
  verifyMercadoPagoWebhookSignature,
} from "../../adapters/mercadopago";
import { utf8Encode } from "../../auth/crypto";
import { readOptionalEnvValue } from "../../auth/types";
import type { OnboardingStore } from "../v1/orgs-onboarding";
import type {
  CheckoutAppEnv,
  CheckoutOrderRecord,
  CheckoutStore,
  OnOrderDisputedCallback,
  OnOrderPaidCallback,
  OnOrderRefundedCallback,
  OnResalePaymentFailedCallback,
  OnResalePaymentSettledCallback,
  StoredWebhookEventRecord,
  WebhookInFlightResult,
} from "../v1/checkout";

const MAX_WEBHOOK_BODY_BYTES = 256 * 1_024;
const MAX_EXTERNAL_ID_LEN = 128;
const MP_PAYMENTS_API_BASE_URL = "https://api.mercadopago.com/v1/payments";
const MP_PAYMENT_LOOKUP_TIMEOUT_MS = 8_000;

interface MercadoPagoWebhookPaymentDetails {
  readonly id: string;
  readonly status: string;
  readonly transactionAmount?: number | string | undefined;
  readonly currencyId?: string | undefined;
  readonly externalReference?: string | undefined;
  readonly collectorId?: string | number | undefined;
  readonly applicationFee?: number | string | undefined;
}

export type FetchMercadoPagoPaymentFn = (input: {
  readonly paymentId: string;
}) => Promise<MercadoPagoWebhookPaymentDetails | null>;

export interface MercadoPagoWebhookHandlerOptions {
  readonly store: CheckoutStore;
  readonly onboardingStore?: OnboardingStore | undefined;
  readonly mpWebhookSecretOverride?: string | undefined;
  readonly fetchMercadoPagoPayment?: FetchMercadoPagoPaymentFn | undefined;
  readonly onOrderPaid?: OnOrderPaidCallback | undefined;
  readonly onOrderDisputed?: OnOrderDisputedCallback | undefined;
  readonly onOrderRefunded?: OnOrderRefundedCallback | undefined;
  readonly onResalePaymentSettled?: OnResalePaymentSettledCallback | undefined;
  readonly onResalePaymentFailed?: OnResalePaymentFailedCallback | undefined;
  readonly toleranceSeconds?: number | undefined;
  readonly now?: (() => number) | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const val: unknown = Reflect.get(obj, key);
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function readStringOrIntField(obj: Record<string, unknown>, key: string): string | undefined {
  const val: unknown = Reflect.get(obj, key);
  if (typeof val === "string" && val.trim().length > 0) return val.trim();
  if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) return String(val);
  return undefined;
}

function resolveRequestId(c: Context<CheckoutAppEnv>): string {
  const existing = c.get("requestId");
  if (typeof existing === "string" && existing.length > 0) return existing;
  const fresh = generateUuidV7();
  c.set("requestId", fresh);
  return fresh;
}

function webhookErrorResponse(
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

function emitMpWebhookLog(payload: {
  readonly event: string;
  readonly outcome: "allow" | "deny" | "error";
  readonly externalEventId?: string | undefined;
  readonly eventType?: string | undefined;
  readonly orderId?: string | undefined;
  readonly reason?: string | undefined;
  readonly expectedCents?: string | undefined;
  readonly receivedCents?: string | undefined;
  readonly expectedCurrency?: string | undefined;
  readonly receivedCurrency?: string | undefined;
  readonly requestId: string;
  readonly timestamp: string;
}): void {
  // Jamás loggear secretos, x-signature ni PII (ADR-010)
  console.info(
    JSON.stringify({
      service: "eventos-api-core",
      domain: "webhooks.mercadopago",
      provider: "mercadopago",
      ...payload,
    }),
  );
}

function resolveOrderSafely(
  store: CheckoutStore,
  paymentId: string,
  externalReference: string | undefined,
):
  | { readonly ok: true; readonly order: CheckoutOrderRecord | null }
  | { readonly ok: false; readonly reason: "order_reference_mismatch" } {
  const byIntent = store.getOrderByGatewayIntentId(paymentId);
  const byExternalRef =
    externalReference && isValidUuid(externalReference)
      ? store.getOrderById(externalReference)
      : null;

  if (byIntent && byExternalRef && byIntent.id !== byExternalRef.id) {
    return { ok: false, reason: "order_reference_mismatch" };
  }

  const resolved = byExternalRef ?? byIntent;
  // En mode === "payment" (sin mpPreferenceId), gatewayIntentId es el paymentId autoritativo de MP
  if (
    resolved &&
    !resolved.mpPreferenceId &&
    resolved.gatewayIntentId &&
    resolved.gatewayIntentId !== paymentId
  ) {
    return { ok: false, reason: "order_reference_mismatch" };
  }

  return { ok: true, order: resolved };
}

function extractApplicationFeeFromMpPayload(
  body: Record<string, unknown>,
): number | string | undefined {
  const directFee: unknown = Reflect.get(body, "application_fee");
  if (typeof directFee === "number" || typeof directFee === "string") {
    return directFee;
  }

  // Mercado Pago reporta comisiones de marketplace en `fee_details` (type: "application_fee")
  // o en `charges_details` (type: "fee", name: "application_fee" | "marketplace_fee")
  const feeDetails: unknown = Reflect.get(body, "fee_details");
  if (Array.isArray(feeDetails)) {
    let totalFeeCents = 0n;
    let found = false;
    for (const item of feeDetails) {
      if (!isPlainRecord(item)) continue;
      const type = readStringField(item, "type")?.toLowerCase();
      if (type === "application_fee" || type === "marketplace_fee") {
        const rawAmt: unknown = Reflect.get(item, "amount");
        const parsed = decimalToCentsStrict(
          typeof rawAmt === "number" || typeof rawAmt === "string" ? rawAmt : undefined,
        );
        if (parsed !== null) {
          totalFeeCents += parsed;
          found = true;
        }
      }
    }
    if (found) {
      return centsToDecimalString(totalFeeCents as Parameters<typeof centsToDecimalString>[0]);
    }
  }

  const chargesDetails: unknown = Reflect.get(body, "charges_details");
  if (Array.isArray(chargesDetails)) {
    let totalFeeCents = 0n;
    let found = false;
    for (const item of chargesDetails) {
      if (!isPlainRecord(item)) continue;
      const type = readStringField(item, "type")?.toLowerCase();
      const name = readStringField(item, "name")?.toLowerCase();
      if (type === "fee" && (name === "application_fee" || name === "marketplace_fee")) {
        const amountsField: unknown = Reflect.get(item, "amounts");
        const rawAmt: unknown = isPlainRecord(amountsField)
          ? Reflect.get(amountsField, "original")
          : Reflect.get(item, "amount");
        const parsed = decimalToCentsStrict(
          typeof rawAmt === "number" || typeof rawAmt === "string" ? rawAmt : undefined,
        );
        if (parsed !== null) {
          totalFeeCents += parsed;
          found = true;
        }
      }
    }
    if (found) {
      return centsToDecimalString(totalFeeCents as Parameters<typeof centsToDecimalString>[0]);
    }
  }

  return undefined;
}

async function fetchMercadoPagoPaymentAuthoritative(
  paymentId: string,
  accessToken: string,
): Promise<
  | { readonly ok: true; readonly payment: MercadoPagoWebhookPaymentDetails | null }
  | { readonly ok: false; readonly reason: string }
> {
  let response: Response;
  try {
    response = await globalThis.fetch(
      `${MP_PAYMENTS_API_BASE_URL}/${encodeURIComponent(paymentId)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(MP_PAYMENT_LOOKUP_TIMEOUT_MS),
      },
    );
  } catch {
    return { ok: false, reason: "mp_lookup_network_or_timeout" };
  }

  if (response.status === 404) {
    return { ok: true, payment: null };
  }
  if (!response.ok) {
    return { ok: false, reason: `mp_lookup_http_${response.status}` };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "mp_lookup_invalid_json" };
  }
  if (!isPlainRecord(body)) {
    return { ok: false, reason: "mp_lookup_malformed_payload" };
  }

  const id = readStringOrIntField(body, "id") ?? paymentId;
  const status = readStringField(body, "status");
  if (!status) {
    return { ok: false, reason: "mp_lookup_missing_status" };
  }
  const rawAmount: unknown = Reflect.get(body, "transaction_amount");
  const transactionAmount =
    typeof rawAmount === "number" || typeof rawAmount === "string" ? rawAmount : undefined;
  const currencyId = readStringField(body, "currency_id");
  const externalReference = readStringField(body, "external_reference");
  const collectorId = readStringOrIntField(body, "collector_id");
  const applicationFee = extractApplicationFeeFromMpPayload(body);

  return {
    ok: true,
    payment: {
      id,
      status,
      transactionAmount,
      currencyId,
      externalReference,
      collectorId,
      applicationFee,
    },
  };
}

export function createMercadoPagoWebhookHandler(options: MercadoPagoWebhookHandlerOptions) {
  const nowFn = options.now ?? (() => Date.now());

  return async (c: Context<CheckoutAppEnv>): Promise<Response> => {
    const requestId = resolveRequestId(c);
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Leer raw body ANTES de cualquier parseo JSON y acotar tamaño (anti-DoS)
    let rawBody: string;
    try {
      rawBody = await c.req.text();
    } catch {
      return webhookErrorResponse(c, 400, "VALIDATION_ERROR", "No se pudo leer el cuerpo HTTP.", false);
    }

    if (utf8Encode(rawBody).byteLength > MAX_WEBHOOK_BODY_BYTES) {
      return webhookErrorResponse(
        c,
        413,
        "PAYLOAD_TOO_LARGE",
        "El cuerpo del webhook excede el tamaño máximo permitido.",
        false,
      );
    }

    const queryDataId = c.req.query("data.id")?.trim();
    const signatureHeader = c.req.header("x-signature");
    const mpRequestIdHeader = c.req.header("x-request-id");
    const webhookSecret =
      options.mpWebhookSecretOverride ?? readOptionalEnvValue(c.env, "MP_WEBHOOK_SECRET");

    // Pre-parseo seguro solo para extraer `data.id` y prevenir discrepancia query vs body
    let parsedJson: unknown = null;
    let jsonParseOk = false;
    try {
      parsedJson = JSON.parse(rawBody);
      jsonParseOk = true;
    } catch {
      // jsonParseOk permanece false; se valida fail-closed tras verificar HMAC
    }

    let bodyDataId: string | undefined;
    if (jsonParseOk && isPlainRecord(parsedJson)) {
      const dataField: unknown = Reflect.get(parsedJson, "data");
      if (isPlainRecord(dataField)) {
        bodyDataId = readStringOrIntField(dataField, "id");
      }
    }

    // Anti-spoofing: si llegan ambos `data.id` (query y body), deben coincidir exactamente
    if (
      queryDataId &&
      bodyDataId &&
      queryDataId.toLowerCase() !== bodyDataId.toLowerCase()
    ) {
      emitMpWebhookLog({
        event: "webhook.signature.rejected",
        outcome: "deny",
        reason: "data_id_query_body_mismatch",
        requestId,
        timestamp: nowIso,
      });
      return webhookErrorResponse(
        c,
        401,
        "WEBHOOK_SIGNATURE_INVALID",
        "Firma HMAC de webhook Mercado Pago inválida o inconsistente.",
        false,
      );
    }

    const effectiveDataId = queryDataId || bodyDataId;

    // 2. Verificación HMAC fail-closed (`x-signature` + `x-request-id` + `data.id`)
    const sigResult = await verifyMercadoPagoWebhookSignature({
      signatureHeader,
      requestIdHeader: mpRequestIdHeader,
      dataId: effectiveDataId,
      webhookSecret,
      nowMs,
      toleranceSeconds: options.toleranceSeconds,
    });

    if (!sigResult.ok) {
      emitMpWebhookLog({
        event: "webhook.signature.rejected",
        outcome: "deny",
        reason: sigResult.reason,
        requestId,
        timestamp: nowIso,
      });
      return webhookErrorResponse(
        c,
        401,
        "WEBHOOK_SIGNATURE_INVALID",
        "Firma HMAC de webhook Mercado Pago inválida o fuera de ventana.",
        false,
      );
    }

    // 3. Validar estructura JSON autenticada
    if (!jsonParseOk || !isPlainRecord(parsedJson) || !effectiveDataId) {
      return webhookErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Payload JSON de webhook Mercado Pago malformado.",
        false,
      );
    }

    const externalEventId = readStringOrIntField(parsedJson, "id");
    const eventType =
      readStringField(parsedJson, "action") ??
      readStringField(parsedJson, "type") ??
      "payment.updated";

    if (!externalEventId || externalEventId.length > MAX_EXTERNAL_ID_LEN) {
      return webhookErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Identificador de evento Mercado Pago ausente o inválido.",
        false,
      );
    }

    // 4. AUD1-06: Deduplicación atómica anti-TOCTOU basada EXCLUSIVAMENTE en campos autenticados por HMAC
    // (`effectiveDataId`, `x-request-id`, `ts`), jamás en el `id` JSON sin firmar del cuerpo.
    const hmacDedupKey = `${effectiveDataId.toLowerCase()}:${mpRequestIdHeader?.trim() ?? ""}:${sigResult.timestampSec}`;
    const acquisition = options.store.beginWebhookProcessing("mercadopago", hmacDedupKey);

    if (acquisition.status === "duplicate") {
      emitMpWebhookLog({
        event: "webhook.deduplicated",
        outcome: "allow",
        externalEventId,
        eventType,
        orderId: acquisition.record.orderId ?? undefined,
        requestId,
        timestamp: nowIso,
      });
      c.header("X-Request-Id", requestId);
      c.header("Cache-Control", "private, no-store");
      return c.json(
        {
          ok: true,
          deduplicated: true,
          provider: "mercadopago",
          eventId: externalEventId,
          eventType,
          orderId: acquisition.record.orderId,
        },
        200,
      );
    }

    if (acquisition.status === "in_flight") {
      const outcome = await acquisition.promise;
      if (outcome.ok) {
        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(
          {
            ok: true,
            deduplicated: true,
            provider: "mercadopago",
            eventId: outcome.eventId,
            eventType: outcome.eventType,
            orderId: outcome.orderId,
            orderStatus: outcome.orderStatus,
          },
          200,
        );
      }
      return webhookErrorResponse(
        c,
        outcome.status,
        outcome.code,
        outcome.message,
        outcome.retryable,
        outcome.details,
      );
    }

    // 5. Primer dueño atómico: resolver pago autoritativo y ejecutar transición
    let inFlightResult: WebhookInFlightResult = {
      ok: false,
      status: 500,
      code: "INTERNAL_ERROR",
      message: "Error interno al procesar webhook Mercado Pago.",
      retryable: true,
    };
    let recordToPersist: StoredWebhookEventRecord | undefined;

    try {
      const dataField: unknown = Reflect.get(parsedJson, "data");
      const dataObj = isPlainRecord(dataField) ? dataField : {};

      let paymentDetails: MercadoPagoWebhookPaymentDetails | null = null;
      if (options.fetchMercadoPagoPayment) {
        paymentDetails = await options.fetchMercadoPagoPayment({ paymentId: effectiveDataId });
      } else {
        const mpAccessToken = readOptionalEnvValue(c.env, "MP_ACCESS_TOKEN");
        const environment = readOptionalEnvValue(c.env, "ENVIRONMENT") ?? "production";
        const isLocalDev = environment === "development" || environment === "test";

        if (mpAccessToken) {
          const fetched = await fetchMercadoPagoPaymentAuthoritative(effectiveDataId, mpAccessToken);
          if (!fetched.ok) {
            emitMpWebhookLog({
              event: "webhook.authoritative_lookup_failed",
              outcome: "error",
              externalEventId,
              eventType,
              reason: fetched.reason,
              requestId,
              timestamp: nowIso,
            });
            inFlightResult = {
              ok: false,
              status: 503,
              code: "GATEWAY_UNAVAILABLE",
              message:
                "No se pudo verificar el estado autoritativo del pago en Mercado Pago.",
              retryable: true,
            };
            return webhookErrorResponse(
              c,
              503,
              "GATEWAY_UNAVAILABLE",
              "No se pudo verificar el estado autoritativo del pago en Mercado Pago.",
              true,
            );
          }
          paymentDetails = fetched.payment;
        } else if (!isLocalDev) {
          // Fail-closed fuera de development/test (production/staging/preview/unset):
          // x-signature de MP no autentica el JSON body, por lo que siempre se exige consulta server-to-server.
          emitMpWebhookLog({
            event: "webhook.authoritative_lookup_missing",
            outcome: "error",
            externalEventId,
            eventType,
            reason: "mp_authoritative_fetch_required_non_dev",
            requestId,
            timestamp: nowIso,
          });
          inFlightResult = {
            ok: false,
            status: 503,
            code: "GATEWAY_UNAVAILABLE",
            message:
              "No se pudo verificar el estado autoritativo del pago en Mercado Pago.",
            retryable: true,
          };
          return webhookErrorResponse(
            c,
            503,
            "GATEWAY_UNAVAILABLE",
            "No se pudo verificar el estado autoritativo del pago en Mercado Pago.",
            true,
          );
        } else {
          const inlineStatus = readStringField(dataObj, "status");
          const rawAmount: unknown = Reflect.get(dataObj, "transaction_amount");
          const inlineAmount =
            typeof rawAmount === "number" || typeof rawAmount === "string" ? rawAmount : undefined;
          const inlineCurrency = readStringField(dataObj, "currency_id");
          const inlineExtRef = readStringField(dataObj, "external_reference");
          const inlineCollectorId = readStringOrIntField(dataObj, "collector_id");
          const inlineAppFee = extractApplicationFeeFromMpPayload(dataObj);

          const isChargebackEvent =
            eventType.toLowerCase().includes("chargeback") ||
            readStringField(parsedJson, "type") === "chargebacks";

          paymentDetails = {
            id: effectiveDataId,
            status: inlineStatus ?? (isChargebackEvent ? "charged_back" : "unknown"),
            transactionAmount: inlineAmount,
            currencyId: inlineCurrency,
            externalReference: inlineExtRef,
            collectorId: inlineCollectorId,
            applicationFee: inlineAppFee,
          };
        }
      }

      if (!paymentDetails) {
        recordToPersist = {
          id: generateUuidV7(nowMs),
          provider: "mercadopago",
          externalEventId,
          eventType,
          orderId: null,
          processedAt: nowIso,
        };
        inFlightResult = {
          ok: true,
          eventId: externalEventId,
          eventType,
          orderId: null,
          orderStatus: null,
          ignored: true,
        };
        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(
          {
            ok: true,
            deduplicated: false,
            ignored: true,
            provider: "mercadopago",
            eventId: externalEventId,
            eventType,
          },
          200,
        );
      }

      const lookup = resolveOrderSafely(
        options.store,
        paymentDetails.id,
        paymentDetails.externalReference,
      );
      if (!lookup.ok) {
        emitMpWebhookLog({
          event: "webhook.amount_mismatch",
          outcome: "deny",
          externalEventId,
          eventType,
          reason: lookup.reason,
          requestId,
          timestamp: nowIso,
        });
        inFlightResult = {
          ok: false,
          status: 422,
          code: "AMOUNT_MISMATCH",
          message: "Referencia externa de Mercado Pago inconsistente con la orden.",
          retryable: false,
        };
        return webhookErrorResponse(
          c,
          422,
          "AMOUNT_MISMATCH",
          "Referencia externa de Mercado Pago inconsistente con la orden.",
          false,
        );
      }

      const order = lookup.order;
      if (!order) {
        const normalizedResaleStatus = paymentDetails.status.toLowerCase();
        const rawRef = paymentDetails.externalReference?.trim();
        const resaleOrderId =
          rawRef && rawRef.startsWith("resale:")
            ? rawRef.slice("resale:".length)
            : rawRef && isValidUuid(rawRef)
              ? rawRef
              : undefined;
        if (resaleOrderId && isValidUuid(resaleOrderId)) {
          if (normalizedResaleStatus === "approved" && options.onResalePaymentSettled) {
            const receivedCents = decimalToCentsStrict(paymentDetails.transactionAmount);
            if (receivedCents === null || !paymentDetails.currencyId) {
              inFlightResult = {
                ok: false,
                status: 422,
                code: "AMOUNT_MISMATCH",
                message: "Monto o moneda ausentes para liquidar la reventa oficial.",
                retryable: false,
              };
              return webhookErrorResponse(
                c,
                422,
                "AMOUNT_MISMATCH",
                "Monto o moneda ausentes para liquidar la reventa oficial.",
                false,
              );
            }
            const settled = await options.onResalePaymentSettled(
              {
                resaleOrderId,
                provider: "mercadopago",
                externalEventId,
                externalTxId: paymentDetails.id,
                receivedAmountCents: receivedCents,
                currency: paymentDetails.currencyId.toUpperCase(),
                paidAt: nowIso,
                paidAtMs: nowMs,
              },
              c.env,
            );
            if (settled.handled) {
              if (!settled.ok) {
                inFlightResult = {
                  ok: false,
                  status: settled.status,
                  code: settled.code,
                  message: settled.message,
                  retryable: settled.retryable,
                };
                return webhookErrorResponse(
                  c,
                  settled.status,
                  settled.code,
                  settled.message,
                  settled.retryable,
                );
              }
              recordToPersist = {
                id: generateUuidV7(nowMs),
                provider: "mercadopago",
                externalEventId,
                eventType,
                orderId: resaleOrderId,
                processedAt: nowIso,
              };
              inFlightResult = {
                ok: true,
                eventId: externalEventId,
                eventType,
                orderId: resaleOrderId,
                orderStatus: "paid",
              };
              c.header("X-Request-Id", requestId);
              c.header("Cache-Control", "private, no-store");
              return c.json(
                {
                  ok: true,
                  deduplicated: false,
                  provider: "mercadopago",
                  eventId: externalEventId,
                  eventType,
                  resaleOrderId,
                  listingId: settled.listingId,
                  newTicketId: settled.newTicketId,
                  orderStatus: "paid",
                },
                200,
              );
            }
          } else if (
            (normalizedResaleStatus === "rejected" ||
              normalizedResaleStatus === "cancelled" ||
              normalizedResaleStatus === "expired") &&
            options.onResalePaymentFailed
          ) {
            await options.onResalePaymentFailed(
              {
                resaleOrderId,
                provider: "mercadopago",
                externalEventId,
                reason: normalizedResaleStatus,
                failedAt: nowIso,
                failedAtMs: nowMs,
              },
              c.env,
            );
          }
        }

        recordToPersist = {
          id: generateUuidV7(nowMs),
          provider: "mercadopago",
          externalEventId,
          eventType,
          orderId: null,
          processedAt: nowIso,
        };
        inFlightResult = {
          ok: true,
          eventId: externalEventId,
          eventType,
          orderId: null,
          orderStatus: null,
          ignored: true,
        };
        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(
          {
            ok: true,
            deduplicated: false,
            ignored: true,
            provider: "mercadopago",
            eventId: externalEventId,
            eventType,
          },
          200,
        );
      }

      const normalizedStatus = paymentDetails.status.toLowerCase();

      if (normalizedStatus === "approved") {
        // AUD1-06: Verificación estricta de pasarela, monto, moneda, collector_id y application_fee (enteros Cents)
        const gatewayMatches = order.gateway === "mercadopago";
        const receivedCents = decimalToCentsStrict(paymentDetails.transactionAmount);
        const amountMatches = receivedCents !== null && receivedCents === order.buyerTotalCents;
        const currencyMatches =
          paymentDetails.currencyId !== undefined &&
          paymentDetails.currencyId.toUpperCase() === order.currency.toUpperCase();

        const orgMpAccount =
          options.onboardingStore?.getPaymentAccount(order.organizationId, "mercadopago") ??
          options.store.getPaymentAccount(order.organizationId, "mercadopago");
        // Fail-closed: usar snapshot inmutable de expectedCollectorId de la orden o cuenta activa (jamás fail-open si null)
        const expectedCollectorId =
          order.expectedCollectorId ?? orgMpAccount?.externalAccountId ?? null;
        const collectorMatches =
          expectedCollectorId !== null &&
          paymentDetails.collectorId !== undefined &&
          String(paymentDetails.collectorId).trim() === expectedCollectorId;

        const receivedFeeCents =
          paymentDetails.applicationFee !== undefined
            ? decimalToCentsStrict(paymentDetails.applicationFee)
            : null;
        const applicationFeeMatches =
          order.applicationFeeCents === 0n
            ? paymentDetails.applicationFee === undefined || receivedFeeCents === 0n
            : receivedFeeCents !== null && receivedFeeCents === order.applicationFeeCents;

        if (
          !gatewayMatches ||
          !amountMatches ||
          !currencyMatches ||
          !collectorMatches ||
          !applicationFeeMatches
        ) {
          emitMpWebhookLog({
            event: "webhook.amount_mismatch",
            outcome: "deny",
            externalEventId,
            eventType,
            orderId: order.id,
            reason: !gatewayMatches
              ? "gateway_mismatch"
              : !amountMatches
                ? "transaction_amount_mismatch"
                : !currencyMatches
                  ? "currency_mismatch"
                  : !collectorMatches
                    ? "collector_id_mismatch"
                    : "application_fee_mismatch",
            expectedCents: !applicationFeeMatches
              ? order.applicationFeeCents.toString()
              : order.buyerTotalCents.toString(),
            receivedCents: !applicationFeeMatches
              ? receivedFeeCents !== null
                ? receivedFeeCents.toString()
                : "invalid_or_missing"
              : receivedCents !== null
                ? receivedCents.toString()
                : "invalid_or_missing",
            expectedCurrency: order.currency,
            receivedCurrency: paymentDetails.currencyId ?? "missing",
            requestId,
            timestamp: nowIso,
          });
          inFlightResult = {
            ok: false,
            status: 422,
            code: "AMOUNT_MISMATCH",
            message:
              "El monto, moneda, collector_id o application_fee reportados por Mercado Pago no coinciden con la orden autorizada.",
            retryable: false,
          };
          return webhookErrorResponse(
            c,
            422,
            "AMOUNT_MISMATCH",
            "El monto, moneda, collector_id o application_fee reportados por Mercado Pago no coinciden con la orden autorizada.",
            false,
          );
        }

        const transition = options.store.transitionOrderStatus(order.id, "paid", {
          updatedAt: nowIso,
          paidAt: nowIso,
          externalPaymentTxId: paymentDetails.id,
        });

        if (transition?.transitioned) {
          if (options.onOrderPaid) {
            try {
              await options.onOrderPaid({
                orderId: order.id,
                orderCode: order.orderCode,
                holdId: order.holdId,
                eventId: order.eventId,
                organizationId: order.organizationId,
                gateway: order.gateway,
                externalTxId: paymentDetails.id,
                buyerTotalCents: order.buyerTotalCents,
                applicationFeeCents: order.applicationFeeCents,
                organizerNetCents: order.organizerNetCents,
                rpCode: order.rpCode,
                buyerUserId: order.buyerUserId ?? null,
                buyerEmail: order.buyerEmail,
                buyerName: order.buyerName,
                paidAt: nowIso,
              }, c.env);
            } catch (cbErr) {
              if (
                transition.previousStatus === "pending_payment" ||
                transition.previousStatus === "pending_spei"
              ) {
                options.store.revertPaidTransitionOnCallbackError(
                  order.id,
                  transition.previousStatus,
                  nowIso,
                );
              }
              throw cbErr;
            }
          }
          emitMpWebhookLog({
            event: "webhook.order.paid",
            outcome: "allow",
            externalEventId,
            eventType,
            orderId: order.id,
            requestId,
            timestamp: nowIso,
          });
        } else if (
          transition &&
          (transition.previousStatus === "expired" || transition.previousStatus === "failed")
        ) {
          emitMpWebhookLog({
            event: "webhook.late_payment_on_closed_order",
            outcome: "deny",
            externalEventId,
            eventType,
            orderId: order.id,
            reason: `previous_status_${transition.previousStatus}`,
            requestId,
            timestamp: nowIso,
          });
        }
      } else if (normalizedStatus === "rejected") {
        if (order.gateway === "mercadopago") {
          options.store.transitionOrderStatus(order.id, "failed", { updatedAt: nowIso });
          emitMpWebhookLog({
            event: "webhook.order.failed",
            outcome: "allow",
            externalEventId,
            eventType,
            orderId: order.id,
            requestId,
            timestamp: nowIso,
          });
        }
      } else if (normalizedStatus === "cancelled" || normalizedStatus === "expired") {
        if (order.gateway === "mercadopago") {
          options.store.transitionOrderStatus(order.id, "expired", { updatedAt: nowIso });
          emitMpWebhookLog({
            event: "webhook.order.expired",
            outcome: "allow",
            externalEventId,
            eventType,
            orderId: order.id,
            requestId,
            timestamp: nowIso,
          });
        }
      } else if (normalizedStatus === "charged_back" || normalizedStatus === "in_mediation") {
        if (order.gateway === "mercadopago") {
          const transition = options.store.transitionOrderStatus(order.id, "disputed", {
            updatedAt: nowIso,
          });
          if (transition?.transitioned && options.onOrderDisputed) {
            try {
              await options.onOrderDisputed({
                orderId: order.id,
                orderCode: order.orderCode,
                eventId: order.eventId,
                organizationId: order.organizationId,
                provider: "mercadopago",
                externalEventId,
                reason: normalizedStatus,
                disputedAt: nowIso,
              }, c.env);
            } catch (cbErr) {
              options.store.revertTerminalTransitionOnCallbackError(
                order.id,
                transition.previousStatus,
                nowIso,
              );
              throw cbErr;
            }
          }
          emitMpWebhookLog({
            event: "webhook.order.disputed",
            outcome: "allow",
            externalEventId,
            eventType,
            orderId: order.id,
            reason: normalizedStatus,
            requestId,
            timestamp: nowIso,
          });
        }
      } else if (normalizedStatus === "refunded") {
        if (order.gateway === "mercadopago") {
          const transition = options.store.transitionOrderStatus(order.id, "refunded", {
            updatedAt: nowIso,
          });
          if (transition?.transitioned && options.onOrderRefunded) {
            try {
              await options.onOrderRefunded({
                orderId: order.id,
                orderCode: order.orderCode,
                eventId: order.eventId,
                organizationId: order.organizationId,
                provider: "mercadopago",
                externalEventId,
                refundedAt: nowIso,
              }, c.env);
            } catch (cbErr) {
              options.store.revertTerminalTransitionOnCallbackError(
                order.id,
                transition.previousStatus,
                nowIso,
              );
              throw cbErr;
            }
          }
          emitMpWebhookLog({
            event: "webhook.order.refunded",
            outcome: "allow",
            externalEventId,
            eventType,
            orderId: order.id,
            requestId,
            timestamp: nowIso,
          });
        }
      }

      recordToPersist = {
        id: generateUuidV7(nowMs),
        provider: "mercadopago",
        externalEventId,
        eventType,
        orderId: order.id,
        processedAt: nowIso,
      };
      inFlightResult = {
        ok: true,
        eventId: externalEventId,
        eventType,
        orderId: order.id,
        orderStatus: order.status,
      };

      c.header("X-Request-Id", requestId);
      c.header("Cache-Control", "private, no-store");
      return c.json(
        {
          ok: true,
          deduplicated: false,
          provider: "mercadopago",
          eventId: externalEventId,
          eventType,
          orderId: order.id,
          orderStatus: order.status,
        },
        200,
      );
    } catch {
      inFlightResult = {
        ok: false,
        status: 500,
        code: "INTERNAL_ERROR",
        message: "Error interno al procesar webhook Mercado Pago.",
        retryable: true,
      };
      return webhookErrorResponse(
        c,
        500,
        "INTERNAL_ERROR",
        "Error interno al procesar webhook Mercado Pago.",
        true,
      );
    } finally {
      acquisition.complete(inFlightResult, recordToPersist);
    }
  };
}
