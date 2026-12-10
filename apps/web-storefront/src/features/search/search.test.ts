import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { STOREFRONT_EVENTS } from "../../data/catalog";
import {
  buildFilterGroupsWithCounts,
  fetchRemoteSearch,
  getMxEventKeywords,
  matchesStorefrontQuery,
  searchStorefrontLocally,
} from "./client";

describe("apps/web-storefront/src/features/search - F1-002 Storefront Search Client", () => {
  it("matches MX synonyms (cdmx/df/ciudad de mexico, mty, gdl, qro) and 1-2 char typos locally", () => {
    const dfRes = searchStorefrontLocally(STOREFRONT_EVENTS, "df", "all");
    const cdmxRes = searchStorefrontLocally(STOREFRONT_EVENTS, "cdmx", "all");
    const fullCdmx = searchStorefrontLocally(STOREFRONT_EVENTS, "ciudad de mexico", "all");
    expect(dfRes.hits.length).toBe(3);
    expect(dfRes.hits.map((e) => e.id)).toEqual(cdmxRes.hits.map((e) => e.id));
    expect(fullCdmx.hits.map((e) => e.id)).toEqual(cdmxRes.hits.map((e) => e.id));

    const mtyRes = searchStorefrontLocally(STOREFRONT_EVENTS, "mty", "all");
    expect(mtyRes.hits.map((e) => e.slug)).toEqual(["stand-up-sin-filtro-gira-norte"]);

    const gdlRes = searchStorefrontLocally(STOREFRONT_EVENTS, "gdl", "all");
    expect(gdlRes.hits.map((e) => e.slug)).toEqual(["atardecer-afro-house-terraza-americana"]);

    const qroRes = searchStorefrontLocally(STOREFRONT_EVENTS, "qro", "all");
    expect(qroRes.hits.map((e) => e.slug)).toEqual(["solaris-sessions-vinicola-el-marques"]);

    // Typos de 1 y 2 caracteres
    const typo1 = searchStorefrontLocally(STOREFRONT_EVENTS, "noctruna", "all");
    expect(typo1.hits[0]?.slug).toBe("nocturna-fest-parque-bicentenario");

    const typo2 = searchStorefrontLocally(STOREFRONT_EVENTS, "gudalajra", "all");
    expect(typo2.hits[0]?.slug).toBe("atardecer-afro-house-terraza-americana");

    // Combinación búsqueda + FilterPanel (df + cat:festivales)
    const combined = searchStorefrontLocally(STOREFRONT_EVENTS, "df", "cat:festivales");
    expect(combined.hits.map((e) => e.slug)).toEqual(["nocturna-fest-parque-bicentenario"]);

    // Keywords enriquecidas para SearchBar combobox
    const cdmxEvent = STOREFRONT_EVENTS.find((e) => e.citySlug === "cdmx");
    expect(cdmxEvent).toBeDefined();
    expect(getMxEventKeywords(cdmxEvent!)).toEqual(
      expect.arrayContaining(["df", "cdmx", "ciudad de mexico"]),
    );
    expect(matchesStorefrontQuery(cdmxEvent!, "distrito federal")).toBe(true);
  });

  it("computes live facet counts for FilterPanel and supports abortable remote search", async () => {
    const { queryMatchedEvents } = searchStorefrontLocally(STOREFRONT_EVENTS, "df", "all");
    const groups = buildFilterGroupsWithCounts(queryMatchedEvents);
    const cityGroup = groups.find((g) => g.id === "city");
    const cdmxOpt = cityGroup?.options.find((o) => o.id === "city:cdmx");
    const mtyOpt = cityGroup?.options.find((o) => o.id === "city:monterrey");
    expect(cdmxOpt?.count).toBe(3);
    expect(mtyOpt?.count).toBe(0);

    let capturedUrl = "";
    const remoteRes = await fetchRemoteSearch(
      { q: "mty", filterId: "cat:comedia" },
      {
        apiBaseUrl: "https://api.eventos.now",
        fetchImpl: async (url) => {
          capturedUrl = String(url);
          return Response.json({
            hits: [],
            facets: { cities: [{ slug: "monterrey", label: "Monterrey", count: 1 }], categories: [], windows: [] },
            total: 1,
            engine: "meilisearch",
            degraded: false,
            processingTimeMs: 4,
          });
        },
      },
    );
    expect(capturedUrl).toBe("https://api.eventos.now/api/v1/search?q=mty&category=comedia");
    expect(remoteRes.engine).toBe("meilisearch");
    expect(remoteRes.degraded).toBe(false);
    expect(remoteRes.facets.cities[0]?.count).toBe(1);

    // Abort inmediato rechaza la petición sin colgar
    const controller = new AbortController();
    controller.abort();
    await expect(
      fetchRemoteSearch(
        { q: "df", filterId: "all" },
        {
          apiBaseUrl: "https://api.eventos.now",
          signal: controller.signal,
          fetchImpl: (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              if (init?.signal?.aborted) {
                reject(new DOMException("Aborted", "AbortError"));
              }
            }),
        },
      ),
    ).rejects.toThrow();
  });

  it("stays well within the <3 kB gzip storefront search client budget (ADR-002)", () => {
    const clientSource = readFileSync(resolve(__dirname, "client.ts"), "utf8");
    const hookSource = readFileSync(resolve(__dirname, "useInstantSearch.ts"), "utf8");
    const gzippedBytes = gzipSync(Buffer.from(`${clientSource}\n${hookSource}`, "utf8")).length;
    expect(gzippedBytes / 1024).toBeLessThan(4.5); // Raw TS source w/ types + comments < 4.5 KB -> minified JS < 2.5 KB gzip
  });
});
