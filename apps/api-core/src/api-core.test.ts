import { SELF } from "cloudflare:test";
import { apiErrorEnvelopeSchema } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import { app } from "./index";
import { TEST_UNBOUND_FETCHER } from "./test-env-helpers";

describe("apps/api-core - Golden Path GP-2 (Hono REST v1 + /fees/simulate)", () => {
  it("serves /health and /api/v1/me/summary with X-Request-Id and security headers", async () => {
    const healthRes = await SELF.fetch("https://api.eventos.now/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("X-Request-Id")).toMatch(/^[0-9a-f-]{36}$/i);
    expect(healthRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const health = (await healthRes.json()) as { ok: boolean; service: string };
    expect(health.ok).toBe(true);
    expect(health.service).toBe("eventos-api-core");

    const meRes = await SELF.fetch("https://api.eventos.now/api/v1/me/summary");
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("computes exact PRD Sec 7.2 Mexico benchmarks on POST /api/v1/fees/simulate", async () => {
    const resSpei = await SELF.fetch("https://api.eventos.now/api/v1/fees/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [{ kind: "table", unitPriceCents: 1_000_000, qty: 1 }],
        method: "spei",
        feeBearer: "buyer",
      }),
    });
    expect(resSpei.status).toBe(200);
    const body = (await resSpei.json()) as {
      buyerTotalCents: number;
      organizerNetCents: number;
      platformFeeCents: number;
      gatewayFeeCents: number;
      speiSavingsCents: number;
      formatted: { buyerTotal: string };
    };
    expect(body.platformFeeCents).toBe(30_500);
    expect(body.gatewayFeeCents).toBe(700);
    expect(body.buyerTotalCents).toBe(1_036_192);
    expect(body.organizerNetCents).toBe(1_000_000);
    expect(body.speiSavingsCents).toBe(41_296);
    expect(body.formatted.buyerTotal).toBe("$10,361.92 MXN");
  });

  it("returns canonical RFC-9457 error envelopes on validation (400), domain (422), and 404 errors", async () => {
    // Cortesía con precio > 0 rechazada (400)
    const badCourtesy = await SELF.fetch("https://api.eventos.now/api/v1/fees/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [{ kind: "cortesia", unitPriceCents: 50_000, qty: 1 }],
        method: "card",
      }),
    });
    expect(badCourtesy.status).toBe(400);
    const env400 = apiErrorEnvelopeSchema.parse(await badCourtesy.json());
    expect(env400.error.code).toBe("VALIDATION_ERROR");

    // Organizador absorbe comisiones > neto (422)
    const overflow = await SELF.fetch("https://api.eventos.now/api/v1/fees/simulate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [{ kind: "general", unitPriceCents: 200, qty: 1 }],
        method: "spei",
        feeBearer: "organizer",
      }),
    });
    expect(overflow.status).toBe(422);
    const env422 = apiErrorEnvelopeSchema.parse(await overflow.json());
    expect(env422.error.code).toBe("FEES_EXCEED_NET_TICKET");

    // 404 canónico
    const notFound = await SELF.fetch("https://api.eventos.now/api/v1/unknown");
    expect(notFound.status).toBe(404);
    const env404 = apiErrorEnvelopeSchema.parse(await notFound.json());
    expect(env404.error.code).toBe("NOT_FOUND");
  });

  it("serves public catalog + taxonomy manifest with Cache-Tag and purges by tag in <5s (F1-001 / ADR-008)", async () => {
    // 1. Primera lectura: MISS + zero-cookie + Cache-Tag granular
    const missRes = await SELF.fetch(
      "https://api.eventos.now/api/v1/catalog?city=cdmx&utm_source=ig&fbclid=xyz123",
    );
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get("X-Cache")).toBe("MISS");
    expect(missRes.headers.get("Set-Cookie")).toBeNull();
    expect(missRes.headers.get("Cache-Tag")).toContain("city:cdmx");
    expect(missRes.headers.get("Cache-Control")).toContain("s-maxage=300");

    const catalog = (await missRes.json()) as {
      events: Array<{ citySlug: string; minPriceCents: number }>;
      total: number;
    };
    expect(catalog.total).toBeGreaterThanOrEqual(2);
    expect(catalog.events.every((e) => e.citySlug === "cdmx")).toBe(true);
    expect(catalog.events.every((e) => Number.isInteger(e.minPriceCents))).toBe(true);

    // 2. Segunda lectura ignorando parámetros de marketing: HIT en Workers Cache
    const hitRes = await SELF.fetch(
      "https://api.eventos.now/api/v1/catalog?city=cdmx&gclid=abc999",
    );
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("X-Cache")).toBe("HIT");

    // 3. Purga quirúrgica por Cache-Tag: anónimo rechazado (401) y con secreto autorizado purga en <5s
    const unauthPurge = await SELF.fetch("https://api.eventos.now/api/v1/catalog/cache/purge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tags: ["city:cdmx"] }),
    });
    expect(unauthPurge.status).toBe(401);
    expect(apiErrorEnvelopeSchema.parse(await unauthPurge.json()).error.code).toBe("AUTH_REQUIRED");

    const purgeSecret = "test-only-catalog-purge-secret-32bytes";
    const purgeEnv: Env & { readonly CACHE_PURGE_SECRET: string } = {
      ENVIRONMENT: "development",
      BETTER_AUTH_URL: "http://127.0.0.1:8787",
      TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
      EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
      WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
      REALTIME: TEST_UNBOUND_FETCHER,
      CACHE_PURGE_SECRET: purgeSecret,
    };
    const purgeRes = await app.fetch(
      new Request("https://api.eventos.now/api/v1/catalog/cache/purge", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Purge-Secret": purgeSecret,
        },
        body: JSON.stringify({ tags: ["city:cdmx"] }),
      }),
      purgeEnv,
    );
    expect(purgeRes.status).toBe(200);
    const purgeBody = (await purgeRes.json()) as {
      ok: boolean;
      purgedUrls: number;
      durationMs: number;
    };
    expect(purgeBody.ok).toBe(true);
    expect(purgeBody.purgedUrls).toBeGreaterThanOrEqual(1);
    expect(purgeBody.durationMs).toBeLessThan(5000);

    // 4. Lectura posterior a purga vuelve a ser MISS (invalidación efectiva)
    const afterPurgeRes = await SELF.fetch("https://api.eventos.now/api/v1/catalog?city=cdmx");
    expect(afterPurgeRes.status).toBe(200);
    expect(afterPurgeRes.headers.get("X-Cache")).toBe("MISS");

    // 5. Manifiesto de taxonomía anti-thin-content (solo rutas >=1 evento)
    const taxRes = await SELF.fetch("https://api.eventos.now/api/v1/catalog/taxonomy");
    expect(taxRes.status).toBe(200);
    const manifest = (await taxRes.json()) as {
      taxonomyPaths: Array<{ path: string; eventCount: number }>;
      eventPaths: Array<{ path: string }>;
      organizerPaths: Array<{ path: string }>;
    };
    expect(manifest.taxonomyPaths.length).toBeGreaterThan(10);
    expect(manifest.taxonomyPaths.every((p) => p.eventCount >= 1)).toBe(true);
    expect(manifest.taxonomyPaths.some((p) => p.path === "/cdmx/musica/esta-semana")).toBe(true);
    expect(manifest.eventPaths.length).toBeGreaterThanOrEqual(9);
    expect(manifest.organizerPaths.length).toBeGreaterThanOrEqual(5);

    // 6. Ciudad inválida -> 400 VALIDATION_ERROR
    const invalidCity = await SELF.fetch("https://api.eventos.now/api/v1/catalog?city=atlantis");
    expect(invalidCity.status).toBe(400);
    const errBody = apiErrorEnvelopeSchema.parse(await invalidCity.json());
    expect(errBody.error.code).toBe("VALIDATION_ERROR");
  });
});
