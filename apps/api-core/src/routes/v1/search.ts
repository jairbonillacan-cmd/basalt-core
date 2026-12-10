/**
 * F1-002 — Endpoint Público de Búsqueda Instantánea `GET /api/v1/search` (`apps/api-core`).
 * Cumple RF-01, ADR-008 §3.3 (Workers Cache 30s + sinónimos MX + fallback SQL/catálogo) y api-contracts.md §2.2.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import {
  CANONICAL_CATEGORY_LABELS,
  CANONICAL_WINDOW_LABELS,
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  decodeSearchCursor,
  executeSearchWithFallback,
  normalizeSearchText,
  resolveCanonicalCitySlug,
  type CatalogFallbackSource,
  type FetchLike,
  type ResilientSearchOptions,
  type SearchQueryInput,
  type SearchResponseDto,
  type SearchRuntimeEnv,
} from "../../adapters/search";

export type { SearchQueryInput, SearchResponseDto };

type SearchAppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

export interface SearchRouteOptions {
  readonly fetchImpl?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fallbackSource?: CatalogFallbackSource | undefined;
  readonly envOverride?: SearchRuntimeEnv | undefined;
  readonly disableEdgeCache?: boolean | undefined;
}

const MAX_QUERY_LENGTH = 120;
const SEARCH_CACHE_NAME = "eventos-search";
const LIVE_SEARCH_CACHE_CONTROL = "public, max-age=15, s-maxage=30, stale-while-revalidate=60";
const DEGRADED_SEARCH_CACHE_CONTROL = "public, max-age=5, s-maxage=5";

class SearchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchValidationError";
  }
}

function resolveRequestId(c: Context<SearchAppEnv>): string {
  const existing = c.get("requestId");
  return typeof existing === "string" && existing.length > 0 ? existing : generateUuidV7();
}

function searchValidationError(c: Context<SearchAppEnv>, message: string): Response {
  const requestId = resolveRequestId(c);
  c.header("X-Request-Id", requestId);
  return c.json(
    {
      error: {
        code: "VALIDATION_ERROR",
        message,
        retryable: false,
        request_id: requestId,
      },
    },
    400,
  );
}

interface ParsedSearchParams {
  readonly q: string;
  readonly city?: string | undefined;
  readonly category?: string | undefined;
  readonly dateWindow?: string | undefined;
  readonly limit: number;
  readonly offset: number;
}

function parseRawSearchParams(raw: {
  q?: string | undefined;
  city?: string | undefined;
  category?: string | undefined;
  dateWindow?: string | undefined;
  limit?: string | number | undefined;
  cursor?: string | undefined;
}): ParsedSearchParams {
  const q = raw.q?.trim() ?? "";
  if (q.length > MAX_QUERY_LENGTH) {
    throw new SearchValidationError(`La consulta de búsqueda excede ${MAX_QUERY_LENGTH} caracteres.`);
  }

  let city: string | undefined;
  const rawCity = raw.city?.trim();
  if (rawCity) {
    const resolved = resolveCanonicalCitySlug(rawCity);
    if (!resolved) {
      throw new SearchValidationError(`Ciudad de búsqueda inválida: "${rawCity}".`);
    }
    city = resolved;
  }

  let category: string | undefined;
  const rawCategory = raw.category?.trim().toLowerCase();
  if (rawCategory) {
    if (!Object.prototype.hasOwnProperty.call(CANONICAL_CATEGORY_LABELS, rawCategory)) {
      throw new SearchValidationError(`Categoría de búsqueda inválida: "${rawCategory}".`);
    }
    category = rawCategory;
  }

  let dateWindow: string | undefined;
  const rawWindow = raw.dateWindow?.trim().toLowerCase();
  if (rawWindow) {
    if (!Object.prototype.hasOwnProperty.call(CANONICAL_WINDOW_LABELS, rawWindow)) {
      throw new SearchValidationError(`Ventana temporal inválida: "${rawWindow}".`);
    }
    dateWindow = rawWindow;
  }

  let limit = DEFAULT_SEARCH_LIMIT;
  if (raw.limit !== undefined && String(raw.limit).trim() !== "") {
    const rawLimitStr = String(raw.limit).trim();
    if (!/^\d{1,3}$/.test(rawLimitStr)) {
      throw new SearchValidationError(`Parámetro limit inválido: "${rawLimitStr}".`);
    }
    const parsedLimit = Number.parseInt(rawLimitStr, 10);
    if (parsedLimit < 1 || parsedLimit > MAX_SEARCH_LIMIT) {
      throw new SearchValidationError(`El parámetro limit debe estar entre 1 y ${MAX_SEARCH_LIMIT}.`);
    }
    limit = parsedLimit;
  }

  let offset = 0;
  const rawCursor = raw.cursor?.trim();
  if (rawCursor) {
    const decoded = decodeSearchCursor(rawCursor);
    if (decoded === null) {
      throw new SearchValidationError(`Cursor de paginación inválido: "${rawCursor}".`);
    }
    offset = decoded;
  }

  return {
    q,
    ...(city !== undefined ? { city } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(dateWindow !== undefined ? { dateWindow } : {}),
    limit,
    offset,
  };
}

function buildCanonicalSearchCacheUrl(params: ParsedSearchParams): string {
  const url = new URL("https://api.eventos.now/api/v1/search");
  const normalizedQ = normalizeSearchText(params.q);
  if (normalizedQ) url.searchParams.set("q", normalizedQ);
  if (params.city) url.searchParams.set("city", params.city);
  if (params.category) url.searchParams.set("category", params.category);
  if (params.dateWindow) url.searchParams.set("date_window", params.dateWindow);
  if (params.limit !== DEFAULT_SEARCH_LIMIT) url.searchParams.set("limit", String(params.limit));
  if (params.offset > 0) url.searchParams.set("cursor", String(params.offset));
  return url.toString();
}

async function openSearchCache(): Promise<Cache | null> {
  if (typeof caches === "undefined") return null;
  return caches.open(SEARCH_CACHE_NAME);
}

/** Función RPC / programática para ejecutar búsqueda de eventos con validación y fallback. */
export async function searchCatalogEvents(
  input: SearchQueryInput & { readonly cursor?: string | undefined },
  options: ResilientSearchOptions = {},
): Promise<SearchResponseDto> {
  const parsed = parseRawSearchParams({
    q: input.q,
    city: input.city,
    category: input.category,
    dateWindow: input.dateWindow,
    limit: input.limit,
    cursor: input.cursor ?? (input.offset !== undefined && input.offset > 0 ? String(input.offset) : undefined),
  });

  return executeSearchWithFallback(
    {
      q: parsed.q,
      city: parsed.city,
      category: parsed.category,
      dateWindow: parsed.dateWindow,
      limit: parsed.limit,
      offset: parsed.offset,
    },
    options,
  );
}

/** Router Hono para montar en `/api/v1/search` dentro de `apps/api-core/src/index.ts`. */
export function createSearchRoutes(options: SearchRouteOptions = {}): Hono<SearchAppEnv> {
  const router = new Hono<SearchAppEnv>();

  router.get("/", async (c) => {
    const requestId = resolveRequestId(c);

    let parsed: ParsedSearchParams;
    try {
      parsed = parseRawSearchParams({
        q: c.req.query("q"),
        city: c.req.query("city"),
        category: c.req.query("category"),
        dateWindow: c.req.query("date_window") ?? c.req.query("window"),
        limit: c.req.query("limit"),
        cursor: c.req.query("cursor"),
      });
    } catch (err) {
      const msg = err instanceof SearchValidationError ? err.message : "Parámetros de búsqueda inválidos.";
      return searchValidationError(c, msg);
    }

    const runtimeEnv: SearchRuntimeEnv = options.envOverride ?? c.env;
    const cache = options.disableEdgeCache ? null : await openSearchCache();
    const cacheKeyReq = new Request(buildCanonicalSearchCacheUrl(parsed), { method: "GET" });

    if (cache && runtimeEnv.MEILISEARCH_URL?.trim()) {
      const cached = await cache.match(cacheKeyReq);
      if (cached) {
        const hitRes = new Response(cached.body, cached);
        hitRes.headers.set("X-Cache", "HIT");
        hitRes.headers.set("X-Request-Id", requestId);
        return hitRes;
      }
    }

    const payload = await executeSearchWithFallback(
      {
        q: parsed.q,
        city: parsed.city,
        category: parsed.category,
        dateWindow: parsed.dateWindow,
        limit: parsed.limit,
        offset: parsed.offset,
      },
      {
        env: runtimeEnv,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        fallbackSource: options.fallbackSource,
      },
    );

    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": payload.degraded ? DEGRADED_SEARCH_CACHE_CONTROL : LIVE_SEARCH_CACHE_CONTROL,
      "Cache-Tag": payload.cacheTags.join(","),
      "X-Cache": payload.degraded ? "BYPASS" : "MISS",
      "X-Search-Engine": payload.engine,
      "X-Search-Degraded": String(payload.degraded),
      "X-Request-Id": requestId,
    });

    const response = new Response(JSON.stringify(payload), { status: 200, headers });

    // Solo cacheamos 30s respuestas sanas de Meilisearch para no congelar estado degradado
    if (cache && !payload.degraded) {
      await cache.put(cacheKeyReq, response.clone());
    }

    return response;
  });

  return router;
}
