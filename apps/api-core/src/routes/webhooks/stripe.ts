/**
 * F1-006 (🔴 Tier Rojo) — Webhook Stripe Connect Idempotente con Verificación HMAC Fail-Closed.
 *
 * Invariantes de seguridad:
 * 1. Lee `await c.req.text()` raw ANTES de parsear JSON (tamaño máximo acotado 256 KB).
 * 2. Verifica `Stripe-Signature` (`t=<unix>,v1=<hex>`) con WebCrypto HMAC-SHA256 en tiempo constante
 *    y ventana anti-replay estricta `<= 300s`; fail-closed `401 WEBHOOK_SIGNATURE_INVALID` si falta secreto o firma.
 * 3. Deduplicación atómica anti-TOCTOU por `("stripe", externalEventId)` resistente a ráfagas `Promise.all`.
 * 4. Validación estricta de monto (`amount_received === order.buyerTotalCents`), moneda (`mxn`) y
 *    `application_fee_amount` (cuando se informa) antes de marcar `paid` -> `422 AMOUNT_MISMATCH` + audit log.
 * 5. Cero PII y cero secretos/cabeceras de firma en logs JSON estructurados.
 */

import { cents, generateUuidV7, isValidUuid } from "@eventos/ticketing-domain";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { verifyStripeWebhookSignature } from "../../adapters/stripe";
import { utf8Encode } from "../../auth/crypto";
import { readOptionalEnvValue } from "../../auth/types";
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

export interface StripeWebhookHandlerOptions {
  readonly store: CheckoutStore;
  readonly stripeWebhookSecretOverride?: string | readonly string[] | undefined;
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

function readSafeNonNegIntField(obj: Record<string, unknown>, key: string): number | undefined {
  const val: unknown = Reflect.get(obj, key);
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 0 ? val : undefined;
}

type ParsedApplicationFeeField =
  | { readonly kind: "absent" }
  | { readonly kind: "null" }
  | { readonly kind: "valid"; readonly value: number }
  | { readonly kind: "invalid" };

function parseApplicationFeeField(obj: Record<string, unknown>): ParsedApplicationFeeField {
  if (!Object.prototype.hasOwnProperty.call(obj, "application_fee_amount")) {
    return { kind: "absent" };
  }
  const val: unknown = Reflect.get(obj, "application_fee_amount");
  if (val === null) return { kind: "null" };
  if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) {
    return { kind: "valid", value: val };
  }
  return { kind: "invalid" };
}

function readMetadataOrderId(obj: Record<string, unknown>): string | undefined {
  const meta: unknown = Reflect.get(obj, "metadata");
  if (!isPlainRecord(meta)) return undefined;
  const orderId = readStringField(meta, "order_id");
  return orderId && isValidUuid(orderId) ? orderId : undefined;
}

function readMetadataResaleOrderId(obj: Record<string, unknown>): string | undefined {
  const meta: unknown = Reflect.get(obj, "metadata");
  if (!isPlainRecord(meta)) return undefined;
  const resaleOrderId = readStringField(meta, "resale_order_id");
  return resaleOrderId && isValidUuid(resaleOrderId) ? resaleOrderId : undefined;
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

function emitStripeWebhookLog(payload: {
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
  // Jamás loggear secretos, Stripe-Signature ni PII (ADR-010)
  console.info(
    JSON.stringify({
      service: "eventos-api-core",
      domain: "webhooks.stripe",
      provider: "stripe",
      ...payload,
    }),
  );
}

function resolveStripeSecrets(
  c: Context<CheckoutAppEnv>,
  override: string | readonly string[] | undefined,
): string | readonly string[] | undefined {
  if (override !== undefined) return override;
  const primary = readOptionalEnvValue(c.env, "STRIPE_WEBHOOK_SECRET");
  const previous = readOptionalEnvValue(c.env, "STRIPE_WEBHOOK_SECRET_PREVIOUS");
  if (primary && previous) return [primary, previous];
  return primary ?? previous;
}

function resolveOrderSafely(
  store: CheckoutStore,
  gatewayIntentId: string | undefined,
  metadataOrderId: string | undefined,
):
  | { readonly ok: true; readonly order: CheckoutOrderRecord | null }
  | { readonly ok: false; readonly reason: "order_reference_mismatch" } {
  const byIntent = gatewayIntentId ? store.getOrderByGatewayIntentId(gatewayIntentId) : null;
  const byMeta = metadataOrderId ? store.getOrderById(metadataOrderId) : null;

  if (byIntent && byMeta && byIntent.id !== byMeta.id) {
    return { ok: false, reason: "order_reference_mismatch" };
  }

  const order = byIntent ?? byMeta;
  if (order && gatewayIntentId && order.gatewayIntentId && order.gatewayIntentId !== gatewayIntentId) {
    return { ok: false, reason: "order_reference_mismatch" };
  }

  return { ok: true, order };
}

export function createStripeWebhookHandler(options: StripeWebhookHandlerOptions) {
  const nowFn = options.now ?? (() => Date.now());

  return async (c: Context<CheckoutAppEnv>): Promise<Response> => {
    const requestId = resolveRequestId(c);
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Leer raw body EXACTO antes de cualquier parseo JSON y acotar tamaño (anti-DoS)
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

    // 2. Verificación HMAC fail-closed sobre `${t}.${rawBody}` en tiempo constante
    const webhookSecret = resolveStripeSecrets(c, options.stripeWebhookSecretOverride);
    const signatureHeader = c.req.header("Stripe-Signature");
    const sigResult = await verifyStripeWebhookSignature({
      rawBody,
      signatureHeader,
      webhookSecret,
      nowMs,
      toleranceSeconds: options.toleranceSeconds,
    });

    if (!sigResult.ok) {
      emitStripeWebhookLog({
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
        "Firma HMAC de webhook Stripe inválida o fuera de ventana.",
        false,
      );
    }

    // 3. Parsear JSON del raw body ya autenticado criptográficamente
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return webhookErrorResponse(c, 400, "VALIDATION_ERROR", "JSON de webhook Stripe malformado.", false);
    }

    if (!isPlainRecord(parsedJson)) {
      return webhookErrorResponse(c, 400, "VALIDATION_ERROR", "Evento Stripe inválido.", false);
    }

    const externalEventId = readStringField(parsedJson, "id");
    const eventType = readStringField(parsedJson, "type");
    const dataWrapper: unknown = Reflect.get(parsedJson, "data");
    const dataObject: unknown = isPlainRecord(dataWrapper)
      ? Reflect.get(dataWrapper, "object")
      : undefined;

    if (
      !externalEventId ||
      externalEventId.length > MAX_EXTERNAL_ID_LEN ||
      !eventType ||
      eventType.length > MAX_EXTERNAL_ID_LEN ||
      !isPlainRecord(dataObject)
    ) {
      return webhookErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Estructura de evento Stripe incompleta (se requieren id, type y data.object).",
        false,
      );
    }

    // 4. Deduplicación idempotente atómica anti-TOCTOU por ("stripe", externalEventId)
    const acquisition = options.store.beginWebhookProcessing("stripe", externalEventId);

    if (acquisition.status === "duplicate") {
      emitStripeWebhookLog({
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
          provider: "stripe",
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
            provider: "stripe",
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

    // 5. Primer dueño atómico del evento: procesar transición de orden
    let inFlightResult: WebhookInFlightResult = {
      ok: false,
      status: 500,
      code: "INTERNAL_ERROR",
      message: "Error interno al procesar webhook Stripe.",
      retryable: true,
    };
    let recordToPersist: StoredWebhookEventRecord | undefined;

    try {
      if (eventType === "payment_intent.succeeded") {
        const piId = readStringField(dataObject, "id");
        const metadataOrderId = readMetadataOrderId(dataObject);
        const amountReceived = readSafeNonNegIntField(dataObject, "amount_received");
        const currency = readStringField(dataObject, "currency");
        const appFeeField = parseApplicationFeeField(dataObject);

        const lookup = resolveOrderSafely(options.store, piId, metadataOrderId);
        if (!lookup.ok) {
          emitStripeWebhookLog({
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
            message: "Referencia de orden inconsistente con el PaymentIntent de Stripe.",
            retryable: false,
          };
          return webhookErrorResponse(
            c,
            422,
            "AMOUNT_MISMATCH",
            "Referencia de orden inconsistente con el PaymentIntent de Stripe.",
            false,
          );
        }

        const order = lookup.order;
        if (!order) {
          const resaleOrderId = readMetadataResaleOrderId(dataObject);
          if (resaleOrderId && options.onResalePaymentSettled) {
            if (amountReceived === undefined || !currency) {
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
                provider: "stripe",
                externalEventId,
                externalTxId: piId ?? externalEventId,
                receivedAmountCents: cents(amountReceived),
                currency: currency.toUpperCase(),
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
                provider: "stripe",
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
                  provider: "stripe",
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
          }

          recordToPersist = {
            id: generateUuidV7(nowMs),
            provider: "stripe",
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
              provider: "stripe",
              eventId: externalEventId,
              eventType,
            },
            200,
          );
        }

        // Prevención estricta de cross-gateway spoofing, amount-tampering, cambio de moneda o fee
        // Fail-closed: `application_fee_amount: null`, inválido u omitido con `applicationFeeCents > 0n` -> 422
        const gatewayMatches = order.gateway === "stripe_connect";
        const amountMatches =
          amountReceived !== undefined && BigInt(amountReceived) === order.buyerTotalCents;
        const currencyMatches =
          currency !== undefined && currency.toLowerCase() === order.currency.toLowerCase();
        const feeMatches =
          appFeeField.kind === "valid"
            ? BigInt(appFeeField.value) === order.applicationFeeCents
            : appFeeField.kind === "invalid"
              ? false
              : order.applicationFeeCents === 0n;

        if (!gatewayMatches || !amountMatches || !currencyMatches || !feeMatches) {
          emitStripeWebhookLog({
            event: "webhook.amount_mismatch",
            outcome: "deny",
            externalEventId,
            eventType,
            orderId: order.id,
            reason: !gatewayMatches
              ? "gateway_mismatch"
              : !amountMatches
                ? "amount_received_mismatch"
                : !currencyMatches
                  ? "currency_mismatch"
                  : "application_fee_mismatch",
            expectedCents: order.buyerTotalCents.toString(),
            receivedCents: amountReceived !== undefined ? String(amountReceived) : "missing",
            expectedCurrency: order.currency,
            receivedCurrency: currency ?? "missing",
            requestId,
            timestamp: nowIso,
          });
          inFlightResult = {
            ok: false,
            status: 422,
            code: "AMOUNT_MISMATCH",
            message:
              "El monto, moneda o comisión reportados por Stripe no coinciden con la orden autorizada.",
            retryable: false,
          };
          return webhookErrorResponse(
            c,
            422,
            "AMOUNT_MISMATCH",
            "El monto, moneda o comisión reportados por Stripe no coinciden con la orden autorizada.",
            false,
          );
        }

        const externalTxId = piId ?? externalEventId;
        const transition = options.store.transitionOrderStatus(order.id, "paid", {
          updatedAt: nowIso,
          paidAt: nowIso,
          externalPaymentTxId: externalTxId,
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
                externalTxId,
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
          emitStripeWebhookLog({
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
          emitStripeWebhookLog({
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

        recordToPersist = {
          id: generateUuidV7(nowMs),
          provider: "stripe",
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
            provider: "stripe",
            eventId: externalEventId,
            eventType,
            orderId: order.id,
            orderStatus: order.status,
          },
          200,
        );
      }

      if (eventType === "payment_intent.payment_failed" || eventType === "payment_intent.canceled") {
        const piId = readStringField(dataObject, "id");
        const metadataOrderId = readMetadataOrderId(dataObject);
        const lookup = resolveOrderSafely(options.store, piId, metadataOrderId);
        const order = lookup.ok ? lookup.order : null;
        const targetStatus = eventType === "payment_intent.payment_failed" ? "failed" : "expired";

        if (order && order.gateway === "stripe_connect") {
          options.store.transitionOrderStatus(order.id, targetStatus, { updatedAt: nowIso });
          emitStripeWebhookLog({
            event: `webhook.order.${targetStatus}`,
            outcome: "allow",
            externalEventId,
            eventType,
            orderId: order.id,
            requestId,
            timestamp: nowIso,
          });
        } else if (!order) {
          const resaleOrderId = readMetadataResaleOrderId(dataObject);
          if (resaleOrderId && options.onResalePaymentFailed) {
            await options.onResalePaymentFailed(
              {
                resaleOrderId,
                provider: "stripe",
                externalEventId,
                reason: targetStatus,
                failedAt: nowIso,
                failedAtMs: nowMs,
              },
              c.env,
            );
          }
        }

        recordToPersist = {
          id: generateUuidV7(nowMs),
          provider: "stripe",
          externalEventId,
          eventType,
          orderId: order?.id ?? null,
          processedAt: nowIso,
        };
        inFlightResult = {
          ok: true,
          eventId: externalEventId,
          eventType,
          orderId: order?.id ?? null,
          orderStatus: order?.status ?? null,
        };

        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(
          {
            ok: true,
            deduplicated: false,
            provider: "stripe",
            eventId: externalEventId,
            eventType,
            orderId: order?.id ?? null,
            orderStatus: order?.status ?? null,
          },
          200,
        );
      }

      if (eventType === "charge.dispute.created") {
        const piId = readStringField(dataObject, "payment_intent");
        const metadataOrderId = readMetadataOrderId(dataObject);
        const reason = readStringField(dataObject, "reason") ?? "dispute_created";
        const lookup = resolveOrderSafely(options.store, piId, metadataOrderId);
        const order = lookup.ok ? lookup.order : null;

        if (order && order.gateway === "stripe_connect") {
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
                provider: "stripe",
                externalEventId,
                reason,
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
          emitStripeWebhookLog({
            event: "webhook.order.disputed",
            outcome: "allow",
            externalEventId,
            eventType,
            orderId: order.id,
            reason,
            requestId,
            timestamp: nowIso,
          });
        }

        recordToPersist = {
          id: generateUuidV7(nowMs),
          provider: "stripe",
          externalEventId,
          eventType,
          orderId: order?.id ?? null,
          processedAt: nowIso,
        };
        inFlightResult = {
          ok: true,
          eventId: externalEventId,
          eventType,
          orderId: order?.id ?? null,
          orderStatus: order?.status ?? null,
        };

        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(
          {
            ok: true,
            deduplicated: false,
            provider: "stripe",
            eventId: externalEventId,
            eventType,
            orderId: order?.id ?? null,
            orderStatus: order?.status ?? null,
          },
          200,
        );
      }

      if (eventType === "charge.refunded") {
        const piId = readStringField(dataObject, "payment_intent");
        const metadataOrderId = readMetadataOrderId(dataObject);
        const lookup = resolveOrderSafely(options.store, piId, metadataOrderId);
        const order = lookup.ok ? lookup.order : null;

        const refundedFlag: unknown = Reflect.get(dataObject, "refunded");
        const chargeAmount = readSafeNonNegIntField(dataObject, "amount");
        const amountRefunded = readSafeNonNegIntField(dataObject, "amount_refunded");
        const isFullRefund =
          refundedFlag === true ||
          (refundedFlag === undefined &&
            chargeAmount !== undefined &&
            amountRefunded !== undefined &&
            amountRefunded >= chargeAmount &&
            amountRefunded > 0) ||
          (refundedFlag === undefined && chargeAmount === undefined && amountRefunded === undefined);

        if (order && order.gateway === "stripe_connect") {
          if (!isFullRefund) {
            emitStripeWebhookLog({
              event: "webhook.order.partial_refund_recorded",
              outcome: "allow",
              externalEventId,
              eventType,
              orderId: order.id,
              reason: "partial_refund_no_full_revocation",
              requestId,
              timestamp: nowIso,
            });
          } else {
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
                  provider: "stripe",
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
            emitStripeWebhookLog({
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
          provider: "stripe",
          externalEventId,
          eventType,
          orderId: order?.id ?? null,
          processedAt: nowIso,
        };
        inFlightResult = {
          ok: true,
          eventId: externalEventId,
          eventType,
          orderId: order?.id ?? null,
          orderStatus: order?.status ?? null,
        };

        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        return c.json(
          {
            ok: true,
            deduplicated: false,
            provider: "stripe",
            eventId: externalEventId,
            eventType,
            orderId: order?.id ?? null,
            orderStatus: order?.status ?? null,
          },
          200,
        );
      }

      // Evento firmado válido pero no relevante para la máquina de estados de órdenes
      recordToPersist = {
        id: generateUuidV7(nowMs),
        provider: "stripe",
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
          provider: "stripe",
          eventId: externalEventId,
          eventType,
        },
        200,
      );
    } catch {
      inFlightResult = {
        ok: false,
        status: 500,
        code: "INTERNAL_ERROR",
        message: "Error interno al procesar webhook Stripe.",
        retryable: true,
      };
      return webhookErrorResponse(
        c,
        500,
        "INTERNAL_ERROR",
        "Error interno al procesar webhook Stripe.",
        true,
      );
    } finally {
      acquisition.complete(inFlightResult, recordToPersist);
    }
  };
}
