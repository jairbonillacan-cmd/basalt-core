/**
 * F2-007 (🟡 Tier Amarillo) — Suite de pruebas de Dominios Personalizados Tier 3
 * (`apps/api-core/src/routes/v1/domains.ts`) ejecutada sobre `workerd` (`vitest-pool-workers`).
 *
 * Cubre:
 * - Gate estricto Trust Tier 3 (`403 TIER_CUSTOM_DOMAIN_LOCKED` para Tier 1, Tier 2 y suspended; `201` para Tier 3)
 * - Validación estricta de hostnames (anti-SSRF, IPv4/IPv6, localhost/*.local/*.internal, *.eventos.now, CRLF, punycode, wildcards, longitudes)
 * - Unicidad global anti-takeover (`409 CUSTOM_DOMAIN_CONFLICT`)
 * - Máquina de estados `pending_dns -> pending_ssl -> active` + adaptador Cloudflare for SaaS (`AbortSignal.timeout(8_000)`)
 * - Allowlist dinámica de Turnstile (`isTurnstileHostnameAllowed`, `buildTurnstileAllowedHostnamesCsv`) y revocación inmediata en `DELETE`
 * - Aislamiento cross-org (`403 RBAC_FORBIDDEN` / `404`), RBAC (`org:manage_domains`) y CSRF `Origin`
 */

import { apiErrorEnvelopeSchema, generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  InMemoryAuthStore,
  SESSION_COOKIE_NAME,
  createAuthService,
  createOrgWithRole,
  issueSignedSession,
  type AuthAppEnv,
} from "../../auth";
import type { TrustTier } from "../../auth/types";
import type { OrgRole } from "../../middleware/rbac";
import {
  CUSTOM_DOMAIN_CNAME_TARGET,
  CUSTOM_DOMAIN_VERIFY_TXT_PREFIX,
  MAX_CUSTOM_DOMAINS_PER_ORG,
  buildTurnstileAllowedHostnamesCsv,
  createCloudflareForSaasAdapter,
  createCustomDomainsStore,
  createDomainsRoutes,
  isTurnstileHostnameAllowed,
  validateAndNormalizeCustomHostname,
  type ActiveCustomDomainResolution,
  type CloudflareCustomHostnameResult,
  type CloudflareForSaasAdapter,
  type CloudflareForSaasAdapterOptions,
  type CloudflareHostnameStatus,
  type CloudflareSaasFetchLike,
  type CloudflareSslStatus,
  type CustomDomainPublicDto,
  type CustomDomainRecord,
  type CustomDomainSslStatus,
  type CustomDomainStatus,
  type CustomDomainsStore,
  type DomainOrganizationInfo,
  type DomainsRoutesOptions,
  type HostnameValidationResult,
} from "./domains";

const STUDIO_ORIGIN = "https://studio.eventos.now";
const TEST_AUTH_SECRET = "test-only-domains-hmac-secret-32bytes-minimum-key";

function extractSessionCookiePair(setCookieHeader: string): string {
  return setCookieHeader.split(";")[0] ?? "";
}

interface MockSaasController {
  readonly adapter: CloudflareForSaasAdapter;
  readonly createdHostnames: string[];
  readonly deletedHostIds: string[];
  setStatus(hostname: string, hostnameStatus: CloudflareHostnameStatus, sslStatus: CloudflareSslStatus): void;
}

function createMockSaasController(): MockSaasController {
  const states = new Map<
    string,
    { hostnameStatus: CloudflareHostnameStatus; sslStatus: CloudflareSslStatus }
  >();
  const createdHostnames: string[] = [];
  const deletedHostIds: string[] = [];

  const adapter: CloudflareForSaasAdapter = {
    async createCustomHostname(input) {
      createdHostnames.push(input.hostname);
      states.set(input.hostname, {
        hostnameStatus: "pending",
        sslStatus: "pending_validation",
      });
      return {
        cfCustomHostId: `cf_host_${generateUuidV7()}`,
        hostnameStatus: "pending",
        sslStatus: "pending_validation",
        txtName: input.txtRecordName,
        txtValue: input.txtRecordValue,
        verificationErrors: [],
      };
    },
    async getCustomHostnameStatus(input) {
      const current = states.get(input.hostname) ?? {
        hostnameStatus: "pending" as const,
        sslStatus: "pending_validation" as const,
      };
      return {
        cfCustomHostId: input.cfCustomHostId,
        hostnameStatus: current.hostnameStatus,
        sslStatus: current.sslStatus,
        txtName: input.expectedTxtRecordName,
        txtValue: input.expectedTxtRecordValue,
        verificationErrors:
          current.sslStatus === "failed" ? ["caa_record_blocks_issuance"] : [],
      };
    },
    async deleteCustomHostname(input) {
      deletedHostIds.push(input.cfCustomHostId);
      states.delete(input.hostname);
    },
  };

  return {
    adapter,
    createdHostnames,
    deletedHostIds,
    setStatus(hostname, hostnameStatus, sslStatus) {
      states.set(hostname.toLowerCase(), { hostnameStatus, sslStatus });
    },
  };
}

function createDomainsHarness(opts: { readonly environment?: string } = {}) {
  const authStore = new InMemoryAuthStore();
  const domainsStore: CustomDomainsStore = createCustomDomainsStore();
  const saas = createMockSaasController();
  const allowlistSnapshots: Array<readonly string[]> = [];
  let clockMs = Date.parse("2026-12-10T18:00:00.000Z");

  const authService = createAuthService({
    store: authStore,
    authSecretOverride: TEST_AUTH_SECRET,
    environmentOverride: opts.environment ?? "production",
    now: () => clockMs,
  });

  const routeOptions: DomainsRoutesOptions = {
    authService,
    store: domainsStore,
    resolveOrganization: (orgId: string): DomainOrganizationInfo | null =>
      authStore.getOrganizationById(orgId),
    cloudflareAdapter: saas.adapter,
    onActiveHostnamesChanged: (hostnames) => {
      allowlistSnapshots.push(hostnames);
    },
  };

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(clockMs));
    await next();
  });
  app.route("/api/v1", createDomainsRoutes(routeOptions));

  const createVerifiedUserWithSession = async (email: string) => {
    const nowIso = new Date(clockMs).toISOString();
    const user = authStore.createUser({
      id: generateUuidV7(clockMs),
      email,
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Promotor Test",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const sessionCfg = authService.resolveSessionConfig();
    if (!sessionCfg) throw new Error("Session config unexpectedly null");
    const issued = await issueSignedSession({
      store: authStore,
      config: sessionCfg,
      user,
      authMethod: "passkey",
      emailVerifiedAtAuth: true,
      stepUpVerified: true,
      nowMs: clockMs,
    });
    return {
      user,
      cookie: extractSessionCookiePair(issued.setCookieHeader),
    };
  };

  const seedOrg = (input: {
    readonly slug: string;
    readonly displayName: string;
    readonly trustTier: TrustTier;
    readonly userId: string;
    readonly role: OrgRole;
  }) => createOrgWithRole(authStore, input);

  return {
    app,
    authStore,
    domainsStore,
    saas,
    allowlistSnapshots,
    advanceClock(ms: number) {
      clockMs += ms;
    },
    createVerifiedUserWithSession,
    seedOrg,
  };
}

describe("F2-007 api-core custom domains (Tier 3 Cloudflare for SaaS)", () => {
  it("strictly validates and normalizes hostnames while rejecting IPs, internal/local, *.eventos.now, CRLF, punycode, wildcards, ports, and paths", () => {
    const validFqdn: HostnameValidationResult =
      validateAndNormalizeCustomHostname("BOLETOS.SOLARIS.MX.");
    expect(validFqdn).toEqual({ ok: true, hostname: "boletos.solaris.mx" });

    expect(validateAndNormalizeCustomHostname("tickets.tempoclub-cdmx.mx")).toEqual({
      ok: true,
      hostname: "tickets.tempoclub-cdmx.mx",
    });

    const invalidInputs: readonly unknown[] = [
      "",
      "   ",
      12345,
      null,
      // IPv4 & IPv6
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "192.168.1.50",
      "0.0.0.0",
      "::1",
      "[::1]",
      "2001:db8::1",
      // localhost / internal / local
      "localhost",
      "api.localhost",
      "printer.local",
      "metadata.google.internal",
      "db.internal",
      "service.arpa",
      "router.lan",
      "intranet",
      // Platform takeover protection
      "eventos.now",
      "www.eventos.now",
      "studio.eventos.now",
      "custom.eventos.now",
      "spoof.sub.eventos.now",
      // Ports, schemes, paths, credentials, CRLF, wildcards, punycode, underscores
      "boletos.solaris.mx:443",
      "boletos.solaris.mx:8080",
      "https://boletos.solaris.mx",
      "boletos.solaris.mx/e/show",
      "boletos.solaris.mx?foo=bar",
      "boletos.solaris.mx#frag",
      "admin@boletos.solaris.mx",
      "boletos.solaris.mx\r\nX-Injected: 1",
      "boletos.solaris.mx\nEvil: true",
      "boletos.solaris.mx\0.mx",
      "boletos.solaris.mx, evil.com",
      "*.solaris.mx",
      "xn--solaris-0ya.mx",
      "boletos.xn--p1ai",
      "bad_host.solaris.mx",
      "-leading.solaris.mx",
      "trailing-.solaris.mx",
      ".leadingdot.mx",
      "double..dot.mx",
      "trailing..mx..",
      // Label > 63 chars & total > 253 chars
      `${"a".repeat(64)}.solaris.mx`,
      `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(20)}.mx`,
    ];

    for (const candidate of invalidInputs) {
      const res = validateAndNormalizeCustomHostname(candidate);
      expect(res.ok, `Expected invalid hostname to be rejected: ${String(candidate)}`).toBe(false);
    }
  });

  it("enforces Trust Tier 3 gate (403 TIER_CUSTOM_DOMAIN_LOCKED for Tier 1, Tier 2, suspended; 201 for Tier 3) and rejects global collisions (409)", async () => {
    const h = createDomainsHarness();
    const ownerA = await h.createVerifiedUserWithSession("owner-a@solaris.mx");
    const ownerB = await h.createVerifiedUserWithSession("owner-b@distrito.mx");

    const tier1 = h.seedOrg({
      slug: "tier1-org",
      displayName: "Tier 1 Org",
      trustTier: "tier_1",
      userId: ownerA.user.id,
      role: "owner",
    });
    const tier2 = h.seedOrg({
      slug: "tier2-org",
      displayName: "Tier 2 Org",
      trustTier: "tier_2",
      userId: ownerA.user.id,
      role: "owner",
    });
    const suspended = h.seedOrg({
      slug: "suspended-org",
      displayName: "Suspended Org",
      trustTier: "suspended",
      userId: ownerA.user.id,
      role: "owner",
    });
    const tier3A = h.seedOrg({
      slug: "solaris-mx",
      displayName: "Solaris MX",
      trustTier: "tier_3",
      userId: ownerA.user.id,
      role: "owner",
    });
    const tier3B = h.seedOrg({
      slug: "distrito-vivo",
      displayName: "Distrito Vivo",
      trustTier: "tier_3",
      userId: ownerB.user.id,
      role: "owner",
    });

    // Tier 1, Tier 2 y suspended -> 403 TIER_CUSTOM_DOMAIN_LOCKED
    for (const blockedOrg of [tier1.org, tier2.org, suspended.org]) {
      const res = await h.app.request(`/api/v1/orgs/${blockedOrg.id}/domains`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: ownerA.cookie,
        },
        body: JSON.stringify({ hostname: "boletos.solaris.mx" }),
      });
      expect(res.status).toBe(403);
      const payload: unknown = await res.json();
      const parsedErr = apiErrorEnvelopeSchema.safeParse(payload);
      expect(parsedErr.success).toBe(true);
      if (parsedErr.success) {
        expect(parsedErr.data.error.code).toBe("TIER_CUSTOM_DOMAIN_LOCKED");
      }
    }
    expect(h.saas.createdHostnames).toHaveLength(0);

    // Tier 3 -> 201 Created con CNAME custom.eventos.now + TXT CSPRNG + pending_dns
    const createRes = await h.app.request(`/api/v1/orgs/${tier3A.org.id}/domains`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: ownerA.cookie,
      },
      body: JSON.stringify({ hostname: "BOLETOS.SOLARIS.MX." }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as {
      domain: CustomDomainPublicDto;
      dnsInstructions: {
        cname: { type: string; name: string; target: string };
        txt: { type: string; name: string; value: string };
      };
    };

    expect(createdJson.domain.hostname).toBe("boletos.solaris.mx");
    expect(createdJson.domain.cnameTarget).toBe(CUSTOM_DOMAIN_CNAME_TARGET);
    expect(createdJson.domain.txtRecordName).toBe(
      `${CUSTOM_DOMAIN_VERIFY_TXT_PREFIX}.boletos.solaris.mx`,
    );
    expect(createdJson.domain.txtRecordValue).toMatch(/^eventos-verify=[A-Za-z0-9_-]{32}$/);
    expect(createdJson.domain.status).toBe("pending_dns");
    expect(createdJson.domain.sslStatus).toBe("pending");
    expect(createdJson.domain.turnstileAllowed).toBe(false);
    expect(createdJson.domain.showPoweredBy).toBe(true);
    expect(createdJson.dnsInstructions.cname.target).toBe("custom.eventos.now");

    // Rechazo 400 para hostname malicioso / interno / *.eventos.now vía HTTP
    for (const badHost of ["127.0.0.1", "evil.eventos.now", "db.internal", "*.solaris.mx"]) {
      const badRes = await h.app.request(`/api/v1/orgs/${tier3A.org.id}/domains`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: ownerA.cookie,
        },
        body: JSON.stringify({ hostname: badHost }),
      });
      expect(badRes.status).toBe(400);
    }

    // Colisión cross-org (anti domain takeover) -> 409 CUSTOM_DOMAIN_CONFLICT
    const conflictRes = await h.app.request(`/api/v1/orgs/${tier3B.org.id}/domains`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: ownerB.cookie,
      },
      body: JSON.stringify({ hostname: "boletos.solaris.mx" }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictJson = (await conflictRes.json()) as { error: { code: string } };
    expect(conflictJson.error.code).toBe("CUSTOM_DOMAIN_CONFLICT");

    // Tope máximo por organización (MAX_CUSTOM_DOMAINS_PER_ORG)
    for (let i = 2; i <= MAX_CUSTOM_DOMAINS_PER_ORG; i += 1) {
      const extraRes = await h.app.request(`/api/v1/orgs/${tier3A.org.id}/domains`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: STUDIO_ORIGIN,
          Cookie: ownerA.cookie,
        },
        body: JSON.stringify({ hostname: `tickets-${i}.solaris.mx` }),
      });
      expect(extraRes.status).toBe(201);
    }
    const overLimitRes = await h.app.request(`/api/v1/orgs/${tier3A.org.id}/domains`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: ownerA.cookie,
      },
      body: JSON.stringify({ hostname: "overflow.solaris.mx" }),
    });
    expect(overLimitRes.status).toBe(409);
  });

  it("transitions pending_dns -> pending_ssl -> active, dynamically updates Turnstile allowlist, and immediately revokes on DELETE", async () => {
    const h = createDomainsHarness();
    const owner = await h.createVerifiedUserWithSession("owner@solaris.mx");
    const { org } = h.seedOrg({
      slug: "solaris-mx",
      displayName: "Solaris MX",
      trustTier: "tier_3",
      userId: owner.user.id,
      role: "owner",
    });

    const createRes = await h.app.request(`/api/v1/orgs/${org.id}/domains`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: owner.cookie,
      },
      body: JSON.stringify({ hostname: "boletos.solaris.mx" }),
    });
    expect(createRes.status).toBe(201);
    const { domain } = (await createRes.json()) as { domain: CustomDomainPublicDto };

    // Estado 1: pending_dns -> NO resuelve y NO permitido en Turnstile
    expect(isTurnstileHostnameAllowed("boletos.solaris.mx", h.domainsStore, "production")).toBe(false);
    expect(h.domainsStore.isAllowedTurnstileHostname("boletos.solaris.mx", "production")).toBe(false);
    const resolvePendingRes = await h.app.request("/api/v1/domains/resolve?host=boletos.solaris.mx");
    expect(resolvePendingRes.status).toBe(404);

    // Estado 2: DNS verificado, SSL emitiéndose -> pending_ssl (aún NO permitido en Turnstile ni resolve)
    h.saas.setStatus("boletos.solaris.mx", "active", "pending_issuance");
    const verifySslPending = await h.app.request(
      `/api/v1/orgs/${org.id}/domains/${domain.id}/verify`,
      {
        method: "POST",
        headers: { Origin: STUDIO_ORIGIN, Cookie: owner.cookie },
      },
    );
    expect(verifySslPending.status).toBe(200);
    const sslPendingJson = (await verifySslPending.json()) as { domain: CustomDomainPublicDto };
    expect(sslPendingJson.domain.status).toBe("pending_ssl");
    expect(sslPendingJson.domain.sslStatus).toBe("pending");
    expect(sslPendingJson.domain.turnstileAllowed).toBe(false);
    expect(isTurnstileHostnameAllowed("boletos.solaris.mx", h.domainsStore, "production")).toBe(false);
    expect((await h.app.request("/api/v1/domains/resolve?host=boletos.solaris.mx")).status).toBe(404);

    // Estado 3: DNS + SSL activos -> active + permitido en Turnstile + resoluble en Edge
    h.saas.setStatus("boletos.solaris.mx", "active", "active");
    const verifyActive = await h.app.request(
      `/api/v1/orgs/${org.id}/domains/${domain.id}/verify`,
      {
        method: "POST",
        headers: { Origin: STUDIO_ORIGIN, Cookie: owner.cookie },
      },
    );
    expect(verifyActive.status).toBe(200);
    const activeJson = (await verifyActive.json()) as {
      domain: CustomDomainPublicDto;
      activeCustomHostnamesCount: number;
    };
    expect(activeJson.domain.status).toBe("active");
    expect(activeJson.domain.sslStatus).toBe("active");
    expect(activeJson.domain.turnstileAllowed).toBe(true);
    expect(activeJson.domain.verifiedAt).not.toBeNull();
    expect(activeJson.activeCustomHostnamesCount).toBe(1);

    // Resolución Edge rápida
    const resolveActiveRes = await h.app.request("/api/v1/domains/resolve?host=boletos.solaris.mx");
    expect(resolveActiveRes.status).toBe(200);
    const resolvedPayload = (await resolveActiveRes.json()) as {
      active: boolean;
      hostname: string;
      orgSlug: string;
      showPoweredBy: boolean;
    };
    expect(resolvedPayload).toMatchObject({
      active: true,
      hostname: "boletos.solaris.mx",
      orgSlug: "solaris-mx",
      showPoweredBy: true,
    });

    const directResolution: ActiveCustomDomainResolution | null =
      h.domainsStore.resolveHostname("boletos.solaris.mx");
    expect(directResolution?.orgSlug).toBe("solaris-mx");

    // Allowlist dinámica de Turnstile
    expect(isTurnstileHostnameAllowed("boletos.solaris.mx", h.domainsStore, "production")).toBe(true);
    expect(isTurnstileHostnameAllowed("eventos.now", h.domainsStore, "production")).toBe(true);
    expect(isTurnstileHostnameAllowed("www.eventos.now", h.domainsStore, "production")).toBe(true);
    expect(isTurnstileHostnameAllowed("studio.eventos.now", h.domainsStore, "production")).toBe(true);
    expect(isTurnstileHostnameAllowed("localhost", h.domainsStore, "production")).toBe(false);
    expect(isTurnstileHostnameAllowed("localhost", h.domainsStore, "development")).toBe(true);
    expect(isTurnstileHostnameAllowed("evil.com", h.domainsStore, "production")).toBe(false);
    expect(isTurnstileHostnameAllowed("eventos.now.evil.com", h.domainsStore, "production")).toBe(false);
    expect(isTurnstileHostnameAllowed("sub.eventos.now", h.domainsStore, "production")).toBe(false);
    expect(
      isTurnstileHostnameAllowed("boletos.solaris.mx\r\nX-Test: 1", h.domainsStore, "production"),
    ).toBe(false);

    const prodCsv = buildTurnstileAllowedHostnamesCsv(h.domainsStore, "production");
    expect(prodCsv).toContain("boletos.solaris.mx");
    expect(prodCsv).toContain("eventos.now");
    expect(prodCsv).not.toContain("localhost");
    const devCsv = buildTurnstileAllowedHostnamesCsv(h.domainsStore, "development");
    expect(devCsv).toContain("localhost");

    // Dominio suspendido o revocado queda bloqueado al instante
    const suspendedStatus: CustomDomainStatus = "suspended";
    const pendingSsl: CustomDomainSslStatus = "pending";
    const storedRecord: CustomDomainRecord | null = h.domainsStore.updateDomain(domain.id, {
      status: suspendedStatus,
    });
    expect(storedRecord?.status).toBe("suspended");
    expect(isTurnstileHostnameAllowed("boletos.solaris.mx", h.domainsStore, "production")).toBe(false);
    expect((await h.app.request("/api/v1/domains/resolve?host=boletos.solaris.mx")).status).toBe(404);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${org.id}/domains/${domain.id}/verify`, {
          method: "POST",
          headers: { Origin: STUDIO_ORIGIN, Cookie: owner.cookie },
        })
      ).status,
    ).toBe(409);

    // Restaurar a active para verificar revocación inmediata vía DELETE
    h.domainsStore.updateDomain(domain.id, { status: "active", sslStatus: pendingSsl });
    expect(isTurnstileHostnameAllowed("boletos.solaris.mx", h.domainsStore, "production")).toBe(false);
    h.domainsStore.updateDomain(domain.id, { status: "active", sslStatus: "active" });
    expect(isTurnstileHostnameAllowed("boletos.solaris.mx", h.domainsStore, "production")).toBe(true);

    // DELETE remueve inmediatamente de Turnstile y routing
    const deleteRes = await h.app.request(`/api/v1/orgs/${org.id}/domains/${domain.id}`, {
      method: "DELETE",
      headers: { Origin: STUDIO_ORIGIN, Cookie: owner.cookie },
    });
    expect(deleteRes.status).toBe(200);
    const deleteJson = (await deleteRes.json()) as {
      deleted: boolean;
      turnstileRevoked: boolean;
      cloudflareDeleted: boolean;
    };
    expect(deleteJson).toMatchObject({
      deleted: true,
      turnstileRevoked: true,
      cloudflareDeleted: true,
    });
    expect(isTurnstileHostnameAllowed("boletos.solaris.mx", h.domainsStore, "production")).toBe(false);
    expect(h.domainsStore.listActiveCustomHostnames()).toEqual([]);
    expect((await h.app.request("/api/v1/domains/resolve?host=boletos.solaris.mx")).status).toBe(404);
    expect(h.allowlistSnapshots).toEqual([["boletos.solaris.mx"], []]);
  });

  it("enforces cross-org 403 isolation, RBAC org:manage_domains, and CSRF Origin protection", async () => {
    const h = createDomainsHarness();
    const ownerA = await h.createVerifiedUserWithSession("owner-a@solaris.mx");
    const adminA = await h.createVerifiedUserWithSession("admin-a@solaris.mx");
    const ownerB = await h.createVerifiedUserWithSession("owner-b@otra.mx");

    const orgA = h.seedOrg({
      slug: "solaris-mx",
      displayName: "Solaris MX",
      trustTier: "tier_3",
      userId: ownerA.user.id,
      role: "owner",
    });
    h.authStore.upsertMembership({
      id: generateUuidV7(),
      organizationId: orgA.org.id,
      userId: adminA.user.id,
      role: "admin",
      createdAt: "2026-12-10T18:00:00.000Z",
    });
    const orgB = h.seedOrg({
      slug: "distrito-vivo",
      displayName: "Distrito Vivo",
      trustTier: "tier_3",
      userId: ownerB.user.id,
      role: "owner",
    });

    // Sin Origin -> 403 CSRF_ORIGIN_FORBIDDEN
    const noOriginRes = await h.app.request(`/api/v1/orgs/${orgA.org.id}/domains`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: ownerA.cookie,
      },
      body: JSON.stringify({ hostname: "boletos.solaris.mx" }),
    });
    expect(noOriginRes.status).toBe(403);

    // Rol `admin` (sin `org:manage_domains`) -> 403 al mutar y al consultar tokens DNS de dominios
    const adminPostRes = await h.app.request(`/api/v1/orgs/${orgA.org.id}/domains`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: adminA.cookie,
      },
      body: JSON.stringify({ hostname: "boletos.solaris.mx" }),
    });
    expect(adminPostRes.status).toBe(403);

    const adminGetRes = await h.app.request(`/api/v1/orgs/${orgA.org.id}/domains`, {
      method: "GET",
      headers: { Cookie: adminA.cookie },
    });
    expect(adminGetRes.status).toBe(403);

    // Owner A sí puede listar dominios de su propia organización (200)
    const ownerGetRes = await h.app.request(`/api/v1/orgs/${orgA.org.id}/domains`, {
      method: "GET",
      headers: { Cookie: ownerA.cookie },
    });
    expect(ownerGetRes.status).toBe(200);

    // Owner A crea y activa dominio
    const createRes = await h.app.request(`/api/v1/orgs/${orgA.org.id}/domains`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: STUDIO_ORIGIN,
        Cookie: ownerA.cookie,
      },
      body: JSON.stringify({ hostname: "boletos.solaris.mx" }),
    });
    expect(createRes.status).toBe(201);
    const { domain } = (await createRes.json()) as { domain: CustomDomainPublicDto };

    // Aislamiento cross-org: Owner B intentando GET/POST/verify/DELETE sobre Org A -> 403 RBAC_FORBIDDEN
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgA.org.id}/domains`, {
          method: "GET",
          headers: { Cookie: ownerB.cookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgA.org.id}/domains/${domain.id}/verify`, {
          method: "POST",
          headers: { Origin: STUDIO_ORIGIN, Cookie: ownerB.cookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgA.org.id}/domains/${domain.id}`, {
          method: "DELETE",
          headers: { Origin: STUDIO_ORIGIN, Cookie: ownerB.cookie },
        })
      ).status,
    ).toBe(403);

    // IDOR cross-org con URL de Org B y domainId de Org A -> 404 y dominio de Org A permanece intacto
    const idorDeleteRes = await h.app.request(`/api/v1/orgs/${orgB.org.id}/domains/${domain.id}`, {
      method: "DELETE",
      headers: { Origin: STUDIO_ORIGIN, Cookie: ownerB.cookie },
    });
    expect(idorDeleteRes.status).toBe(404);
    expect(h.domainsStore.getDomainById(domain.id)).not.toBeNull();

    // Sesión sin cookie -> 401 AUTH_REQUIRED
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgA.org.id}/domains`, {
          method: "GET",
          headers: { Cookie: `${SESSION_COOKIE_NAME}=invalid` },
        })
      ).status,
    ).toBe(401);
  });

  it("calls Cloudflare for SaaS REST API with TXT DV SSL and AbortSignal timeout", async () => {
    const calls: Array<{ url: string; method: string; body: string | null; hasSignal: boolean }> = [];
    const fetchMock: CloudflareSaasFetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
        hasSignal: init?.signal instanceof AbortSignal,
      });

      if (init?.method === "POST") {
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: "cf_ch_12345",
              status: "pending",
              ssl: { status: "pending_validation" },
              ownership_verification: {
                name: "_eventos-verify.boletos.solaris.mx",
                value: "eventos-verify=abc",
              },
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      if (init?.method === "GET") {
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: "cf_ch_12345",
              status: "active",
              ssl: { status: "active" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ success: true, result: { id: "cf_ch_12345" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const adapterOptions: CloudflareForSaasAdapterOptions = {
      zoneId: "zone_test_123",
      apiToken: "cf_test_token_non_secret_unit",
      fetchImpl: fetchMock,
    };
    const adapter = createCloudflareForSaasAdapter(adapterOptions);

    const created: CloudflareCustomHostnameResult = await adapter.createCustomHostname({
      hostname: "boletos.solaris.mx",
      txtRecordName: "_eventos-verify.boletos.solaris.mx",
      txtRecordValue: "eventos-verify=abc",
    });
    expect(created.cfCustomHostId).toBe("cf_ch_12345");
    expect(created.hostnameStatus).toBe("pending");
    expect(created.sslStatus).toBe("pending_validation");

    const status = await adapter.getCustomHostnameStatus({
      cfCustomHostId: "cf_ch_12345",
      hostname: "boletos.solaris.mx",
      expectedTxtRecordName: "_eventos-verify.boletos.solaris.mx",
      expectedTxtRecordValue: "eventos-verify=abc",
    });
    expect(status.hostnameStatus).toBe("active");
    expect(status.sslStatus).toBe("active");

    await adapter.deleteCustomHostname({
      cfCustomHostId: "cf_ch_12345",
      hostname: "boletos.solaris.mx",
    });

    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe(
      "https://api.cloudflare.com/client/v4/zones/zone_test_123/custom_hostnames",
    );
    expect(calls[0]?.hasSignal).toBe(true);
    expect(calls[0]?.body).toContain('"method":"txt"');
    expect(calls[0]?.body).toContain('"type":"dv"');
    expect(calls[1]?.hasSignal).toBe(true);
    expect(calls[2]?.method).toBe("DELETE");
    expect(calls[2]?.hasSignal).toBe(true);
  });

  it("enforces MAX_CUSTOM_DOMAINS_PER_ORG atomically under concurrent Promise.all bursts and fails closed in /domains/resolve when ownerOrg is suspended or missing", async () => {
    const authStore = new InMemoryAuthStore();
    const domainsStore = createCustomDomainsStore();
    const provisioned: string[] = [];
    const clockMs = Date.parse("2026-12-10T18:00:00.000Z");

    const authService = createAuthService({
      store: authStore,
      authSecretOverride: TEST_AUTH_SECRET,
      environmentOverride: "production",
      now: () => clockMs,
    });

    let hideOrg = false;
    const delayedSaas: CloudflareForSaasAdapter = {
      async createCustomHostname(input) {
        // Simular latencia real de red Cloudflare for SaaS para probar anti-TOCTOU
        await new Promise((resolve) => setTimeout(resolve, 10));
        provisioned.push(input.hostname);
        return {
          cfCustomHostId: `cf_burst_${generateUuidV7()}`,
          hostnameStatus: "pending",
          sslStatus: "pending_validation",
          txtName: input.txtRecordName,
          txtValue: input.txtRecordValue,
        };
      },
      async getCustomHostnameStatus(input) {
        return {
          cfCustomHostId: input.cfCustomHostId,
          hostnameStatus: "active",
          sslStatus: "active",
        };
      },
      async deleteCustomHostname() {},
    };

    const app = new Hono<AuthAppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", generateUuidV7(clockMs));
      await next();
    });
    app.route(
      "/api/v1",
      createDomainsRoutes({
        authService,
        store: domainsStore,
        resolveOrganization: (orgId) => (hideOrg ? null : authStore.getOrganizationById(orgId)),
        cloudflareAdapter: delayedSaas,
      }),
    );

    const nowIso = new Date(clockMs).toISOString();
    const owner = authStore.createUser({
      id: generateUuidV7(clockMs),
      email: "burst@solaris.mx",
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Burst Owner",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const sessionCfg = authService.resolveSessionConfig();
    if (!sessionCfg) throw new Error("Session config unexpectedly null");
    const issued = await issueSignedSession({
      store: authStore,
      config: sessionCfg,
      user: owner,
      authMethod: "passkey",
      emailVerifiedAtAuth: true,
      stepUpVerified: true,
      nowMs: clockMs,
    });
    const cookie = extractSessionCookiePair(issued.setCookieHeader);

    const { org } = createOrgWithRole(authStore, {
      slug: "solaris-burst",
      displayName: "Solaris Burst",
      trustTier: "tier_3",
      userId: owner.id,
      role: "owner",
    });

    // Ráfaga concurrente de 8 hostnames distintos -> exactamente MAX_CUSTOM_DOMAINS_PER_ORG (5) creados y 3 rechazados 409
    const burstResponses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        app.request(`/api/v1/orgs/${org.id}/domains`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: STUDIO_ORIGIN,
            Cookie: cookie,
          },
          body: JSON.stringify({ hostname: `burst-${idx + 1}.solaris.mx` }),
        }),
      ),
    );

    const createdResponses = burstResponses.filter((r) => r.status === 201);
    const conflictResponses = burstResponses.filter((r) => r.status === 409);
    expect(createdResponses).toHaveLength(MAX_CUSTOM_DOMAINS_PER_ORG);
    expect(conflictResponses).toHaveLength(3);
    expect(provisioned).toHaveLength(MAX_CUSTOM_DOMAINS_PER_ORG);
    expect(domainsStore.listDomainsByOrg(org.id)).toHaveLength(MAX_CUSTOM_DOMAINS_PER_ORG);

    // Activar uno de los dominios creados y probar fail-closed en /domains/resolve ante org suspendida o inexistente
    const firstDomain = domainsStore.listDomainsByOrg(org.id)[0];
    expect(firstDomain).toBeDefined();
    const verifyRes = await app.request(`/api/v1/orgs/${org.id}/domains/${firstDomain!.id}/verify`, {
      method: "POST",
      headers: { Origin: STUDIO_ORIGIN, Cookie: cookie },
    });
    expect(verifyRes.status).toBe(200);

    const activeResolve = await app.request(
      `/api/v1/domains/resolve?host=${encodeURIComponent(firstDomain!.hostname)}`,
    );
    expect(activeResolve.status).toBe(200);

    // 1) Organización suspendida -> 404 fail-closed + Cache-Control: no-store
    authStore.upsertOrganization({ ...org, trustTier: "suspended" });
    const suspendedResolve = await app.request(
      `/api/v1/domains/resolve?host=${encodeURIComponent(firstDomain!.hostname)}`,
    );
    expect(suspendedResolve.status).toBe(404);
    expect(suspendedResolve.headers.get("Cache-Control")).toBe("no-store");

    // 2) Organización inexistente (`resolveOrganization` retorna `null`) -> 404 fail-closed + Cache-Control: no-store
    authStore.upsertOrganization({ ...org, trustTier: "tier_3" });
    hideOrg = true;
    const missingOrgResolve = await app.request(
      `/api/v1/domains/resolve?host=${encodeURIComponent(firstDomain!.hostname)}`,
    );
    expect(missingOrgResolve.status).toBe(404);
    expect(missingOrgResolve.headers.get("Cache-Control")).toBe("no-store");
  });
});
