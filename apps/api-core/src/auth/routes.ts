/**
 * F1-003 (🔴 Tier Rojo) — Rutas HTTP Hono de Autenticación (`createAuthRoutes`) y `/api/v1/me/summary`.
 * - Compatible con arquitectura Better Auth sobre Cloudflare Workers (WebCrypto + Hono).
 * - Todas las respuestas de error cumplen `apiErrorEnvelopeSchema` (RFC 9457) y llevan `Cache-Control: private, no-store`.
 * - Cero PII/OTP/secretos en respuestas ni en logs.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import { isStepUpFresh } from "../middleware/rbac";
import { emitSafeAuditLog, sha256Base64Url } from "./crypto";
import { completeOAuthCallback, startOAuthAuthorization } from "./oauth";
import { requestEmailOtp, verifyEmailOtp } from "./otp";
import {
  buildWellKnownWebAuthnOrigins,
  createPasskeyLoginOptions,
  createPasskeyRegistrationOptions,
  verifyAndStorePasskeyRegistration,
  verifyPasskeyLoginAssertion,
  type PasskeyAssertionInput,
  type PasskeyRegistrationVerifyInput,
} from "./passkeys";
import { reconcileGuestShadowForSession } from "./reconciliation";
import { createAuthService, type AuthService } from "./service";
import {
  buildClearSessionCookieHeader,
  extractClientIp,
  issueSignedSession,
  validateCsrfOrigin,
} from "./session";
import {
  authErrorResponse,
  parseStrictJsonObject,
  toPublicUserDto,
  type AuthAppEnv,
  type OAuthProvider,
  type PasskeyChallengeMode,
} from "./types";

const OTP_REQUEST_KEYS = new Set(["email", "turnstileToken"]);
const OTP_VERIFY_KEYS = new Set(["email", "code"]);
const PASSKEY_OPTIONS_KEYS = new Set(["mode"]);
const PASSKEY_ASSERTION_KEYS = new Set(["id", "rawId", "type", "response", "authenticatorAttachment", "clientExtensionResults"]);
const PASSKEY_RESPONSE_KEYS = new Set(["clientDataJSON", "authenticatorData", "signature", "userHandle"]);
const PASSKEY_REGISTER_KEYS = new Set([
  "credentialId",
  "clientDataJSON",
  "authenticatorData",
  "attestationObject",
  "publicKeySpkiB64Url",
  "algorithm",
  "deviceType",
  "backedUp",
  "transports",
  "name",
]);
const RECONCILE_GUEST_KEYS = new Set(["guestEmail", "emailVerified"]);

function ensureRequestId(c: Context<AuthAppEnv>): string {
  const existing = c.get("requestId");
  if (existing) return existing;
  const fresh = generateUuidV7();
  c.set("requestId", fresh);
  return fresh;
}

function parseOAuthProvider(raw: string | undefined): OAuthProvider | null {
  if (raw === "google" || raw === "apple") return raw;
  return null;
}

function parsePasskeyAssertionPayload(raw: unknown): PasskeyAssertionInput | null {
  const obj = parseStrictJsonObject(raw, PASSKEY_ASSERTION_KEYS);
  if (!obj) return null;
  if (typeof obj.id !== "string" || obj.id.trim().length < 8) return null;
  if (obj.type !== "public-key") return null;
  if (obj.rawId !== undefined && typeof obj.rawId !== "string") return null;

  const responseObj = parseStrictJsonObject(obj.response, PASSKEY_RESPONSE_KEYS);
  if (!responseObj) return null;
  if (
    typeof responseObj.clientDataJSON !== "string" ||
    typeof responseObj.authenticatorData !== "string" ||
    typeof responseObj.signature !== "string"
  ) {
    return null;
  }
  if (
    responseObj.userHandle !== undefined &&
    responseObj.userHandle !== null &&
    typeof responseObj.userHandle !== "string"
  ) {
    return null;
  }

  return {
    id: obj.id,
    rawId: obj.rawId,
    type: "public-key",
    response: {
      clientDataJSON: responseObj.clientDataJSON,
      authenticatorData: responseObj.authenticatorData,
      signature: responseObj.signature,
      userHandle: responseObj.userHandle,
    },
  };
}

function parsePasskeyRegistrationPayload(raw: unknown): PasskeyRegistrationVerifyInput | null {
  const obj = parseStrictJsonObject(raw, PASSKEY_REGISTER_KEYS);
  if (!obj) return null;
  if (
    typeof obj.credentialId !== "string" ||
    typeof obj.clientDataJSON !== "string"
  ) {
    return null;
  }
  if (obj.authenticatorData !== undefined && typeof obj.authenticatorData !== "string") {
    return null;
  }
  if (obj.attestationObject !== undefined && typeof obj.attestationObject !== "string") {
    return null;
  }
  if (obj.publicKeySpkiB64Url !== undefined && typeof obj.publicKeySpkiB64Url !== "string") {
    return null;
  }
  if (obj.algorithm !== "ES256" && obj.algorithm !== "EdDSA") return null;
  if (
    obj.deviceType !== undefined &&
    obj.deviceType !== "singleDevice" &&
    obj.deviceType !== "multiDevice"
  ) {
    return null;
  }
  if (obj.backedUp !== undefined && typeof obj.backedUp !== "boolean") return null;
  if (obj.name !== undefined && typeof obj.name !== "string") return null;

  let transports: readonly string[] | undefined;
  if (obj.transports !== undefined) {
    if (
      !Array.isArray(obj.transports) ||
      obj.transports.length > 8 ||
      !obj.transports.every((item): item is string => typeof item === "string")
    ) {
      return null;
    }
    transports = obj.transports;
  }

  return {
    credentialId: obj.credentialId,
    clientDataJSON: obj.clientDataJSON,
    authenticatorData: obj.authenticatorData,
    attestationObject: obj.attestationObject,
    publicKeySpkiB64Url: obj.publicKeySpkiB64Url,
    algorithm: obj.algorithm,
    deviceType: obj.deviceType,
    backedUp: obj.backedUp,
    transports,
    name: obj.name,
  };
}

export function createMeSummaryHandler(service: AuthService) {
  return async (c: Context<AuthAppEnv>): Promise<Response> => {
    ensureRequestId(c);
    c.header("Cache-Control", "private, no-store");
    const summary = await service.getMeSummary(c.req.raw, c.env);
    return c.json(summary, 200);
  };
}

export function createWellKnownWebAuthnHandler(service: AuthService) {
  return (c: Context<AuthAppEnv>): Response => {
    ensureRequestId(c);
    const cfg = service.resolveConfig(c.env);
    c.header("Cache-Control", "public, max-age=3600");
    return c.json(
      {
        origins: buildWellKnownWebAuthnOrigins(cfg.environment, cfg.extraAllowedOrigins),
      },
      200,
    );
  };
}

export function createAuthRoutes(existingService?: AuthService): Hono<AuthAppEnv> {
  const service = existingService ?? createAuthService();
  const router = new Hono<AuthAppEnv>();

  // Garantizar requestId y Cache-Control privado en todo el sub-router de identidad
  router.use("*", async (c, next) => {
    ensureRequestId(c);
    await next();
    if (!c.res.headers.has("Cache-Control")) {
      c.header("Cache-Control", "private, no-store");
    }
  });

  // 1. Related Origin Requests WebAuthn (`/.well-known/webauthn` equivalente en API)
  router.get("/well-known/webauthn", createWellKnownWebAuthnHandler(service));

  // 2. Estado de sesión actual (zero-PII leakage si anónimo)
  router.get("/session", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const auth = await service.authenticateRequest(c.req.raw, c.env);
    if (!auth.authenticated) {
      return c.json({ authenticated: false }, 200);
    }
    return c.json(
      {
        authenticated: true,
        session: {
          id: auth.session.id,
          authMethod: auth.session.authMethod,
          emailVerifiedAtAuth: auth.session.emailVerifiedAtAuth,
          stepUpAt: auth.session.stepUpAt,
          expiresAt: auth.session.expiresAt,
        },
        user: toPublicUserDto(auth.user),
      },
      200,
    );
  });

  // 3. Cierre de sesión con revocación instantánea + protección CSRF Origin
  router.post("/logout", async (c) => {
    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para cerrar sesión.",
        false,
      );
    }

    const sessionCfg = service.resolveSessionConfig(c.env);
    if (!sessionCfg) {
      return authErrorResponse(
        c,
        500,
        "AUTH_CONFIG_INVALID",
        "Configuración de sesiones no disponible.",
        false,
      );
    }

    const auth = await service.authenticateRequest(c.req.raw, c.env);
    if (auth.authenticated) {
      await service.revokeSessionAcrossIsolates({
        env: c.env,
        userId: auth.user.id,
        sessionId: auth.session.id,
        revokedAtIso: new Date(service.nowMs()).toISOString(),
      });
    }

    c.header("Set-Cookie", buildClearSessionCookieHeader(sessionCfg));
    c.header("Cache-Control", "private, no-store");
    return c.json({ ok: true, authenticated: false }, 200);
  });

  // 4. Email OTP — Solicitud protegida por Turnstile Fail-Closed + Rate Limit dual (Email + IP)
  router.post("/otp/request", async (c) => {
    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para solicitar código de verificación.",
        false,
      );
    }
    if (!cfg.authSecret) {
      return authErrorResponse(
        c,
        500,
        "AUTH_CONFIG_INVALID",
        "Configuración de autenticación no disponible.",
        false,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const body = parseStrictJsonObject(rawBody, OTP_REQUEST_KEYS);
    if (!body || typeof body.email !== "string") {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Debes proporcionar un correo electrónico válido.",
        false,
      );
    }
    if (body.turnstileToken !== undefined && typeof body.turnstileToken !== "string") {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "El token de verificación de seguridad tiene formato inválido.",
        false,
      );
    }

    const headerToken = c.req.header("X-Turnstile-Token");
    const turnstileToken = headerToken ?? (typeof body.turnstileToken === "string" ? body.turnstileToken : null);

    const otpDelivery = service.resolveOtpDelivery(c.env);
    if (!otpDelivery) {
      emitSafeAuditLog({
        event: "otp.delivery.unconfigured",
        outcome: "error",
        code: "OTP_DELIVERY_UNAVAILABLE",
        requestId: c.get("requestId"),
        timestamp: new Date(service.nowMs()).toISOString(),
      });
      return authErrorResponse(
        c,
        503,
        "OTP_DELIVERY_UNAVAILABLE",
        "El servicio de envío de códigos OTP no está configurado.",
        true,
      );
    }

    const result = await requestEmailOtp({
      store: service.store,
      turnstile: service.turnstile,
      delivery: otpDelivery,
      authSecret: cfg.authSecret,
      email: body.email,
      turnstileToken,
      remoteIp: extractClientIp(c.req.raw, cfg.environment),
      environment: cfg.environment,
      allowedHostnamesRaw: cfg.allowedHostnamesRaw,
      turnstileSecret: cfg.turnstileSecret,
      requestId: c.get("requestId"),
      policy: service.otpPolicy,
      nowMs: service.nowMs(),
    });

    if (!result.ok) {
      if (result.retryAfterSeconds !== undefined) {
        c.header("Retry-After", String(result.retryAfterSeconds));
      }
      return authErrorResponse(
        c,
        result.status,
        result.code,
        result.message,
        result.retryable,
        result.retryAfterSeconds !== undefined
          ? { retry_after_seconds: result.retryAfterSeconds }
          : undefined,
      );
    }

    return c.json(
      {
        ok: true,
        message: result.message,
        expiresInSeconds: result.expiresInSeconds,
      },
      200,
    );
  });

  // 5. Email OTP — Verificación atómica single-use + Guest Shadow Reconciliation + Cookie segura
  router.post("/otp/verify", async (c) => {
    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para verificar código.",
        false,
      );
    }

    const sessionCfg = service.resolveSessionConfig(c.env);
    if (!sessionCfg) {
      return authErrorResponse(
        c,
        500,
        "AUTH_CONFIG_INVALID",
        "Configuración de sesiones no disponible.",
        false,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const body = parseStrictJsonObject(rawBody, OTP_VERIFY_KEYS);
    if (!body || typeof body.email !== "string" || typeof body.code !== "string") {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Se requieren correo electrónico y código numérico de 6 dígitos.",
        false,
      );
    }

    const verified = await verifyEmailOtp({
      store: service.store,
      authSecret: sessionCfg.authSecret,
      email: body.email,
      code: body.code,
      remoteIp: extractClientIp(c.req.raw, cfg.environment),
      requestId: c.get("requestId"),
      policy: service.otpPolicy,
      nowMs: service.nowMs(),
    });

    if (!verified.ok) {
      if (verified.retryAfterSeconds !== undefined) {
        c.header("Retry-After", String(verified.retryAfterSeconds));
      }
      return authErrorResponse(
        c,
        verified.status,
        verified.code,
        verified.message,
        verified.retryable,
        verified.retryAfterSeconds !== undefined
          ? { retry_after_seconds: verified.retryAfterSeconds }
          : undefined,
      );
    }

    const syncedUser = await service.syncVerifiedUserToPg({
      env: c.env,
      user: verified.user,
      providerId: "email_otp",
      ...(verified.user.email
        ? { providerAccountId: verified.user.email, reconcileGuestEmail: verified.user.email }
        : { providerAccountId: verified.user.id }),
    });

    const issued = await issueSignedSession({
      store: service.store,
      config: sessionCfg,
      user: syncedUser.user,
      authMethod: "email_otp",
      emailVerifiedAtAuth: true,
      stepUpVerified: true,
      ipAddress: extractClientIp(c.req.raw, cfg.environment),
      userAgent: c.req.header("User-Agent") ?? null,
      nowMs: service.nowMs(),
    });
    await service.persistSessionToPg({ env: c.env, session: issued.session });

    c.header("Set-Cookie", issued.setCookieHeader);
    c.header("Cache-Control", "private, no-store");
    return c.json(
      {
        authenticated: true,
        user: toPublicUserDto(syncedUser.user),
        reconciledOrdersCount: Math.max(verified.reconciledOrdersCount, syncedUser.movedOrders),
        reconciledTicketsCount: Math.max(verified.reconciledTicketsCount, syncedUser.movedTickets),
        promotedFromShadow: verified.promotedFromShadow,
      },
      200,
    );
  });

const PASSKEY_OPTIONS_IP_LIMIT = 60;
const OAUTH_START_IP_LIMIT = 60;
const PUBLIC_AUTH_START_WINDOW_MS = 15 * 60 * 1000;

  // 6. Passkeys WebAuthn — Generación de opciones (Conditional / Modal / Immediate / Step-Up Reauth)
  router.post("/passkey/login/options", async (c) => {
    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para iniciar Passkey.",
        false,
      );
    }

    const remoteIp = extractClientIp(c.req.raw, cfg.environment);
    const ipHash = await sha256Base64Url(`passkey-opt-ip:${remoteIp}`);
    const slot = service.store.consumeRateLimitSlot(
      `passkey:opt:ip:${ipHash}`,
      PASSKEY_OPTIONS_IP_LIMIT,
      PUBLIC_AUTH_START_WINDOW_MS,
      service.nowMs(),
    );
    if (!slot.allowed) {
      c.header("Retry-After", String(slot.retryAfterSeconds));
      return authErrorResponse(
        c,
        429,
        "RATE_LIMITED",
        "Demasiadas solicitudes de Passkey. Intenta nuevamente en unos minutos.",
        true,
        { retry_after_seconds: slot.retryAfterSeconds },
      );
    }

    let mode: Exclude<PasskeyChallengeMode, "register"> = "conditional";
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      let rawBody: unknown;
      try {
        rawBody = JSON.parse(rawText);
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }
      const body = parseStrictJsonObject(rawBody, PASSKEY_OPTIONS_KEYS);
      if (!body) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Payload inválido para Passkey.", false);
      }
      if (body.mode !== undefined) {
        if (
          body.mode !== "conditional" &&
          body.mode !== "modal" &&
          body.mode !== "immediate" &&
          body.mode !== "reauth"
        ) {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "Modo de Passkey inválido.", false);
        }
        mode = body.mode;
      }
    }

    let activeUser = null;
    if (mode === "reauth") {
      const auth = await service.authenticateRequest(c.req.raw, c.env);
      if (auth.authenticated) activeUser = auth.user;
    }

    const res = createPasskeyLoginOptions({
      store: service.store,
      rpId: cfg.rpId,
      mode,
      activeUser,
      nowMs: service.nowMs(),
    });
    if (!res.ok) {
      return authErrorResponse(c, res.status, res.code, res.message, false);
    }
    return c.json(res.options, 200);
  });

  // 7. Passkeys WebAuthn — Verificación criptográfica de aserción (404 dispara Signal API en cliente)
  router.post("/passkey/login/verify", async (c) => {
    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para verificar Passkey.",
        false,
      );
    }

    const sessionCfg = service.resolveSessionConfig(c.env);
    if (!sessionCfg) {
      return authErrorResponse(
        c,
        500,
        "AUTH_CONFIG_INVALID",
        "Configuración de sesiones no disponible.",
        false,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const assertion = parsePasskeyAssertionPayload(rawBody);
    if (!assertion) {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Aserción WebAuthn incompleta o con formato inválido.",
        false,
      );
    }

    // MEDIUM-2: Hydrate Passkey + owner user + authoritative signCount from PG17 before verification on cold isolates
    await service.hydratePasskeyByCredentialId(assertion.id.trim(), c.env);

    const verified = await verifyPasskeyLoginAssertion({
      store: service.store,
      assertion,
      environment: cfg.environment,
      extraAllowedOrigins: cfg.extraAllowedOrigins,
      requestId: c.get("requestId"),
      nowMs: service.nowMs(),
    });

    if (!verified.ok) {
      return authErrorResponse(c, verified.status, verified.code, verified.message, false);
    }

    const counterAccepted = await service.persistPasskeyCounterToPg(
      verified.passkey.credentialId,
      verified.passkey.counter,
      c.env,
    );
    if (!counterAccepted) {
      emitSafeAuditLog({
        event: "passkey.verify.clone_detected",
        outcome: "deny",
        code: "PASSKEY_CLONE_DETECTED",
        requestId: c.get("requestId"),
        userId: verified.user.id,
        timestamp: new Date(service.nowMs()).toISOString(),
      });
      return authErrorResponse(
        c,
        403,
        "PASSKEY_CLONE_DETECTED",
        "Se detectó una anomalía en el contador de la Passkey. Inicia sesión con otro método.",
        false,
      );
    }

    // Si fue Step-Up Reauthentication, sellar la sesión activa con `stepUpAt`
    if (verified.mode === "reauth") {
      const activeAuth = await service.authenticateRequest(c.req.raw, c.env);
      if (!activeAuth.authenticated || activeAuth.user.id !== verified.user.id) {
        return authErrorResponse(
          c,
          401,
          "AUTH_REQUIRED",
          "Sesión activa inválida para completar step-up.",
          false,
        );
      }
      const stepUpAt = new Date(service.nowMs()).toISOString();
      const stamped = service.store.stampSessionStepUp(activeAuth.session.id, stepUpAt);
      if (!stamped) {
        return authErrorResponse(
          c,
          401,
          "AUTH_REQUIRED",
          "La sesión fue revocada antes de completar el step-up.",
          false,
        );
      }
      return c.json(
        {
          authenticated: true,
          stepUpVerified: true,
          stepUpAt,
          user: toPublicUserDto(verified.user),
        },
        200,
      );
    }

    const syncedPasskeyUser = await service.syncVerifiedUserToPg({
      env: c.env,
      user: verified.user,
    });

    const issued = await issueSignedSession({
      store: service.store,
      config: sessionCfg,
      user: syncedPasskeyUser.user,
      authMethod: "passkey",
      emailVerifiedAtAuth: syncedPasskeyUser.user.emailVerified,
      // Step-Up únicamente cuando el autenticador confirmó verificación del usuario (UV=1)
      stepUpVerified: verified.userVerified,
      ipAddress: extractClientIp(c.req.raw, cfg.environment),
      userAgent: c.req.header("User-Agent") ?? null,
      nowMs: service.nowMs(),
    });
    await service.persistSessionToPg({ env: c.env, session: issued.session });

    c.header("Set-Cookie", issued.setCookieHeader);
    c.header("Cache-Control", "private, no-store");
    return c.json(
      {
        authenticated: true,
        stepUpVerified: verified.userVerified,
        user: toPublicUserDto(syncedPasskeyUser.user),
      },
      200,
    );
  });

  // 8. Passkeys WebAuthn — Registro (requiere sesión autenticada)
  router.post("/passkey/register/options", async (c) => {
    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para registrar Passkey.",
        false,
      );
    }

    const auth = await service.authenticateRequest(c.req.raw, c.env);
    if (!auth.authenticated) {
      return authErrorResponse(c, 401, "AUTH_REQUIRED", "Inicia sesión para registrar una Passkey.", false);
    }
    if (!auth.user.emailVerified || auth.user.isShadowGuest) {
      return authErrorResponse(
        c,
        403,
        "EMAIL_VERIFICATION_REQUIRED",
        "Debes verificar tu correo electrónico antes de registrar una Passkey.",
        false,
      );
    }
    if (!isStepUpFresh(auth.session.stepUpAt, service.nowMs())) {
      return authErrorResponse(
        c,
        403,
        "STEP_UP_REQUIRED",
        "Registrar una Passkey requiere autenticación reciente verificada (OTP o Passkey).",
        false,
      );
    }

    const options = createPasskeyRegistrationOptions({
      store: service.store,
      rpId: cfg.rpId,
      user: auth.user,
      nowMs: service.nowMs(),
    });
    return c.json(options, 200);
  });

  router.post("/passkey/register/verify", async (c) => {
    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para guardar Passkey.",
        false,
      );
    }

    const auth = await service.authenticateRequest(c.req.raw, c.env);
    if (!auth.authenticated) {
      return authErrorResponse(c, 401, "AUTH_REQUIRED", "Inicia sesión para registrar una Passkey.", false);
    }
    if (!auth.user.emailVerified || auth.user.isShadowGuest) {
      return authErrorResponse(
        c,
        403,
        "EMAIL_VERIFICATION_REQUIRED",
        "Debes verificar tu correo electrónico antes de registrar una Passkey.",
        false,
      );
    }
    if (!isStepUpFresh(auth.session.stepUpAt, service.nowMs())) {
      return authErrorResponse(
        c,
        403,
        "STEP_UP_REQUIRED",
        "Registrar una Passkey requiere autenticación reciente verificada (OTP o Passkey).",
        false,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const payload = parsePasskeyRegistrationPayload(rawBody);
    if (!payload) {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Payload de registro de Passkey inválido.", false);
    }

    const nowMs = service.nowMs();
    const saved = await verifyAndStorePasskeyRegistration({
      store: service.store,
      user: auth.user,
      payload,
      environment: cfg.environment,
      extraAllowedOrigins: cfg.extraAllowedOrigins,
      nowMs,
    });

    if (!saved.ok) {
      return authErrorResponse(c, saved.status, saved.code, saved.message, false);
    }

    await service.persistPasskeyToPg({ env: c.env, passkey: saved.passkey });

    const nowIso = new Date(nowMs).toISOString();
    service.store.appendAuditLog({
      id: generateUuidV7(nowMs),
      organizationId: null,
      actorUserId: auth.user.id,
      action: "passkey.registered",
      entityType: "passkey",
      entityId: saved.passkey.id,
      diffJson: {
        credentialId: saved.passkey.credentialId,
        algorithm: saved.passkey.algorithm,
        deviceType: saved.passkey.deviceType,
      },
      ipAddress: extractClientIp(c.req.raw, cfg.environment),
      createdAt: nowIso,
    });
    emitSafeAuditLog({
      event: "passkey.registered",
      outcome: "allow",
      userId: auth.user.id,
      provider: "passkey",
      requestId: c.get("requestId"),
      timestamp: nowIso,
    });

    return c.json(
      {
        registered: true,
        passkey: {
          id: saved.passkey.id,
          credentialId: saved.passkey.credentialId,
          name: saved.passkey.name,
          createdAt: saved.passkey.createdAt,
        },
      },
      201,
    );
  });

  // 9. OAuth Providers (Apple Sign-In y Google OAuth) — Inicio con PKCE S256 + cookie CSRF State
  router.get("/oauth/:provider/start", async (c) => {
    const provider = parseOAuthProvider(c.req.param("provider"));
    if (!provider) {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Proveedor OAuth no soportado.", false);
    }

    const cfg = service.resolveConfig(c.env);
    if (!cfg.authSecret) {
      return authErrorResponse(
        c,
        500,
        "AUTH_CONFIG_INVALID",
        "Configuración OAuth no disponible.",
        false,
      );
    }

    const remoteIp = extractClientIp(c.req.raw, cfg.environment);
    const ipHash = await sha256Base64Url(`oauth-start-ip:${remoteIp}`);
    const slot = service.store.consumeRateLimitSlot(
      `oauth:start:ip:${ipHash}`,
      OAUTH_START_IP_LIMIT,
      PUBLIC_AUTH_START_WINDOW_MS,
      service.nowMs(),
    );
    if (!slot.allowed) {
      c.header("Retry-After", String(slot.retryAfterSeconds));
      return authErrorResponse(
        c,
        429,
        "RATE_LIMITED",
        "Demasiadas solicitudes de inicio OAuth. Intenta nuevamente en unos minutos.",
        true,
        { retry_after_seconds: slot.retryAfterSeconds },
      );
    }

    const started = await startOAuthAuthorization({
      store: service.store,
      authSecret: cfg.authSecret,
      provider,
      environment: cfg.environment,
      config: {
        baseUrl: cfg.baseUrl,
        googleClientId: cfg.googleClientId,
        appleClientId: cfg.appleClientId,
      },
      redirectTo: c.req.query("redirectTo"),
      cookieDomain: cfg.cookieDomain,
      nowMs: service.nowMs(),
    });

    c.header("Set-Cookie", started.setCookieHeader);
    c.header("Cache-Control", "private, no-store");

    if (c.req.query("mode") === "json") {
      return c.json(
        {
          provider,
          authorizationUrl: started.authorizationUrl,
          state: started.state,
          redirectTo: started.redirectTo,
        },
        200,
      );
    }

    return c.redirect(started.authorizationUrl, 302);
  });

  // 10. OAuth Callback (GET para Google / POST form_post para Apple)
  const handleOAuthCallback = async (c: Context<AuthAppEnv>): Promise<Response> => {
    const provider = parseOAuthProvider(c.req.param("provider"));
    if (!provider) {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Proveedor OAuth no soportado.", false);
    }

    const cfg = service.resolveConfig(c.env);
    const sessionCfg = service.resolveSessionConfig(c.env);
    if (!sessionCfg) {
      return authErrorResponse(
        c,
        500,
        "AUTH_CONFIG_INVALID",
        "Configuración de sesiones no disponible.",
        false,
      );
    }

    let state = c.req.query("state");
    let code = c.req.query("code");

    if (c.req.method === "POST") {
      const contentType = c.req.header("Content-Type") ?? "";
      if (contentType.includes("application/json")) {
        try {
          const parsed: unknown = await c.req.json();
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const st: unknown = Reflect.get(parsed, "state");
            const cd: unknown = Reflect.get(parsed, "code");
            if (typeof st === "string") state = st;
            if (typeof cd === "string") code = cd;
          }
        } catch {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "Callback JSON inválido.", false);
        }
      } else {
        try {
          const form = await c.req.parseBody();
          if (typeof form.state === "string") state = form.state;
          if (typeof form.code === "string") code = form.code;
        } catch {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "Callback form_post inválido.", false);
        }
      }
    }

    const completed = await completeOAuthCallback({
      store: service.store,
      adapter: service.oauthAdapter,
      authSecret: sessionCfg.authSecret,
      provider,
      state,
      code,
      cookieHeader: c.req.header("Cookie") ?? null,
      environment: cfg.environment,
      baseUrl: cfg.baseUrl,
      cookieDomain: cfg.cookieDomain,
      ipAddress: extractClientIp(c.req.raw, cfg.environment),
      requestId: c.get("requestId"),
      nowMs: service.nowMs(),
    });

    if (!completed.ok) {
      c.header("Set-Cookie", completed.clearStateCookieHeader);
      return authErrorResponse(c, completed.status, completed.code, completed.message, false);
    }

    const syncedOAuthUser = await service.syncVerifiedUserToPg({
      env: c.env,
      user: completed.user,
      providerId: completed.provider,
      providerAccountId: completed.providerAccountId,
      ...(completed.user.emailVerified && completed.user.email
        ? { reconcileGuestEmail: completed.user.email }
        : {}),
    });

    const issued = await issueSignedSession({
      store: service.store,
      config: sessionCfg,
      user: syncedOAuthUser.user,
      authMethod: completed.provider,
      emailVerifiedAtAuth: syncedOAuthUser.user.emailVerified,
      stepUpVerified: false,
      ipAddress: extractClientIp(c.req.raw, cfg.environment),
      userAgent: c.req.header("User-Agent") ?? null,
      nowMs: service.nowMs(),
    });
    await service.persistSessionToPg({ env: c.env, session: issued.session });

    c.header("Set-Cookie", completed.clearStateCookieHeader);
    c.header("Set-Cookie", issued.setCookieHeader, { append: true });
    c.header("Cache-Control", "private, no-store");

    const acceptHeader = (c.req.header("Accept") ?? "").toLowerCase();
    const wantsJson =
      acceptHeader.includes("application/json") && !acceptHeader.includes("text/html");

    if (wantsJson) {
      return c.json(
        {
          authenticated: true,
          provider: completed.provider,
          redirectTo: completed.redirectTo,
          user: toPublicUserDto(syncedOAuthUser.user),
          reconciledOrdersCount: Math.max(completed.reconciledOrdersCount, syncedOAuthUser.movedOrders),
          reconciledTicketsCount: Math.max(completed.reconciledTicketsCount, syncedOAuthUser.movedTickets),
        },
        200,
      );
    }

    const safePath =
      completed.redirectTo.startsWith("/") && !completed.redirectTo.startsWith("//")
        ? completed.redirectTo
        : "/mis-boletos";
    return c.redirect(`${cfg.storefrontOrigin}${safePath}`, 302);
  };

  router.get("/oauth/:provider/callback", handleOAuthCallback);
  router.post("/oauth/:provider/callback", handleOAuthCallback);

  // 11. Reconciliación explícita de Guest Shadow User (exige sesión + correo verificado; 403 si no verificado)
  router.post("/reconcile-guest", async (c) => {
    const cfg = service.resolveConfig(c.env);
    const csrf = validateCsrfOrigin(c.req.raw, cfg.environment, cfg.extraAllowedOrigins);
    if (!csrf.ok) {
      return authErrorResponse(
        c,
        403,
        "CSRF_ORIGIN_FORBIDDEN",
        "Origen no autorizado para reconciliar compras de invitado.",
        false,
      );
    }

    const auth = await service.authenticateRequest(c.req.raw, c.env);
    if (!auth.authenticated) {
      return authErrorResponse(
        c,
        401,
        "AUTH_REQUIRED",
        "Inicia sesión con un correo verificado para vincular tus compras.",
        false,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const body = parseStrictJsonObject(rawBody, RECONCILE_GUEST_KEYS);
    if (!body || typeof body.guestEmail !== "string") {
      return authErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Debes especificar guestEmail para reconciliar.",
        false,
      );
    }
    if (body.emailVerified !== undefined && typeof body.emailVerified !== "boolean") {
      return authErrorResponse(c, 400, "VALIDATION_ERROR", "Bandera emailVerified inválida.", false);
    }

    // Jamás confiar únicamente en un boolean del cliente: exigir BOTH sesión verificada Y usuario verificado en servidor
    const clientFlag = body.emailVerified ?? auth.user.emailVerified;
    const proofEmailVerified =
      clientFlag === true && auth.user.emailVerified === true && auth.session.emailVerifiedAtAuth === true;

    const result = reconcileGuestShadowForSession({
      store: service.store,
      targetUser: auth.user,
      sessionEmailVerifiedAtAuth: auth.session.emailVerifiedAtAuth,
      guestEmail: body.guestEmail,
      proofEmailVerified,
      ipAddress: extractClientIp(c.req.raw, cfg.environment),
      requestId: c.get("requestId"),
      nowMs: service.nowMs(),
    });

    if (!result.ok) {
      return authErrorResponse(c, result.status, result.code, result.message, false);
    }

    const pgReconciled = await service.reconcileShadowGuestInPg({
      env: c.env,
      email: body.guestEmail,
      verifiedUserId: auth.user.id,
    });

    return c.json(
      {
        reconciled: true,
        reconciledOrdersCount: Math.max(result.reconciledOrdersCount, pgReconciled?.movedOrders ?? 0),
        reconciledTicketsCount: Math.max(result.reconciledTicketsCount, pgReconciled?.movedTickets ?? 0),
      },
      200,
    );
  });

  return router;
}
