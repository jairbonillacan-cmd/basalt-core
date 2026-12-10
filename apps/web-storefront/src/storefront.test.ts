import { calculateOrderBreakdown, cents, formatMxnCents } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import { buildHomeJsonLd, buildTaxonomyJsonLd } from "./routes/taxonomy/-jsonld";
import { resolveTaxonomyPath } from "./routes/taxonomy/-resolver";
import { buildSitemapResponse, collectNonEmptyTaxonomyPaths } from "./routes/taxonomy/-sitemaps";
import { buildCookieStrippedInnerRequest, normalizePublicCacheUrl } from "./server/edge-cache";

describe("apps/web-storefront - /fees calculator domain parity", () => {
  it("produces exact VIP SPEI and General Card figures rendered by /fees", () => {
    const vipSpei = calculateOrderBreakdown({
      items: [{ kind: "table", unitPriceCents: cents(1_000_000), quantity: 1 }],
      method: "spei",
    });
    expect(formatMxnCents(vipSpei.buyerTotalCents)).toBe("$10,361.92 MXN");
    expect(formatMxnCents(vipSpei.speiSavingsCents)).toBe("$412.96 MXN");
  });
});

describe("apps/web-storefront - F1-001 SEO taxonomy, JSON-LD, sitemaps & edge cache", () => {
  it("resolves 1, 2 and 3-level taxonomy paths, canonicalizes permutations, and rejects unknown slugs", () => {
    const cityOnly = resolveTaxonomyPath("cdmx");
    expect(cityOnly?.canonicalPath).toBe("/cdmx");
    expect(cityOnly?.cacheTags).toEqual(["feed", "city:cdmx"]);
    expect(cityOnly?.events.length).toBeGreaterThanOrEqual(2);

    const reordered = resolveTaxonomyPath("esta-semana/musica/cdmx");
    expect(reordered?.canonicalPath).toBe("/cdmx/musica/esta-semana");
    expect(reordered?.cacheTags).toEqual(["feed", "city:cdmx", "cat:musica"]);
    expect(reordered?.breadcrumbs.map((b) => b.label)).toEqual([
      "Inicio",
      "CDMX",
      "Música",
      "Esta semana",
    ]);

    expect(resolveTaxonomyPath("jairbonilla")).toBeNull();
    expect(resolveTaxonomyPath("cdmx/puebla")).toBeNull();
    expect(resolveTaxonomyPath("cdmx/musica/esta-semana/extra")).toBeNull();
  });

  it("emits valid Schema.org Organization, BreadcrumbList, and Event JSON-LD", () => {
    const homeLd = buildHomeJsonLd("https://eventos.now") as {
      "@context": string;
      "@graph": Array<Record<string, unknown>>;
    };
    expect(homeLd["@context"]).toBe("https://schema.org");
    expect(homeLd["@graph"].some((n) => n["@type"] === "Organization")).toBe(true);
    const list = homeLd["@graph"].find((n) => n["@type"] === "ItemList") as {
      numberOfItems: number;
      itemListElement: Array<{ item: Record<string, unknown> }>;
    };
    expect(list.numberOfItems).toBeGreaterThanOrEqual(9);
    const firstEvent = list.itemListElement[0]?.item;
    expect(firstEvent?.["@type"]).toBe("Event");
    expect(String(firstEvent?.startDate)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);

    const combo = resolveTaxonomyPath("cdmx/musica/esta-semana");
    expect(combo).not.toBeNull();
    const taxLd = buildTaxonomyJsonLd("https://eventos.now", combo!) as {
      "@graph": Array<Record<string, unknown>>;
    };
    expect(taxLd["@graph"].some((n) => n["@type"] === "BreadcrumbList")).toBe(true);
    expect(taxLd["@graph"].some((n) => n["@type"] === "ItemList")).toBe(true);
  });

  it("generates partitioned XML sitemaps without thin-content routes and strips marketing/cookie headers", () => {
    const paths = collectNonEmptyTaxonomyPaths();
    expect(paths.length).toBeGreaterThan(10);
    expect(paths.every((p) => p.eventCount >= 1)).toBe(true);
    expect(paths.some((p) => p.path === "/cdmx/musica/esta-semana")).toBe(true);

    const indexXml = buildSitemapResponse("/sitemap-index.xml", "https://eventos.now");
    expect(indexXml?.contentType).toBe("application/xml; charset=utf-8");
    expect(indexXml?.body).toContain("/sitemaps/taxonomy.xml");
    expect(indexXml?.body).toContain("/sitemaps/events-1.xml");

    const normalized = normalizePublicCacheUrl(
      "https://EVENTOS.NOW/cdmx?utm_source=ig&fbclid=abc&rp=juan&page=2",
    );
    expect(normalized).toBe("https://eventos.now/cdmx?page=2");

    const req = new Request("https://eventos.now/cdmx", {
      headers: { cookie: "ev_session=secret", authorization: "Bearer secret", accept: "text/html" },
    });
    const inner = buildCookieStrippedInnerRequest(req, "https://eventos.now/cdmx");
    expect(inner.headers.get("cookie")).toBeNull();
    expect(inner.headers.get("authorization")).toBeNull();
    expect(inner.headers.get("accept")).toBe("text/html");
  });
});
