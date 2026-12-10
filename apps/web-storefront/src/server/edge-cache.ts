/**
 * F1-001 — Outer Gateway + Cached Inner Workers Cache & Cache-Tag Purging (ADR-008 §3.1).
 * Garantiza HTML SSR zero-cookie cacheable, normalización de query params de marketing
 * y purga quirúrgica por Cache-Tag en <5s.
 */

const STRIPPED_MARKETING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "ttclid",
  "mc_cid",
  "mc_eid",
  "rp",
  "ref",
]);

const CACHE_TAG_RE = /^(feed|static|sitemap|(city|cat|org|event):[a-z0-9-]+)$/;

export function normalizePublicCacheUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.hostname = url.hostname.toLowerCase();

  const kept: Array<[string, string]> = [];
  for (const [k, v] of url.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith("utm_") || STRIPPED_MARKETING_PARAMS.has(lower)) {
      continue;
    }
    kept.push([k, v]);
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
 * Índice ligero en memoria de llaves de Workers Cache por etiqueta Cache-Tag.
 * Permite purga quirúrgica determinista en <5ms en dev/workerd/edge.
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
      bucket.add(cacheKeyUrl);
    }
  }

  async matchOrFill(opts: {
    request: Request;
    cacheControl: string;
    cacheTags: readonly string[];
    renderInner: (innerRequest: Request) => Promise<Response>;
  }): Promise<EdgeCacheResult> {
    const cacheKeyUrl = normalizePublicCacheUrl(opts.request.url);
    const cacheKeyReq = new Request(cacheKeyUrl, { method: "GET" });
    const store = await this.openStore();

    if (store) {
      const hit = await store.match(cacheKeyReq);
      if (hit) {
        const res = new Response(hit.body, hit);
        res.headers.delete("set-cookie");
        res.headers.set("X-Cache", "HIT");
        return { response: res, cacheStatus: "HIT" };
      }
    }

    const innerRequest = buildCookieStrippedInnerRequest(opts.request, cacheKeyUrl);
    const rendered = await opts.renderInner(innerRequest);

    const headers = new Headers(rendered.headers);
    headers.delete("set-cookie");
    headers.set("Cache-Control", opts.cacheControl);
    headers.set("Cache-Tag", opts.cacheTags.join(","));
    headers.set("X-Cache", "MISS");
    headers.set("Vary", "Accept-Encoding");

    const finalResponse = new Response(rendered.body, {
      status: rendered.status,
      statusText: rendered.statusText,
      headers,
    });

    if (store && finalResponse.status === 200) {
      await store.put(cacheKeyReq, finalResponse.clone());
      this.track(cacheKeyUrl, opts.cacheTags);
    }

    return { response: finalResponse, cacheStatus: "MISS" };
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
