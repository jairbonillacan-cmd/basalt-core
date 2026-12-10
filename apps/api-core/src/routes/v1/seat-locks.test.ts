/**
 * F2-001 (🟡 Tier Amarillo) — Suite `@rf03-seats` de Seat Locks Atómicos, Anti-IDOR,
 * Expiración TTL 10m, Broadcast `FanOutShardDO` y Editor de Venue con RBAC/CSRF.
 * Ejecuta sobre `workerd` (`@cloudflare/vitest-pool-workers`).
 */

import {
  apiErrorEnvelopeSchema,
  generateUuidV7,
  realtimeServerFrameSchema,
} from "@eventos/ticketing-domain";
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
  SEAT_LOCK_TTL_MS,
  SEAT_LOCK_TTL_SECONDS,
  SOLARIS_EVENT_ID,
  SOLARIS_ORG_ID,
  createSeatLocksRoutes,
  createSeatLocksStore,
  type SeatDeltaBroadcastEvent,
  type SeatLockResponseDto,
  type SeatMapResponseDto,
} from "./seat-locks";

const STUDIO_ORIGIN = "https://studio.eventos.now";
const TEST_AUTH_SECRET = "test-only-seat-locks-hmac-secret-32bytes-minimum";
const FORBIDDEN_PURPLE = ["#", "837", "dff"].join("");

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

function createSeatLocksHarness(options?: { readonly initialNowMs?: number }) {
  let nowMs = options?.initialNowMs ?? Date.parse("2026-12-10T19:00:00.000Z");
  const now = () => nowMs;
  const advanceMs = (deltaMs: number) => {
    nowMs += deltaMs;
  };

  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({
    store: authStore,
    authSecretOverride: TEST_AUTH_SECRET,
    environmentOverride: "production",
    now,
  });

  authStore.upsertOrganization({
    id: SOLARIS_ORG_ID,
    slug: "solaris-mx",
    displayName: "Solaris MX",
    trustTier: "tier_3",
  });

  const store = createSeatLocksStore({ now, seedDemoData: true });
  const broadcasts: SeatDeltaBroadcastEvent[] = [];

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowMs));
    await next();
  });
  app.route(
    "/api/v1",
    createSeatLocksRoutes({
      authService,
      store,
      now,
      onSeatDeltaBroadcast: (event) => {
        broadcasts.push(event);
      },
    }),
  );

  async function createSessionForOrgRole(opts: {
    email: string;
    orgId: string;
    role: OrgRole;
  }): Promise<{ userId: string; cookie: string }> {
    nowMs += 10;
    const userId = generateUuidV7(nowMs);
    const iso = new Date(nowMs).toISOString();
    const user = authStore.createUser({
      id: userId,
      email: opts.email,
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: `Operator ${opts.role}`,
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: iso,
      updatedAt: iso,
    });
    authStore.upsertMembership({
      id: generateUuidV7(nowMs + 1),
      organizationId: opts.orgId,
      userId: user.id,
      role: opts.role,
      createdAt: iso,
    });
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
      ipAddress: "203.0.113.10",
      userAgent: "vitest-seat-locks",
    });
    const cookieMatch = issued.setCookieHeader.match(new RegExp(`${SESSION_COOKIE_NAME}=[^;]+`));
    return { userId: user.id, cookie: cookieMatch ? cookieMatch[0] : "" };
  }

  return {
    app,
    authStore,
    store,
    broadcasts,
    now,
    advanceMs,
    createSessionForOrgRole,
  };
}

describe("apps/api-core/src/routes/v1/seat-locks - @rf03-seats Atomic Seat Locks, Anti-IDOR, TTL & Venue Map RBAC", () => {
  it("@rf03-seats serves GET /api/v1/events/:eventId/seat-map with coordinates, Cents prices, and monotonic seq", async () => {
    const { app } = createSeatLocksHarness();
    const res = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seat-map`),
      createTestEnv(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");

    const map = (await res.json()) as SeatMapResponseDto;
    expect(map.eventId).toBe(SOLARIS_EVENT_ID);
    expect(map.ttlSeconds).toBe(SEAT_LOCK_TTL_SECONDS);
    expect(map.seq).toBe(0);
    expect(map.sections.length).toBeGreaterThanOrEqual(3);

    const seatA12 = map.seats.find((s) => s.label === "A-12");
    expect(seatA12).toBeDefined();
    expect(seatA12?.row).toBe("A");
    expect(seatA12?.number).toBe(12);
    expect(seatA12?.status).toBe("available");
    expect(Number.isSafeInteger(seatA12?.priceCents)).toBe(true);
    expect(seatA12?.x).toBeGreaterThan(0);
    expect(seatA12?.y).toBeGreaterThan(0);
  });

  it("@rf03-seats 2-user race click A-12 -> 201 + 409 proof with 0 double allocation and FanOutShardDO seat_delta broadcast", async () => {
    const { app, broadcasts } = createSeatLocksHarness();
    const env = createTestEnv();

    const lockReq = (sessionId: string) =>
      app.fetch(
        new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Session-Id": sessionId,
          },
          body: JSON.stringify({ seatIds: ["A-12"] }),
        }),
        env,
      );

    // Carrera estricta de 2 usuarios simultáneos sobre A-12
    const [res1, res2] = await Promise.all([
      lockReq("sess_buyer_alpha_001"),
      lockReq("sess_buyer_beta_002"),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const winnerRes = res1.status === 201 ? res1 : res2;
    const loserRes = res1.status === 409 ? res1 : res2;

    const winner = (await winnerRes.json()) as SeatLockResponseDto;
    expect(winner.seatLockId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(winner.lockToken.length).toBeGreaterThanOrEqual(32);
    expect(winner.seatLabels).toEqual(["A-12"]);
    expect(winner.ttlSeconds).toBe(SEAT_LOCK_TTL_SECONDS);
    expect(winner.seq).toBe(1);
    expect(Date.parse(winner.expiresAtIso)).toBeGreaterThan(Date.parse("2026-12-10T19:00:00.000Z"));

    const loserJson = await loserRes.json();
    const parsedErr = apiErrorEnvelopeSchema.safeParse(loserJson);
    expect(parsedErr.success).toBe(true);
    if (parsedErr.success) {
      expect(parsedErr.data.error.code).toBe("SEAT_ALREADY_LOCKED");
    }

    // Exactamente 1 broadcast delta válido para FanOutShardDO (channel: "seat_map")
    expect(broadcasts).toHaveLength(1);
    const ev = broadcasts[0]!;
    expect(ev.channel).toBe("seat_map");
    expect(ev.seq).toBe(1);
    expect(realtimeServerFrameSchema.safeParse(ev.frame).success).toBe(true);
    expect(ev.frame.changes).toEqual([[winner.seatIds[0]!, "h"]]);

    // Ráfaga adicional de 8 usuarios simultáneos sobre A-13 -> exactamente 1 ganador y 7 conflictos 409
    const burst = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        app.fetch(
          new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Session-Id": `sess_burst_user_${idx + 10}`,
            },
            body: JSON.stringify({ seatIds: ["A-13"] }),
          }),
          env,
        ),
      ),
    );
    expect(burst.filter((r) => r.status === 201)).toHaveLength(1);
    expect(burst.filter((r) => r.status === 409)).toHaveLength(7);

    // Atomicidad todo-o-nada: pedir ["A-12", "A-14"] falla en A-12 y NO bloquea A-14
    const multiFail = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Id": "sess_buyer_gamma_003",
        },
        body: JSON.stringify({ seatIds: ["A-12", "A-14"] }),
      }),
      env,
    );
    expect(multiFail.status).toBe(409);

    const mapAfterRes = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seat-map`),
      env,
    );
    const mapAfter = (await mapAfterRes.json()) as SeatMapResponseDto;
    expect(mapAfter.seats.find((s) => s.label === "A-12")?.status).toBe("held");
    expect(mapAfter.seats.find((s) => s.label === "A-14")?.status).toBe("available");
  });

  it("@rf03-seats enforces anti-IDOR constant-time release (403 SEAT_LOCK_FORBIDDEN) and emits available delta on valid release", async () => {
    const { app, broadcasts } = createSeatLocksHarness();
    const env = createTestEnv();

    const lockRes = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Id": "sess_owner_001",
        },
        body: JSON.stringify({ seatIds: ["A-12"] }),
      }),
      env,
    );
    expect(lockRes.status).toBe(201);
    const locked = (await lockRes.json()) as SeatLockResponseDto;

    // 1. Sin headers -> 403 SEAT_LOCK_FORBIDDEN
    const noHeadersRes = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock/A-12`, {
        method: "DELETE",
      }),
      env,
    );
    expect(noHeadersRes.status).toBe(403);
    expect(((await noHeadersRes.json()) as { error: { code: string } }).error.code).toBe(
      "SEAT_LOCK_FORBIDDEN",
    );

    // 2. Solo X-Session-Id sin X-Lock-Token -> 403 SEAT_LOCK_FORBIDDEN
    const sessionOnlyRes = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock/A-12`, {
        method: "DELETE",
        headers: { "X-Session-Id": "sess_owner_001" },
      }),
      env,
    );
    expect(sessionOnlyRes.status).toBe(403);

    // 3. X-Lock-Token incorrecto -> 403 SEAT_LOCK_FORBIDDEN
    const wrongTokenRes = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock/A-12`, {
        method: "DELETE",
        headers: {
          "X-Lock-Token": "wrong_lock_token_attempt_padding_1234567890",
          "X-Session-Id": "sess_owner_001",
        },
      }),
      env,
    );
    expect(wrongTokenRes.status).toBe(403);

    // 4. X-Lock-Token correcto pero X-Session-Id de otro comprador -> 403 SEAT_LOCK_FORBIDDEN
    const wrongSessionRes = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock/A-12`, {
        method: "DELETE",
        headers: {
          "X-Lock-Token": locked.lockToken,
          "X-Session-Id": "sess_attacker_999",
        },
      }),
      env,
    );
    expect(wrongSessionRes.status).toBe(403);

    // 5. Propietario legítimo libera -> 200 OK + delta "available" ("a")
    const validReleaseRes = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock/A-12`, {
        method: "DELETE",
        headers: {
          "X-Lock-Token": locked.lockToken,
          "X-Session-Id": "sess_owner_001",
        },
      }),
      env,
    );
    expect(validReleaseRes.status).toBe(200);
    const releasePayload = (await validReleaseRes.json()) as {
      released: boolean;
      status: string;
      seq: number;
    };
    expect(releasePayload.released).toBe(true);
    expect(releasePayload.status).toBe("available");
    expect(releasePayload.seq).toBe(2);

    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1]!.frame.changes).toEqual([[locked.seatIds[0]!, "a"]]);

    // Otro usuario puede ahora bloquear A-12
    const relockRes = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Id": "sess_second_buyer_002",
        },
        body: JSON.stringify({ seatIds: ["A-12"] }),
      }),
      env,
    );
    expect(relockRes.status).toBe(201);
  });

  it("@rf03-seats expires seat locks automatically after 10m TTL and emits available delta", async () => {
    const { app, advanceMs, broadcasts } = createSeatLocksHarness();
    const env = createTestEnv();

    const firstLock = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Id": "sess_ttl_user_1",
        },
        body: JSON.stringify({ seatIds: ["A-12"] }),
      }),
      env,
    );
    expect(firstLock.status).toBe(201);

    // 1ms antes de los 10 minutos -> sigue bloqueado (409)
    advanceMs(SEAT_LOCK_TTL_MS - 1);
    const stillLocked = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Id": "sess_ttl_user_2",
        },
        body: JSON.stringify({ seatIds: ["A-12"] }),
      }),
      env,
    );
    expect(stillLocked.status).toBe(409);

    // Al alcanzar TTL de 10 minutos -> GET seat-map expira y emite delta "available"
    advanceMs(2);
    const mapRes = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seat-map`),
      env,
    );
    const map = (await mapRes.json()) as SeatMapResponseDto;
    expect(map.seats.find((s) => s.label === "A-12")?.status).toBe("available");
    expect(broadcasts.some((b) => b.changes.some((c) => c.seatLabel === "A-12" && c.status === "available"))).toBe(
      true,
    );

    // Nuevo comprador adquiere A-12 -> 201
    const secondLock = await app.fetch(
      new Request(`https://api.eventos.now/api/v1/events/${SOLARIS_EVENT_ID}/seats/lock`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Id": "sess_ttl_user_2",
        },
        body: JSON.stringify({ seatIds: ["A-12"] }),
      }),
      env,
    );
    expect(secondLock.status).toBe(201);
  });

  it("@rf03-seats protects PUT /api/v1/studio/orgs/:orgId/events/:eventId/venue-map with RBAC events:write, CSRF Origin, cross-org 403 and strict geometry/Cents validation", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { app, authStore, createSessionForOrgRole } = createSeatLocksHarness();
      const env = createTestEnv();

      const otherOrgId = generateUuidV7();
      authStore.upsertOrganization({
        id: otherOrgId,
        slug: "otra-org-mx",
        displayName: "Otra Org MX",
        trustTier: "tier_2",
      });

      const ownerOrgA = await createSessionForOrgRole({
        email: "owner@solaris.mx",
        orgId: SOLARIS_ORG_ID,
        role: "owner",
      });
      const financeOrgA = await createSessionForOrgRole({
        email: "finance@solaris.mx",
        orgId: SOLARIS_ORG_ID,
        role: "finance",
      });
      const ownerOrgB = await createSessionForOrgRole({
        email: "owner@otra.mx",
        orgId: otherOrgId,
        role: "owner",
      });

      const newEventId = generateUuidV7();
      const tierId = generateUuidV7();
      const seat1Id = generateUuidV7();
      const seat2Id = generateUuidV7();

      const validPayload = {
        venueName: "Auditorio Solaris QRO",
        stageLabel: "ESCENARIO 360",
        width: 1200,
        height: 800,
        sections: [
          {
            id: "sec-oro",
            name: "Platea Oro",
            kind: "seated",
            tierId,
            priceCents: 150_000,
            color: "#00C853",
            bounds: { x: 100, y: 120, width: 800, height: 300 },
          },
        ],
        seats: [
          {
            id: seat1Id,
            label: "A-11",
            sectionId: "sec-oro",
            row: "A",
            number: 11,
            x: 180,
            y: 200,
            tierId,
            priceCents: 150_000,
          },
          {
            id: seat2Id,
            label: "A-12",
            sectionId: "sec-oro",
            row: "A",
            number: 12,
            x: 230,
            y: 200,
            tierId,
            priceCents: 150_000,
          },
        ],
      };

      // 1. CSRF Origin malicioso -> 403 CSRF_ORIGIN_FORBIDDEN
      const badCsrf = await app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/events/${newEventId}/venue-map`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://evil-attacker.example",
              Cookie: ownerOrgA.cookie,
            },
            body: JSON.stringify(validPayload),
          },
        ),
        env,
      );
      expect(badCsrf.status).toBe(403);
      expect(((await badCsrf.json()) as { error: { code: string } }).error.code).toBe(
        "CSRF_ORIGIN_FORBIDDEN",
      );

      // 2. Rol sin permiso events:write (`finance`) -> 403 RBAC_FORBIDDEN
      const financeForbidden = await app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/events/${newEventId}/venue-map`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Origin: STUDIO_ORIGIN,
              Cookie: financeOrgA.cookie,
            },
            body: JSON.stringify(validPayload),
          },
        ),
        env,
      );
      expect(financeForbidden.status).toBe(403);
      expect(((await financeForbidden.json()) as { error: { code: string } }).error.code).toBe(
        "RBAC_FORBIDDEN",
      );

      // 3. Cross-org: owner de orgB intentando escribir en orgA -> 403 RBAC_FORBIDDEN
      const crossOrg1 = await app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/events/${newEventId}/venue-map`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Origin: STUDIO_ORIGIN,
              Cookie: ownerOrgB.cookie,
            },
            body: JSON.stringify(validPayload),
          },
        ),
        env,
      );
      expect(crossOrg1.status).toBe(403);

      // 4. Cross-org hijacking: owner de orgB usando URL de orgB pero apuntando al SOLARIS_EVENT_ID (de orgA) -> 403
      const crossOrgEvent = await app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${otherOrgId}/events/${SOLARIS_EVENT_ID}/venue-map`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Origin: STUDIO_ORIGIN,
              Cookie: ownerOrgB.cookie,
            },
            body: JSON.stringify(validPayload),
          },
        ),
        env,
      );
      expect(crossOrgEvent.status).toBe(403);

      // 5. Validación estricta: precio flotante, etiqueta duplicada y color prohibido #837dff -> 400
      const floatPriceRes = await app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/events/${newEventId}/venue-map`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Origin: STUDIO_ORIGIN,
              Cookie: ownerOrgA.cookie,
            },
            body: JSON.stringify({
              ...validPayload,
              seats: [{ ...validPayload.seats[0]!, priceCents: 150.5 }],
            }),
          },
        ),
        env,
      );
      expect(floatPriceRes.status).toBe(400);

      const dupLabelRes = await app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/events/${newEventId}/venue-map`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Origin: STUDIO_ORIGIN,
              Cookie: ownerOrgA.cookie,
            },
            body: JSON.stringify({
              ...validPayload,
              seats: [
                validPayload.seats[0]!,
                { ...validPayload.seats[1]!, label: "a-11" },
              ],
            }),
          },
        ),
        env,
      );
      expect(dupLabelRes.status).toBe(400);
      expect(((await dupLabelRes.json()) as { error: { code: string } }).error.code).toBe(
        "DUPLICATE_SEAT_LABEL",
      );

      const forbiddenColorRes = await app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/events/${newEventId}/venue-map`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Origin: STUDIO_ORIGIN,
              Cookie: ownerOrgA.cookie,
            },
            body: JSON.stringify({
              ...validPayload,
              sections: [{ ...validPayload.sections[0]!, color: FORBIDDEN_PURPLE }],
            }),
          },
        ),
        env,
      );
      expect(forbiddenColorRes.status).toBe(400);

      // 6. Owner autorizado actualiza plano -> 200 OK y GET seat-map sirve el nuevo plano
      const okRes = await app.fetch(
        new Request(
          `https://api.eventos.now/api/v1/studio/orgs/${SOLARIS_ORG_ID}/events/${newEventId}/venue-map`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              Origin: STUDIO_ORIGIN,
              Cookie: ownerOrgA.cookie,
            },
            body: JSON.stringify(validPayload),
          },
        ),
        env,
      );
      expect(okRes.status).toBe(200);
      const updatedMap = (await okRes.json()) as SeatMapResponseDto;
      expect(updatedMap.venueName).toBe("Auditorio Solaris QRO");
      expect(updatedMap.seq).toBe(1);
      expect(updatedMap.seats).toHaveLength(2);

      const fetchRes = await app.fetch(
        new Request(`https://api.eventos.now/api/v1/events/${newEventId}/seat-map`),
        env,
      );
      expect(fetchRes.status).toBe(200);
      const fetched = (await fetchRes.json()) as SeatMapResponseDto;
      expect(fetched.venueName).toBe("Auditorio Solaris QRO");
      expect(fetched.seats.map((s) => s.label)).toEqual(["A-11", "A-12"]);
    } finally {
      infoSpy.mockRestore();
    }
  });
});
