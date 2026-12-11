import { encodeBase64Url } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import { utf8Encode } from "../auth/crypto";
import { isAllowedOrigin, resolveCookieDomain } from "../auth/session";
import { createApiCoreApp } from "../index";
import { TEST_UNBOUND_FETCHER } from "../test-env-helpers";
import {
  clearJwksCacheForTests,
  createProductionOAuthAdapter,
} from "./oauth-providers";
import {
  createProductionKycVerifierAdapter,
  createProductionPaymentOnboardingAdapter,
} from "./onboarding-providers";
import { createProductionOtpDelivery } from "./otp-delivery";
import { publishToQueueIfBound } from "./queues-dispatcher";

function makeEnv(overrides: Record<string, unknown>): Env {
  const base: Env = {
    ENVIRONMENT: "staging",
    BETTER_AUTH_URL: "https://api-staging.eventos.now",
    TURNSTILE_ALLOWED_HOSTNAMES: "staging.eventos.now,studio-staging.eventos.now,localhost,127.0.0.1",
    EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
    WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
    REALTIME: TEST_UNBOUND_FETCHER,
  };
  return Object.assign({}, base, overrides);
}

async function generateRs256Signer(): Promise<{
  readonly kid: string;
  readonly jwk: Record<string, unknown>;
  readonly signJwt: (payload: Record<string, unknown>) => Promise<string>;
}> {
  const kp = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pubJwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const kid = "test-kid-001";
  return {
    kid,
    jwk: { ...pubJwk, kid, alg: "RS256", use: "sig" },
    async signJwt(payload: Record<string, unknown>): Promise<string> {
      const headerB64 = encodeBase64Url(
        utf8Encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid })),
      );
      const payloadB64 = encodeBase64Url(utf8Encode(JSON.stringify(payload)));
      const sig = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        kp.privateKey,
        new Uint8Array(utf8Encode(`${headerB64}.${payloadB64}`)),
      );
      return `${headerB64}.${payloadB64}.${encodeBase64Url(new Uint8Array(sig))}`;
    },
  };
}

describe("Production Fail-Closed Adapters & PG17 Staging Guard (Hito 1 + Hito 3)", () => {
  it("OTP delivery uses Cloudflare Email Service primary, falls back to Resend, and fails closed when unconfigured", async () => {
    expect(createProductionOtpDelivery(makeEnv({ ENVIRONMENT: "staging" }))).toBeNull();

    const sentViaCf: unknown[] = [];
    const cfAdapter = createProductionOtpDelivery(
      makeEnv({
        ENVIRONMENT: "staging",
        EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
        EMAIL_SEND: {
          async send(msg: unknown) {
            sentViaCf.push(msg);
          },
        },
      }),
    );
    expect(cfAdapter).not.toBeNull();
    await cfAdapter?.sendEmailOtp({
      email: "fan@eventos.now",
      code: "482910",
      expiresInSeconds: 600,
      originBoundLine: "@eventos.now #482910",
    });
    expect(sentViaCf).toHaveLength(1);

    // Failover to Resend when CF Email throws
    let resendCalled = false;
    const failoverAdapter = createProductionOtpDelivery(
      makeEnv({
        ENVIRONMENT: "staging",
        RESEND_API_KEY: "re_test_key_123",
        EMAIL_SEND: {
          async send() {
            throw new Error("cf_email_down");
          },
        },
      }),
      {
        fetchImpl: async (url, init) => {
          expect(String(url)).toBe("https://api.resend.com/emails");
          expect(init?.method).toBe("POST");
          resendCalled = true;
          return Response.json({ id: "email_resend_01" }, { status: 200 });
        },
      },
    );
    await failoverAdapter?.sendEmailOtp({
      email: "fan@eventos.now",
      code: "991122",
      expiresInSeconds: 600,
      originBoundLine: "@eventos.now #991122",
    });
    expect(resendCalled).toBe(true);
  });

  it("Google OIDC adapter verifies RS256 JWKS + nonce + audience and rejects tampered nonces or missing secrets", async () => {
    clearJwksCacheForTests();
    const signer = await generateRs256Signer();
    const nowSec = Math.floor(Date.now() / 1000);
    const validIdToken = await signer.signJwt({
      iss: "https://accounts.google.com",
      aud: "google-client-staging",
      sub: "google-sub-123",
      email: "sofia@eventos.now",
      email_verified: true,
      name: "Sofía Ríos",
      nonce: "nonce-ok-123",
      exp: nowSec + 600,
    });

    // Fail-closed when secrets absent
    const missingSecretAdapter = createProductionOAuthAdapter(() =>
      makeEnv({ ENVIRONMENT: "staging" }),
    );
    expect(
      await missingSecretAdapter.exchangeAuthorizationCode({
        provider: "google",
        code: "code-1",
        codeVerifier: "verifier-1",
        redirectUri: "https://api-staging.eventos.now/api/v1/auth/oauth/google/callback",
        expectedNonce: "nonce-ok-123",
      }),
    ).toBeNull();

    const mockFetch: typeof fetch = async (url) => {
      const s = String(url);
      if (s.includes("oauth2.googleapis.com/token")) {
        return Response.json({ id_token: validIdToken }, { status: 200 });
      }
      if (s.includes("googleapis.com/oauth2/v3/certs")) {
        return Response.json({ keys: [signer.jwk] }, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const adapter = createProductionOAuthAdapter(
      () =>
        makeEnv({
          GOOGLE_CLIENT_ID: "google-client-staging",
          GOOGLE_CLIENT_SECRET: "google-secret-staging",
        }),
      { fetchImpl: mockFetch },
    );

    const verified = await adapter.exchangeAuthorizationCode({
      provider: "google",
      code: "auth-code",
      codeVerifier: "pkce-verifier",
      redirectUri: "https://api-staging.eventos.now/api/v1/auth/oauth/google/callback",
      expectedNonce: "nonce-ok-123",
    });
    expect(verified?.email).toBe("sofia@eventos.now");
    expect(verified?.emailVerified).toBe(true);
    expect(verified?.providerAccountId).toBe("google-sub-123");

    // Wrong nonce MUST fail closed
    const badNonce = await adapter.exchangeAuthorizationCode({
      provider: "google",
      code: "auth-code",
      codeVerifier: "pkce-verifier",
      redirectUri: "https://api-staging.eventos.now/api/v1/auth/oauth/google/callback",
      expectedNonce: "wrong-nonce",
    });
    expect(badNonce).toBeNull();
  });

  it("Stripe Connect Express, Mercado Pago OAuth & Stripe Identity KYC adapters work over HTTPS and fail closed in staging without secrets", async () => {
    const unconfiguredPay = createProductionPaymentOnboardingAdapter(() =>
      makeEnv({ ENVIRONMENT: "staging" }),
    );
    await expect(
      unconfiguredPay.startConnect({
        orgId: "019b04a2-8c1e-7000-8000-000000000011",
        orgSlug: "solaris-mx",
        provider: "stripe_connect",
        state: "state-1",
        callbackUri: "https://api-staging.eventos.now/callback",
        returnPath: "/onboarding",
      }),
    ).rejects.toThrow("STRIPE_SECRET_KEY_MISSING");

    const stripePay = createProductionPaymentOnboardingAdapter(
      () =>
        makeEnv({
          ENVIRONMENT: "staging",
          STRIPE_SECRET_KEY: "sk_test_mock_123456",
          MP_CLIENT_ID: "1234567890",
          MP_CLIENT_SECRET: "mp_secret_mock",
        }),
      {
        fetchImpl: async (url, init) => {
          const s = String(url);
          if (s.endsWith("/v1/accounts") && init?.method === "POST") {
            return Response.json({ id: "acct_1TestExpress01" }, { status: 200 });
          }
          if (s.endsWith("/v1/account_links")) {
            return Response.json(
              { url: "https://connect.stripe.com/setup/e/acct_1TestExpress01/abc" },
              { status: 200 },
            );
          }
          if (s.includes("/v1/accounts/acct_1TestExpress01")) {
            return Response.json(
              {
                id: "acct_1TestExpress01",
                charges_enabled: true,
                payouts_enabled: true,
                details_submitted: true,
                country: "MX",
                default_currency: "mxn",
                metadata: { organization_id: "019b04a2-8c1e-7000-8000-000000000011" },
                capabilities: { customer_balance_payments: "active" },
              },
              { status: 200 },
            );
          }
          if (s.includes("/oauth/token")) {
            return Response.json(
              {
                access_token: "mp_access_mock",
                refresh_token: "mp_refresh_mock",
                user_id: 987654321,
                expires_in: 21600,
              },
              { status: 200 },
            );
          }
          return new Response("not found", { status: 404 });
        },
      },
    );

    const startRes = await stripePay.startConnect({
      orgId: "019b04a2-8c1e-7000-8000-000000000011",
      orgSlug: "solaris-mx",
      provider: "stripe_connect",
      state: "st-1",
      callbackUri: "https://api-staging.eventos.now/api/v1/orgs/cb",
      returnPath: "/onboarding",
    });
    expect(startRes.authorizationUrl).toContain("connect.stripe.com/setup/");

    const completeStripe = await stripePay.completeConnect({
      orgId: "019b04a2-8c1e-7000-8000-000000000011",
      provider: "stripe_connect",
      code: "acct_1TestExpress01",
      callbackUri: "https://api-staging.eventos.now/api/v1/orgs/cb",
    });
    expect(completeStripe?.speiEnabled).toBe(true);
    expect(completeStripe?.kycVerified).toBe(true);

    // HIGH-1 regression: cross-org Stripe Connect account hijacking MUST fail closed (null)
    const hijackedStripe = await stripePay.completeConnect({
      orgId: "019b04a2-8c1e-7000-8000-000000000099",
      provider: "stripe_connect",
      code: "acct_1TestExpress01",
      callbackUri: "https://api-staging.eventos.now/api/v1/orgs/cb",
    });
    expect(hijackedStripe).toBeNull();

    const completeMp = await stripePay.completeConnect({
      orgId: "019b04a2-8c1e-7000-8000-000000000011",
      provider: "mercadopago",
      code: "TG-mock-code",
      callbackUri: "https://api-staging.eventos.now/api/v1/orgs/cb",
    });
    expect(completeMp?.externalAccountId).toBe("987654321");
    expect(completeMp?.tokens?.accessToken).toBe("mp_access_mock");

    const kyc = createProductionKycVerifierAdapter(
      () => makeEnv({ ENVIRONMENT: "staging", STRIPE_SECRET_KEY: "sk_test_mock_123456" }),
      {
        fetchImpl: async () =>
          Response.json(
            {
              status: "verified",
              metadata: { organization_id: "019b04a2-8c1e-7000-8000-000000000011" },
            },
            { status: 200 },
          ),
      },
    );
    const kycRes = await kyc.verifyOrganizationKyc({
      orgId: "019b04a2-8c1e-7000-8000-000000000011",
      legalName: "Solaris Sessions SA de CV",
      rfc: "SSO240101AB1",
      taxRegimeCode: "601",
      identityVerificationToken: "vs_1TestIdentitySession01",
    });
    expect(kycRes.status).toBe("verified");

    // HIGH-2 regression: cross-org Stripe Identity VerificationSession replay MUST be rejected
    const hijackedKyc = await kyc.verifyOrganizationKyc({
      orgId: "019b04a2-8c1e-7000-8000-000000000099",
      legalName: "Other Org SA de CV",
      rfc: "OOS240101AB1",
      taxRegimeCode: "601",
      identityVerificationToken: "vs_1TestIdentitySession01",
    });
    expect(hijackedKyc).toEqual({ status: "rejected", providerRef: "kyc_org_mismatch" });
  });

  it("enforces fail-closed 503 DB_BINDING_MISSING in staging without HYPERDRIVE_WRITE and disables demo seeding", async () => {
    const bundle = createApiCoreApp({
      seedDemoData: false,
      enforceDbBindingInProd: true,
    });
    expect(bundle.onboardingStore.getOrganizationBySlug("solaris-mx")).toBeNull();

    const stagingNoDbEnv = makeEnv({ ENVIRONMENT: "staging" });
    const healthRes = await bundle.app.fetch(
      new Request("https://api-staging.eventos.now/health"),
      stagingNoDbEnv,
    );
    const healthJson = (await healthRes.json()) as { persistence: string; seedDemoData: boolean };
    expect(healthJson.persistence).toBe("unconfigured");
    expect(healthJson.seedDemoData).toBe(false);

    // Mutating call fails closed with 503 DB_BINDING_MISSING
    const mutRes = await bundle.app.fetch(
      new Request("https://api-staging.eventos.now/api/v1/orgs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Test Org" }),
      }),
      stagingNoDbEnv,
    );
    expect(mutRes.status).toBe(503);
    const mutJson = (await mutRes.json()) as { error: { code: string } };
    expect(mutJson.error.code).toBe("DB_BINDING_MISSING");

    // LOW-1 regression: state-mutating GET OAuth start/callback also fails closed with 503 DB_BINDING_MISSING
    const oauthStartRes = await bundle.app.fetch(
      new Request("https://api-staging.eventos.now/api/v1/auth/oauth/google/start"),
      stagingNoDbEnv,
    );
    expect(oauthStartRes.status).toBe(503);
    const oauthStartJson = (await oauthStartRes.json()) as { error: { code: string } };
    expect(oauthStartJson.error.code).toBe("DB_BINDING_MISSING");

    // MEDIUM-2 regression: staging cookies stay strictly host-only & staging origins never accepted in production
    expect(resolveCookieDomain("staging")).toBeUndefined();
    expect(resolveCookieDomain("development")).toBeUndefined();
    expect(resolveCookieDomain("production")).toBe(".eventos.now");
    expect(isAllowedOrigin("https://staging.eventos.now", "staging")).toBe(true);
    expect(isAllowedOrigin("https://studio-staging.eventos.now", "staging")).toBe(true);
    expect(isAllowedOrigin("https://staging.eventos.now", "production")).toBe(false);
    expect(isAllowedOrigin("http://localhost:3000", "staging")).toBe(false);

    // Stateless fee simulator remains accessible even without DB
    const simRes = await bundle.app.fetch(
      new Request("https://api-staging.eventos.now/api/v1/fees/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: [{ kind: "general", unitPriceCents: 100000, qty: 1 }],
          method: "spei",
        }),
      }),
      stagingNoDbEnv,
    );
    expect(simRes.status).toBe(200);

    // Queue publisher works cleanly when bound
    const queued: unknown[] = [];
    const dispatched = await publishToQueueIfBound(
      makeEnv({
        CAPI_QUEUE: {
          async send(msg: unknown) {
            queued.push(msg);
          },
        },
      }),
      "CAPI_QUEUE",
      { type: "purchase", orderId: "ord-1" },
    );
    expect(dispatched).toBe(true);
    expect(queued).toHaveLength(1);
  });
});
