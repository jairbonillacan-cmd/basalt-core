/**
 * F1-008 (🟡 Tier Amarillo) — Pruebas en `workerd` (`vitest-pool-workers`) para OG Cards Dinámicas
 * `1200×630` (`GET /api/v1/og/event/:slug` y `GET /api/v1/og/org/:slug`).
 */

import { apiErrorEnvelopeSchema, generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { TEST_UNBOUND_FETCHER } from "../../test-env-helpers";
import {
  OG_CACHE_CONTROL,
  OG_CARD_HEIGHT,
  OG_CARD_WIDTH,
  OG_CSP_HEADER,
  createOgRoutes,
  escapeXmlStrict,
  renderEventOgSvg,
  renderOrgOgSvg,
  type OgDataProvider,
  type OgEventRecord,
  type OgOrgRecord,
} from "./og";

const FORBIDDEN_PURPLE = ["#", "837", "dff"].join("");

async function readUtf8Body(res: Response): Promise<string> {
  return new TextDecoder().decode(await res.arrayBuffer());
}

function createTestEnv(): Env {
  return {
    ENVIRONMENT: "development",
    BETTER_AUTH_URL: "http://127.0.0.1:8787",
    TURNSTILE_ALLOWED_HOSTNAMES: "eventos.now,studio.eventos.now",
    EMAIL_FROM_TRANSACTIONAL: "tickets@eventos.now",
    WORKFLOWS_SVC: TEST_UNBOUND_FETCHER,
    REALTIME: TEST_UNBOUND_FETCHER,
  };
}

function createOgApp(dataProvider?: OgDataProvider) {
  const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  app.use("*", async (c, next) => {
    c.set("requestId", generateUuidV7());
    await next();
  });
  app.route("/api/v1/og", createOgRoutes({ dataProvider }));
  return app;
}

describe("F1-008 Edge OG Cards 1200x630 (/api/v1/og/event/:slug & /api/v1/og/org/:slug)", () => {
  it("renders a Brand v2.2.0 1200x630 SVG for published events with strict CDN & security headers", async () => {
    const app = createOgApp();
    const res = await app.request(
      "https://api.eventos.now/api/v1/og/event/solaris-sessions-vinicola-el-marques",
      { method: "GET" },
      createTestEnv(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe(OG_CACHE_CONTROL);
    expect(res.headers.get("Cache-Tag")).toBe("og:event:solaris-sessions-vinicola-el-marques");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe(OG_CSP_HEADER);
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");

    const svg = await readUtf8Body(res);
    expect(svg).toContain(
      `width="${OG_CARD_WIDTH}" height="${OG_CARD_HEIGHT}" viewBox="0 0 ${OG_CARD_WIDTH} ${OG_CARD_HEIGHT}"`,
    );
    expect(svg).toContain("#00C853");
    expect(svg).toContain("#000000");
    expect(svg).toContain("#0D0D10");
    expect(svg).toContain("Solaris Sessions");
    expect(svg).toContain("$950.00 MXN");
    expect(svg).toContain("eventos.now/e/solaris-sessions-vinicola-el-marques");
    expect(svg.toLowerCase()).not.toContain(FORBIDDEN_PURPLE);
    expect(svg).not.toContain("corner-cut");
    expect(svg.toLowerCase()).not.toContain("<script");
    expect(svg.toLowerCase()).not.toContain("<foreignobject");
  });

  it("renders past events with neutral finalized state instead of live green badge", async () => {
    const app = createOgApp();
    const res = await app.request(
      "https://api.eventos.now/api/v1/og/event/noche-de-cosecha-vinicola-otono",
      { method: "GET" },
      createTestEnv(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Tag")).toBe("og:event:noche-de-cosecha-vinicola-otono");
    const svg = await readUtf8Body(res);
    expect(svg).toContain("EVENTO FINALIZADO");
    expect(svg).toContain(`width="1200" height="630" viewBox="0 0 1200 630"`);
  });

  it("renders a Brand v2.2.0 1200x630 SVG for public organizers with Trust Tier badge", async () => {
    const app = createOgApp();
    const res = await app.request(
      "https://api.eventos.now/api/v1/og/org/solaris-mx",
      { method: "GET" },
      createTestEnv(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe(OG_CACHE_CONTROL);
    expect(res.headers.get("Cache-Tag")).toBe("og:org:solaris-mx");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe(OG_CSP_HEADER);

    const svg = await readUtf8Body(res);
    expect(svg).toContain(`width="1200" height="630" viewBox="0 0 1200 630"`);
    expect(svg).toContain("Solaris MX");
    expect(svg).toContain("TIER 3 · VERIFICADO");
    expect(svg).toContain("#00C853");
    expect(svg).toContain("eventos.now/o/solaris-mx");
    expect(svg.toLowerCase()).not.toContain(FORBIDDEN_PURPLE);
  });

  it("returns 404 OG_NOT_FOUND with RFC envelope for unknown, buyer, reserved, or malformed slugs", async () => {
    const app = createOgApp();
    const invalidPaths = [
      "/api/v1/og/event/evento-inexistente-xyz",
      "/api/v1/og/event/bad_slug!xss",
      "/api/v1/og/org/jairbonilla",
      "/api/v1/og/org/admin",
      "/api/v1/og/org/slug_invalido",
    ];

    for (const path of invalidPaths) {
      const res = await app.request(
        `https://api.eventos.now${path}`,
        { method: "GET" },
        createTestEnv(),
      );
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");

      const body: unknown = await res.json();
      const parsed = apiErrorEnvelopeSchema.safeParse(body);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.error.code).toBe("OG_NOT_FOUND");
        expect(parsed.data.error.retryable).toBe(false);
      }
    }
  });

  it("strictly escapes XML entities, strips ASCII control chars, and blocks XSS/forbidden colors in all interpolated fields", async () => {
    const xssEvent: OgEventRecord = {
      slug: "xss-audit-event",
      title: `<script>alert("xss")</script> & 'Live' \u0000\u0007\u001B`,
      startsAt: "2026-12-22T20:00:00-06:00",
      dateLabel: `Sáb <img src=x onerror=alert(1)>`,
      venueName: `Foro "A&B" <svg/onload=1>`,
      cityLabel: `CDMX & 'QRO'`,
      categoryLabel: `Música <script>`,
      organizerName: `Org 'Evil' & "Co"`,
      organizerTrustTier: 2,
      minPriceCents: 50_000,
      status: "published",
      statusLabel: `En <venta> "hoy"`,
      accentColor: FORBIDDEN_PURPLE,
    };

    const xssOrg: OgOrgRecord = {
      slug: "xss-audit-org",
      name: `Club <script>alert(1)</script> & "MX"`,
      city: `Mty 'NL' <tag>`,
      bio: `Bio con <iframe src="javascript:alert(1)"> & 'comillas' \u0000\u001F`,
      trustTier: 3,
      upcomingEventsCount: 2,
      pastEventsCount: 1,
    };

    const injectedProvider: OgDataProvider = {
      getEventBySlug: (slug) => (slug === xssEvent.slug ? xssEvent : null),
      getOrgBySlug: (slug) => (slug === xssOrg.slug ? xssOrg : null),
    };

    const app = createOgApp(injectedProvider);

    const evRes = await app.request(
      "https://api.eventos.now/api/v1/og/event/xss-audit-event",
      { method: "GET" },
      createTestEnv(),
    );
    expect(evRes.status).toBe(200);
    const evSvg = await readUtf8Body(evRes);
    expect(evSvg).not.toContain("<script>");
    expect(evSvg).not.toContain("<img ");
    expect(evSvg).not.toContain("<svg/");
    expect(evSvg).not.toContain("\u0000");
    expect(evSvg).not.toContain("\u0007");
    expect(evSvg).not.toContain("\u001B");
    expect(evSvg.toLowerCase()).not.toContain(FORBIDDEN_PURPLE);
    expect(evSvg).toContain("&lt;script&gt;");
    expect(evSvg).toContain("&amp;");
    expect(evSvg).toContain("&quot;");
    expect(evSvg).toContain("&#39;");

    const orgRes = await app.request(
      "https://api.eventos.now/api/v1/og/org/xss-audit-org",
      { method: "GET" },
      createTestEnv(),
    );
    expect(orgRes.status).toBe(200);
    const orgSvg = await readUtf8Body(orgRes);
    expect(orgSvg).not.toContain("<script>");
    expect(orgSvg).not.toContain("<iframe");
    expect(orgSvg).not.toContain("\u0000");
    expect(orgSvg).not.toContain("\u001F");
    expect(orgSvg).toContain("&lt;script&gt;");
    expect(orgSvg).toContain("&amp;");

    // Verificación directa de helpers exportados
    expect(escapeXmlStrict(`<a&"'>\u0000`)).toBe("&lt;a&amp;&quot;&#39;&gt; ");
    expect(renderEventOgSvg({ ...xssEvent, accentColor: "url(javascript:alert(1))" })).not.toContain(
      "javascript:",
    );
    expect(renderOrgOgSvg(xssOrg)).toContain(`width="1200" height="630"`);
  });
});
