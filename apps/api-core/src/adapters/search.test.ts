import { describe, expect, it } from "vitest";
import {
  MEILISEARCH_INDEX_SETTINGS,
  MEILISEARCH_MX_SYNONYMS,
  MeilisearchAdapter,
  SqlCatalogFallbackAdapter,
  damerauLevenshtein,
  executeSearchWithFallback,
  expandQuerySynonymGroups,
  loadDefaultCatalogSearchEvents,
  resolveCanonicalCitySlug,
  type CatalogFallbackSource,
  type FetchLike,
  type SearchEventCardDto,
} from "./search";

describe("apps/api-core/src/adapters/search - F1-002 Meilisearch + MX Synonyms + SQL Fallback", () => {
  it("exports bidirectional MX synonyms and ADR-008 typoTolerance settings for Meilisearch", () => {
    expect(MEILISEARCH_MX_SYNONYMS.cdmx).toEqual(
      expect.arrayContaining(["df", "ciudad de mexico", "distrito federal"]),
    );
    expect(MEILISEARCH_MX_SYNONYMS.df).toEqual(
      expect.arrayContaining(["cdmx", "ciudad de mexico"]),
    );
    expect(MEILISEARCH_MX_SYNONYMS.mty).toContain("monterrey");
    expect(MEILISEARCH_MX_SYNONYMS.gdl).toContain("guadalajara");
    expect(MEILISEARCH_MX_SYNONYMS.qro).toContain("queretaro");
    expect(MEILISEARCH_MX_SYNONYMS.slp).toContain("san luis potosi");
    expect(MEILISEARCH_MX_SYNONYMS["cd juarez"]).toContain("ciudad juarez");
    expect(MEILISEARCH_INDEX_SETTINGS.typoTolerance.minWordSizeForTypos).toEqual({
      oneTypo: 4,
      twoTypos: 8,
    });
    expect(resolveCanonicalCitySlug("DF")).toBe("cdmx");
    expect(resolveCanonicalCitySlug("Ciudad de México")).toBe("cdmx");
    expect(resolveCanonicalCitySlug("MTY")).toBe("monterrey");
    expect(resolveCanonicalCitySlug("GDL")).toBe("guadalajara");
    expect(resolveCanonicalCitySlug("QRO")).toBe("queretaro");
    expect(resolveCanonicalCitySlug("atlantis")).toBeNull();
  });

  it("matches MX synonyms (cdmx/df/ciudad de mexico, mty, gdl, qro) and 1-2 char typos in <25ms", async () => {
    const fallback = new SqlCatalogFallbackAdapter();
    // Warm-up único para evitar contar inicialización lazy/JIT del catálogo en la primera lectura
    await fallback.search({ q: "cdmx" });

    const dfRes = await fallback.search({ q: "df" });
    const cdmxRes = await fallback.search({ q: "cdmx" });
    const fullCdmxRes = await fallback.search({ q: "ciudad de mexico" });
    expect(dfRes.total).toBeGreaterThanOrEqual(3);
    expect(dfRes.hits.map((h) => h.id)).toEqual(cdmxRes.hits.map((h) => h.id));
    expect(fullCdmxRes.hits.map((h) => h.id)).toEqual(cdmxRes.hits.map((h) => h.id));
    expect(dfRes.processingTimeMs).toBeLessThan(25);

    const mtyRes = await fallback.search({ q: "mty comedia" });
    expect(mtyRes.hits[0]?.slug).toBe("stand-up-sin-filtro-gira-norte");
    expect(mtyRes.processingTimeMs).toBeLessThan(25);

    const gdlRes = await fallback.search({ q: "gdl rooftop" });
    expect(gdlRes.hits[0]?.slug).toBe("atardecer-afro-house-terraza-americana");

    const qroRes = await fallback.search({ q: "qro vinicola" });
    expect(qroRes.hits[0]?.slug).toBe("solaris-sessions-vinicola-el-marques");

    // Tolerancia a typos de 1 y 2 caracteres (incluyendo transposición)
    expect(damerauLevenshtein("noctruna", "nocturna", 2)).toBe(1);
    expect(damerauLevenshtein("gudalajra", "guadalajara", 2)).toBe(2);

    const typoTransposition = await fallback.search({ q: "noctruna" });
    expect(typoTransposition.hits[0]?.slug).toBe("nocturna-fest-parque-bicentenario");
    expect(typoTransposition.processingTimeMs).toBeLessThan(25);

    const typoTwoEdits = await fallback.search({ q: "gudalajra" });
    expect(typoTwoEdits.hits[0]?.slug).toBe("atardecer-afro-house-terraza-americana");
    expect(typoTwoEdits.processingTimeMs).toBeLessThan(25);

    const typoMonterrey = await fallback.search({ q: "monterey standup" });
    expect(typoMonterrey.hits[0]?.slug).toBe("stand-up-sin-filtro-gira-norte");

    const typoVinicola = await fallback.search({ q: "vincola" });
    expect(typoVinicola.hits[0]?.slug).toBe("solaris-sessions-vinicola-el-marques");
  });

  it("expands slp and cd juarez synonyms accurately without colliding with Col. Juarez in CDMX", async () => {
    const slots = expandQuerySynonymGroups("cd juarez rock");
    expect(slots[0]).toContain("ciudad juarez");
    expect(slots[0]).not.toContain("juarez");

    const customEvents: readonly SearchEventCardDto[] = [
      ...loadDefaultCatalogSearchEvents(),
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20260198",
        slug: "noches-de-indie-slp",
        title: "Noches de Indie · Teatro de la Paz",
        startsAt: "2026-12-22T20:00:00-06:00",
        endsAt: "2026-12-23T01:00:00-06:00",
        timezone: "America/Mexico_City",
        dateLabel: "Mar 22 Dic · 8:00 PM",
        venue: {
          name: "Teatro de la Paz",
          addressLine: "Villerías 205, Centro",
          cityLabel: "San Luis Potosí",
          stateLabel: "SLP",
          postalCode: "78000",
          countryCode: "MX",
        },
        citySlug: "slp",
        cityLabel: "San Luis Potosí",
        categorySlug: "musica",
        categoryLabel: "Música",
        windowSlug: "este-mes",
        organizer: {
          id: "019b04a2-8c1e-7a21-b410-9f4a20260098",
          slug: "centro-sonoro-slp",
          name: "Centro Sonoro",
          trustTier: 2,
        },
        status: "published",
        trending: false,
        trendingScore: 70,
        imageSrc: "/posters/poster-club-cdmx.webp",
        imageAlt: "Escenario en San Luis Potosí",
        accentColor: "#16a34a",
        currency: "MXN",
        minPriceCents: 40_000,
        keywords: ["indie", "san luis potosi"],
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20260199",
        slug: "frontera-sound-cd-juarez",
        title: "Frontera Sound · Paso del Norte",
        startsAt: "2026-12-23T21:00:00-07:00",
        endsAt: "2026-12-24T03:00:00-07:00",
        timezone: "America/Ciudad_Juarez",
        dateLabel: "Mié 23 Dic · 9:00 PM",
        venue: {
          name: "Centro Cultural Paso del Norte",
          addressLine: "Anillo Envolvente del Pronaf",
          cityLabel: "Ciudad Juárez",
          stateLabel: "CHIH",
          postalCode: "32315",
          countryCode: "MX",
        },
        citySlug: "ciudad-juarez",
        cityLabel: "Ciudad Juárez",
        categorySlug: "musica",
        categoryLabel: "Música",
        windowSlug: "este-mes",
        organizer: {
          id: "019b04a2-8c1e-7a21-b410-9f4a20260099",
          slug: "frontera-live",
          name: "Frontera Live",
          trustTier: 2,
        },
        status: "published",
        trending: false,
        trendingScore: 71,
        imageSrc: "/posters/trending-parking.webp",
        imageAlt: "Concierto en Ciudad Juárez",
        accentColor: "#2563eb",
        currency: "MXN",
        minPriceCents: 45_000,
        keywords: ["rock", "ciudad juarez", "frontera"],
      },
    ];

    const customSource: CatalogFallbackSource = {
      loadActiveEvents: () => customEvents,
    };
    const fallback = new SqlCatalogFallbackAdapter(customSource);

    const slpHits = await fallback.search({ q: "slp" });
    expect(slpHits.hits.map((h) => h.slug)).toEqual(["noches-de-indie-slp"]);

    const juarezHits = await fallback.search({ q: "cd juarez" });
    expect(juarezHits.hits.map((h) => h.slug)).toEqual(["frontera-sound-cd-juarez"]);
  });

  it("queries Meilisearch over native fetch with Bearer key and returns engine='meilisearch', degraded=false", async () => {
    const seedHit = loadDefaultCatalogSearchEvents()[1];
    expect(seedHit).toBeDefined();

    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody = "";

    const mockFetch: FetchLike = async (input, init) => {
      capturedUrl = String(input);
      const headers = new Headers(init?.headers);
      capturedAuth = headers.get("Authorization") ?? "";
      capturedBody = typeof init?.body === "string" ? init.body : "";
      return Response.json({
        hits: [seedHit],
        estimatedTotalHits: 1,
        processingTimeMs: 4,
        facetDistribution: {
          citySlug: { cdmx: 1 },
          categorySlug: { festivales: 1 },
          windowSlug: { "este-mes": 1 },
        },
      });
    };

    const res = await executeSearchWithFallback(
      { q: "df nocturna", city: "cdmx", limit: 10, offset: 0 },
      {
        env: {
          MEILISEARCH_URL: "https://search.eventos.now/",
          MEILISEARCH_API_KEY: "meili_search_key_test",
          MEILISEARCH_INDEX: "eventos_prod",
        },
        fetchImpl: mockFetch,
      },
    );

    expect(capturedUrl).toBe("https://search.eventos.now/indexes/eventos_prod/search");
    expect(capturedAuth).toBe("Bearer meili_search_key_test");
    expect(JSON.parse(capturedBody)).toMatchObject({
      q: "df nocturna",
      filter: ['(status = "published" OR status = "sold_out")', 'citySlug = "cdmx"'],
      limit: 10,
      offset: 0,
    });
    expect(res.engine).toBe("meilisearch");
    expect(res.degraded).toBe(false);
    expect(res.processingTimeMs).toBeLessThan(25);
    expect(res.total).toBe(1);
    expect(res.hits[0]?.slug).toBe("nocturna-fest-parque-bicentenario");
    expect(res.facets.cities).toEqual([{ slug: "cdmx", label: "CDMX", count: 1 }]);
  });

  it("degrades cleanly to sql_fallback with degraded=true when Meilisearch returns 503, network fails, or times out", async () => {
    // Caso 1: Meilisearch HTTP 503
    const http503Fetch: FetchLike = async () =>
      new Response("Service Unavailable", { status: 503 });

    const res503 = await executeSearchWithFallback(
      { q: "df" },
      {
        env: { MEILISEARCH_URL: "https://search.eventos.now" },
        fetchImpl: http503Fetch,
      },
    );
    expect(res503.engine).toBe("sql_fallback");
    expect(res503.degraded).toBe(true);
    expect(res503.total).toBeGreaterThanOrEqual(3);
    expect(res503.hits.every((h) => Number.isInteger(h.minPriceCents))).toBe(true);

    // Caso 2: Timeout de Meilisearch vía AbortSignal.timeout
    const slowFetch: FetchLike = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
        });
      });

    const resTimeout = await executeSearchWithFallback(
      { q: "mty" },
      {
        env: { MEILISEARCH_URL: "https://search.eventos.now" },
        timeoutMs: 60,
        fetchImpl: slowFetch,
      },
    );
    expect(resTimeout.engine).toBe("sql_fallback");
    expect(resTimeout.degraded).toBe(true);
    expect(resTimeout.hits[0]?.citySlug).toBe("monterrey");

    // Caso 3: Error de red / DNS
    const networkErrFetch: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    const adapter = new MeilisearchAdapter({
      baseUrl: "https://search.eventos.now",
      fetchImpl: networkErrFetch,
    });
    await expect(adapter.search({ q: "cdmx" })).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
  });

  it("blocks Meilisearch filter-injection attempts on city/category slugs before invoking fetch", async () => {
    let fetchCalled = false;
    const spyFetch: FetchLike = async () => {
      fetchCalled = true;
      return Response.json({ hits: [] });
    };

    const adapter = new MeilisearchAdapter({
      baseUrl: "https://search.eventos.now",
      fetchImpl: spyFetch,
    });

    await expect(
      adapter.search({ q: "cdmx", city: 'cdmx" OR status = "draft' }),
    ).rejects.toThrow(RangeError);
    await expect(
      adapter.search({ q: "musica", category: 'musica" OR 1 = 1' }),
    ).rejects.toThrow(RangeError);
    await expect(
      executeSearchWithFallback(
        { q: "df", city: "cdmx; DROP" },
        {
          env: { MEILISEARCH_URL: "https://search.eventos.now" },
          fetchImpl: spyFetch,
        },
      ),
    ).rejects.toThrow(RangeError);
    expect(fetchCalled).toBe(false);
  });
});
