/**
 * F1-003 (🔴 Tier Rojo) — Email OTP de código único con Turnstile Fail-Closed y Rate Limiting (ADR-006 / ADR-010).
 *
 * Controles de seguridad:
 * - Turnstile fail-closed (`action="auth_otp"`) obligatorio antes de emitir OTP.
 * - Rate-limit dual por email (3 códigos / 15 min) e IP (10 solicitudes / 15 min) -> `429 RATE_LIMITED`.
 * - OTP de 6 dígitos generado por rejection-sampling sobre `crypto.getRandomValues` (cero `Math.random()`).
 * - Solo se guarda el MAC HMAC-SHA256 ligado a `challengeId + email`; comparación en tiempo constante.
 * - Expiración estricta `<= 10m`, consumo atómico de un solo uso y tope de 5 intentos fallidos.
 * - Mensajes genéricos anti-enumeración; el código OTP JAMÁS se incluye en respuestas HTTP ni en logs.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain";
import {
  emitSafeAuditLog,
  generateNumericOtp,
  hmacSha256Base64Url,
  sha256Base64Url,
  timingSafeEqualString,
} from "./crypto";
import { authenticateAndReconcileEmailIdentity } from "./reconciliation";
import type { AuthStore } from "./store";
import type { TurnstileVerifier } from "./turnstile";
import { isValidEmail, normalizeEmail, type AuthUser } from "./types";

const MAX_OTP_TTL_MS = 10 * 60 * 1000; // 10 minutos máximo absoluto
const DEFAULT_OTP_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutos (security-and-compliance.md T9)
const DEFAULT_OTP_MAX_REQUESTS_PER_EMAIL = 3;
const DEFAULT_OTP_MAX_REQUESTS_PER_IP = 10;
const DEFAULT_OTP_MAX_VERIFY_ATTEMPTS = 5;
const DEFAULT_OTP_VERIFY_IP_LIMIT = 20;

const OTP_SIX_DIGITS_RE = /^\d{6}$/;

export interface OtpDeliveryPayload {
  readonly email: string;
  readonly code: string;
  readonly expiresInSeconds: number;
  readonly originBoundLine: string;
}

export interface OtpDeliveryAdapter {
  sendEmailOtp(payload: OtpDeliveryPayload): Promise<void>;
}

export interface OtpPolicyConfig {
  readonly otpTtlMs?: number | undefined;
  readonly rateWindowMs?: number | undefined;
  readonly maxRequestsPerEmail?: number | undefined;
  readonly maxRequestsPerIp?: number | undefined;
  readonly maxVerifyAttempts?: number | undefined;
  readonly originDomain?: string | undefined;
}

export type RequestOtpResult =
  | {
      readonly ok: true;
      readonly expiresInSeconds: number;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 429 | 503;
      readonly code:
        | "VALIDATION_ERROR"
        | "TURNSTILE_VERIFICATION_FAILED"
        | "RATE_LIMITED"
        | "OTP_DELIVERY_UNAVAILABLE";
      readonly message: string;
      readonly retryable: boolean;
      readonly retryAfterSeconds?: number | undefined;
    };

export type VerifyOtpResult =
  | {
      readonly ok: true;
      readonly user: AuthUser;
      readonly reconciledOrdersCount: number;
      readonly reconciledTicketsCount: number;
      readonly promotedFromShadow: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 429;
      readonly code:
        | "VALIDATION_ERROR"
        | "INVALID_OR_EXPIRED_OTP"
        | "RATE_LIMITED"
        | "UNVERIFIED_EMAIL_MERGE_FORBIDDEN";
      readonly message: string;
      readonly retryable: boolean;
      readonly retryAfterSeconds?: number | undefined;
    };

export async function requestEmailOtp(input: {
  readonly store: AuthStore;
  readonly turnstile: TurnstileVerifier;
  readonly delivery: OtpDeliveryAdapter;
  readonly authSecret: string;
  readonly email: string;
  readonly turnstileToken: string | null | undefined;
  readonly remoteIp: string;
  readonly environment: string;
  readonly allowedHostnamesRaw: string;
  readonly turnstileSecret: string | undefined;
  readonly requestId?: string | undefined;
  readonly policy?: OtpPolicyConfig | undefined;
  readonly nowMs?: number | undefined;
}): Promise<RequestOtpResult> {
  const nowMs = input.nowMs ?? Date.now();
  if (!isValidEmail(input.email)) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Ingresa un correo electrónico válido.",
      retryable: false,
    };
  }

  // 1. Validación Turnstile fail-closed (action = "auth_otp")
  const turnstileResult = await input.turnstile.verify({
    token: input.turnstileToken,
    expectedAction: "auth_otp",
    remoteIp: input.remoteIp,
    environment: input.environment,
    allowedHostnamesRaw: input.allowedHostnamesRaw,
    secret: input.turnstileSecret,
    requestId: input.requestId,
    nowMs,
  });
  if (!turnstileResult.ok) {
    return {
      ok: false,
      status: 403,
      code: "TURNSTILE_VERIFICATION_FAILED",
      message: "No fue posible validar la verificación de seguridad. Intenta nuevamente.",
      retryable: true,
    };
  }

  const normalizedEmail = normalizeEmail(input.email);
  const windowMs = input.policy?.rateWindowMs ?? DEFAULT_OTP_RATE_WINDOW_MS;
  const emailLimit = input.policy?.maxRequestsPerEmail ?? DEFAULT_OTP_MAX_REQUESTS_PER_EMAIL;
  const ipLimit = input.policy?.maxRequestsPerIp ?? DEFAULT_OTP_MAX_REQUESTS_PER_IP;

  // 2. Rate limiting por email + IP (buckets hasheados para no almacenar PII en claves)
  const [emailBucketHash, ipBucketHash] = await Promise.all([
    sha256Base64Url(`otp-req-email:${normalizedEmail}`),
    sha256Base64Url(`otp-req-ip:${input.remoteIp}`),
  ]);

  const ipSlot = input.store.consumeRateLimitSlot(`otp:req:ip:${ipBucketHash}`, ipLimit, windowMs, nowMs);
  if (!ipSlot.allowed) {
    emitSafeAuditLog({
      event: "otp.request.rate_limited",
      outcome: "deny",
      code: "RATE_LIMITED",
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
    });
    return {
      ok: false,
      status: 429,
      code: "RATE_LIMITED",
      message: "Has solicitado demasiados códigos. Espera unos minutos antes de intentar de nuevo.",
      retryable: true,
      retryAfterSeconds: ipSlot.retryAfterSeconds,
    };
  }

  const emailSlot = input.store.consumeRateLimitSlot(
    `otp:req:email:${emailBucketHash}`,
    emailLimit,
    windowMs,
    nowMs,
  );
  if (!emailSlot.allowed) {
    emitSafeAuditLog({
      event: "otp.request.rate_limited",
      outcome: "deny",
      code: "RATE_LIMITED",
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
    });
    return {
      ok: false,
      status: 429,
      code: "RATE_LIMITED",
      message: "Has solicitado demasiados códigos. Espera unos minutos antes de intentar de nuevo.",
      retryable: true,
      retryAfterSeconds: emailSlot.retryAfterSeconds,
    };
  }

  // 3. Emitir OTP CSPRNG de 6 dígitos con expiración estrictamente <= 10 min
  const ttlMs = Math.min(Math.max(60_000, input.policy?.otpTtlMs ?? MAX_OTP_TTL_MS), MAX_OTP_TTL_MS);
  const challengeId = generateUuidV7(nowMs);
  const code = generateNumericOtp(6);
  const codeMacB64Url = await hmacSha256Base64Url(
    input.authSecret,
    `email_otp:${challengeId}:${normalizedEmail}:${code}`,
  );

  input.store.saveOtpChallenge({
    id: challengeId,
    email: normalizedEmail,
    codeMacB64Url,
    attempts: 0,
    maxAttempts: input.policy?.maxVerifyAttempts ?? DEFAULT_OTP_MAX_VERIFY_ATTEMPTS,
    expiresAtMs: nowMs + ttlMs,
    consumedAtMs: null,
    createdAtMs: nowMs,
  });

  const originDomain = input.policy?.originDomain ?? "eventos.now";
  try {
    await input.delivery.sendEmailOtp({
      email: normalizedEmail,
      code,
      expiresInSeconds: Math.floor(ttlMs / 1000),
      originBoundLine: `@${originDomain} #${code}`,
    });
  } catch {
    // Invalidar desafío no entregado para evitar retos huérfanos en memoria
    input.store.consumeOtpChallengeAtomically(challengeId, nowMs);
    emitSafeAuditLog({
      event: "otp.delivery.failed",
      outcome: "deny",
      code: "OTP_DELIVERY_UNAVAILABLE",
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
    });
    return {
      ok: false,
      status: 503,
      code: "OTP_DELIVERY_UNAVAILABLE",
      message: "No fue posible enviar el código de verificación en este momento. Intenta de nuevo.",
      retryable: true,
    };
  }

  emitSafeAuditLog({
    event: "otp.request.issued",
    outcome: "allow",
    requestId: input.requestId,
    timestamp: new Date(nowMs).toISOString(),
  });

  // Respuesta genérica anti-enumeración; JAMÁS exponer `code` en la respuesta HTTP
  return {
    ok: true,
    expiresInSeconds: Math.floor(ttlMs / 1000),
    message: "Si el correo es válido, enviamos un código de verificación de 6 dígitos.",
  };
}

export async function verifyEmailOtp(input: {
  readonly store: AuthStore;
  readonly authSecret: string;
  readonly email: string;
  readonly code: string;
  readonly remoteIp: string;
  readonly requestId?: string | undefined;
  readonly policy?: OtpPolicyConfig | undefined;
  readonly nowMs?: number | undefined;
}): Promise<VerifyOtpResult> {
  const nowMs = input.nowMs ?? Date.now();
  const cleanCode = input.code.trim();

  if (!isValidEmail(input.email) || !OTP_SIX_DIGITS_RE.test(cleanCode)) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Ingresa un correo válido y un código numérico de 6 dígitos.",
      retryable: false,
    };
  }

  const normalizedEmail = normalizeEmail(input.email);
  const windowMs = input.policy?.rateWindowMs ?? DEFAULT_OTP_RATE_WINDOW_MS;
  const ipBucketHash = await sha256Base64Url(`otp-ver-ip:${input.remoteIp}`);
  const ipSlot = input.store.consumeRateLimitSlot(
    `otp:ver:ip:${ipBucketHash}`,
    DEFAULT_OTP_VERIFY_IP_LIMIT,
    windowMs,
    nowMs,
  );
  if (!ipSlot.allowed) {
    return {
      ok: false,
      status: 429,
      code: "RATE_LIMITED",
      message: "Demasiados intentos de verificación. Espera unos minutos e intenta de nuevo.",
      retryable: true,
      retryAfterSeconds: ipSlot.retryAfterSeconds,
    };
  }

  const record = input.store.getActiveOtpChallengeByEmail(normalizedEmail);
  if (!record || record.consumedAtMs !== null || nowMs > record.expiresAtMs) {
    return {
      ok: false,
      status: 401,
      code: "INVALID_OR_EXPIRED_OTP",
      message: "El código es inválido o ha expirado. Solicita uno nuevo.",
      retryable: false,
    };
  }

  // Reserva atómica ANTES de cualquier `await` criptográfico: elimina TOCTOU en ráfagas concurrentes
  const reserved = input.store.reserveOtpAttemptAtomically(record.id, nowMs);
  if (!reserved.ok) {
    if (reserved.reason === "max_attempts_reached") {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        message: "Excediste el límite de intentos para este código. Solicita uno nuevo.",
        retryable: true,
        retryAfterSeconds: Math.max(1, Math.ceil((reserved.expiresAtMs - nowMs) / 1000)),
      };
    }
    return {
      ok: false,
      status: 401,
      code: "INVALID_OR_EXPIRED_OTP",
      message: "El código es inválido o ha expirado. Solicita uno nuevo.",
      retryable: false,
    };
  }

  const candidateMac = await hmacSha256Base64Url(
    input.authSecret,
    `email_otp:${record.id}:${normalizedEmail}:${cleanCode}`,
  );
  const matched = await timingSafeEqualString(candidateMac, record.codeMacB64Url);

  if (!matched) {
    const attempts = reserved.attempts;
    emitSafeAuditLog({
      event: "otp.verify.mismatch",
      outcome: "deny",
      code: attempts >= reserved.maxAttempts ? "RATE_LIMITED" : "INVALID_OR_EXPIRED_OTP",
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
    });

    if (attempts >= reserved.maxAttempts) {
      // Invalidar desafío tras alcanzar el tope de intentos fallidos
      input.store.consumeOtpChallengeAtomically(record.id, nowMs);
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        message: "Excediste el límite de intentos para este código. Solicita uno nuevo.",
        retryable: true,
        retryAfterSeconds: Math.max(1, Math.ceil((record.expiresAtMs - nowMs) / 1000)),
      };
    }

    return {
      ok: false,
      status: 401,
      code: "INVALID_OR_EXPIRED_OTP",
      message: "El código es inválido o ha expirado. Solicita uno nuevo.",
      retryable: false,
    };
  }

  // Consumo atómico de un solo uso (bloquea condiciones de carrera con mismo OTP)
  const consumed = input.store.consumeOtpChallengeAtomically(record.id, nowMs);
  if (!consumed) {
    return {
      ok: false,
      status: 401,
      code: "INVALID_OR_EXPIRED_OTP",
      message: "El código es inválido o ha expirado. Solicita uno nuevo.",
      retryable: false,
    };
  }

  // Email verificado criptográficamente -> reconciliación Guest Shadow automática
  const reconciled = authenticateAndReconcileEmailIdentity({
    store: input.store,
    email: normalizedEmail,
    emailVerified: true,
    providerId: "email_otp",
    providerAccountId: normalizedEmail,
    ipAddress: input.remoteIp,
    requestId: input.requestId,
    nowMs,
  });

  if (!reconciled.ok) {
    return {
      ok: false,
      status: 403,
      code: "UNVERIFIED_EMAIL_MERGE_FORBIDDEN",
      message: reconciled.message,
      retryable: false,
    };
  }

  emitSafeAuditLog({
    event: "otp.verify.success",
    outcome: "allow",
    userId: reconciled.user.id,
    provider: "email_otp",
    requestId: input.requestId,
    timestamp: new Date(nowMs).toISOString(),
  });

  return {
    ok: true,
    user: reconciled.user,
    reconciledOrdersCount: reconciled.reconciledOrdersCount,
    reconciledTicketsCount: reconciled.reconciledTicketsCount,
    promotedFromShadow: reconciled.promotedFromShadow,
  };
}
