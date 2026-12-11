/**
 * Production Fail-Closed HTTP Adapters for B2B Onboarding:
 * - Stripe Connect Express (MX non-custodial accounts, account_links, capability check + SPEI)
 * - Stripe Identity KYC Verification Session check (`vs_...`)
 * - Mercado Pago Mexico OAuth Split token exchange (`api.mercadopago.com/oauth/token`)
 *
 * Strictly fail-closed outside `development`/`test` when required secrets are absent.
 */

import { emitSafeAuditLog } from "../auth/crypto";
import { readOptionalEnvValue } from "../auth/types";
import type {
  KycVerifierAdapter,
  PaymentConnectCompleteResult,
  PaymentGatewayProvider,
  PaymentOnboardingProviderAdapter,
} from "../routes/v1/orgs-onboarding";

const STRIPE_API_BASE = "https://api.stripe.com/v1";
const MP_API_BASE = "https://api.mercadopago.com";
const MP_AUTH_BASE = "https://auth.mercadopago.com.mx/authorization";
const HTTP_TIMEOUT_MS = 10_000;
const STRIPE_ACCT_RE = /^acct_[A-Za-z0-9_]{6,64}$/;
const STRIPE_VS_RE = /^vs_[A-Za-z0-9_]{6,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function fetchJsonStrict(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    const raw = await res.text();
    let parsed: unknown = null;
    try {
      parsed = raw.length > 0 ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

export interface ProductionOnboardingAdaptersOptions {
  readonly fetchImpl?: typeof fetch | undefined;
}

export function createProductionPaymentOnboardingAdapter(
  resolveEnv: () => Env | undefined,
  options: ProductionOnboardingAdaptersOptions = {},
): PaymentOnboardingProviderAdapter {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  return {
    async startConnect(input: {
      readonly orgId: string;
      readonly orgSlug: string;
      readonly provider: PaymentGatewayProvider;
      readonly state: string;
      readonly callbackUri: string;
      readonly returnPath: string;
    }): Promise<{ readonly authorizationUrl: string }> {
      const env = resolveEnv();
      const envName = readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
      const isLocalDev = envName === "development" || envName === "test";

      if (input.provider === "stripe_connect") {
        const stripeSecretKey = readOptionalEnvValue(env, "STRIPE_SECRET_KEY");
        if (!stripeSecretKey) {
          if (isLocalDev) {
            const params = new URLSearchParams({
              state: input.state,
              redirect_uri: input.callbackUri,
              org_slug: input.orgSlug,
            });
            return {
              authorizationUrl: `https://connect.stripe.com/express/oauth/authorize?${params.toString()}`,
            };
          }
          throw new Error("STRIPE_SECRET_KEY_MISSING");
        }

        // 1. Create Stripe Connect Express account in MX with card + transfers + SPEI
        const createAcctForm = new URLSearchParams({
          type: "express",
          country: "MX",
          default_currency: "mxn",
          "capabilities[card_payments][requested]": "true",
          "capabilities[transfers][requested]": "true",
          "capabilities[customer_balance_payments][requested]": "true",
          "metadata[organization_id]": input.orgId,
          "metadata[organization_slug]": input.orgSlug,
        });
        const acctRes = await fetchJsonStrict(fetchFn, `${STRIPE_API_BASE}/accounts`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${stripeSecretKey}`,
            "Content-Type": "application/x-www-form-urlencoded",
            "Idempotency-Key": `org-acct-${input.orgId}`,
          },
          body: createAcctForm.toString(),
        });
        if (!acctRes.ok || !isRecord(acctRes.body) || typeof acctRes.body["id"] !== "string") {
          throw new Error(`STRIPE_ACCOUNT_CREATE_FAILED_${acctRes.status}`);
        }
        const stripeAccountId = acctRes.body["id"];

        // 2. Generate short-lived Stripe Express Account Link returning to our callback with state + account code
        const callbackUrl = new URL(input.callbackUri);
        callbackUrl.searchParams.set("state", input.state);
        callbackUrl.searchParams.set("code", stripeAccountId);

        const refreshUrl = new URL(input.callbackUri);
        refreshUrl.searchParams.set("refresh", "1");

        const linkForm = new URLSearchParams({
          account: stripeAccountId,
          type: "account_onboarding",
          return_url: callbackUrl.toString(),
          refresh_url: refreshUrl.toString(),
        });
        const linkRes = await fetchJsonStrict(fetchFn, `${STRIPE_API_BASE}/account_links`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${stripeSecretKey}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: linkForm.toString(),
        });
        if (!linkRes.ok || !isRecord(linkRes.body) || typeof linkRes.body["url"] !== "string") {
          throw new Error(`STRIPE_ACCOUNT_LINK_FAILED_${linkRes.status}`);
        }
        return { authorizationUrl: linkRes.body["url"] };
      }

      // Mercado Pago MX OAuth Authorization URL
      const mpClientId = readOptionalEnvValue(env, "MP_CLIENT_ID");
      if (!mpClientId) {
        if (isLocalDev) {
          const params = new URLSearchParams({
            response_type: "code",
            platform_id: "mp",
            state: input.state,
            redirect_uri: input.callbackUri,
          });
          return { authorizationUrl: `${MP_AUTH_BASE}?${params.toString()}` };
        }
        throw new Error("MP_CLIENT_ID_MISSING");
      }

      const params = new URLSearchParams({
        client_id: mpClientId,
        response_type: "code",
        platform_id: "mp",
        state: input.state,
        redirect_uri: input.callbackUri,
      });
      return { authorizationUrl: `${MP_AUTH_BASE}?${params.toString()}` };
    },

    async completeConnect(input: {
      readonly orgId: string;
      readonly provider: PaymentGatewayProvider;
      readonly code: string;
      readonly callbackUri: string;
    }): Promise<PaymentConnectCompleteResult | null> {
      const env = resolveEnv();
      const envName = readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
      const isLocalDev = envName === "development" || envName === "test";

      if (input.provider === "stripe_connect") {
        const stripeSecretKey = readOptionalEnvValue(env, "STRIPE_SECRET_KEY");
        if (!stripeSecretKey) {
          if (!isLocalDev) return null;
          return {
            externalAccountId: STRIPE_ACCT_RE.test(input.code)
              ? input.code
              : `acct_dev_${input.orgId.slice(-8)}`,
            chargesEnabled: true,
            payoutsEnabled: true,
            speiEnabled: true,
            kycVerified: true,
            country: "MX",
            defaultCurrency: "MXN",
          };
        }

        if (!STRIPE_ACCT_RE.test(input.code)) {
          return null;
        }
        const acctRes = await fetchJsonStrict(
          fetchFn,
          `${STRIPE_API_BASE}/accounts/${encodeURIComponent(input.code)}`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${stripeSecretKey}`,
              Accept: "application/json",
            },
          },
        );
        if (!acctRes.ok || !isRecord(acctRes.body)) {
          return null;
        }
        // HIGH-1: Bind Stripe account strictly to caller's organization_id metadata to prevent cross-tenant hijacking
        const metadata = isRecord(acctRes.body["metadata"]) ? acctRes.body["metadata"] : null;
        if (
          acctRes.body["id"] !== input.code ||
          !metadata ||
          metadata["organization_id"] !== input.orgId
        ) {
          emitSafeAuditLog({
            event: "onboarding.stripe_connect.org_mismatch",
            outcome: "deny",
            organizationId: input.orgId,
            provider: "stripe_connect",
            timestamp: new Date().toISOString(),
          });
          return null;
        }
        const capabilities = isRecord(acctRes.body["capabilities"])
          ? acctRes.body["capabilities"]
          : {};
        const chargesEnabled = acctRes.body["charges_enabled"] === true;
        const payoutsEnabled = acctRes.body["payouts_enabled"] === true;
        const detailsSubmitted = acctRes.body["details_submitted"] === true;
        const speiEnabled = capabilities["customer_balance_payments"] === "active";

        emitSafeAuditLog({
          event: "onboarding.stripe_connect.verified",
          outcome: "allow",
          organizationId: input.orgId,
          provider: "stripe_connect",
          timestamp: new Date().toISOString(),
        });

        return {
          externalAccountId: input.code,
          chargesEnabled,
          payoutsEnabled,
          speiEnabled,
          kycVerified: detailsSubmitted && chargesEnabled && payoutsEnabled,
          country: typeof acctRes.body["country"] === "string" ? acctRes.body["country"] : "MX",
          defaultCurrency:
            typeof acctRes.body["default_currency"] === "string"
              ? acctRes.body["default_currency"].toUpperCase()
              : "MXN",
        };
      }

      // Mercado Pago OAuth token exchange
      const mpClientId = readOptionalEnvValue(env, "MP_CLIENT_ID");
      const mpClientSecret = readOptionalEnvValue(env, "MP_CLIENT_SECRET");
      if (!mpClientId || !mpClientSecret) {
        if (!isLocalDev) return null;
        return {
          externalAccountId: `mp_dev_${input.orgId.slice(-8)}`,
          chargesEnabled: true,
          payoutsEnabled: true,
          speiEnabled: false,
          kycVerified: true,
          country: "MX",
          defaultCurrency: "MXN",
          tokens: {
            accessToken: `mp_dev_access_${input.code.slice(0, 12)}`,
            tokenType: "Bearer",
          },
        };
      }

      const tokenRes = await fetchJsonStrict(fetchFn, `${MP_API_BASE}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_id: mpClientId,
          client_secret: mpClientSecret,
          grant_type: "authorization_code",
          code: input.code,
          redirect_uri: input.callbackUri,
        }),
      });
      if (!tokenRes.ok || !isRecord(tokenRes.body)) {
        return null;
      }
      const accessToken =
        typeof tokenRes.body["access_token"] === "string" ? tokenRes.body["access_token"] : "";
      const userId = tokenRes.body["user_id"];
      if (!accessToken || (typeof userId !== "string" && typeof userId !== "number")) {
        return null;
      }
      const expiresInSec =
        typeof tokenRes.body["expires_in"] === "number" ? tokenRes.body["expires_in"] : 21_600;
      const expiresAtIso = new Date(Date.now() + expiresInSec * 1000).toISOString();

      return {
        externalAccountId: String(userId),
        chargesEnabled: true,
        payoutsEnabled: true,
        speiEnabled: false,
        kycVerified: true,
        country: "MX",
        defaultCurrency: "MXN",
        tokens: {
          accessToken,
          refreshToken:
            typeof tokenRes.body["refresh_token"] === "string"
              ? tokenRes.body["refresh_token"]
              : null,
          tokenType:
            typeof tokenRes.body["token_type"] === "string" ? tokenRes.body["token_type"] : "Bearer",
          scope: typeof tokenRes.body["scope"] === "string" ? tokenRes.body["scope"] : undefined,
          expiresAt: expiresAtIso,
        },
      };
    },
  };
}

export function createProductionKycVerifierAdapter(
  resolveEnv: () => Env | undefined,
  options: ProductionOnboardingAdaptersOptions = {},
): KycVerifierAdapter {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  return {
    async verifyOrganizationKyc(input: {
      readonly orgId: string;
      readonly legalName: string;
      readonly rfc: string;
      readonly taxRegimeCode: string;
      readonly identityVerificationToken: string;
    }): Promise<{ readonly status: "verified" | "pending" | "rejected"; readonly providerRef: string }> {
      const env = resolveEnv();
      const envName = readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
      const isLocalDev = envName === "development" || envName === "test";
      const stripeSecretKey = readOptionalEnvValue(env, "STRIPE_SECRET_KEY");

      if (!stripeSecretKey) {
        if (isLocalDev) {
          return {
            status: "verified",
            providerRef: `kyc_dev_${input.identityVerificationToken.slice(0, 16)}`,
          };
        }
        return { status: "pending", providerRef: "kyc_provider_unconfigured" };
      }

      if (!STRIPE_VS_RE.test(input.identityVerificationToken)) {
        return { status: "rejected", providerRef: "kyc_invalid_session_id" };
      }

      const res = await fetchJsonStrict(
        fetchFn,
        `${STRIPE_API_BASE}/identity/verification_sessions/${encodeURIComponent(input.identityVerificationToken)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${stripeSecretKey}`,
            Accept: "application/json",
          },
        },
      );
      if (!res.ok || !isRecord(res.body)) {
        return { status: "pending", providerRef: input.identityVerificationToken };
      }

      // HIGH-2: Require Stripe Identity VerificationSession metadata.organization_id to match input.orgId
      const vsMetadata = isRecord(res.body["metadata"]) ? res.body["metadata"] : null;
      if (!vsMetadata || vsMetadata["organization_id"] !== input.orgId) {
        emitSafeAuditLog({
          event: "onboarding.kyc.org_mismatch",
          outcome: "deny",
          organizationId: input.orgId,
          provider: "stripe_identity",
          timestamp: new Date().toISOString(),
        });
        return { status: "rejected", providerRef: "kyc_org_mismatch" };
      }

      const rawStatus = typeof res.body["status"] === "string" ? res.body["status"] : "";
      if (rawStatus === "verified") {
        return { status: "verified", providerRef: input.identityVerificationToken };
      }
      if (rawStatus === "canceled") {
        return { status: "rejected", providerRef: input.identityVerificationToken };
      }
      return { status: "pending", providerRef: input.identityVerificationToken };
    },
  };
}
