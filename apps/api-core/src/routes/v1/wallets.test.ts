/**
 * F2-003 (🟡 Tier Amarillo) — Suite workerd de rutas API de Wallets y Apple PassKit Web Service
 * (`apps/api-core/src/routes/v1/wallets.ts`).
 */

import {
  apiErrorEnvelopeSchema,
  decodeBase64UrlStrict,
  generateEventSigningKeyPair,
  generateUuidV7,
  signTicketQr,
} from "@eventos/ticketing-domain";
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
import { toArrayBufferCopy, utf8DecodeStrict, utf8Encode } from "../../auth/crypto";
import {
  APPLE_PKPASS_CONTENT_TYPE,
  GOOGLE_WALLET_SAVE_PREFIX,
  MAX_REGISTRATIONS_PER_PASS,
  createWalletsRoutes,
  createWalletsStore,
  type GoogleWalletResponseDto,
  type WalletSigningMaterialOverride,
} from "./wallets";

const TEST_AUTH_SECRET = "test-only-wallets-hmac-secret-32bytes-minimum-key";
const DEVICE_LIBRARY_ID = "dev-ios-wallet-001";
const APNS_PUSH_TOKEN = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899";
const PASS_TYPE_ID = "pass.now.eventos.ticket";

function createTestEnv(environment: "development" | "production" = "development"): Env {
  return {
    ENVIRONMENT: environment as "development",
    BETTER_AUTH_URL: "http://127.0.0.1:8787",
    TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
    EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
    WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
    REALTIME: TEST_UNBOUND_FETCHER,
  };
}

function extractZipFilesFromPkpass(bytes: Uint8Array): Map<string, Uint8Array<ArrayBuffer>> {
  const copy = toArrayBufferCopy(bytes);
  const view = new DataView(copy.buffer);
  const eocdOffset = copy.byteLength - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const count = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  let cursor = cdOffset;
  for (let i = 0; i < count; i += 1) {
    expect(view.getUint32(cursor, true)).toBe(0x02014b50);
    const size = view.getUint32(cursor + 20, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = utf8DecodeStrict(copy.subarray(cursor + 46, cursor + 46 + nameLen))!;

    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const lfNameLen = view.getUint16(localOffset + 26, true);
    const lfExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    files.set(name, toArrayBufferCopy(copy.subarray(dataStart, dataStart + size)));
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

async function createWalletsHarness(opts?: {
  readonly omitSigningOverride?: boolean | undefined;
  readonly maxRegistrationsPerPass?: number | undefined;
  readonly maxTotalRegistrations?: number | undefined;
}) {
  const authStore = new InMemoryAuthStore();
  const walletsStore = createWalletsStore({
    maxRegistrationsPerPass: opts?.maxRegistrationsPerPass,
    maxTotalRegistrations: opts?.maxTotalRegistrations,
  });
  let nowMs = Date.parse("2026-12-10T18:00:00.000Z");

  const appleKeyPair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const googleKeyPair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const authService = createAuthService({
    store: authStore,
    authSecretOverride: TEST_AUTH_SECRET,
    environmentOverride: "production",
    now: () => nowMs,
  });

  const signing: WalletSigningMaterialOverride | undefined = opts?.omitSigningOverride
    ? undefined
    : {
        applePrivateKey: appleKeyPair.privateKey,
        appleTeamId: "EVNT928374",
        appleWebServiceUrl: "https://api.eventos.now/api/v1/wallets/apple",
        googlePrivateKey: googleKeyPair.privateKey,
        googleIssuerId: "3388000000022299999",
        googleIssuerEmail: "wallets@eventos-now.iam.gserviceaccount.com",
        googleOrigins: ["https://eventos.now"],
      };

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7(nowMs));
    await next();
  });
  app.route(
    "/api/v1",
    createWalletsRoutes({
      authService,
      store: walletsStore,
      signing,
      now: () => nowMs,
    }),
  );

  async function createSessionUser(email: string, fullName: string) {
    nowMs += 10;
    const userId = generateUuidV7(nowMs);
    const iso = new Date(nowMs).toISOString();
    const user = authStore.createUser({
      id: userId,
      email,
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName,
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: iso,
      updatedAt: iso,
    });
    const issued = await issueSignedSession({
      store: authStore,
      user,
      authMethod: "passkey",
      emailVerifiedAtAuth: true,
      stepUpVerified: false,
      ipAddress: "127.0.0.1",
      userAgent: "vitest-wallets",
      nowMs,
      config: {
        authSecret: TEST_AUTH_SECRET,
        environment: "production",
        sessionTtlSeconds: 3600,
      },
    });
    return { userId, cookie: `${SESSION_COOKIE_NAME}=${issued.rawToken}` };
  }

  async function seedOwnedTicket(ownerUserId: string) {
    const ticketId = generateUuidV7(nowMs);
    const orderId = generateUuidV7(nowMs);
    const eventId = generateUuidV7(nowMs);
    const orgId = generateUuidV7(nowMs);
    const edPair = await generateEventSigningKeyPair();
    const signedQr = await signTicketQr({
      ticketId,
      eventId,
      keyVersion: 1,
      privateKey: edPair.privateKey,
    });

    return walletsStore.upsertTicket({
      ticketId,
      orderId,
      orderCode: "EV-WLT001",
      eventId,
      organizationId: orgId,
      ownerUserId,
      passTypeIdentifier: PASS_TYPE_ID,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      venueName: "Vinícola El Marqués",
      venueAddress: "Querétaro, MX",
      eventDateLabel: "SÁB 18 ABR · 18:00",
      startsAtIso: "2027-04-19T00:00:00.000Z",
      endsAtIso: "2027-04-19T07:00:00.000Z",
      holderName: "Camila Mendoza",
      tierName: "VIP Mesa",
      seatLabel: "Mesa 04 · Asiento 2",
      qrPayload: signedQr.payload,
      updatedAtMs: nowMs,
    });
  }

  return {
    app,
    walletsStore,
    applePublicKey: appleKeyPair.publicKey,
    googlePublicKey: googleKeyPair.publicKey,
    createSessionUser,
    seedOwnedTicket,
    advanceMs(delta: number) {
      nowMs += delta;
    },
    getNowMs: () => nowMs,
  };
}

describe("F2-003 - API Core Wallets + Apple PassKit Web Service (workerd)", () => {
  it("enforces anti-IDOR and serves verified signed .pkpass for ticket owner with strict private headers", async () => {
    const h = await createWalletsHarness();
    const owner = await h.createSessionUser("owner@eventos.now", "Camila Mendoza");
    const attacker = await h.createSessionUser("attacker@eventos.now", "Usuario Ajeno");
    const ticket = await h.seedOwnedTicket(owner.userId);
    const env = createTestEnv("development");

    // 1. UUID inválido -> 400 RFC 9457
    const badIdRes = await h.app.request(
      "https://api.eventos.now/api/v1/tickets/not-a-uuid/wallet/apple.pkpass",
      { headers: { Cookie: owner.cookie } },
      env,
    );
    expect(badIdRes.status).toBe(400);
    expect(apiErrorEnvelopeSchema.safeParse(await badIdRes.json()).success).toBe(true);

    // 2. Sin sesión -> 401
    const unauthRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/apple.pkpass`,
      {},
      env,
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("Cache-Control")).toBe("private, no-store");

    // 3. Anti-IDOR: otro usuario autenticado -> 403
    const idorRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/apple.pkpass`,
      { headers: { Cookie: attacker.cookie } },
      env,
    );
    expect(idorRes.status).toBe(403);
    expect(idorRes.headers.get("Cache-Control")).toBe("private, no-store");

    // 3b. Boleto inexistente -> 404
    const missingRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${generateUuidV7()}/wallet/apple.pkpass`,
      { headers: { Cookie: owner.cookie } },
      env,
    );
    expect(missingRes.status).toBe(404);
    expect(missingRes.headers.get("Cache-Control")).toBe("private, no-store");

    // 4. Dueño legítimo -> 200 application/vnd.apple.pkpass firmado y verificable
    const okRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/apple.pkpass`,
      { headers: { Cookie: owner.cookie } },
      env,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("Content-Type")).toBe(APPLE_PKPASS_CONTENT_TYPE);
    expect(okRes.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="eventos-now-[A-Za-z0-9_-]+\.pkpass"$/,
    );
    expect(okRes.headers.get("Cache-Control")).toBe("private, no-store");

    const bytes = new Uint8Array(await okRes.arrayBuffer());
    const files = extractZipFilesFromPkpass(bytes);
    const manifestBytes = files.get("manifest.json")!;
    const sigBytes = files.get("signature")!;
    const passJson = JSON.parse(utf8DecodeStrict(files.get("pass.json")!)!) as Record<string, unknown>;

    const sigValid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      h.applePublicKey,
      sigBytes,
      manifestBytes,
    );
    expect(sigValid).toBe(true);
    expect(passJson["formatVersion"]).toBe(1);
    expect(passJson["organizationName"]).toBe("eventos.now");
    expect(passJson["backgroundColor"]).toBe("rgb(7, 7, 8)");
    expect(passJson["labelColor"]).toBe("rgb(0, 200, 83)");
    expect(passJson["voided"]).toBeUndefined();
    expect(passJson["authenticationToken"]).toBe(ticket.authenticationToken);
  });

  it("enforces anti-IDOR on Google Wallet endpoint, returns verified Save JWT, and reflects INACTIVE after revocation", async () => {
    const h = await createWalletsHarness();
    const owner = await h.createSessionUser("owner-gw@eventos.now", "Camila Mendoza");
    const attacker = await h.createSessionUser("attacker-gw@eventos.now", "Usuario Ajeno");
    const ticket = await h.seedOwnedTicket(owner.userId);
    const env = createTestEnv("development");

    // Anti-IDOR
    const idorRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/google`,
      { headers: { Cookie: attacker.cookie } },
      env,
    );
    expect(idorRes.status).toBe(403);

    // Dueño legítimo -> ACTIVE
    const activeRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/google`,
      { headers: { Cookie: owner.cookie } },
      env,
    );
    expect(activeRes.status).toBe(200);
    expect(activeRes.headers.get("Cache-Control")).toBe("private, no-store");
    const body = (await activeRes.json()) as GoogleWalletResponseDto;
    expect(body.state).toBe("ACTIVE");
    expect(body.objectId).toMatch(/^3388000000022299999\.tkt_/);
    expect(body.saveUrl.startsWith(GOOGLE_WALLET_SAVE_PREFIX)).toBe(true);

    // Verificar firma WebCrypto del JWT devuelto
    const jwt = body.saveUrl.slice(GOOGLE_WALLET_SAVE_PREFIX.length);
    const [hdrB64, payB64, sigB64] = jwt.split(".") as [string, string, string];
    const sigValid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      h.googlePublicKey,
      toArrayBufferCopy(decodeBase64UrlStrict(sigB64)!),
      utf8Encode(`${hdrB64}.${payB64}`),
    );
    expect(sigValid).toBe(true);

    const claims = JSON.parse(utf8DecodeStrict(decodeBase64UrlStrict(payB64)!)!) as {
      aud: string;
      typ: string;
      payload: { eventTicketObjects: { id: string; state: string; hexBackgroundColor: string }[] };
    };
    expect(claims.aud).toBe("google");
    expect(claims.typ).toBe("savetowallet");
    expect(claims.payload.eventTicketObjects[0]?.id).toBe(body.objectId);
    expect(claims.payload.eventTicketObjects[0]?.state).toBe("ACTIVE");
    expect(claims.payload.eventTicketObjects[0]?.hexBackgroundColor).toBe("#070708");

    // Revocar boleto -> estado INACTIVE en respuesta y JWT
    h.walletsStore.revokeTicket(ticket.ticketId, "refund", h.getNowMs() + 5_000);
    const revokedRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/google`,
      { headers: { Cookie: owner.cookie } },
      env,
    );
    expect(revokedRes.status).toBe(200);
    const revokedBody = (await revokedRes.json()) as GoogleWalletResponseDto;
    expect(revokedBody.state).toBe("INACTIVE");
  });

  it("implements Apple PassKit Web Service protocol: 401 on invalid ApplePass token, 201/200/DELETE registrations, 304 unmodified, and 200 voided:true after revocation", async () => {
    const h = await createWalletsHarness();
    const owner = await h.createSessionUser("passkit@eventos.now", "Sofía García");
    const ticket = await h.seedOwnedTicket(owner.userId);
    const env = createTestEnv("development");

    const regUrl = `https://api.eventos.now/api/v1/wallets/apple/v1/devices/${DEVICE_LIBRARY_ID}/registrations/${PASS_TYPE_ID}/${ticket.serialNumber}`;
    const passUrl = `https://api.eventos.now/api/v1/wallets/apple/v1/passes/${PASS_TYPE_ID}/${ticket.serialNumber}`;

    // 1. Authorization inválida o ausente -> 401
    const noAuth = await h.app.request(
      regUrl,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pushToken: APNS_PUSH_TOKEN }) },
      env,
    );
    expect(noAuth.status).toBe(401);

    const wrongToken = await h.app.request(
      regUrl,
      {
        method: "POST",
        headers: {
          Authorization: "ApplePass wrong-token-0123456789abcdef",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pushToken: APNS_PUSH_TOKEN }),
      },
      env,
    );
    expect(wrongToken.status).toBe(401);

    // 2. Registro inicial válido -> 201 Created
    const regCreated = await h.app.request(
      regUrl,
      {
        method: "POST",
        headers: {
          Authorization: `ApplePass ${ticket.authenticationToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pushToken: APNS_PUSH_TOKEN }),
      },
      env,
    );
    expect(regCreated.status).toBe(201);
    expect(h.walletsStore.listDevicePushTokens(PASS_TYPE_ID, ticket.serialNumber)).toEqual([
      APNS_PUSH_TOKEN,
    ]);

    // 3. Re-registro del mismo dispositivo -> 200 OK
    const regExisting = await h.app.request(
      regUrl,
      {
        method: "POST",
        headers: {
          Authorization: `ApplePass ${ticket.authenticationToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pushToken: APNS_PUSH_TOKEN }),
      },
      env,
    );
    expect(regExisting.status).toBe(200);

    // 4. GET pase actualizado -> 200 OK con Last-Modified + ETag y sin `voided`
    const passFirst = await h.app.request(
      passUrl,
      { headers: { Authorization: `ApplePass ${ticket.authenticationToken}` } },
      env,
    );
    expect(passFirst.status).toBe(200);
    expect(passFirst.headers.get("Content-Type")).toBe(APPLE_PKPASS_CONTENT_TYPE);
    const lastModified = passFirst.headers.get("Last-Modified")!;
    const etag = passFirst.headers.get("ETag")!;
    expect(lastModified).toBeTruthy();
    expect(etag).toBeTruthy();

    // 5. Conditional GET con If-Modified-Since -> 304 Not Modified
    const passNotModDate = await h.app.request(
      passUrl,
      {
        headers: {
          Authorization: `ApplePass ${ticket.authenticationToken}`,
          "If-Modified-Since": lastModified,
        },
      },
      env,
    );
    expect(passNotModDate.status).toBe(304);

    // 6. Conditional GET con If-None-Match -> 304 Not Modified
    const passNotModEtag = await h.app.request(
      passUrl,
      {
        headers: {
          Authorization: `ApplePass ${ticket.authenticationToken}`,
          "If-None-Match": etag,
        },
      },
      env,
    );
    expect(passNotModEtag.status).toBe(304);

    // 7. Revocar boleto -> mismo If-Modified-Since ahora devuelve 200 con `voided: true` y firma válida!
    h.advanceMs(2_000);
    const revokedInfo = h.walletsStore.revokeTicket(ticket.ticketId, "refund", h.getNowMs());
    expect(revokedInfo?.registeredPushTokens).toEqual([APNS_PUSH_TOKEN]);

    const passAfterRevoke = await h.app.request(
      passUrl,
      {
        headers: {
          Authorization: `ApplePass ${ticket.authenticationToken}`,
          "If-Modified-Since": lastModified,
        },
      },
      env,
    );
    expect(passAfterRevoke.status).toBe(200);
    expect(passAfterRevoke.headers.get("Content-Type")).toBe(APPLE_PKPASS_CONTENT_TYPE);

    const revokedBytes = new Uint8Array(await passAfterRevoke.arrayBuffer());
    const revokedFiles = extractZipFilesFromPkpass(revokedBytes);
    const revokedPassJson = JSON.parse(utf8DecodeStrict(revokedFiles.get("pass.json")!)!) as Record<
      string,
      unknown
    >;
    expect(revokedPassJson["voided"]).toBe(true);

    const revokedSigOk = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      h.applePublicKey,
      revokedFiles.get("signature")!,
      revokedFiles.get("manifest.json")!,
    );
    expect(revokedSigOk).toBe(true);

    // 8. DELETE desregistro -> 200 OK y segunda vez -> 404
    const unregBadAuth = await h.app.request(
      regUrl,
      { method: "DELETE", headers: { Authorization: "ApplePass invalid-token-0123456789" } },
      env,
    );
    expect(unregBadAuth.status).toBe(401);

    const unregOk = await h.app.request(
      regUrl,
      { method: "DELETE", headers: { Authorization: `ApplePass ${ticket.authenticationToken}` } },
      env,
    );
    expect(unregOk.status).toBe(200);
    expect(h.walletsStore.listDevicePushTokens(PASS_TYPE_ID, ticket.serialNumber)).toEqual([]);

    const unregAgain = await h.app.request(
      regUrl,
      { method: "DELETE", headers: { Authorization: `ApplePass ${ticket.authenticationToken}` } },
      env,
    );
    expect(unregAgain.status).toBe(404);
  });

  it("fails closed with 503 in production when wallet signing secrets are missing", async () => {
    const h = await createWalletsHarness({ omitSigningOverride: true });
    const owner = await h.createSessionUser("prod-check@eventos.now", "Prod User");
    const ticket = await h.seedOwnedTicket(owner.userId);
    const prodEnv = createTestEnv("production");

    const appleRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/apple.pkpass`,
      { headers: { Cookie: owner.cookie } },
      prodEnv,
    );
    expect(appleRes.status).toBe(503);

    const googleRes = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/google`,
      { headers: { Cookie: owner.cookie } },
      prodEnv,
    );
    expect(googleRes.status).toBe(503);

    // Con llaves PKCS#8 Base64URL inyectadas vía env de producción, sí firma correctamente
    const ephemApple = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const applePkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", ephemApple.privateKey));
    const b64Url = (bytes: Uint8Array): string =>
      btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    const configuredProdEnv = {
      ...prodEnv,
      APPLE_PKPASS_SIGNING_PRIVATE_KEY_B64URL: b64Url(applePkcs8),
      GOOGLE_WALLET_PRIVATE_KEY_B64URL: b64Url(applePkcs8),
    } as Env;

    const prodAppleOk = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/apple.pkpass`,
      { headers: { Cookie: owner.cookie } },
      configuredProdEnv,
    );
    expect(prodAppleOk.status).toBe(200);

    const prodGoogleOk = await h.app.request(
      `https://api.eventos.now/api/v1/tickets/${ticket.ticketId}/wallet/google`,
      { headers: { Cookie: owner.cookie } },
      configuredProdEnv,
    );
    expect(prodGoogleOk.status).toBe(200);
  });

  it("prevents cross-user PassKit device registration eviction DoS via per-pass cap and non-evicting global cap", async () => {
    const h = await createWalletsHarness({ maxTotalRegistrations: MAX_REGISTRATIONS_PER_PASS + 2 });
    const victim = await h.createSessionUser("victim@eventos.now", "Víctima Legítima");
    const attacker = await h.createSessionUser("flooder@eventos.now", "Atacante Flood");
    const victimTicket = await h.seedOwnedTicket(victim.userId);
    const attackerTicket = await h.seedOwnedTicket(attacker.userId);
    const env = createTestEnv("development");

    const victimPushToken = "1111222233334444555566667777888811112222333344445555666677778888";
    const victimRegUrl = `https://api.eventos.now/api/v1/wallets/apple/v1/devices/victim-iphone-01/registrations/${PASS_TYPE_ID}/${victimTicket.serialNumber}`;
    const victimReg = await h.app.request(
      victimRegUrl,
      {
        method: "POST",
        headers: {
          Authorization: `ApplePass ${victimTicket.authenticationToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pushToken: victimPushToken }),
      },
      env,
    );
    expect(victimReg.status).toBe(201);

    // El atacante intenta registrar MAX_REGISTRATIONS_PER_PASS + 4 dispositivos en su propio boleto
    for (let i = 0; i < MAX_REGISTRATIONS_PER_PASS; i += 1) {
      const devId = `attacker-dev-${String(i).padStart(3, "0")}`;
      const tokenHex = `${i.toString(16).padStart(8, "0")}${"ab".repeat(28)}`;
      const res = await h.app.request(
        `https://api.eventos.now/api/v1/wallets/apple/v1/devices/${devId}/registrations/${PASS_TYPE_ID}/${attackerTicket.serialNumber}`,
        {
          method: "POST",
          headers: {
            Authorization: `ApplePass ${attackerTicket.authenticationToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ pushToken: tokenHex }),
        },
        env,
      );
      expect(res.status).toBe(201);
    }

    // El dispositivo #17 del atacante es rechazado con 429 PASS_DEVICE_LIMIT_EXCEEDED
    const overflowRes = await h.app.request(
      `https://api.eventos.now/api/v1/wallets/apple/v1/devices/attacker-dev-overflow/registrations/${PASS_TYPE_ID}/${attackerTicket.serialNumber}`,
      {
        method: "POST",
        headers: {
          Authorization: `ApplePass ${attackerTicket.authenticationToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pushToken: APNS_PUSH_TOKEN }),
      },
      env,
    );
    expect(overflowRes.status).toBe(429);
    const overflowBody = (await overflowRes.json()) as { error: { code: string } };
    expect(overflowBody.error.code).toBe("PASS_DEVICE_LIMIT_EXCEEDED");

    // Re-registrar un dispositivo ya existente del atacante sigue funcionando (200 OK)
    const updateExistingRes = await h.app.request(
      `https://api.eventos.now/api/v1/wallets/apple/v1/devices/attacker-dev-000/registrations/${PASS_TYPE_ID}/${attackerTicket.serialNumber}`,
      {
        method: "POST",
        headers: {
          Authorization: `ApplePass ${attackerTicket.authenticationToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pushToken: APNS_PUSH_TOKEN }),
      },
      env,
    );
    expect(updateExistingRes.status).toBe(200);

    // Incluso si se agota la capacidad global con un tercer boleto, JAMÁS se evicta el pushToken de la víctima
    const thirdTicket = await h.seedOwnedTicket(attacker.userId);
    const fillGlobal = await h.app.request(
      `https://api.eventos.now/api/v1/wallets/apple/v1/devices/third-dev-001/registrations/${PASS_TYPE_ID}/${thirdTicket.serialNumber}`,
      {
        method: "POST",
        headers: {
          Authorization: `ApplePass ${thirdTicket.authenticationToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pushToken: APNS_PUSH_TOKEN }),
      },
      env,
    );
    expect(fillGlobal.status).toBe(201);

    const exceedGlobal = await h.app.request(
      `https://api.eventos.now/api/v1/wallets/apple/v1/devices/third-dev-002/registrations/${PASS_TYPE_ID}/${thirdTicket.serialNumber}`,
      {
        method: "POST",
        headers: {
          Authorization: `ApplePass ${thirdTicket.authenticationToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pushToken: APNS_PUSH_TOKEN }),
      },
      env,
    );
    expect(exceedGlobal.status).toBe(429);
    const globalBody = (await exceedGlobal.json()) as { error: { code: string } };
    expect(globalBody.error.code).toBe("GLOBAL_REGISTRATION_CAPACITY_EXCEEDED");

    // Garantía crítica: el dispositivo de la víctima sigue 100% intacto para recibir pushes APNs de revocación
    expect(
      h.walletsStore.listDevicePushTokens(PASS_TYPE_ID, victimTicket.serialNumber),
    ).toEqual([victimPushToken]);
  });
});
