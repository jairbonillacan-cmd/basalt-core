/**
 * F1-003 (🔴 Tier Rojo) — Verificador Cloudflare Turnstile Fail-Closed (ADR-010 / security-and-compliance.md §3.1).
 * Invariantes obligatorios:
 * 1. Timeout estricto `<= 10s` (`AbortSignal.timeout(10_000)`); cualquier fallo de red/timeout/JSON -> `403`.
 * 2. Verificación de 3 invariantes: `success === true`, `action === expectedAction`, `allowedHostnames.has(hostname)`.
 * 3. `localhost` y `127.0.0.1` estrictamente prohibidos en `ENVIRONMENT === "production"`.
 * 4. Protección anti-replay single-use por hash SHA-256 del token (nunca persiste el token crudo).
 */

import type { TurnstileReplayStore } from "../middleware/turnstile";
import { emitSafeAuditLog, sha256Base64Url } from "./crypto";
import type { AuthStore } from "./store";

const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMEOUT_MS = 10_000;
const TURNSTILE_REPLAY_TTL_MS = 5 * 60 * 1000; // 5 minutos (ventana estándar Turnstile)
const CLOUDFLARE_DEV_DUMMY_PASS_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";

type TurnstileAction =
  | "auth_otp"
  | "hold_create"
  | "checkout_submit"
  | "waitlist_join"
  | "org_create";

interface TurnstileSiteverifyPayload {
  readonly success: boolean;
  readonly action?: string | undefined;
  readonly hostname?: string | undefined;
  readonly "error-codes"?: readonly string[] | undefined;
}

interface TurnstileVerificationRequest {
  readonly token: string | null | undefined;
  readonly expectedAction: TurnstileAction;
  readonly remoteIp: string;
  readonly environment: string;
  readonly allowedHostnamesRaw: string;
  readonly secret: string | undefined;
  readonly requestId?: string | undefined;
  readonly nowMs?: number | undefined;
}

type TurnstileVerificationResult =
  | { readonly ok: true; readonly hostname: string; readonly action: string }
  | { readonly ok: false; readonly code: "TURNSTILE_VERIFICATION_FAILED"; readonly reason: string };

export interface TurnstileVerifier {
  verify(input: TurnstileVerificationRequest): Promise<TurnstileVerificationResult>;
}

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

function isLoopbackOrLocalHostname(host: string): boolean {
  return (
    LOCAL_HOSTNAMES.has(host) ||
    host.startsWith("127.") ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  );
}

function parseAllowedHostnames(rawCsv: string, environment: string): Set<string> {
  const out = new Set<string>();
  const allowLocalLoopback = environment === "development" || environment === "test";
  for (const part of rawCsv.split(",")) {
    const host = part.trim().toLowerCase();
    if (!host) continue;
    // Regla ADR-010: fuera de development/test jamás permitir localhost / loopback / .local
    if (!allowLocalLoopback && isLoopbackOrLocalHostname(host)) {
      continue;
    }
    out.add(host);
  }
  return out;
}

function parseSiteverifyJson(input: unknown): TurnstileSiteverifyPayload | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const successVal: unknown = Reflect.get(input, "success");
  if (typeof successVal !== "boolean") return null;

  const actionVal: unknown = Reflect.get(input, "action");
  const hostnameVal: unknown = Reflect.get(input, "hostname");
  const errorCodesVal: unknown = Reflect.get(input, "error-codes");

  const errorCodes = Array.isArray(errorCodesVal)
    ? errorCodesVal.filter((entry): entry is string => typeof entry === "string")
    : undefined;

  return {
    success: successVal,
    action: typeof actionVal === "string" ? actionVal : undefined,
    hostname: typeof hostnameVal === "string" ? hostnameVal : undefined,
    "error-codes": errorCodes,
  };
}

export interface CreateTurnstileVerifierOptions {
  readonly store: AuthStore;
  readonly replayStore?: TurnstileReplayStore | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

export function createCloudflareTurnstileVerifier(
  options: CreateTurnstileVerifierOptions,
): TurnstileVerifier {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = Math.min(options.timeoutMs ?? TURNSTILE_TIMEOUT_MS, TURNSTILE_TIMEOUT_MS);

  return {
    async verify(input: TurnstileVerificationRequest): Promise<TurnstileVerificationResult> {
      const nowMs = input.nowMs ?? Date.now();
      const fail = (reason: string): TurnstileVerificationResult => {
        emitSafeAuditLog({
          event: "turnstile.verify",
          outcome: "deny",
          code: "TURNSTILE_VERIFICATION_FAILED",
          requestId: input.requestId,
          timestamp: new Date(nowMs).toISOString(),
        });
        return { ok: false, code: "TURNSTILE_VERIFICATION_FAILED", reason };
      };

      const rawToken = input.token?.trim();
      if (!rawToken || rawToken.length < 10 || rawToken.length > 2048) {
        return fail("missing_or_malformed_token");
      }

      const allowedHosts = parseAllowedHostnames(input.allowedHostnamesRaw, input.environment);
      if (allowedHosts.size === 0) {
        return fail("empty_hostname_allowlist");
      }

      const trimmedSecret = input.secret?.trim() ?? "";
      // Desarrollo local exclusivamente (`ENVIRONMENT === "development"` sin `TURNSTILE_SECRET`):
      // acepta únicamente el token oficial Always-Pass del widget de prueba `1x00000000000000000000AA`.
      if (
        input.environment === "development" &&
        trimmedSecret.length === 0 &&
        rawToken === CLOUDFLARE_DEV_DUMMY_PASS_TOKEN &&
        (allowedHosts.has("localhost") || allowedHosts.has("127.0.0.1"))
      ) {
        emitSafeAuditLog({
          event: "turnstile.verify",
          outcome: "allow",
          code: "DEV_CLOUDFLARE_DUMMY_TOKEN",
          requestId: input.requestId,
          timestamp: new Date(nowMs).toISOString(),
        });
        return { ok: true, hostname: "localhost", action: input.expectedAction };
      }

      if (trimmedSecret.length === 0) {
        return fail("missing_turnstile_secret");
      }

      // 1. Protección anti-replay single-use ANTES de aceptar el token (compartida con middleware/turnstile)
      const tokenHash = await sha256Base64Url(`turnstile:v1:${rawToken}`);
      const firstUse = options.replayStore
        ? options.replayStore.consumeIfUnused(tokenHash, nowMs, TURNSTILE_REPLAY_TTL_MS)
        : options.store.markTurnstileTokenUsedIfAbsent(tokenHash, nowMs, TURNSTILE_REPLAY_TTL_MS);
      if (!firstUse) {
        return fail("token_replayed");
      }

      const failAndRelease = (reason: string): TurnstileVerificationResult => {
        if (options.replayStore) {
          options.replayStore.release?.(tokenHash);
        } else {
          options.store.releaseTurnstileToken?.(tokenHash);
        }
        return fail(reason);
      };

      // 2. Llamada `siteverify` con timeout acotado (fail-closed)
      let response: Response;
      try {
        const body = new URLSearchParams({
          secret: trimmedSecret,
          response: rawToken,
          remoteip: input.remoteIp,
        });
        response = await fetchFn(TURNSTILE_SITEVERIFY_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return failAndRelease("siteverify_network_or_timeout");
      }

      if (response.status !== 200) {
        return failAndRelease("siteverify_http_error");
      }

      let parsedJson: unknown;
      try {
        parsedJson = await response.json();
      } catch {
        return failAndRelease("siteverify_invalid_json");
      }

      const payload = parseSiteverifyJson(parsedJson);
      if (!payload) {
        return failAndRelease("siteverify_malformed_payload");
      }

      // 3. Los 3 invariantes obligatorios (ADR-010)
      if (payload.success !== true) {
        return failAndRelease("siteverify_rejected");
      }
      if (payload.action !== input.expectedAction) {
        return failAndRelease("action_mismatch");
      }
      const hostname = payload.hostname?.trim().toLowerCase();
      if (!hostname || !allowedHosts.has(hostname)) {
        return failAndRelease("hostname_not_allowed");
      }

      return { ok: true, hostname, action: payload.action };
    },
  };
}
