/**
 * F1-012 (🔴 Tier Rojo) — Suite de pruebas de integración `workerd` para la API Staff:
 *   - `POST /api/v1/staff/auth/event-code` (hash SHA-256 tiempo constante, expiración, revocación, rate-limit 429, fail-closed prod)
 *   - `GET /api/v1/staff/events/:eventId/manifest?cursor=...` (token scope cross-event 403, deviceId mismatch 403, paginación delta, zero private keys)
 *   - `POST /api/v1/staff/events/:eventId/scans/sync` (resolución determinista multi-puerta en ambos órdenes, revocados, idempotencia, <=500)
 *   - Cero secretos, códigos de evento ni tokens Bearer en logs estructurados.
 */

import {
  apiErrorEnvelopeSchema,
  generateEventSigningKeyPair,
  generateUuidV7,
  signTicketQr,
} from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { TEST_UNBOUND_FETCHER } from "../../test-env-helpers";
import { createAuthService, createMeSummaryHandler, type AuthAppEnv } from "../../auth";
import {
  createStaffRoutes,
  createStaffStore,
  type StaffAuthEventCodeResponseDto,
  type StaffManifestResponseDto,
  type StaffScansSyncResponseDto,
  type StaffStore,
} from "./staff";

const ORG_A_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";
const ORG_B_ID = "019b04a2-8c1e-7a21-b410-9f4a20260012";
const EVENT_A_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";
const EVENT_B_ID = "019b05c3-9d2f-7b32-b410-9f4a20260102";
const TEST_STAFF_SECRET = "test-only-staff-hmac-secret-minimum-32-bytes-key";
const TEST_EVENT_CODE_A = "SOLARIS-2026";
const TEST_EVENT_CODE_EXPIRED = "EXPIRED-2025";

function createTestEnv(overrides?: Partial<Env>): Env {
  return {
    ENVIRONMENT: "development",
    BETTER_AUTH_URL: "http://127.0.0.1:8787",
    TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
    EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
    WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
    REALTIME: TEST_UNBOUND_FETCHER,
    ...overrides,
  };
}

async function createStaffHarness(opts?: {
  readonly environmentOverride?: string | undefined;
  readonly tokenSecretOverride?: string | undefined;
  readonly rateLimitMaxFailed?: number | undefined;
  readonly rateLimitGlobalMaxFailed?: number | undefined;
  readonly omitDefaultEnvironment?: boolean | undefined;
}) {
  let nowMs = Date.parse("2026-12-19T22:00:00.000Z");
  const store: StaffStore = createStaffStore();
  const kpA = await generateEventSigningKeyPair();
  const kpB = await generateEventSigningKeyPair();

  const ticket1Id = generateUuidV7(nowMs - 60_000);
  const ticket2Id = generateUuidV7(nowMs - 50_000);
  const ticket3Id = generateUuidV7(nowMs - 40_000);
  const revokedTicketId = generateUuidV7(nowMs - 30_000);

  const signed1 = await signTicketQr({
    ticketId: ticket1Id,
    eventId: EVENT_A_ID,
    keyVersion: 1,
    privateKey: kpA.privateKey,
  });
  const signed2 = await signTicketQr({
    ticketId: ticket2Id,
    eventId: EVENT_A_ID,
    keyVersion: 1,
    privateKey: kpA.privateKey,
  });
  const signed3 = await signTicketQr({
    ticketId: ticket3Id,
    eventId: EVENT_A_ID,
    keyVersion: 1,
    privateKey: kpA.privateKey,
  });
  const signedRevoked = await signTicketQr({
    ticketId: revokedTicketId,
    eventId: EVENT_A_ID,
    keyVersion: 1,
    privateKey: kpA.privateKey,
  });

  store.registerEvent({
    eventId: EVENT_A_ID,
    organizationId: ORG_A_ID,
    eventTitle: "Solaris Sessions · Vinícola El Marqués",
    activeKeyVersion: 1,
    publicKeysByVersion: { 1: kpA.publicKeySpkiB64Url },
    tickets: [
      {
        ticketId: ticket1Id,
        qrNonce: signed1.nonceB64Url,
        ticketTypeKind: "general",
        holderName: "Ana Paula Ruiz",
        seatLabel: null,
      },
      {
        ticketId: ticket2Id,
        qrNonce: signed2.nonceB64Url,
        ticketTypeKind: "table",
        holderName: "Luis Fernando Vega",
        seatLabel: "Mesa VIP 2",
      },
      {
        ticketId: ticket3Id,
        qrNonce: signed3.nonceB64Url,
        ticketTypeKind: "cortesia",
        holderName: "Invitado Especial",
        seatLabel: null,
      },
      {
        ticketId: revokedTicketId,
        qrNonce: signedRevoked.nonceB64Url,
        ticketTypeKind: "general",
        holderName: "Boleto Reembolsado",
        seatLabel: null,
      },
    ],
  });

  store.revokeTicketNonce(EVENT_A_ID, signedRevoked.nonceB64Url, "refund_revoked", nowMs - 10_000);

  store.registerEvent({
    eventId: EVENT_B_ID,
    organizationId: ORG_B_ID,
    eventTitle: "Nocturna Fest CDMX",
    activeKeyVersion: 1,
    publicKeysByVersion: { 1: kpB.publicKeySpkiB64Url },
    tickets: [],
  });

  const activeCode = await store.registerEventCode({
    eventId: EVENT_A_ID,
    organizationId: ORG_A_ID,
    plainCode: TEST_EVENT_CODE_A,
    label: "Puertas Principales",
    validFromMs: nowMs - 3_600_000,
    validUntilMs: nowMs + 6 * 3_600_000,
  });

  await store.registerEventCode({
    eventId: EVENT_A_ID,
    organizationId: ORG_A_ID,
    plainCode: TEST_EVENT_CODE_EXPIRED,
    label: "Turno Expirado",
    validFromMs: nowMs - 7_200_000,
    validUntilMs: nowMs - 1_000,
  });

  const authService = createAuthService({
    authSecretOverride: TEST_STAFF_SECRET,
    environmentOverride: opts?.environmentOverride ?? "production",
    now: () => nowMs,
  });

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowMs));
    await next();
  });
  app.get("/api/v1/me/summary", createMeSummaryHandler(authService));
  const resolvedEnvOverride =
    opts?.omitDefaultEnvironment === true
      ? undefined
      : (opts?.environmentOverride ?? "production");

  app.route(
    "/api/v1/staff",
    createStaffRoutes({
      store,
      tokenSecretOverride: opts?.tokenSecretOverride,
      environmentOverride: resolvedEnvOverride,
      rateLimitMaxFailed: opts?.rateLimitMaxFailed ?? 5,
      rateLimitGlobalMaxFailed: opts?.rateLimitGlobalMaxFailed,
      now: () => nowMs,
    }),
  );

  function request(path: string, init?: RequestInit, envOverride?: Partial<Env>): Promise<Response> {
    const baseEnv = createTestEnv(envOverride);
    const runtimeEnv: Env =
      opts?.omitDefaultEnvironment === true
        ? ({
            ...baseEnv,
            ENVIRONMENT: "" as Env["ENVIRONMENT"],
          } as Env)
        : baseEnv;
    return Promise.resolve(app.fetch(new Request(`https://api.eventos.now${path}`, init), runtimeEnv));
  }

  async function activateDevice(deviceId: string, gateName: string, ip = "198.51.100.10") {
    const res = await request("/api/v1/staff/auth/event-code", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Staff-Device-Id": deviceId,
        "CF-Connecting-IP": ip,
      },
      body: JSON.stringify({
        eventId: EVENT_A_ID,
        eventCode: TEST_EVENT_CODE_A,
        gateName,
      }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as StaffAuthEventCodeResponseDto;
  }

  return {
    store,
    kpA,
    tickets: {
      t1: { id: ticket1Id, signed: signed1 },
      t2: { id: ticket2Id, signed: signed2 },
      t3: { id: ticket3Id, signed: signed3 },
      revoked: { id: revokedTicketId, signed: signedRevoked },
    },
    activeCodeId: activeCode.id,
    getNowMs: () => nowMs,
    advanceTimeMs: (deltaMs: number) => {
      nowMs += deltaMs;
    },
    request,
    activateDevice,
  };
}

describe("F1-012 api-core (workerd): Staff Event-Code Auth, Rate-Limit, Scoped Manifest & Deterministic Multi-Door Sync", () => {
  it("authenticates staff device via SHA-256 event code, rejects expired/revoked codes, enforces (IP + eventId) 429 rate-limit, and fails closed in production without secret", async () => {
    // 1. Fail-closed en producción si falta secreto HMAC
    const noSecretHarness = await createStaffHarness({
      environmentOverride: "production",
      tokenSecretOverride: undefined,
    });
    const failClosedRes = await noSecretHarness.request("/api/v1/staff/auth/event-code", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Staff-Device-Id": "device-fail-closed",
        "CF-Connecting-IP": "198.51.100.1",
      },
      body: JSON.stringify({
        eventId: EVENT_A_ID,
        eventCode: TEST_EVENT_CODE_A,
        gateName: "Puerta 1",
      }),
    });
    expect(failClosedRes.status).toBe(503);
    expect(failClosedRes.headers.get("Cache-Control")).toBe("private, no-store");

    // 2. Flujo completo con secreto configurado y espía de logs para verificar cero fugas
    const logLines: string[] = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logLines.push(args.map((a) => String(a)).join(" "));
    });

    try {
      const harness = await createStaffHarness({
        environmentOverride: "production",
        tokenSecretOverride: TEST_STAFF_SECRET,
        rateLimitMaxFailed: 3,
      });

      // Código expirado -> 401 EVENT_CODE_EXPIRED
      const expiredRes = await harness.request("/api/v1/staff/auth/event-code", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Staff-Device-Id": "device-norte-01",
          "CF-Connecting-IP": "198.51.100.20",
        },
        body: JSON.stringify({
          eventId: EVENT_A_ID,
          eventCode: TEST_EVENT_CODE_EXPIRED,
          gateName: "Puerta Norte",
        }),
      });
      expect(expiredRes.status).toBe(401);
      const expiredParsed = apiErrorEnvelopeSchema.safeParse(await expiredRes.json());
      expect(expiredParsed.success).toBe(true);
      if (expiredParsed.success) {
        expect(expiredParsed.data.error.code).toBe("EVENT_CODE_EXPIRED");
      }

      // 3 intentos fallidos desde IP atacante sobre EVENT_A -> el 4o dispara 429 RATE_LIMITED
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const badRes = await harness.request("/api/v1/staff/auth/event-code", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Staff-Device-Id": "device-bruteforce",
            "CF-Connecting-IP": "203.0.113.77",
          },
          body: JSON.stringify({
            eventId: EVENT_A_ID,
            eventCode: `WRONG00${attempt}`,
            gateName: "Puerta Ataque",
          }),
        });
        expect(badRes.status).toBe(401);
      }

      const rateLimitedRes = await harness.request("/api/v1/staff/auth/event-code", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Staff-Device-Id": "device-bruteforce",
          "CF-Connecting-IP": "203.0.113.77",
        },
        body: JSON.stringify({
          eventId: EVENT_A_ID,
          eventCode: TEST_EVENT_CODE_A, // incluso con código válido ya está bloqueado por 429
          gateName: "Puerta Ataque",
        }),
      });
      expect(rateLimitedRes.status).toBe(429);
      expect(Number(rateLimitedRes.headers.get("Retry-After"))).toBeGreaterThan(0);
      const rlParsed = apiErrorEnvelopeSchema.safeParse(await rateLimitedRes.json());
      expect(rlParsed.success).toBe(true);
      if (rlParsed.success) {
        expect(rlParsed.data.error.code).toBe("RATE_LIMITED");
        expect(rlParsed.data.error.retryable).toBe(true);
      }

      // Dispositivo legítimo desde otra IP se autentica normalmente -> 200 con scope `staff_door`
      const authDto = await harness.activateDevice("device-norte-01", "Puerta Norte", "198.51.100.30");
      expect(authDto.tokenType).toBe("Bearer");
      expect(authDto.scope).toBe("staff_door");
      expect(authDto.eventId).toBe(EVENT_A_ID);
      expect(authDto.deviceId).toBe("device-norte-01");
      expect(authDto.publicKeySpkiB64Url).toBe(harness.kpA.publicKeySpkiB64Url);

      // El token `staff_door` jamás otorga sesión de usuario/finanzas/studio en `/api/v1/me/summary`
      const meRes = await harness.request("/api/v1/me/summary", {
        headers: {
          Authorization: `Bearer ${authDto.token}`,
          Cookie: `ev_session=${authDto.token}`,
        },
      });
      expect(meRes.status).toBe(200);
      const meJson = (await meRes.json()) as { authenticated: boolean; organizations: unknown[] };
      expect(meJson.authenticated).toBe(false);
      expect(meJson.organizations).toHaveLength(0);

      // Revocar el código invalida inmediatamente el token ya emitido
      harness.store.revokeEventCode(harness.activeCodeId, harness.getNowMs());
      const afterRevokeRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/manifest`, {
        headers: {
          Authorization: `Bearer ${authDto.token}`,
          "X-Staff-Device-Id": "device-norte-01",
        },
      });
      expect(afterRevokeRes.status).toBe(401);

      // Verificar ZERO secretos, códigos en texto plano o tokens Bearer en logs
      expect(logLines.length).toBeGreaterThan(0);
      for (const line of logLines) {
        expect(() => JSON.parse(line)).not.toThrow();
        expect(line).not.toContain(TEST_EVENT_CODE_A);
        expect(line).not.toContain(TEST_EVENT_CODE_EXPIRED);
        expect(line).not.toContain(authDto.token);
        expect(line).not.toContain(TEST_STAFF_SECRET);
      }
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("blocks cross-event IDOR (403 STAFF_EVENT_SCOPE_MISMATCH), spoofed X-Staff-Device-Id (403 STAFF_DEVICE_MISMATCH), tampered & expired tokens (401), and serves paginated delta manifests with Cache-Control private, no-store", async () => {
    const harness = await createStaffHarness({
      environmentOverride: "production",
      tokenSecretOverride: TEST_STAFF_SECRET,
    });

    const authNorte = await harness.activateDevice("device-norte-01", "Puerta Norte");

    // 1. Cross-event IDOR en manifest y scans/sync -> 403 STAFF_EVENT_SCOPE_MISMATCH
    const crossManifest = await harness.request(`/api/v1/staff/events/${EVENT_B_ID}/manifest`, {
      headers: {
        Authorization: `Bearer ${authNorte.token}`,
        "X-Staff-Device-Id": "device-norte-01",
      },
    });
    expect(crossManifest.status).toBe(403);
    const crossManifestErr = apiErrorEnvelopeSchema.safeParse(await crossManifest.json());
    expect(crossManifestErr.success).toBe(true);
    if (crossManifestErr.success) {
      expect(crossManifestErr.data.error.code).toBe("STAFF_EVENT_SCOPE_MISMATCH");
    }

    const crossSync = await harness.request(`/api/v1/staff/events/${EVENT_B_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authNorte.token}`,
        "X-Staff-Device-Id": "device-norte-01",
      },
      body: JSON.stringify({ scans: [] }),
    });
    expect(crossSync.status).toBe(403);

    // 2. Suplantación de X-Staff-Device-Id (o encabezado ausente) -> 403 STAFF_DEVICE_MISMATCH
    const spoofedDeviceManifest = await harness.request(
      `/api/v1/staff/events/${EVENT_A_ID}/manifest`,
      {
        headers: {
          Authorization: `Bearer ${authNorte.token}`,
          "X-Staff-Device-Id": "device-atacante-99",
        },
      },
    );
    expect(spoofedDeviceManifest.status).toBe(403);
    const spoofedErr = apiErrorEnvelopeSchema.safeParse(await spoofedDeviceManifest.json());
    expect(spoofedErr.success).toBe(true);
    if (spoofedErr.success) {
      expect(spoofedErr.data.error.code).toBe("STAFF_DEVICE_MISMATCH");
    }

    const missingDeviceSync = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authNorte.token}`,
      },
      body: JSON.stringify({ scans: [] }),
    });
    expect(missingDeviceSync.status).toBe(403);

    // 3. Token alterado 1 carácter -> 401 INVALID_STAFF_TOKEN
    const badToken = `${authNorte.token.slice(0, -1)}${authNorte.token.endsWith("A") ? "B" : "A"}`;
    const tamperedRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/manifest`, {
      headers: {
        Authorization: `Bearer ${badToken}`,
        "X-Staff-Device-Id": "device-norte-01",
      },
    });
    expect(tamperedRes.status).toBe(401);

    // 4. Manifiesto paginado/delta válido con `Cache-Control: private, no-store` y cero llaves privadas
    const page1Res = await harness.request(
      `/api/v1/staff/events/${EVENT_A_ID}/manifest?cursor=0&limit=2`,
      {
        headers: {
          Authorization: `Bearer ${authNorte.token}`,
          "X-Staff-Device-Id": "device-norte-01",
        },
      },
    );
    expect(page1Res.status).toBe(200);
    expect(page1Res.headers.get("Cache-Control")).toBe("private, no-store");
    const page1 = (await page1Res.json()) as StaffManifestResponseDto;
    expect(page1.publicKeySpkiB64Url).toBe(harness.kpA.publicKeySpkiB64Url);
    expect(page1.keyVersion).toBe(1);
    expect(page1.tickets).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(JSON.stringify(page1)).not.toContain("privateKey");

    const page2Res = await harness.request(
      `/api/v1/staff/events/${EVENT_A_ID}/manifest?cursor=${page1.nextCursor}&limit=10`,
      {
        headers: {
          Authorization: `Bearer ${authNorte.token}`,
          "X-Staff-Device-Id": "device-norte-01",
        },
      },
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as StaffManifestResponseDto;
    expect(page2.tickets).toHaveLength(2);
    expect(page2.hasMore).toBe(false);
    expect(page2.revokedNonces).toHaveLength(1);
    expect(page2.revokedNonces[0]?.qrNonce).toBe(harness.tickets.revoked.signed.nonceB64Url);

    // 5. Avanzar reloj más allá de `validUntilMs` -> 401 STAFF_TOKEN_EXPIRED
    harness.advanceTimeMs(7 * 3_600_000);
    const expiredTokenRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/manifest`, {
      headers: {
        Authorization: `Bearer ${authNorte.token}`,
        "X-Staff-Device-Id": "device-norte-01",
      },
    });
    expect(expiredTokenRes.status).toBe(401);
  });

  it("resolves multi-door duplicate offline scans deterministically in both orders, enforces idempotency, rejects revoked/unknown tickets and >500 batch limit", async () => {
    async function runMultiDoorApiScenario(order: "norte-first" | "sur-first") {
      const harness = await createStaffHarness({
        environmentOverride: "production",
        tokenSecretOverride: TEST_STAFF_SECRET,
      });

      const norteAuth = await harness.activateDevice("device-door-norte", "Puerta Norte", "198.51.100.51");
      const surAuth = await harness.activateDevice("device-door-sur", "Puerta Sur", "198.51.100.52");

      const baseMs = harness.getNowMs();
      const tNorte = baseMs - 15_000;
      const tSur = baseMs - 10_000;
      const scanIdNorte = generateUuidV7(tNorte);
      const scanIdSur = generateUuidV7(tSur);

      const syncNorte = async (cursor = "0") => {
        const res = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${norteAuth.token}`,
            "X-Staff-Device-Id": "device-door-norte",
          },
          body: JSON.stringify({
            cursor,
            scans: [
              {
                scanId: scanIdNorte,
                ticketId: harness.tickets.t1.id,
                qrNonce: harness.tickets.t1.signed.nonceB64Url,
                qrPayload: harness.tickets.t1.signed.payload,
                scannedAtMs: tNorte,
                gateName: "Puerta Norte",
                offlineMode: true,
              },
            ],
          }),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("Cache-Control")).toBe("private, no-store");
        return (await res.json()) as StaffScansSyncResponseDto;
      };

      const syncSur = async (cursor = "0") => {
        const res = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${surAuth.token}`,
            "X-Staff-Device-Id": "device-door-sur",
          },
          body: JSON.stringify({
            cursor,
            scans: [
              {
                scanId: scanIdSur,
                ticketId: harness.tickets.t1.id,
                qrNonce: harness.tickets.t1.signed.nonceB64Url,
                qrPayload: harness.tickets.t1.signed.payload,
                scannedAtMs: tSur,
                gateName: "Puerta Sur",
                offlineMode: true,
              },
            ],
          }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as StaffScansSyncResponseDto;
      };

      if (order === "norte-first") {
        const rNorte = await syncNorte();
        expect(rNorte.results[0]?.status).toBe("ACCEPTED");
        const rSur = await syncSur();
        expect(rSur.results[0]?.status).toBe("DUPLICATE_CONFLICT");
      } else {
        const rSur = await syncSur();
        expect(rSur.results[0]?.status).toBe("ACCEPTED");
        const rNorte = await syncNorte();
        expect(rNorte.results[0]?.status).toBe("ACCEPTED");
      }

      // Reenvío idempotente por ambas puertas devuelve SIEMPRE el mismo veredicto determinista final
      const finalNorte = await syncNorte("0");
      const finalSur = await syncSur("0");
      const authoritativeWinner = harness.store.getAuthoritativeWinner(
        EVENT_A_ID,
        harness.tickets.t1.signed.nonceB64Url,
      );

      return {
        finalNorteResult: finalNorte.results[0],
        finalSurResult: finalSur.results[0],
        authoritativeWinnerDeviceId: authoritativeWinner?.deviceId,
        authoritativeWinnerGateName: authoritativeWinner?.gateName,
        authoritativeWinnerScannedAtMs: authoritativeWinner?.scannedAtMs,
      };
    }

    const resAB = await runMultiDoorApiScenario("norte-first");
    const resBA = await runMultiDoorApiScenario("sur-first");

    expect(resAB.authoritativeWinnerDeviceId).toBe("device-door-norte");
    expect(resAB.authoritativeWinnerGateName).toBe("Puerta Norte");
    expect(resAB.finalNorteResult?.status).toBe("ACCEPTED");
    expect(resAB.finalSurResult?.status).toBe("DUPLICATE_CONFLICT");

    // Veredicto idéntico sin importar el orden en que sincronizaron las puertas
    expect(resBA.authoritativeWinnerDeviceId).toBe(resAB.authoritativeWinnerDeviceId);
    expect(resBA.authoritativeWinnerGateName).toBe(resAB.authoritativeWinnerGateName);
    expect(resBA.finalNorteResult?.status).toBe("ACCEPTED");
    expect(resBA.finalSurResult?.status).toBe("DUPLICATE_CONFLICT");
    if (resBA.finalSurResult?.status === "DUPLICATE_CONFLICT") {
      expect(resBA.finalSurResult.winnerDeviceId).toBe("device-door-norte");
      expect(resBA.finalSurResult.winnerGateName).toBe("Puerta Norte");
    }

    // Probar boleto revocado, boleto inexistente, idempotencia, colisión scanId y límite >500
    const harness = await createStaffHarness({
      environmentOverride: "production",
      tokenSecretOverride: TEST_STAFF_SECRET,
    });
    const auth = await harness.activateDevice("device-validation-01", "Puerta Validación");
    const nowMs = harness.getNowMs();

    const scanRevokedId = generateUuidV7(nowMs - 5_000);
    const scanUnknownId = generateUuidV7(nowMs - 4_000);
    const scanValidId = generateUuidV7(nowMs - 3_000);
    const unknownTicketId = generateUuidV7(nowMs - 99_000);
    const signedUnknown = await signTicketQr({
      ticketId: unknownTicketId,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: harness.kpA.privateKey,
    });

    const mixedRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
        "X-Staff-Device-Id": "device-validation-01",
      },
      body: JSON.stringify({
        cursor: "0",
        scans: [
          {
            scanId: scanRevokedId,
            ticketId: harness.tickets.revoked.id,
            qrNonce: harness.tickets.revoked.signed.nonceB64Url,
            qrPayload: harness.tickets.revoked.signed.payload,
            scannedAtMs: nowMs - 5_000,
            offlineMode: true,
          },
          {
            scanId: scanUnknownId,
            ticketId: unknownTicketId,
            qrNonce: signedUnknown.nonceB64Url,
            qrPayload: signedUnknown.payload,
            scannedAtMs: nowMs - 4_000,
            offlineMode: true,
          },
          {
            scanId: scanValidId,
            ticketId: harness.tickets.t2.id,
            qrNonce: harness.tickets.t2.signed.nonceB64Url,
            qrPayload: harness.tickets.t2.signed.payload,
            scannedAtMs: nowMs - 3_000,
            offlineMode: true,
          },
        ],
      }),
    });
    expect(mixedRes.status).toBe(200);
    const mixedBody = (await mixedRes.json()) as StaffScansSyncResponseDto;
    expect(mixedBody.results[0]?.status).toBe("REVOKED_TICKET");
    expect(mixedBody.results[1]?.status).toBe("UNKNOWN_TICKET");
    expect(mixedBody.results[2]?.status).toBe("ACCEPTED");
    expect(mixedBody.hasMore).toBe(false);

    // Reutilizar el mismo `scanId` con un boleto distinto -> 409 SCAN_ID_COLLISION
    const collisionRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
        "X-Staff-Device-Id": "device-validation-01",
      },
      body: JSON.stringify({
        scans: [
          {
            scanId: scanValidId,
            ticketId: harness.tickets.t3.id,
            qrNonce: harness.tickets.t3.signed.nonceB64Url,
            qrPayload: harness.tickets.t3.signed.payload,
            scannedAtMs: nowMs - 2_000,
            offlineMode: true,
          },
        ],
      }),
    });
    expect(collisionRes.status).toBe(409);

    // Lote > 500 escaneos -> 400 VALIDATION_ERROR
    const oversizedBatch = Array.from({ length: 501 }, () => ({
      scanId: generateUuidV7(nowMs - 1_000),
      ticketId: harness.tickets.t3.id,
      qrNonce: harness.tickets.t3.signed.nonceB64Url,
      qrPayload: harness.tickets.t3.signed.payload,
      scannedAtMs: nowMs - 1_000,
      offlineMode: true,
    }));
    const overRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
        "X-Staff-Device-Id": "device-validation-01",
      },
      body: JSON.stringify({ scans: oversizedBatch }),
    });
    expect(overRes.status).toBe(400);
  });

  it("security regressions: fail-closed when ENVIRONMENT is omitted/staging/preview, global IP 429 on eventId spraying, backdated clock rejection, and <1s code expiry edge", async () => {
    // 1. [HIGH] Fail-closed si falta ENVIRONMENT o es staging/preview sin secreto HMAC -> 503
    for (const scenario of [
      { label: "omitted", omitDefaultEnvironment: true, environmentOverride: undefined },
      { label: "staging", omitDefaultEnvironment: false, environmentOverride: "staging" },
      { label: "preview", omitDefaultEnvironment: false, environmentOverride: "preview" },
    ]) {
      const h = await createStaffHarness({
        omitDefaultEnvironment: scenario.omitDefaultEnvironment,
        environmentOverride: scenario.environmentOverride,
        tokenSecretOverride: undefined,
      });
      const res = await h.request("/api/v1/staff/auth/event-code", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Staff-Device-Id": `device-${scenario.label}`,
          "CF-Connecting-IP": "198.51.100.88",
        },
        body: JSON.stringify({
          eventId: EVENT_A_ID,
          eventCode: TEST_EVENT_CODE_A,
          gateName: "Puerta FailClosed",
        }),
      });
      expect(res.status).toBe(503);
      const errParsed = apiErrorEnvelopeSchema.safeParse(await res.json());
      expect(errParsed.success).toBe(true);
      if (errParsed.success) {
        expect(errParsed.data.error.code).toBe("STAFF_AUTH_UNAVAILABLE");
      }
    }

    // 2. [MEDIUM] Límite global por IP bloquea horizontal spraying rotando eventId distinto en cada intento
    const sprayHarness = await createStaffHarness({
      environmentOverride: "production",
      tokenSecretOverride: TEST_STAFF_SECRET,
      rateLimitMaxFailed: 3,
      rateLimitGlobalMaxFailed: 4,
    });
    for (let i = 0; i < 4; i += 1) {
      const res = await sprayHarness.request("/api/v1/staff/auth/event-code", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Staff-Device-Id": "device-sprayer-01",
          "CF-Connecting-IP": "203.0.113.200",
        },
        body: JSON.stringify({
          eventId: generateUuidV7(sprayHarness.getNowMs() + i), // UUID diferente cada vez
          eventCode: `SPRAY00${i}`,
          gateName: "Puerta Spray",
        }),
      });
      expect(res.status).toBe(401);
    }
    const blockedSpray = await sprayHarness.request("/api/v1/staff/auth/event-code", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Staff-Device-Id": "device-sprayer-01",
        "CF-Connecting-IP": "203.0.113.200",
      },
      body: JSON.stringify({
        eventId: EVENT_A_ID,
        eventCode: TEST_EVENT_CODE_A,
        gateName: "Puerta Spray",
      }),
    });
    expect(blockedSpray.status).toBe(429);
    expect(Number(blockedSpray.headers.get("Retry-After"))).toBeGreaterThan(0);

    // 3. [MEDIUM] Rechazar timestamps retrodatados (2020 o >72h atrás) y futuros (>5m) para impedir desplazar check-ins legítimos
    const clockHarness = await createStaffHarness({
      environmentOverride: "production",
      tokenSecretOverride: TEST_STAFF_SECRET,
    });
    const legitAuth = await clockHarness.activateDevice("device-legit-01", "Puerta Legítima", "198.51.100.61");
    const evilAuth = await clockHarness.activateDevice("device-clock-evil", "Puerta Reloj Malo", "198.51.100.62");
    const nowMs = clockHarness.getNowMs();

    // Puerta legítima hace check-in válido
    const legitScanId = generateUuidV7(nowMs - 10_000);
    const legitSync = await clockHarness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${legitAuth.token}`,
        "X-Staff-Device-Id": "device-legit-01",
      },
      body: JSON.stringify({
        scans: [
          {
            scanId: legitScanId,
            ticketId: clockHarness.tickets.t1.id,
            qrNonce: clockHarness.tickets.t1.signed.nonceB64Url,
            qrPayload: clockHarness.tickets.t1.signed.payload,
            scannedAtMs: nowMs - 10_000,
            offlineMode: true,
          },
        ],
      }),
    });
    expect(legitSync.status).toBe(200);

    // Dispositivo con reloj manipulado a 2020, 73h atrás o 10m futuro -> 400 VALIDATION_ERROR y NO desplaza ganador
    for (const badTs of [
      Date.UTC(2020, 6, 1),
      nowMs - 73 * 60 * 60 * 1_000,
      nowMs + 10 * 60 * 1_000,
    ]) {
      const badSync = await clockHarness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${evilAuth.token}`,
          "X-Staff-Device-Id": "device-clock-evil",
        },
        body: JSON.stringify({
          scans: [
            {
              scanId: generateUuidV7(nowMs),
              ticketId: clockHarness.tickets.t1.id,
              qrNonce: clockHarness.tickets.t1.signed.nonceB64Url,
              qrPayload: clockHarness.tickets.t1.signed.payload,
              scannedAtMs: badTs,
              offlineMode: true,
            },
          ],
        }),
      });
      expect(badSync.status).toBe(400);
    }

    const winnerAfterAttack = clockHarness.store.getAuthoritativeWinner(
      EVENT_A_ID,
      clockHarness.tickets.t1.signed.nonceB64Url,
    );
    expect(winnerAfterAttack?.deviceId).toBe("device-legit-01");
    expect(winnerAfterAttack?.scanId).toBe(legitScanId);

    // 4. [LOW] Código con < 1s antes de `validUntilMs` (expSec <= iatSec) -> 401 EVENT_CODE_EXPIRED (jamás emite token muerto)
    await clockHarness.store.registerEventCode({
      eventId: EVENT_A_ID,
      organizationId: ORG_A_ID,
      plainCode: "SUBSECOND-EDGE",
      label: "Borde <1s",
      validFromMs: nowMs - 60_000,
      validUntilMs: nowMs + 500, // mismo segundo Unix -> expSec === iatSec
    });
    const edgeRes = await clockHarness.request("/api/v1/staff/auth/event-code", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Staff-Device-Id": "device-edge-01",
        "CF-Connecting-IP": "198.51.100.63",
      },
      body: JSON.stringify({
        eventId: EVENT_A_ID,
        eventCode: "SUBSECOND-EDGE",
        gateName: "Puerta Borde",
      }),
    });
    expect(edgeRes.status).toBe(401);
    const edgeParsed = apiErrorEnvelopeSchema.safeParse(await edgeRes.json());
    expect(edgeParsed.success).toBe(true);
    if (edgeParsed.success) {
      expect(edgeParsed.data.error.code).toBe("EVENT_CODE_EXPIRED");
    }
  });

  it("AUD2-05 & AUD2-06: requires valid Ed25519 qrPayload (422), binds gateName & scannedAtMs to token iat, and paginates >2000 revocations with zero dropped sequences", async () => {
    const harness = await createStaffHarness({
      environmentOverride: "production",
      tokenSecretOverride: TEST_STAFF_SECRET,
    });
    const auth = await harness.activateDevice("device-aud205-01", "Puerta Principal", "198.51.100.70");
    const iatNowMs = harness.getNowMs();

    // 1. Forged / missing qrPayload -> 422 INVALID_QR_SIGNATURE
    const missingQrRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
        "X-Staff-Device-Id": "device-aud205-01",
      },
      body: JSON.stringify({
        scans: [
          {
            scanId: generateUuidV7(iatNowMs),
            ticketId: harness.tickets.t1.id,
            qrNonce: harness.tickets.t1.signed.nonceB64Url,
            scannedAtMs: iatNowMs,
            offlineMode: false,
          },
        ],
      }),
    });
    expect(missingQrRes.status).toBe(422);
    expect(apiErrorEnvelopeSchema.parse(await missingQrRes.json()).error.code).toBe(
      "INVALID_QR_SIGNATURE",
    );

    // Signed with rogue keypair -> 422 INVALID_QR_SIGNATURE (zero state mutation)
    const rogueKp = await generateEventSigningKeyPair();
    const forgedQr = await signTicketQr({
      ticketId: harness.tickets.t1.id,
      eventId: EVENT_A_ID,
      keyVersion: 1,
      privateKey: rogueKp.privateKey,
    });
    const forgedRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
        "X-Staff-Device-Id": "device-aud205-01",
      },
      body: JSON.stringify({
        scans: [
          {
            scanId: generateUuidV7(iatNowMs + 1),
            ticketId: harness.tickets.t1.id,
            qrNonce: forgedQr.nonceB64Url,
            qrPayload: forgedQr.payload,
            scannedAtMs: iatNowMs,
            offlineMode: false,
          },
        ],
      }),
    });
    expect(forgedRes.status).toBe(422);
    expect(apiErrorEnvelopeSchema.parse(await forgedRes.json()).error.code).toBe(
      "INVALID_QR_SIGNATURE",
    );
    expect(
      harness.store.getAuthoritativeWinner(EVENT_A_ID, harness.tickets.t1.signed.nonceB64Url),
    ).toBeNull();

    // 2. Backdated scannedAtMs < auth.claims.iat * 1000 - 5m -> 400 VALIDATION_ERROR
    const backdatedBeforeIatRes = await harness.request(
      `/api/v1/staff/events/${EVENT_A_ID}/scans/sync`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.token}`,
          "X-Staff-Device-Id": "device-aud205-01",
        },
        body: JSON.stringify({
          scans: [
            {
              scanId: generateUuidV7(iatNowMs + 2),
              ticketId: harness.tickets.t1.id,
              qrNonce: harness.tickets.t1.signed.nonceB64Url,
              qrPayload: harness.tickets.t1.signed.payload,
              scannedAtMs: iatNowMs - 10 * 60 * 1_000, // 10 min antes de iat
              offlineMode: true,
            },
          ],
        }),
      },
    );
    expect(backdatedBeforeIatRes.status).toBe(400);

    // 3. Advance clock by 20m -> offlineMode=false with scan 15m old (>5m skew) rejected 400; offlineMode=true accepted & gateName bound strictly to token!
    harness.advanceTimeMs(20 * 60 * 1_000);
    const laterNowMs = harness.getNowMs();
    const staleOnlineRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
        "X-Staff-Device-Id": "device-aud205-01",
      },
      body: JSON.stringify({
        scans: [
          {
            scanId: generateUuidV7(laterNowMs),
            ticketId: harness.tickets.t1.id,
            qrNonce: harness.tickets.t1.signed.nonceB64Url,
            qrPayload: harness.tickets.t1.signed.payload,
            scannedAtMs: laterNowMs - 15 * 60 * 1_000, // >5m pero >= iat
            offlineMode: false,
          },
        ],
      }),
    });
    expect(staleOnlineRes.status).toBe(400);

    // Spoofed body gateName is ignored; authoritative winner uses token gateName ("Puerta Principal")
    const spoofedGateSync = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${auth.token}`,
        "X-Staff-Device-Id": "device-aud205-01",
      },
      body: JSON.stringify({
        scans: [
          {
            scanId: generateUuidV7(laterNowMs + 1),
            ticketId: harness.tickets.t1.id,
            qrNonce: harness.tickets.t1.signed.nonceB64Url,
            qrPayload: harness.tickets.t1.signed.payload,
            scannedAtMs: laterNowMs - 1_000,
            gateName: "SPOOFED-BACKSTAGE-VIP",
            offlineMode: false,
          },
        ],
      }),
    });
    expect(spoofedGateSync.status).toBe(200);
    const winner = harness.store.getAuthoritativeWinner(
      EVENT_A_ID,
      harness.tickets.t1.signed.nonceB64Url,
    );
    expect(winner?.gateName).toBe("Puerta Principal");

    // 4. AUD2-06: >2,000 revocations paginate via hasMore + min-cutoff nextCursor with ZERO dropped sequences
    const totalAddedRevocations = 2_450;
    const expectedRevokedSet = new Set<string>();
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    for (let i = 0; i < totalAddedRevocations; i += 1) {
      // Deterministic unique 11-char Base64URL nonce
      let n = i;
      let suffix = "";
      for (let c = 0; c < 4; c += 1) {
        suffix = alphabet[n & 63]! + suffix;
        n = Math.floor(n / 64);
      }
      const nonce = `REV0000${suffix}`;
      expectedRevokedSet.add(nonce);
      harness.store.revokeTicketNonce(EVENT_A_ID, nonce, "mass_refund", laterNowMs + i);
    }

    const receivedRevoked = new Set<string>();
    let cursor = "0";
    let pages = 0;
    let hasMore = true;
    while (hasMore && pages < 5) {
      const pageRes = await harness.request(`/api/v1/staff/events/${EVENT_A_ID}/scans/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.token}`,
          "X-Staff-Device-Id": "device-aud205-01",
        },
        body: JSON.stringify({ cursor, scans: [] }),
      });
      expect(pageRes.status).toBe(200);
      const pageBody = (await pageRes.json()) as StaffScansSyncResponseDto;
      for (const rev of pageBody.revokedNonces) {
        receivedRevoked.add(rev.qrNonce);
      }
      hasMore = pageBody.hasMore;
      cursor = pageBody.nextCursor;
      pages += 1;
    }

    expect(pages).toBe(2);
    expect(hasMore).toBe(false);
    for (const nonce of expectedRevokedSet) {
      expect(receivedRevoked.has(nonce)).toBe(true);
    }
  });
});
