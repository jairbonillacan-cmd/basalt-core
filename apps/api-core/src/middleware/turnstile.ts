/**
 * F1-005 (🔴 Tier Rojo) — Middleware y Verificador Cloudflare Turnstile Fail-Closed (ADR-010 / RF-04).
 *
 * Invariantes de seguridad:
 * 1. Fail-closed absoluto: token ausente/malformado, secreto ausente, HTTP != 200 de siteverify,
 *    timeout `AbortSignal.timeout(10_000)`, `success !== true`, `action` distinta o `hostname`
 *    fuera de allowlist -> HTTP `403 TURNSTILE_VERIFICATION_FAILED`.
 * 2. Bloqueo estricto de `localhost`, `127.0.0.1`, `127.*`, `::1`, `0.0.0.0`, `*.localhost`, `*.local`
 *    en `production` (y en cualquier entorno distinto de `development`/`test`).
 * 3. Protección anti-replay single-use por digest SHA-256 (`403 TURNSTILE_TOKEN_REPLAYED`) verificada
 *    de forma atómica ANTES de aceptar el reto (resiste replay secuencial y concurrente).
 * 4. Cero secretos y cero PII/tokens crudos en respuestas HTTP o logs JSON estructurados.
 */

import { encodeBase64Url, generateUuidV7 } from "@eventos/ticketing-domain";
import type { Context, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_MAX_TIMEOUT_MS = 10_000;
const TURNSTILE_MIN_TIMEOUT_MS = 50;
const TURNSTILE_REPLAY_TTL_MS = 5 * 60 * 1000; // 5 minutos (ventana estándar de Turnstile)
const TURNSTILE_MIN_TOKEN_LEN = 10;
const TURNSTILE_MAX_TOKEN_LEN = 2048;
const DEFAULT_MAX_REPLAY_ENTRIES = 10_000;
const CLOUDFLARE_DEV_DUMMY_PASS_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";

const EXPECTED_ACTION_RE = /^[a-z0-9_-]{2,64}$/;
const STRICT_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
function hasForbiddenTokenChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

const TEXT_ENCODER = new TextEncoder();

export type TurnstileFetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

interface TurnstileVerifiedAssertion {
  readonly hostname: string;
  readonly action: string;
  readonly verifiedAt: string;
}

export type TurnstileAppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
    turnstileAssertion?: TurnstileVerifiedAssertion | undefined;
  };
};

export interface TurnstileReplayStore {
  consumeIfUnused(tokenDigest: string, nowMs: number, ttlMs: number): boolean;
  release?(tokenDigest: string): void;
}

export class InMemoryTurnstileReplayStore implements TurnstileReplayStore {
  private readonly entries = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_REPLAY_ENTRIES) {
    this.maxEntries = Math.max(100, Math.floor(maxEntries));
  }

  consumeIfUnused(tokenDigest: string, nowMs: number, ttlMs: number): boolean {
    const existingExp = this.entries.get(tokenDigest);
    if (existingExp !== undefined && existingExp > nowMs) {
      return false;
    }

    // Limpieza acotada de entradas expiradas antes de insertar para evitar DoS de memoria
    if (this.entries.size >= this.maxEntries) {
      for (const [key, exp] of this.entries) {
        if (exp <= nowMs) {
          this.entries.delete(key);
        }
      }
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(tokenDigest, nowMs + ttlMs);
    return true;
  }

  release(tokenDigest: string): void {
    this.entries.delete(tokenDigest);
  }
}

interface VerifyTurnstileAssertionInput {
  readonly token: string | null | undefined;
  readonly expectedAction: string;
  readonly secret: string | undefined;
  readonly allowedHostnamesRaw: string | undefined;
  readonly environment: string | undefined;
  readonly remoteIp?: string | undefined;
  readonly requestId?: string | undefined;
  readonly replayStore: TurnstileReplayStore;
  readonly fetchImpl?: TurnstileFetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly replayTtlMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

type TurnstileErrorCode = "TURNSTILE_VERIFICATION_FAILED" | "TURNSTILE_TOKEN_REPLAYED";

type TurnstileVerificationResult =
  | {
      readonly ok: true;
      readonly hostname: string;
      readonly action: string;
      readonly verifiedAt: string;
    }
  | {
      readonly ok: false;
      readonly code: TurnstileErrorCode;
      readonly reason: string;
    };

interface RequireTurnstileOptions {
  readonly expectedAction: string;
  readonly replayStore?: TurnstileReplayStore | undefined;
  readonly fetchImpl?: TurnstileFetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly secretOverride?: string | undefined;
  readonly allowedHostnamesOverride?: string | undefined;
  readonly environmentOverride?: string | undefined;
  readonly allowBodyFallback?: boolean | undefined;
  readonly now?: (() => number) | undefined;
}

interface ParsedSiteverifyPayload {
  readonly success: boolean;
  readonly action?: string | undefined;
  readonly hostname?: string | undefined;
}

async function computeTokenDigest(rawToken: string): Promise<string> {
  const bytes = TEXT_ENCODER.encode(`turnstile:v1:${rawToken}`);
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return encodeBase64Url(new Uint8Array(digest));
}

function isLoopbackOrLocalHostname(host: string): boolean {
  return (
    LOOPBACK_HOSTS.has(host) ||
    host.startsWith("127.") ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  );
}

function parseAllowedHostnames(rawCsv: string | undefined, environment: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!rawCsv) return out;
  const allowLocalLoopback = environment === "development" || environment === "test";

  for (const rawPart of rawCsv.split(",")) {
    const host = rawPart.trim().toLowerCase();
    if (!host || host.length > 253) continue;
    if (isLoopbackOrLocalHostname(host)) {
      if (!allowLocalLoopback) continue;
      out.add(host);
      continue;
    }
    if (!STRICT_HOSTNAME_RE.test(host)) continue;
    out.add(host);
  }
  return out;
}

function parseSiteverifyPayload(input: unknown): ParsedSiteverifyPayload | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const successVal: unknown = Reflect.get(input, "success");
  if (typeof successVal !== "boolean") return null;

  const actionVal: unknown = Reflect.get(input, "action");
  const hostnameVal: unknown = Reflect.get(input, "hostname");

  return {
    success: successVal,
    action: typeof actionVal === "string" ? actionVal : undefined,
    hostname: typeof hostnameVal === "string" ? hostnameVal : undefined,
  };
}

function readOptionalEnvString(env: Env | undefined, key: string): string | undefined {
  if (!env) return undefined;
  const val: unknown = Reflect.get(env, key);
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function emitTurnstileAuditLog(payload: {
  readonly outcome: "allow" | "deny";
  readonly code?: TurnstileErrorCode | undefined;
  readonly reason: string;
  readonly expectedAction: string;
  readonly requestId?: string | undefined;
  readonly timestamp: string;
}): void {
  // Jamás registrar secretos, tokens crudos ni IPs en logs (ADR-010)
  console.info(
    JSON.stringify({
      service: "eventos-api-core",
      domain: "turnstile",
      event: "turnstile.verify",
      ...payload,
    }),
  );
}

/**
 * Verificador puro y fail-closed de Cloudflare Turnstile (`siteverify`).
 * Cumple los 3 invariantes ADR-010 (`success`, `action`, `hostname`), timeout <= 10s y anti-replay SHA-256.
 */
export async function verifyTurnstileAssertion(
  input: VerifyTurnstileAssertionInput,
): Promise<TurnstileVerificationResult> {
  const nowMs = input.nowMs ?? Date.now();
  const timestamp = new Date(nowMs).toISOString();
  const expectedAction = input.expectedAction.trim();

  const deny = (code: TurnstileErrorCode, reason: string): TurnstileVerificationResult => {
    emitTurnstileAuditLog({
      outcome: "deny",
      code,
      reason,
      expectedAction: EXPECTED_ACTION_RE.test(expectedAction) ? expectedAction : "invalid",
      requestId: input.requestId,
      timestamp,
    });
    return { ok: false, code, reason };
  };

  if (!EXPECTED_ACTION_RE.test(expectedAction)) {
    return deny("TURNSTILE_VERIFICATION_FAILED", "invalid_expected_action");
  }

  const rawToken = typeof input.token === "string" ? input.token.trim() : "";
  if (
    rawToken.length < TURNSTILE_MIN_TOKEN_LEN ||
    rawToken.length > TURNSTILE_MAX_TOKEN_LEN ||
    hasForbiddenTokenChars(rawToken)
  ) {
    return deny("TURNSTILE_VERIFICATION_FAILED", "missing_or_malformed_token");
  }

  const secret = input.secret?.trim() ?? "";
  const allowedHostnames = parseAllowedHostnames(input.allowedHostnamesRaw, input.environment);
  if (allowedHostnames.size === 0) {
    return deny("TURNSTILE_VERIFICATION_FAILED", "empty_hostname_allowlist");
  }

  // Desarrollo local exclusivamente (`ENVIRONMENT === "development"` sin `TURNSTILE_SECRET`):
  // acepta únicamente el token oficial Always-Pass emitido por el widget de prueba `1x00000000000000000000AA`.
  // En `production`, `staging`, `test` o cuando `TURNSTILE_SECRET` está presente permanece 100 % fail-closed.
  if (
    input.environment === "development" &&
    secret.length === 0 &&
    rawToken === CLOUDFLARE_DEV_DUMMY_PASS_TOKEN &&
    (allowedHostnames.has("localhost") || allowedHostnames.has("127.0.0.1"))
  ) {
    emitTurnstileAuditLog({
      outcome: "allow",
      reason: "dev_cloudflare_dummy_token",
      expectedAction,
      requestId: input.requestId,
      timestamp,
    });
    return {
      ok: true,
      hostname: "localhost",
      action: expectedAction,
      verifiedAt: timestamp,
    };
  }

  if (secret.length === 0) {
    return deny("TURNSTILE_VERIFICATION_FAILED", "missing_turnstile_secret");
  }

  // Anti-replay single-use por SHA-256 ANTES de aceptar el token (evita carreras concurrentes)
  const tokenDigest = await computeTokenDigest(rawToken);
  const replayTtlMs = input.replayTtlMs ?? TURNSTILE_REPLAY_TTL_MS;
  const firstUse = input.replayStore.consumeIfUnused(tokenDigest, nowMs, replayTtlMs);
  if (!firstUse) {
    return deny("TURNSTILE_TOKEN_REPLAYED", "token_replayed");
  }

  const fetchFn: TurnstileFetchLike = input.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const requestedTimeout = input.timeoutMs ?? TURNSTILE_MAX_TIMEOUT_MS;
  const boundedTimeoutMs = Math.min(
    Math.max(requestedTimeout, TURNSTILE_MIN_TIMEOUT_MS),
    TURNSTILE_MAX_TIMEOUT_MS,
  );

  const formBody = new URLSearchParams({
    secret,
    response: rawToken,
  });
  const remoteIp = input.remoteIp?.trim();
  if (remoteIp && remoteIp.length <= 64 && !hasForbiddenTokenChars(remoteIp)) {
    formBody.set("remoteip", remoteIp);
  }

  let response: Response;
  const denyAndRelease = (code: TurnstileErrorCode, reason: string): TurnstileVerificationResult => {
    input.replayStore.release?.(tokenDigest);
    return deny(code, reason);
  };

  try {
    response = await fetchFn(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody.toString(),
      signal: AbortSignal.timeout(boundedTimeoutMs),
    });
  } catch {
    return denyAndRelease("TURNSTILE_VERIFICATION_FAILED", "siteverify_network_or_timeout");
  }

  if (response.status !== 200) {
    return denyAndRelease("TURNSTILE_VERIFICATION_FAILED", "siteverify_non_200");
  }

  let parsedJson: unknown;
  try {
    parsedJson = await response.json();
  } catch {
    return denyAndRelease("TURNSTILE_VERIFICATION_FAILED", "siteverify_invalid_json");
  }

  const payload = parseSiteverifyPayload(parsedJson);
  if (!payload) {
    return denyAndRelease("TURNSTILE_VERIFICATION_FAILED", "siteverify_malformed_payload");
  }

  if (payload.success !== true) {
    return denyAndRelease("TURNSTILE_VERIFICATION_FAILED", "siteverify_rejected");
  }

  if (payload.action !== expectedAction) {
    return denyAndRelease("TURNSTILE_VERIFICATION_FAILED", "action_mismatch");
  }

  const hostname = payload.hostname?.trim().toLowerCase() ?? "";
  if (!hostname || !allowedHostnames.has(hostname)) {
    return denyAndRelease("TURNSTILE_VERIFICATION_FAILED", "hostname_not_allowed");
  }

  emitTurnstileAuditLog({
    outcome: "allow",
    reason: "verified",
    expectedAction,
    requestId: input.requestId,
    timestamp,
  });

  return {
    ok: true,
    hostname,
    action: payload.action,
    verifiedAt: timestamp,
  };
}

async function extractTokenFromRequest(
  c: Context<TurnstileAppEnv>,
  allowBodyFallback: boolean,
): Promise<string | undefined> {
  const headerToken = c.req.header("X-Turnstile-Token");
  if (headerToken !== undefined) {
    return headerToken;
  }

  if (!allowBodyFallback) {
    return undefined;
  }

  const contentType = c.req.header("Content-Type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    return undefined;
  }

  try {
    // Clonar request para no consumir el stream antes del handler downstream
    const cloned = c.req.raw.clone();
    const parsed: unknown = await cloned.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const bodyToken: unknown = Reflect.get(parsed, "turnstileToken");
      if (typeof bodyToken === "string") {
        return bodyToken;
      }
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function buildTurnstileErrorResponse(
  c: Context<TurnstileAppEnv>,
  status: ContentfulStatusCode,
  code: TurnstileErrorCode,
  message: string,
  requestId: string,
): Response {
  c.header("X-Request-Id", requestId);
  c.header("Cache-Control", "private, no-store");
  return c.json(
    {
      error: {
        code,
        message,
        retryable: true,
        request_id: requestId,
      },
    },
    status,
  );
}

/**
 * Middleware Hono reutilizable fail-closed para proteger endpoints críticos (`POST /api/v1/holds`, etc.).
 */
export function requireTurnstile(
  options: RequireTurnstileOptions,
): MiddlewareHandler<TurnstileAppEnv> {
  const replayStore = options.replayStore ?? new InMemoryTurnstileReplayStore();
  const allowBodyFallback = options.allowBodyFallback ?? true;

  return async (c, next) => {
    const existingReqId = c.get("requestId");
    const requestId =
      typeof existingReqId === "string" && existingReqId.length > 0
        ? existingReqId
        : generateUuidV7();
    if (!existingReqId) {
      c.set("requestId", requestId);
    }

    const token = await extractTokenFromRequest(c, allowBodyFallback);
    const environment = options.environmentOverride ?? readOptionalEnvString(c.env, "ENVIRONMENT");
    const secret = options.secretOverride ?? readOptionalEnvString(c.env, "TURNSTILE_SECRET");
    const allowedHostnamesRaw =
      options.allowedHostnamesOverride ??
      readOptionalEnvString(c.env, "TURNSTILE_ALLOWED_HOSTNAMES");
    const remoteIp = c.req.header("CF-Connecting-IP") ?? undefined;

    const result = await verifyTurnstileAssertion({
      token,
      expectedAction: options.expectedAction,
      secret,
      allowedHostnamesRaw,
      environment,
      remoteIp,
      requestId,
      replayStore,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      nowMs: options.now ? options.now() : Date.now(),
    });

    if (!result.ok) {
      const message =
        result.code === "TURNSTILE_TOKEN_REPLAYED"
          ? "El token de verificación anti-bot ya fue utilizado. Completa un nuevo reto."
          : "La verificación anti-bot falló o expiró. Intenta nuevamente.";
      return buildTurnstileErrorResponse(c, 403, result.code, message, requestId);
    }

    c.set("turnstileAssertion", {
      hostname: result.hostname,
      action: result.action,
      verifiedAt: result.verifiedAt,
    });

    await next();
  };
}
