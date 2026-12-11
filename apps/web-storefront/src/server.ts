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
import {
  buildRpRedirectResponse,
  resolvePublicOrganizer,
  resolveRpShortLink,
} from "./features/org-profile/org-data";
import { renderOgCardResponse } from "./features/share-canvas/og-edge";
import {
  applyCustomHostResponseHeaders,
  buildCustomHostRpRedirectResponse,
  createCustomHostRegistry,
  resolveCustomHostRequest,
} from "./middleware/custom-host";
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
const customHostRegistry = createCustomHostRegistry({
  records: [
    {
      hostname: "boletos.solaris.mx",
      organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      orgSlug: "solaris-mx",
      status: "active",
      sslStatus: "active",
      trustTier: 3,
    },
  ],
});

const PUBLIC_FEED_CACHE = "public, max-age=60, s-maxage=300, stale-while-revalidate=3600";
const STATIC_EDGE_CACHE = "public, max-age=300, s-maxage=3600, stale-while-revalidate=7200";
const NO_QUERY_ALLOWLIST: ReadonlySet<string> = new Set();
const CLOUDFLARE_DEV_TURNSTILE_SITE_KEY = "1x00000000000000000000AA";

function buildPublicRuntimeConfigResponse(
  isHead: boolean,
  env?: StorefrontCacheEnv,
): Response {
  const environment = (env?.ENVIRONMENT ?? "production").trim() || "production";
  const configuredKey = env?.PUBLIC_TURNSTILE_SITE_KEY?.trim() ?? "";
  const turnstileSiteKey =
    configuredKey.length > 0
      ? configuredKey
      : environment === "development"
        ? CLOUDFLARE_DEV_TURNSTILE_SITE_KEY
        : null;
  const body = JSON.stringify({
    environment,
    turnstileSiteKey,
  });
  return new Response(isHead ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function isStaticAssetPath(pathname: string): boolean {
  return (
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/posters/") ||
    pathname.startsWith("/cdn-cgi/") ||
    pathname === "/favicon.ico"
  );
}

function isApiProxyPath(pathname: string): boolean {
  if (pathname === "/.well-known/webauthn") return true;
  if (!pathname.startsWith("/api/v1/")) return false;
  if (pathname === "/api/v1/catalog/cache/purge") return false;
  return true;
}

const HOP_BY_HOP_AND_SENSITIVE_HEADERS = [
  "x-internal-purge-secret",
  "x-forwarded-for",
  "x-real-ip",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
] as const;

function buildSanitizedProxyHeaders(source: Headers, isHttpFallback: boolean): Headers {
  const headers = new Headers(source);
  for (const name of HOP_BY_HOP_AND_SENSITIVE_HEADERS) {
    headers.delete(name);
  }
  if (isHttpFallback) {
    headers.delete("host");
    headers.delete("cf-connecting-ip");
  }
  return headers;
}

function hardenApiProxyResponse(upstreamRes: Response): Response {
  const resHeaders = new Headers(upstreamRes.headers);
  resHeaders.set("X-Content-Type-Options", "nosniff");
  if (!resHeaders.has("Cache-Control")) {
    resHeaders.set("Cache-Control", "private, no-store");
  }
  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: resHeaders,
  });
}

async function proxyToApiCore(request: Request, env?: StorefrontCacheEnv): Promise<Response> {
  const envName = (env?.ENVIRONMENT ?? "production").trim() || "production";
  const isProduction = envName === "production";

  try {
    const method = request.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";

    if (env?.API_CORE && typeof env.API_CORE.fetch === "function") {
      const sanitizedHeaders = buildSanitizedProxyHeaders(request.headers, false);
      const bodyBuffer = hasBody ? await request.arrayBuffer() : undefined;
      const upstreamReq = new Request(request.url, {
        method,
        headers: sanitizedHeaders,
        redirect: "manual",
        ...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
      });
      const upstreamRes = await env.API_CORE.fetch(upstreamReq);
      return hardenApiProxyResponse(upstreamRes);
    }

    if (isProduction) {
      return Response.json(
        {
          error: {
            code: "API_CORE_UNAVAILABLE",
            message: "Binding interno API_CORE no configurado en producción.",
            retryable: true,
          },
        },
        { status: 503, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
      );
    }

    const baseUrl = env?.PUBLIC_API_URL?.trim();
    if (!baseUrl) {
      return Response.json(
        {
          error: {
            code: "API_CORE_UNAVAILABLE",
            message: "api-core no está configurado en este entorno.",
            retryable: true,
          },
        },
        { status: 503, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
      );
    }
    const incomingUrl = new URL(request.url);
    const upstreamUrl = `${baseUrl.replace(/\/+$/, "")}${incomingUrl.pathname}${incomingUrl.search}`;
    const headers = buildSanitizedProxyHeaders(request.headers, true);
    const bodyBuffer = hasBody ? await request.arrayBuffer() : undefined;
    const upstreamRes = await fetch(upstreamUrl, {
      method,
      headers,
      redirect: "manual",
      ...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
      signal: AbortSignal.timeout(3_000),
    });
    return hardenApiProxyResponse(upstreamRes);
  } catch {
    const incomingUrl = new URL(request.url);
    const isDevGet = envName === "development" && request.method.toUpperCase() === "GET";
    if (isDevGet && incomingUrl.pathname === "/api/v1/auth/session") {
      return Response.json(
        { authenticated: false, degraded: true },
        {
          status: 200,
          headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }
    if (isDevGet && /^\/api\/v1\/events\/[^/]+\/seat-map$/.test(incomingUrl.pathname)) {
      return Response.json(
        { available: false, degraded: true, sections: [], seats: [] },
        {
          status: 200,
          headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }
    return Response.json(
      {
        error: {
          code: "API_CORE_UNAVAILABLE",
          message: "No se pudo conectar con api-core en este momento.",
          retryable: true,
        },
      },
      { status: 503, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
    );
  }
}

export default {
  async fetch(request: Request, env?: StorefrontCacheEnv): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const isHead = request.method === "HEAD";

    // 1. Validación estricta de Host y aislamiento multi-tenant Tier 3 en TODOS los métodos HTTP
    const hostRoute = resolveCustomHostRequest(request, customHostRegistry, {
      environment: env?.ENVIRONMENT,
    });
    if (hostRoute.kind === "invalid_host") {
      return Response.json(
        { ok: false, error: { code: hostRoute.code, message: hostRoute.message } },
        {
          status: 400,
          headers: {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }
    if (hostRoute.kind === "unknown_host") {
      return new Response(isHead ? null : "Not Found", {
        status: 404,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    // 1b1. Configuración pública no secreta de runtime (`PUBLIC_TURNSTILE_SITE_KEY`, zero-cookie, platform + custom hosts)
    if (pathname === "/_public/config.json" && (request.method === "GET" || isHead)) {
      return buildPublicRuntimeConfigResponse(isHead, env);
    }
    if (hostRoute.kind === "not_found") {
      const nfHeaders = new Headers({
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      applyCustomHostResponseHeaders(nfHeaders, {
        hostname: hostRoute.hostname,
        orgSlug: hostRoute.orgSlug,
        canonicalOrigin: hostRoute.canonicalOrigin,
      });
      return new Response(isHead ? null : "Not Found", { status: 404, headers: nfHeaders });
    }

    // 1b. Endpoint interno de purga quirúrgica por Cache-Tag (<5s SLA) — exclusivo de hosts de plataforma
    if (
      hostRoute.kind === "platform" &&
      pathname === "/_internal/cache/purge" &&
      request.method === "POST"
    ) {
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

    // 1b2. Proxy same-origin `/api/*` y `/.well-known/webauthn` hacia `api-core` (Service Binding RPC / PUBLIC_API_URL)
    // Nunca pasa por Workers HTML Cache; preserva cookies HttpOnly y cabeceras de seguridad.
    if (hostRoute.kind === "platform" && isApiProxyPath(pathname)) {
      return proxyToApiCore(request, env);
    }

    // 1c. Solo GET/HEAD pasan por caché pública; el resto se delega ya validado el host y el tenant
    if (request.method !== "GET" && request.method !== "HEAD") {
      if (hostRoute.kind === "platform") {
        return handler.fetch(request);
      }
      if (hostRoute.kind === "custom_host_seo" || hostRoute.kind === "custom_host_rp") {
        const mnaHeaders = new Headers({
          Allow: "GET, HEAD",
          "Cache-Control": "no-store",
        });
        applyCustomHostResponseHeaders(mnaHeaders, {
          hostname: hostRoute.hostname,
          orgSlug: hostRoute.orgSlug,
          canonicalOrigin: hostRoute.canonicalOrigin,
        });
        return new Response("Method Not Allowed", { status: 405, headers: mnaHeaders });
      }
      if (hostRoute.kind === "custom_host_rewrite") {
        const rewrittenUrl = `${hostRoute.canonicalOrigin}${hostRoute.rewrittenPathname}${url.search}`;
        const res = await handler.fetch(new Request(rewrittenUrl, request));
        const headers = new Headers(res.headers);
        applyCustomHostResponseHeaders(headers, {
          hostname: hostRoute.hostname,
          orgSlug: hostRoute.orgSlug,
          canonicalOrigin: hostRoute.canonicalOrigin,
        });
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }
      if (hostRoute.kind === "custom_host_static") {
        return handler.fetch(request);
      }
      const res = await handler.fetch(request);
      const headers = new Headers(res.headers);
      applyCustomHostResponseHeaders(headers, {
        hostname: hostRoute.hostname,
        orgSlug: hostRoute.orgSlug,
        canonicalOrigin: hostRoute.canonicalOrigin,
      });
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }

    // 1d. Manejo GET/HEAD de dominios personalizados Tier 3 (aislados por `cacheKeyOrigin` + `Vary: Host`)
    if (hostRoute.kind === "custom_host_static") {
      return handler.fetch(request);
    }
    if (hostRoute.kind === "custom_host_seo") {
      const { response } = await edgeCache.matchOrFill({
        request,
        cacheKeyOrigin: hostRoute.canonicalOrigin,
        cacheControl: STATIC_EDGE_CACHE,
        cacheTags: hostRoute.cacheTags,
        htmlSecurityHeaders: false,
        allowedQueryParams: NO_QUERY_ALLOWLIST,
        renderInner: async () => {
          const seoHeaders = new Headers({ "Content-Type": hostRoute.contentType });
          applyCustomHostResponseHeaders(seoHeaders, {
            hostname: hostRoute.hostname,
            orgSlug: hostRoute.orgSlug,
            canonicalOrigin: hostRoute.canonicalOrigin,
            canonicalPath: hostRoute.pathname,
          });
          return new Response(hostRoute.body, { status: 200, headers: seoHeaders });
        },
      });
      return response;
    }
    if (hostRoute.kind === "custom_host_rp") {
      const rpTarget = resolveRpShortLink(hostRoute.rpCode);
      if (rpTarget && rpTarget.orgSlug === hostRoute.orgSlug) {
        const rpRes = buildCustomHostRpRedirectResponse(hostRoute, rpTarget.redirectPath);
        if (rpRes) return rpRes;
      }
      const nfHeaders = new Headers({
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      applyCustomHostResponseHeaders(nfHeaders, {
        hostname: hostRoute.hostname,
        orgSlug: hostRoute.orgSlug,
        canonicalOrigin: hostRoute.canonicalOrigin,
      });
      return new Response(isHead ? null : "Not Found", { status: 404, headers: nfHeaders });
    }
    if (hostRoute.kind === "custom_host_rewrite") {
      const { response } = await edgeCache.matchOrFill({
        request,
        cacheKeyOrigin: hostRoute.canonicalOrigin,
        cacheControl: PUBLIC_FEED_CACHE,
        cacheTags: hostRoute.cacheTags,
        allowedQueryParams: NO_QUERY_ALLOWLIST,
        renderInner: async (innerReq) => {
          const rewrittenUrl = `${hostRoute.canonicalOrigin}${hostRoute.rewrittenPathname}${new URL(innerReq.url).search}`;
          const rewritten = new Request(rewrittenUrl, {
            method: innerReq.method,
            headers: innerReq.headers,
          });
          const rendered = await handler.fetch(rewritten);
          const headers = new Headers(rendered.headers);
          applyCustomHostResponseHeaders(headers, {
            hostname: hostRoute.hostname,
            orgSlug: hostRoute.orgSlug,
            canonicalOrigin: hostRoute.canonicalOrigin,
            canonicalPath: hostRoute.originalPathname,
          });
          return new Response(rendered.body, {
            status: rendered.status,
            statusText: rendered.statusText,
            headers,
          });
        },
      });
      return response;
    }
    if (hostRoute.kind === "custom_host_platform_route") {
      if (hostRoute.cachePolicy === "public") {
        const { response } = await edgeCache.matchOrFill({
          request,
          cacheKeyOrigin: hostRoute.canonicalOrigin,
          cacheControl: STATIC_EDGE_CACHE,
          cacheTags: hostRoute.cacheTags,
          allowedQueryParams: NO_QUERY_ALLOWLIST,
          renderInner: async (innerReq) => {
            const rendered = await handler.fetch(innerReq);
            const headers = new Headers(rendered.headers);
            applyCustomHostResponseHeaders(headers, {
              hostname: hostRoute.hostname,
              orgSlug: hostRoute.orgSlug,
              canonicalOrigin: hostRoute.canonicalOrigin,
              canonicalPath: hostRoute.pathname,
            });
            return new Response(rendered.body, {
              status: rendered.status,
              statusText: rendered.statusText,
              headers,
            });
          },
        });
        return response;
      }
      const privRes = await handler.fetch(request);
      const privHeaders = new Headers(privRes.headers);
      privHeaders.delete("set-cookie");
      privHeaders.set("Cache-Control", "private, no-store");
      applyCustomHostResponseHeaders(privHeaders, {
        hostname: hostRoute.hostname,
        orgSlug: hostRoute.orgSlug,
        canonicalOrigin: hostRoute.canonicalOrigin,
      });
      if (isHead) void privRes.body?.cancel();
      return new Response(isHead ? null : privRes.body, {
        status: privRes.status,
        headers: privHeaders,
      });
    }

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

    // 5. Home `/`, Calculadora `/fees` y páginas legales `/privacy`, `/terms` — Outer/Inner Workers Cache zero-cookie
    if (pathname === "/" || pathname === "/fees" || pathname === "/privacy" || pathname === "/terms") {
      const isStatic = pathname !== "/";
      const { response } = await edgeCache.matchOrFill({
        request,
        cacheControl: isStatic ? STATIC_EDGE_CACHE : PUBLIC_FEED_CACHE,
        cacheTags: isStatic ? ["static"] : ["feed"],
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

    // 5b2. Billetera de boletos (`/tickets`) y baja LFPDPPP (`/unsubscribe`) — privadas, sin caché pública ni Set-Cookie SSR
    if (pathname === "/tickets" || pathname === "/unsubscribe") {
      const privateRes = await handler.fetch(request);
      const headers = new Headers(privateRes.headers);
      headers.delete("set-cookie");
      headers.set("Cache-Control", "private, no-store");
      applyHtmlSecurityHeaders(headers);
      if (pathname === "/unsubscribe") {
        // LOW-1: Jamás filtrar ?token= ARCO en cabeceras Referer same-origin o cross-origin
        headers.set("Referrer-Policy", "no-referrer");
      }
      if (isHead) void privateRes.body?.cancel();
      return new Response(isHead ? null : privateRes.body, { status: privateRes.status, headers });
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
