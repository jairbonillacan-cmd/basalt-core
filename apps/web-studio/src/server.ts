/**
 * Entrypoint Cloudflare Worker de `apps/web-studio` (Promoter Studio aislado 0ms).
 * - Proxy same-origin `/api/*` y `/.well-known/webauthn` hacia `api-core` (Service Binding RPC / `PUBLIC_API_URL`)
 *   preservando cookies HttpOnly y cabeceras de seguridad.
 * - Todas las respuestas HTML de Studio llevan `Cache-Control: private, no-store` y cabeceras de endurecimiento.
 */

import handler from "@tanstack/react-start/server-entry";

export interface StudioWorkerEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly PUBLIC_API_URL?: string | undefined;
  readonly API_CORE?: { fetch(request: Request): Promise<Response> } | undefined;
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

function applyStudioSecurityHeaders(headers: Headers): void {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Frame-Options", "DENY");
}

async function proxyStudioToApiCore(
  request: Request,
  env?: StudioWorkerEnv,
): Promise<Response> {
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

    // Fail-closed en producción: exigir Service Binding API_CORE (nunca colapsar CF-Connecting-IP por HTTP público)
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
    const isDevSessionProbe =
      envName === "development" &&
      request.method.toUpperCase() === "GET" &&
      (incomingUrl.pathname === "/api/v1/auth/session" ||
        incomingUrl.pathname === "/api/v1/me/summary");
    if (isDevSessionProbe) {
      return Response.json(
        incomingUrl.pathname === "/api/v1/me/summary"
          ? { authenticated: false, degraded: true, memberships: [] }
          : { authenticated: false, degraded: true },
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
  async fetch(request: Request, env?: StudioWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (isApiProxyPath(url.pathname)) {
      return proxyStudioToApiCore(request, env);
    }

    const res = await handler.fetch(request);
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("text/html")) {
      return res;
    }

    const headers = new Headers(res.headers);
    headers.set("Cache-Control", "private, no-store");
    applyStudioSecurityHeaders(headers);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  },
};
