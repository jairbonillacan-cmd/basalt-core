import { calculateOrderBreakdown, cents, formatMxnCents } from "@eventos/ticketing-domain";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const mockHandlerFetch = vi.hoisted(() =>
  vi.fn(async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    return new Response(`<html><body>rendered:${u.origin}${u.pathname}${u.search}</body></html>`, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }),
);

vi.mock("@tanstack/react-start/server-entry", () => ({
  default: {
    fetch: (req: Request) => mockHandlerFetch(req),
  },
}));

import storefrontServer from "./server";

class InMemoryCache implements Cache {
  readonly entries = new Map<string, Response>();

  private keyOf(request: RequestInfo | URL): string {
    if (typeof request === "string") return request;
    if (request instanceof URL) return request.toString();
    return request.url;
  }

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    const found = this.entries.get(this.keyOf(request));
    return found ? found.clone() : undefined;
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    this.entries.set(this.keyOf(request), response.clone());
  }

  async delete(request: RequestInfo | URL): Promise<boolean> {
    return this.entries.delete(this.keyOf(request));
  }

  async add(_request: RequestInfo | URL): Promise<void> {}
  async addAll(_requests: RequestInfo[]): Promise<void> {}
  async keys(): Promise<readonly Request[]> {
    return Array.from(this.entries.keys(), (u) => new Request(u));
  }
  async matchAll(): Promise<readonly Response[]> {
    return Array.from(this.entries.values(), (r) => r.clone());
  }
}

class InMemoryCacheStorage implements CacheStorage {
  readonly stores = new Map<string, InMemoryCache>();

  async open(cacheName: string): Promise<Cache> {
    let store = this.stores.get(cacheName);
    if (!store) {
      store = new InMemoryCache();
      this.stores.set(cacheName, store);
    }
    return store;
  }

  async has(cacheName: string): Promise<boolean> {
    return this.stores.has(cacheName);
  }

  async delete(cacheName: string): Promise<boolean> {
    return this.stores.delete(cacheName);
  }

  async keys(): Promise<string[]> {
    return Array.from(this.stores.keys());
  }

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    for (const store of this.stores.values()) {
      const hit = await store.match(request);
      if (hit) return hit;
    }
    return undefined;
  }
}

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
        { ENVIRONMENT: "development" },
      ),
    ).toEqual({ ok: true });
    expect(
      authorizePurgeRequest(
        new Request("http://localhost:3000/_internal/cache/purge", { method: "POST" }),
        { ENVIRONMENT: "test" },
      ),
    ).toEqual({ ok: true });
    // AUD3-09: ENVIRONMENT ausente/vacío falla cerrado incluso en loopback
    expect(
      authorizePurgeRequest(
        new Request("http://localhost:3000/_internal/cache/purge", { method: "POST" }),
        {},
      ),
    ).toEqual({
      ok: false,
      status: 403,
      error: "PURGE_SECRET_NOT_CONFIGURED",
    });
    expect(
      authorizePurgeRequest(
        new Request("http://localhost:3000/_internal/cache/purge", { method: "POST" }),
        undefined,
      ),
    ).toEqual({
      ok: false,
      status: 403,
      error: "PURGE_SECRET_NOT_CONFIGURED",
    });
    expect(
      authorizePurgeRequest(
        new Request("http://localhost:3000/_internal/cache/purge", { method: "POST" }),
        { ENVIRONMENT: "   " },
      ),
    ).toEqual({
      ok: false,
      status: 403,
      error: "PURGE_SECRET_NOT_CONFIGURED",
    });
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

describe("apps/web-storefront - Track D security remediations (AUD3-07, AUD3-08, AUD3-09)", () => {
  const originalCachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");

  const installInMemoryCaches = (): InMemoryCacheStorage => {
    const storage = new InMemoryCacheStorage();
    Object.defineProperty(globalThis, "caches", {
      value: storage,
      configurable: true,
      writable: true,
    });
    return storage;
  };

  afterEach(() => {
    mockHandlerFetch.mockClear();
    if (originalCachesDescriptor) {
      Object.defineProperty(globalThis, "caches", originalCachesDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "caches");
    }
  });

  it("AUD3-07: isolates custom-host cache keys from platform origin, preserves Vary: Host + Accept-Encoding, and strips unallowlisted queries before handler.fetch", async () => {
    const cacheStorage = installInMemoryCaches();
    const prodEnv = { ENVIRONMENT: "production" };

    // 1. Custom host sobre URL de plataforma + query maliciosa no permitida
    const customMiss = await storefrontServer.fetch(
      new Request("https://eventos.now/?evil=1&utm_source=poison", {
        headers: { Host: "boletos.solaris.mx" },
      }),
      prodEnv,
    );
    expect(customMiss.status).toBe(200);
    expect(customMiss.headers.get("X-Cache")).toBe("MISS");
    expect(customMiss.headers.get("X-Eventos-Custom-Host")).toBe("boletos.solaris.mx");
    const missVaryTokens = (customMiss.headers.get("Vary") ?? "")
      .split(",")
      .map((t) => t.trim().toLowerCase());
    expect(missVaryTokens).toContain("host");
    expect(missVaryTokens).toContain("accept-encoding");
    // Query no permitida jamás llega a handler.fetch
    expect(mockHandlerFetch).toHaveBeenCalledTimes(1);
    const firstCalledReq = mockHandlerFetch.mock.calls[0]?.[0];
    expect(firstCalledReq?.url).toBe("https://boletos.solaris.mx/o/solaris-mx");
    expect(new URL(firstCalledReq?.url ?? "https://invalid").search).toBe("");
    const customMissBody = await customMiss.text();
    expect(customMissBody).toContain("rendered:https://boletos.solaris.mx/o/solaris-mx");
    expect(customMissBody).not.toContain("evil=1");

    // Verificar llave almacenada estrictamente bajo https://boletos.solaris.mx/ (jamás https://eventos.now/)
    const htmlStore = cacheStorage.stores.get("eventos-storefront-html");
    expect(htmlStore?.entries.has("https://boletos.solaris.mx/")).toBe(true);
    expect(htmlStore?.entries.has("https://eventos.now/")).toBe(false);

    // 2. Segunda petición al custom host hace HIT y preserva Vary: Host, Accept-Encoding
    const customHit = await storefrontServer.fetch(
      new Request("https://eventos.now/?another_evil=2", {
        headers: { Host: "boletos.solaris.mx" },
      }),
      prodEnv,
    );
    expect(customHit.status).toBe(200);
    expect(customHit.headers.get("X-Cache")).toBe("HIT");
    const hitVaryTokens = (customHit.headers.get("Vary") ?? "")
      .split(",")
      .map((t) => t.trim().toLowerCase());
    expect(hitVaryTokens).toContain("host");
    expect(hitVaryTokens).toContain("accept-encoding");
    expect(mockHandlerFetch).toHaveBeenCalledTimes(1);

    // 3. Petición de plataforma `GET https://eventos.now/` NUNCA recibe el HTML cacheado del custom host
    const platformRes = await storefrontServer.fetch(
      new Request("https://eventos.now/"),
      prodEnv,
    );
    expect(platformRes.status).toBe(200);
    expect(platformRes.headers.get("X-Cache")).toBe("MISS");
    expect(platformRes.headers.get("X-Eventos-Custom-Host")).toBeNull();
    expect(mockHandlerFetch).toHaveBeenCalledTimes(2);
    expect(mockHandlerFetch.mock.calls[1]?.[0]?.url).toBe("https://eventos.now/");
    expect(await platformRes.text()).toContain("rendered:https://eventos.now/");

    // 4. custom_host_seo (/robots.txt) y custom_host_platform_route (/fees) tampoco envenenan plataforma
    const customRobots = await storefrontServer.fetch(
      new Request("https://eventos.now/robots.txt?evil=1", {
        headers: { Host: "boletos.solaris.mx" },
      }),
      prodEnv,
    );
    expect(customRobots.status).toBe(200);
    expect(await customRobots.text()).toContain("Sitemap: https://boletos.solaris.mx/sitemap.xml");
    expect((customRobots.headers.get("Vary") ?? "").toLowerCase()).toContain("host");
    expect((customRobots.headers.get("Vary") ?? "").toLowerCase()).toContain("accept-encoding");

    const platformRobots = await storefrontServer.fetch(
      new Request("https://eventos.now/robots.txt"),
      prodEnv,
    );
    expect(platformRobots.status).toBe(200);
    expect(platformRobots.headers.get("X-Cache")).toBe("MISS");
    expect(await platformRobots.text()).toContain("https://eventos.now/sitemap-index.xml");

    const customFees = await storefrontServer.fetch(
      new Request("https://eventos.now/fees?evil=1", {
        headers: { Host: "boletos.solaris.mx" },
      }),
      prodEnv,
    );
    expect(customFees.status).toBe(200);
    expect((customFees.headers.get("Vary") ?? "").toLowerCase()).toContain("host");
    expect((customFees.headers.get("Vary") ?? "").toLowerCase()).toContain("accept-encoding");

    const platformFees = await storefrontServer.fetch(
      new Request("https://eventos.now/fees"),
      prodEnv,
    );
    expect(platformFees.status).toBe(200);
    expect(platformFees.headers.get("X-Cache")).toBe("MISS");
    expect(platformFees.headers.get("X-Eventos-Custom-Host")).toBeNull();
  });

  it("AUD3-08: enforces custom-host validation, tenant isolation, and purge restriction across non-GET/HEAD HTTP methods", async () => {
    installInMemoryCaches();
    const prodEnv = { ENVIRONMENT: "production", CACHE_PURGE_SECRET: "s3cr3t" };

    // 1. POST (y otros métodos mutantes) con Host malformado -> 400 INVALID_HOST_HEADER
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) {
      const malformedRes = await storefrontServer.fetch(
        new Request("https://eventos.now/login", {
          method,
          headers: { Host: "boletos.solaris.mx, evil.com" },
        }),
        prodEnv,
      );
      expect(malformedRes.status, `Expected 400 for ${method} with malformed Host`).toBe(400);
      const body = (await malformedRes.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("INVALID_HOST_HEADER");
    }

    // 2. POST con host personalizado desconocido -> 404
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) {
      const unknownRes = await storefrontServer.fetch(
        new Request("https://unknown-tenant.mx/checkout", { method }),
        prodEnv,
      );
      expect(unknownRes.status, `Expected 404 for ${method} on unknown host`).toBe(404);
    }

    // 3. POST con rutas cross-org o globales en custom host -> 404 fail-closed
    const forbiddenPaths = [
      "/e/nocturna-fest-parque-bicentenario",
      "/o/distrito-vivo",
      "/r/mateo-distrito",
      "/cdmx",
    ];
    for (const path of forbiddenPaths) {
      const crossOrgRes = await storefrontServer.fetch(
        new Request(`https://boletos.solaris.mx${path}`, {
          method: "POST",
          body: JSON.stringify({ probe: true }),
          headers: { "Content-Type": "application/json" },
        }),
        prodEnv,
      );
      expect(crossOrgRes.status, `Expected 404 for POST ${path} on custom host`).toBe(404);
    }

    // 4. POST /_internal/cache/purge jamás es accesible vía custom host (ni con secreto válido)
    const customDirectPurge = await storefrontServer.fetch(
      new Request("https://boletos.solaris.mx/_internal/cache/purge", {
        method: "POST",
        headers: {
          Authorization: "Bearer s3cr3t",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tags: ["feed"] }),
      }),
      prodEnv,
    );
    expect(customDirectPurge.status).toBe(404);

    const spoofedHostPurge = await storefrontServer.fetch(
      new Request("https://eventos.now/_internal/cache/purge", {
        method: "POST",
        headers: {
          Host: "boletos.solaris.mx",
          Authorization: "Bearer s3cr3t",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tags: ["feed"] }),
      }),
      prodEnv,
    );
    expect(spoofedHostPurge.status).toBe(404);

    // Ninguna de las solicitudes bloqueadas alcanzó handler.fetch
    expect(mockHandlerFetch).not.toHaveBeenCalled();

    // 5. Control positivo: POST /_internal/cache/purge en host de plataforma con secreto válido -> 200
    const validPlatformPurge = await storefrontServer.fetch(
      new Request("https://eventos.now/_internal/cache/purge", {
        method: "POST",
        headers: {
          Authorization: "Bearer s3cr3t",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tags: ["feed"] }),
      }),
      prodEnv,
    );
    expect(validPlatformPurge.status).toBe(200);
  });

  it("AUD3-09: fails closed on loopback cache purge when ENVIRONMENT is unset", async () => {
    installInMemoryCaches();

    const unsetEnvRes = await storefrontServer.fetch(
      new Request("http://localhost:3000/_internal/cache/purge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tags: ["feed"] }),
      }),
      {},
    );
    expect(unsetEnvRes.status).toBeGreaterThanOrEqual(400);
    expect(unsetEnvRes.status).not.toBe(200);

    const explicitDevRes = await storefrontServer.fetch(
      new Request("http://localhost:3000/_internal/cache/purge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tags: ["feed"] }),
      }),
      { ENVIRONMENT: "development" },
    );
    expect(explicitDevRes.status).toBe(200);
  });

  it("proxies same-origin /api/* to API_CORE service binding preserving Set-Cookie without touching HTML cache", async () => {
    installInMemoryCaches();
    let forwardedCookie: string | null = null;
    const apiCoreStub = {
      async fetch(req: Request): Promise<Response> {
        forwardedCookie = req.headers.get("cookie");
        return Response.json(
          { authenticated: true, activeTicketsCount: 2, organizations: [] },
          {
            status: 200,
            headers: {
              "Cache-Control": "private, no-store",
              "Set-Cookie": "ev_session=ok; HttpOnly; SameSite=Lax; Path=/",
            },
          },
        );
      },
    };

    const res = await storefrontServer.fetch(
      new Request("https://staging.eventos.now/api/v1/me/summary", {
        headers: { Cookie: "ev_session=abc123" },
      }),
      { ENVIRONMENT: "staging", API_CORE: apiCoreStub },
    );
    expect(res.status).toBe(200);
    expect(forwardedCookie).toBe("ev_session=abc123");
    expect(res.headers.get("Set-Cookie")).toContain("ev_session=ok");
    expect(mockHandlerFetch).not.toHaveBeenCalled();

    // Unconfigured API returns fail-closed 503 JSON
    const offlineRes = await storefrontServer.fetch(
      new Request("https://staging.eventos.now/api/v1/me/summary"),
      { ENVIRONMENT: "staging" },
    );
    expect(offlineRes.status).toBe(503);
    const offlineJson = (await offlineRes.json()) as { error: { code: string } };
    expect(offlineJson.error.code).toBe("API_CORE_UNAVAILABLE");

    // MEDIUM-1 regression: PUBLIC_API_URL fallback strips x-internal-purge-secret and enforces redirect: "manual"
    let capturedRedirect: RequestRedirect | undefined;
    let capturedPurgeSecret: string | null = "not-checked";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input, init) => {
      capturedRedirect = init?.redirect;
      const hdrs = new Headers(init?.headers);
      capturedPurgeSecret = hdrs.get("x-internal-purge-secret");
      return new Response(null, {
        status: 302,
        headers: { Location: "https://accounts.google.com/o/oauth2/v2/auth" },
      });
    };
    try {
      const redirectRes = await storefrontServer.fetch(
        new Request("https://staging.eventos.now/api/v1/auth/oauth/google/start", {
          headers: {
            Cookie: "ev_session=abc123",
            "x-internal-purge-secret": "must-be-stripped",
          },
        }),
        { ENVIRONMENT: "staging", PUBLIC_API_URL: "https://api-staging.eventos.now" },
      );
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get("Location")).toBe("https://accounts.google.com/o/oauth2/v2/auth");
      expect(capturedRedirect).toBe("manual");
      expect(capturedPurgeSecret).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Producción fail-closed: sin Service Binding API_CORE jamás cae a HTTP público PUBLIC_API_URL
    const prodNoBindingRes = await storefrontServer.fetch(
      new Request("https://eventos.now/api/v1/auth/session"),
      { ENVIRONMENT: "production", PUBLIC_API_URL: "https://api.eventos.now" },
    );
    expect(prodNoBindingRes.status).toBe(503);
  });
});
