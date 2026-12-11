/**
 * F1-003 (🔴 Tier Rojo) — Proveedores OAuth Apple Sign-In y Google OAuth con PKCE (S256) y protección CSRF State.
 * - State CSPRNG + cookie `ev_oauth_state` firmada HMAC-SHA256 (`HttpOnly; Secure; SameSite=Lax`) para impedir Login CSRF.
 * - PKCE S256 (`code_verifier` 32 bytes CSPRNG -> `code_challenge = SHA-256`).
 * - Prevención estricta de Open Redirect (`redirectTo` solo rutas relativas `/...`, nunca `//` ni esquemas).
 * - Guest Shadow Reconciliation segura: rechaza `403 UNVERIFIED_EMAIL_MERGE_FORBIDDEN` si `emailVerified !== true`.
 */

import {
  emitSafeAuditLog,
  hmacSha256Base64Url,
  randomBase64Url,
  sha256Base64Url,
  timingSafeEqualString,
} from "./crypto";
import { authenticateAndReconcileEmailIdentity } from "./reconciliation";
import {
  OAUTH_STATE_COOKIE_NAME,
  buildSetCookieHeader,
  parseCookieHeader,
  resolveCookieDomain,
} from "./session";
import type { AuthStore } from "./store";
import type { AuthUser, OAuthProvider } from "./types";

const OAUTH_TX_TTL_MS = 10 * 60 * 1000; // 10 minutos

export interface OAuthVerifiedProfile {
  readonly provider: OAuthProvider;
  readonly providerAccountId: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly fullName?: string | undefined;
  readonly avatarUrl?: string | null | undefined;
  readonly nonce?: string | undefined;
}

interface OAuthExchangeInput {
  readonly provider: OAuthProvider;
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly expectedNonce: string;
}

export interface OAuthProviderAdapter {
  exchangeAuthorizationCode(input: OAuthExchangeInput): Promise<OAuthVerifiedProfile | null>;
}

export interface OAuthClientConfig {
  readonly baseUrl: string;
  readonly googleClientId?: string | undefined;
  readonly appleClientId?: string | undefined;
}

export function sanitizeRedirectPath(raw: string | null | undefined): string {
  if (!raw) return "/tickets";
  const trimmed = raw.trim();
  // Rechazar URLs absolutas, protocol-relative (`//evil.com`), backslashes o caracteres de control
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\r\n\t]/.test(trimmed)
  ) {
    return "/tickets";
  }
  return trimmed;
}

async function signOAuthStateCookieValue(authSecret: string, state: string): Promise<string> {
  const mac = await hmacSha256Base64Url(authSecret, `oauth_state:${state}`);
  return `${state}.${mac}`;
}

async function verifyOAuthStateCookieValue(
  authSecret: string,
  cookieValue: string | undefined,
  expectedState: string,
): Promise<boolean> {
  if (!cookieValue) return false;
  const dotIdx = cookieValue.indexOf(".");
  if (dotIdx <= 0) return false;
  const cookieState = cookieValue.slice(0, dotIdx);
  const providedMac = cookieValue.slice(dotIdx + 1);
  if (!providedMac) return false;

  const expectedMac = await hmacSha256Base64Url(authSecret, `oauth_state:${expectedState}`);
  const [stateOk, macOk] = await Promise.all([
    timingSafeEqualString(cookieState, expectedState),
    timingSafeEqualString(providedMac, expectedMac),
  ]);
  return stateOk && macOk;
}

export async function startOAuthAuthorization(input: {
  readonly store: AuthStore;
  readonly authSecret: string;
  readonly provider: OAuthProvider;
  readonly environment: string;
  readonly config: OAuthClientConfig;
  readonly redirectTo?: string | null | undefined;
  readonly cookieDomain?: string | undefined;
  readonly nowMs?: number | undefined;
}): Promise<{
  readonly authorizationUrl: string;
  readonly state: string;
  readonly setCookieHeader: string;
  readonly redirectTo: string;
}> {
  const nowMs = input.nowMs ?? Date.now();
  const state = randomBase64Url(32);
  const nonce = randomBase64Url(32);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const safeRedirectTo = sanitizeRedirectPath(input.redirectTo);

  input.store.saveOAuthTransaction({
    state,
    provider: input.provider,
    nonce,
    codeVerifier,
    redirectTo: safeRedirectTo,
    expiresAtMs: nowMs + OAUTH_TX_TTL_MS,
    consumedAtMs: null,
  });

  const callbackUri = `${input.config.baseUrl.replace(/\/$/, "")}/api/v1/auth/oauth/${input.provider}/callback`;
  let authorizationUrl: string;

  if (input.provider === "google") {
    const params = new URLSearchParams({
      client_id: input.config.googleClientId ?? "eventos-now-google-client",
      redirect_uri: callbackUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      prompt: "select_account",
    });
    authorizationUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  } else {
    const params = new URLSearchParams({
      client_id: input.config.appleClientId ?? "now.eventos.web",
      redirect_uri: callbackUri,
      response_type: "code",
      response_mode: "form_post",
      scope: "name email",
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    authorizationUrl = `https://appleid.apple.com/auth/authorize?${params.toString()}`;
  }

  const cookieValue = await signOAuthStateCookieValue(input.authSecret, state);
  const cookieDomain = resolveCookieDomain(input.environment, input.cookieDomain);
  // Apple usa `response_mode=form_post` (POST cross-site desde appleid.apple.com) -> requiere SameSite=None; Secure
  // exclusivamente para la cookie efímera de estado OAuth (ev_session se mantiene estrictamente en SameSite=Lax).
  const stateSameSite = input.provider === "apple" ? "None" : "Lax";
  const setCookieHeader = buildSetCookieHeader({
    name: OAUTH_STATE_COOKIE_NAME,
    value: cookieValue,
    maxAgeSeconds: Math.floor(OAUTH_TX_TTL_MS / 1000),
    sameSite: stateSameSite,
    ...(cookieDomain ? { cookieDomain } : {}),
  });

  return {
    authorizationUrl,
    state,
    setCookieHeader,
    redirectTo: safeRedirectTo,
  };
}

export type CompleteOAuthResult =
  | {
      readonly ok: true;
      readonly user: AuthUser;
      readonly provider: OAuthProvider;
      readonly providerAccountId: string;
      readonly redirectTo: string;
      readonly reconciledOrdersCount: number;
      readonly reconciledTicketsCount: number;
      readonly clearStateCookieHeader: string;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403;
      readonly code: string;
      readonly message: string;
      readonly clearStateCookieHeader: string;
    };

export async function completeOAuthCallback(input: {
  readonly store: AuthStore;
  readonly adapter: OAuthProviderAdapter;
  readonly authSecret: string;
  readonly provider: OAuthProvider;
  readonly state: string | null | undefined;
  readonly code: string | null | undefined;
  readonly cookieHeader: string | null;
  readonly environment: string;
  readonly baseUrl: string;
  readonly cookieDomain?: string | undefined;
  readonly ipAddress?: string | null | undefined;
  readonly requestId?: string | undefined;
  readonly nowMs?: number | undefined;
}): Promise<CompleteOAuthResult> {
  const nowMs = input.nowMs ?? Date.now();
  const cookieDomain = resolveCookieDomain(input.environment, input.cookieDomain);
  const stateSameSite = input.provider === "apple" ? "None" : "Lax";
  const clearStateCookieHeader = buildSetCookieHeader({
    name: OAUTH_STATE_COOKIE_NAME,
    value: "",
    maxAgeSeconds: 0,
    sameSite: stateSameSite,
    ...(cookieDomain ? { cookieDomain } : {}),
  });

  const rawState = input.state?.trim();
  const rawCode = input.code?.trim();
  if (!rawState || !rawCode) {
    return {
      ok: false,
      status: 400,
      code: "OAUTH_CALLBACK_INVALID",
      message: "Faltan parámetros requeridos en el callback de autenticación.",
      clearStateCookieHeader,
    };
  }

  // 1. Verificar binding criptográfico CSRF entre `state` y cookie `ev_oauth_state`
  const cookies = parseCookieHeader(input.cookieHeader);
  const stateCookieValid = await verifyOAuthStateCookieValue(
    input.authSecret,
    cookies.get(OAUTH_STATE_COOKIE_NAME),
    rawState,
  );
  if (!stateCookieValid) {
    emitSafeAuditLog({
      event: "oauth.callback.csrf_state_mismatch",
      outcome: "deny",
      code: "OAUTH_STATE_INVALID",
      provider: input.provider,
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
    });
    return {
      ok: false,
      status: 403,
      code: "OAUTH_STATE_INVALID",
      message: "Estado OAuth inválido o posible intento de CSRF.",
      clearStateCookieHeader,
    };
  }

  // 2. Consumo atómico single-use de la transacción OAuth
  const tx = input.store.consumeOAuthTransactionAtomically(rawState, nowMs);
  if (!tx || tx.provider !== input.provider) {
    return {
      ok: false,
      status: 400,
      code: "OAUTH_STATE_INVALID",
      message: "La solicitud de inicio de sesión expiró o ya fue utilizada.",
      clearStateCookieHeader,
    };
  }

  // 3. Intercambiar authorization code + PKCE code_verifier
  const callbackUri = `${input.baseUrl.replace(/\/$/, "")}/api/v1/auth/oauth/${input.provider}/callback`;
  let profile: OAuthVerifiedProfile | null;
  try {
    profile = await input.adapter.exchangeAuthorizationCode({
      provider: input.provider,
      code: rawCode,
      codeVerifier: tx.codeVerifier,
      redirectUri: callbackUri,
      expectedNonce: tx.nonce,
    });
  } catch {
    profile = null;
  }

  if (!profile || profile.provider !== input.provider || !profile.providerAccountId) {
    return {
      ok: false,
      status: 401,
      code: "OAUTH_EXCHANGE_FAILED",
      message: "No fue posible verificar la identidad con el proveedor externo.",
      clearStateCookieHeader,
    };
  }

  // Verificar OIDC nonce anti-replay en modo fail-closed (obligatorio; jamás omitir si falta)
  if (!profile.nonce || !(await timingSafeEqualString(profile.nonce, tx.nonce))) {
    return {
      ok: false,
      status: 401,
      code: "OAUTH_NONCE_MISMATCH",
      message: "El token de identidad no corresponde a esta sesión.",
      clearStateCookieHeader,
    };
  }

  // 4. Guest Shadow Reconciliation — RECHAZA categóricamente si emailVerified !== true
  const reconciled = authenticateAndReconcileEmailIdentity({
    store: input.store,
    email: profile.email,
    emailVerified: profile.emailVerified,
    providerId: input.provider,
    providerAccountId: profile.providerAccountId,
    fullName: profile.fullName,
    avatarUrl: profile.avatarUrl,
    ipAddress: input.ipAddress,
    requestId: input.requestId,
    nowMs,
  });

  if (!reconciled.ok) {
    return {
      ok: false,
      status: 403,
      code: "UNVERIFIED_EMAIL_MERGE_FORBIDDEN",
      message: reconciled.message,
      clearStateCookieHeader,
    };
  }

  emitSafeAuditLog({
    event: "oauth.callback.success",
    outcome: "allow",
    userId: reconciled.user.id,
    provider: input.provider,
    requestId: input.requestId,
    timestamp: new Date(nowMs).toISOString(),
  });

  return {
    ok: true,
    user: reconciled.user,
    provider: input.provider,
    providerAccountId: profile.providerAccountId,
    redirectTo: tx.redirectTo,
    reconciledOrdersCount: reconciled.reconciledOrdersCount,
    reconciledTicketsCount: reconciled.reconciledTicketsCount,
    clearStateCookieHeader,
  };
}

/**
 * Adaptador fail-closed por defecto cuando no hay secretos OAuth configurados en entorno local/dev.
 */
export function createFailClosedOAuthAdapter(): OAuthProviderAdapter {
  return {
    async exchangeAuthorizationCode(): Promise<OAuthVerifiedProfile | null> {
      return null;
    },
  };
}
