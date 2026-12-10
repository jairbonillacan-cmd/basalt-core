/**
 * F2-006 (🟡 Tier Amarillo) — Suite de pruebas de API CRM LFPDPPP
 * (`/api/v1/studio/orgs/:orgId/crm/*` y `/api/v1/studio/crm/unsubscribe`).
 * Ejecuta sobre `workerd` (`vitest-pool-workers`).
 */

import { apiErrorEnvelopeSchema, cents, generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { TEST_UNBOUND_FETCHER } from "../../test-env-helpers";
import {
  InMemoryAuthStore,
  SESSION_COOKIE_NAME,
  createAuthService,
  issueSignedSession,
  type AuthAppEnv,
} from "../../auth";
import type { OrgRole } from "../../middleware/rbac";
import {
  createCrmRoutes,
  createCrmStore,
  isContactEligibleForChannel,
  isContactSuppressed,
  signCrmUnsubscribeToken,
  type CrmAudienceListResponseDto,
  type CrmCampaignCreateResponseDto,
  type CrmContactRecord,
  type CrmDeliveryAdapter,
  type CrmEmailDispatchPayload,
  type CrmOptOutResponseDto,
  type CrmWhatsappDispatchPayload,
} from "./crm";

const STUDIO_ORIGIN = "https://studio.eventos.now";
const TEST_AUTH_SECRET = "test-only-crm-auth-hmac-secret-32bytes-minimum";
const TEST_UNSUB_SECRET = "test-only-crm-unsubscribe-hmac-secret-32bytes-min";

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

function createCrmHarness(opts?: {
  readonly emailSendHook?:
    | ((payload: CrmEmailDispatchPayload) => Promise<{ ok: boolean; providerMessageId?: string }>)
    | undefined;
  readonly whatsappSendHook?:
    | ((payload: CrmWhatsappDispatchPayload) => Promise<{ ok: boolean; providerMessageId?: string }>)
    | undefined;
  readonly unsubscribeSecretOverride?: string | undefined;
}) {
  const authStore = new InMemoryAuthStore();
  const crmStore = createCrmStore({ seedDemoData: false });
  let nowMs = Date.parse("2026-12-10T18:00:00.000Z");

  const sentEmails: CrmEmailDispatchPayload[] = [];
  const sentWhatsapps: CrmWhatsappDispatchPayload[] = [];

  const deliveryAdapter: CrmDeliveryAdapter = {
    async sendEmailResend(payload) {
      sentEmails.push(payload);
      if (opts?.emailSendHook) {
        return opts.emailSendHook(payload);
      }
      return { ok: true, providerMessageId: `resend_${sentEmails.length}` };
    },
    async sendWhatsappMarketing(payload) {
      sentWhatsapps.push(payload);
      if (opts?.whatsappSendHook) {
        return opts.whatsappSendHook(payload);
      }
      return { ok: true, providerMessageId: `wa_${sentWhatsapps.length}` };
    },
  };

  const authService = createAuthService({
    store: authStore,
    authSecretOverride: TEST_AUTH_SECRET,
    environmentOverride: "production",
    now: () => nowMs,
  });

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowMs));
    await next();
  });
  app.route(
    "/api/v1/studio",
    createCrmRoutes({
      authService,
      store: crmStore,
      deliveryAdapter,
      unsubscribeSecretOverride: opts?.unsubscribeSecretOverride ?? TEST_UNSUB_SECRET,
      publicApiOrigin: "https://api.eventos.now",
      now: () => nowMs,
    }),
  );

  function seedOrg(slug: string, displayName: string): string {
    nowMs += 10;
    const orgId = generateUuidV7(nowMs);
    authStore.upsertOrganization({
      id: orgId,
      slug,
      displayName,
      trustTier: "tier_3",
    });
    return orgId;
  }

  function seedContact(
    input: Omit<CrmContactRecord, "contactId" | "createdAtIso" | "updatedAtIso" | "consentRecordedAtIso"> & {
      readonly contactId?: string | undefined;
      readonly consentRecordedAtIso?: string | undefined;
    },
  ): CrmContactRecord {
    nowMs += 10;
    const iso = new Date(nowMs).toISOString();
    return crmStore.upsertContact({
      contactId: input.contactId ?? generateUuidV7(nowMs),
      organizationId: input.organizationId,
      fullName: input.fullName,
      emailNormalized: input.emailNormalized,
      phoneE164: input.phoneE164,
      marketingEmailOptIn: input.marketingEmailOptIn,
      marketingWhatsappOptIn: input.marketingWhatsappOptIn,
      optOutAtIso: input.optOutAtIso,
      consentSource: input.consentSource,
      consentRecordedAtIso: input.consentRecordedAtIso ?? iso,
      tags: input.tags,
      totalSpentCents: input.totalSpentCents,
      ordersCount: input.ordersCount,
      lastEventTitle: input.lastEventTitle,
      citySlug: input.citySlug,
      createdAtIso: iso,
      updatedAtIso: iso,
    });
  }

  async function createSession(input: {
    readonly email: string;
    readonly orgId?: string | undefined;
    readonly role?: OrgRole | undefined;
  }): Promise<{ readonly userId: string; readonly cookie: string }> {
    nowMs += 10;
    const userId = generateUuidV7(nowMs);
    const iso = new Date(nowMs).toISOString();
    const user = authStore.createUser({
      id: userId,
      email: input.email,
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: `Operator ${input.role ?? "guest"}`,
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: iso,
      updatedAt: iso,
    });
    if (input.orgId && input.role) {
      authStore.upsertMembership({
        id: generateUuidV7(nowMs + 1),
        organizationId: input.orgId,
        userId,
        role: input.role,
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
      emailVerifiedAtAuth: true,
      stepUpVerified: true,
      nowMs,
      ipAddress: "203.0.113.20",
      userAgent: "vitest-crm",
    });

    const cookieMatch = issued.setCookieHeader.match(new RegExp(`${SESSION_COOKIE_NAME}=[^;]+`));
    return {
      userId,
      cookie: cookieMatch ? cookieMatch[0] : "",
    };
  }

  function request(
    path: string,
    init: {
      readonly method?: string | undefined;
      readonly cookie?: string | undefined;
      readonly origin?: string | null | undefined;
      readonly idempotencyKey?: string | undefined;
      readonly contentType?: string | undefined;
      readonly body?: unknown;
      readonly rawBody?: string | undefined;
    } = {},
  ) {
    const method = init.method ?? "GET";
    const headers = new Headers();
    if (init.cookie) headers.set("Cookie", init.cookie);
    if (init.origin !== null && method !== "GET" && method !== "HEAD") {
      headers.set("Origin", init.origin ?? STUDIO_ORIGIN);
    }
    if (init.idempotencyKey) {
      headers.set("Idempotency-Key", init.idempotencyKey);
    }
    if (init.rawBody !== undefined) {
      headers.set("Content-Type", init.contentType ?? "application/x-www-form-urlencoded");
    } else if (init.body !== undefined) {
      headers.set("Content-Type", init.contentType ?? "application/json");
    }
    const reqInit: RequestInit = {
      method,
      headers,
      ...(init.rawBody !== undefined
        ? { body: init.rawBody }
        : init.body !== undefined
          ? { body: JSON.stringify(init.body) }
          : {}),
    };
    return app.fetch(new Request(`https://api.eventos.now${path}`, reqInit), createTestEnv());
  }

  return {
    authStore,
    crmStore,
    sentEmails,
    sentWhatsapps,
    seedOrg,
    seedContact,
    createSession,
    request,
    nowMs: () => nowMs,
    advanceTime: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("F2-006 CRM LFPDPPP API - Opt-Out Suppression, Tenant Isolation, Credits & Audit", () => {
  it("opt-out suppression guarantee test: never dispatches Email or WhatsApp to optIn=false, Studio opt-out, or HMAC unsubscribe contacts", async () => {
    const h = createCrmHarness();
    const orgId = h.seedOrg("solaris-crm", "Solaris Live");
    const owner = await h.createSession({ email: "owner@solaris.example.com", orgId, role: "owner" });
    h.crmStore.setCreditsForOrg(orgId, { emailCredits: 50, whatsappCredits: 50 });

    const eligibleBoth = h.seedContact({
      organizationId: orgId,
      fullName: "Camila Mendoza",
      emailNormalized: "camila@correo.example.com",
      phoneE164: "+525511110001",
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: true,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      tags: ["vip", "cdmx", "comprador-recurrente"],
      totalSpentCents: cents(450_000),
      ordersCount: 4,
      lastEventTitle: "Solaris Sessions",
      citySlug: "cdmx",
    });

    const emailOnly = h.seedContact({
      organizationId: orgId,
      fullName: "Diego Morales",
      emailNormalized: "diego@correo.example.com",
      phoneE164: "+525511110002",
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: false,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      tags: ["vip", "cdmx"],
      totalSpentCents: cents(220_000),
      ordersCount: 2,
      lastEventTitle: "Solaris Sessions",
      citySlug: "cdmx",
    });

    const studioRevoked = h.seedContact({
      organizationId: orgId,
      fullName: "Mateo Castañeda",
      emailNormalized: "mateo@correo.example.com",
      phoneE164: "+525511110003",
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: true,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      tags: ["vip", "cdmx", "comprador-recurrente"],
      totalSpentCents: cents(600_000),
      ordersCount: 5,
      lastEventTitle: "Solaris Sessions",
      citySlug: "cdmx",
    });

    const hmacRevoked = h.seedContact({
      organizationId: orgId,
      fullName: "Sofía Herrera",
      emailNormalized: "sofia@correo.example.com",
      phoneE164: "+525511110004",
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: true,
      optOutAtIso: null,
      consentSource: "waitlist_opt_in",
      tags: ["vip", "cdmx"],
      totalSpentCents: cents(180_000),
      ordersCount: 2,
      lastEventTitle: "Noche Analógica",
      citySlug: "cdmx",
    });

    const neverOptedIn = h.seedContact({
      organizationId: orgId,
      fullName: "Luis Ramírez",
      emailNormalized: "luis@correo.example.com",
      phoneE164: "+525511110005",
      marketingEmailOptIn: false,
      marketingWhatsappOptIn: false,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      tags: ["vip", "cdmx"],
      totalSpentCents: cents(120_000),
      ordersCount: 1,
      lastEventTitle: "Solaris Sessions",
      citySlug: "cdmx",
    });

    // 1. Revocación ARCO desde Promoter Studio
    const optOutRes = await h.request(`/api/v1/studio/orgs/${orgId}/crm/contacts/opt-out`, {
      method: "POST",
      cookie: owner.cookie,
      body: {
        contactId: studioRevoked.contactId,
        reason: "solicitud_arco_asistente",
      },
    });
    expect(optOutRes.status).toBe(200);
    const optOutBody = (await optOutRes.json()) as CrmOptOutResponseDto;
    expect(optOutBody.marketingEmailOptIn).toBe(false);
    expect(optOutBody.marketingWhatsappOptIn).toBe(false);
    expect(optOutBody.optOutAtIso).toBeTruthy();

    // 2. Revocación pública ARCO vía enlace firmado HMAC (RFC 8058 One-Click sin sesión ni Origin)
    const validToken = await signCrmUnsubscribeToken({
      secret: TEST_UNSUB_SECRET,
      organizationId: orgId,
      contactId: hmacRevoked.contactId,
      issuedAtSec: Math.floor(h.nowMs() / 1_000),
    });
    const publicUnsubRes = await h.request(
      `/api/v1/studio/crm/unsubscribe?token=${encodeURIComponent(validToken)}`,
      {
        method: "POST",
        origin: null,
        rawBody: "List-Unsubscribe=One-Click",
      },
    );
    expect(publicUnsubRes.status).toBe(200);
    const unsubBody = (await publicUnsubRes.json()) as CrmOptOutResponseDto;
    expect(unsubBody.contactId).toBe(hmacRevoked.contactId);
    expect(unsubBody.marketingEmailOptIn).toBe(false);
    expect(unsubBody.marketingWhatsappOptIn).toBe(false);

    // Token manipulado o expirado rechazado con 403 INVALID_UNSUBSCRIBE_TOKEN
    const tamperedToken = `${validToken.slice(0, -4)}AAAA`;
    const tamperedRes = await h.request("/api/v1/studio/crm/unsubscribe", {
      method: "POST",
      origin: null,
      body: { token: tamperedToken },
    });
    expect(tamperedRes.status).toBe(403);
    const tamperedErr = apiErrorEnvelopeSchema.parse(await tamperedRes.json());
    expect(tamperedErr.error.code).toBe("INVALID_UNSUBSCRIBE_TOKEN");

    // 3. Campaña Email Resend con múltiples tags + contactIds incluyendo TODOS los suprimidos
    const emailCampRes = await h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
      method: "POST",
      cookie: owner.cookie,
      idempotencyKey: "camp-email-suppression-001",
      body: {
        channel: "email_resend",
        subject: "Preventa VIP · Solaris Sessions CDMX",
        body: "Acceso anticipado de 24 horas para nuestra comunidad verificada en CDMX.",
        tags: ["vip", "cdmx"],
        contactIds: [
          eligibleBoth.contactId,
          emailOnly.contactId,
          studioRevoked.contactId,
          hmacRevoked.contactId,
          neverOptedIn.contactId,
        ],
      },
    });
    expect(emailCampRes.status).toBe(201);
    const emailCamp = (await emailCampRes.json()) as CrmCampaignCreateResponseDto;

    // Solo Camila y Diego tienen email opt-in activo; Mateo, Sofía y Luis quedan estrictamente suprimidos
    expect(emailCamp.eligibleCount).toBe(2);
    expect(emailCamp.sentCount).toBe(2);
    expect(emailCamp.suppressedCount).toBe(3);
    expect(emailCamp.creditsCharged).toBe(2);
    expect(emailCamp.creditsRemaining).toBe(48);
    expect(h.sentEmails).toHaveLength(2);
    expect(h.sentEmails.map((m) => m.toEmail).sort()).toEqual([
      "camila@correo.example.com",
      "diego@correo.example.com",
    ]);

    // Ningún contacto revocado o sin opt-in recibió llamada saliente
    for (const dispatched of h.sentEmails) {
      expect(dispatched.toEmail).not.toBe("mateo@correo.example.com");
      expect(dispatched.toEmail).not.toBe("sofia@correo.example.com");
      expect(dispatched.toEmail).not.toBe("luis@correo.example.com");
      expect(dispatched.headers["List-Unsubscribe"]).toMatch(
        /^<https:\/\/api\.eventos\.now\/api\/v1\/studio\/crm\/unsubscribe\?token=/,
      );
      expect(dispatched.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
      expect(dispatched.textBody).toContain("LFPDPPP");
      expect(dispatched.signal).toBeInstanceOf(AbortSignal);
    }

    // 4. Campaña WhatsApp Marketing: SOLO Camila es elegible (Diego tiene whatsappOptIn=false; Mateo/Sofía/Luis suprimidos)
    const waCampRes = await h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
      method: "POST",
      cookie: owner.cookie,
      idempotencyKey: "camp-wa-suppression-001",
      body: {
        channel: "whatsapp_marketing",
        subject: "Últimos boletos Fase 2",
        body: "Reserva tu acceso directo hoy antes del cambio de fase a medianoche.",
        tags: ["vip", "cdmx"],
      },
    });
    expect(waCampRes.status).toBe(201);
    const waCamp = (await waCampRes.json()) as CrmCampaignCreateResponseDto;
    expect(waCamp.eligibleCount).toBe(1);
    expect(waCamp.sentCount).toBe(1);
    expect(waCamp.suppressedCount).toBe(4);
    expect(waCamp.creditsCharged).toBe(1);
    expect(waCamp.creditsRemaining).toBe(49);
    expect(h.sentWhatsapps).toHaveLength(1);
    expect(h.sentWhatsapps[0]?.toPhoneE164).toBe("+525511110001");
    expect(h.sentWhatsapps[0]?.arcoOptOutFooter).toContain("LFPDPPP");
    expect(h.sentWhatsapps[0]?.signal).toBeInstanceOf(AbortSignal);

    // 5. El enlace List-Unsubscribe incrustado en el correo de Camila realmente revoca a Camila si se invoca
    const camilaEmail = h.sentEmails.find((m) => m.contactId === eligibleBoth.contactId);
    expect(camilaEmail).toBeDefined();
    const unsubUrlObj = new URL(camilaEmail!.unsubscribeUrl);
    const camilaUnsubRes = await h.request(
      `${unsubUrlObj.pathname}${unsubUrlObj.search}`,
      { method: "POST", origin: null },
    );
    expect(camilaUnsubRes.status).toBe(200);

    const freshCamila = h.crmStore.getContactByIdForOrg(orgId, eligibleBoth.contactId)!;
    expect(isContactSuppressed(freshCamila)).toBe(true);
    expect(isContactEligibleForChannel(freshCamila, "email_resend")).toBe(false);
    expect(isContactEligibleForChannel(freshCamila, "whatsapp_marketing")).toBe(false);

    // Reintentar campaña WhatsApp con nueva key: ahora 0 elegibles, 5 suprimidos, 0 créditos cobrados
    const retryWaRes = await h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
      method: "POST",
      cookie: owner.cookie,
      idempotencyKey: "camp-wa-after-camila-optout",
      body: {
        channel: "whatsapp_marketing",
        subject: "Recordatorio final",
        body: "Última oportunidad para asegurar tu entrada a Solaris Sessions.",
        tags: ["vip", "cdmx"],
      },
    });
    expect(retryWaRes.status).toBe(201);
    const retryWa = (await retryWaRes.json()) as CrmCampaignCreateResponseDto;
    expect(retryWa.eligibleCount).toBe(0);
    expect(retryWa.sentCount).toBe(0);
    expect(retryWa.suppressedCount).toBe(5);
    expect(retryWa.creditsCharged).toBe(0);
    expect(retryWa.status).toBe("suppressed");
    expect(h.sentWhatsapps).toHaveLength(1);
  });

  it("RLS tenant isolation on CRM audiences: blocks cross-org access with 403 RBAC_FORBIDDEN and isolates contacts/campaigns per org", async () => {
    const h = createCrmHarness();
    const orgA = h.seedOrg("org-solaris-a", "Solaris Org A");
    const orgB = h.seedOrg("org-nocturno-b", "Nocturno Org B");

    const ownerA = await h.createSession({ email: "owner-a@solaris.example.com", orgId: orgA, role: "owner" });
    const ownerB = await h.createSession({ email: "owner-b@nocturno.example.com", orgId: orgB, role: "owner" });
    const financeA = await h.createSession({ email: "fin-a@solaris.example.com", orgId: orgA, role: "finance" });
    const doorA = await h.createSession({ email: "door-a@solaris.example.com", orgId: orgA, role: "gate_supervisor" });

    h.crmStore.setCreditsForOrg(orgA, { emailCredits: 100, whatsappCredits: 100 });
    h.crmStore.setCreditsForOrg(orgB, { emailCredits: 100, whatsappCredits: 100 });

    const contactOrgA = h.seedContact({
      organizationId: orgA,
      fullName: "Elena Org A",
      emailNormalized: "shared.fan@correo.example.com",
      phoneE164: "+525522220001",
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: true,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      tags: ["vip"],
      totalSpentCents: cents(300_000),
      ordersCount: 3,
      lastEventTitle: "Show Org A",
      citySlug: "cdmx",
    });

    const contactOrgB = h.seedContact({
      organizationId: orgB,
      fullName: "Marco Org B",
      emailNormalized: "shared.fan@correo.example.com",
      phoneE164: "+525522220002",
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: true,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      tags: ["vip"],
      totalSpentCents: cents(150_000),
      ordersCount: 1,
      lastEventTitle: "Show Org B",
      citySlug: "monterrey",
    });

    // 1. Org B intentando leer audiencias de Org A -> 403 RBAC_FORBIDDEN
    const crossReadAud = await h.request(`/api/v1/studio/orgs/${orgA}/crm/audiences`, {
      cookie: ownerB.cookie,
    });
    expect(crossReadAud.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await crossReadAud.json()).error.code).toBe("RBAC_FORBIDDEN");

    // 2. Org B intentando revocar contacto en Org A -> 403 RBAC_FORBIDDEN
    const crossOptOut = await h.request(`/api/v1/studio/orgs/${orgA}/crm/contacts/opt-out`, {
      method: "POST",
      cookie: ownerB.cookie,
      body: { contactId: contactOrgA.contactId },
    });
    expect(crossOptOut.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await crossOptOut.json()).error.code).toBe("RBAC_FORBIDDEN");

    // 3. Org B intentando enviar campaña en Org A -> 403 RBAC_FORBIDDEN
    const crossCamp = await h.request(`/api/v1/studio/orgs/${orgA}/crm/campaigns`, {
      method: "POST",
      cookie: ownerB.cookie,
      idempotencyKey: "cross-tenant-attempt-01",
      body: {
        channel: "email_resend",
        subject: "Intento indebido",
        body: "Este mensaje nunca debe enviarse a la audiencia de otra organización.",
      },
    });
    expect(crossCamp.status).toBe(403);
    expect(h.sentEmails).toHaveLength(0);

    // 4. Org B pasando el contactId de Org A bajo su propio orgId -> 404 (cero fuga ni mutación)
    const idorOptOut = await h.request(`/api/v1/studio/orgs/${orgB}/crm/contacts/opt-out`, {
      method: "POST",
      cookie: ownerB.cookie,
      body: { contactId: contactOrgA.contactId },
    });
    expect(idorOptOut.status).toBe(404);
    expect(h.crmStore.getContactByIdForOrg(orgA, contactOrgA.contactId)?.marketingEmailOptIn).toBe(true);

    // 5. Revocar en Org A NO afecta el registro independiente de Org B con el mismo email
    const optOutOrgA = await h.request(`/api/v1/studio/orgs/${orgA}/crm/contacts/opt-out`, {
      method: "POST",
      cookie: ownerA.cookie,
      body: { email: "shared.fan@correo.example.com" },
    });
    expect(optOutOrgA.status).toBe(200);
    expect(h.crmStore.getContactByIdForOrg(orgA, contactOrgA.contactId)?.optOutAtIso).toBeTruthy();
    expect(h.crmStore.getContactByIdForOrg(orgB, contactOrgB.contactId)?.optOutAtIso).toBeNull();
    expect(h.crmStore.getContactByIdForOrg(orgB, contactOrgB.contactId)?.marketingEmailOptIn).toBe(true);

    // 6. Campaña en Org B alcanza SOLO a Org B (nunca a Org A aunque pasen contactOrgA.contactId)
    const orgBCampRes = await h.request(`/api/v1/studio/orgs/${orgB}/crm/campaigns`, {
      method: "POST",
      cookie: ownerB.cookie,
      idempotencyKey: "orgb-isolated-camp-001",
      body: {
        channel: "email_resend",
        subject: "Preventa Nocturno Org B",
        body: "Invitación exclusiva para asistentes verificados de Nocturno en Monterrey.",
        contactIds: [contactOrgA.contactId, contactOrgB.contactId],
      },
    });
    expect(orgBCampRes.status).toBe(201);
    const orgBCamp = (await orgBCampRes.json()) as CrmCampaignCreateResponseDto;
    expect(orgBCamp.sentCount).toBe(1);
    expect(h.sentEmails).toHaveLength(1);
    expect(h.sentEmails[0]?.contactId).toBe(contactOrgB.contactId);
    expect(h.sentEmails[0]?.organizationId).toBe(orgB);

    // 7. RBAC intra-org mínimo privilegio + CSRF Origin
    const doorRead = await h.request(`/api/v1/studio/orgs/${orgA}/crm/audiences`, {
      cookie: doorA.cookie,
    });
    expect(doorRead.status).toBe(403);

    const financeRead = await h.request(`/api/v1/studio/orgs/${orgA}/crm/audiences`, {
      cookie: financeA.cookie,
    });
    expect(financeRead.status).toBe(200);

    const financeWrite = await h.request(`/api/v1/studio/orgs/${orgA}/crm/campaigns`, {
      method: "POST",
      cookie: financeA.cookie,
      idempotencyKey: "finance-cannot-send-01",
      body: {
        channel: "email_resend",
        subject: "Bloqueado para finance",
        body: "Un usuario con rol finance no puede despachar campañas marketing.",
      },
    });
    expect(financeWrite.status).toBe(403);

    const badOrigin = await h.request(`/api/v1/studio/orgs/${orgA}/crm/contacts/opt-out`, {
      method: "POST",
      cookie: ownerA.cookie,
      origin: "https://evil-phishing.example",
      body: { contactId: contactOrgA.contactId },
    });
    expect(badOrigin.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await badOrigin.json()).error.code).toBe("CSRF_ORIGIN_FORBIDDEN");
  });

  it("enforces integer credits (402), idempotent concurrency under Promise.all, partial-failure refund, and zero raw PII in logs", async () => {
    const consoleSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      let failSecondCall = false;
      let emailCallCounter = 0;

      const h = createCrmHarness({
        async emailSendHook(payload) {
          emailCallCounter += 1;
          await new Promise((resolve) => setTimeout(resolve, 15));
          if (failSecondCall && emailCallCounter === 2) {
            return { ok: false };
          }
          return { ok: true, providerMessageId: `resend_ok_${payload.contactId.slice(-6)}` };
        },
      });

      const orgId = h.seedOrg("atomic-crm-org", "Atomic CRM");
      const owner = await h.createSession({ email: "owner@atomic.example.com", orgId, role: "owner" });

      const secretEmail1 = "secreta.uno@privado.example.com";
      const secretEmail2 = "secreto.dos@privado.example.com";
      const secretPhone1 = "+525599887766";

      h.seedContact({
        organizationId: orgId,
        fullName: "Andrea Uno",
        emailNormalized: secretEmail1,
        phoneE164: secretPhone1,
        marketingEmailOptIn: true,
        marketingWhatsappOptIn: true,
        optOutAtIso: null,
        consentSource: "checkout_opt_in",
        tags: ["vip", "cdmx"],
        totalSpentCents: cents(250_000),
        ordersCount: 2,
        lastEventTitle: "Evento Uno",
        citySlug: "cdmx",
      });
      h.seedContact({
        organizationId: orgId,
        fullName: "Bruno Dos",
        emailNormalized: secretEmail2,
        phoneE164: "+525599887767",
        marketingEmailOptIn: true,
        marketingWhatsappOptIn: false,
        optOutAtIso: null,
        consentSource: "checkout_opt_in",
        tags: ["vip", "cdmx"],
        totalSpentCents: cents(150_000),
        ordersCount: 1,
        lastEventTitle: "Evento Uno",
        citySlug: "cdmx",
      });

      // 1. Créditos insuficientes (1 disponible < 2 requeridos) -> 402 sin deducir nada
      h.crmStore.setCreditsForOrg(orgId, { emailCredits: 1, whatsappCredits: 0 });
      const lowCreditRes = await h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: "camp-low-credits-001",
        body: {
          channel: "email_resend",
          subject: "Sin saldo suficiente",
          body: "Esta campaña requiere dos créditos y solo existe uno disponible.",
          tags: ["vip"],
        },
      });
      expect(lowCreditRes.status).toBe(402);
      const lowErr = apiErrorEnvelopeSchema.parse(await lowCreditRes.json());
      expect(lowErr.error.code).toBe("INSUFFICIENT_CRM_CREDITS");
      expect(h.crmStore.getCreditsForOrg(orgId).emailCredits).toBe(1);
      expect(h.sentEmails).toHaveLength(0);

      // 2. Promise.all con misma Idempotency-Key -> exactamente 1 cobro (2 créditos) y 2 correos enviados
      h.crmStore.setCreditsForOrg(orgId, { emailCredits: 5, whatsappCredits: 5 });
      const payload = {
        channel: "email_resend",
        subject: "Preventa Atómica Concurrente",
        body: "Verificación de deducción síncrona atómica e idempotencia bajo concurrencia.",
        tags: ["vip"],
      };
      const burst = await Promise.all(
        Array.from({ length: 5 }, () =>
          h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
            method: "POST",
            cookie: owner.cookie,
            idempotencyKey: "camp-burst-idem-001",
            body: payload,
          }),
        ),
      );
      const bodies = (await Promise.all(burst.map((r) => r.json()))) as CrmCampaignCreateResponseDto[];
      expect(burst.filter((r) => r.status === 201)).toHaveLength(1);
      expect(burst.filter((r) => r.status === 200)).toHaveLength(4);
      expect(bodies.filter((b) => b.idempotentReplay)).toHaveLength(4);
      expect(new Set(bodies.map((b) => b.campaignId)).size).toBe(1);
      expect(h.sentEmails).toHaveLength(2);
      expect(h.crmStore.getCreditsForOrg(orgId).emailCredits).toBe(3);

      // Conflicto de Idempotency-Key con payload distinto -> 409
      const conflictRes = await h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: "camp-burst-idem-001",
        body: {
          ...payload,
          subject: "Asunto diferente con la misma key",
        },
      });
      expect(conflictRes.status).toBe(409);
      expect(apiErrorEnvelopeSchema.parse(await conflictRes.json()).error.code).toBe(
        "IDEMPOTENCY_CONFLICT",
      );

      // 3. Carrera Promise.all con 2 keys distintas cuando solo hay 3 créditos (cada campaña exige 2) -> 1 éxito (201) + 1 402
      const [race1, race2] = await Promise.all([
        h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
          method: "POST",
          cookie: owner.cookie,
          idempotencyKey: "camp-race-key-alpha",
          body: payload,
        }),
        h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
          method: "POST",
          cookie: owner.cookie,
          idempotencyKey: "camp-race-key-beta",
          body: payload,
        }),
      ]);
      expect([race1.status, race2.status].sort()).toEqual([201, 402]);
      expect(h.crmStore.getCreditsForOrg(orgId).emailCredits).toBe(1);

      // 4. Fallo parcial de proveedor reembolsa el crédito no entregado
      h.crmStore.setCreditsForOrg(orgId, { emailCredits: 4, whatsappCredits: 0 });
      emailCallCounter = 0;
      failSecondCall = true;
      const partialRes = await h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
        method: "POST",
        cookie: owner.cookie,
        idempotencyKey: "camp-partial-refund-01",
        body: payload,
      });
      expect(partialRes.status).toBe(201);
      const partial = (await partialRes.json()) as CrmCampaignCreateResponseDto;
      expect(partial.status).toBe("partial_failure");
      expect(partial.sentCount).toBe(1);
      expect(partial.failedCount).toBe(1);
      expect(partial.creditsCharged).toBe(1);
      expect(partial.creditsRemaining).toBe(3);
      expect(h.crmStore.getCreditsForOrg(orgId).emailCredits).toBe(3);

      // 5. GET /audiences y GET /campaigns + filtros/paginación
      const audRes = await h.request(
        `/api/v1/studio/orgs/${orgId}/crm/audiences?tag=vip&channel=email&optInOnly=true&page=1&pageSize=1`,
        { cookie: owner.cookie },
      );
      expect(audRes.status).toBe(200);
      const audData = (await audRes.json()) as CrmAudienceListResponseDto;
      expect(audData.summary.totalContacts).toBe(2);
      expect(audData.summary.emailOptInCount).toBe(2);
      expect(audData.summary.whatsappOptInCount).toBe(1);
      expect(audData.summary.emailCreditsBalance).toBe(3);
      expect(audData.pagination).toEqual({ page: 1, pageSize: 1, totalItems: 2, totalPages: 2 });
      expect(audData.contacts).toHaveLength(1);
      // DTO enmascara PII
      expect(JSON.stringify(audData)).not.toContain(secretEmail1);
      expect(JSON.stringify(audData)).not.toContain(secretPhone1);

      const listCampRes = await h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
        cookie: owner.cookie,
      });
      expect(listCampRes.status).toBe(200);
      const listCampJson = (await listCampRes.json()) as {
        readonly campaigns: readonly unknown[];
        readonly credits: { readonly emailCreditsBalance: number };
      };
      expect(listCampJson.campaigns.length).toBeGreaterThanOrEqual(3);
      expect(listCampJson.credits.emailCreditsBalance).toBe(3);

      // 6. Cero PII cruda en audit_logs y console.info
      const serializedAudits = JSON.stringify(h.crmStore.listAuditLogsByOrg(orgId));
      const serializedAuthAudits = JSON.stringify(h.authStore.listAuditLogs());
      const serializedConsole = consoleSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      for (const blob of [serializedAudits, serializedAuthAudits, serializedConsole]) {
        expect(blob).not.toContain(secretEmail1);
        expect(blob).not.toContain(secretEmail2);
        expect(blob).not.toContain(secretPhone1);
      }
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("suppresses concurrent mid-dispatch ARCO opt-out, rejects expired HMAC token, and seeds demo Solaris CRM store cleanly", async () => {
    let midDispatchTriggered = false;
    let secondContactId = "";
    let orgIdRef = "";

    const h = createCrmHarness({
      async emailSendHook(payload) {
        if (!midDispatchTriggered && secondContactId) {
          midDispatchTriggered = true;
          // Mientras se envía al primer destinatario, llega una revocación ARCO para el segundo destinatario
          const token = await signCrmUnsubscribeToken({
            secret: TEST_UNSUB_SECRET,
            organizationId: orgIdRef,
            contactId: secondContactId,
            issuedAtSec: Math.floor(h.nowMs() / 1_000),
          });
          await h.request("/api/v1/studio/crm/unsubscribe", {
            method: "POST",
            origin: null,
            body: { token },
          });
        }
        return { ok: true, providerMessageId: `resend_${payload.contactId.slice(-6)}` };
      },
    });

    const orgId = h.seedOrg("concurrent-arco", "Concurrent ARCO Org");
    orgIdRef = orgId;
    const owner = await h.createSession({ email: "owner@arco.example.com", orgId, role: "owner" });
    h.crmStore.setCreditsForOrg(orgId, { emailCredits: 10, whatsappCredits: 0 });

    const first = h.seedContact({
      organizationId: orgId,
      fullName: "Primero Activo",
      emailNormalized: "primero@correo.example.com",
      phoneE164: null,
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: false,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      tags: ["preventa"],
      totalSpentCents: cents(100_000),
      ordersCount: 1,
      lastEventTitle: "Show A",
      citySlug: "cdmx",
    });

    const second = h.seedContact({
      organizationId: orgId,
      fullName: "Segundo Revocado En Vuelo",
      emailNormalized: "segundo@correo.example.com",
      phoneE164: null,
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: false,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      tags: ["preventa"],
      totalSpentCents: cents(100_000),
      ordersCount: 1,
      lastEventTitle: "Show A",
      citySlug: "cdmx",
    });
    secondContactId = second.contactId;

    const campRes = await h.request(`/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
      method: "POST",
      cookie: owner.cookie,
      idempotencyKey: "camp-mid-dispatch-arco-01",
      body: {
        channel: "email_resend",
        subject: "Preventa con baja ARCO concurrente",
        body: "Si un asistente revoca su consentimiento en vuelo, se suprime y se reembolsa el crédito.",
        tags: ["preventa"],
      },
    });
    expect(campRes.status).toBe(201);
    const camp = (await campRes.json()) as CrmCampaignCreateResponseDto;
    expect(camp.sentCount).toBe(1);
    expect(camp.suppressedCount).toBe(1);
    expect(camp.creditsCharged).toBe(1);
    expect(camp.creditsRemaining).toBe(9);
    expect(h.sentEmails.map((m) => m.contactId)).toEqual([first.contactId]);

    // Token expirado (> 365 días) -> 403 INVALID_UNSUBSCRIBE_TOKEN
    const expiredToken = await signCrmUnsubscribeToken({
      secret: TEST_UNSUB_SECRET,
      organizationId: orgId,
      contactId: first.contactId,
      issuedAtSec: Math.floor(h.nowMs() / 1_000) - 400 * 24 * 60 * 60,
    });
    const expRes = await h.request("/api/v1/studio/crm/unsubscribe", {
      method: "POST",
      origin: null,
      body: { token: expiredToken },
    });
    expect(expRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await expRes.json()).error.code).toBe(
      "INVALID_UNSUBSCRIBE_TOKEN",
    );

    // Store demo sembrado por defecto expone contactos LFPDPPP de Solaris sin errores
    const seededStore = createCrmStore({ seedDemoData: true });
    const seededContacts = seededStore.listContactsByOrg("019b04a2-8c1e-7a21-b410-9f4a20260011");
    expect(seededContacts.length).toBeGreaterThanOrEqual(4);
    expect(seededContacts.some((c) => c.optOutAtIso !== null)).toBe(true);
    expect(seededStore.getCreditsForOrg("019b04a2-8c1e-7a21-b410-9f4a20260011").emailCredits).toBe(1_200);
  });

  it("fails closed in default delivery adapter when Resend/WhatsApp keys are missing in production or omitted ENVIRONMENT and refunds 100% of credits", async () => {
    const authStore = new InMemoryAuthStore();
    const crmStore = createCrmStore({ seedDemoData: false });
    const nowMs = Date.parse("2026-12-10T19:00:00.000Z");

    const authService = createAuthService({
      store: authStore,
      authSecretOverride: TEST_AUTH_SECRET,
      environmentOverride: "production",
      now: () => nowMs,
    });

    // Sin deliveryAdapter mock -> usa createDefaultDeliveryAdapter
    const app = new Hono<AuthAppEnv>();
    app.use("*", async (c, next) => {
      c.set("requestId", generateUuidV7(nowMs));
      await next();
    });
    app.route(
      "/api/v1/studio",
      createCrmRoutes({
        authService,
        store: crmStore,
        unsubscribeSecretOverride: TEST_UNSUB_SECRET,
        now: () => nowMs,
      }),
    );

    const orgId = generateUuidV7(nowMs);
    const iso = new Date(nowMs).toISOString();
    authStore.upsertOrganization({
      id: orgId,
      slug: "prod-failclosed-crm",
      displayName: "Prod Fail-Closed Org",
      trustTier: "tier_3",
    });

    const userId = generateUuidV7(nowMs + 1);
    const user = authStore.createUser({
      id: userId,
      email: "owner@prod-failclosed.example.com",
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Prod Owner",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: iso,
      updatedAt: iso,
    });
    authStore.upsertMembership({
      id: generateUuidV7(nowMs + 2),
      organizationId: orgId,
      userId,
      role: "owner",
      createdAt: iso,
    });

    const prodEnv = Object.assign(createTestEnv(), { ENVIRONMENT: "production" });
    const omittedEnv = createTestEnv();
    Reflect.deleteProperty(omittedEnv, "ENVIRONMENT");

    const cfg = authService.resolveConfig(prodEnv);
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
      emailVerifiedAtAuth: true,
      stepUpVerified: true,
      nowMs,
      ipAddress: "203.0.113.30",
      userAgent: "vitest-crm-failclosed",
    });
    const cookieMatch = issued.setCookieHeader.match(new RegExp(`${SESSION_COOKIE_NAME}=[^;]+`));
    const cookie = cookieMatch ? cookieMatch[0] : "";

    crmStore.upsertContact({
      contactId: generateUuidV7(nowMs + 3),
      organizationId: orgId,
      fullName: "Elena Producción",
      emailNormalized: "elena.prod@correo.example.com",
      phoneE164: "+525512345678",
      marketingEmailOptIn: true,
      marketingWhatsappOptIn: true,
      optOutAtIso: null,
      consentSource: "checkout_opt_in",
      consentRecordedAtIso: iso,
      tags: ["vip"],
      totalSpentCents: cents(250_000),
      ordersCount: 2,
      lastEventTitle: "Solaris Sessions",
      citySlug: "cdmx",
      createdAtIso: iso,
      updatedAtIso: iso,
    });
    crmStore.setCreditsForOrg(orgId, { emailCredits: 10, whatsappCredits: 10 });

    const dispatch = (env: Env, key: string, channel: "email_resend" | "whatsapp_marketing") =>
      app.fetch(
        new Request(`https://api.eventos.now/api/v1/studio/orgs/${orgId}/crm/campaigns`, {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: STUDIO_ORIGIN,
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify({
            channel,
            subject: "Preventa producción fail-closed",
            body: "Si faltan credenciales reales en producción, no debe cobrarse ni simularse el envío.",
            tags: ["vip"],
          }),
        }),
        env,
      );

    // 1. ENVIRONMENT = "production" sin RESEND_API_KEY -> status: "failed", sentCount: 0, 100% reembolsado
    const prodEmailRes = await dispatch(prodEnv, "prod-email-nokey-01", "email_resend");
    expect(prodEmailRes.status).toBe(201);
    const prodEmail = (await prodEmailRes.json()) as CrmCampaignCreateResponseDto;
    expect(prodEmail.status).toBe("failed");
    expect(prodEmail.sentCount).toBe(0);
    expect(prodEmail.failedCount).toBe(1);
    expect(prodEmail.creditsCharged).toBe(0);
    expect(prodEmail.creditsRemaining).toBe(10);
    expect(crmStore.getCreditsForOrg(orgId).emailCredits).toBe(10);

    // 2. ENVIRONMENT = "production" sin credenciales WhatsApp -> status: "failed", 100% reembolsado
    const prodWaRes = await dispatch(prodEnv, "prod-wa-nokey-01", "whatsapp_marketing");
    expect(prodWaRes.status).toBe(201);
    const prodWa = (await prodWaRes.json()) as CrmCampaignCreateResponseDto;
    expect(prodWa.status).toBe("failed");
    expect(prodWa.sentCount).toBe(0);
    expect(prodWa.failedCount).toBe(1);
    expect(prodWa.creditsCharged).toBe(0);
    expect(prodWa.creditsRemaining).toBe(10);
    expect(crmStore.getCreditsForOrg(orgId).whatsappCredits).toBe(10);

    // 3. ENVIRONMENT omitido ("") -> fail-closed tanto en Email como en WhatsApp
    const omittedEmailRes = await dispatch(omittedEnv, "omitted-email-nokey-01", "email_resend");
    expect(omittedEmailRes.status).toBe(201);
    const omittedEmail = (await omittedEmailRes.json()) as CrmCampaignCreateResponseDto;
    expect(omittedEmail.status).toBe("failed");
    expect(omittedEmail.sentCount).toBe(0);
    expect(omittedEmail.creditsCharged).toBe(0);
    expect(crmStore.getCreditsForOrg(orgId).emailCredits).toBe(10);

    const omittedWaRes = await dispatch(omittedEnv, "omitted-wa-nokey-01", "whatsapp_marketing");
    expect(omittedWaRes.status).toBe(201);
    const omittedWa = (await omittedWaRes.json()) as CrmCampaignCreateResponseDto;
    expect(omittedWa.status).toBe("failed");
    expect(omittedWa.sentCount).toBe(0);
    expect(omittedWa.creditsCharged).toBe(0);
    expect(crmStore.getCreditsForOrg(orgId).whatsappCredits).toBe(10);

    // 4. ENVIRONMENT = "development" -> permite entrega simulada local
    const devEmailRes = await dispatch(createTestEnv(), "dev-email-sim-01", "email_resend");
    expect(devEmailRes.status).toBe(201);
    const devEmail = (await devEmailRes.json()) as CrmCampaignCreateResponseDto;
    expect(devEmail.status).toBe("sent");
    expect(devEmail.sentCount).toBe(1);
    expect(devEmail.creditsCharged).toBe(1);
    expect(devEmail.creditsRemaining).toBe(9);
    expect(crmStore.getCreditsForOrg(orgId).emailCredits).toBe(9);
  });
});
