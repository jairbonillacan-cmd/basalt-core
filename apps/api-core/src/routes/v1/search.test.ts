import { apiErrorEnvelopeSchema } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import { TEST_UNBOUND_FETCHER } from "../../test-env-helpers";
import {
  loadDefaultCatalogSearchEvents,
  type FetchLike,
  type SearchResponseDto,
} from "../../adapters/search";
import { createSearchRoutes, searchCatalogEvents } from "./search";

const BASE_ENV: Env = {
  ENVIRONMENT: "development",
  BETTER_AUTH_URL: "http://127.0.0.1:8787",
  TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
  EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
  WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
  REALTIME: TEST_UNBOUND_FETCHER,
};

describe("apps/api-core/src/routes/v1/search - GET /api/v1/search (F1-002)", () => {
  it("resolves MX synonyms (cdmx/df/ciudad de mexico, mty, gdl, qro) and typos in <25ms via fallback engine", async () => {
    const router = createSearchRoutes({ disableEdgeCache: true });
    // Warm-up único para evitar contar inicialización lazy/JIT de ruta en runners CI de 2 vCPUs
    await router.request("https://api.eventos.now/?q=cdmx", {}, BASE_ENV);

    const dfRes = await router.request("https://api.eventos.now/?q=df", {}, BASE_ENV);
    expect(dfRes.status).toBe(200);
    expect(dfRes.headers.get("Set-Cookie")).toBeNull();
    expect(dfRes.headers.get("X-Search-Engine")).toBe("sql_fallback");
    expect(dfRes.headers.get("X-Search-Degraded")).toBe("true");
    const dfBody = (await dfRes.json()) as SearchResponseDto;
    expect(dfBody.engine).toBe("sql_fallback");
    expect(dfBody.degraded).toBe(true);
    expect(dfBody.processingTimeMs).toBeLessThan(25);
    expect(dfBody.total).toBeGreaterThanOrEqual(3);
    expect(dfBody.hits.every((h) => h.citySlug === "cdmx")).toBe(true);

    // Equivalencia exacta entre "df", "cdmx" y "ciudad de mexico"
    const cdmxRes = await router.request("https://api.eventos.now/?q=ciudad%20de%20mexico", {}, BASE_ENV);
    expect(cdmxRes.status).toBe(200);
    const cdmxBody = (await cdmxRes.json()) as SearchResponseDto;
    expect(cdmxBody.hits.map((h) => h.id)).toEqual(dfBody.hits.map((h) => h.id));
    expect(cdmxBody.processingTimeMs).toBeLessThan(25);

    // Tolerancia a typos + sinónimos MX ("monterey comdia" -> Stand-Up en Monterrey)
    const typoRes = await router.request(
      "https://api.eventos.now/?q=monterey%20comdia",
      {},
      BASE_ENV,
    );
    expect(typoRes.status).toBe(200);
    const typoBody = (await typoRes.json()) as SearchResponseDto;
    expect(typoBody.hits[0]?.slug).toBe("stand-up-sin-filtro-gira-norte");
    expect(typoBody.processingTimeMs).toBeLessThan(25);

    // Filtro ?city=mty (alias MX en parámetro estructurado) + facetas
    const aliasCityRes = await router.request("https://api.eventos.now/?city=mty", {}, BASE_ENV);
    expect(aliasCityRes.status).toBe(200);
    const aliasCityBody = (await aliasCityRes.json()) as SearchResponseDto;
    expect(aliasCityBody.total).toBe(1);
    expect(aliasCityBody.hits[0]?.citySlug).toBe("monterrey");
    expect(aliasCityBody.facets.cities.length).toBeGreaterThanOrEqual(5);
  });

  it("caches healthy Meilisearch responses 30s in Workers Cache and degrades without HTTP 500 on Meilisearch failure/timeout", async () => {
    const seedHit = loadDefaultCatalogSearchEvents()[0];
    expect(seedHit).toBeDefined();

    let meiliCalls = 0;
    const healthyFetch: FetchLike = async () => {
      meiliCalls += 1;
      return Response.json({
        hits: [seedHit],
        estimatedTotalHits: 1,
        processingTimeMs: 3,
        facetDistribution: {
          citySlug: { queretaro: 1 },
          categorySlug: { musica: 1 },
          windowSlug: { "este-mes": 1 },
        },
      });
    };

    const liveRouter = createSearchRoutes({
      envOverride: {
        ENVIRONMENT: "development",
        MEILISEARCH_URL: "https://meili.internal.eventos.now",
        MEILISEARCH_API_KEY: "test_key",
      },
      fetchImpl: healthyFetch,
    });

    // 1. Primera consulta: MISS -> Meilisearch live (engine="meilisearch", degraded=false)
    const missRes = await liveRouter.request(
      "https://api.eventos.now/?q=QRO&utm_source=ig&fbclid=abc123",
      {},
      BASE_ENV,
    );
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get("X-Cache")).toBe("MISS");
    expect(missRes.headers.get("Cache-Control")).toContain("s-maxage=30");
    expect(missRes.headers.get("X-Search-Engine")).toBe("meilisearch");
    expect(missRes.headers.get("X-Search-Degraded")).toBe("false");
    const missBody = (await missRes.json()) as SearchResponseDto;
    expect(missBody.engine).toBe("meilisearch");
    expect(missBody.degraded).toBe(false);
    expect(missBody.processingTimeMs).toBeLessThan(25);
    expect(meiliCalls).toBe(1);

    // 2. Segunda consulta ignorando mayúsculas y params de marketing: HIT en Workers Cache
    const hitRes = await liveRouter.request(
      "https://api.eventos.now/?q=qro&gclid=zzz999",
      {},
      BASE_ENV,
    );
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("X-Cache")).toBe("HIT");
    expect(meiliCalls).toBe(1);

    // 3. Caída con timeout de Meilisearch -> jamás HTTP 500, devuelve sql_fallback + degraded=true
    const timeoutFetch: FetchLike = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Timeout", "TimeoutError"));
        });
      });

    const failingRouter = createSearchRoutes({
      envOverride: {
        ENVIRONMENT: "development",
        MEILISEARCH_URL: "https://meili-down.internal.eventos.now",
      },
      timeoutMs: 50,
      fetchImpl: timeoutFetch,
      disableEdgeCache: true,
    });

    const degradedRes = await failingRouter.request(
      "https://api.eventos.now/?q=df&category=festivales",
      {},
      BASE_ENV,
    );
    expect(degradedRes.status).toBe(200);
    expect(degradedRes.headers.get("X-Search-Engine")).toBe("sql_fallback");
    expect(degradedRes.headers.get("X-Search-Degraded")).toBe("true");
    expect(degradedRes.headers.get("X-Cache")).toBe("BYPASS");
    const degradedBody = (await degradedRes.json()) as SearchResponseDto;
    expect(degradedBody.engine).toBe("sql_fallback");
    expect(degradedBody.degraded).toBe(true);
    expect(degradedBody.hits[0]?.slug).toBe("nocturna-fest-parque-bicentenario");
  });

  it("supports cursor pagination and rejects invalid params with canonical RFC-9457 400 envelopes", async () => {
    const page1 = await searchCatalogEvents({ limit: 2, offset: 0 });
    expect(page1.hits).toHaveLength(2);
    expect(page1.nextCursor).toBe("2");

    const page2 = await searchCatalogEvents({ limit: 2, cursor: page1.nextCursor ?? undefined });
    expect(page2.hits).toHaveLength(2);
    expect(page2.hits[0]?.id).not.toBe(page1.hits[0]?.id);

    const router = createSearchRoutes({ disableEdgeCache: true });

    const badCity = await router.request("https://api.eventos.now/?city=atlantis", {}, BASE_ENV);
    expect(badCity.status).toBe(400);
    const badCityErr = apiErrorEnvelopeSchema.parse(await badCity.json());
    expect(badCityErr.error.code).toBe("VALIDATION_ERROR");

    const badLimit = await router.request("https://api.eventos.now/?limit=500", {}, BASE_ENV);
    expect(badLimit.status).toBe(400);
    expect(apiErrorEnvelopeSchema.parse(await badLimit.json()).error.code).toBe("VALIDATION_ERROR");

    const badCursor = await router.request("https://api.eventos.now/?cursor=-1", {}, BASE_ENV);
    expect(badCursor.status).toBe(400);
    expect(apiErrorEnvelopeSchema.parse(await badCursor.json()).error.code).toBe("VALIDATION_ERROR");
  });
});
