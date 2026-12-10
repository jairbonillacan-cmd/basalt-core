/**
 * F1-001 — Outer Gateway Entrypoint de `apps/web-storefront` (ADR-008 §3.1).
 * Envuelve `@tanstack/react-start/server-entry` (Cached Inner Entrypoint) con:
 * 1) Workers Cache zero-cookie + normalización estricta por allowlist de query params
 * 2) Cache-Tag granular (`feed`, `city:{slug}`, `cat:{slug}`, `event:{slug}`, `org:{slug}`, `og:*`, `sitemap`, `static`)
 * 3) Purga quirúrgica autenticada <5s en `POST /_internal/cache/purge`
 * 4) Sitemaps particionados XML y `robots.txt` desde el Edge
 * 5) Redirección 301 en trailing slashes y permutaciones no canónicas; HTTP 404 real en slugs inexistentes
 * 6) Respuestas HEAD sin cuerpo y cabeceras de seguridad HTML (`X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`)
 */

import handler from "@tanstack/react-start/server-entry";
import { resolveStorefrontEventDetail } from "./features/event-detail/event-pricing";
import { buildRpRedirectResponse, resolvePublicOrganizer } from "./features/org-profile/org-data";
import { renderOgCardResponse } from "./features/share-canvas/og-edge";
import { resolveTaxonomyPath } from "./routes/taxonomy/-resolver";
import { buildSitemapResponse } from "./routes/taxonomy/-sitemaps";
import {
  EdgeTagCache,
  applyHtmlSecurityHeaders,
  authorizePurgeRequest,
  buildCookieStrippedInnerRequest,
  parsePurgeTagsPayload,
  type StorefrontCacheEnv,
} from "./server/edge-cache";

const edgeCache = new EdgeTagCache("eventos-storefront-html");

const PUBLIC_FEED_CACHE = "public, max-age=60, s-maxage=300, stale-while-revalidate=3600";
const STATIC_EDGE_CACHE = "public, max-age=300, s-maxage=3600, stale-while-revalidate=7200";
const NO_QUERY_ALLOWLIST: ReadonlySet<string> = new Set();

function isStaticAssetPath(pathname: string): boolean {
  return (
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/posters/") ||
    pathname.startsWith("/cdn-cgi/") ||
    pathname === "/favicon.ico"
  );
}

export default {
  async fetch(request: Request, env?: StorefrontCacheEnv): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    // 1. Endpoint interno de purga quirúrgica por Cache-Tag (<5s SLA) con autenticación fail-closed
    if (pathname === "/_internal/cache/purge" && request.method === "POST") {
      const auth = authorizePurgeRequest(request, env);
      if (!auth.ok) {
        return Response.json(
          { ok: false, error: auth.error },
          {
            status: auth.status,
            headers: {
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          },
        );
      }

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json(
          { ok: false, error: "INVALID_JSON" },
          { status: 400, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
        );
      }

      const tags = parsePurgeTagsPayload(body);
      if (!tags) {
        return Response.json(
          { ok: false, error: "INVALID_CACHE_TAGS" },
          { status: 400, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
        );
      }

      const report = await edgeCache.purgeTags(tags);
      return Response.json(
        { ok: true, ...report },
        { status: 200, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
      );
    }

    // Solo GET/HEAD pasan por caché pública; el resto delega directo
    if (request.method !== "GET" && request.method !== "HEAD") {
      return handler.fetch(request);
    }

    const isHead = request.method === "HEAD";

    // 2. Assets estáticos (Vite/Cloudflare Static Assets) pasan sin envolver
    if (isStaticAssetPath(pathname)) {
      return handler.fetch(request);
    }

    // 2b. Normalización canónica 301 para trailing slashes (/login/, /fees/, /e/slug/, /o/slug/, /r/code/, /tickets/)
    if (pathname.length > 1 && pathname.endsWith("/")) {
      const stripped = pathname.replace(/\/+$/, "") || "/";
      return Response.redirect(`${url.origin}${stripped}${url.search}`, 301);
    }

    // 3. Alias /sitemap.xml -> 301 /sitemap-index.xml
    if (pathname === "/sitemap.xml") {
      return Response.redirect(`${url.origin}/sitemap-index.xml`, 301);
    }

    // 4. Sitemaps XML particionados y robots.txt cacheados en Edge
    const sitemap = buildSitemapResponse(pathname, url.origin);
    if (sitemap) {
      const { response } = await edgeCache.matchOrFill({
        request,
        cacheControl: STATIC_EDGE_CACHE,
        cacheTags: sitemap.cacheTags,
        htmlSecurityHeaders: false,
        allowedQueryParams: NO_QUERY_ALLOWLIST,
        renderInner: async () =>
          new Response(sitemap.body, {
            status: 200,
            headers: {
              "Content-Type": sitemap.contentType,
              "X-Content-Type-Options": "nosniff",
            },
          }),
      });
      return response;
    }

    // 5. Home `/` y Calculadora `/fees` — Outer/Inner Workers Cache zero-cookie
    if (pathname === "/" || pathname === "/fees") {
      const isFees = pathname === "/fees";
      const { response } = await edgeCache.matchOrFill({
        request,
        cacheControl: isFees ? STATIC_EDGE_CACHE : PUBLIC_FEED_CACHE,
        cacheTags: isFees ? ["static"] : ["feed"],
        allowedQueryParams: NO_QUERY_ALLOWLIST,
        renderInner: async (innerReq) => handler.fetch(innerReq),
      });
      return response;
    }

    // 5b. Rutas de autenticación (`/login`) — sin cache pública ni Set-Cookie SSR
    if (pathname === "/login") {
      const loginRes = await handler.fetch(request);
      const headers = new Headers(loginRes.headers);
      headers.delete("set-cookie");
      headers.set("Cache-Control", "private, no-cache");
      applyHtmlSecurityHeaders(headers);
      if (isHead) void loginRes.body?.cancel();
      return new Response(isHead ? null : loginRes.body, { status: loginRes.status, headers });
    }

    // 5b2. Billetera de boletos (`/tickets`) — privada, sin caché pública ni Set-Cookie SSR
    if (pathname === "/tickets") {
      const ticketsRes = await handler.fetch(request);
      const headers = new Headers(ticketsRes.headers);
      headers.delete("set-cookie");
      headers.set("Cache-Control", "private, no-store");
      applyHtmlSecurityHeaders(headers);
      if (isHead) void ticketsRes.body?.cancel();
      return new Response(isHead ? null : ticketsRes.body, { status: ticketsRes.status, headers });
    }

    // 5c. Página pública de evento `/e/{slug}` — Outer/Inner Cache zero-cookie con Cache-Tag `event:{slug}`
    if (pathname.startsWith("/e/")) {
      const slug = pathname.slice(3);
      if (slug.length > 0 && !slug.includes("/") && resolveStorefrontEventDetail(slug)) {
        const { response } = await edgeCache.matchOrFill({
          request,
          cacheControl: "public, max-age=60, s-maxage=60, stale-while-revalidate=600",
          cacheTags: [`event:${slug}`],
          allowedQueryParams: NO_QUERY_ALLOWLIST,
          renderInner: async (innerReq) => handler.fetch(innerReq),
        });
        return response;
      }
    }

    // 5d. Perfil público de organizador `/o/{slug}` — Outer/Inner Cache zero-cookie con Cache-Tag `org:{slug}`
    if (pathname.startsWith("/o/")) {
      const slug = pathname.slice(3);
      if (slug.length > 0 && !slug.includes("/") && resolvePublicOrganizer(slug)) {
        const { response } = await edgeCache.matchOrFill({
          request,
          cacheControl: PUBLIC_FEED_CACHE,
          cacheTags: [`org:${slug}`],
          allowedQueryParams: NO_QUERY_ALLOWLIST,
          renderInner: async (innerReq) => handler.fetch(innerReq),
        });
        return response;
      }
    }

    // 5e. Enlaces cortos RP `/r/{code}` — 302 + cookie 30d `ev_rp` sin caché pública
    if (pathname.startsWith("/r/")) {
      const code = pathname.slice(3);
      if (code.length > 0 && !code.includes("/")) {
        const rpRedirect = buildRpRedirectResponse(request, code);
        if (rpRedirect) {
          return rpRedirect;
        }
      }
    }

    // 5f. Tarjetas OG dinámicas 1200x630 `/og/event/:slug` y `/og/org/:slug`
    if (pathname.startsWith("/og/")) {
      const ogRes = renderOgCardResponse(pathname, request.method);
      if (ogRes) {
        return ogRes;
      }
    }

    // 6. Taxonomía SEO programática (1, 2 y 3 niveles: /{city}, /{category}, /{window}, combos)
    const resolved = resolveTaxonomyPath(pathname);
    if (resolved) {
      // Redirección 301 si el orden de segmentos no es canónico (ej. /musica/cdmx -> /cdmx/musica)
      if (pathname !== resolved.canonicalPath) {
        return Response.redirect(`${url.origin}${resolved.canonicalPath}`, 301);
      }

      const { response } = await edgeCache.matchOrFill({
        request,
        cacheControl: PUBLIC_FEED_CACHE,
        cacheTags: resolved.cacheTags,
        renderInner: async (innerReq) => handler.fetch(innerReq),
      });
      return response;
    }

    // 7. Ruta inexistente (ej. /jairbonilla) -> HTTP 404 real zero-cookie con UI EmptyState 404
    const inner404Request = buildCookieStrippedInnerRequest(request, url.toString());
    const notFoundRender = await handler.fetch(inner404Request);
    const notFoundHeaders = new Headers(notFoundRender.headers);
    notFoundHeaders.delete("set-cookie");
    notFoundHeaders.set("Cache-Control", "public, max-age=30");
    applyHtmlSecurityHeaders(notFoundHeaders);
    if (isHead) void notFoundRender.body?.cancel();
    return new Response(isHead ? null : notFoundRender.body, {
      status: 404,
      statusText: "Not Found",
      headers: notFoundHeaders,
    });
  },
};
