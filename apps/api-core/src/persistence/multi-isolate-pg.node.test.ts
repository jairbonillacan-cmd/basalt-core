/**
 * Multi-Isolate Production Persistence Proof (PostgreSQL 17 via PGlite + full 0000..0004 migrations + strict RLS).
 *
 * Spins up TWO completely separate `createApiCoreApp` instances (`isolateA` and `isolateB`)
 * with `seedDemoData: false` and `enforceDbBindingInProd: true` backed by the SAME real PG17 DB:
 * - Isolate A executes Auth OTP, Org Creation, Studio Event Create+Publish, RP Link, Hold + Free Checkout + Ed25519 Issuance.
 * - Isolate B starts with 100% EMPTY in-memory stores and proves:
 *   1. Cross-isolate `ev_session` verification & `/api/v1/me/summary` hydration from PG17.
 *   2. Cross-isolate RBAC org membership hydration (`200` for owner, `403` cross-tenant for fan).
 *   3. Cross-isolate `/api/v1/me/tickets` returning real PG17 tickets whose `qrPayload` passes cryptographic `verifyTicketQr` (Ed25519).
 *   4. Cross-isolate public `/api/v1/catalog/live`, `/api/v1/orgs/:slug/public`, and `/api/v1/rps/:code` from PG17.
 *   5. Global instant logout: `POST /api/v1/auth/logout` on Isolate B immediately invalidates the cookie on Isolate A (even with warm RAM cache!).
 */

import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { MIGRATIONS_DIR } from "@eventos/db/migrate";
import * as dbSchema from "@eventos/db/schema";
import {
  encodeBase64Url,
  generateEventSigningKeyPair,
  verifyTicketQr,
} from "@eventos/ticketing-domain";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiCoreApp } from "../index";
import { decryptEventQrPrivateKey, parsePgOrgRole } from "./pg-runtime";
import { TEST_UNBOUND_FETCHER } from "../test-env-helpers";

type TestPgDb = PgliteDatabase<typeof dbSchema>;

function extractSessionCookie(setCookieHeader: string | null): string {
  if (!setCookieHeader) {
    throw new Error("Missing Set-Cookie header");
  }
  const match = /ev_session=([^;]+)/.exec(setCookieHeader);
  if (!match?.[1]) {
    throw new Error(`ev_session cookie not found in: ${setCookieHeader}`);
  }
  return `ev_session=${match[1]}`;
}

describe("Multi-Isolate Cloudflare Workers <-> PostgreSQL 17 Persistence & Red-Tier RLS E2E", () => {
  let pglite: PGlite;
  let pgDb: TestPgDb;

  beforeAll(async () => {
    pglite = new PGlite({ extensions: { citext } });
    pgDb = drizzlePglite(pglite, { schema: dbSchema });
    await migratePglite(pgDb, { migrationsFolder: MIGRATIONS_DIR });
  });

  afterAll(async () => {
    await pglite.close();
  });

  it("persists Auth, Orgs, Events, RPs, Orders, and verifiable Ed25519 QRs across cold isolates and enforces global logout", async () => {
    const signingKp = await generateEventSigningKeyPair();
    const signingPrivateB64 = encodeBase64Url(signingKp.privateKeyPkcs8Bytes);
    const signingPublicB64 = signingKp.publicKeySpkiB64Url;

    const capturedOtps = new Map<string, string>();
    const otpDelivery = {
      async sendEmailOtp(input: { readonly email: string; readonly code: string }): Promise<void> {
        capturedOtps.set(input.email.toLowerCase(), input.code);
      },
    };
    const passTurnstile = {
      async verify() {
        return { ok: true as const, hostname: "staging.eventos.now", action: "login" };
      },
    };

    const stagingEnv: Env = Object.assign(
      {
        ENVIRONMENT: "staging",
        BETTER_AUTH_URL: "https://api-staging.eventos.now",
        PUBLIC_APP_URL: "https://staging.eventos.now",
        PUBLIC_STUDIO_URL: "https://studio-staging.eventos.now",
        TURNSTILE_ALLOWED_HOSTNAMES: "staging.eventos.now,studio-staging.eventos.now,localhost,127.0.0.1",
        EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
        WORKFLOWS_SVC: Object.assign({}, TEST_UNBOUND_FETCHER, {
          async triggerOrderFulfillment(payload: { readonly orderId: string }) {
            return { workflowId: `fulfill-${payload.orderId}` };
          },
        }),
        REALTIME: TEST_UNBOUND_FETCHER,
      } satisfies Env,
      {
        BETTER_AUTH_SECRET: "staging-shared-hmac-secret-32-bytes-minimum-value",
        ED25519_MASTER_KEK: "staging-event-qr-master-kek-32-bytes-minimum-value",
        TURNSTILE_SECRET: "turnstile-staging-secret-test",
        ED25519_SIGNING_PRIVATE_KEY_B64URL: signingPrivateB64,
        ED25519_SIGNING_PUBLIC_KEY_B64URL: signingPublicB64,
      },
    );

    // Two completely independent isolates sharing ONLY real PostgreSQL 17 (zero shared RAM!)
    const isolateA = createApiCoreApp({
      seedDemoData: false,
      enforceDbBindingInProd: true,
      pgWriteDb: pgDb,
      pgReadDb: pgDb,
      boundEnv: stagingEnv,
      otpDelivery,
      turnstileVerifier: passTurnstile,
    });
    const isolateB = createApiCoreApp({
      seedDemoData: false,
      enforceDbBindingInProd: true,
      pgWriteDb: pgDb,
      pgReadDb: pgDb,
      boundEnv: stagingEnv,
      otpDelivery,
      turnstileVerifier: passTurnstile,
    });

    const origin = "https://staging.eventos.now";

    // Stub Turnstile siteverify HTTP ONLY for holds/checkout middleware
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("challenges.cloudflare.com/turnstile/v0/siteverify")) {
        const bodyStr = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
        const action = bodyStr.includes("ts-checkout") ? "checkout_submit" : "hold_create";
        return Response.json(
          { success: true, hostname: "staging.eventos.now", action },
          { status: 200 },
        );
      }
      return originalFetch(input, init);
    };

    try {
      // 1. Organizer logs in via Email OTP on Isolate A
      const reqOtpOwner = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/auth/otp/request", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ email: "owner.multi@eventos.now", turnstileToken: "ts-owner-1" }),
        }),
        stagingEnv,
      );
      expect(reqOtpOwner.status).toBe(200);
      const ownerCode = capturedOtps.get("owner.multi@eventos.now");
      expect(ownerCode).toMatch(/^\d{6}$/);

      const verifyOwner = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/auth/otp/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ email: "owner.multi@eventos.now", code: ownerCode }),
        }),
        stagingEnv,
      );
      expect(verifyOwner.status).toBe(200);
      const ownerCookie = extractSessionCookie(verifyOwner.headers.get("Set-Cookie"));
      // MEDIUM-2 check: staging cookie is strictly host-only (no Domain=.eventos.now)
      expect(verifyOwner.headers.get("Set-Cookie")).not.toContain("Domain=.eventos.now");

      // 2. Organizer creates Organization (Tier 1) on Isolate A
      const createOrgRes = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/orgs", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: ownerCookie,
          },
          body: JSON.stringify({
            displayName: "Colectivo Querétaro Live",
            slug: "colectivo-qro-live",
            city: "queretaro",
            category: "musica",
            bio: "Sesiones independientes entre viñedos",
          }),
        }),
        stagingEnv,
      );
      expect(createOrgRes.status).toBe(201);
      const createdOrgBody = (await createOrgRes.json()) as {
        organization: { id: string; slug: string };
      };
      const orgId = createdOrgBody.organization.id;

      // 3. Organizer creates & publishes a FREE Tier 1 event on Isolate A
      const createEvRes = await isolateA.app.fetch(
        new Request(`https://api-staging.eventos.now/api/v1/studio/orgs/${orgId}/events`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: ownerCookie,
          },
          body: JSON.stringify({
            title: "Noche de Vinilos Querétaro",
            slug: "noche-vinilos-qro",
            city: "queretaro",
            category: "musica",
            venueName: "Vinícola El Marqués",
            startsAt: "2028-09-12T02:00:00.000Z",
            timezone: "America/Mexico_City",
            description: "Sesión gratuita de vinilos y jazz",
            tiers: [
              {
                name: "Acceso Gratis",
                kind: "general",
                priceCents: 0,
                capacity: 200,
              },
            ],
          }),
        }),
        stagingEnv,
      );
      expect(createEvRes.status).toBe(201);
      const createdEvBody = (await createEvRes.json()) as {
        event: { id: string; slug: string; tiers: Array<{ id: string }> };
      };
      const eventId = createdEvBody.event.id;
      const tierId = createdEvBody.event.tiers[0]!.id;

      const pubRes = await isolateA.app.fetch(
        new Request(
          `https://api-staging.eventos.now/api/v1/studio/orgs/${orgId}/events/${eventId}/publish`,
          {
            method: "POST",
            headers: { Origin: origin, Cookie: ownerCookie },
          },
        ),
        stagingEnv,
      );
      expect(pubRes.status).toBe(200);

      // 4. Organizer creates RP short link on Isolate A
      const createRpRes = await isolateA.app.fetch(
        new Request(`https://api-staging.eventos.now/api/v1/orgs/${orgId}/rps`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: ownerCookie,
          },
          body: JSON.stringify({
            code: "diego-qro-live",
            displayName: "Diego RP",
            eventId,
            commissionBps: 500,
          }),
        }),
        stagingEnv,
      );
      expect(createRpRes.status).toBe(201);

      // 5. Fan logs in on Isolate A, holds 1 free ticket & completes checkout (persisting Order + Ed25519 Ticket to PG17)
      const reqOtpFan = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/auth/otp/request", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ email: "fan.multi@eventos.now", turnstileToken: "ts-fan-1" }),
        }),
        stagingEnv,
      );
      expect(reqOtpFan.status).toBe(200);
      const fanCode = capturedOtps.get("fan.multi@eventos.now");
      expect(fanCode).toMatch(/^\d{6}$/);

      const verifyFan = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/auth/otp/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ email: "fan.multi@eventos.now", code: fanCode }),
        }),
        stagingEnv,
      );
      expect(verifyFan.status).toBe(200);
      const fanCookie = extractSessionCookie(verifyFan.headers.get("Set-Cookie"));

      const sessionHeader = "sess_multi_isolate_fan_01";
      const holdRes = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/holds", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            "X-Session-Id": sessionHeader,
            "X-Turnstile-Token": "ts-hold-unique-001",
            "Idempotency-Key": "idem-hold-multi-0001",
          },
          body: JSON.stringify({
            eventId,
            items: [{ releaseId: tierId, qty: 1 }],
            method: "spei",
          }),
        }),
        stagingEnv,
      );
      expect(holdRes.status).toBe(201);
      const holdBody = (await holdRes.json()) as { holdId: string; holdToken: string };

      const checkoutRes = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/checkout/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: fanCookie,
            "X-Session-Id": sessionHeader,
            "X-Hold-Token": holdBody.holdToken,
            "X-Turnstile-Token": "ts-checkout-unique-001",
            "Idempotency-Key": "idem-checkout-multi-0001",
          },
          body: JSON.stringify({
            holdId: holdBody.holdId,
            paymentMethod: "free",
            buyerEmail: "fan.multi@eventos.now",
            buyerName: "Camila Mendoza",
          }),
        }),
        stagingEnv,
      );
      expect(checkoutRes.status).toBe(201);

      // =========================================================================
      // ISOLATE B (100% COLD EMPTY RAM — PROVING TRUE MULTI-ISOLATE PERSISTENCE!)
      // =========================================================================

      // 6. Organizer authenticates on COLD Isolate B with ONLY the cookie issued by Isolate A
      const coldOwnerSummaryRes = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/me/summary", {
          headers: { Cookie: ownerCookie },
        }),
        stagingEnv,
      );
      expect(coldOwnerSummaryRes.status).toBe(200);
      const coldOwnerSummary = (await coldOwnerSummaryRes.json()) as {
        authenticated: boolean;
        user?: { email: string };
        organizations: Array<{ id: string; slug: string; role: string }>;
      };
      expect(coldOwnerSummary.authenticated).toBe(true);
      expect(coldOwnerSummary.user?.email).toBe("owner.multi@eventos.now");
      expect(coldOwnerSummary.organizations).toEqual([
        expect.objectContaining({
          id: orgId,
          slug: "colectivo-qro-live",
          role: "owner",
        }),
      ]);

      // Cross-isolate RBAC check: owner allowed (200), non-member fan denied (403)
      const coldDashboardOwner = await isolateB.app.fetch(
        new Request(`https://api-staging.eventos.now/api/v1/studio/orgs/${orgId}/dashboard`, {
          headers: { Cookie: ownerCookie },
        }),
        stagingEnv,
      );
      expect(coldDashboardOwner.status).toBe(200);

      const coldDashboardFan = await isolateB.app.fetch(
        new Request(`https://api-staging.eventos.now/api/v1/studio/orgs/${orgId}/dashboard`, {
          headers: { Cookie: fanCookie },
        }),
        stagingEnv,
      );
      expect(coldDashboardFan.status).toBe(403);

      // 7. Fan fetches wallet on COLD Isolate B -> receives REAL PG17 Ed25519 QR payload & verifies cryptographically!
      const coldFanSummaryRes = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/me/summary", {
          headers: { Cookie: fanCookie },
        }),
        stagingEnv,
      );
      const coldFanSummary = (await coldFanSummaryRes.json()) as {
        authenticated: boolean;
        activeTicketsCount: number;
      };
      expect(coldFanSummary.authenticated).toBe(true);
      expect(coldFanSummary.activeTicketsCount).toBe(1);

      const coldFanTicketsRes = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/me/tickets", {
          headers: { Cookie: fanCookie },
        }),
        stagingEnv,
      );
      expect(coldFanTicketsRes.status).toBe(200);
      const coldFanTicketsBody = (await coldFanTicketsRes.json()) as {
        tickets: Array<{ ticketId: string; eventId: string; qrPayload: string; status: string }>;
      };
      expect(coldFanTicketsBody.tickets).toHaveLength(1);
      const pgTicket = coldFanTicketsBody.tickets[0]!;
      expect(pgTicket.status).toBe("valid");
      expect(pgTicket.qrPayload.startsWith("v1.")).toBe(true);

      const qrCheck = await verifyTicketQr({
        payload: pgTicket.qrPayload,
        expectedEventId: eventId,
        publicKeysByVersion: new Map([[1, signingKp.publicKey]]),
      });
      expect(qrCheck.ok).toBe(true);

      // 8. Public catalog, public organizer profile, and RP short code all resolve on COLD Isolate B from PG17!
      const coldCatalogRes = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/catalog/live?city=queretaro"),
        stagingEnv,
      );
      expect(coldCatalogRes.status).toBe(200);
      const coldCatalog = (await coldCatalogRes.json()) as {
        source: string;
        events: Array<{ slug: string }>;
      };
      expect(coldCatalog.source).toBe("postgresql_17");
      expect(coldCatalog.events.some((e) => e.slug === "noche-vinilos-qro")).toBe(true);

      const coldPublicOrgRes = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/orgs/colectivo-qro-live/public"),
        stagingEnv,
      );
      expect(coldPublicOrgRes.status).toBe(200);

      const coldRpRes = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/rps/diego-qro-live"),
        stagingEnv,
      );
      expect(coldRpRes.status).toBe(200);
      const coldRpBody = (await coldRpRes.json()) as {
        code: string;
        orgSlug: string;
        eventSlug: string;
        redirectPath: string;
      };
      expect(coldRpBody.code).toBe("diego-qro-live");
      expect(coldRpBody.orgSlug).toBe("colectivo-qro-live");
      expect(coldRpBody.eventSlug).toBe("noche-vinilos-qro");
      expect(coldRpBody.redirectPath).toBe("/e/noche-vinilos-qro");

      // 8b. LOW-2 & LOW-3: Demo seed RPs/orgs do NOT leak when seedDemoData=false + PG17 active; unknown PG role throws
      const demoRpRes = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/rps/solaris-vip"),
        stagingEnv,
      );
      expect(demoRpRes.status).toBe(404);
      const demoOrgRes = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/orgs/solaris-mx/public"),
        stagingEnv,
      );
      expect(demoOrgRes.status).toBe(404);
      expect(() => parsePgOrgRole("unknown_role_escalated")).toThrow(
        "Unrecognized organization role from PostgreSQL",
      );

      // 8c. MEDIUM-4: Verify per-event Ed25519 private key is AES-256-GCM encrypted with org:event AAD in PG17
      // and tier mutations persist into public.ticket_releases!
      const keyRow = await pglite.query<{ qr_private_key_enc: Uint8Array }>(
        "SELECT qr_private_key_enc FROM public.events WHERE id = $1",
        [eventId],
      );
      const encBytes = keyRow.rows[0]?.qr_private_key_enc;
      expect(encBytes).toBeInstanceOf(Uint8Array);
      expect(encBytes!.byteLength).toBeGreaterThan(64);
      const decryptedPkcs8 = await decryptEventQrPrivateKey({
        masterKek: "staging-event-qr-master-kek-32-bytes-minimum-value",
        organizationId: orgId,
        eventId,
        ciphertext: encBytes!,
      });
      expect(Array.from(decryptedPkcs8)).toEqual(Array.from(signingKp.privateKeyPkcs8Bytes));
      await expect(
        decryptEventQrPrivateKey({
          masterKek: "staging-event-qr-master-kek-32-bytes-minimum-value",
          organizationId: "00000000-0000-7000-8000-000000000099",
          eventId,
          ciphertext: encBytes!,
        }),
      ).rejects.toThrow();

      const patchTierRes = await isolateA.app.fetch(
        new Request(
          `https://api-staging.eventos.now/api/v1/studio/orgs/${orgId}/events/${eventId}/tiers/${tierId}`,
          {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Origin: origin,
              Cookie: ownerCookie,
            },
            body: JSON.stringify({
              name: "Acceso Gratis VIP",
              capacity: 250,
            }),
          },
        ),
        stagingEnv,
      );
      expect(patchTierRes.status).toBe(200);
      const tierPgRow = await pglite.query<{ name: string; capacity: number }>(
        "SELECT name, capacity FROM public.ticket_releases WHERE id = $1",
        [tierId],
      );
      expect(tierPgRow.rows[0]).toEqual({ name: "Acceso Gratis VIP", capacity: 250 });

      // 8d. HIGH-2: Revoking ticket in PG17 immediately reflects on WARM Isolate A (never overwritten by stale RAM!)
      await pglite.query("UPDATE public.tickets SET status = 'revoked' WHERE id = $1", [
        pgTicket.ticketId,
      ]);
      const warmFanTicketsRes = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/me/tickets", {
          headers: { Cookie: fanCookie },
        }),
        stagingEnv,
      );
      expect(warmFanTicketsRes.status).toBe(200);
      const warmFanTicketsBody = (await warmFanTicketsRes.json()) as {
        tickets: Array<{ ticketId: string; status: string }>;
      };
      expect(warmFanTicketsBody.tickets).toHaveLength(1);
      expect(warmFanTicketsBody.tickets[0]?.status).toBe("revoked");

      // 8e. HIGH-3: Cache purge succeeds on COLD Isolate B for active owner, then fails (403) on WARM Isolate A
      // immediately after membership revocation in PG17 (along with promote-tier-3!)
      const coldPurgeOk = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/catalog/cache/purge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: ownerCookie,
          },
          body: JSON.stringify({ tags: ["org:colectivo-qro-live"] }),
        }),
        stagingEnv,
      );
      expect(coldPurgeOk.status).toBe(200);

      await pglite.query(
        "DELETE FROM public.organization_members WHERE organization_id = $1",
        [orgId],
      );
      const warmPurgeAfterRevoke = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/catalog/cache/purge", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: ownerCookie,
          },
          body: JSON.stringify({ tags: ["org:colectivo-qro-live"] }),
        }),
        stagingEnv,
      );
      expect(warmPurgeAfterRevoke.status).toBe(403);

      const warmPromoteAfterRevoke = await isolateA.app.fetch(
        new Request(`https://api-staging.eventos.now/api/v1/orgs/${orgId}/trust-tier/promote-tier3`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: ownerCookie,
          },
          body: JSON.stringify({ mode: "history_auto", reason: "Revisión automática" }),
        }),
        stagingEnv,
      );
      expect(warmPromoteAfterRevoke.status).toBe(403);

      // 9. GLOBAL CROSS-ISOLATE LOGOUT: logout on Isolate B IMMEDIATELY invalidates warm-RAM cookie on Isolate A!
      const logoutOnB = await isolateB.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/auth/logout", {
          method: "POST",
          headers: { Origin: origin, Cookie: ownerCookie },
        }),
        stagingEnv,
      );
      expect(logoutOnB.status).toBe(200);

      const replayOnWarmA = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/me/tickets", {
          headers: { Cookie: ownerCookie },
        }),
        stagingEnv,
      );
      expect(replayOnWarmA.status).toBe(401);

      const summaryOnWarmA = await isolateA.app.fetch(
        new Request("https://api-staging.eventos.now/api/v1/me/summary", {
          headers: { Cookie: ownerCookie },
        }),
        stagingEnv,
      );
      const summaryOnWarmABody = (await summaryOnWarmA.json()) as { authenticated: boolean };
      expect(summaryOnWarmABody.authenticated).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
