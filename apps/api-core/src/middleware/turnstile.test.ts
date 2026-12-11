/**
 * F1-005 (🔴 Tier Rojo) — Pruebas fail-closed y anti-replay de Turnstile (`@rf02-holds`).
 * Cubre:
 * - Token ausente / malformado -> 403 TURNSTILE_VERIFICATION_FAILED
 * - Secreto ausente -> 403 TURNSTILE_VERIFICATION_FAILED
 * - HTTP != 200 de siteverify -> 403 TURNSTILE_VERIFICATION_FAILED
 * - Timeout `AbortSignal.timeout` -> 403 TURNSTILE_VERIFICATION_FAILED
 * - `success !== true`, `action` distinta, `hostname` fuera de allowlist -> 403
 * - `localhost` / `127.0.0.1` bloqueados estrictamente en `production`
 * - Replay secuencial y concurrente del mismo token -> 403 TURNSTILE_TOKEN_REPLAYED
 * - Cero fuga de secretos ni tokens crudos en respuestas y logs estructurados
 */

import { apiErrorEnvelopeSchema, generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { TEST_UNBOUND_FETCHER } from "../test-env-helpers";
import {
  InMemoryTurnstileReplayStore,
  requireTurnstile,
  verifyTurnstileAssertion,
  type TurnstileAppEnv,
  type TurnstileFetchLike,
} from "./turnstile";

const TEST_TURNSTILE_SECRET = "turnstile-unit-test-secret-do-not-leak-9999";

const BASE_ENV: Env = {
  ENVIRONMENT: "development",
  BETTER_AUTH_URL: "http://127.0.0.1:8787",
  TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
  EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
  WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
  REALTIME: TEST_UNBOUND_FETCHER,
};

function buildProtectedApp(options: {
  readonly fetchImpl: TurnstileFetchLike;
  readonly expectedAction?: string;
  readonly environmentOverride?: string;
  readonly allowedHostnamesOverride?: string;
  readonly secretOverride?: string;
  readonly timeoutMs?: number;
  readonly replayStore?: InMemoryTurnstileReplayStore;
}) {
  const app = new Hono<TurnstileAppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7());
    await next();
  });

  app.post(
    "/protected",
    requireTurnstile({
      expectedAction: options.expectedAction ?? "create_hold",
      fetchImpl: options.fetchImpl,
      environmentOverride: options.environmentOverride ?? "production",
      allowedHostnamesOverride:
        options.allowedHostnamesOverride ?? "eventos.now,studio.eventos.now",
      secretOverride: options.secretOverride,
      timeoutMs: options.timeoutMs,
      replayStore: options.replayStore,
    }),
    async (c) => {
      const body: unknown = await c.req.json().catch(() => null);
      return c.json(
        {
          ok: true,
          assertion: c.get("turnstileAssertion"),
          receivedBody: body,
        },
        200,
      );
    },
  );

  return app;
}

describe("apps/api-core/src/middleware/turnstile - @rf02-holds Turnstile fail-closed & replay 403 proof", () => {
  it("@rf02-holds Turnstile replay 403 proof: rejects missing, malformed, rejected, non-200, mismatched action, prod localhost, timeout, and replayed tokens", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      let siteverifyCalls = 0;
      const validFetch: TurnstileFetchLike = async () => {
        siteverifyCalls += 1;
        return Response.json({
          success: true,
          action: "create_hold",
          hostname: "eventos.now",
        });
      };

      const app = buildProtectedApp({
        fetchImpl: validFetch,
        secretOverride: TEST_TURNSTILE_SECRET,
      });

      // 1. Falta header y body token -> 403 TURNSTILE_VERIFICATION_FAILED
      const missingRes = await app.request(
        "https://api.eventos.now/protected",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sample: 1 }),
        },
        BASE_ENV,
      );
      expect(missingRes.status).toBe(403);
      expect(missingRes.headers.get("Cache-Control")).toBe("private, no-store");
      const missingEnv = apiErrorEnvelopeSchema.parse(await missingRes.json());
      expect(missingEnv.error.code).toBe("TURNSTILE_VERIFICATION_FAILED");
      expect(siteverifyCalls).toBe(0);

      // 2. Token corto/malformado -> 403 sin llamar a Cloudflare
      const shortRes = await app.request(
        "https://api.eventos.now/protected",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "short",
          },
          body: JSON.stringify({ sample: 1 }),
        },
        BASE_ENV,
      );
      expect(shortRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await shortRes.json()).error.code).toBe(
        "TURNSTILE_VERIFICATION_FAILED",
      );
      expect(siteverifyCalls).toBe(0);

      // 3. Token válido 1a vez -> 200; replay 2a vez -> 403 TURNSTILE_TOKEN_REPLAYED (sin re-invocar siteverify)
      const uniqueToken = "cf_turnstile_valid_single_use_token_0001";
      const firstRes = await app.request(
        "https://api.eventos.now/protected",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": uniqueToken,
          },
          body: JSON.stringify({ cart: "mixed" }),
        },
        BASE_ENV,
      );
      expect(firstRes.status).toBe(200);
      expect(siteverifyCalls).toBe(1);

      const replayRes = await app.request(
        "https://api.eventos.now/protected",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": uniqueToken,
          },
          body: JSON.stringify({ cart: "mixed" }),
        },
        BASE_ENV,
      );
      expect(replayRes.status).toBe(403);
      const replayEnv = apiErrorEnvelopeSchema.parse(await replayRes.json());
      expect(replayEnv.error.code).toBe("TURNSTILE_TOKEN_REPLAYED");
      expect(siteverifyCalls).toBe(1);

      // 4. Replay concurrente (`Promise.all`) -> exactamente 1 éxito y el resto 403 TURNSTILE_TOKEN_REPLAYED
      const raceToken = "cf_turnstile_concurrent_race_token_0002";
      const raceResponses = await Promise.all(
        Array.from({ length: 5 }, () =>
          app.request(
            "https://api.eventos.now/protected",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Turnstile-Token": raceToken,
              },
              body: JSON.stringify({ race: true }),
            },
            BASE_ENV,
          ),
        ),
      );
      expect(raceResponses.filter((r) => r.status === 200)).toHaveLength(1);
      const raceDenied = raceResponses.filter((r) => r.status === 403);
      expect(raceDenied).toHaveLength(4);
      for (const denied of raceDenied) {
        expect(apiErrorEnvelopeSchema.parse(await denied.json()).error.code).toBe(
          "TURNSTILE_TOKEN_REPLAYED",
        );
      }
      expect(siteverifyCalls).toBe(2);

      // 5. Fallback por `body.turnstileToken` conserva el cuerpo JSON para el handler downstream
      const bodyToken = "cf_turnstile_body_fallback_token_0003";
      const bodyFallbackRes = await app.request(
        "https://api.eventos.now/protected",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ turnstileToken: bodyToken, items: ["a"] }),
        },
        BASE_ENV,
      );
      expect(bodyFallbackRes.status).toBe(200);
      const fallbackJson = (await bodyFallbackRes.json()) as {
        ok: boolean;
        receivedBody: { items: string[] };
      };
      expect(fallbackJson.ok).toBe(true);
      expect(fallbackJson.receivedBody.items).toEqual(["a"]);

      // 6. Cero secretos ni tokens crudos filtrados en logs estructurados
      const allLogs = infoSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(allLogs).not.toContain(TEST_TURNSTILE_SECRET);
      expect(allLogs).not.toContain(uniqueToken);
      expect(allLogs).not.toContain(raceToken);
      expect(allLogs).not.toContain(bodyToken);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("@rf02-holds enforces production localhost block, action match, non-200 fail-closed, missing secret, and AbortSignal timeout", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      // A. En `production`, `localhost` y `127.0.0.1` están prohibidos aunque figuren en la variable CSV
      const prodLocalhostResult = await verifyTurnstileAssertion({
        token: "cf_turnstile_prod_localhost_token_0010",
        expectedAction: "create_hold",
        secret: TEST_TURNSTILE_SECRET,
        allowedHostnamesRaw: "eventos.now,localhost,127.0.0.1",
        environment: "production",
        replayStore: new InMemoryTurnstileReplayStore(),
        fetchImpl: async () =>
          Response.json({
            success: true,
            action: "create_hold",
            hostname: "localhost",
          }),
      });
      expect(prodLocalhostResult.ok).toBe(false);
      if (!prodLocalhostResult.ok) {
        expect(prodLocalhostResult.code).toBe("TURNSTILE_VERIFICATION_FAILED");
        expect(prodLocalhostResult.reason).toBe("hostname_not_allowed");
      }

      const prodLoopbackResult = await verifyTurnstileAssertion({
        token: "cf_turnstile_prod_loopback_token_0011",
        expectedAction: "create_hold",
        secret: TEST_TURNSTILE_SECRET,
        allowedHostnamesRaw: "127.0.0.1",
        environment: "production",
        replayStore: new InMemoryTurnstileReplayStore(),
        fetchImpl: async () =>
          Response.json({
            success: true,
            action: "create_hold",
            hostname: "127.0.0.1",
          }),
      });
      expect(prodLoopbackResult.ok).toBe(false);
      if (!prodLoopbackResult.ok) {
        expect(prodLoopbackResult.code).toBe("TURNSTILE_VERIFICATION_FAILED");
        expect(prodLoopbackResult.reason).toBe("empty_hostname_allowlist");
      }

      // B. `action` distinta (`waitlist_join` vs `create_hold`) -> 403
      const mismatchResult = await verifyTurnstileAssertion({
        token: "cf_turnstile_wrong_action_token_0012",
        expectedAction: "create_hold",
        secret: TEST_TURNSTILE_SECRET,
        allowedHostnamesRaw: "eventos.now",
        environment: "production",
        replayStore: new InMemoryTurnstileReplayStore(),
        fetchImpl: async () =>
          Response.json({
            success: true,
            action: "waitlist_join",
            hostname: "eventos.now",
          }),
      });
      expect(mismatchResult.ok).toBe(false);
      if (!mismatchResult.ok) {
        expect(mismatchResult.code).toBe("TURNSTILE_VERIFICATION_FAILED");
        expect(mismatchResult.reason).toBe("action_mismatch");
      }

      // C. Respuesta HTTP no-200 (ej. 502 o 201) -> fail-closed 403
      const non200Result = await verifyTurnstileAssertion({
        token: "cf_turnstile_non200_token_0013",
        expectedAction: "create_hold",
        secret: TEST_TURNSTILE_SECRET,
        allowedHostnamesRaw: "eventos.now",
        environment: "production",
        replayStore: new InMemoryTurnstileReplayStore(),
        fetchImpl: async () => new Response("Bad Gateway", { status: 502 }),
      });
      expect(non200Result.ok).toBe(false);
      if (!non200Result.ok) {
        expect(non200Result.code).toBe("TURNSTILE_VERIFICATION_FAILED");
        expect(non200Result.reason).toBe("siteverify_non_200");
      }

      // D. `success: false` -> fail-closed 403
      const rejectedResult = await verifyTurnstileAssertion({
        token: "cf_turnstile_rejected_token_0014",
        expectedAction: "create_hold",
        secret: TEST_TURNSTILE_SECRET,
        allowedHostnamesRaw: "eventos.now",
        environment: "production",
        replayStore: new InMemoryTurnstileReplayStore(),
        fetchImpl: async () =>
          Response.json({
            success: false,
            action: "create_hold",
            hostname: "eventos.now",
            "error-codes": ["invalid-input-response"],
          }),
      });
      expect(rejectedResult.ok).toBe(false);
      if (!rejectedResult.ok) {
        expect(rejectedResult.code).toBe("TURNSTILE_VERIFICATION_FAILED");
        expect(rejectedResult.reason).toBe("siteverify_rejected");
      }

      // E. Timeout `AbortSignal.timeout` -> fail-closed 403
      const timeoutFetch: TurnstileFetchLike = (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
          });
        });

      const timeoutResult = await verifyTurnstileAssertion({
        token: "cf_turnstile_timeout_token_0015",
        expectedAction: "create_hold",
        secret: TEST_TURNSTILE_SECRET,
        allowedHostnamesRaw: "eventos.now",
        environment: "production",
        replayStore: new InMemoryTurnstileReplayStore(),
        fetchImpl: timeoutFetch,
        timeoutMs: 60,
      });
      expect(timeoutResult.ok).toBe(false);
      if (!timeoutResult.ok) {
        expect(timeoutResult.code).toBe("TURNSTILE_VERIFICATION_FAILED");
        expect(timeoutResult.reason).toBe("siteverify_network_or_timeout");
      }

      // F. Secreto ausente en middleware -> fail-closed 403
      const noSecretApp = buildProtectedApp({
        fetchImpl: async () =>
          Response.json({ success: true, action: "create_hold", hostname: "eventos.now" }),
      });
      const noSecretRes = await noSecretApp.request(
        "https://api.eventos.now/protected",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Turnstile-Token": "cf_turnstile_missing_secret_token_0016",
          },
          body: JSON.stringify({}),
        },
        BASE_ENV,
      );
      expect(noSecretRes.status).toBe(403);
      expect(apiErrorEnvelopeSchema.parse(await noSecretRes.json()).error.code).toBe(
        "TURNSTILE_VERIFICATION_FAILED",
      );

      // G. Token dummy oficial de Cloudflare (`XXXX.DUMMY.TOKEN.XXXX`) SOLO se acepta en `development` sin secreto;
      //    en `production`, `staging`, `test` o cuando existe `TURNSTILE_SECRET` siempre es 403 fail-closed.
      const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";
      const devDummyOk = await verifyTurnstileAssertion({
        token: dummyToken,
        expectedAction: "hold_create",
        secret: undefined,
        allowedHostnamesRaw: "eventos.now,localhost,127.0.0.1",
        environment: "development",
        replayStore: new InMemoryTurnstileReplayStore(),
      });
      expect(devDummyOk.ok).toBe(true);

      for (const blockedEnv of ["production", "staging", "test", undefined] as const) {
        const blockedRes = await verifyTurnstileAssertion({
          token: dummyToken,
          expectedAction: "hold_create",
          secret: undefined,
          allowedHostnamesRaw: "eventos.now,localhost",
          environment: blockedEnv,
          replayStore: new InMemoryTurnstileReplayStore(),
        });
        expect(blockedRes.ok).toBe(false);
      }

      // Incluso en `development`, si `TURNSTILE_SECRET` está configurado, NO salta `siteverify`
      let devWithSecretCalledSiteverify = false;
      const devWithSecretRes = await verifyTurnstileAssertion({
        token: dummyToken,
        expectedAction: "hold_create",
        secret: TEST_TURNSTILE_SECRET,
        allowedHostnamesRaw: "eventos.now,localhost",
        environment: "development",
        replayStore: new InMemoryTurnstileReplayStore(),
        fetchImpl: async () => {
          devWithSecretCalledSiteverify = true;
          return Response.json({ success: false, action: "", hostname: "example.com" });
        },
      });
      expect(devWithSecretCalledSiteverify).toBe(true);
      expect(devWithSecretRes.ok).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  });
});
