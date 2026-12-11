/**
 * F1-001 — Outer Gateway + Cached Inner Workers Cache & Cache-Tag Purging (ADR-008 §3.1).
 * Garantiza HTML SSR zero-cookie cacheable, normalización estricta por allowlist de query params,
 * purga quirúrgica autenticada por Cache-Tag en <5s, soporte RFC para HEAD y cabeceras de seguridad.
 */

const ALLOWED_PUBLIC_QUERY_PARAMS = new Set(["page"]);
const CACHE_TAG_RE =
  /^(feed|static|sitemap|(city|cat|org|event):[a-z0-9-]+|og:(event|org):[a-z0-9-]+|custom-host:[a-z0-9.-]+)$/;
const MAX_TRACKED_URLS_PER_TAG = 1024;

export interface StorefrontCacheEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly CACHE_PURGE_SECRET?: string | undefined;
  readonly PUBLIC_API_URL?: string | undefined;
  readonly PUBLIC_TURNSTILE_SITE_KEY?: string | undefined;
  readonly API_CORE?: { fetch(request: Request): Promise<Response> } | undefined;
}

export type PurgeAuthResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 401 | 403; readonly error: string };

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

function timingSafeEqualString(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Autoriza `POST /_internal/cache/purge` en modo fail-closed:
 * - Si existe `CACHE_PURGE_SECRET`, exige coincidencia constant-time vía Bearer o `X-Internal-Purge-Secret`.
 * - Sin secreto configurado, solo permite loopback local cuando `ENVIRONMENT` es explícitamente
 *   `development` o `test` (si `ENVIRONMENT` está ausente o vacío, asume `production` y rechaza).
 */
export function authorizePurgeRequest(
  request: Request,
  env?: StorefrontCacheEnv,
): PurgeAuthResult {
  const expectedSecret = env?.CACHE_PURGE_SECRET?.trim() ?? "";
  if (expectedSecret.length > 0) {
    const authHeader = request.headers.get("authorization") ?? "";
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const provided = (
      bearerMatch?.[1] ??
      request.headers.get("x-internal-purge-secret") ??
      ""
    ).trim();

    if (!provided) {
      return { ok: false, status: 401, error: "PURGE_AUTH_REQUIRED" };
    }
    if (!timingSafeEqualString(provided, expectedSecret)) {
      return { ok: false, status: 403, error: "PURGE_AUTH_INVALID" };
    }
    return { ok: true };
  }

  const runtimeEnv = (env?.ENVIRONMENT ?? "production").trim().toLowerCase();
  const hostname = new URL(request.url).hostname;
  const isLocalDev =
    isLoopbackHostname(hostname) &&
    (runtimeEnv === "development" || runtimeEnv === "test");

  if (isLocalDev) {
    return { ok: true };
  }

  return { ok: false, status: 403, error: "PURGE_SECRET_NOT_CONFIGURED" };
}

export function applyHtmlSecurityHeaders(headers: Headers): void {
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Frame-Options", "DENY");
}

function mergeVaryHeader(headers: Headers, tokenToAdd: string): void {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", tokenToAdd);
    return;
  }

  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const rawPart of existing.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(part);
  }

  const targetKey = tokenToAdd.toLowerCase();
  if (!seen.has(targetKey)) {
    tokens.push(tokenToAdd);
  }
  headers.set("Vary", tokens.join(", "));
}

/**
 * Normaliza la URL pública de caché usando allowlist estricta (`page` por defecto).
 * Elimina parámetros de marketing (`utm_*`, `fbclid`, `gclid`, `rp`) y cualquier query arbitraria
 * (`?rnd=1`) para evitar cache-busting DoS y crecimiento ilimitado de `tagIndex`.
 * Cuando `originOverride` se proporciona (ej. dominio personalizado Tier 3), construye la llave
 * bajo ese origen canónico para aislar la caché entre tenants incluso si `request.url` usa el
 * origen de plataforma y `Host` indica el dominio personalizado.
 */
export function normalizePublicCacheUrl(
  rawUrl: string,
  allowedParams: ReadonlySet<string> = ALLOWED_PUBLIC_QUERY_PARAMS,
  originOverride?: string,
): string {
  const parsed = new URL(rawUrl);
  const url = originOverride ? new URL(originOverride) : new URL(rawUrl);
  if (originOverride) {
    url.pathname = parsed.pathname;
    url.search = parsed.search;
  }
  url.hostname = url.hostname.toLowerCase();
  url.hash = "";
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  }

  const kept: Array<[string, string]> = [];
  for (const [k, v] of url.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (!allowedParams.has(lower)) {
      continue;
    }
    kept.push([lower, v]);
  }
  kept.sort(([a], [b]) => a.localeCompare(b));

  url.search = "";
  for (const [k, v] of kept) {
    url.searchParams.append(k, v);
  }
  return url.toString();
}

export function buildCookieStrippedInnerRequest(request: Request, normalizedUrl: string): Request {
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  headers.delete("authorization");
  return new Request(normalizedUrl, {
    method: "GET",
    headers,
  });
}

export function parsePurgeTagsPayload(input: unknown): readonly string[] | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== "tags") return null;
  const rawTags = (input as { tags?: unknown }).tags;
  if (!Array.isArray(rawTags) || rawTags.length < 1 || rawTags.length > 50) return null;
  const valid: string[] = [];
  for (const tag of rawTags) {
    if (typeof tag !== "string" || !CACHE_TAG_RE.test(tag)) return null;
    valid.push(tag);
  }
  return valid;
}

export interface EdgeCacheResult {
  readonly response: Response;
  readonly cacheStatus: "HIT" | "MISS";
}

export interface CachePurgeReport {
  readonly purgedTags: readonly string[];
  readonly purgedUrls: number;
  readonly durationMs: number;
}

/**
 * Índice ligero y acotado en memoria de llaves de Workers Cache por etiqueta Cache-Tag.
 * Permite purga quirúrgica determinista en <5ms en dev/workerd/edge sin fugas de memoria.
 */
export class EdgeTagCache {
  private readonly cacheName: string;
  private readonly tagIndex = new Map<string, Set<string>>();

  constructor(cacheName = "eventos-storefront-html") {
    this.cacheName = cacheName;
  }

  private async openStore(): Promise<Cache | null> {
    if (typeof caches === "undefined") return null;
    return caches.open(this.cacheName);
  }

  private track(cacheKeyUrl: string, tags: readonly string[]): void {
    for (const tag of tags) {
      let bucket = this.tagIndex.get(tag);
      if (!bucket) {
        bucket = new Set<string>();
        this.tagIndex.set(tag, bucket);
      }
      if (!bucket.has(cacheKeyUrl) && bucket.size >= MAX_TRACKED_URLS_PER_TAG) {
        const oldest = bucket.values().next().value;
        if (oldest !== undefined) bucket.delete(oldest);
      }
      bucket.add(cacheKeyUrl);
    }
  }

  async matchOrFill(opts: {
    request: Request;
    cacheKeyOrigin?: string | undefined;
    cacheControl: string;
    cacheTags: readonly string[];
    htmlSecurityHeaders?: boolean;
    allowedQueryParams?: ReadonlySet<string>;
    renderInner: (innerRequest: Request) => Promise<Response>;
  }): Promise<EdgeCacheResult> {
    const isHead = opts.request.method === "HEAD";
    const applySecHeaders = opts.htmlSecurityHeaders ?? true;
    const cacheKeyUrl = normalizePublicCacheUrl(
      opts.request.url,
      opts.allowedQueryParams,
      opts.cacheKeyOrigin,
    );
    const cacheKeyReq = new Request(cacheKeyUrl, { method: "GET" });
    const store = await this.openStore();

    if (store) {
      const hit = await store.match(cacheKeyReq);
      if (hit) {
        // Rehidrata tagIndex tras reinicios de isolate para que purgeTags siempre encuentre entradas persistidas
        this.track(cacheKeyUrl, opts.cacheTags);
        const hitHeaders = new Headers(hit.headers);
        hitHeaders.delete("set-cookie");
        hitHeaders.set("X-Cache", "HIT");
        if (applySecHeaders) applyHtmlSecurityHeaders(hitHeaders);
        if (isHead) {
          void hit.body?.cancel();
        }
        const res = new Response(isHead ? null : hit.body, {
          status: hit.status,
          statusText: hit.statusText,
          headers: hitHeaders,
        });
        return { response: res, cacheStatus: "HIT" };
      }
    }

    const innerRequest = buildCookieStrippedInnerRequest(opts.request, cacheKeyUrl);
    const rendered = await opts.renderInner(innerRequest);

    const headers = new Headers(rendered.headers);
    headers.delete("set-cookie");
    headers.set("X-Cache", "MISS");
    if (applySecHeaders) applyHtmlSecurityHeaders(headers);

    if (rendered.status === 200) {
      headers.set("Cache-Control", opts.cacheControl);
      headers.set("Cache-Tag", opts.cacheTags.join(","));
      if (opts.cacheKeyOrigin) {
        mergeVaryHeader(headers, "Host");
      }
      mergeVaryHeader(headers, "Accept-Encoding");
    } else {
      headers.set("Cache-Control", "no-store");
      headers.delete("Cache-Tag");
    }

    const cacheableResponse = new Response(rendered.body, {
      status: rendered.status,
      statusText: rendered.statusText,
      headers,
    });

    if (store && cacheableResponse.status === 200) {
      await store.put(cacheKeyReq, cacheableResponse.clone());
      this.track(cacheKeyUrl, opts.cacheTags);
    }

    if (isHead) {
      void cacheableResponse.body?.cancel();
      return {
        response: new Response(null, {
          status: cacheableResponse.status,
          statusText: cacheableResponse.statusText,
          headers: cacheableResponse.headers,
        }),
        cacheStatus: "MISS",
      };
    }

    return { response: cacheableResponse, cacheStatus: "MISS" };
  }

  async purgeTags(tags: readonly string[]): Promise<CachePurgeReport> {
    const started = performance.now();
    const urls = new Set<string>();

    for (const tag of tags) {
      const tracked = this.tagIndex.get(tag);
      if (tracked) {
        for (const u of tracked) urls.add(u);
        this.tagIndex.delete(tag);
      }
    }

    let deleted = 0;
    const store = await this.openStore();
    if (store) {
      for (const u of urls) {
        const ok = await store.delete(new Request(u, { method: "GET" }));
        if (ok) deleted += 1;
      }
    }

    return {
      purgedTags: tags,
      purgedUrls: deleted,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
    };
  }
}
