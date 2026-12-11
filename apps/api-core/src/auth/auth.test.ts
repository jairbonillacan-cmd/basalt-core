/**
 * F1-003 (🔴 Tier Rojo) — Suite exhaustiva de autenticación en `workerd` (`vitest-pool-workers`).
 * Cubre los artefactos obligatorios:
 * 1. `guest->verified merge test` (Email OTP, Google OAuth, Apple OAuth form_post)
 * 2. `unverified email merge rejection test` (HTTP 403 `UNVERIFIED_EMAIL_MERGE_FORBIDDEN`)
 * 3. `Turnstile OTP rate-limit proof` (fail-closed sin token, replay, wrong action/hostname, 429 email+IP, TTL<=10m, 5 intentos)
 * 4. Passkeys WebAuthn reales (WebCrypto ES256 DER + Ed25519, Conditional/Modal/Immediate/Reauth, 404 Signal API, signCount anti-clone)
 * 5. Cookies `HttpOnly; Secure; SameSite=Lax`, revocación inmediata y protección CSRF por `Origin`.
 */

import {
  apiErrorEnvelopeSchema,
  encodeBase64Url,
  generateUuidV7,
} from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { requireOrgPermission } from "../middleware/rbac";
import { describe, expect, it } from "vitest";
import type { AuthPgBridge } from "./service";
import {
  InMemoryAuthStore,
  SESSION_COOKIE_NAME,
  concatBytes,
  createAuthRoutes,
  createAuthService,
  createCloudflareTurnstileVerifier,
  createMeSummaryHandler,
  createOrgWithRole,
  createWellKnownWebAuthnHandler,
  issueSignedSession,
  sanitizeRedirectPath,
  seedGuestShadowBuyer,
  sha256Bytes,
  toArrayBufferCopy,
  utf8Encode,
  type AuthAppEnv,
  type OAuthProviderAdapter,
  type OAuthVerifiedProfile,
  type OtpDeliveryPayload,
} from "./index";

const TEST_ORIGIN = "https://eventos.now";
const TEST_AUTH_SECRET = "test-only-auth-hmac-secret-32bytes-minimum-entropy";
const TEST_TURNSTILE_SECRET = "test-only-turnstile-secret-key";

function extractCookiePair(setCookieHeaders: readonly string[], cookieName: string): string {
  for (const header of setCookieHeaders) {
    if (header.startsWith(`${cookieName}=`)) {
      return header.split(";")[0] ?? "";
    }
  }
  return "";
}

function getAllSetCookieHeaders(res: Response): string[] {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof hdrs.getSetCookie === "function") {
    return hdrs.getSetCookie();
  }
  const single = res.headers.get("Set-Cookie");
  return single ? [single] : [];
}

function mountAuthApp(options: {
  readonly store?: InMemoryAuthStore;
  readonly environment?: string;
  readonly allowedHostnames?: string;
  readonly authSecret?: string;
  readonly turnstileSecret?: string;
  readonly turnstileFetch?: typeof fetch;
  readonly oauthProfile?: OAuthVerifiedProfile | null;
  readonly omitOAuthNonce?: boolean;
  readonly onOtpSent?: (payload: OtpDeliveryPayload) => void;
  readonly now?: () => number;
} = {}) {
  const store = options.store ?? new InMemoryAuthStore();
  const deliveredOtps: OtpDeliveryPayload[] = [];
  const defaultTurnstileFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        success: true,
        action: "auth_otp",
        hostname: "eventos.now",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  const turnstileVerifier = createCloudflareTurnstileVerifier({
    store,
    fetchImpl: options.turnstileFetch ?? defaultTurnstileFetch,
  });

  const oauthAdapter: OAuthProviderAdapter = {
    async exchangeAuthorizationCode(input) {
      if (options.oauthProfile === undefined) {
        return {
          provider: input.provider,
          providerAccountId: `${input.provider}-sub-default`,
          email: "verified@eventos.mx",
          emailVerified: true,
          fullName: "Sofía Verificada",
          nonce: input.expectedNonce,
        };
      }
      if (!options.oauthProfile) return null;
      if (options.omitOAuthNonce) {
        const { nonce: _omitted, ...withoutNonce } = options.oauthProfile;
        return withoutNonce;
      }
      return {
        ...options.oauthProfile,
        nonce: options.oauthProfile.nonce ?? input.expectedNonce,
      };
    },
  };

  const service = createAuthService({
    store,
    turnstileVerifier,
    oauthAdapter,
    otpDelivery: {
      async sendEmailOtp(payload) {
        deliveredOtps.push(payload);
        options.onOtpSent?.(payload);
      },
    },
    authSecretOverride: options.authSecret ?? TEST_AUTH_SECRET,
    turnstileSecretOverride: options.turnstileSecret ?? TEST_TURNSTILE_SECRET,
    environmentOverride: options.environment ?? "production",
    allowedHostnamesOverride: options.allowedHostnames ?? "eventos.now,studio.eventos.now",
    rpIdOverride: "eventos.now",
    now: options.now,
  });

  const app = new Hono<AuthAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7());
    await next();
  });
  app.route("/api/v1/auth", createAuthRoutes(service));
  app.get("/api/v1/me/summary", createMeSummaryHandler(service));
  app.get("/.well-known/webauthn", createWellKnownWebAuthnHandler(service));
  app.post(
    "/api/v1/orgs/:orgId/payments/connect",
    requireOrgPermission(service, { permission: "payments:connect" }),
    (c) => c.json({ ok: true }, 200),
  );

  return { app, service, store, deliveredOtps };
}

/**
 * Codifica una firma ECDSA P-256 raw (r || s, 64 bytes) a formato ASN.1 DER
 * idéntico al que devuelven autenticadores WebAuthn reales (TouchID/FaceID/YubiKey).
 */
function rawP256ToAsn1Der(rawSig: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    const trimmed = bytes.subarray(start);
    const needsPad = ((trimmed[0] ?? 0) & 0x80) !== 0;
    const out = new Uint8Array(2 + trimmed.length + (needsPad ? 1 : 0));
    out[0] = 0x02;
    out[1] = trimmed.length + (needsPad ? 1 : 0);
    if (needsPad) {
      out[2] = 0x00;
      out.set(trimmed, 3);
    } else {
      out.set(trimmed, 2);
    }
    return out;
  };

  const rDer = encodeInt(rawSig.subarray(0, 32));
  const sDer = encodeInt(rawSig.subarray(32, 64));
  const seq = new Uint8Array(2 + rDer.length + sDer.length);
  seq[0] = 0x30;
  seq[1] = rDer.length + sDer.length;
  seq.set(rDer, 2);
  seq.set(sDer, 2 + rDer.length);
  return seq;
}

function joinBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

async function buildCoseKeyCbor(
  algorithm: "ES256" | "EdDSA",
  publicKey: CryptoKey,
): Promise<Uint8Array> {
  if (algorithm === "ES256") {
    const jwk = (await crypto.subtle.exportKey("jwk", publicKey)) as JsonWebKey;
    const decodeB64Url = (s: string): Uint8Array => {
      const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    };
    const x = decodeB64Url(jwk.x!);
    const y = decodeB64Url(jwk.y!);
    // CBOR map(5): { 1: 2, 3: -7, -1: 1, -2: bstr(32), -3: bstr(32) }
    return joinBytes(
      new Uint8Array([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
      x,
      new Uint8Array([0x22, 0x58, 0x20]),
      y,
    );
  }
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey));
  const rawPub = spki.subarray(spki.byteLength - 32);
  // CBOR map(4): { 1: 1 (OKP), 3: -8 (EdDSA), -1: 6 (Ed25519), -2: bstr(32) }
  return joinBytes(
    new Uint8Array([0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06, 0x21, 0x58, 0x20]),
    rawPub,
  );
}

async function buildRegistrationAuthData(input: {
  readonly rpId: string;
  readonly credentialId: string;
  readonly algorithm: "ES256" | "EdDSA";
  readonly publicKey: CryptoKey;
  readonly flags?: number | undefined;
  readonly signCount?: number | undefined;
}): Promise<Uint8Array> {
  const rpIdHash = await sha256Bytes(input.rpId);
  const flags = new Uint8Array([input.flags ?? 0x45]); // UP (0x01) | UV (0x04) | AT (0x40)
  const counter = new Uint8Array(4);
  new DataView(counter.buffer).setUint32(0, input.signCount ?? 0, false);
  const aaguid = new Uint8Array(16);
  const padded =
    input.credentialId.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (input.credentialId.length % 4)) % 4);
  const bin = atob(padded);
  const credIdBytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) credIdBytes[i] = bin.charCodeAt(i);
  const credLen = new Uint8Array([(credIdBytes.byteLength >> 8) & 0xff, credIdBytes.byteLength & 0xff]);
  const coseKey = await buildCoseKeyCbor(input.algorithm, input.publicKey);
  return joinBytes(rpIdHash, flags, counter, aaguid, credLen, credIdBytes, coseKey);
}

function encodeCborBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 24) {
    return concatBytes(new Uint8Array([0x40 | bytes.byteLength]), bytes);
  }
  if (bytes.byteLength <= 0xff) {
    return concatBytes(new Uint8Array([0x58, bytes.byteLength]), bytes);
  }
  return concatBytes(
    new Uint8Array([0x59, (bytes.byteLength >> 8) & 0xff, bytes.byteLength & 0xff]),
    bytes,
  );
}

function buildAttestationObjectNone(authData: Uint8Array): Uint8Array {
  // CBOR map(3): { "fmt": "none", "attStmt": {}, "authData": bstr }
  const prefix = new Uint8Array([
    0xa3,
    0x63, 0x66, 0x6d, 0x74,
    0x64, 0x6e, 0x6f, 0x6e, 0x65,
    0x67, 0x61, 0x74, 0x74, 0x53, 0x74, 0x6d, 0x74,
    0xa0,
    0x68, 0x61, 0x75, 0x74, 0x68, 0x44, 0x61, 0x74, 0x61,
  ]);
  return concatBytes(prefix, encodeCborBytes(authData));
}

async function buildSignedPasskeyAssertion(input: {
  readonly challenge: string;
  readonly rpId: string;
  readonly origin: string;
  readonly credentialId: string;
  readonly privateKey: CryptoKey;
  readonly algorithm: "ES256" | "EdDSA";
  readonly flags: number;
  readonly signCount: number;
}) {
  const clientDataJson = JSON.stringify({
    type: "webauthn.get",
    challenge: input.challenge,
    origin: input.origin,
    crossOrigin: false,
  });
  const clientDataBytes = utf8Encode(clientDataJson);
  const clientDataHash = await sha256Bytes(clientDataBytes);

  const rpIdHash = await sha256Bytes(input.rpId);
  const authData = new Uint8Array(37);
  authData.set(rpIdHash, 0);
  authData[32] = input.flags;
  new DataView(authData.buffer).setUint32(33, input.signCount, false);

  const signedData = concatBytes(authData, clientDataHash);
  let signatureBytes: Uint8Array;
  if (input.algorithm === "EdDSA") {
    const sigBuf = await crypto.subtle.sign({ name: "Ed25519" }, input.privateKey, signedData);
    signatureBytes = new Uint8Array(sigBuf);
  } else {
    const rawSigBuf = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      input.privateKey,
      signedData,
    );
    signatureBytes = rawP256ToAsn1Der(new Uint8Array(rawSigBuf));
  }

  return {
    id: input.credentialId,
    rawId: input.credentialId,
    type: "public-key" as const,
    response: {
      clientDataJSON: encodeBase64Url(clientDataBytes),
      authenticatorData: encodeBase64Url(authData),
      signature: encodeBase64Url(signatureBytes),
      userHandle: null,
    },
  };
}

describe("F1-003 Auth - Guest Shadow Reconciliation (guest->verified merge & unverified rejection)", () => {
  it("guest->verified merge test: promotes shadow guest and reconciles orders & tickets upon Email OTP verification", async () => {
    const { app, store, deliveredOtps } = mountAuthApp();
    const { guestUser, order, tickets } = seedGuestShadowBuyer(store, {
      email: "sofia.guest@eventos.mx",
      fullName: "Sofía Compradora",
      ticketCount: 2,
    });
    expect(guestUser.isShadowGuest).toBe(true);
    expect(guestUser.emailVerified).toBe(false);

    // 1. Solicitar OTP con Turnstile válido
    const reqRes = await app.request("https://api.eventos.now/api/v1/auth/otp/request", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "X-Turnstile-Token": "valid-turnstile-token-guest-merge-001",
      },
      body: JSON.stringify({ email: "SOFIA.GUEST@eventos.mx" }),
    });
    expect(reqRes.status).toBe(200);
    const reqBody = (await reqRes.json()) as { ok: boolean; expiresInSeconds: number; message: string };
    expect(reqBody.ok).toBe(true);
    expect(reqBody.expiresInSeconds).toBeLessThanOrEqual(600);
    // Jamás filtrar el código OTP en la respuesta HTTP
    expect(deliveredOtps).toHaveLength(1);
    const otpCode = deliveredOtps[0]!.code;
    expect(otpCode).toMatch(/^\d{6}$/);
    expect(JSON.stringify(reqBody)).not.toContain(otpCode);

    // 2. Verificar OTP -> promueve shadow guest + reconcilia 1 orden y 2 boletos + emite cookie segura
    const verifyRes = await app.request("https://api.eventos.now/api/v1/auth/otp/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
      },
      body: JSON.stringify({ email: "sofia.guest@eventos.mx", code: otpCode }),
    });
    expect(verifyRes.status).toBe(200);

    const setCookies = getAllSetCookieHeaders(verifyRes);
    const sessionCookieHeader = setCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(sessionCookieHeader).toBeDefined();
    expect(sessionCookieHeader).toContain("HttpOnly");
    expect(sessionCookieHeader).toContain("Secure");
    expect(sessionCookieHeader).toContain("SameSite=Lax");
    expect(sessionCookieHeader).toContain("Domain=.eventos.now");

    const verifyBody = (await verifyRes.json()) as {
      authenticated: boolean;
      promotedFromShadow: boolean;
      reconciledOrdersCount: number;
      reconciledTicketsCount: number;
      user: { id: string; emailVerified: boolean; email: string };
    };
    expect(verifyBody.authenticated).toBe(true);
    expect(verifyBody.promotedFromShadow).toBe(true);
    expect(verifyBody.reconciledOrdersCount).toBe(1);
    expect(verifyBody.reconciledTicketsCount).toBe(2);
    expect(verifyBody.user.id).toBe(guestUser.id);
    expect(verifyBody.user.emailVerified).toBe(true);

    // Verificar en store: usuario ya no es shadow guest y conserva todas sus órdenes y boletos
    const promoted = store.getUserById(guestUser.id);
    expect(promoted?.isShadowGuest).toBe(false);
    expect(promoted?.emailVerified).toBe(true);
    expect(store.listOrdersByBuyer(guestUser.id).map((o) => o.id)).toEqual([order.id]);
    expect(store.listTicketsByOwner(guestUser.id).map((t) => t.id)).toEqual(
      tickets.map((t) => t.id),
    );
    expect(store.listAuditLogs().some((l) => l.action === "guest_shadow.reconciled")).toBe(true);

    // 3. `/api/v1/me/summary` refleja sesión verificada + 2 boletos activos + organizaciones
    createOrgWithRole(store, {
      slug: "solaris-mx",
      displayName: "Solaris MX",
      userId: guestUser.id,
      role: "owner",
    });
    const cookiePair = extractCookiePair(setCookies, SESSION_COOKIE_NAME);
    const summaryRes = await app.request("https://api.eventos.now/api/v1/me/summary", {
      headers: { Cookie: cookiePair },
    });
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.headers.get("Cache-Control")).toBe("private, no-store");
    const summary = (await summaryRes.json()) as {
      authenticated: boolean;
      activeTicketsCount: number;
      organizations: Array<{ slug: string; role: string }>;
    };
    expect(summary.authenticated).toBe(true);
    expect(summary.activeTicketsCount).toBe(2);
    expect(summary.organizations).toEqual([
      expect.objectContaining({ slug: "solaris-mx", role: "owner" }),
    ]);
  });

  it("guest->verified merge test: merges separate shadow guest orders into existing verified account via Google & Apple OAuth", async () => {
    const store = new InMemoryAuthStore();
    const verifiedUser = store.createUser({
      id: generateUuidV7(),
      email: "diego@club.mx",
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Diego Verificado",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // Sembrar shadow guest duplicado con compras previas de invitado bajo el mismo correo
    const shadowUser = store.createUser({
      id: generateUuidV7(),
      email: "diego@club.mx",
      emailVerified: false,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Invitado",
      avatarUrl: null,
      isShadowGuest: true,
      locale: "es-MX",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const orderId = generateUuidV7();
    store.createShadowOrder({
      id: orderId,
      orderCode: "EV-GUEST001",
      eventId: generateUuidV7(),
      organizationId: generateUuidV7(),
      buyerUserId: shadowUser.id,
      buyerEmail: "diego@club.mx",
      status: "paid",
      createdAt: new Date().toISOString(),
    });
    const ticketId = generateUuidV7();
    store.createShadowTicket({
      id: ticketId,
      orderId,
      eventId: generateUuidV7(),
      ownerUserId: shadowUser.id,
      serialCode: "TKT-GUEST001",
      status: "valid",
    });

    const { app } = mountAuthApp({
      store,
      oauthProfile: {
        provider: "apple",
        providerAccountId: "apple-sub-001",
        email: "diego@club.mx",
        emailVerified: true,
        fullName: "Diego Verificado",
      },
    });

    // 1. Iniciar Apple OAuth (PKCE + state CSRF cookie + open-redirect sanitization)
    const startRes = await app.request(
      "https://api.eventos.now/api/v1/auth/oauth/apple/start?mode=json&redirectTo=https://evil.com/phish",
    );
    expect(startRes.status).toBe(200);
    const startCookies = getAllSetCookieHeaders(startRes);
    const stateCookieHeader = startCookies.find((c) => c.startsWith("ev_oauth_state="));
    // Apple form_post requiere SameSite=None; Secure exclusivamente en ev_oauth_state
    expect(stateCookieHeader).toContain("SameSite=None");
    expect(stateCookieHeader).toContain("Secure");
    expect(stateCookieHeader).toContain("HttpOnly");
    const stateCookiePair = extractCookiePair(startCookies, "ev_oauth_state");
    expect(stateCookiePair).toContain("ev_oauth_state=");

    const startBody = (await startRes.json()) as {
      authorizationUrl: string;
      state: string;
      redirectTo: string;
    };
    expect(startBody.authorizationUrl).toContain("https://appleid.apple.com/auth/authorize");
    expect(startBody.authorizationUrl).toContain("code_challenge_method=S256");
    expect(startBody.redirectTo).toBe("/tickets"); // Open redirect bloqueado

    // 2. Callback form_post de Apple (cliente API con Accept: application/json) -> fusiona activos del shadow guest
    const callbackRes = await app.request(
      "https://api.eventos.now/api/v1/auth/oauth/apple/callback",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          Cookie: stateCookiePair,
        },
        body: new URLSearchParams({
          state: startBody.state,
          code: "apple-auth-code-123",
        }).toString(),
      },
    );
    expect(callbackRes.status).toBe(200);
    // La cookie de sesión ev_session se mantiene estrictamente en SameSite=Lax
    const appleSessionCookie = getAllSetCookieHeaders(callbackRes).find((c) =>
      c.startsWith(`${SESSION_COOKIE_NAME}=`),
    );
    expect(appleSessionCookie).toContain("SameSite=Lax");
    expect(appleSessionCookie).toContain("HttpOnly");
    expect(appleSessionCookie).toContain("Secure");
    const cbBody = (await callbackRes.json()) as {
      authenticated: boolean;
      reconciledOrdersCount: number;
      reconciledTicketsCount: number;
      user: { id: string };
    };
    expect(cbBody.authenticated).toBe(true);
    expect(cbBody.user.id).toBe(verifiedUser.id);
    expect(cbBody.reconciledOrdersCount).toBe(1);
    expect(cbBody.reconciledTicketsCount).toBe(1);

    // Shadow user eliminado y activos reasignados al titular verificado
    expect(store.getUserById(shadowUser.id)).toBeNull();
    expect(store.listOrdersByBuyer(verifiedUser.id).map((o) => o.id)).toEqual([orderId]);
    expect(store.listTicketsByOwner(verifiedUser.id).map((t) => t.id)).toEqual([ticketId]);

    // 3. Reintentar el mismo callback state (replay) debe fallar
    const replayRes = await app.request(
      "https://api.eventos.now/api/v1/auth/oauth/apple/callback",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: stateCookiePair,
        },
        body: new URLSearchParams({
          state: startBody.state,
          code: "apple-auth-code-123",
        }).toString(),
      },
    );
    expect(replayRes.status).toBe(400);
  });

  it("unverified email merge rejection test: categorically rejects OAuth and session merge with 403 UNVERIFIED_EMAIL_MERGE_FORBIDDEN", async () => {
    const store = new InMemoryAuthStore();
    const { guestUser, order, tickets } = seedGuestShadowBuyer(store, {
      email: "victima@eventos.mx",
      ticketCount: 3,
    });

    // Caso A: Proveedor OAuth devuelve email NO verificado (`emailVerified: false`)
    const { app, service } = mountAuthApp({
      store,
      oauthProfile: {
        provider: "google",
        providerAccountId: "google-unverified-attacker",
        email: "victima@eventos.mx",
        emailVerified: false,
        fullName: "Atacante No Verificado",
      },
    });

    const startRes = await app.request(
      "https://api.eventos.now/api/v1/auth/oauth/google/start?mode=json",
    );
    const stateCookie = extractCookiePair(getAllSetCookieHeaders(startRes), "ev_oauth_state");
    const { state } = (await startRes.json()) as { state: string };

    const cbRes = await app.request(
      `https://api.eventos.now/api/v1/auth/oauth/google/callback?state=${encodeURIComponent(state)}&code=unverified-code`,
      { headers: { Cookie: stateCookie } },
    );
    expect(cbRes.status).toBe(403);
    const envA = apiErrorEnvelopeSchema.parse(await cbRes.json());
    expect(envA.error.code).toBe("UNVERIFIED_EMAIL_MERGE_FORBIDDEN");
    // Cero mutación sobre órdenes/boletos de la víctima
    expect(store.listOrdersByBuyer(guestUser.id).map((o) => o.id)).toEqual([order.id]);
    expect(store.listTicketsByOwner(guestUser.id)).toHaveLength(tickets.length);
    expect(store.getUserById(guestUser.id)?.isShadowGuest).toBe(true);

    // Caso B: Sesión no verificada intenta llamar POST /api/v1/auth/reconcile-guest
    const unverifiedUser = store.createUser({
      id: generateUuidV7(),
      email: "victima@eventos.mx",
      emailVerified: false,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Cuenta Sin Verificar",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const sessionCfg = service.resolveSessionConfig();
    expect(sessionCfg).not.toBeNull();
    const unverifiedSession = await issueSignedSession({
      store,
      config: sessionCfg!,
      user: unverifiedUser,
      authMethod: "google",
      emailVerifiedAtAuth: false,
      stepUpVerified: false,
    });
    const unverifiedCookie = `${SESSION_COOKIE_NAME}=${unverifiedSession.rawToken}`;

    const mergeAttemptB = await app.request("https://api.eventos.now/api/v1/auth/reconcile-guest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        Cookie: unverifiedCookie,
      },
      // Incluso si el atacante envía `emailVerified: true` en el body, el servidor lo ignora y rechaza
      body: JSON.stringify({ guestEmail: "victima@eventos.mx", emailVerified: true }),
    });
    expect(mergeAttemptB.status).toBe(403);
    const envB = apiErrorEnvelopeSchema.parse(await mergeAttemptB.json());
    expect(envB.error.code).toBe("UNVERIFIED_EMAIL_MERGE_FORBIDDEN");
    expect(store.listTicketsByOwner(guestUser.id)).toHaveLength(3);
    expect(store.listTicketsByOwner(unverifiedUser.id)).toHaveLength(0);

    // Caso C: Usuario verificado con OTRO correo intenta apropiarse de compras de victima@eventos.mx
    const attackerVerified = store.createUser({
      id: generateUuidV7(),
      email: "atacante@otro.mx",
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Atacante Verificado",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const attackerSession = await issueSignedSession({
      store,
      config: sessionCfg!,
      user: attackerVerified,
      authMethod: "email_otp",
      emailVerifiedAtAuth: true,
      stepUpVerified: true,
    });

    const mergeAttemptC = await app.request("https://api.eventos.now/api/v1/auth/reconcile-guest", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        Cookie: `${SESSION_COOKIE_NAME}=${attackerSession.rawToken}`,
      },
      body: JSON.stringify({ guestEmail: "victima@eventos.mx", emailVerified: true }),
    });
    expect(mergeAttemptC.status).toBe(403);
    const envC = apiErrorEnvelopeSchema.parse(await mergeAttemptC.json());
    expect(envC.error.code).toBe("UNVERIFIED_EMAIL_MERGE_FORBIDDEN");
    expect(store.listTicketsByOwner(guestUser.id)).toHaveLength(3);
  });
});

describe("F1-003 Auth - Turnstile Fail-Closed & OTP Rate-Limit Proof", () => {
  it("Turnstile OTP rate-limit proof: fail-closed without token, wrong action/hostname/localhost in prod, replayed token, and 429 rate-limit", async () => {
    let fakeNowMs = Date.parse("2026-12-10T18:00:00.000Z");
    let nextSiteverifyPayload: Record<string, unknown> = {
      success: true,
      action: "auth_otp",
      hostname: "eventos.now",
    };
    let simulateNetworkFailure = false;

    const { app, deliveredOtps } = mountAuthApp({
      environment: "production",
      // Incluso si alguien incluye localhost por error en config, producción debe bloquearlo
      allowedHostnames: "eventos.now,studio.eventos.now,localhost",
      now: () => fakeNowMs,
      turnstileFetch: async () => {
        if (simulateNetworkFailure) {
          throw new Error("Simulated siteverify timeout");
        }
        return new Response(JSON.stringify(nextSiteverifyPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const postOtp = (email: string, token?: string, ip = "203.0.113.10") =>
      app.request("https://api.eventos.now/api/v1/auth/otp/request", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          "CF-Connecting-IP": ip,
          ...(token ? { "X-Turnstile-Token": token } : {}),
        },
        body: JSON.stringify({ email }),
      });

    // 1. Sin token Turnstile -> 403 TURNSTILE_VERIFICATION_FAILED
    const noTokenRes = await postOtp("fan@eventos.mx");
    expect(noTokenRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await noTokenRes.json()).error.code).toBe(
      "TURNSTILE_VERIFICATION_FAILED",
    );

    // 2. Acción distinta (`waitlist_join` en vez de `auth_otp`) -> 403 fail-closed
    nextSiteverifyPayload = { success: true, action: "waitlist_join", hostname: "eventos.now" };
    const wrongActionRes = await postOtp("fan@eventos.mx", "turnstile-token-wrong-action-001");
    expect(wrongActionRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await wrongActionRes.json()).error.code).toBe(
      "TURNSTILE_VERIFICATION_FAILED",
    );

    // 3. Hostname `localhost` rechazado en producción -> 403 fail-closed
    nextSiteverifyPayload = { success: true, action: "auth_otp", hostname: "localhost" };
    const localhostProdRes = await postOtp("fan@eventos.mx", "turnstile-token-localhost-002");
    expect(localhostProdRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await localhostProdRes.json()).error.code).toBe(
      "TURNSTILE_VERIFICATION_FAILED",
    );

    // 4. Error de red/timeout contra siteverify -> 403 fail-closed
    simulateNetworkFailure = true;
    const netFailRes = await postOtp("fan@eventos.mx", "turnstile-token-network-fail-003");
    expect(netFailRes.status).toBe(403);
    simulateNetworkFailure = false;

    // 5. Token válido -> 200; REPLAY del mismo token -> 403 TURNSTILE_VERIFICATION_FAILED
    nextSiteverifyPayload = { success: true, action: "auth_otp", hostname: "eventos.now" };
    const firstOk = await postOtp("fan@eventos.mx", "turnstile-single-use-token-001");
    expect(firstOk.status).toBe(200);

    const replayBlocked = await postOtp("fan@eventos.mx", "turnstile-single-use-token-001");
    expect(replayBlocked.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await replayBlocked.json()).error.code).toBe(
      "TURNSTILE_VERIFICATION_FAILED",
    );

    // 6. Rate-limit por correo: 3 solicitudes permitidas / 15 min -> 4ta devuelve 429 RATE_LIMITED + Retry-After
    const secondOk = await postOtp("fan@eventos.mx", "turnstile-single-use-token-002");
    expect(secondOk.status).toBe(200);
    const thirdOk = await postOtp("fan@eventos.mx", "turnstile-single-use-token-003");
    expect(thirdOk.status).toBe(200);

    const fourthRateLimited = await postOtp("fan@eventos.mx", "turnstile-single-use-token-004");
    expect(fourthRateLimited.status).toBe(429);
    expect(Number(fourthRateLimited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(apiErrorEnvelopeSchema.parse(await fourthRateLimited.json()).error.code).toBe(
      "RATE_LIMITED",
    );

    // 7. Consumo atómico single-use del OTP + bloqueo por 5 intentos fallidos + expiración <= 10m
    const latestOtp = deliveredOtps[deliveredOtps.length - 1]!.code;
    const wrongOtp = latestOtp === "000000" ? "999999" : "000000";

    // 4 fallos -> 401, 5to fallo -> 429 RATE_LIMITED y quema el código
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const badRes = await app.request("https://api.eventos.now/api/v1/auth/otp/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          "CF-Connecting-IP": "203.0.113.10",
        },
        body: JSON.stringify({ email: "fan@eventos.mx", code: wrongOtp }),
      });
      expect(badRes.status).toBe(401);
    }

    const fifthLockRes = await app.request("https://api.eventos.now/api/v1/auth/otp/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "CF-Connecting-IP": "203.0.113.10",
      },
      body: JSON.stringify({ email: "fan@eventos.mx", code: wrongOtp }),
    });
    expect(fifthLockRes.status).toBe(429);
    expect(apiErrorEnvelopeSchema.parse(await fifthLockRes.json()).error.code).toBe("RATE_LIMITED");

    // Incluso con el código correcto después del bloqueo debe ser rechazado
    const afterLockRes = await app.request("https://api.eventos.now/api/v1/auth/otp/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "CF-Connecting-IP": "203.0.113.10",
      },
      body: JSON.stringify({ email: "fan@eventos.mx", code: latestOtp }),
    });
    expect(afterLockRes.status).toBe(401);

    // 8. Expiración estricta > 10 minutos
    const freshReq = await postOtp("ttl-check@eventos.mx", "turnstile-ttl-token-005", "203.0.113.20");
    expect(freshReq.status).toBe(200);
    const freshOtp = deliveredOtps[deliveredOtps.length - 1]!.code;

    fakeNowMs += 10 * 60 * 1000 + 1000; // +10m 1s
    const expiredRes = await app.request("https://api.eventos.now/api/v1/auth/otp/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "CF-Connecting-IP": "203.0.113.20",
      },
      body: JSON.stringify({ email: "ttl-check@eventos.mx", code: freshOtp }),
    });
    expect(expiredRes.status).toBe(401);

    // 9. Consumo atómico single-use: segundo intento con el mismo OTP ya consumido falla
    const singleUseReq = await postOtp("once@eventos.mx", "turnstile-once-token-006", "203.0.113.30");
    expect(singleUseReq.status).toBe(200);
    const onceOtp = deliveredOtps[deliveredOtps.length - 1]!.code;

    const okFirst = await app.request("https://api.eventos.now/api/v1/auth/otp/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "CF-Connecting-IP": "203.0.113.30",
      },
      body: JSON.stringify({ email: "once@eventos.mx", code: onceOtp }),
    });
    expect(okFirst.status).toBe(200);

    const replaySecond = await app.request("https://api.eventos.now/api/v1/auth/otp/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "CF-Connecting-IP": "203.0.113.30",
      },
      body: JSON.stringify({ email: "once@eventos.mx", code: onceOtp }),
    });
    expect(replaySecond.status).toBe(401);
  });
});

describe("F1-003 Auth - Passkeys WebAuthn (WebCrypto ES256 & Ed25519), Signal API 404, CSRF & Logout", () => {
  it("verifies real WebCrypto ES256 (DER) passkey assertion, rejects unknown credential with 404 (Signal API), detects clone signCount, and enforces step-up reauth", async () => {
    const { app, service, store } = mountAuthApp();
    const user = store.createUser({
      id: generateUuidV7(),
      email: "owner@solaris.mx",
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Ana Promotora",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Generar par real ECDSA P-256 (ES256) vía WebCrypto
    const keyPair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const spkiBuf = await crypto.subtle.exportKey("spki", keyPair.publicKey);
    const credentialId = encodeBase64Url(toArrayBufferCopy(utf8Encode("cred-es256-ana-device-1")));

    store.savePasskey({
      id: generateUuidV7(),
      userId: user.id,
      credentialId,
      publicKeySpkiB64Url: encodeBase64Url(new Uint8Array(spkiBuf)),
      algorithm: "ES256",
      counter: 1,
      deviceType: "multiDevice",
      backedUp: true,
      transports: ["internal"],
      name: "iPhone FaceID",
      createdAt: new Date().toISOString(),
    });

    // 1. Conditional UI options -> allowCredentials: [], rpId explícito
    const condOptsRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/options", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ mode: "conditional" }),
    });
    expect(condOptsRes.status).toBe(200);
    const condOpts = (await condOptsRes.json()) as {
      challenge: string;
      rpId: string;
      allowCredentials?: unknown[];
      userVerification: string;
    };
    expect(condOpts.rpId).toBe("eventos.now");
    expect(condOpts.allowCredentials).toEqual([]);
    expect(condOpts.userVerification).toBe("preferred");

    // Immediate UI options -> omite `allowCredentials` (guía quick-sign-ins)
    const immOptsRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/options", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ mode: "immediate" }),
    });
    expect(immOptsRes.status).toBe(200);
    const immOpts = (await immOptsRes.json()) as Record<string, unknown>;
    expect("allowCredentials" in immOpts).toBe(false);

    // 2. Firmar aserción real con ECDSA P-256 DER y signCount=2 (>1)
    const assertion = await buildSignedPasskeyAssertion({
      challenge: condOpts.challenge,
      rpId: "eventos.now",
      origin: TEST_ORIGIN,
      credentialId,
      privateKey: keyPair.privateKey,
      algorithm: "ES256",
      flags: 0x01 | 0x04, // UP + UV
      signCount: 2,
    });

    const verifyRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify(assertion),
    });
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      authenticated: boolean;
      user: { id: string };
    };
    expect(verifyJson.authenticated).toBe(true);
    expect(verifyJson.user.id).toBe(user.id);
    const sessionCookie = extractCookiePair(getAllSetCookieHeaders(verifyRes), SESSION_COOKIE_NAME);

    // 3. Credencial desconocida -> HTTP 404 exacto para WebAuthn Signal API
    const optsForUnknown = (await (
      await app.request("https://api.eventos.now/api/v1/auth/passkey/login/options", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ mode: "modal" }),
      })
    ).json()) as { challenge: string };

    const unknownAssertion = await buildSignedPasskeyAssertion({
      challenge: optsForUnknown.challenge,
      rpId: "eventos.now",
      origin: TEST_ORIGIN,
      credentialId: encodeBase64Url(utf8Encode("stale-deleted-credential-id")),
      privateKey: keyPair.privateKey,
      algorithm: "ES256",
      flags: 0x05,
      signCount: 3,
    });
    const unknownRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify(unknownAssertion),
    });
    expect(unknownRes.status).toBe(404);
    expect(apiErrorEnvelopeSchema.parse(await unknownRes.json()).error.code).toBe(
      "PASSKEY_CREDENTIAL_NOT_FOUND",
    );

    // 4. Anti-clonación: signCount repetido (2 <= 2) -> 403 PASSKEY_CLONE_DETECTED
    const optsForClone = (await (
      await app.request("https://api.eventos.now/api/v1/auth/passkey/login/options", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ mode: "modal" }),
      })
    ).json()) as { challenge: string };
    const cloneAssertion = await buildSignedPasskeyAssertion({
      challenge: optsForClone.challenge,
      rpId: "eventos.now",
      origin: TEST_ORIGIN,
      credentialId,
      privateKey: keyPair.privateKey,
      algorithm: "ES256",
      flags: 0x05,
      signCount: 2, // No incrementó respecto a 2
    });
    const cloneRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify(cloneAssertion),
    });
    expect(cloneRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await cloneRes.json()).error.code).toBe(
      "PASSKEY_CLONE_DETECTED",
    );

    // 5. Step-Up Reauth: exige UV=1 (flags sin UV -> 403 USER_VERIFICATION_REQUIRED)
    const reauthOptsRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/login/options",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          Cookie: sessionCookie,
        },
        body: JSON.stringify({ mode: "reauth" }),
      },
    );
    expect(reauthOptsRes.status).toBe(200);
    const reauthOpts = (await reauthOptsRes.json()) as {
      challenge: string;
      userVerification: string;
      allowCredentials: Array<{ id: string }>;
    };
    expect(reauthOpts.userVerification).toBe("required");
    expect(reauthOpts.allowCredentials.map((c) => c.id)).toEqual([credentialId]);

    const noUvAssertion = await buildSignedPasskeyAssertion({
      challenge: reauthOpts.challenge,
      rpId: "eventos.now",
      origin: TEST_ORIGIN,
      credentialId,
      privateKey: keyPair.privateKey,
      algorithm: "ES256",
      flags: 0x01, // Solo UP, sin UV
      signCount: 5,
    });
    const noUvRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        Cookie: sessionCookie,
      },
      body: JSON.stringify(noUvAssertion),
    });
    expect(noUvRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await noUvRes.json()).error.code).toBe(
      "USER_VERIFICATION_REQUIRED",
    );

    // 6. Protección CSRF Origin y revocación inmediata en logout
    const csrfEvil = await app.request("https://api.eventos.now/api/v1/auth/logout", {
      method: "POST",
      headers: {
        Origin: "https://eventos.now.evil.com",
        Cookie: sessionCookie,
      },
    });
    expect(csrfEvil.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await csrfEvil.json()).error.code).toBe(
      "CSRF_ORIGIN_FORBIDDEN",
    );

    const logoutRes = await app.request("https://api.eventos.now/api/v1/auth/logout", {
      method: "POST",
      headers: { Origin: TEST_ORIGIN, Cookie: sessionCookie },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("Set-Cookie")).toContain("Max-Age=0");

    // La cookie revocada ya no autentica
    const afterLogout = await service.authenticateRequest(
      new Request("https://api.eventos.now/api/v1/auth/session", {
        headers: { Cookie: sessionCookie },
      }),
    );
    expect(afterLogout.authenticated).toBe(false);
    expect(sanitizeRedirectPath("//evil.com/steal")).toBe("/tickets");
    expect(sanitizeRedirectPath("/tickets?tab=upcoming")).toBe("/tickets?tab=upcoming");
  });

  it("supports Ed25519 passkey registration + login, blocks OAuth CSRF state mismatch, and enforces IP OTP rate-limit", async () => {
    const { app, service, store } = mountAuthApp();

    // 1. OAuth CSRF: callback sin cookie `ev_oauth_state` -> 403 OAUTH_STATE_INVALID
    const startRes = await app.request(
      "https://api.eventos.now/api/v1/auth/oauth/google/start?mode=json",
    );
    const { state } = (await startRes.json()) as { state: string };
    const noCookieCb = await app.request(
      `https://api.eventos.now/api/v1/auth/oauth/google/callback?state=${encodeURIComponent(state)}&code=any-code`,
    );
    expect(noCookieCb.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await noCookieCb.json()).error.code).toBe(
      "OAUTH_STATE_INVALID",
    );

    // 2. Registro e inicio de sesión con Passkey Ed25519 real
    const user = store.createUser({
      id: generateUuidV7(),
      email: "ed25519@eventos.mx",
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Elena Ed25519",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const issued = await issueSignedSession({
      store,
      config: service.resolveSessionConfig()!,
      user,
      authMethod: "email_otp",
      emailVerifiedAtAuth: true,
      stepUpVerified: true,
    });
    const authCookie = `${SESSION_COOKIE_NAME}=${issued.rawToken}`;

    const regOptsRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/options",
      {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, Cookie: authCookie },
      },
    );
    expect(regOptsRes.status).toBe(200);
    const regOpts = (await regOptsRes.json()) as { challenge: string; rp: { id: string } };
    expect(regOpts.rp.id).toBe("eventos.now");

    const edPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const edSpki = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", edPair.publicKey)));
    const edCredId = encodeBase64Url(utf8Encode("cred-ed25519-elena-01"));
    const edAuthData = await buildRegistrationAuthData({
      rpId: "eventos.now",
      credentialId: edCredId,
      algorithm: "EdDSA",
      publicKey: edPair.publicKey,
    });

    const regClientData = encodeBase64Url(
      utf8Encode(
        JSON.stringify({
          type: "webauthn.create",
          challenge: regOpts.challenge,
          origin: TEST_ORIGIN,
          crossOrigin: false,
        }),
      ),
    );
    const regVerifyRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/verify",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          Cookie: authCookie,
        },
        body: JSON.stringify({
          credentialId: edCredId,
          clientDataJSON: regClientData,
          authenticatorData: encodeBase64Url(edAuthData),
          publicKeySpkiB64Url: edSpki,
          algorithm: "EdDSA",
          name: "MacBook TouchID",
        }),
      },
    );
    expect(regVerifyRes.status).toBe(201);
    expect(store.listAuditLogs().some((entry) => entry.action === "passkey.registered")).toBe(true);

    const loginOptsRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/login/options",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ mode: "modal" }),
      },
    );
    const { challenge: loginChallenge } = (await loginOptsRes.json()) as { challenge: string };
    const edAssertion = await buildSignedPasskeyAssertion({
      challenge: loginChallenge,
      rpId: "eventos.now",
      origin: TEST_ORIGIN,
      credentialId: edCredId,
      privateKey: edPair.privateKey,
      algorithm: "EdDSA",
      flags: 0x05,
      signCount: 1,
    });
    const edLoginRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/login/verify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify(edAssertion),
      },
    );
    expect(edLoginRes.status).toBe(200);

    // 3. Rate limit por IP (>10 solicitudes OTP desde misma IP con correos distintos -> 429)
    for (let i = 1; i <= 10; i += 1) {
      const r = await app.request("https://api.eventos.now/api/v1/auth/otp/request", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          "CF-Connecting-IP": "198.51.100.77",
          "X-Turnstile-Token": `valid-ip-flood-token-${String(i).padStart(3, "0")}`,
        },
        body: JSON.stringify({ email: `buyer-${i}@eventos.mx` }),
      });
      expect(r.status).toBe(200);
    }
    const eleventhBlocked = await app.request("https://api.eventos.now/api/v1/auth/otp/request", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "CF-Connecting-IP": "198.51.100.77",
        "X-Turnstile-Token": "valid-ip-flood-token-011",
      },
      body: JSON.stringify({ email: "buyer-11@eventos.mx" }),
    });
    expect(eleventhBlocked.status).toBe(429);
    expect(apiErrorEnvelopeSchema.parse(await eleventhBlocked.json()).error.code).toBe(
      "RATE_LIMITED",
    );

    // 4. Related Origin Requests `/.well-known/webauthn` endpoint
    const wkRes = await app.request("https://api.eventos.now/.well-known/webauthn");
    expect(wkRes.status).toBe(200);
    const wkBody = (await wkRes.json()) as { origins: string[] };
    expect(wkBody.origins).toContain("https://eventos.now");
    expect(wkBody.origins).toContain("https://studio.eventos.now");
  });

  it("security-audit regressions: Passkey UV=0 does not grant stepUpAt, unverified Passkey register blocked, pre-verification sessions revoked, XFF spoof ignored in prod, OIDC nonce fail-closed", async () => {
    const store = new InMemoryAuthStore();
    const { app, service, deliveredOtps } = mountAuthApp({
      store,
      environment: "production",
    });

    // Regresión #1 (HIGH): Passkey login con UP=1, UV=0 (flags=0x01) NO debe conceder stepUpAt -> 403 STEP_UP_REQUIRED en payments:connect
    const owner = store.createUser({
      id: generateUuidV7(),
      email: "owner-uv0@solaris.mx",
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Owner UV0",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const { org } = createOrgWithRole(store, {
      slug: "uv0-club",
      displayName: "UV0 Club",
      userId: owner.id,
      role: "owner",
    });
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const spki = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey)));
    const credId = encodeBase64Url(utf8Encode("cred-uv0-regression-01"));
    store.savePasskey({
      id: generateUuidV7(),
      userId: owner.id,
      credentialId: credId,
      publicKeySpkiB64Url: spki,
      algorithm: "EdDSA",
      counter: 0,
      deviceType: "multiDevice",
      backedUp: true,
      transports: ["internal"],
      name: "No-UV Key",
      createdAt: new Date().toISOString(),
    });

    const optsRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/options", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify({ mode: "modal" }),
    });
    const { challenge } = (await optsRes.json()) as { challenge: string };
    const uv0Assertion = await buildSignedPasskeyAssertion({
      challenge,
      rpId: "eventos.now",
      origin: TEST_ORIGIN,
      credentialId: credId,
      privateKey: kp.privateKey,
      algorithm: "EdDSA",
      flags: 0x01, // UP=1, UV=0
      signCount: 1,
    });
    const uv0LoginRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify(uv0Assertion),
    });
    expect(uv0LoginRes.status).toBe(200);
    const uv0Cookie = extractCookiePair(getAllSetCookieHeaders(uv0LoginRes), SESSION_COOKIE_NAME);

    const sessionInspect = await app.request("https://api.eventos.now/api/v1/auth/session", {
      headers: { Cookie: uv0Cookie },
    });
    const sessionJson = (await sessionInspect.json()) as { session: { stepUpAt: string | null } };
    expect(sessionJson.session.stepUpAt).toBeNull();

    const paymentsConnectRes = await app.request(
      `https://api.eventos.now/api/v1/orgs/${org.id}/payments/connect`,
      {
        method: "POST",
        headers: { Origin: "https://studio.eventos.now", Cookie: uv0Cookie },
      },
    );
    expect(paymentsConnectRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await paymentsConnectRes.json()).error.code).toBe(
      "STEP_UP_REQUIRED",
    );

    // Regresión #2 (HIGH): Cuenta no verificada bloqueada en registro Passkey (403) + revocación de sesiones pre-verificación al verificar
    const preUnverified = store.createUser({
      id: generateUuidV7(),
      email: "pre-ato@eventos.mx",
      emailVerified: false,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Pre ATO",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const preSession = await issueSignedSession({
      store,
      config: service.resolveSessionConfig()!,
      user: preUnverified,
      authMethod: "google",
      emailVerifiedAtAuth: false,
      stepUpVerified: false,
    });
    const preCookie = `${SESSION_COOKIE_NAME}=${preSession.rawToken}`;

    const regOptsBlocked = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/options",
      {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, Cookie: preCookie },
      },
    );
    expect(regOptsBlocked.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await regOptsBlocked.json()).error.code).toBe(
      "EMAIL_VERIFICATION_REQUIRED",
    );

    const regVerifyBlocked = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/verify",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          Cookie: preCookie,
        },
        body: JSON.stringify({
          credentialId: "cred-attacker-unverified-0001",
          clientDataJSON: encodeBase64Url(utf8Encode("{}")),
          publicKeySpkiB64Url: spki,
          algorithm: "EdDSA",
        }),
      },
    );
    expect(regVerifyBlocked.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await regVerifyBlocked.json()).error.code).toBe(
      "EMAIL_VERIFICATION_REQUIRED",
    );

    // AUD1-02: Sesión verificada SIN step-up fresco (UV=0 / OAuth) -> 403 STEP_UP_REQUIRED en options y verify
    const noStepUpOpts = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/options",
      {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, Cookie: uv0Cookie },
      },
    );
    expect(noStepUpOpts.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await noStepUpOpts.json()).error.code).toBe(
      "STEP_UP_REQUIRED",
    );

    const noStepUpVerify = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/verify",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          Cookie: uv0Cookie,
        },
        body: JSON.stringify({
          credentialId: encodeBase64Url(utf8Encode("cred-no-stepup-01")),
          clientDataJSON: encodeBase64Url(utf8Encode("{}")),
          publicKeySpkiB64Url: spki,
          algorithm: "EdDSA",
        }),
      },
    );
    expect(noStepUpVerify.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await noStepUpVerify.json()).error.code).toBe(
      "STEP_UP_REQUIRED",
    );

    // Con sesión con step-up fresco: SPKI suelto SIN authenticatorData válido -> 400 WEBAUTHN_INVALID_AUTH_DATA
    const stepUpIssued = await issueSignedSession({
      store,
      config: service.resolveSessionConfig()!,
      user: owner,
      authMethod: "email_otp",
      emailVerifiedAtAuth: true,
      stepUpVerified: true,
    });
    const stepUpCookie = `${SESSION_COOKIE_NAME}=${stepUpIssued.rawToken}`;
    const verifiedRegOpts = (await (
      await app.request("https://api.eventos.now/api/v1/auth/passkey/register/options", {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, Cookie: stepUpCookie },
      })
    ).json()) as { challenge: string };
    const badSpkiRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/verify",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          Cookie: stepUpCookie,
        },
        body: JSON.stringify({
          credentialId: encodeBase64Url(utf8Encode("cred-corrupt-spki-01")),
          clientDataJSON: encodeBase64Url(
            utf8Encode(
              JSON.stringify({
                type: "webauthn.create",
                challenge: verifiedRegOpts.challenge,
                origin: TEST_ORIGIN,
                crossOrigin: false,
              }),
            ),
          ),
          publicKeySpkiB64Url: encodeBase64Url(new Uint8Array(64).fill(0xab)),
          algorithm: "ES256",
        }),
      },
    );
    expect(badSpkiRes.status).toBe(400);
    expect(apiErrorEnvelopeSchema.parse(await badSpkiRes.json()).error.code).toBe(
      "WEBAUTHN_INVALID_AUTH_DATA",
    );

    // Al verificar correo de `pre-ato@eventos.mx` vía OTP, la sesión pre-verificación queda revocada al instante
    const otpReq = await app.request("https://api.eventos.now/api/v1/auth/otp/request", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "CF-Connecting-IP": "198.51.100.90",
        "X-Turnstile-Token": "valid-pre-ato-turnstile-token-01",
      },
      body: JSON.stringify({ email: "pre-ato@eventos.mx" }),
    });
    expect(otpReq.status).toBe(200);
    const otpCode = deliveredOtps[deliveredOtps.length - 1]!.code;
    const otpVerify = await app.request("https://api.eventos.now/api/v1/auth/otp/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "CF-Connecting-IP": "198.51.100.90",
      },
      body: JSON.stringify({ email: "pre-ato@eventos.mx", code: otpCode }),
    });
    expect(otpVerify.status).toBe(200);

    const stalePreCheck = await service.authenticateRequest(
      new Request("https://api.eventos.now/api/v1/auth/session", {
        headers: { Cookie: preCookie },
      }),
    );
    expect(stalePreCheck.authenticated).toBe(false);

    // Regresión #3 (HIGH): En production, rotar X-Forwarded-For sin CF-Connecting-IP NO evade el rate-limit IP
    for (let i = 1; i <= 10; i += 1) {
      const r = await app.request("https://api.eventos.now/api/v1/auth/otp/request", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          "X-Forwarded-For": `10.0.${i}.1`,
          "X-Turnstile-Token": `valid-xff-spoof-token-${String(i).padStart(3, "0")}`,
        },
        body: JSON.stringify({ email: `xff-${i}@eventos.mx` }),
      });
      expect(r.status).toBe(200);
    }
    const xffEleventh = await app.request("https://api.eventos.now/api/v1/auth/otp/request", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: TEST_ORIGIN,
        "X-Forwarded-For": "10.0.99.99",
        "X-Turnstile-Token": "valid-xff-spoof-token-011",
      },
      body: JSON.stringify({ email: "xff-11@eventos.mx" }),
    });
    expect(xffEleventh.status).toBe(429);

    // Regresión #4 (MEDIUM): OAuth sin `nonce` en perfil debe fallar fail-closed (`401 OAUTH_NONCE_MISMATCH`)
    const { app: noNonceApp } = mountAuthApp({
      oauthProfile: {
        provider: "google",
        providerAccountId: "google-no-nonce-01",
        email: "nononce@eventos.mx",
        emailVerified: true,
      },
      omitOAuthNonce: true,
    });
    const noNonceStart = await noNonceApp.request(
      "https://api.eventos.now/api/v1/auth/oauth/google/start?mode=json",
    );
    const noNonceCookie = extractCookiePair(getAllSetCookieHeaders(noNonceStart), "ev_oauth_state");
    const { state: noNonceState } = (await noNonceStart.json()) as { state: string };
    const noNonceCb = await noNonceApp.request(
      `https://api.eventos.now/api/v1/auth/oauth/google/callback?state=${encodeURIComponent(noNonceState)}&code=any`,
      { headers: { Cookie: noNonceCookie } },
    );
    expect(noNonceCb.status).toBe(401);
    expect(apiErrorEnvelopeSchema.parse(await noNonceCb.json()).error.code).toBe(
      "OAUTH_NONCE_MISMATCH",
    );
  });

  it("AUD1-02 & AUD1-07: enforces step-up + authenticatorData (rpIdHash/UP/AT/COSE) on passkey registration, 302 browser OAuth redirect, and fail-closed 503 OTP delivery in production", async () => {
    let currentNowMs = Date.parse("2026-12-10T18:00:00.000Z");
    const { app, store, service } = mountAuthApp({
      oauthProfile: {
        provider: "google",
        providerAccountId: "google-browser-302-user",
        email: "browser@eventos.mx",
        emailVerified: true,
        fullName: "Browser User",
      },
      now: () => currentNowMs,
    });

    // 1. Browser OAuth callback (Accept: text/html) -> 302 Found to validated storefront origin + Set-Cookie
    const startRes = await app.request(
      "https://api.eventos.now/api/v1/auth/oauth/google/start?mode=json&redirectTo=/mis-boletos",
      { headers: { Origin: TEST_ORIGIN } },
    );
    expect(startRes.status).toBe(200);
    const stateCookie = extractCookiePair(getAllSetCookieHeaders(startRes), "ev_oauth_state");
    const { state } = (await startRes.json()) as { state: string };

    const browserCb = await app.request(
      `https://api.eventos.now/api/v1/auth/oauth/google/callback?state=${encodeURIComponent(state)}&code=google-code-302`,
      {
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          Cookie: stateCookie,
        },
      },
    );
    expect(browserCb.status).toBe(302);
    expect(browserCb.headers.get("Location")).toBe("https://eventos.now/mis-boletos");
    expect(browserCb.headers.get("Cache-Control")).toBe("private, no-store");
    const oauthCookiePair = extractCookiePair(getAllSetCookieHeaders(browserCb), SESSION_COOKIE_NAME);
    expect(oauthCookiePair).toContain(`${SESSION_COOKIE_NAME}=`);

    // 2. AUD1-02: OAuth session (stepUpAt === null) is rejected on passkey register with 403 STEP_UP_REQUIRED
    const oauthRegOpts = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/options",
      {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, Cookie: oauthCookiePair },
      },
    );
    expect(oauthRegOpts.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await oauthRegOpts.json()).error.code).toBe(
      "STEP_UP_REQUIRED",
    );

    // 3. Stale step-up (> 10 min) is ALSO rejected with 403 STEP_UP_REQUIRED
    const browserUser = store.getUserByEmail("browser@eventos.mx")!;
    const freshStepUp = await issueSignedSession({
      store,
      config: service.resolveSessionConfig()!,
      user: browserUser,
      authMethod: "email_otp",
      emailVerifiedAtAuth: true,
      stepUpVerified: true,
      nowMs: currentNowMs,
    });
    const freshCookie = `${SESSION_COOKIE_NAME}=${freshStepUp.rawToken}`;
    currentNowMs += 11 * 60 * 1000;

    const staleStepUpRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/options",
      {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, Cookie: freshCookie },
      },
    );
    expect(staleStepUpRes.status).toBe(403);
    expect(apiErrorEnvelopeSchema.parse(await staleStepUpRes.json()).error.code).toBe(
      "STEP_UP_REQUIRED",
    );

    // 4. Fresh step-up + WebAuthn authenticatorData checks (rpIdHash, UP, AT, COSE derivation)
    store.stampSessionStepUp(freshStepUp.session.id, new Date(currentNowMs).toISOString());
    const ecPair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const ecCredId = encodeBase64Url(utf8Encode("cred-ec-cbor-attest-01"));

    // 4a. Wrong rpIdHash -> 400
    const badRpOpts = (await (
      await app.request("https://api.eventos.now/api/v1/auth/passkey/register/options", {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, Cookie: freshCookie },
      })
    ).json()) as { challenge: string };
    const wrongRpAuthData = await buildRegistrationAuthData({
      rpId: "evil.example",
      credentialId: ecCredId,
      algorithm: "ES256",
      publicKey: ecPair.publicKey,
    });
    const wrongRpRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/verify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN, Cookie: freshCookie },
        body: JSON.stringify({
          credentialId: ecCredId,
          clientDataJSON: encodeBase64Url(
            utf8Encode(
              JSON.stringify({
                type: "webauthn.create",
                challenge: badRpOpts.challenge,
                origin: TEST_ORIGIN,
                crossOrigin: false,
              }),
            ),
          ),
          authenticatorData: encodeBase64Url(wrongRpAuthData),
          algorithm: "ES256",
        }),
      },
    );
    expect(wrongRpRes.status).toBe(400);

    // 4b. Missing AT flag (0x05 instead of 0x45) -> 400
    const noAtOpts = (await (
      await app.request("https://api.eventos.now/api/v1/auth/passkey/register/options", {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, Cookie: freshCookie },
      })
    ).json()) as { challenge: string };
    const noAtAuthData = await buildRegistrationAuthData({
      rpId: "eventos.now",
      credentialId: ecCredId,
      algorithm: "ES256",
      publicKey: ecPair.publicKey,
      flags: 0x05,
    });
    const noAtRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/verify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN, Cookie: freshCookie },
        body: JSON.stringify({
          credentialId: ecCredId,
          clientDataJSON: encodeBase64Url(
            utf8Encode(
              JSON.stringify({
                type: "webauthn.create",
                challenge: noAtOpts.challenge,
                origin: TEST_ORIGIN,
                crossOrigin: false,
              }),
            ),
          ),
          authenticatorData: encodeBase64Url(noAtAuthData),
          algorithm: "ES256",
        }),
      },
    );
    expect(noAtRes.status).toBe(400);

    // 4c. Valid CBOR attestationObject without separate SPKI derives SPKI from COSE key -> 201 + audit log
    const okOpts = (await (
      await app.request("https://api.eventos.now/api/v1/auth/passkey/register/options", {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, Cookie: freshCookie },
      })
    ).json()) as { challenge: string };
    const validAuthData = await buildRegistrationAuthData({
      rpId: "eventos.now",
      credentialId: ecCredId,
      algorithm: "ES256",
      publicKey: ecPair.publicKey,
      signCount: 3,
    });
    const attestObj = buildAttestationObjectNone(validAuthData);
    const okRegRes = await app.request(
      "https://api.eventos.now/api/v1/auth/passkey/register/verify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN, Cookie: freshCookie },
        body: JSON.stringify({
          credentialId: ecCredId,
          clientDataJSON: encodeBase64Url(
            utf8Encode(
              JSON.stringify({
                type: "webauthn.create",
                challenge: okOpts.challenge,
                origin: TEST_ORIGIN,
                crossOrigin: false,
              }),
            ),
          ),
          attestationObject: encodeBase64Url(attestObj),
          algorithm: "ES256",
          name: "iPhone FaceID",
        }),
      },
    );
    expect(okRegRes.status).toBe(201);
    const storedPk = store.getPasskeyByCredentialId(ecCredId);
    expect(storedPk).not.toBeNull();
    expect(storedPk!.counter).toBe(3);
    expect(
      store.listAuditLogs().some((l) => l.action === "passkey.registered" && l.entityId === storedPk!.id),
    ).toBe(true);

    // 5. AUD1-07: Fail-closed 503 OTP_DELIVERY_UNAVAILABLE in production when no OtpDeliveryAdapter is configured
    const prodNoDeliveryService = createAuthService({
      authSecretOverride: TEST_AUTH_SECRET,
      environmentOverride: "production",
      turnstileVerifier: {
        async verify() {
          return { ok: true, hostname: "eventos.now", action: "auth_otp" };
        },
      },
    });
    const prodNoDeliveryApp = new Hono<AuthAppEnv>();
    prodNoDeliveryApp.route("/api/v1/auth", createAuthRoutes(prodNoDeliveryService));

    const otpFailClosed = await prodNoDeliveryApp.request(
      "https://api.eventos.now/api/v1/auth/otp/request",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          "X-Turnstile-Token": "valid-turnstile-token-no-delivery-01",
        },
        body: JSON.stringify({ email: "prod-nodelivery@eventos.mx" }),
      },
    );
    expect(otpFailClosed.status).toBe(503);
    expect(apiErrorEnvelopeSchema.parse(await otpFailClosed.json()).error.code).toBe(
      "OTP_DELIVERY_UNAVAILABLE",
    );
  });

  it("RE-AUD-M1: rejects concurrent Passkey signCount race with 403 PASSKEY_CLONE_DETECTED (no Set-Cookie) and evicts deleted PG17 passkeys from warm RAM", async () => {
    const edPair = (await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const spkiB64 = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", edPair.publicKey)));
    const credId = encodeBase64Url(new Uint8Array(32).fill(42));
    const userId = generateUuidV7();
    const nowIso = "2027-06-01T12:00:00.000Z";
    const pgUser = {
      id: userId,
      email: "passkey.race@eventos.now",
      emailVerified: true,
      phoneE164: null,
      phoneVerified: false,
      fullName: "Diego Race",
      avatarUrl: null,
      isShadowGuest: false,
      locale: "es-MX",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const pgPasskey = {
      id: generateUuidV7(),
      userId,
      credentialId: credId,
      publicKeySpkiB64Url: spkiB64,
      algorithm: "EdDSA" as const,
      counter: 5,
      deviceType: "singleDevice" as const,
      backedUp: false,
      transports: ["internal"],
      name: "YubiKey 5C",
      createdAt: nowIso,
    };

    let passkeyExistsInPg = true;
    const pgBridge: AuthPgBridge = {
      isActive: () => true,
      upsertVerifiedUserAndAccount: async () => ({ user: pgUser, movedOrders: 0, movedTickets: 0 }),
      persistSession: async () => true,
      resolveSessionByTokenHash: async () => null,
      revokeSession: async () => true,
      savePasskey: async () => true,
      lookupPasskeyWithUser: async () => (passkeyExistsInPg ? { passkey: pgPasskey, user: pgUser } : null),
      // Simulates Isolate B losing the atomic PG17 monotonic signCount race (PG already advanced counter to 6)
      updatePasskeyCounter: async () => false,
      reconcileShadowGuest: async () => ({ movedOrders: 0, movedTickets: 0 }),
      listUserMemberships: async () => [],
      countActiveTicketsByUser: async () => 0,
    };

    const store = new InMemoryAuthStore();
    const service = createAuthService({
      store,
      pgBridge,
      authSecretOverride: TEST_AUTH_SECRET,
      environmentOverride: "production",
    });
    const app = new Hono<AuthAppEnv>();
    app.route("/api/v1/auth", createAuthRoutes(service));

    // 1. Challenge -> signed assertion with signCount = 6 (> stale hydrated 5) -> PG rejects -> 403 + NO cookie!
    const opts1 = (await (
      await app.request("https://api.eventos.now/api/v1/auth/passkey/login/options", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ mode: "modal" }),
      })
    ).json()) as { challenge: string };

    const assertion1 = await buildSignedPasskeyAssertion({
      challenge: opts1.challenge,
      rpId: "eventos.now",
      origin: TEST_ORIGIN,
      credentialId: credId,
      privateKey: edPair.privateKey,
      algorithm: "EdDSA",
      flags: 0x05, // UP | UV
      signCount: 6,
    });

    const raceRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify(assertion1),
    });
    expect(raceRes.status).toBe(403);
    expect(raceRes.headers.get("Set-Cookie")).toBeNull();
    expect(apiErrorEnvelopeSchema.parse(await raceRes.json()).error.code).toBe(
      "PASSKEY_CLONE_DETECTED",
    );
    // Warm RAM now holds the passkey from step 1
    expect(store.getPasskeyByCredentialId(credId)).not.toBeNull();

    // 2. Delete passkey in PG17 -> next verify evicts warm RAM cache and returns 404 PASSKEY_CREDENTIAL_NOT_FOUND
    passkeyExistsInPg = false;
    const opts2 = (await (
      await app.request("https://api.eventos.now/api/v1/auth/passkey/login/options", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ mode: "modal" }),
      })
    ).json()) as { challenge: string };

    const assertion2 = await buildSignedPasskeyAssertion({
      challenge: opts2.challenge,
      rpId: "eventos.now",
      origin: TEST_ORIGIN,
      credentialId: credId,
      privateKey: edPair.privateKey,
      algorithm: "EdDSA",
      flags: 0x05,
      signCount: 7,
    });

    const deletedRes = await app.request("https://api.eventos.now/api/v1/auth/passkey/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
      body: JSON.stringify(assertion2),
    });
    expect(deletedRes.status).toBe(404);
    expect(deletedRes.headers.get("Set-Cookie")).toBeNull();
    expect(apiErrorEnvelopeSchema.parse(await deletedRes.json()).error.code).toBe(
      "PASSKEY_CREDENTIAL_NOT_FOUND",
    );
    expect(store.getPasskeyByCredentialId(credId)).toBeNull();
  });
});
