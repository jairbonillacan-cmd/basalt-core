/**
 * F1-009 (🟡 Tier Amarillo) — Suite de pruebas de Perfil Público (`/orgs/:slug/public`),
 * Enlaces Cortos RP (`/rps/:code`), Gestión RBAC (`/orgs/:orgId/rps`) y Atribución 30d.
 * Ejecuta sobre `workerd` (`vitest-pool-workers`).
 */

import { apiErrorEnvelopeSchema, cents, generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { TEST_UNBOUND_FETCHER } from "../../test-env-helpers";
import {
  InMemoryAuthStore,
  SESSION_COOKIE_NAME,
  createAuthService,
  issueSignedSession,
  type AuthAppEnv,
} from "../../auth";
import type { OrgRole } from "../../middleware/rbac";
import { createOrgsOnboardingRoutes } from "./orgs-onboarding";
import {
  MAX_RP_COMMISSION_BPS,
  RP_ATTRIBUTION_MAX_AGE_SECONDS,
  RP_COOKIE_NAME,
  createRpsRoutes,
  createRpsStore,
  resolveRpOrderAttribution,
  type PublicOrganizationProfileDto,
  type RpLinkDto,
  type RpPublicResolutionDto,
  type RpsStore,
} from "./rps";

const STUDIO_ORIGIN = "https://studio.eventos.now";
const TEST_AUTH_SECRET = "test-only-rps-hmac-secret-32bytes-minimum-key";
const SOLARIS_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";
const ROMA_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260014";
const COMEDIA_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260015";
const SOLARIS_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";

function createTestEnv(): Env {
  return {
    ENVIRONMENT: "development",
    BETTER_AUTH_URL: "http://127.0.0.1:8787",
    TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
    EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
    WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
    REALTIME: TEST_UNBOUND_FETCHER,
  };
}

function createRpsHarness() {
  const authStore = new InMemoryAuthStore();
  const rpsStore: RpsStore = createRpsStore();
  const nowMs = Date.parse("2026-12-10T18:00:00.000Z");

  const authService = createAuthService({
    store: authStore,
    authSecretOverride: TEST_AUTH_SECRET,
    environmentOverride: "production",
    now: () => nowMs,
  });

  // Registrar orgs sembradas también en authStore para pruebas RBAC realistas
  authStore.upsertOrganization({
    id: SOLARIS_ORG_ID,
    slug: "solaris-mx",
    displayName: "Solaris MX",
    trustTier: "tier_3",
  });
  authStore.upsertOrganization({
    id: ROMA_ORG_ID,
    slug: "roma-sound-system",
    displayName: "Roma Sound System",
    trustTier: "tier_2",
  });

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowMs));
    await next();
  });
  // Montar rps ANTES de orgs-onboarding para que GET /orgs/:slug/public conserve
  // Cache-Control public (orgs-onboarding aplica router.use("*") private, no-store en /api/v1/orgs)
  app.route("/api/v1", createRpsRoutes({ authService, store: rpsStore }));
  app.route("/api/v1/orgs", createOrgsOnboardingRoutes({ authService }));

  async function createSessionCookieForRole(opts: {
    email: string;
    orgId?: string;
    role?: OrgRole;
    emailVerified?: boolean;
    isShadowGuest?: boolean;
  }): Promise<{ userId: string; cookie: string }> {
    const userId = generateUuidV7(nowMs);
    const iso = new Date(nowMs).toISOString();
    const user = authStore.createUser({
      id: userId,
      email: opts.email,
      emailVerified: opts.emailVerified ?? true,
      phoneE164: null,
      phoneVerified: false,
      fullName: `User ${opts.role ?? "buyer"}`,
      avatarUrl: null,
      isShadowGuest: opts.isShadowGuest ?? false,
      locale: "es-MX",
      createdAt: iso,
      updatedAt: iso,
    });
    if (opts.orgId && opts.role) {
      authStore.upsertMembership({
        id: generateUuidV7(nowMs),
        organizationId: opts.orgId,
        userId,
        role: opts.role,
        createdAt: iso,
      });
    }
    const cfg = authService.resolveConfig(createTestEnv());
    const issued = await issueSignedSession({
      store: authStore,
      config: {
        authSecret: cfg.authSecret ?? TEST_AUTH_SECRET,
        environment: cfg.environment,
        cookieDomain: cfg.cookieDomain,
        sessionTtlSeconds: cfg.sessionTtlSeconds,
      },
      user,
      authMethod: "email_otp",
      emailVerifiedAtAuth: opts.emailVerified ?? true,
      stepUpVerified: true,
      ipAddress: "203.0.113.10",
      userAgent: "vitest-rps",
      nowMs,
    });
    return {
      userId,
      cookie: `${SESSION_COOKIE_NAME}=${issued.rawToken}`,
    };
  }

  function request(path: string, init?: RequestInit): Promise<Response> {
    return Promise.resolve(
      app.fetch(new Request(`https://api.eventos.now${path}`, init), createTestEnv()),
    );
  }

  return { app, authStore, authService, rpsStore, createSessionCookieForRole, request, nowMs };
}

describe("F1-009 api-core: Public Org Profile, RP Short Links and 30d Attribution", () => {
  it("returns public organizer profile with Cache-Control, Cache-Tag org:{slug}, TrustTier and https-only socials", async () => {
    const { request } = createRpsHarness();

    const res = await request("/api/v1/orgs/SOLARIS-MX/public");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60, s-maxage=300");
    expect(res.headers.get("Cache-Tag")).toBe("org:solaris-mx");
    expect(res.headers.get("Set-Cookie")).toBeNull();

    const body = (await res.json()) as PublicOrganizationProfileDto;
    expect(body.slug).toBe("solaris-mx");
    expect(body.name).toBe("Solaris MX");
    expect(body.city).toBe("Querétaro");
    expect(body.bio.length).toBeGreaterThan(20);
    expect(body.trustTier).toBe(3);
    expect(body.verifiedBadge).toBe(true);
    expect(body.upcomingEvents.length).toBeGreaterThanOrEqual(1);
    expect(body.pastEventsCount).toBe(1);
    expect(body.socials.length).toBeGreaterThanOrEqual(1);
    for (const s of body.socials) {
      expect(s.url.startsWith("https://")).toBe(true);
    }
  });

  it("returns 404 ORG_NOT_FOUND for buyer usernames (jairbonilla), reserved slugs, unknown slugs, and suspended orgs", async () => {
    const { request, authStore, nowMs } = createRpsHarness();

    // Incluso si existe un comprador llamado jairbonilla en users, NUNCA tiene perfil público (ADR-008 / RF-08)
    authStore.createUser({
      id: generateUuidV7(nowMs),
      email: "jairbonilla@eventos.now",
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Jair Bonilla",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    });

    // Organización suspendida tampoco debe ser pública
    authStore.upsertOrganization({
      id: generateUuidV7(nowMs),
      slug: "org-suspendida",
      displayName: "Org Suspendida",
      trustTier: "suspended",
    });

    for (const slug of ["jairbonilla", "admin", "cdmx", "org-suspendida", "no-existe-slug", "ab"]) {
      const res = await request(`/api/v1/orgs/${slug}/public`);
      expect(res.status).toBe(404);
      const errJson: unknown = await res.json();
      const parsed = apiErrorEnvelopeSchema.safeParse(errJson);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.error.code).toBe("ORG_NOT_FOUND");
      }
    }
  });

  it("strips unsafe non-https social URLs when storing an organization profile", async () => {
    const { request, rpsStore, nowMs } = createRpsHarness();

    rpsStore.upsertPublicOrg({
      id: generateUuidV7(nowMs),
      slug: "segura-mx",
      name: "Segura MX",
      city: "CDMX",
      citySlug: "cdmx",
      bio: "Productora de prueba de sanitización.",
      trustTier: 2,
      verifiedBadge: true,
      socials: [
        { id: "bad1", network: "website", label: "XSS", url: "javascript:alert(1)" },
        { id: "bad2", network: "website", label: "HTTP", url: "http://inseguro.example.com" },
        { id: "bad3", network: "website", label: "Data", url: "data:text/html,<script>1</script>" },
        { id: "ok", network: "instagram", label: "@segura.mx", url: "https://instagram.com/segura.mx" },
      ],
      upcomingEvents: [],
      pastEventsCount: 0,
    });

    const res = await request("/api/v1/orgs/segura-mx/public");
    expect(res.status).toBe(200);
    const profile = (await res.json()) as PublicOrganizationProfileDto;
    expect(profile.socials).toHaveLength(1);
    expect(profile.socials[0]?.url).toBe("https://instagram.com/segura.mx");
  });

  it("resolves active RP short links with 30d attribution metadata, increments clicks, and returns 404 RP_NOT_FOUND for inactive/unknown codes", async () => {
    const { request, rpsStore } = createRpsHarness();

    const beforeClicks = rpsStore.getRpByCode("diego-cdmx")?.clicks ?? 0;

    const okRes = await request("/api/v1/rps/DIEGO-CDMX");
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("Cache-Control")).toBe("private, no-store");

    const dto = (await okRes.json()) as RpPublicResolutionDto;
    expect(dto).toEqual({
      code: "diego-cdmx",
      orgSlug: "roma-sound-system",
      eventSlug: "noche-de-vinilo-club-tokio",
      redirectPath: "/e/noche-de-vinilo-club-tokio",
      cookieName: RP_COOKIE_NAME,
      maxAgeSeconds: RP_ATTRIBUTION_MAX_AGE_SECONDS,
    });
    expect(RP_ATTRIBUTION_MAX_AGE_SECONDS).toBe(2_592_000);
    expect(rpsStore.getRpByCode("diego-cdmx")?.clicks).toBe(beforeClicks + 1);

    // Enlace RP a perfil de organizador
    const orgRpRes = await request("/api/v1/rps/sofia-mty");
    expect(orgRpRes.status).toBe(200);
    const orgDto = (await orgRpRes.json()) as RpPublicResolutionDto;
    expect(orgDto.redirectPath).toBe("/o/comedia-norte");
    expect(orgDto.eventSlug).toBeNull();

    // Códigos inactivos, inexistentes o malformados -> 404 RP_NOT_FOUND
    for (const badCode of ["inactivo-rp", "codigo-invalido", "ab", "bad$code"]) {
      const res = await request(`/api/v1/rps/${encodeURIComponent(badCode)}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      const errJson: unknown = await res.json();
      const parsed = apiErrorEnvelopeSchema.safeParse(errJson);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.error.code).toBe("RP_NOT_FOUND");
      }
    }
  });

  it("enforces full RBAC matrix (owner/admin/promoter_manager/promoter allowed; finance/gate_supervisor/staff_door/rp/cross-org denied) on POST & GET /api/v1/orgs/:orgId/rps", async () => {
    const { request, createSessionCookieForRole, authStore } = createRpsHarness();

    // 1. Sin autenticación -> 401 AUTH_REQUIRED
    const unauthGet = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`);
    expect(unauthGet.status).toBe(401);

    // 2. Roles permitidos pueden crear y listar códigos RP
    const allowedRoles: readonly OrgRole[] = ["owner", "admin", "promoter_manager", "promoter"];
    for (const [idx, role] of allowedRoles.entries()) {
      const { cookie } = await createSessionCookieForRole({
        email: `${role}@solaris.mx`,
        orgId: SOLARIS_ORG_ID,
        role,
      });

      const createRes = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({
          code: `rp_${role}_${idx}`,
          displayName: `Promotor ${role}`,
          eventId: SOLARIS_EVENT_ID,
          eventSlug: "solaris-sessions-vinicola-el-marques",
          commissionBps: 500 + idx * 100,
          courtesyQuota: 4,
        }),
      });
      expect(createRes.status).toBe(201);
      const createdJson = (await createRes.json()) as { rp: RpLinkDto };
      expect(createdJson.rp.code).toBe(`rp_${role}_${idx}`);
      expect(createdJson.rp.commissionBps).toBe(500 + idx * 100);
      expect(createdJson.rp.clicks).toBe(0);
      expect(createdJson.rp.attributedOrders).toBe(0);
      expect(createdJson.rp.attributedRevenueCents).toBe(0);

      const listRes = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
        headers: { Cookie: cookie },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        organizationId: string;
        items: RpLinkDto[];
        summary: {
          clicks: number;
          attributedOrders: number;
          attributedRevenueCents: number;
          attributedCommissionCents: number;
        };
      };
      expect(listJson.organizationId).toBe(SOLARIS_ORG_ID);
      expect(listJson.items.every((item) => item.organizationId === SOLARIS_ORG_ID)).toBe(true);
      expect(listJson.items.some((item) => item.code === `rp_${role}_${idx}`)).toBe(true);
      expect(listJson.summary.clicks).toBeGreaterThanOrEqual(68);
      expect(listJson.summary.attributedOrders).toBeGreaterThanOrEqual(11);
      expect(listJson.summary.attributedRevenueCents).toBeGreaterThanOrEqual(1_045_000);
    }

    // Verificar audit_logs registrados sin PII
    const auditLogs = authStore.listAuditLogs().filter((l) => l.organizationId === SOLARIS_ORG_ID);
    expect(auditLogs.filter((l) => l.action === "rp_link.created").length).toBe(4);

    // 3. Roles sin permiso `rps:manage` -> 403 RBAC_FORBIDDEN
    const deniedRoles: readonly OrgRole[] = ["finance", "gate_supervisor", "staff_door", "rp"];
    for (const role of deniedRoles) {
      const { cookie } = await createSessionCookieForRole({
        email: `${role}@solaris.mx`,
        orgId: SOLARIS_ORG_ID,
        role,
      });

      const getDenied = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
        headers: { Cookie: cookie },
      });
      expect(getDenied.status).toBe(403);

      const postDenied = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify({
          code: `denied-${role}`,
          displayName: "No permitido",
          commissionBps: 500,
        }),
      });
      expect(postDenied.status).toBe(403);
    }

    // 4. Aislamiento cross-tenant: owner de Roma Sound System no puede ver ni crear RPs en Solaris MX
    const romaOwner = await createSessionCookieForRole({
      email: "owner@roma.mx",
      orgId: ROMA_ORG_ID,
      role: "owner",
    });

    const crossGet = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
      headers: { Cookie: romaOwner.cookie },
    });
    expect(crossGet.status).toBe(403);

    const crossPost = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: romaOwner.cookie,
      },
      body: JSON.stringify({
        code: "cross-attack",
        displayName: "Cross Org",
        commissionBps: 500,
      }),
    });
    expect(crossPost.status).toBe(403);

    // 5. CSRF Origin inválido -> 403 CSRF_ORIGIN_FORBIDDEN
    const solarisOwner = await createSessionCookieForRole({
      email: "csrf-owner@solaris.mx",
      orgId: SOLARIS_ORG_ID,
      role: "owner",
    });
    const csrfBlocked = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example.com",
        Cookie: solarisOwner.cookie,
      },
      body: JSON.stringify({
        code: "csrf-code",
        displayName: "CSRF",
        commissionBps: 500,
      }),
    });
    expect(csrfBlocked.status).toBe(403);
  });

  it("rejects float or out-of-range commissionBps, unknown fields, and duplicate RP codes", async () => {
    const { request, createSessionCookieForRole } = createRpsHarness();
    const { cookie } = await createSessionCookieForRole({
      email: "owner-val@solaris.mx",
      orgId: SOLARIS_ORG_ID,
      role: "owner",
    });

    const invalidPayloads = [
      { code: "float-bps", displayName: "Float RP", commissionBps: 750.5 },
      { code: "neg-bps", displayName: "Neg RP", commissionBps: -10 },
      { code: "over-bps", displayName: "Over RP", commissionBps: MAX_RP_COMMISSION_BPS + 1 },
      { code: "ab", displayName: "Short Code", commissionBps: 500 },
      { code: "bad/code", displayName: "Bad Chars", commissionBps: 500 },
      { code: "extra-key", displayName: "Extra", commissionBps: 500, injected: true },
    ];

    for (const payload of invalidPayloads) {
      const res = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      const errJson: unknown = await res.json();
      const parsed = apiErrorEnvelopeSchema.safeParse(errJson);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.error.code).toBe("VALIDATION_ERROR");
      }
    }

    // Código ya existente globalmente (`valeria-qro`) -> 409 RP_CODE_TAKEN
    const dupRes = await request(`/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: cookie,
      },
      body: JSON.stringify({
        code: "valeria-qro",
        displayName: "Duplicado",
        commissionBps: 1_000,
      }),
    });
    expect(dupRes.status).toBe(409);
  });

  it("computes cent-exact BIGINT commissions and enforces cross-tenant isolation in resolveRpOrderAttribution without mutating store", () => {
    const store = createRpsStore();
    const beforeOrders = store.getRpByCode("valeria-qro")?.attributedOrders ?? 0;

    // 1. Atribución válida en Solaris MX (valeria-qro = 1000 bps = 10.00%)
    const exact10 = resolveRpOrderAttribution(store, {
      orgId: SOLARIS_ORG_ID,
      rpCode: "VALERIA-QRO",
      netTicketCents: cents(95_000), // $950.00 MXN
      eventId: SOLARIS_EVENT_ID,
    });
    expect(exact10.attributed).toBe(true);
    if (exact10.attributed) {
      expect(exact10.rpCode).toBe("valeria-qro");
      expect(exact10.commissionBps).toBe(1_000);
      expect(exact10.commissionCents).toBe(9_500n); // $95.00 exacto en BIGINT
      expect(exact10.commissionCentsNumber).toBe(9_500);
    }
    // Pureza: no mutó el store
    expect(store.getRpByCode("valeria-qro")?.attributedOrders).toBe(beforeOrders);

    // 2. Redondeo entero determinista half-up (0.5 centavos sube, <0.5 baja, cero float)
    // mateo-fest tiene 750 bps (7.50%): 333 * 750 = 249_750 -> (249_750 + 5_000) / 10_000 = 25n
    const halfUp = resolveRpOrderAttribution(store, {
      orgId: "019b04a2-8c1e-7a21-b410-9f4a20260012",
      rpCode: "mateo-fest",
      netTicketCents: 333n,
    });
    expect(halfUp.attributed).toBe(true);
    if (halfUp.attributed) {
      expect(halfUp.commissionCents).toBe(25n);
    }

    // 3. Caso borde half-up exacto: sofia-mty (500 bps = 5%): 10n * 500 = 5000 -> (5000 + 5000)/10000 = 1n
    //    y 9n * 500 = 4500 -> (4500 + 5000)/10000 = 0n (org-wide RP acepta cualquier eventId de Comedia Norte)
    const exactHalf = resolveRpOrderAttribution(store, {
      orgId: COMEDIA_ORG_ID,
      rpCode: "sofia-mty",
      netTicketCents: 10n,
      eventId: "019b04a2-8c1e-7a21-b410-9f4a20260105",
    });
    expect(exactHalf.attributed).toBe(true);
    if (exactHalf.attributed) {
      expect(exactHalf.commissionCents).toBe(1n);
    }
    const belowHalf = resolveRpOrderAttribution(store, {
      orgId: COMEDIA_ORG_ID,
      rpCode: "sofia-mty",
      netTicketCents: 9n,
    });
    expect(belowHalf.attributed).toBe(true);
    if (belowHalf.attributed) {
      expect(belowHalf.commissionCents).toBe(0n);
    }

    // 4. Aislamiento cross-tenant: RP de Roma Sound System (`diego-cdmx`) sobre orden de Solaris MX -> rechazado
    const crossOrg = resolveRpOrderAttribution(store, {
      orgId: SOLARIS_ORG_ID,
      rpCode: "diego-cdmx",
      netTicketCents: 100_000n,
    });
    expect(crossOrg).toEqual({
      attributed: false,
      reason: "CROSS_ORG_MISMATCH",
      commissionCents: 0n,
    });

    // 5. RP inactivo -> rechazado
    const inactive = resolveRpOrderAttribution(store, {
      orgId: SOLARIS_ORG_ID,
      rpCode: "inactivo-rp",
      netTicketCents: 100_000n,
    });
    expect(inactive).toEqual({
      attributed: false,
      reason: "RP_INACTIVE",
      commissionCents: 0n,
    });

    // 6. Event mismatch en RP acotado a evento específico
    const wrongEvent = resolveRpOrderAttribution(store, {
      orgId: SOLARIS_ORG_ID,
      rpCode: "valeria-qro",
      netTicketCents: 100_000n,
      eventId: "019b04a2-8c1e-7a21-b410-9f4a20260199",
    });
    expect(wrongEvent).toEqual({
      attributed: false,
      reason: "EVENT_MISMATCH",
      commissionCents: 0n,
    });

    // 7. Monto flotante o negativo -> rechazado
    const floatAmount = resolveRpOrderAttribution(store, {
      orgId: SOLARIS_ORG_ID,
      rpCode: "valeria-qro",
      netTicketCents: 123.45,
    });
    expect(floatAmount).toEqual({
      attributed: false,
      reason: "INVALID_AMOUNT",
      commissionCents: 0n,
    });

    // 8. Registrar orden atribuida actualiza métricas exactamente en centavos BIGINT
    if (exact10.attributed) {
      const updated = store.recordAttributedOrder(
        exact10.rpCode,
        exact10.netTicketCents,
        exact10.commissionCents,
      );
      expect(updated?.attributedOrders).toBe(beforeOrders + 1);
      expect(updated?.attributedRevenueCents).toBe(1_140_000n);
      expect(updated?.attributedCommissionCents).toBe(114_000n);
    }
  });
});
