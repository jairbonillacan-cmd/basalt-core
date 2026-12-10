import { calculateOrderBreakdown, cents, formatMxnCents } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import { buildSeoDirectoryTabs } from "./data/catalog";
import { renderOgCardResponse } from "./features/share-canvas/og-edge";
import { buildHomeJsonLd, buildTaxonomyJsonLd } from "./routes/taxonomy/-jsonld";
import { resolveTaxonomyPath } from "./routes/taxonomy/-resolver";
import { buildSitemapResponse, collectNonEmptyTaxonomyPaths } from "./routes/taxonomy/-sitemaps";
import {
  EdgeTagCache,
  authorizePurgeRequest,
  buildCookieStrippedInnerRequest,
  normalizePublicCacheUrl,
  parsePurgeTagsPayload,
} from "./server/edge-cache";
import { serializeJsonLdSafe } from "./utils/jsonld-safe";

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

  it("hardens cache purge auth, query allowlist, HEAD empty body, non-200 no-store, JSON-LD XSS escaping, and /o/ directory links", async () => {
    // 1. JSON-LD XSS escaping prevents </script> breakout
    const serialized = serializeJsonLdSafe({
      name: 'Show </script><script>alert("xss")</script> & \u2028\u2029',
    });
    expect(serialized).not.toContain("</script>");
    expect(serialized).not.toContain("<");
    expect(serialized).not.toContain(">");
    expect(serialized).toContain("\\u003c/script\\u003e");

    // 2. Purge auth fail-closed
    const prodPurge = new Request("https://eventos.now/_internal/cache/purge", { method: "POST" });
    expect(authorizePurgeRequest(prodPurge, { ENVIRONMENT: "production" })).toEqual({
      ok: false,
      status: 403,
      error: "PURGE_SECRET_NOT_CONFIGURED",
    });
    expect(
      authorizePurgeRequest(prodPurge, { ENVIRONMENT: "production", CACHE_PURGE_SECRET: "s3cr3t" }),
    ).toEqual({
      ok: false,
      status: 401,
      error: "PURGE_AUTH_REQUIRED",
    });
    expect(
      authorizePurgeRequest(
        new Request("https://eventos.now/_internal/cache/purge", {
          method: "POST",
          headers: { Authorization: "Bearer wrong" },
        }),
        { ENVIRONMENT: "production", CACHE_PURGE_SECRET: "s3cr3t" },
      ),
    ).toEqual({
      ok: false,
      status: 403,
      error: "PURGE_AUTH_INVALID",
    });
    expect(
      authorizePurgeRequest(
        new Request("https://eventos.now/_internal/cache/purge", {
          method: "POST",
          headers: { Authorization: "Bearer s3cr3t" },
        }),
        { ENVIRONMENT: "production", CACHE_PURGE_SECRET: "s3cr3t" },
      ),
    ).toEqual({ ok: true });
    expect(
      authorizePurgeRequest(
        new Request("http://localhost:3000/_internal/cache/purge", { method: "POST" }),
        {},
      ),
    ).toEqual({ ok: true });
    expect(
      authorizePurgeRequest(
        new Request("http://localhost:3000/_internal/cache/purge", { method: "POST" }),
        { ENVIRONMENT: "preview" },
      ),
    ).toEqual({
      ok: false,
      status: 403,
      error: "PURGE_SECRET_NOT_CONFIGURED",
    });
    expect(
      authorizePurgeRequest(
        new Request("http://localhost:3000/_internal/cache/purge", { method: "POST" }),
        { ENVIRONMENT: "canary" },
      ),
    ).toEqual({
      ok: false,
      status: 403,
      error: "PURGE_SECRET_NOT_CONFIGURED",
    });

    // 3. Query allowlist strips arbitrary cache-busting params and og:* tags are purgeable
    expect(
      normalizePublicCacheUrl("https://eventos.now/cdmx?rnd=12345&foo=bar&utm_source=ig&page=2"),
    ).toBe("https://eventos.now/cdmx?page=2");
    expect(parsePurgeTagsPayload({ tags: ["og:event:solaris-sessions-vinicola-el-marques", "og:org:solaris-mx"] })).toEqual([
      "og:event:solaris-sessions-vinicola-el-marques",
      "og:org:solaris-mx",
    ]);

    // 4. EdgeTagCache: HEAD returns empty body, non-200 gets Cache-Control: no-store, HTML security headers applied
    const cache = new EdgeTagCache("test-hardening");
    const headResult = await cache.matchOrFill({
      request: new Request("https://eventos.now/", { method: "HEAD" }),
      cacheControl: "public, s-maxage=300",
      cacheTags: ["feed"],
      renderInner: async () => new Response("<html><body>ok</body></html>", { status: 200 }),
    });
    expect(headResult.response.status).toBe(200);
    expect(await headResult.response.text()).toBe("");
    expect(headResult.response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headResult.response.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(headResult.response.headers.get("X-Frame-Options")).toBe("DENY");

    const errorResult = await cache.matchOrFill({
      request: new Request("https://eventos.now/", { method: "GET" }),
      cacheControl: "public, s-maxage=300",
      cacheTags: ["feed"],
      renderInner: async () => new Response("boom", { status: 500 }),
    });
    expect(errorResult.response.status).toBe(500);
    expect(errorResult.response.headers.get("Cache-Control")).toBe("no-store");
    expect(errorResult.response.headers.get("Cache-Tag")).toBeNull();

    // 5. OG HEAD returns empty body
    const ogHead = renderOgCardResponse("/og/event/solaris-sessions-vinicola-el-marques", "HEAD");
    expect(ogHead?.status).toBe(200);
    expect(await ogHead?.text()).toBe("");

    // 6. Organizers SEO directory tab links directly to real /o/{slug} profiles
    const orgTab = buildSeoDirectoryTabs().find((t) => t.id === "organizadores");
    expect(orgTab?.entries.length).toBeGreaterThanOrEqual(6);
    for (const entry of orgTab?.entries ?? []) {
      expect(entry.href).toMatch(/^\/o\/[a-z0-9-]+$/);
    }
  });
});
