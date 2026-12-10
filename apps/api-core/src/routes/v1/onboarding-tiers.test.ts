/**
 * F1-004 (🔴 Tier Rojo) — Suite exhaustiva de Onboarding B2B, Trust Tiers 1–3 y Pasarelas No Custodias.
 * Ejecuta sobre `workerd` (`vitest-pool-workers`) con WebCrypto real (`AES-256-GCM`, `HKDF-SHA-256`, `HMAC-SHA-256`).
 *
 * Artefactos verificados:
 * 1. `Tier 1 free event publish pass`
 * 2. `Tier 1 paid event rejected 403 TIER_PAYMENTS_LOCKED`
 * 3. `Stripe/MP OAuth encrypted token storage test` (AES-256-GCM + HKDF + AAD cross-tenant swap rejection + 0 leaks)
 * 4. `RBAC & Step-Up enforcement` (`rp`/`staff_door` 403, `owner` sin step-up 403 STEP_UP_REQUIRED, state replay/tampering, Tier 2 & Tier 3)
 */

import { apiErrorEnvelopeSchema, generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  InMemoryAuthStore,
  SESSION_COOKIE_NAME,
  createAuthService,
  createMeSummaryHandler,
  issueSignedSession,
  type AuthAppEnv,
} from "../../auth";
import type { OrgRole } from "../../middleware/rbac";
import {
  PAYMENT_OAUTH_STATE_COOKIE_NAME,
  TIER_1_MAX_FREE_CAPACITY,
  TIER_2_OPEN_SALES_LIMIT_CENTS,
  assertOrgCanPublishEvent,
  createOnboardingStore,
  createOrgsOnboardingRoutes,
  decryptOAuthTokenBundle,
  encryptOAuthTokenBundle,
  type KycStatus,
  type KycVerifierAdapter,
  type OAuthTokenBundle,
  type OnboardingOrganizationRecord,
  type OnboardingStore,
  type OrgsOnboardingRoutesOptions,
  type PaymentConnectCompleteResult,
  type PaymentGatewayProvider,
  type PaymentOnboardingProviderAdapter,
  type StoredPaymentAccountRecord,
} from "./orgs-onboarding";

const STUDIO_ORIGIN = "https://studio.eventos.now";
const TEST_AUTH_SECRET = "test-only-onboarding-hmac-secret-32bytes-minimum";
const TEST_ENCRYPTION_KEY = "test-only-oauth-aes256-gcm-master-key-32bytes-min";

function getSetCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = res.headers.get("Set-Cookie");
  return single ? [single] : [];
}

function extractCookiePair(res: Response, cookieName: string): string {
  for (const header of getSetCookies(res)) {
    if (header.startsWith(`${cookieName}=`)) {
      return header.split(";")[0] ?? "";
    }
  }
  return "";
}

function bytesContainUtf8(haystack: Uint8Array, needle: string): boolean {
  const needleBytes = new TextEncoder().encode(needle);
  if (needleBytes.byteLength === 0 || haystack.byteLength < needleBytes.byteLength) {
    return false;
  }
  for (let i = 0; i <= haystack.byteLength - needleBytes.byteLength; i += 1) {
    let matched = true;
    for (let j = 0; j < needleBytes.byteLength; j += 1) {
      if (haystack[i + j] !== needleBytes[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

interface HarnessOptions {
  readonly environment?: string;
  readonly encryptionKeyOverride?: string | undefined;
  readonly omitEncryptionKey?: boolean;
  readonly now?: () => number;
  readonly paymentCompleteResult?: (
    provider: PaymentGatewayProvider,
  ) => PaymentConnectCompleteResult | null;
  readonly kycStatus?: Exclude<KycStatus, "none">;
  readonly platformAdminUserIds?: ReadonlySet<string>;
}

function createOnboardingHarness(opts: HarnessOptions = {}) {
  const authStore = new InMemoryAuthStore();
  const onboardingStore: OnboardingStore = createOnboardingStore();
  const nowFn = opts.now ?? (() => Date.parse("2026-12-10T18:00:00.000Z"));
  const environment = opts.environment ?? "production";

  const authService = createAuthService({
    store: authStore,
    authSecretOverride: TEST_AUTH_SECRET,
    environmentOverride: environment,
    now: nowFn,
  });

  const paymentAdapter: PaymentOnboardingProviderAdapter = {
    async startConnect(input) {
      return {
        authorizationUrl:
          input.provider === "stripe_connect"
            ? `https://connect.stripe.com/express/onboarding?state=${encodeURIComponent(input.state)}`
            : `https://auth.mercadopago.com.mx/authorization?state=${encodeURIComponent(input.state)}`,
      };
    },
    async completeConnect(input) {
      if (opts.paymentCompleteResult) {
        return opts.paymentCompleteResult(input.provider);
      }
      if (input.provider === "stripe_connect") {
        return {
          externalAccountId: "acct_test_stripe_express_01",
          chargesEnabled: true,
          payoutsEnabled: true,
          speiEnabled: true,
          kycVerified: true,
          country: "MX",
          defaultCurrency: "MXN",
          tokens: {
            accessToken: "stripe_connect_test_access_secret_987654",
            refreshToken: "stripe_connect_test_refresh_secret_123456",
            tokenType: "Bearer",
            scope: "read_write",
            expiresAt: "2027-06-10T18:00:00.000Z",
          },
        };
      }
      return {
        externalAccountId: "mp_collector_test_884422",
        chargesEnabled: true,
        payoutsEnabled: true,
        speiEnabled: false,
        kycVerified: false,
        country: "MX",
        defaultCurrency: "MXN",
        tokens: {
          accessToken: "mp_oauth_test_access_secret_alpha_998877",
          refreshToken: "mp_oauth_test_refresh_secret_beta_445566",
          tokenType: "Bearer",
          scope: "offline_access read write",
          expiresAt: "2027-06-10T18:00:00.000Z",
        },
      };
    },
  };

  const kycAdapter: KycVerifierAdapter = {
    async verifyOrganizationKyc() {
      return {
        status: opts.kycStatus ?? "verified",
        providerRef: "kyc_verif_ref_mx_001",
      };
    },
  };

  const routeOptions: OrgsOnboardingRoutesOptions = {
    authService,
    store: onboardingStore,
    paymentAdapter,
    kycAdapter,
    ...(opts.omitEncryptionKey
      ? {}
      : { encryptionKeyOverride: opts.encryptionKeyOverride ?? TEST_ENCRYPTION_KEY }),
    ...(opts.platformAdminUserIds ? { platformAdminUserIds: opts.platformAdminUserIds } : {}),
  };

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowFn()));
    await next();
  });
  app.get("/api/v1/me/summary", createMeSummaryHandler(authService));
  app.route("/api/v1/orgs", createOrgsOnboardingRoutes(routeOptions));

  const createUserSession = async (input: {
    readonly email: string;
    readonly fullName?: string;
    readonly emailVerified?: boolean;
    readonly isShadowGuest?: boolean;
    readonly stepUpVerified?: boolean;
    readonly userId?: string;
  }) => {
    const nowMs = nowFn();
    const user = authStore.createUser({
      id: input.userId ?? generateUuidV7(nowMs),
      email: input.email,
      emailVerified: input.emailVerified ?? true,
      phoneE164: null,
      phoneVerified: false,
      fullName: input.fullName ?? "Promotora Verificada",
      avatarUrl: null,
      isShadowGuest: input.isShadowGuest ?? false,
      locale: "es-MX",
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    });
    const sessionCfg = authService.resolveSessionConfig()!;
    const issued = await issueSignedSession({
      store: authStore,
      config: sessionCfg,
      user,
      authMethod: input.stepUpVerified === false ? "google" : "passkey",
      emailVerifiedAtAuth: user.emailVerified,
      stepUpVerified: input.stepUpVerified !== false,
      nowMs,
    });
    return {
      user,
      session: issued.session,
      cookie: `${SESSION_COOKIE_NAME}=${issued.rawToken}`,
    };
  };

  const addOrgMember = (orgId: string, userId: string, role: OrgRole) =>
    authStore.upsertMembership({
      id: generateUuidV7(nowFn()),
      organizationId: orgId,
      userId,
      role,
      createdAt: new Date(nowFn()).toISOString(),
    });

  return { app, authStore, authService, onboardingStore, createUserSession, addOrgMember };
}

describe("F1-004 Onboarding Self-Serve B2B, Trust Tiers 1-3 & Non-Custodial OAuth", () => {
  it("Tier 1 free event publish pass: creates self-serve Tier 1 org, rejects reserved/duplicate slugs & shadow users, and publishes free events immediately", async () => {
    const { app, authStore, createUserSession } = createOnboardingHarness();

    // 1. Shadow guest y correo no verificado bloqueados de crear organizaciones
    const shadow = await createUserSession({
      email: "guest@eventos.mx",
      emailVerified: false,
      isShadowGuest: true,
    });
    const shadowRes = await app.request("https://api.eventos.now/api/v1/orgs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: shadow.cookie,
      },
      body: JSON.stringify({
        displayName: "Colectivo Invitado",
        slug: "colectivo-invitado",
        city: "cdmx",
        category: "musica",
      }),
    });
    expect(shadowRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await shadowRes.json()).error.code).toBe(
      "EMAIL_VERIFICATION_REQUIRED",
    );

    // 2. Usuario verificado -> rechaza slugs reservados del sistema (`admin`, `onboarding`, `cdmx`) y mass-assignment
    const owner = await createUserSession({ email: "ana@solaris.mx", fullName: "Ana Solaris" });

    for (const reservedSlug of ["admin", "onboarding", "cdmx", "api"]) {
      const reservedRes = await app.request("https://api.eventos.now/api/v1/orgs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          displayName: "Solaris MX",
          slug: reservedSlug,
          city: "cdmx",
          category: "musica",
        }),
      });
      expect(reservedRes.status).toBe(400);
      expect(apiErrorEnvelopeSchema.parse(await reservedRes.json()).error.code).toBe(
        "VALIDATION_ERROR",
      );
    }

    // Mass-assignment de trustTier/kycStatus rechazado por schema estricto
    const massAssignRes = await app.request("https://api.eventos.now/api/v1/orgs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: owner.cookie,
      },
      body: JSON.stringify({
        displayName: "Solaris MX",
        slug: "solaris-mx",
        city: "cdmx",
        category: "musica",
        trustTier: "tier_3",
      }),
    });
    expect(massAssignRes.status).toBe(400);

    // 3. Creación self-serve exitosa -> Tier 1 + rol owner + registro en audit_logs
    const createRes = await app.request("https://api.eventos.now/api/v1/orgs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: owner.cookie,
      },
      body: JSON.stringify({
        displayName: "Solaris Producciones MX",
        slug: "solaris-mx",
        city: "cdmx",
        category: "musica",
        supportWhatsapp: "+525512345678",
      }),
    });
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("Cache-Control")).toBe("private, no-store");
    const createdBody = (await createRes.json()) as {
      organization: {
        id: string;
        slug: string;
        trustTier: string;
        kycStatus: string;
        capabilities: {
          canPublishFreeEvents: boolean;
          canPublishPaidEvents: boolean;
          canUseCustomDomains: boolean;
          maxFreeEventCapacity: number;
        };
      };
      membership: { role: string };
    };
    expect(createdBody.organization.slug).toBe("solaris-mx");
    expect(createdBody.organization.trustTier).toBe("tier_1");
    expect(createdBody.organization.kycStatus).toBe("none");
    expect(createdBody.organization.capabilities).toEqual({
      canPublishFreeEvents: true,
      canPublishPaidEvents: false,
      canUseCustomDomains: false,
      maxFreeEventCapacity: TIER_1_MAX_FREE_CAPACITY,
    });
    expect(createdBody.membership.role).toBe("owner");

    // Slug duplicado (case-insensitive) -> 409 ORG_SLUG_TAKEN
    const dupRes = await app.request("https://api.eventos.now/api/v1/orgs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: owner.cookie,
      },
      body: JSON.stringify({
        displayName: "Otra Solaris",
        slug: "SOLARIS-MX",
        city: "cdmx",
        category: "musica",
      }),
    });
    expect(dupRes.status).toBe(409);
    expect(apiErrorEnvelopeSchema.parse(await dupRes.json()).error.code).toBe("ORG_SLUG_TAKEN");

    // Visible inmediatamente en /api/v1/me/summary como owner en tier_1
    const meRes = await app.request("https://api.eventos.now/api/v1/me/summary", {
      headers: { Cookie: owner.cookie },
    });
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as {
      organizations: Array<{ id: string; slug: string; role: string; trustTier: string }>;
    };
    expect(meBody.organizations).toContainEqual(
      expect.objectContaining({
        id: createdBody.organization.id,
        slug: "solaris-mx",
        role: "owner",
        trustTier: "tier_1",
      }),
    );

    // 4. Publicación inmediata de evento GRATUITO en Tier 1 (`maxPriceCents === 0`, `isPaid === false`) -> 201
    const freeEventRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${createdBody.organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: "Showcase Gratuito Roma Norte",
          maxPriceCents: 0,
          isPaid: false,
          capacity: 300,
        }),
      },
    );
    expect(freeEventRes.status).toBe(201);
    const freeEventBody = (await freeEventRes.json()) as {
      published: boolean;
      trustTier: string;
      mode: string;
      event: { maxPriceCents: number; isPaid: boolean };
    };
    expect(freeEventBody.published).toBe(true);
    expect(freeEventBody.trustTier).toBe("tier_1");
    expect(freeEventBody.mode).toBe("free");
    expect(freeEventBody.event.maxPriceCents).toBe(0);
    expect(freeEventBody.event.isPaid).toBe(false);

    // Capacidad gratuita > 500 en Tier 1 -> 403 TIER_CAPACITY_EXCEEDED
    const oversizeFreeRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${createdBody.organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: "Festival Masivo Sin Verificación",
          maxPriceCents: 0,
          isPaid: false,
          capacity: TIER_1_MAX_FREE_CAPACITY + 1,
        }),
      },
    );
    expect(oversizeFreeRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await oversizeFreeRes.json()).error.code).toBe(
      "TIER_CAPACITY_EXCEEDED",
    );

    // Audit logs escritos sin PII (sin teléfono WhatsApp ni correo)
    const auditLogs = authStore.listAuditLogs();
    expect(auditLogs.some((l) => l.action === "org.created")).toBe(true);
    expect(auditLogs.some((l) => l.action === "org.event_published")).toBe(true);
    expect(JSON.stringify(auditLogs)).not.toContain("+525512345678");
    expect(JSON.stringify(auditLogs)).not.toContain("ana@solaris.mx");
  });

  it("Tier 1 paid event rejected 403 TIER_PAYMENTS_LOCKED: blocks paid events, spoofed isPaid=false, paid checkout intent, and unverified/partial gateways", async () => {
    const { app, onboardingStore, createUserSession } = createOnboardingHarness();
    const owner = await createUserSession({ email: "tier1@nocturna.mx" });

    const createRes = await app.request("https://api.eventos.now/api/v1/orgs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: owner.cookie,
      },
      body: JSON.stringify({
        displayName: "Nocturna Club",
        slug: "nocturna-club",
        city: "guadalajara",
        category: "musica",
      }),
    });
    expect(createRes.status).toBe(201);
    const { organization } = (await createRes.json()) as { organization: { id: string } };

    // 1. Intento de evento pagado en Tier 1 -> 403 TIER_PAYMENTS_LOCKED
    const paidRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: "Boiler Room GDL",
          maxPriceCents: 65000,
          isPaid: true,
        }),
      },
    );
    expect(paidRes.status).toBe(403);
    const paidEnvelope = apiErrorEnvelopeSchema.parse(await paidRes.json());
    expect(paidEnvelope.error.code).toBe("TIER_PAYMENTS_LOCKED");

    // 2. Spoofing `isPaid: false` con `maxPriceCents > 0` -> igual 403 TIER_PAYMENTS_LOCKED
    const spoofedRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: "Intento Spoof Precio",
          maxPriceCents: 100,
          isPaid: false,
        }),
      },
    );
    expect(spoofedRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await spoofedRes.json()).error.code).toBe(
      "TIER_PAYMENTS_LOCKED",
    );

    // 3. Intento de crear checkout pagado (`intent: "paid_checkout"`) en Tier 1 -> 403 TIER_PAYMENTS_LOCKED
    const paidCheckoutRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: "Checkout Pagado Tier 1",
          maxPriceCents: 0,
          intent: "paid_checkout",
        }),
      },
    );
    expect(paidCheckoutRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await paidCheckoutRes.json()).error.code).toBe(
      "TIER_PAYMENTS_LOCKED",
    );

    // 4. Verificación directa de `assertOrgCanPublishEvent`: cuenta con payoutsEnabled=false o suspended bloqueada
    const orgRecord: OnboardingOrganizationRecord = onboardingStore.getOrganizationById(
      organization.id,
    )!;
    const partialStripeAccount: StoredPaymentAccountRecord = {
      id: generateUuidV7(),
      organizationId: orgRecord.id,
      provider: "stripe_connect",
      externalAccountId: "acct_partial_01",
      oauthTokensEnc: null,
      chargesEnabled: true,
      payoutsEnabled: false,
      speiEnabled: false,
      country: "MX",
      defaultCurrency: "MXN",
      expiresAt: null,
      connectedAt: orgRecord.createdAt,
      updatedAt: orgRecord.updatedAt,
    };

    const partialCheck = assertOrgCanPublishEvent({
      org: { ...orgRecord, trustTier: "tier_2", kycStatus: "verified" },
      paymentAccounts: [partialStripeAccount],
      maxPriceCents: 50_000,
      isPaid: true,
    });
    expect(partialCheck.allowed).toBe(false);
    if (!partialCheck.allowed) {
      expect(partialCheck.status).toBe(403);
      expect(partialCheck.code).toBe("TIER_PAYMENTS_LOCKED");
    }

    // Cuenta activa de OTRA organización no desbloquea esta organización (anti-cross-tenant)
    const foreignOrgAccount: StoredPaymentAccountRecord = {
      ...partialStripeAccount,
      organizationId: generateUuidV7(),
      payoutsEnabled: true,
    };
    const crossTenantCheck = assertOrgCanPublishEvent({
      org: { ...orgRecord, trustTier: "tier_2", kycStatus: "verified" },
      paymentAccounts: [foreignOrgAccount],
      maxPriceCents: 50_000,
      isPaid: true,
    });
    expect(crossTenantCheck.allowed).toBe(false);
    if (!crossTenantCheck.allowed) {
      expect(crossTenantCheck.code).toBe("TIER_PAYMENTS_LOCKED");
    }

    // Organización suspendida rechaza tanto gratis como de pago
    const suspendedFree = assertOrgCanPublishEvent({
      org: { ...orgRecord, trustTier: "suspended" },
      paymentAccounts: [],
      maxPriceCents: 0,
      isPaid: false,
    });
    expect(suspendedFree.allowed).toBe(false);
    if (!suspendedFree.allowed) {
      expect(suspendedFree.code).toBe("ORG_SUSPENDED");
    }
  });

  it("Stripe/MP OAuth encrypted token storage test: AES-256-GCM + HKDF + 96-bit random IV + AAD cross-tenant swap rejected + zero leaks + fail-closed prod key", async () => {
    const orgA = generateUuidV7();
    const orgB = generateUuidV7();
    const bundle: OAuthTokenBundle = {
      accessToken: "mp_test_access_token_ultra_secret_001",
      refreshToken: "mp_test_refresh_token_ultra_secret_002",
      tokenType: "Bearer",
      scope: "offline_access read write",
      expiresAt: "2027-01-01T00:00:00.000Z",
    };

    // 1. Cifrado determinista en seguridad (IV + salt aleatorios -> 2 ciphertexts distintos) y cero texto plano
    const cipher1 = await encryptOAuthTokenBundle({
      masterKey: TEST_ENCRYPTION_KEY,
      orgId: orgA,
      provider: "mercadopago",
      bundle,
    });
    const cipher2 = await encryptOAuthTokenBundle({
      masterKey: TEST_ENCRYPTION_KEY,
      orgId: orgA,
      provider: "mercadopago",
      bundle,
    });
    expect(cipher1).not.toEqual(cipher2);
    expect(bytesContainUtf8(cipher1, bundle.accessToken)).toBe(false);
    expect(bytesContainUtf8(cipher1, bundle.refreshToken!)).toBe(false);

    // 2. Descifrado con el mismo orgId + provider funciona exactamente
    const decrypted = await decryptOAuthTokenBundle({
      masterKey: TEST_ENCRYPTION_KEY,
      orgId: orgA,
      provider: "mercadopago",
      ciphertext: cipher1,
    });
    expect(decrypted.accessToken).toBe(bundle.accessToken);
    expect(decrypted.refreshToken).toBe(bundle.refreshToken);
    expect(decrypted.expiresAt).toBe(bundle.expiresAt);

    // 3. Cross-tenant ciphertext swap REJECTED (AAD `${orgId}:${provider}:v1`)
    await expect(
      decryptOAuthTokenBundle({
        masterKey: TEST_ENCRYPTION_KEY,
        orgId: orgB,
        provider: "mercadopago",
        ciphertext: cipher1,
      }),
    ).rejects.toThrow();

    // 4. Cross-provider ciphertext swap REJECTED
    await expect(
      decryptOAuthTokenBundle({
        masterKey: TEST_ENCRYPTION_KEY,
        orgId: orgA,
        provider: "stripe_connect",
        ciphertext: cipher1,
      }),
    ).rejects.toThrow();

    // 5. Bit-flip tampering en ciphertext REJECTED
    const tampered = new Uint8Array(cipher1);
    tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1] ?? 0) ^ 0x01;
    await expect(
      decryptOAuthTokenBundle({
        masterKey: TEST_ENCRYPTION_KEY,
        orgId: orgA,
        provider: "mercadopago",
        ciphertext: tampered,
      }),
    ).rejects.toThrow();

    // 6. Llave maestra débil (<32 bytes) rechazada fail-closed
    await expect(
      encryptOAuthTokenBundle({
        masterKey: "short-key",
        orgId: orgA,
        provider: "mercadopago",
        bundle,
      }),
    ).rejects.toThrow();

    // 7. Flujo HTTP completo Mercado Pago OAuth -> persiste SOLO ciphertext, cero leaks en respuesta y audit_logs
    const { app, authStore, onboardingStore, createUserSession } = createOnboardingHarness();
    const owner = await createUserSession({ email: "owner@monterrey-live.mx" });

    const orgRes = await app.request("https://api.eventos.now/api/v1/orgs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: owner.cookie,
      },
      body: JSON.stringify({
        displayName: "Monterrey Live",
        slug: "monterrey-live",
        city: "monterrey",
        category: "festivales",
      }),
    });
    const { organization } = (await orgRes.json()) as { organization: { id: string } };

    const startRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/connect`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ provider: "mercadopago", returnPath: "/onboarding" }),
      },
    );
    expect(startRes.status).toBe(201);
    const stateCookieHeader = getSetCookies(startRes).find((h) =>
      h.startsWith(`${PAYMENT_OAUTH_STATE_COOKIE_NAME}=`),
    );
    expect(stateCookieHeader).toBeDefined();
    expect(stateCookieHeader).toContain("HttpOnly");
    expect(stateCookieHeader).toContain("Secure");
    expect(stateCookieHeader).toContain("SameSite=Lax");
    expect(stateCookieHeader).toContain("Max-Age=600");

    const stateCookiePair = extractCookiePair(startRes, PAYMENT_OAUTH_STATE_COOKIE_NAME);
    const startBody = (await startRes.json()) as { state: string; ttlSeconds: number };
    expect(startBody.ttlSeconds).toBe(600);

    const callbackRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/mercadopago/callback`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: `${owner.cookie}; ${stateCookiePair}`,
        },
        body: JSON.stringify({
          state: startBody.state,
          code: "mp_auth_code_fixture_2026",
        }),
      },
    );
    expect(callbackRes.status).toBe(200);
    const callbackRawText = await callbackRes.text();
    // JAMÁS filtrar tokens ni ciphertext en respuesta HTTP
    expect(callbackRawText).not.toContain("mp_oauth_test_access_secret_alpha_998877");
    expect(callbackRawText).not.toContain("mp_oauth_test_refresh_secret_beta_445566");
    expect(callbackRawText).not.toContain("oauthTokensEnc");

    const callbackJson = JSON.parse(callbackRawText) as {
      connected: boolean;
      promotedToTier2: boolean;
      organization: { trustTier: string; kycStatus: string };
      paymentAccount: {
        connected: boolean;
        accountId: string;
        chargesEnabled: boolean;
        payoutsEnabled: boolean;
        expiresAt: string | null;
      };
    };
    expect(callbackJson.connected).toBe(true);
    expect(callbackJson.paymentAccount.connected).toBe(true);
    expect(callbackJson.paymentAccount.accountId).toBe("mp_collector_test_884422");
    expect(callbackJson.paymentAccount.chargesEnabled).toBe(true);
    expect(callbackJson.paymentAccount.payoutsEnabled).toBe(true);
    expect(callbackJson.paymentAccount.expiresAt).toBe("2027-06-10T18:00:00.000Z");
    // Sin KYC verificado aún, Mercado Pago OAuth NO salta Tier 1 automáticamente
    expect(callbackJson.promotedToTier2).toBe(false);
    expect(callbackJson.organization.trustTier).toBe("tier_1");

    // Verificar registro persistido en el store: tiene bytes cifrados sin texto plano y descifra con orgId+provider
    const storedAccount = onboardingStore.getPaymentAccount(organization.id, "mercadopago");
    expect(storedAccount).not.toBeNull();
    expect(storedAccount!.oauthTokensEnc).toBeInstanceOf(Uint8Array);
    expect(
      bytesContainUtf8(storedAccount!.oauthTokensEnc!, "mp_oauth_test_access_secret_alpha_998877"),
    ).toBe(false);
    expect(
      bytesContainUtf8(storedAccount!.oauthTokensEnc!, "mp_oauth_test_refresh_secret_beta_445566"),
    ).toBe(false);

    const recovered = await decryptOAuthTokenBundle({
      masterKey: TEST_ENCRYPTION_KEY,
      orgId: organization.id,
      provider: "mercadopago",
      ciphertext: storedAccount!.oauthTokensEnc!,
    });
    expect(recovered.accessToken).toBe("mp_oauth_test_access_secret_alpha_998877");
    expect(recovered.refreshToken).toBe("mp_oauth_test_refresh_secret_beta_445566");

    // Cross-tenant swap sobre registro real persistido -> falla
    await expect(
      decryptOAuthTokenBundle({
        masterKey: TEST_ENCRYPTION_KEY,
        orgId: generateUuidV7(),
        provider: "mercadopago",
        ciphertext: storedAccount!.oauthTokensEnc!,
      }),
    ).rejects.toThrow();

    // GET /onboarding y audit_logs jamás filtran secretos
    const statusRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/onboarding`,
      { headers: { Cookie: owner.cookie } },
    );
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    expect(statusText).not.toContain("mp_oauth_test_access_secret_alpha_998877");
    expect(statusText).not.toContain("mp_oauth_test_refresh_secret_beta_445566");

    const auditText = JSON.stringify(authStore.listAuditLogs());
    expect(auditText).not.toContain("mp_oauth_test_access_secret_alpha_998877");
    expect(auditText).not.toContain("mp_oauth_test_refresh_secret_beta_445566");
    expect(auditText).toContain("payments.connected");

    // 8. Fail-closed en `production` si falta OAUTH_TOKEN_ENCRYPTION_KEY
    const noKeyHarness = createOnboardingHarness({
      environment: "production",
      omitEncryptionKey: true,
    });
    const prodOwner = await noKeyHarness.createUserSession({ email: "prod@failclosed.mx" });
    const prodOrgRes = await noKeyHarness.app.request("https://api.eventos.now/api/v1/orgs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: prodOwner.cookie,
      },
      body: JSON.stringify({
        displayName: "Prod FailClosed",
        slug: "prod-failclosed",
        city: "cdmx",
        category: "musica",
      }),
    });
    const prodOrg = ((await prodOrgRes.json()) as { organization: { id: string } }).organization;
    const prodStart = await noKeyHarness.app.request(
      `https://api.eventos.now/api/v1/orgs/${prodOrg.id}/payments/connect`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: prodOwner.cookie,
        },
        body: JSON.stringify({ provider: "mercadopago" }),
      },
    );
    const prodStateCookie = extractCookiePair(prodStart, PAYMENT_OAUTH_STATE_COOKIE_NAME);
    const prodState = ((await prodStart.json()) as { state: string }).state;

    const prodCallback = await noKeyHarness.app.request(
      `https://api.eventos.now/api/v1/orgs/${prodOrg.id}/payments/mercadopago/callback`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: `${prodOwner.cookie}; ${prodStateCookie}`,
        },
        body: JSON.stringify({ state: prodState, code: "mp_code_no_key" }),
      },
    );
    expect(prodCallback.status).toBe(500);
    expect(apiErrorEnvelopeSchema.parse(await prodCallback.json()).error.code).toBe(
      "PAYMENT_ENCRYPTION_UNAVAILABLE",
    );
    expect(noKeyHarness.onboardingStore.getPaymentAccount(prodOrg.id, "mercadopago")).toBeNull();
  });

  it("RBAC & Step-Up enforcement, OAuth state anti-replay/tampering, Tier 2 unlock, disconnect re-lock, and Tier 3 Enterprise/Custom Domain promotion", async () => {
    let fakeNowMs = Date.parse("2026-12-10T20:00:00.000Z");
    const platformAdminId = generateUuidV7(fakeNowMs);
    const { app, authStore, onboardingStore, createUserSession, addOrgMember } =
      createOnboardingHarness({
        now: () => fakeNowMs,
        platformAdminUserIds: new Set([platformAdminId]),
      });

    const owner = await createUserSession({
      email: "owner@distrito.mx",
      stepUpVerified: false, // Sin step-up inicialmente
    });
    const rpUser = await createUserSession({ email: "rp@distrito.mx", stepUpVerified: true });
    const staffDoorUser = await createUserSession({
      email: "door@distrito.mx",
      stepUpVerified: true,
    });
    const financeUser = await createUserSession({
      email: "finance@distrito.mx",
      stepUpVerified: true,
    });
    const outsiderOwner = await createUserSession({
      email: "outsider@otra-org.mx",
      stepUpVerified: true,
    });
    const platformAdmin = await createUserSession({
      userId: platformAdminId,
      email: "trust-admin@eventos.now",
      stepUpVerified: true,
    });

    // Crear org (owner)
    const orgRes = await app.request("https://api.eventos.now/api/v1/orgs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: owner.cookie,
      },
      body: JSON.stringify({
        displayName: "Distrito Sonoro",
        slug: "distrito-sonoro",
        city: "cdmx",
        category: "musica",
      }),
    });
    expect(orgRes.status).toBe(201);
    const { organization } = (await orgRes.json()) as { organization: { id: string } };

    addOrgMember(organization.id, rpUser.user.id, "rp");
    addOrgMember(organization.id, staffDoorUser.user.id, "staff_door");
    addOrgMember(organization.id, financeUser.user.id, "finance");

    // 1. RBAC: `rp`, `staff_door`, `finance` y `outsiderOwner` -> 403 RBAC_FORBIDDEN en `payments:connect`
    for (const actor of [rpUser, staffDoorUser, financeUser, outsiderOwner]) {
      const denied = await app.request(
        `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/connect`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: actor.cookie,
          },
          body: JSON.stringify({ provider: "stripe_connect" }),
        },
      );
      expect(denied.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await denied.json()).error.code).toBe("RBAC_FORBIDDEN");
    }

    // 2. `owner` SIN step-up reciente -> 403 STEP_UP_REQUIRED en `payments:connect`
    const noStepUpRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/connect`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ provider: "stripe_connect" }),
      },
    );
    expect(noStepUpRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await noStepUpRes.json()).error.code).toBe(
      "STEP_UP_REQUIRED",
    );

    // 3. CSRF Origin malicioso -> 403 CSRF_ORIGIN_FORBIDDEN
    authStore.stampSessionStepUp(owner.session.id, new Date(fakeNowMs).toISOString());
    const evilOriginRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/connect`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ provider: "stripe_connect" }),
      },
    );
    expect(evilOriginRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await evilOriginRes.json()).error.code).toBe(
      "CSRF_ORIGIN_FORBIDDEN",
    );

    // 4. Iniciar Stripe Connect Express con Step-Up válido
    const startStripeRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/connect`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ provider: "stripe_connect", returnPath: "/onboarding" }),
      },
    );
    expect(startStripeRes.status).toBe(201);
    const stripeStateCookie = extractCookiePair(startStripeRes, PAYMENT_OAUTH_STATE_COOKIE_NAME);
    const { state: stripeState } = (await startStripeRes.json()) as { state: string };

    // 4a. Callback sin cookie CSRF state -> 403 OAUTH_STATE_INVALID
    const missingCookieCb = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/stripe_connect/callback`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ state: stripeState, code: "ac_stripe_express_01" }),
      },
    );
    expect(missingCookieCb.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await missingCookieCb.json()).error.code).toBe(
      "OAUTH_STATE_INVALID",
    );

    // 4b. Callback con state manipulado (tampering) -> 403 OAUTH_STATE_INVALID
    const tamperedState = `${stripeState.slice(0, -2)}AA`;
    const tamperedCb = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/stripe_connect/callback`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: `${owner.cookie}; ${stripeStateCookie}`,
        },
        body: JSON.stringify({ state: tamperedState, code: "ac_stripe_express_01" }),
      },
    );
    expect(tamperedCb.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await tamperedCb.json()).error.code).toBe(
      "OAUTH_STATE_INVALID",
    );

    // 4c. Callback con proveedor equivocado (mercadopago con state de stripe_connect) -> 403 OAUTH_STATE_INVALID
    const wrongProviderCb = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/mercadopago/callback`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: `${owner.cookie}; ${stripeStateCookie}`,
        },
        body: JSON.stringify({ state: stripeState, code: "ac_stripe_express_01" }),
      },
    );
    expect(wrongProviderCb.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await wrongProviderCb.json()).error.code).toBe(
      "OAUTH_STATE_INVALID",
    );

    // 4d. Callback GET válido (redirect real de pasarela con cookie SameSite=Lax) -> 200 y promueve a Tier 2
    const validCallbackRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/stripe_connect/callback?state=${encodeURIComponent(stripeState)}&code=ac_stripe_express_01`,
      {
        method: "GET",
        headers: {
          Cookie: `${owner.cookie}; ${stripeStateCookie}`,
        },
      },
    );
    expect(validCallbackRes.status).toBe(200);
    const validCbBody = (await validCallbackRes.json()) as {
      connected: boolean;
      promotedToTier2: boolean;
      organization: {
        trustTier: string;
        kycStatus: string;
        openSalesLimitCents: number;
        capabilities: { canPublishPaidEvents: boolean; canUseCustomDomains: boolean };
      };
    };
    expect(validCbBody.connected).toBe(true);
    expect(validCbBody.promotedToTier2).toBe(true);
    expect(validCbBody.organization.trustTier).toBe("tier_2");
    expect(validCbBody.organization.kycStatus).toBe("verified");
    expect(validCbBody.organization.openSalesLimitCents).toBe(Number(TIER_2_OPEN_SALES_LIMIT_CENTS));
    expect(validCbBody.organization.capabilities.canPublishPaidEvents).toBe(true);
    expect(validCbBody.organization.capabilities.canUseCustomDomains).toBe(false);

    // 4e. Replay del mismo state + cookie -> 400 OAUTH_STATE_REPLAYED
    const replayCbRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/stripe_connect/callback`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: `${owner.cookie}; ${stripeStateCookie}`,
        },
        body: JSON.stringify({ state: stripeState, code: "ac_stripe_express_01" }),
      },
    );
    expect(replayCbRes.status).toBe(400);
    expect(apiErrorEnvelopeSchema.parse(await replayCbRes.json()).error.code).toBe(
      "OAUTH_STATE_REPLAYED",
    );

    // 5. En Tier 2, publicar evento de pago dentro del límite -> 201 OK; exceder límite Tier 2 -> 403
    const paidTier2Res = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: "Distrito Sonoro Vol. 1",
          maxPriceCents: 120_000,
          isPaid: true,
          estimatedOpenSalesCents: 10_000_000,
        }),
      },
    );
    expect(paidTier2Res.status).toBe(201);

    const overTier2LimitRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: "Estadio 300k MXN en Tier 2",
          maxPriceCents: 200_000,
          isPaid: true,
          estimatedOpenSalesCents: Number(TIER_2_OPEN_SALES_LIMIT_CENTS) + 100,
        }),
      },
    );
    expect(overTier2LimitRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await overTier2LimitRes.json()).error.code).toBe(
      "TIER_SALES_LIMIT_EXCEEDED",
    );

    // 6. State expirado (>10m) rechazado -> 400 OAUTH_STATE_EXPIRED
    const startExpRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/connect`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ provider: "mercadopago" }),
      },
    );
    const expCookie = extractCookiePair(startExpRes, PAYMENT_OAUTH_STATE_COOKIE_NAME);
    const { state: expState } = (await startExpRes.json()) as { state: string };

    // Avanzar reloj 11 minutos y renovar step-up del owner para aislar la expiración del state OAuth
    fakeNowMs += 11 * 60 * 1000;
    authStore.stampSessionStepUp(owner.session.id, new Date(fakeNowMs).toISOString());

    const expiredCb = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/mercadopago/callback`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: `${owner.cookie}; ${expCookie}`,
        },
        body: JSON.stringify({ state: expState, code: "mp_expired_code" }),
      },
    );
    expect(expiredCb.status).toBe(400);
    expect(apiErrorEnvelopeSchema.parse(await expiredCb.json()).error.code).toBe(
      "OAUTH_STATE_EXPIRED",
    );

    // 7. Tier 3 (Enterprise / Custom Domain): owner no puede escalar sin RFC ni historial ni suplantar admin
    const ownerAdminSpoof = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/trust-tier/promote-tier3`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ mode: "admin_approved" }),
      },
    );
    expect(ownerAdminSpoof.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await ownerAdminSpoof.json()).error.code).toBe(
      "RBAC_FORBIDDEN",
    );

    // Sin RFC MX registrado ni historial -> 403 TIER_UPGRADE_REQUIREMENTS_NOT_MET
    const noRfcTier3 = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/trust-tier/promote-tier3`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ mode: "history_auto" }),
      },
    );
    expect(noRfcTier3.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await noRfcTier3.json()).error.code).toBe(
      "TIER_UPGRADE_REQUIREMENTS_NOT_MET",
    );

    // Registrar RFC mexicano válido vía POST /:orgId/kyc (sin filtrar RFC en audit_logs)
    const kycRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/kyc`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          legalName: "Distrito Sonoro S.A. de C.V.",
          rfc: "DSO240115AB3",
          taxRegimeCode: "601",
          identityVerificationToken: "stripe_identity_vs_verified_001",
        }),
      },
    );
    expect(kycRes.status).toBe(200);
    expect(JSON.stringify(authStore.listAuditLogs())).not.toContain("DSO240115AB3");

    // Admin de plataforma con step-up fresco aprueba Tier 3 -> desbloquea custom domains y ventas sin tope
    authStore.stampSessionStepUp(platformAdmin.session.id, new Date(fakeNowMs).toISOString());
    const tier3Res = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/trust-tier/promote-tier3`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: platformAdmin.cookie,
        },
        body: JSON.stringify({ mode: "admin_approved" }),
      },
    );
    expect(tier3Res.status).toBe(200);
    const tier3Body = (await tier3Res.json()) as {
      promoted: boolean;
      organization: {
        trustTier: string;
        openSalesLimitCents: number | null;
        capabilities: { canUseCustomDomains: boolean; canPublishPaidEvents: boolean };
      };
    };
    expect(tier3Body.promoted).toBe(true);
    expect(tier3Body.organization.trustTier).toBe("tier_3");
    expect(tier3Body.organization.openSalesLimitCents).toBeNull();
    expect(tier3Body.organization.capabilities.canUseCustomDomains).toBe(true);
    expect(tier3Body.organization.capabilities.canPublishPaidEvents).toBe(true);

    // En Tier 3, evento de alto volumen (> tope Tier 2) se publica sin tope -> 201
    const enterpriseEventRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: "Festival Estadio CDMX Tier 3",
          maxPriceCents: 350_000,
          isPaid: true,
          estimatedOpenSalesCents: 50_000_000,
        }),
      },
    );
    expect(enterpriseEventRes.status).toBe(201);

    // 8. Desconectar la única pasarela activa en Tier 3 -> borra cuenta, degrada a Tier 1 (AUD1-03), registra audit_log y vuelve a bloquear eventos de pago
    const disconnectRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/stripe_connect`,
      {
        method: "DELETE",
        headers: {
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
      },
    );
    expect(disconnectRes.status).toBe(200);
    const disconnectBody = (await disconnectRes.json()) as {
      disconnected: boolean;
      organization: { trustTier: string; openSalesLimitCents: number };
    };
    expect(disconnectBody.disconnected).toBe(true);
    expect(disconnectBody.organization.trustTier).toBe("tier_1");
    expect(disconnectBody.organization.openSalesLimitCents).toBe(0);
    expect(onboardingStore.getOrganizationById(organization.id)?.trustTier).toBe("tier_1");
    expect(onboardingStore.getPaymentAccount(organization.id, "stripe_connect")).toBeNull();
    expect(authStore.listAuditLogs().some((l) => l.action === "payments.disconnected")).toBe(true);
    expect(
      authStore.listAuditLogs().some(
        (l) =>
          l.action === "org.trust_tier_changed" &&
          l.diffJson?.fromTier === "tier_3" &&
          l.diffJson?.toTier === "tier_1",
      ),
    ).toBe(true);

    const paidAfterDisconnect = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: "Pago Sin Pasarela",
          maxPriceCents: 40_000,
          isPaid: true,
        }),
      },
    );
    expect(paidAfterDisconnect.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await paidAfterDisconnect.json()).error.code).toBe(
      "TIER_PAYMENTS_LOCKED",
    );
  });

  it("Mercado Pago OAuth + KYC verified unlocks Tier 2 and verified history graduates automatically to Tier 3 without admin override", async () => {
    const { app, onboardingStore, createUserSession } = createOnboardingHarness();
    const owner = await createUserSession({ email: "mp-owner@tulum-sound.mx", stepUpVerified: true });

    const orgRes = await app.request("https://api.eventos.now/api/v1/orgs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: owner.cookie,
      },
      body: JSON.stringify({
        displayName: "Tulum Sound Collective",
        slug: "tulum-sound",
        city: "tulum",
        category: "festivales",
      }),
    });
    expect(orgRes.status).toBe(201);
    const { organization } = (await orgRes.json()) as { organization: { id: string } };

    // 1. Conectar Mercado Pago OAuth (sin KYC aún -> permanece en Tier 1)
    const startMp = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/connect`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ provider: "mercadopago" }),
      },
    );
    const mpCookie = extractCookiePair(startMp, PAYMENT_OAUTH_STATE_COOKIE_NAME);
    const { state: mpState } = (await startMp.json()) as { state: string };

    const cbMp = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/payments/mercadopago/callback`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: `${owner.cookie}; ${mpCookie}`,
        },
        body: JSON.stringify({ state: mpState, code: "mp_code_tulum_01" }),
      },
    );
    expect(cbMp.status).toBe(200);

    // Evento de pago todavía bloqueado hasta verificar KYC
    const lockedBeforeKyc = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ title: "Pre-KYC Paid Show", maxPriceCents: 80_000, isPaid: true }),
      },
    );
    expect(lockedBeforeKyc.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await lockedBeforeKyc.json()).error.code).toBe(
      "TIER_PAYMENTS_LOCKED",
    );

    // 2. Completar KYC + RFC MX -> auto-promueve a Tier 2 y desbloquea eventos de pago
    const kycRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/kyc`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({
          legalName: "Tulum Sound S.A.P.I. de C.V.",
          rfc: "TSC250301XY9",
          taxRegimeCode: "601",
          identityVerificationToken: "kyc_tulum_verified_token_01",
        }),
      },
    );
    expect(kycRes.status).toBe(200);
    const kycBody = (await kycRes.json()) as {
      promotedToTier2: boolean;
      organization: { trustTier: string; rfcRegistered: boolean };
    };
    expect(kycBody.promotedToTier2).toBe(true);
    expect(kycBody.organization.trustTier).toBe("tier_2");
    expect(kycBody.organization.rfcRegistered).toBe(true);

    const paidAfterKyc = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ title: "Tulum Sunrise Session", maxPriceCents: 95_000, isPaid: true }),
      },
    );
    expect(paidAfterKyc.status).toBe(201);

    // 3. Al alcanzar historial server-side (>=2 eventos, >=70% check-in, <0.5% disputas), owner gradúa a Tier 3
    onboardingStore.updateOrganization(organization.id, {
      historyMetrics: {
        completedEventsCount: 3,
        checkinRateBps: 8400,
        disputeRateBps: 10,
      },
    });
    const autoTier3Res = await app.request(
      `https://api.eventos.now/api/v1/orgs/${organization.id}/trust-tier/promote-tier3`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: owner.cookie,
        },
        body: JSON.stringify({ mode: "history_auto" }),
      },
    );
    expect(autoTier3Res.status).toBe(200);
    const autoTier3Body = (await autoTier3Res.json()) as {
      promoted: boolean;
      mode: string;
      organization: {
        trustTier: string;
        capabilities: { canUseCustomDomains: boolean };
      };
    };
    expect(autoTier3Body.promoted).toBe(true);
    expect(autoTier3Body.mode).toBe("history_auto");
    expect(autoTier3Body.organization.trustTier).toBe("tier_3");
    expect(autoTier3Body.organization.capabilities.canUseCustomDomains).toBe(true);
  });
});
