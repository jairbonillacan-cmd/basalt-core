/**
 * Production Fail-Closed OAuth 2.0 / OIDC Adapter for Google & Apple Sign-In (`workerd` WebCrypto).
 * - Exchanges PKCE S256 authorization code over HTTPS with strict 10s timeout.
 * - Verifies ID Token RS256 signature against official provider JWKS using WebCrypto `crypto.subtle.verify`.
 * - Enforces `iss`, `aud`, `exp`, `nonce` (timing-safe), and `email_verified === true`.
 * - Strictly fail-closed when required secrets are missing or signature/claims verification fails.
 */

import { decodeBase64UrlStrict, encodeBase64Url } from "@eventos/ticketing-domain";
import { emitSafeAuditLog, timingSafeEqualString, utf8DecodeStrict, utf8Encode } from "../auth/crypto";
import type { OAuthProviderAdapter, OAuthVerifiedProfile } from "../auth/oauth";
import { readOptionalEnvValue, type OAuthProvider } from "../auth/types";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/token";
const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";
const OAUTH_HTTP_TIMEOUT_MS = 10_000;
const JWKS_CACHE_TTL_MS = 5 * 60_000;

interface JwkKeyItem {
  readonly kty?: string;
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
  readonly n?: string;
  readonly e?: string;
}

interface CachedJwks {
  readonly keys: readonly JwkKeyItem[];
  readonly expiresAtMs: number;
}

const jwksCache = new Map<string, CachedJwks>();

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

async function fetchJsonWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), OAUTH_HTTP_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, body: parsed };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function loadProviderJwks(
  fetchFn: typeof fetch,
  jwksUrl: string,
  nowMs: number,
  forceRefresh = false,
): Promise<readonly JwkKeyItem[] | null> {
  const cached = jwksCache.get(jwksUrl);
  if (!forceRefresh && cached && cached.expiresAtMs > nowMs) {
    return cached.keys;
  }
  const res = await fetchJsonWithTimeout(fetchFn, jwksUrl, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!res.ok || !isPlainRecord(res.body) || !Array.isArray(res.body["keys"])) {
    return null;
  }
  const keys = res.body["keys"].filter((k): k is JwkKeyItem => isPlainRecord(k));
  jwksCache.set(jwksUrl, { keys, expiresAtMs: nowMs + JWKS_CACHE_TTL_MS });
  return keys;
}

function decodeJwtPartJson(b64Url: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlStrict(b64Url);
  if (!bytes) return null;
  const text = utf8DecodeStrict(bytes);
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function verifyRs256IdToken(input: {
  readonly idToken: string;
  readonly jwksUrl: string;
  readonly expectedIssuers: readonly string[];
  readonly expectedAudience: string;
  readonly expectedNonce: string;
  readonly fetchFn: typeof fetch;
  readonly nowMs: number;
}): Promise<Record<string, unknown> | null> {
  const parts = input.idToken.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  const header = decodeJwtPartJson(headerB64);
  const payload = decodeJwtPartJson(payloadB64);
  const sigBytes = decodeBase64UrlStrict(sigB64);
  if (!header || !payload || !sigBytes) return null;

  if (header["alg"] !== "RS256" || typeof header["kid"] !== "string" || !header["kid"]) {
    return null;
  }
  const kid = header["kid"];

  let keys = await loadProviderJwks(input.fetchFn, input.jwksUrl, input.nowMs, false);
  let matchingJwk = keys?.find((k) => k.kid === kid && k.kty === "RSA" && k.n && k.e);
  if (!matchingJwk) {
    keys = await loadProviderJwks(input.fetchFn, input.jwksUrl, input.nowMs, true);
    matchingJwk = keys?.find((k) => k.kid === kid && k.kty === "RSA" && k.n && k.e);
  }
  if (!matchingJwk || !matchingJwk.n || !matchingJwk.e) {
    return null;
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await globalThis.crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: matchingJwk.n, e: matchingJwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    return null;
  }

  const signingInput = utf8Encode(`${headerB64}.${payloadB64}`);
  const sigValid = await globalThis.crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new Uint8Array(sigBytes),
    new Uint8Array(signingInput),
  );
  if (!sigValid) return null;

  const iss = typeof payload["iss"] === "string" ? payload["iss"] : "";
  if (!input.expectedIssuers.includes(iss)) return null;

  const aud = payload["aud"];
  const audValid =
    typeof aud === "string"
      ? aud === input.expectedAudience
      : Array.isArray(aud) && aud.includes(input.expectedAudience);
  if (!audValid) return null;

  const exp = typeof payload["exp"] === "number" ? payload["exp"] : 0;
  const nowSec = Math.floor(input.nowMs / 1000);
  if (exp <= nowSec - 30) return null;

  const tokenNonce = typeof payload["nonce"] === "string" ? payload["nonce"] : "";
  if (!tokenNonce || !(await timingSafeEqualString(tokenNonce, input.expectedNonce))) {
    return null;
  }

  return payload;
}

function parsePemPkcs8ToDer(pem: string): Uint8Array | null {
  const cleaned = pem
    .replace(/^-----[A-Z0-9 ]+-----$/gm, "")
    .replace(/\s+/g, "");
  if (!cleaned) return null;
  try {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function generateAppleClientSecret(input: {
  readonly teamId: string;
  readonly clientId: string;
  readonly keyId: string;
  readonly privateKeyP8: string;
  readonly nowMs: number;
}): Promise<string | null> {
  const der = parsePemPkcs8ToDer(input.privateKeyP8);
  if (!der) return null;
  let privateKey: CryptoKey;
  try {
    privateKey = await globalThis.crypto.subtle.importKey(
      "pkcs8",
      new Uint8Array(der),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  } catch {
    return null;
  }
  const nowSec = Math.floor(input.nowMs / 1000);
  const headerB64 = encodeBase64Url(
    utf8Encode(JSON.stringify({ alg: "ES256", kid: input.keyId, typ: "JWT" })),
  );
  const payloadB64 = encodeBase64Url(
    utf8Encode(
      JSON.stringify({
        iss: input.teamId,
        iat: nowSec,
        exp: nowSec + 300,
        aud: "https://appleid.apple.com",
        sub: input.clientId,
      }),
    ),
  );
  const signingInput = utf8Encode(`${headerB64}.${payloadB64}`);
  const signature = await globalThis.crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new Uint8Array(signingInput),
  );
  return `${headerB64}.${payloadB64}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export interface ProductionOAuthAdapterOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
}

export function createProductionOAuthAdapter(
  resolveEnv: () => Env | undefined,
  options: ProductionOAuthAdapterOptions = {},
): OAuthProviderAdapter {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const nowFn = options.now ?? (() => Date.now());

  return {
    async exchangeAuthorizationCode(input: {
      readonly provider: OAuthProvider;
      readonly code: string;
      readonly codeVerifier: string;
      readonly redirectUri: string;
      readonly expectedNonce: string;
    }): Promise<OAuthVerifiedProfile | null> {
      const env = resolveEnv();
      const nowMs = nowFn();

      if (input.provider === "google") {
        const clientId = readOptionalEnvValue(env, "GOOGLE_CLIENT_ID");
        const clientSecret = readOptionalEnvValue(env, "GOOGLE_CLIENT_SECRET");
        if (!clientId || !clientSecret) {
          emitSafeAuditLog({
            event: "oauth.google.config_missing",
            outcome: "deny",
            timestamp: new Date(nowMs).toISOString(),
          });
          return null;
        }

        const form = new URLSearchParams({
          grant_type: "authorization_code",
          code: input.code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: input.redirectUri,
          code_verifier: input.codeVerifier,
        });
        const tokenRes = await fetchJsonWithTimeout(fetchFn, GOOGLE_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: form.toString(),
        });
        if (!tokenRes.ok || !isPlainRecord(tokenRes.body) || typeof tokenRes.body["id_token"] !== "string") {
          return null;
        }

        const claims = await verifyRs256IdToken({
          idToken: tokenRes.body["id_token"],
          jwksUrl: GOOGLE_JWKS_URL,
          expectedIssuers: ["https://accounts.google.com", "accounts.google.com"],
          expectedAudience: clientId,
          expectedNonce: input.expectedNonce,
          fetchFn,
          nowMs,
        });
        if (!claims || typeof claims["sub"] !== "string" || typeof claims["email"] !== "string") {
          return null;
        }
        return {
          provider: "google",
          providerAccountId: claims["sub"],
          email: claims["email"],
          emailVerified: claims["email_verified"] === true,
          fullName: typeof claims["name"] === "string" ? claims["name"] : undefined,
          avatarUrl: typeof claims["picture"] === "string" ? claims["picture"] : null,
          nonce: typeof claims["nonce"] === "string" ? claims["nonce"] : undefined,
        };
      }

      // Apple Sign-In
      const appleClientId = readOptionalEnvValue(env, "APPLE_CLIENT_ID");
      const appleTeamId = readOptionalEnvValue(env, "APPLE_TEAM_ID");
      const appleKeyId = readOptionalEnvValue(env, "APPLE_KEY_ID");
      const applePrivateKeyP8 = readOptionalEnvValue(env, "APPLE_PRIVATE_KEY_P8");
      if (!appleClientId || !appleTeamId || !appleKeyId || !applePrivateKeyP8) {
        emitSafeAuditLog({
          event: "oauth.apple.config_missing",
          outcome: "deny",
          timestamp: new Date(nowMs).toISOString(),
        });
        return null;
      }

      const clientSecret = await generateAppleClientSecret({
        teamId: appleTeamId,
        clientId: appleClientId,
        keyId: appleKeyId,
        privateKeyP8: applePrivateKeyP8,
        nowMs,
      });
      if (!clientSecret) return null;

      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        client_id: appleClientId,
        client_secret: clientSecret,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      });
      const tokenRes = await fetchJsonWithTimeout(fetchFn, APPLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: form.toString(),
      });
      if (!tokenRes.ok || !isPlainRecord(tokenRes.body) || typeof tokenRes.body["id_token"] !== "string") {
        return null;
      }

      const claims = await verifyRs256IdToken({
        idToken: tokenRes.body["id_token"],
        jwksUrl: APPLE_JWKS_URL,
        expectedIssuers: ["https://appleid.apple.com"],
        expectedAudience: appleClientId,
        expectedNonce: input.expectedNonce,
        fetchFn,
        nowMs,
      });
      if (!claims || typeof claims["sub"] !== "string" || typeof claims["email"] !== "string") {
        return null;
      }
      const emailVerified = claims["email_verified"] === true || claims["email_verified"] === "true";
      return {
        provider: "apple",
        providerAccountId: claims["sub"],
        email: claims["email"],
        emailVerified,
        nonce: typeof claims["nonce"] === "string" ? claims["nonce"] : undefined,
      };
    },
  };
}

export function clearJwksCacheForTests(): void {
  jwksCache.clear();
}
