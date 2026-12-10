/**
 * F1-002 — Queue Consumer Idempotente de Indexación Meilisearch (`search-index-queue`, `apps/workflows-worker`).
 * Cumple RF-01 y ADR-008 §3.3 / Guardrail #1:
 * - Deduplicación por `eventId` conservando la mayor `revision` dentro del batch.
 * - Eventos `cancelled`, `draft`, `past` o `isUnlisted: true` se remueven del índice público (`delete-batch`).
 * - Sincronización de sinónimos MX y tolerancia tipográfica 1–2 chars (`PATCH /indexes/{uid}/settings`).
 * - Cero dependencias npm externas: `fetch` nativo de Cloudflare Workers con `AbortSignal.timeout`.
 */

import { isValidUuid } from "@eventos/ticketing-domain";

const DEFAULT_MEILISEARCH_INDEX = "eventos_public_v1";
const DEFAULT_INDEX_TIMEOUT_MS = 3_000;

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

function buildSynonymsRecord(
  groups: readonly (readonly string[])[],
): Readonly<Record<string, readonly string[]>> {
  const map: Record<string, string[]> = {};
  for (const group of groups) {
    for (const term of group) {
      const peers = map[term] ?? [];
      for (const peer of group) {
        if (peer !== term && !peers.includes(peer)) {
          peers.push(peer);
        }
      }
      map[term] = peers;
    }
  }
  return map;
}

export const MEILISEARCH_MX_SYNONYMS: Readonly<Record<string, readonly string[]>> =
  buildSynonymsRecord(MX_SYNONYM_GROUPS);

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

type SearchIndexEventStatus = "draft" | "published" | "sold_out" | "cancelled" | "past";

export interface SearchIndexDocument {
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
  readonly status: SearchIndexEventStatus;
  readonly isUnlisted?: boolean | undefined;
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

export type SearchIndexMessage =
  | {
      readonly action: "upsert";
      readonly eventId: string;
      readonly revision: number;
      readonly updatedAt: string;
      readonly document: SearchIndexDocument;
    }
  | {
      readonly action: "delete";
      readonly eventId: string;
      readonly revision: number;
      readonly reason?: "cancelled" | "deleted" | "unlisted" | "past" | undefined;
    }
  | {
      readonly action: "sync_settings";
      readonly idempotencyKey: string;
    };

/** Subconjunto tipado de bindings opcionales (evita declarar `interface Env` manual, ADR-010). */
export interface SearchConsumerEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly MEILISEARCH_URL?: string | undefined;
  readonly MEILISEARCH_API_KEY?: string | undefined;
  readonly MEILISEARCH_INDEX?: string | undefined;
  readonly SEARCH_INDEX_TIMEOUT_MS?: string | undefined;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface SearchConsumerOptions {
  readonly fetchImpl?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface SearchBatchResult {
  readonly upsertedIds: readonly string[];
  readonly deletedIds: readonly string[];
  readonly settingsSynced: boolean;
  readonly deduplicatedCount: number;
  readonly invalidCount: number;
  readonly retriedCount: number;
  readonly skippedUnconfigured: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidEventStatus(value: unknown): value is SearchIndexEventStatus {
  return (
    value === "draft" ||
    value === "published" ||
    value === "sold_out" ||
    value === "cancelled" ||
    value === "past"
  );
}

function parseSearchIndexDocument(raw: unknown): SearchIndexDocument | null {
  if (!isRecord(raw)) return null;
  if (
    !isNonEmptyString(raw.id) ||
    !isValidUuid(raw.id) ||
    !isNonEmptyString(raw.slug) ||
    !isNonEmptyString(raw.title) ||
    !isNonEmptyString(raw.startsAt) ||
    !isNonEmptyString(raw.endsAt) ||
    !isNonEmptyString(raw.timezone) ||
    !isNonEmptyString(raw.dateLabel) ||
    !isNonEmptyString(raw.citySlug) ||
    !isNonEmptyString(raw.cityLabel) ||
    !isNonEmptyString(raw.categorySlug) ||
    !isNonEmptyString(raw.categoryLabel) ||
    !isNonEmptyString(raw.windowSlug) ||
    !isNonEmptyString(raw.imageSrc) ||
    !isNonEmptyString(raw.imageAlt) ||
    !isNonEmptyString(raw.accentColor) ||
    !isValidEventStatus(raw.status) ||
    typeof raw.trending !== "boolean" ||
    typeof raw.trendingScore !== "number" ||
    !Number.isFinite(raw.trendingScore) ||
    raw.currency !== "MXN" ||
    typeof raw.minPriceCents !== "number" ||
    !Number.isInteger(raw.minPriceCents) ||
    raw.minPriceCents < 0 ||
    !Array.isArray(raw.keywords) ||
    !raw.keywords.every((kw) => typeof kw === "string")
  ) {
    return null;
  }

  if (
    !isRecord(raw.venue) ||
    !isNonEmptyString(raw.venue.name) ||
    !isNonEmptyString(raw.venue.addressLine) ||
    !isNonEmptyString(raw.venue.cityLabel) ||
    !isNonEmptyString(raw.venue.stateLabel) ||
    !isNonEmptyString(raw.venue.postalCode) ||
    raw.venue.countryCode !== "MX"
  ) {
    return null;
  }

  if (
    !isRecord(raw.organizer) ||
    !isNonEmptyString(raw.organizer.id) ||
    !isValidUuid(raw.organizer.id) ||
    !isNonEmptyString(raw.organizer.slug) ||
    !isNonEmptyString(raw.organizer.name) ||
    (raw.organizer.trustTier !== 1 &&
      raw.organizer.trustTier !== 2 &&
      raw.organizer.trustTier !== 3)
  ) {
    return null;
  }

  const isUnlisted = typeof raw.isUnlisted === "boolean" ? raw.isUnlisted : undefined;
  const statusTag = raw.statusTag === "live" || raw.statusTag === "last" ? raw.statusTag : undefined;
  const statusLabel = isNonEmptyString(raw.statusLabel) ? raw.statusLabel : undefined;

  return {
    id: raw.id,
    slug: raw.slug,
    title: raw.title,
    startsAt: raw.startsAt,
    endsAt: raw.endsAt,
    timezone: raw.timezone,
    dateLabel: raw.dateLabel,
    venue: {
      name: raw.venue.name,
      addressLine: raw.venue.addressLine,
      cityLabel: raw.venue.cityLabel,
      stateLabel: raw.venue.stateLabel,
      postalCode: raw.venue.postalCode,
      countryCode: "MX",
    },
    citySlug: raw.citySlug,
    cityLabel: raw.cityLabel,
    categorySlug: raw.categorySlug,
    categoryLabel: raw.categoryLabel,
    windowSlug: raw.windowSlug,
    organizer: {
      id: raw.organizer.id,
      slug: raw.organizer.slug,
      name: raw.organizer.name,
      trustTier: raw.organizer.trustTier,
    },
    status: raw.status,
    ...(isUnlisted !== undefined ? { isUnlisted } : {}),
    trending: raw.trending,
    trendingScore: raw.trendingScore,
    ...(statusTag !== undefined ? { statusTag } : {}),
    ...(statusLabel !== undefined ? { statusLabel } : {}),
    imageSrc: raw.imageSrc,
    imageAlt: raw.imageAlt,
    accentColor: raw.accentColor,
    currency: "MXN",
    minPriceCents: raw.minPriceCents,
    keywords: raw.keywords,
  };
}

function parseSearchIndexMessage(raw: unknown): SearchIndexMessage | null {
  if (!isRecord(raw) || !isNonEmptyString(raw.action)) return null;

  if (raw.action === "sync_settings") {
    if (!isNonEmptyString(raw.idempotencyKey)) return null;
    return { action: "sync_settings", idempotencyKey: raw.idempotencyKey.trim() };
  }

  if (
    !isNonEmptyString(raw.eventId) ||
    !isValidUuid(raw.eventId) ||
    typeof raw.revision !== "number" ||
    !Number.isInteger(raw.revision) ||
    raw.revision < 1
  ) {
    return null;
  }

  if (raw.action === "delete") {
    const reason =
      raw.reason === "cancelled" ||
      raw.reason === "deleted" ||
      raw.reason === "unlisted" ||
      raw.reason === "past"
        ? raw.reason
        : undefined;
    return {
      action: "delete",
      eventId: raw.eventId,
      revision: raw.revision,
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  if (raw.action === "upsert") {
    if (!isNonEmptyString(raw.updatedAt)) return null;
    const document = parseSearchIndexDocument(raw.document);
    if (!document || document.id !== raw.eventId) return null;
    return {
      action: "upsert",
      eventId: raw.eventId,
      revision: raw.revision,
      updatedAt: raw.updatedAt,
      document,
    };
  }

  return null;
}

function shouldExcludeFromPublicIndex(doc: SearchIndexDocument): boolean {
  return (
    doc.isUnlisted === true ||
    doc.status === "cancelled" ||
    doc.status === "draft" ||
    doc.status === "past"
  );
}

interface MeilisearchWriteConfig {
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly indexUid: string;
  readonly timeoutMs: number;
  readonly fetchImpl: FetchLike;
}

function buildAuthHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

async function sendMeilisearchRequest(
  config: MeilisearchWriteConfig,
  path: string,
  method: "POST" | "PATCH",
  body: unknown,
): Promise<void> {
  const response = await config.fetchImpl(`${config.baseUrl}${path}`, {
    method,
    headers: buildAuthHeaders(config.apiKey),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Meilisearch ${method} ${path} falló con HTTP ${response.status}`);
  }
}

export async function syncMeilisearchIndexSettings(
  config: {
    readonly baseUrl: string;
    readonly apiKey?: string | undefined;
    readonly indexUid?: string | undefined;
    readonly timeoutMs?: number | undefined;
  },
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<void> {
  const writeConfig: MeilisearchWriteConfig = {
    baseUrl: config.baseUrl.replace(/\/+$/, ""),
    apiKey: config.apiKey?.trim() || undefined,
    indexUid: config.indexUid?.trim() || DEFAULT_MEILISEARCH_INDEX,
    timeoutMs: config.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS,
    fetchImpl,
  };

  await sendMeilisearchRequest(
    writeConfig,
    `/indexes/${encodeURIComponent(writeConfig.indexUid)}/settings`,
    "PATCH",
    MEILISEARCH_INDEX_SETTINGS,
  );
}

interface ResolvedMutation {
  readonly kind: "upsert" | "delete";
  readonly eventId: string;
  readonly revision: number;
  readonly document?: SearchIndexDocument | undefined;
  readonly messages: Message<unknown>[];
}

function parseTimeoutMs(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 100 || parsed > 15_000) return undefined;
  return parsed;
}

/**
 * Consumidor idempotente de Cloudflare Queues (`search-index-queue`).
 * Puede invocarse directamente desde `WorkflowsWorkerEntrypoint.queue(batch)`.
 */
export async function handleSearchIndexBatch(
  batch: MessageBatch<unknown>,
  env: SearchConsumerEnv,
  options: SearchConsumerOptions = {},
): Promise<SearchBatchResult> {
  const mutationsByEvent = new Map<string, ResolvedMutation>();
  const settingsMessages: Message<unknown>[] = [];
  let invalidCount = 0;
  let deduplicatedCount = 0;

  for (const msg of batch.messages) {
    const parsed = parseSearchIndexMessage(msg.body);
    if (!parsed) {
      invalidCount += 1;
      msg.ack();
      continue;
    }

    if (parsed.action === "sync_settings") {
      if (settingsMessages.length > 0) deduplicatedCount += 1;
      settingsMessages.push(msg);
      continue;
    }

    const effectiveKind: "upsert" | "delete" =
      parsed.action === "delete" || shouldExcludeFromPublicIndex(parsed.document)
        ? "delete"
        : "upsert";
    const effectiveDoc = effectiveKind === "upsert" && parsed.action === "upsert" ? parsed.document : undefined;

    const existing = mutationsByEvent.get(parsed.eventId);
    if (!existing) {
      mutationsByEvent.set(parsed.eventId, {
        kind: effectiveKind,
        eventId: parsed.eventId,
        revision: parsed.revision,
        ...(effectiveDoc !== undefined ? { document: effectiveDoc } : {}),
        messages: [msg],
      });
      continue;
    }

    deduplicatedCount += 1;
    const allMessages = [...existing.messages, msg];
    const shouldReplace =
      parsed.revision > existing.revision ||
      (parsed.revision === existing.revision && effectiveKind === "delete");

    if (shouldReplace) {
      mutationsByEvent.set(parsed.eventId, {
        kind: effectiveKind,
        eventId: parsed.eventId,
        revision: parsed.revision,
        ...(effectiveDoc !== undefined ? { document: effectiveDoc } : {}),
        messages: allMessages,
      });
    } else {
      mutationsByEvent.set(parsed.eventId, {
        ...existing,
        messages: allMessages,
      });
    }
  }

  const baseUrl = env.MEILISEARCH_URL?.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    const environment = env.ENVIRONMENT?.trim() || "production";
    const isLocalOrTest = environment === "development" || environment === "test";
    let unconfiguredRetried = 0;

    if (isLocalOrTest) {
      for (const msg of settingsMessages) msg.ack();
      for (const entry of mutationsByEvent.values()) {
        for (const msg of entry.messages) msg.ack();
      }
    } else {
      console.warn(
        JSON.stringify({
          service: "eventos-workflows-worker",
          domain: "consumers.search",
          event: "search.meilisearch.unconfigured_retry",
          environment,
          settingsMessages: settingsMessages.length,
          eventMutations: mutationsByEvent.size,
        }),
      );
      for (const msg of settingsMessages) {
        msg.retry({ delaySeconds: 60 });
        unconfiguredRetried += 1;
      }
      for (const entry of mutationsByEvent.values()) {
        for (const msg of entry.messages) {
          msg.retry({ delaySeconds: 60 });
          unconfiguredRetried += 1;
        }
      }
    }

    return {
      upsertedIds: [],
      deletedIds: [],
      settingsSynced: false,
      deduplicatedCount,
      invalidCount,
      retriedCount: unconfiguredRetried,
      skippedUnconfigured: true,
    };
  }

  const writeConfig: MeilisearchWriteConfig = {
    baseUrl,
    apiKey: env.MEILISEARCH_API_KEY?.trim() || undefined,
    indexUid: env.MEILISEARCH_INDEX?.trim() || DEFAULT_MEILISEARCH_INDEX,
    timeoutMs: options.timeoutMs ?? parseTimeoutMs(env.SEARCH_INDEX_TIMEOUT_MS) ?? DEFAULT_INDEX_TIMEOUT_MS,
    fetchImpl: options.fetchImpl ?? ((input, init) => fetch(input, init)),
  };

  let settingsSynced = false;
  let retriedCount = 0;

  // 1. Sincronización de sinónimos MX y settings del índice
  if (settingsMessages.length > 0) {
    try {
      await sendMeilisearchRequest(
        writeConfig,
        `/indexes/${encodeURIComponent(writeConfig.indexUid)}/settings`,
        "PATCH",
        MEILISEARCH_INDEX_SETTINGS,
      );
      settingsSynced = true;
      for (const msg of settingsMessages) msg.ack();
    } catch {
      for (const msg of settingsMessages) {
        msg.retry({ delaySeconds: 15 });
        retriedCount += 1;
      }
    }
  }

  const upsertEntries: ResolvedMutation[] = [];
  const deleteEntries: ResolvedMutation[] = [];
  for (const entry of mutationsByEvent.values()) {
    if (entry.kind === "upsert" && entry.document) {
      upsertEntries.push(entry);
    } else {
      deleteEntries.push(entry);
    }
  }

  const upsertedIds: string[] = [];
  if (upsertEntries.length > 0) {
    const documents = upsertEntries
      .map((entry) => entry.document)
      .filter((doc): doc is SearchIndexDocument => doc !== undefined);

    try {
      await sendMeilisearchRequest(
        writeConfig,
        `/indexes/${encodeURIComponent(writeConfig.indexUid)}/documents?primaryKey=id`,
        "POST",
        documents,
      );
      for (const entry of upsertEntries) {
        upsertedIds.push(entry.eventId);
        for (const msg of entry.messages) msg.ack();
      }
    } catch {
      for (const entry of upsertEntries) {
        for (const msg of entry.messages) {
          msg.retry({ delaySeconds: 15 });
          retriedCount += 1;
        }
      }
    }
  }

  const deletedIds: string[] = [];
  if (deleteEntries.length > 0) {
    const idsToDelete = deleteEntries.map((entry) => entry.eventId);
    try {
      await sendMeilisearchRequest(
        writeConfig,
        `/indexes/${encodeURIComponent(writeConfig.indexUid)}/documents/delete-batch`,
        "POST",
        idsToDelete,
      );
      for (const entry of deleteEntries) {
        deletedIds.push(entry.eventId);
        for (const msg of entry.messages) msg.ack();
      }
    } catch {
      for (const entry of deleteEntries) {
        for (const msg of entry.messages) {
          msg.retry({ delaySeconds: 15 });
          retriedCount += 1;
        }
      }
    }
  }

  return {
    upsertedIds,
    deletedIds,
    settingsSynced,
    deduplicatedCount,
    invalidCount,
    retriedCount,
    skippedUnconfigured: false,
  };
}
