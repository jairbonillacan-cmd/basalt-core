/**
 * F1-006 (🔴 Tier Rojo) — Router agregado de Webhooks HMAC Idempotentes (`/api/webhooks`).
 * Monta:
 * - `POST /stripe` (`POST /api/webhooks/stripe`)
 * - `POST /mercadopago` (`POST /api/webhooks/mercadopago`)
 */

import { Hono } from "hono";
import {
  createCheckoutStore,
  type CheckoutAppEnv,
  type CheckoutStore,
  type OnOrderDisputedCallback,
  type OnOrderPaidCallback,
  type OnOrderRefundedCallback,
} from "../v1/checkout";
import {
  createMercadoPagoWebhookHandler,
  type FetchMercadoPagoPaymentFn,
} from "./mercadopago";
import { createStripeWebhookHandler } from "./stripe";

export interface CreateWebhookRoutesOptions {
  readonly store?: CheckoutStore | undefined;
  readonly stripeWebhookSecretOverride?: string | readonly string[] | undefined;
  readonly mpWebhookSecretOverride?: string | undefined;
  readonly fetchMercadoPagoPayment?: FetchMercadoPagoPaymentFn | undefined;
  readonly onOrderPaid?: OnOrderPaidCallback | undefined;
  readonly onOrderDisputed?: OnOrderDisputedCallback | undefined;
  readonly onOrderRefunded?: OnOrderRefundedCallback | undefined;
  readonly toleranceSeconds?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export function createWebhookRoutes(
  options: CreateWebhookRoutesOptions = {},
): Hono<CheckoutAppEnv> {
  const store = options.store ?? createCheckoutStore();
  const router = new Hono<CheckoutAppEnv>();

  router.post(
    "/stripe",
    createStripeWebhookHandler({
      store,
      stripeWebhookSecretOverride: options.stripeWebhookSecretOverride,
      onOrderPaid: options.onOrderPaid,
      onOrderDisputed: options.onOrderDisputed,
      onOrderRefunded: options.onOrderRefunded,
      toleranceSeconds: options.toleranceSeconds,
      now: options.now,
    }),
  );

  router.post(
    "/mercadopago",
    createMercadoPagoWebhookHandler({
      store,
      mpWebhookSecretOverride: options.mpWebhookSecretOverride,
      fetchMercadoPagoPayment: options.fetchMercadoPagoPayment,
      onOrderPaid: options.onOrderPaid,
      onOrderDisputed: options.onOrderDisputed,
      onOrderRefunded: options.onOrderRefunded,
      toleranceSeconds: options.toleranceSeconds,
      now: options.now,
    }),
  );

  return router;
}
