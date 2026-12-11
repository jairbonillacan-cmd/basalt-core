/**
 * F1-003 (🔴 Tier Rojo) — Sesiones firmadas HMAC-SHA256, cookies seguras y protección CSRF por Origin.
 * - Cookie siempre emitida con `HttpOnly; Secure; SameSite=Lax; Path=/` (+ `Domain=.eventos.now` en prod).
 * - Token firmado `v1.<sessionId>.<secretB64Url>.<hmacB64Url>` + hash SHA-256 almacenado en servidor
 *   para revocación instantánea (ADR-006 Guardrail #3).
 * - Validación estricta de `Origin` contra allowlist exacta (previene CSRF y bypass por prefijo/subdominio).
 */

import { generateUuidV7, isValidUuid } from "@eventos/ticketing-domain";
import {
  hmacSha256Base64Url,
  randomBase64Url,
  sha256Base64Url,
  timingSafeEqualString,
} from "./crypto";
import type { AuthStore } from "./store";
import type { AuthMethod, AuthSessionRecord, AuthUser } from "./types";

export const SESSION_COOKIE_NAME = "ev_session";
export const OAUTH_STATE_COOKIE_NAME = "ev_oauth_state";
export const DEFAULT_SESSION_TTL_SECONDS = 60 * 60 * 24 * 14; // 14 días

const ALLOWED_PROD_ORIGINS = new Set<string>([
  "https://eventos.now",
  "https://studio.eventos.now",
  "https://api.eventos.now",
]);

const ALLOWED_STAGING_ORIGINS = new Set<string>([
  "https://staging.eventos.now",
  "https://studio-staging.eventos.now",
  "https://api-staging.eventos.now",
]);

const LOCAL_DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

export interface SessionConfig {
  readonly authSecret: string;
  readonly environment: string;
  readonly cookieDomain?: string | undefined;
  readonly sessionTtlSeconds: number;
  readonly extraAllowedOrigins?: readonly string[] | undefined;
}

export function isAllowedOrigin(
  origin: string | null | undefined,
  environment: string,
  extraAllowedOrigins?: readonly string[],
): boolean {
  if (!origin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  // Exigir coincidencia exacta del origen serializado (sin path, query ni credenciales)
  if (parsed.origin !== origin) return false;
  if (ALLOWED_PROD_ORIGINS.has(origin)) return true;
  if (environment === "staging" && ALLOWED_STAGING_ORIGINS.has(origin)) return true;
  if (extraAllowedOrigins?.includes(origin)) return true;

  // Fuera de development/test jamás aceptar localhost ni 127.0.0.1 (fail-closed en prod/staging/preview)
  if (environment !== "development" && environment !== "test") {
    return false;
  }
  return LOCAL_DEV_ORIGIN_RE.test(origin);
}

/**
 * Valida la cabecera `Origin` en solicitudes mutantes (POST/PUT/PATCH/DELETE) contra CSRF.
 * Si falta `Origin`, rechaza fail-closed (403 CSRF_ORIGIN_FORBIDDEN).
 */
export function validateCsrfOrigin(
  request: Request,
  environment: string,
  extraAllowedOrigins?: readonly string[],
): { readonly ok: true; readonly origin: string } | { readonly ok: false; readonly reason: string } {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return { ok: true, origin: "" };
  }

  const origin = request.headers.get("Origin");
  if (!origin) {
    return { ok: false, reason: "missing_origin" };
  }
  if (!isAllowedOrigin(origin, environment, extraAllowedOrigins)) {
    return { ok: false, reason: "disallowed_origin" };
  }
  return { ok: true, origin };
}

export function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;

  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    const rawValue = part.slice(eqIdx + 1).trim();
    if (!name) continue;
    if (!map.has(name)) {
      map.set(name, rawValue);
    }
  }
  return map;
}

export function buildSetCookieHeader(input: {
  readonly name: string;
  readonly value: string;
  readonly maxAgeSeconds: number;
  readonly cookieDomain?: string | undefined;
  readonly path?: string | undefined;
  readonly sameSite?: "Lax" | "None" | undefined;
}): string {
  const sameSite = input.sameSite ?? "Lax";
  const parts: string[] = [
    `${input.name}=${input.value}`,
    `Path=${input.path ?? "/"}`,
    `Max-Age=${Math.max(0, Math.floor(input.maxAgeSeconds))}`,
    "HttpOnly",
    "Secure",
    `SameSite=${sameSite}`,
  ];
  if (input.maxAgeSeconds <= 0) {
    parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  }
  if (input.cookieDomain) {
    parts.push(`Domain=${input.cookieDomain}`);
  }
  return parts.join("; ");
}

export function resolveCookieDomain(environment: string, explicitDomain?: string): string | undefined {
  if (explicitDomain) return explicitDomain;
  // MEDIUM-2: Only production scopes cookies to .eventos.now; staging/dev/test stay strictly host-only
  return environment === "production" ? ".eventos.now" : undefined;
}

async function signSessionToken(
  authSecret: string,
  sessionId: string,
  tokenSecret: string,
): Promise<string> {
  const body = `v1.${sessionId}.${tokenSecret}`;
  const mac = await hmacSha256Base64Url(authSecret, `session:${body}`);
  return `${body}.${mac}`;
}

export async function verifySessionTokenSignature(
  authSecret: string,
  rawToken: string,
): Promise<{ readonly valid: true; readonly sessionId: string } | { readonly valid: false }> {
  const parts = rawToken.split(".");
  if (parts.length !== 4) return { valid: false };
  const [version, sessionId, tokenSecret, providedMac] = parts;
  if (
    version !== "v1" ||
    !sessionId ||
    !tokenSecret ||
    !providedMac ||
    !isValidUuid(sessionId) ||
    tokenSecret.length < 32
  ) {
    return { valid: false };
  }

  const expectedMac = await hmacSha256Base64Url(
    authSecret,
    `session:v1.${sessionId}.${tokenSecret}`,
  );
  const ok = await timingSafeEqualString(providedMac, expectedMac);
  return ok ? { valid: true, sessionId } : { valid: false };
}

export async function issueSignedSession(input: {
  readonly store: AuthStore;
  readonly config: SessionConfig;
  readonly user: AuthUser;
  readonly authMethod: AuthMethod;
  readonly emailVerifiedAtAuth: boolean;
  readonly stepUpVerified: boolean;
  readonly ipAddress?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
  readonly nowMs?: number | undefined;
}): Promise<{
  readonly session: AuthSessionRecord;
  readonly rawToken: string;
  readonly setCookieHeader: string;
}> {
  const nowMs = input.nowMs ?? Date.now();
  const sessionId = generateUuidV7(nowMs);
  const tokenSecret = randomBase64Url(32);
  const rawToken = await signSessionToken(input.config.authSecret, sessionId, tokenSecret);
  const tokenHash = await sha256Base64Url(rawToken);

  const session = input.store.createSession({
    id: sessionId,
    userId: input.user.id,
    tokenHash,
    authMethod: input.authMethod,
    emailVerifiedAtAuth: input.emailVerifiedAtAuth,
    stepUpAt: input.stepUpVerified ? new Date(nowMs).toISOString() : null,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    expiresAt: new Date(nowMs + input.config.sessionTtlSeconds * 1000).toISOString(),
    revokedAt: null,
    createdAt: new Date(nowMs).toISOString(),
  });

  const cookieDomain = resolveCookieDomain(input.config.environment, input.config.cookieDomain);
  const setCookieHeader = buildSetCookieHeader({
    name: SESSION_COOKIE_NAME,
    value: rawToken,
    maxAgeSeconds: input.config.sessionTtlSeconds,
    ...(cookieDomain ? { cookieDomain } : {}),
  });

  return { session, rawToken, setCookieHeader };
}

export async function authenticateSessionCookie(input: {
  readonly request: Request;
  readonly store: AuthStore;
  readonly authSecret: string;
  readonly nowMs?: number | undefined;
}): Promise<
  | { readonly authenticated: true; readonly session: AuthSessionRecord; readonly user: AuthUser }
  | { readonly authenticated: false }
> {
  const cookies = parseCookieHeader(input.request.headers.get("Cookie"));
  const rawToken = cookies.get(SESSION_COOKIE_NAME);
  if (!rawToken) return { authenticated: false };

  const sig = await verifySessionTokenSignature(input.authSecret, rawToken);
  if (!sig.valid) return { authenticated: false };

  const tokenHash = await sha256Base64Url(rawToken);
  const session = input.store.getSessionByTokenHash(tokenHash);
  if (!session || session.id !== sig.sessionId) return { authenticated: false };

  const nowMs = input.nowMs ?? Date.now();
  if (session.revokedAt !== null) return { authenticated: false };
  if (Date.parse(session.expiresAt) <= nowMs) return { authenticated: false };

  const user = input.store.getUserById(session.userId);
  if (!user) return { authenticated: false };

  return { authenticated: true, session, user };
}

export function buildClearSessionCookieHeader(config: SessionConfig): string {
  const cookieDomain = resolveCookieDomain(config.environment, config.cookieDomain);
  return buildSetCookieHeader({
    name: SESSION_COOKIE_NAME,
    value: "",
    maxAgeSeconds: 0,
    ...(cookieDomain ? { cookieDomain } : {}),
  });
}

/**
 * Extrae la IP real del cliente.
 * En `production` confía EXCLUSIVAMENTE en `CF-Connecting-IP` inyectado por Cloudflare Edge
 * (jamás cae a `X-Forwarded-For` falsificable por el cliente -> previene bypass de rate-limit).
 */
export function extractClientIp(request: Request, environment: string): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  if (environment !== "development" && environment !== "test") {
    return "unknown";
  }
  const xff = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  if (xff) return xff;
  return "127.0.0.1";
}
