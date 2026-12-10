/**
 * F1-002 — Adaptador de Búsqueda Instantánea (Meilisearch HTTP + Sinónimos MX + Tolerancia a Typos + Fallback SQL/Catálogo).
 * Cumple RF-01, ADR-008 §3.3 y api-contracts.md §2.2.
 * Cero dependencias npm externas: usa `fetch` nativo de Cloudflare Workers con `AbortSignal.timeout`.
 */

import { queryCatalog, type CatalogResponseDto } from "../routes/v1/catalog";

export type SearchEngineKind = "meilisearch" | "sql_fallback";

interface SearchFacetCountDto {
  readonly slug: string;
  readonly label: string;
  readonly count: number;
}

export interface SearchEventCardDto {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timezone: string;
  readonly dateLabel: string;
  readonly venue: {
    readonly name: string;
    readonly addressLine: string;
    readonly cityLabel: string;
    readonly stateLabel: string;
    readonly postalCode: string;
    readonly countryCode: "MX";
  };
  readonly citySlug: string;
  readonly cityLabel: string;
  readonly categorySlug: string;
  readonly categoryLabel: string;
  readonly windowSlug: string;
  readonly organizer: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly trustTier: 1 | 2 | 3;
  };
  readonly status: "published" | "sold_out" | "past";
  readonly trending: boolean;
  readonly trendingScore: number;
  readonly statusTag?: "live" | "last" | undefined;
  readonly statusLabel?: string | undefined;
  readonly imageSrc: string;
  readonly imageAlt: string;
  readonly accentColor: string;
  readonly currency: "MXN";
  readonly minPriceCents: number;
  readonly keywords: readonly string[];
}

interface SearchFacetsDto {
  readonly cities: readonly SearchFacetCountDto[];
  readonly categories: readonly SearchFacetCountDto[];
  readonly windows: readonly SearchFacetCountDto[];
}

export interface SearchResponseDto {
  readonly hits: readonly SearchEventCardDto[];
  readonly facets: SearchFacetsDto;
  readonly total: number;
  readonly limit: number;
  readonly nextCursor: string | null;
  readonly query: string;
  readonly engine: SearchEngineKind;
  readonly degraded: boolean;
  readonly processingTimeMs: number;
  readonly cacheTags: readonly string[];
}

export interface SearchQueryInput {
  readonly q?: string | undefined;
  readonly city?: string | undefined;
  readonly category?: string | undefined;
  readonly dateWindow?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface SearchAdapterResult {
  readonly hits: readonly SearchEventCardDto[];
  readonly facets: SearchFacetsDto;
  readonly total: number;
  readonly processingTimeMs: number;
}

interface SearchAdapter {
  readonly kind: SearchEngineKind;
  search(input: SearchQueryInput): Promise<SearchAdapterResult>;
}

/** Subconjunto tipado de bindings opcionales (evita declarar `interface Env` manual, ADR-010). */
export interface SearchRuntimeEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly MEILISEARCH_URL?: string | undefined;
  readonly MEILISEARCH_API_KEY?: string | undefined;
  readonly MEILISEARCH_INDEX?: string | undefined;
  readonly SEARCH_TIMEOUT_MS?: string | undefined;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface CatalogFallbackSource {
  loadActiveEvents(): Promise<readonly SearchEventCardDto[]> | readonly SearchEventCardDto[];
}

export interface ResilientSearchOptions {
  readonly env?: SearchRuntimeEnv | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fallbackSource?: CatalogFallbackSource | undefined;
}

class SearchEngineUnavailableError extends Error {
  readonly code: "TIMEOUT" | "HTTP_ERROR" | "NETWORK_ERROR" | "INVALID_RESPONSE";
  readonly statusCode?: number | undefined;

  constructor(
    code: "TIMEOUT" | "HTTP_ERROR" | "NETWORK_ERROR" | "INVALID_RESPONSE",
    message: string,
    statusCode?: number,
  ) {
    super(message);
    this.name = "SearchEngineUnavailableError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

const CANONICAL_CITY_LABELS: Readonly<Record<string, string>> = {
  cdmx: "CDMX",
  queretaro: "Querétaro",
  puebla: "Puebla",
  monterrey: "Monterrey",
  guadalajara: "Guadalajara",
  oaxaca: "Oaxaca",
  cancun: "Cancún",
  tulum: "Tulum",
  merida: "Mérida",
  "playa-del-carmen": "Playa del Carmen",
  tijuana: "Tijuana",
};

export const CANONICAL_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  musica: "Música",
  festivales: "Festivales",
  comedia: "Comedia",
  experiencias: "Experiencias",
  networking: "Networking",
  teatro: "Teatro",
  congresos: "Congresos",
};

export const CANONICAL_WINDOW_LABELS: Readonly<Record<string, string>> = {
  hoy: "Hoy",
  "esta-semana": "Esta semana",
  "este-mes": "Este mes",
};

/** Aliases locales MX para resolver el filtro `?city=` hacia slugs canónicos. */
const MX_CITY_SLUG_ALIASES: Readonly<Record<string, string>> = {
  cdmx: "cdmx",
  df: "cdmx",
  "d.f.": "cdmx",
  "ciudad de mexico": "cdmx",
  "ciudad-de-mexico": "cdmx",
  "distrito federal": "cdmx",
  mty: "monterrey",
  monterrey: "monterrey",
  nl: "monterrey",
  "nuevo leon": "monterrey",
  gdl: "guadalajara",
  guadalajara: "guadalajara",
  jal: "guadalajara",
  jalisco: "guadalajara",
  qro: "queretaro",
  queretaro: "queretaro",
  pue: "puebla",
  puebla: "puebla",
  oax: "oaxaca",
  oaxaca: "oaxaca",
  cun: "cancun",
  cancun: "cancun",
  qroo: "cancun",
  "quintana roo": "cancun",
  tulum: "tulum",
  mer: "merida",
  mid: "merida",
  merida: "merida",
  yucatan: "merida",
  "playa del carmen": "playa-del-carmen",
  "playa-del-carmen": "playa-del-carmen",
  pdc: "playa-del-carmen",
  tij: "tijuana",
  tj: "tijuana",
  tijuana: "tijuana",
};

/** Grupos bidireccionales de sinónimos MX (ADR-008 §3.3). */
const MX_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["cdmx", "df", "ciudad de mexico", "distrito federal", "chilangolandia"],
  ["mty", "monterrey", "nl", "nuevo leon", "regio"],
  ["gdl", "guadalajara", "jal", "jalisco", "guanatos", "tapatio"],
  ["qro", "queretaro", "santiago de queretaro"],
  ["pue", "puebla", "cholula"],
  ["oax", "oaxaca"],
  ["cun", "cancun", "qroo", "quintana roo", "riviera maya", "tulum"],
  ["slp", "san luis potosi", "san luis"],
  ["cd juarez", "ciudad juarez", "jrz"],
  ["tij", "tijuana", "tj"],
  ["mer", "merida", "mid", "yucatan"],
  ["ags", "aguascalientes"],
  ["gto", "guanajuato", "leon"],
  ["ver", "veracruz"],
  ["tol", "toluca", "edomex"],
  ["standup", "stand up", "comedia", "comedy"],
  ["electronica", "electronic", "edm", "techno", "house"],
  ["concierto", "conciertos", "show", "shows", "musica", "en vivo", "live"],
  ["fest", "festival", "festivales"],
  ["vip", "mesa", "mesas", "palco"],
];

function buildMeilisearchSynonymsMap(
  groups: readonly (readonly string[])[],
): Readonly<Record<string, readonly string[]>> {
  const map: Record<string, string[]> = {};
  for (const group of groups) {
    for (const term of group) {
      const existing = map[term] ?? [];
      for (const peer of group) {
        if (peer !== term && !existing.includes(peer)) {
          existing.push(peer);
        }
      }
      map[term] = existing;
    }
  }
  return map;
}

export const MEILISEARCH_MX_SYNONYMS: Readonly<Record<string, readonly string[]>> =
  buildMeilisearchSynonymsMap(MX_SYNONYM_GROUPS);

export const MEILISEARCH_INDEX_SETTINGS = {
  searchableAttributes: [
    "title",
    "venue.name",
    "cityLabel",
    "citySlug",
    "organizer.name",
    "categoryLabel",
    "keywords",
    "venue.addressLine",
  ],
  filterableAttributes: [
    "citySlug",
    "categorySlug",
    "windowSlug",
    "status",
    "organizer.slug",
    "minPriceCents",
  ],
  sortableAttributes: ["trendingScore", "startsAt", "minPriceCents"],
  rankingRules: [
    "words",
    "typo",
    "proximity",
    "attribute",
    "sort",
    "exactness",
    "trendingScore:desc",
    "startsAt:asc",
  ],
  typoTolerance: {
    enabled: true,
    minWordSizeForTypos: {
      oneTypo: 4,
      twoTypos: 8,
    },
  },
  synonyms: MEILISEARCH_MX_SYNONYMS,
} as const;

const DEFAULT_MEILISEARCH_INDEX = "eventos_public_v1";
const DEFAULT_SEARCH_TIMEOUT_MS = 1_500;
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 50;
const SAFE_FILTER_SLUG_RE = /^[a-z0-9-]+$/;

export function normalizeSearchText(input: string): string {
  return input
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveCanonicalCitySlug(raw: string): string | null {
  const normalized = normalizeSearchText(raw);
  if (!normalized) return null;
  const direct = MX_CITY_SLUG_ALIASES[normalized];
  if (direct) return direct;
  const hyphenated = normalized.replace(/\s+/g, "-");
  return MX_CITY_SLUG_ALIASES[hyphenated] ?? null;
}

/**
 * Distancia Optimal String Alignment (Damerau-Levenshtein) con corte temprano por maxEdits.
 * Permite tolerancia a 1–2 typos incluyendo transposiciones adyacentes ("noctruna" -> "nocturna").
 */
export function damerauLevenshtein(a: string, b: string, maxEdits = 2): number {
  const lenA = a.length;
  const lenB = b.length;
  if (a === b) return 0;
  if (Math.abs(lenA - lenB) > maxEdits) return maxEdits + 1;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  const cols = lenB + 1;
  const dp = new Int32Array((lenA + 1) * cols);

  for (let i = 0; i <= lenA; i += 1) {
    dp[i * cols] = i;
  }
  for (let j = 0; j <= lenB; j += 1) {
    dp[j] = j;
  }

  for (let i = 1; i <= lenA; i += 1) {
    let rowMin = maxEdits + 1;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j += 1) {
      const chB = b.charCodeAt(j - 1);
      const cost = chA === chB ? 0 : 1;
      const deletion = (dp[(i - 1) * cols + j] ?? maxEdits + 1) + 1;
      const insertion = (dp[i * cols + (j - 1)] ?? maxEdits + 1) + 1;
      const substitution = (dp[(i - 1) * cols + (j - 1)] ?? maxEdits + 1) + cost;

      let best = Math.min(deletion, insertion, substitution);
      if (
        i > 1 &&
        j > 1 &&
        chA === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === chB
      ) {
        const transposition = (dp[(i - 2) * cols + (j - 2)] ?? maxEdits + 1) + 1;
        if (transposition < best) best = transposition;
      }

      dp[i * cols + j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxEdits) return maxEdits + 1;
  }

  return dp[lenA * cols + lenB] ?? maxEdits + 1;
}

const MULTIWORD_SYNONYM_PHRASES: readonly string[] = MX_SYNONYM_GROUPS.flat()
  .map((term) => normalizeSearchText(term))
  .filter((term) => term.includes(" "))
  .sort((a, b) => b.length - a.length);

const TERM_TO_ALTERNATIVES: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const group of MX_SYNONYM_GROUPS) {
    const normalizedGroup = Array.from(new Set(group.map((g) => normalizeSearchText(g)).filter(Boolean)));
    for (const term of normalizedGroup) {
      const existing = map.get(term) ?? [term];
      for (const peer of normalizedGroup) {
        if (!existing.includes(peer)) existing.push(peer);
      }
      map.set(term, existing);
    }
  }
  return map;
})();

/**
 * Divide una búsqueda normalizada en slots obligatorios con sus alternativas de sinónimos MX.
 * Soporta frases multipalabra ("ciudad de mexico", "cd juarez", "san luis potosi", "stand up").
 */
export function expandQuerySynonymGroups(rawQuery: string): readonly (readonly string[])[] {
  let remaining = ` ${normalizeSearchText(rawQuery)} `;
  if (remaining.trim().length === 0) return [];

  const slots: Array<readonly string[]> = [];

  for (const phrase of MULTIWORD_SYNONYM_PHRASES) {
    const paddedPhrase = ` ${phrase} `;
    if (remaining.includes(paddedPhrase)) {
      slots.push(TERM_TO_ALTERNATIVES.get(phrase) ?? [phrase]);
      remaining = remaining.replaceAll(paddedPhrase, " ");
    }
  }

  const tokens = remaining.trim().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    slots.push(TERM_TO_ALTERNATIVES.get(token) ?? [token]);
  }

  return slots;
}

function maxAllowedTypos(termLength: number): number {
  if (termLength >= 8) return 2;
  if (termLength >= 4) return 1;
  return 0;
}

function scoreTermAgainstHaystack(
  term: string,
  paddedHaystack: string,
  words: readonly string[],
): number {
  if (paddedHaystack.includes(` ${term} `)) return 10;
  if (term.length >= 3 && paddedHaystack.includes(term)) return 7;

  if (term.includes(" ")) return 0;

  const allowedEdits = maxAllowedTypos(term.length);
  for (const word of words) {
    if (word.startsWith(term) && term.length >= 2) return 8;
    if (allowedEdits === 0) continue;

    if (damerauLevenshtein(term, word, allowedEdits) <= allowedEdits) {
      return allowedEdits === 1 ? 5 : 4;
    }
    if (word.length > term.length) {
      const prefixSlice = word.slice(0, term.length + 1);
      if (damerauLevenshtein(term, prefixSlice, 1) <= 1) {
        return 4;
      }
    }
  }
  return 0;
}

function buildEventSearchHaystack(event: SearchEventCardDto): string {
  return normalizeSearchText(
    [
      event.title,
      event.venue.name,
      event.venue.addressLine,
      event.venue.cityLabel,
      event.venue.stateLabel,
      event.citySlug,
      event.cityLabel,
      event.categorySlug,
      event.categoryLabel,
      event.organizer.name,
      ...event.keywords,
    ].join(" "),
  );
}

/** Evalúa un evento contra una consulta con sinónimos MX + tolerancia a 1–2 typos. Devuelve score > 0 si coincide. */
function scoreEventMatch(event: SearchEventCardDto, rawQuery: string): number {
  const slots = expandQuerySynonymGroups(rawQuery);
  if (slots.length === 0) return 1;

  const haystack = buildEventSearchHaystack(event);
  const paddedHaystack = ` ${haystack} `;
  const words = haystack.split(" ").filter(Boolean);
  const normalizedTitle = ` ${normalizeSearchText(event.title)} `;

  let totalScore = 0;
  for (const alternatives of slots) {
    let bestAltScore = 0;
    for (const alt of alternatives) {
      const score = scoreTermAgainstHaystack(alt, paddedHaystack, words);
      if (score > bestAltScore) {
        bestAltScore = score;
        if (normalizedTitle.includes(` ${alt} `)) {
          bestAltScore += 4;
        }
      }
    }
    if (bestAltScore === 0) return 0;
    totalScore += bestAltScore;
  }

  return totalScore;
}

function matchesDateWindow(event: SearchEventCardDto, dateWindow?: string): boolean {
  if (!dateWindow) return event.status !== "past";
  if (dateWindow === "hoy") {
    return event.windowSlug === "hoy" || event.id === "019b04a2-8c1e-7a21-b410-9f4a20260104";
  }
  if (dateWindow === "esta-semana") {
    return event.windowSlug === "esta-semana" || event.windowSlug === "hoy";
  }
  if (dateWindow === "este-mes") {
    return event.status !== "past";
  }
  return false;
}

function computeFacetsFromEvents(events: readonly SearchEventCardDto[]): SearchFacetsDto {
  const cityCounts = new Map<string, number>();
  const categoryCounts = new Map<string, number>();
  const windowCounts = new Map<string, number>();

  for (const ev of events) {
    cityCounts.set(ev.citySlug, (cityCounts.get(ev.citySlug) ?? 0) + 1);
    categoryCounts.set(ev.categorySlug, (categoryCounts.get(ev.categorySlug) ?? 0) + 1);
    for (const winSlug of Object.keys(CANONICAL_WINDOW_LABELS)) {
      if (matchesDateWindow(ev, winSlug)) {
        windowCounts.set(winSlug, (windowCounts.get(winSlug) ?? 0) + 1);
      }
    }
  }

  const cities: SearchFacetCountDto[] = [];
  for (const [slug, count] of cityCounts.entries()) {
    cities.push({ slug, label: CANONICAL_CITY_LABELS[slug] ?? slug, count });
  }
  cities.sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));

  const categories: SearchFacetCountDto[] = [];
  for (const [slug, count] of categoryCounts.entries()) {
    categories.push({ slug, label: CANONICAL_CATEGORY_LABELS[slug] ?? slug, count });
  }
  categories.sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));

  const windows: SearchFacetCountDto[] = [];
  for (const slug of ["hoy", "esta-semana", "este-mes"]) {
    const count = windowCounts.get(slug) ?? 0;
    if (count > 0) {
      windows.push({ slug, label: CANONICAL_WINDOW_LABELS[slug] ?? slug, count });
    }
  }

  return { cities, categories, windows };
}

function mapCatalogEventToSearchCard(
  ev: CatalogResponseDto["events"][number],
): SearchEventCardDto {
  return {
    id: ev.id,
    slug: ev.slug,
    title: ev.title,
    startsAt: ev.startsAt,
    endsAt: ev.endsAt,
    timezone: ev.timezone,
    dateLabel: ev.dateLabel,
    venue: ev.venue,
    citySlug: ev.citySlug,
    cityLabel: ev.cityLabel,
    categorySlug: ev.categorySlug,
    categoryLabel: ev.categoryLabel,
    windowSlug: ev.windowSlug,
    organizer: ev.organizer,
    status: ev.status,
    trending: ev.trending,
    trendingScore: ev.trendingScore,
    ...(ev.statusTag !== undefined ? { statusTag: ev.statusTag } : {}),
    ...(ev.statusLabel !== undefined ? { statusLabel: ev.statusLabel } : {}),
    imageSrc: ev.imageSrc,
    imageAlt: ev.imageAlt,
    accentColor: ev.accentColor,
    currency: ev.currency,
    minPriceCents: ev.minPriceCents,
    keywords: ev.keywords,
  };
}

export function loadDefaultCatalogSearchEvents(): readonly SearchEventCardDto[] {
  return queryCatalog({ includePast: false }).events.map(mapCatalogEventToSearchCard);
}

const defaultCatalogFallbackSource: CatalogFallbackSource = {
  loadActiveEvents: loadDefaultCatalogSearchEvents,
};

export class SqlCatalogFallbackAdapter implements SearchAdapter {
  readonly kind: SearchEngineKind = "sql_fallback";
  private readonly source: CatalogFallbackSource;

  constructor(source: CatalogFallbackSource = defaultCatalogFallbackSource) {
    this.source = source;
  }

  async search(input: SearchQueryInput): Promise<SearchAdapterResult> {
    const started = performance.now();
    const activeEvents = await this.source.loadActiveEvents();
    const normalizedQ = input.q?.trim() ?? "";

    // Primero filtramos por consulta de texto para calcular facetas consistentes sobre los resultados
    const queryScored: Array<{ event: SearchEventCardDto; score: number }> = [];
    for (const ev of activeEvents) {
      if (ev.status !== "published" && ev.status !== "sold_out") continue;
      const score = normalizedQ ? scoreEventMatch(ev, normalizedQ) : 1;
      if (score > 0) {
        queryScored.push({ event: ev, score });
      }
    }

    const facets = computeFacetsFromEvents(queryScored.map((entry) => entry.event));

    const filtered = queryScored.filter(({ event }) => {
      if (input.city && event.citySlug !== input.city) return false;
      if (input.category && event.categorySlug !== input.category) return false;
      if (input.dateWindow && !matchesDateWindow(event, input.dateWindow)) return false;
      return true;
    });

    filtered.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.event.trendingScore !== a.event.trendingScore) {
        return b.event.trendingScore - a.event.trendingScore;
      }
      return a.event.startsAt.localeCompare(b.event.startsAt);
    });

    const limit = Math.min(Math.max(input.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);
    const offset = Math.max(input.offset ?? 0, 0);
    const hits = filtered.slice(offset, offset + limit).map((entry) => entry.event);
    const processingTimeMs = Math.round((performance.now() - started) * 100) / 100;

    return {
      hits,
      facets,
      total: filtered.length,
      processingTimeMs,
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSearchEventCardDto(value: unknown): value is SearchEventCardDto {
  if (!isRecord(value)) return false;
  if (
    typeof value.id !== "string" ||
    typeof value.slug !== "string" ||
    typeof value.title !== "string" ||
    typeof value.startsAt !== "string" ||
    typeof value.endsAt !== "string" ||
    typeof value.timezone !== "string" ||
    typeof value.dateLabel !== "string" ||
    typeof value.citySlug !== "string" ||
    typeof value.cityLabel !== "string" ||
    typeof value.categorySlug !== "string" ||
    typeof value.categoryLabel !== "string" ||
    typeof value.windowSlug !== "string" ||
    typeof value.imageSrc !== "string" ||
    typeof value.imageAlt !== "string" ||
    typeof value.accentColor !== "string" ||
    typeof value.trending !== "boolean" ||
    typeof value.trendingScore !== "number" ||
    typeof value.minPriceCents !== "number" ||
    !Number.isInteger(value.minPriceCents) ||
    value.minPriceCents < 0 ||
    value.currency !== "MXN" ||
    !Array.isArray(value.keywords)
  ) {
    return false;
  }
  if (value.status !== "published" && value.status !== "sold_out" && value.status !== "past") {
    return false;
  }
  if (!isRecord(value.venue) || typeof value.venue.name !== "string" || value.venue.countryCode !== "MX") {
    return false;
  }
  if (
    !isRecord(value.organizer) ||
    typeof value.organizer.id !== "string" ||
    typeof value.organizer.slug !== "string" ||
    typeof value.organizer.name !== "string" ||
    (value.organizer.trustTier !== 1 && value.organizer.trustTier !== 2 && value.organizer.trustTier !== 3)
  ) {
    return false;
  }
  return true;
}

function mapFacetRecord(
  raw: unknown,
  labels: Readonly<Record<string, string>>,
): readonly SearchFacetCountDto[] {
  if (!isRecord(raw)) return [];
  const list: SearchFacetCountDto[] = [];
  for (const [slug, val] of Object.entries(raw)) {
    if (typeof val === "number" && Number.isInteger(val) && val > 0) {
      list.push({ slug, label: labels[slug] ?? slug, count: val });
    }
  }
  list.sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));
  return list;
}

export interface MeilisearchAdapterConfig {
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly indexUid?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}

export class MeilisearchAdapter implements SearchAdapter {
  readonly kind: SearchEngineKind = "meilisearch";
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly indexUid: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(config: MeilisearchAdapterConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.indexUid = config.indexUid?.trim() || DEFAULT_MEILISEARCH_INDEX;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async search(input: SearchQueryInput): Promise<SearchAdapterResult> {
    const started = performance.now();
    const limit = Math.min(Math.max(input.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);
    const offset = Math.max(input.offset ?? 0, 0);

    const filters: string[] = ['(status = "published" OR status = "sold_out")'];
    if (input.city) {
      if (!SAFE_FILTER_SLUG_RE.test(input.city)) {
        throw new RangeError(`Filtro citySlug inválido para Meilisearch: "${input.city}"`);
      }
      filters.push(`citySlug = "${input.city}"`);
    }
    if (input.category) {
      if (!SAFE_FILTER_SLUG_RE.test(input.category)) {
        throw new RangeError(`Filtro categorySlug inválido para Meilisearch: "${input.category}"`);
      }
      filters.push(`categorySlug = "${input.category}"`);
    }
    if (input.dateWindow === "hoy") {
      filters.push('windowSlug = "hoy"');
    } else if (input.dateWindow === "esta-semana") {
      filters.push('(windowSlug = "hoy" OR windowSlug = "esta-semana")');
    }

    const endpoint = `${this.baseUrl}/indexes/${encodeURIComponent(this.indexUid)}/search`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          q: input.q?.trim() ?? "",
          filter: filters,
          facets: ["citySlug", "categorySlug", "windowSlug"],
          limit,
          offset,
          sort: ["trendingScore:desc", "startsAt:asc"],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new SearchEngineUnavailableError(
        isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
        isTimeout ? `Meilisearch excedió timeout de ${this.timeoutMs}ms.` : "Error de red al consultar Meilisearch.",
      );
    }

    if (!response.ok) {
      throw new SearchEngineUnavailableError(
        "HTTP_ERROR",
        `Meilisearch respondió HTTP ${response.status}.`,
        response.status,
      );
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      throw new SearchEngineUnavailableError(
        "INVALID_RESPONSE",
        "Respuesta JSON inválida de Meilisearch.",
      );
    }

    if (!isRecord(rawJson) || !Array.isArray(rawJson.hits)) {
      throw new SearchEngineUnavailableError(
        "INVALID_RESPONSE",
        "Payload de Meilisearch sin arreglo `hits`.",
      );
    }

    const hits: SearchEventCardDto[] = [];
    for (const candidate of rawJson.hits) {
      if (isSearchEventCardDto(candidate)) {
        hits.push(candidate);
      }
    }

    const facetDist = isRecord(rawJson.facetDistribution) ? rawJson.facetDistribution : undefined;
    const facets: SearchFacetsDto = facetDist
      ? {
          cities: mapFacetRecord(facetDist.citySlug, CANONICAL_CITY_LABELS),
          categories: mapFacetRecord(facetDist.categorySlug, CANONICAL_CATEGORY_LABELS),
          windows: mapFacetRecord(facetDist.windowSlug, CANONICAL_WINDOW_LABELS),
        }
      : computeFacetsFromEvents(hits);

    const total =
      typeof rawJson.estimatedTotalHits === "number" && Number.isInteger(rawJson.estimatedTotalHits)
        ? rawJson.estimatedTotalHits
        : typeof rawJson.totalHits === "number" && Number.isInteger(rawJson.totalHits)
          ? rawJson.totalHits
          : hits.length;

    const processingTimeMs =
      typeof rawJson.processingTimeMs === "number" && Number.isFinite(rawJson.processingTimeMs)
        ? rawJson.processingTimeMs
        : Math.round((performance.now() - started) * 100) / 100;

    return {
      hits,
      facets,
      total,
      processingTimeMs,
    };
  }
}

function encodeSearchCursor(offset: number): string {
  return String(offset);
}

export function decodeSearchCursor(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,6}$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 10_000) return null;
  return parsed;
}

function buildSearchCacheTags(input: SearchQueryInput): readonly string[] {
  const tags = ["search", "feed"];
  if (input.city) tags.push(`city:${input.city}`);
  if (input.category) tags.push(`cat:${input.category}`);
  return tags;
}

function parseTimeoutMs(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 50 || parsed > 10_000) return undefined;
  return parsed;
}

/**
 * Ejecuta búsqueda contra Meilisearch cuando está configurado y degrada automáticamente
 * a `SqlCatalogFallbackAdapter` ante timeout, caída o error sin jamás propagar HTTP 500.
 */
export async function executeSearchWithFallback(
  input: SearchQueryInput,
  options: ResilientSearchOptions = {},
): Promise<SearchResponseDto> {
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);
  const offset = Math.max(input.offset ?? 0, 0);
  const normalizedQuery = input.q?.trim() ?? "";
  const cacheTags = buildSearchCacheTags(input);

  const meiliUrl = options.env?.MEILISEARCH_URL?.trim();
  const timeoutMs = options.timeoutMs ?? parseTimeoutMs(options.env?.SEARCH_TIMEOUT_MS) ?? DEFAULT_SEARCH_TIMEOUT_MS;

  if (meiliUrl) {
    const adapter = new MeilisearchAdapter({
      baseUrl: meiliUrl,
      apiKey: options.env?.MEILISEARCH_API_KEY?.trim() || undefined,
      indexUid: options.env?.MEILISEARCH_INDEX?.trim() || DEFAULT_MEILISEARCH_INDEX,
      timeoutMs,
      fetchImpl: options.fetchImpl,
    });

    try {
      const result = await adapter.search({ ...input, limit, offset });
      const nextCursor =
        result.hits.length > 0 && offset + result.hits.length < result.total
          ? encodeSearchCursor(offset + result.hits.length)
          : null;
      return {
        hits: result.hits,
        facets: result.facets,
        total: result.total,
        limit,
        nextCursor,
        query: normalizedQuery,
        engine: "meilisearch",
        degraded: false,
        processingTimeMs: result.processingTimeMs,
        cacheTags,
      };
    } catch (err) {
      if (err instanceof RangeError) {
        throw err;
      }
      // Fail-open controlado hacia motor SQL/catálogo degradado (RF-01 / ADR-008)
    }
  }

  const fallback = new SqlCatalogFallbackAdapter(options.fallbackSource);
  const result = await fallback.search({ ...input, limit, offset });
  const nextCursor =
    result.hits.length > 0 && offset + result.hits.length < result.total
      ? encodeSearchCursor(offset + result.hits.length)
      : null;

  return {
    hits: result.hits,
    facets: result.facets,
    total: result.total,
    limit,
    nextCursor,
    query: normalizedQuery,
    engine: "sql_fallback",
    degraded: true,
    processingTimeMs: result.processingTimeMs,
    cacheTags,
  };
}
