/**
 * F1-002 — Cliente ultraliviano de búsqueda instantánea para Storefront (< 2 kB gzip minificado).
 * Sin dependencias externas: sinónimos MX, tolerancia a 1–2 typos, fetch con AbortController y fallback local.
 */

import type { FilterGroup } from "@eventos/ui";
import {
  FILTER_PANEL_GROUPS,
  matchesFilter,
  matchesWindowSlug,
  type StorefrontEvent,
} from "../../data/catalog";

export type StorefrontSearchEngine = "meilisearch" | "sql_fallback" | "local_fallback";

interface RemoteSearchFacetCount {
  readonly slug: string;
  readonly label: string;
  readonly count: number;
}

export interface RemoteSearchFacets {
  readonly cities: readonly RemoteSearchFacetCount[];
  readonly categories: readonly RemoteSearchFacetCount[];
  readonly windows: readonly RemoteSearchFacetCount[];
}

export interface RemoteSearchResponse {
  readonly hitIds: readonly string[];
  readonly facets: RemoteSearchFacets;
  readonly total: number;
  readonly engine: "meilisearch" | "sql_fallback";
  readonly degraded: boolean;
  readonly processingTimeMs: number;
}

const MX_SYNONYM_ROWS = [
  "cdmx|df|ciudad de mexico|distrito federal|chilangolandia",
  "mty|monterrey|nl|nuevo leon|regio",
  "gdl|guadalajara|jal|jalisco|guanatos|tapatio",
  "qro|queretaro|santiago de queretaro",
  "pue|puebla|cholula",
  "oax|oaxaca",
  "cun|cancun|qroo|quintana roo|riviera maya|tulum",
  "slp|san luis potosi|san luis",
  "cd juarez|ciudad juarez|jrz",
  "standup|stand up|comedia|comedy",
  "electronica|electronic|edm|techno|house",
  "concierto|conciertos|show|shows|musica|en vivo|live",
  "fest|festival|festivales",
] as const;

function normalizeMxText(input: string): string {
  return input
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SYNONYM_GROUPS = MX_SYNONYM_ROWS.map((row) => row.split("|"));
const MULTIWORD_PHRASES = SYNONYM_GROUPS.flat()
  .filter((t) => t.includes(" "))
  .sort((a, b) => b.length - a.length);

const SYNONYM_LOOKUP = new Map<string, readonly string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    const existing = SYNONYM_LOOKUP.get(term);
    SYNONYM_LOOKUP.set(term, existing ? Array.from(new Set([...existing, ...group])) : group);
  }
}

export function getMxCitySynonyms(citySlug: string): readonly string[] {
  return SYNONYM_LOOKUP.get(normalizeMxText(citySlug)) ?? [citySlug];
}

export function getMxEventKeywords(event: StorefrontEvent): readonly string[] {
  return Array.from(
    new Set([
      event.city,
      event.venue.name,
      event.venue.cityLabel,
      event.organizer.name,
      event.categoryLabel,
      ...event.keywords,
      ...getMxCitySynonyms(event.citySlug),
      ...(SYNONYM_LOOKUP.get(normalizeMxText(event.category)) ?? []),
    ]),
  );
}

function withinEditDistance(a: string, b: string, maxEdits: number): boolean {
  const m = a.length;
  const n = b.length;
  if (a === b) return true;
  if (Math.abs(m - n) > maxEdits) return false;
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = 0; i <= m; i += 1) dp[i * cols] = i;
  for (let j = 0; j <= n; j += 1) dp[j] = j;

  for (let i = 1; i <= m; i += 1) {
    let rowMin = maxEdits + 1;
    for (let j = 1; j <= n; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let best = Math.min(
        (dp[(i - 1) * cols + j] ?? 9) + 1,
        (dp[i * cols + j - 1] ?? 9) + 1,
        (dp[(i - 1) * cols + j - 1] ?? 9) + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, (dp[(i - 2) * cols + j - 2] ?? 9) + 1);
      }
      dp[i * cols + j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxEdits) return false;
  }
  return (dp[m * cols + n] ?? 9) <= maxEdits;
}

/** Coincidencia local instantánea con sinónimos MX + tolerancia a 1–2 typos. */
export function matchesStorefrontQuery(event: StorefrontEvent, rawQuery: string): boolean {
  let rem = ` ${normalizeMxText(rawQuery)} `;
  if (!rem.trim()) return true;

  const slots: Array<readonly string[]> = [];
  for (const phrase of MULTIWORD_PHRASES) {
    const padded = ` ${phrase} `;
    if (rem.includes(padded)) {
      slots.push(SYNONYM_LOOKUP.get(phrase) ?? [phrase]);
      rem = rem.replaceAll(padded, " ");
    }
  }
  for (const tok of rem.trim().split(/\s+/).filter(Boolean)) {
    slots.push(SYNONYM_LOOKUP.get(tok) ?? [tok]);
  }

  const hay = normalizeMxText(
    `${event.title} ${event.venue.name} ${event.venue.cityLabel} ${event.city} ${event.citySlug} ${event.category} ${event.categoryLabel} ${event.organizer.name} ${event.keywords.join(" ")}`,
  );
  const paddedHay = ` ${hay} `;
  const words = hay.split(" ").filter(Boolean);

  return slots.every((alts) =>
    alts.some((alt) => {
      if (paddedHay.includes(` ${alt} `) || (alt.length >= 3 && paddedHay.includes(alt))) return true;
      if (alt.includes(" ")) return false;
      const maxEdits = alt.length >= 8 ? 2 : alt.length >= 4 ? 1 : 0;
      return words.some(
        (w) =>
          (alt.length >= 2 && w.startsWith(alt)) ||
          (maxEdits > 0 && withinEditDistance(alt, w, maxEdits)) ||
          (maxEdits > 0 && w.length > alt.length && withinEditDistance(alt, w.slice(0, alt.length + 1), 1)),
      );
    }),
  );
}

export function buildFilterGroupsWithCounts(
  events: readonly StorefrontEvent[],
  remoteFacets?: RemoteSearchFacets,
): readonly FilterGroup[] {
  const counts = new Map<string, number>();
  let total = 0;

  if (remoteFacets) {
    for (const c of remoteFacets.cities) {
      counts.set(`city:${c.slug}`, c.count);
      total += c.count;
    }
    for (const cat of remoteFacets.categories) counts.set(`cat:${cat.slug}`, cat.count);
    for (const w of remoteFacets.windows) counts.set(`window:${w.slug}`, w.count);
  } else {
    for (const ev of events) {
      if (ev.window === "pasado") continue;
      total += 1;
      counts.set(`city:${ev.citySlug}`, (counts.get(`city:${ev.citySlug}`) ?? 0) + 1);
      counts.set(`cat:${ev.category}`, (counts.get(`cat:${ev.category}`) ?? 0) + 1);
      if (matchesWindowSlug(ev, "hoy")) counts.set("window:hoy", (counts.get("window:hoy") ?? 0) + 1);
      if (matchesWindowSlug(ev, "esta-semana")) {
        counts.set("window:esta-semana", (counts.get("window:esta-semana") ?? 0) + 1);
      }
      counts.set("window:este-mes", total);
    }
  }

  return FILTER_PANEL_GROUPS.map((group) => ({
    ...group,
    options: group.options.map((opt) => ({
      ...opt,
      count: opt.id === "all" ? total : (counts.get(opt.id) ?? 0),
    })),
  }));
}

export function searchStorefrontLocally(
  events: readonly StorefrontEvent[],
  query: string,
  activeFilter: string,
): {
  readonly hits: readonly StorefrontEvent[];
  readonly queryMatchedEvents: readonly StorefrontEvent[];
} {
  const activeOnly = events.filter((ev) => ev.window !== "pasado");
  const trimmed = query.trim();
  const queryMatchedEvents = trimmed
    ? activeOnly.filter((ev) => matchesStorefrontQuery(ev, trimmed))
    : activeOnly;
  return {
    hits: queryMatchedEvents.filter((ev) => matchesFilter(ev, activeFilter)),
    queryMatchedEvents,
  };
}

export function resolveSearchApiBaseUrl(override?: string | null): string | null {
  if (override !== undefined) return override?.trim() ? override.trim().replace(/\/+$/, "") : null;
  const envUrl =
    typeof import.meta !== "undefined" && typeof import.meta.env?.VITE_API_CORE_URL === "string"
      ? import.meta.env.VITE_API_CORE_URL.trim()
      : "";
  if (envUrl) return envUrl.replace(/\/+$/, "");
  return typeof window !== "undefined" && window.location.hostname === "eventos.now"
    ? "https://api.eventos.now"
    : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseFacetList(raw: unknown): readonly RemoteSearchFacetCount[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is RemoteSearchFacetCount =>
      isRecord(item) && typeof item.slug === "string" && typeof item.label === "string" && typeof item.count === "number",
  );
}

export type StorefrontFetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export async function fetchRemoteSearch(
  params: { readonly q: string; readonly filterId: string; readonly limit?: number | undefined },
  options: {
    readonly apiBaseUrl: string;
    readonly signal?: AbortSignal | undefined;
    readonly timeoutMs?: number | undefined;
    readonly fetchImpl?: StorefrontFetchLike | undefined;
  },
): Promise<RemoteSearchResponse> {
  const url = new URL(`${options.apiBaseUrl}/api/v1/search`);
  if (params.q.trim()) url.searchParams.set("q", params.q.trim());
  if (params.filterId.startsWith("city:")) url.searchParams.set("city", params.filterId.slice(5));
  if (params.filterId.startsWith("cat:")) url.searchParams.set("category", params.filterId.slice(4));
  if (params.filterId.startsWith("window:")) url.searchParams.set("date_window", params.filterId.slice(7));
  if (params.limit) url.searchParams.set("limit", String(params.limit));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 2_000);
  const onAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const res = await (options.fetchImpl ?? fetch)(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Search HTTP ${res.status}`);
    const json: unknown = await res.json();
    if (!isRecord(json) || !Array.isArray(json.hits)) throw new Error("Invalid search payload");
    const hitIds = json.hits.filter((h): h is { id: string } => isRecord(h) && typeof h.id === "string").map((h) => h.id);
    const rawFacets = isRecord(json.facets) ? json.facets : {};
    const engine = json.engine === "meilisearch" ? "meilisearch" : "sql_fallback";
    return {
      hitIds,
      facets: {
        cities: parseFacetList(rawFacets.cities),
        categories: parseFacetList(rawFacets.categories),
        windows: parseFacetList(rawFacets.windows),
      },
      total: typeof json.total === "number" ? json.total : hitIds.length,
      engine,
      degraded: json.degraded === true || engine === "sql_fallback",
      processingTimeMs: typeof json.processingTimeMs === "number" ? json.processingTimeMs : 0,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
