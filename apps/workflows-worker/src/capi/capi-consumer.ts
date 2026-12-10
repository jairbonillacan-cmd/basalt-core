/**
 * F2-004 (RF-11, ADR-009) — Consumidor de Queue y Orquestador Dual Server-Side
 * (Meta CAPI v22.0 + TikTok Events API v1.3):
 * - Deduplicación atómica acotada (LRU) por `(platform, pixelId, analyticsEventId)`.
 * - Cumplimiento LFPDPPP: `marketingOptOut === true` o `consentMarketing === false` suprime 100% del despacho y hace `ack()`.
 * - Reintento en 5xx/429/timeout (`retry({ delaySeconds: 15 })`), log DLQ estructurado SIN PII ni tokens en 4xx permanente o payload inválido.
 */

import { cents, isValidUuid, type Cents } from "@eventos/ticketing-domain";
import {
  META_CAPI_DEFAULT_TIMEOUT_MS,
  sendMetaCapiEvent,
  type CapiFetchLike,
  type MetaCapiEventName,
} from "./meta-capi";
import {
  mapCanonicalEventToTikTok,
  sendTikTokEvent,
} from "./tiktok-events";

export const CAPI_RETRY_DELAY_SECONDS = 15;
const DEFAULT_DEDUP_MAX_ENTRIES = 10_000;
const MAX_LINE_ITEMS = 50;
const MAX_CONTENT_IDS = 100;
const MAX_SAFE_VALUE_CENTS = 9_007_199_254_740_991n;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const SAFE_PIXEL_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

const VALID_EVENT_NAMES = new Set<MetaCapiEventName>([
  "ViewContent",
  "InitiateCheckout",
  "AddPaymentInfo",
  "Purchase",
]);

type CapiPlatform = "meta" | "tiktok";

interface CapiLineItemInput {
  readonly id: string;
  readonly name?: string | undefined;
  readonly quantity: number;
  readonly unitPriceCents: Cents | number;
}

interface CapiUserInput {
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly firstName?: string | undefined;
  readonly lastName?: string | undefined;
  readonly city?: string | undefined;
  readonly state?: string | undefined;
  readonly country?: string | undefined;
  readonly externalId?: string | undefined;
  readonly clientIpAddress?: string | undefined;
  readonly clientUserAgent?: string | undefined;
  readonly fbc?: string | undefined;
  readonly fbp?: string | undefined;
  readonly ttclid?: string | undefined;
  readonly ttp?: string | undefined;
}

interface CapiDestinationCredential {
  readonly pixelId: string;
  readonly accessToken?: string | undefined;
  readonly testEventCode?: string | undefined;
}

interface CapiPlatformDestinations {
  readonly meta?: CapiDestinationCredential | undefined;
  readonly tiktok?: CapiDestinationCredential | undefined;
}

export interface CapiAttributionMessage {
  readonly analyticsEventId: string;
  readonly eventName: MetaCapiEventName;
  readonly eventTimeSec?: number | undefined;
  readonly eventSourceUrl?: string | undefined;
  readonly orderId?: string | undefined;
  readonly eventId?: string | undefined;
  readonly organizationId?: string | undefined;
  readonly currency?: "MXN" | undefined;
  readonly valueCents: Cents | number;
  readonly contentIds?: readonly string[] | undefined;
  readonly contentName?: string | undefined;
  readonly items?: readonly CapiLineItemInput[] | undefined;
  readonly user: CapiUserInput;
  readonly consentMarketing?: boolean | undefined;
  readonly marketingOptOut?: boolean | undefined;
  readonly destinations?: CapiPlatformDestinations | undefined;
}

/** Subconjunto tipado de bindings opcionales (evita declarar `interface Env` manual, ADR-010). */
export interface CapiConsumerEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly META_PIXEL_ID?: string | undefined;
  readonly META_CAPI_ACCESS_TOKEN?: string | undefined;
  readonly META_CAPI_TEST_EVENT_CODE?: string | undefined;
  readonly TIKTOK_PIXEL_ID?: string | undefined;
  readonly TIKTOK_EVENTS_ACCESS_TOKEN?: string | undefined;
  readonly TIKTOK_EVENTS_TEST_EVENT_CODE?: string | undefined;
  readonly CAPI_TIMEOUT_MS?: string | undefined;
}

type DedupEntryState = "in_flight" | "delivered";

export interface CapiDedupCache {
  readonly maxEntries: number;
  size(): number;
  claim(platform: CapiPlatform, pixelId: string, analyticsEventId: string): boolean;
  markDelivered(platform: CapiPlatform, pixelId: string, analyticsEventId: string): void;
  release(platform: CapiPlatform, pixelId: string, analyticsEventId: string): void;
  hasDelivered(platform: CapiPlatform, pixelId: string, analyticsEventId: string): boolean;
  clear(): void;
}

export interface CapiDispatchOptions {
  readonly fetchImpl?: CapiFetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly dedupCache?: CapiDedupCache | undefined;
  readonly nowSec?: (() => number) | undefined;
  readonly metaApiBaseUrl?: string | undefined;
  readonly tiktokEndpointUrl?: string | undefined;
}

type PlatformDeliveryStatus =
  | "delivered"
  | "deduplicated"
  | "suppressed_opt_out"
  | "skipped_unconfigured"
  | "skipped_unsupported_event"
  | "retryable_error"
  | "permanent_error";

interface PlatformDeliveryOutcome {
  readonly platform: CapiPlatform;
  readonly status: PlatformDeliveryStatus;
  readonly pixelId: string | null;
  readonly analyticsEventId: string;
  readonly httpStatus: number | null;
  readonly errorCode: string | null;
}

type DualCapiOverallStatus =
  | "delivered"
  | "deduplicated"
  | "suppressed_opt_out"
  | "partial_retry"
  | "retry"
  | "permanent_error"
  | "unconfigured";

export interface DualCapiDispatchResult {
  readonly analyticsEventId: string;
  readonly eventName: MetaCapiEventName;
  readonly status: DualCapiOverallStatus;
  readonly shouldRetry: boolean;
  readonly meta: PlatformDeliveryOutcome;
  readonly tiktok: PlatformDeliveryOutcome;
}

export interface CapiBatchResult {
  readonly deliveredCount: number;
  readonly deduplicatedCount: number;
  readonly suppressedOptOutCount: number;
  readonly retriedCount: number;
  readonly permanentErrorCount: number;
  readonly invalidCount: number;
  readonly unconfiguredCount: number;
  readonly results: readonly DualCapiDispatchResult[];
}

function buildDedupKey(
  platform: CapiPlatform,
  pixelId: string,
  analyticsEventId: string,
): string {
  return `${platform}:${pixelId}:${analyticsEventId}`;
}

/**
 * Caché LRU acotada síncrona (cero `await` entre lectura y escritura) indexada por
 * `(platform, pixelId, analyticsEventId)` para garantizar deduplicación atómica en reintentos.
 */
export function createCapiDedupCache(
  maxEntries: number = DEFAULT_DEDUP_MAX_ENTRIES,
): CapiDedupCache {
  const safeMax = Number.isSafeInteger(maxEntries) && maxEntries >= 1 ? maxEntries : 1;
  const entries = new Map<string, DedupEntryState>();

  function touch(key: string, state: DedupEntryState): void {
    entries.delete(key);
    if (entries.size >= safeMax) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) {
        entries.delete(oldestKey);
      }
    }
    entries.set(key, state);
  }

  return {
    maxEntries: safeMax,
    size() {
      return entries.size;
    },
    claim(platform, pixelId, analyticsEventId) {
      const key = buildDedupKey(platform, pixelId, analyticsEventId);
      const existing = entries.get(key);
      if (existing !== undefined) {
        touch(key, existing);
        return false;
      }
      touch(key, "in_flight");
      return true;
    },
    markDelivered(platform, pixelId, analyticsEventId) {
      const key = buildDedupKey(platform, pixelId, analyticsEventId);
      touch(key, "delivered");
    },
    release(platform, pixelId, analyticsEventId) {
      const key = buildDedupKey(platform, pixelId, analyticsEventId);
      if (entries.get(key) === "in_flight") {
        entries.delete(key);
      }
    },
    hasDelivered(platform, pixelId, analyticsEventId) {
      const key = buildDedupKey(platform, pixelId, analyticsEventId);
      const existing = entries.get(key);
      if (existing !== undefined) {
        touch(key, existing);
      }
      return existing === "delivered";
    },
    clear() {
      entries.clear();
    },
  };
}

const DEFAULT_CAPI_DEDUP_CACHE = createCapiDedupCache(DEFAULT_DEDUP_MAX_ENTRIES);

function emitCapiLog(
  level: "info" | "warn",
  payload: {
    readonly event: string;
    readonly analyticsEventId?: string | undefined;
    readonly eventName?: string | undefined;
    readonly platform?: CapiPlatform | undefined;
    readonly httpStatus?: number | null | undefined;
    readonly errorCode?: string | null | undefined;
    readonly delaySeconds?: number | undefined;
    readonly messageId?: string | undefined;
    readonly reason?: string | undefined;
  },
): void {
  // Jamás loggear PII (email, teléfono, nombre, IP) ni tokens/secretos (ADR-010 T10).
  const line = JSON.stringify({
    service: "eventos-workflows-worker",
    domain: "capi.attribution",
    ...payload,
  });
  if (level === "warn") {
    console.warn(line);
  } else {
    console.info(line);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  if (CONTROL_CHAR_RE.test(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function readEnvString(env: CapiConsumerEnv | Env, key: keyof CapiConsumerEnv): string | undefined {
  const val: unknown = Reflect.get(env, key);
  return readOptionalString(val, 512);
}

function parseTimeoutMs(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 100 || parsed > 30_000) return undefined;
  return parsed;
}

function parseValueCents(raw: unknown): Cents | null {
  if (typeof raw === "bigint") {
    return raw >= 0n && raw <= MAX_SAFE_VALUE_CENTS ? cents(raw) : null;
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return cents(raw);
  }
  if (typeof raw === "string" && /^\d{1,16}$/.test(raw.trim())) {
    const parsed = BigInt(raw.trim());
    return parsed <= MAX_SAFE_VALUE_CENTS ? cents(parsed) : null;
  }
  return null;
}

function parseDestinationCredential(raw: unknown): CapiDestinationCredential | undefined {
  if (!isRecord(raw)) return undefined;
  const pixelId = readOptionalString(raw.pixelId, 64);
  if (!pixelId || !SAFE_PIXEL_ID_RE.test(pixelId)) return undefined;
  const accessToken = readOptionalString(raw.accessToken, 512);
  const testEventCode = readOptionalString(raw.testEventCode, 64);
  return {
    pixelId,
    ...(accessToken !== undefined ? { accessToken } : {}),
    ...(testEventCode !== undefined ? { testEventCode } : {}),
  };
}

interface ParsedCapiMessageResult {
  readonly ok: true;
  readonly message: CapiAttributionMessage & { readonly valueCents: Cents };
}

interface InvalidCapiMessageResult {
  readonly ok: false;
  readonly reason: string;
}

function parseCapiAttributionMessage(
  raw: unknown,
): ParsedCapiMessageResult | InvalidCapiMessageResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: "payload_not_object" };
  }

  const analyticsEventId = readOptionalString(raw.analyticsEventId, 64);
  if (!analyticsEventId || !isValidUuid(analyticsEventId)) {
    return { ok: false, reason: "invalid_analytics_event_id" };
  }

  if (
    typeof raw.eventName !== "string" ||
    !VALID_EVENT_NAMES.has(raw.eventName as MetaCapiEventName)
  ) {
    return { ok: false, reason: "invalid_event_name" };
  }
  const eventName = raw.eventName as MetaCapiEventName;

  const valueCents = parseValueCents(raw.valueCents);
  if (valueCents === null) {
    return { ok: false, reason: "invalid_value_cents" };
  }

  if (raw.currency !== undefined && raw.currency !== "MXN") {
    return { ok: false, reason: "invalid_currency" };
  }

  if (
    raw.eventTimeSec !== undefined &&
    (typeof raw.eventTimeSec !== "number" ||
      !Number.isSafeInteger(raw.eventTimeSec) ||
      raw.eventTimeSec <= 0)
  ) {
    return { ok: false, reason: "invalid_event_time_sec" };
  }

  if (raw.consentMarketing !== undefined && typeof raw.consentMarketing !== "boolean") {
    return { ok: false, reason: "invalid_consent_marketing" };
  }
  if (raw.marketingOptOut !== undefined && typeof raw.marketingOptOut !== "boolean") {
    return { ok: false, reason: "invalid_marketing_opt_out" };
  }

  if (!isRecord(raw.user)) {
    return { ok: false, reason: "missing_user_object" };
  }

  const user: CapiUserInput = {
    ...(typeof raw.user.email === "string" ? { email: raw.user.email } : {}),
    ...(typeof raw.user.phone === "string" ? { phone: raw.user.phone } : {}),
    ...(typeof raw.user.firstName === "string" ? { firstName: raw.user.firstName } : {}),
    ...(typeof raw.user.lastName === "string" ? { lastName: raw.user.lastName } : {}),
    ...(typeof raw.user.city === "string" ? { city: raw.user.city } : {}),
    ...(typeof raw.user.state === "string" ? { state: raw.user.state } : {}),
    ...(typeof raw.user.country === "string" ? { country: raw.user.country } : {}),
    ...(typeof raw.user.externalId === "string" ? { externalId: raw.user.externalId } : {}),
    ...(typeof raw.user.clientIpAddress === "string"
      ? { clientIpAddress: raw.user.clientIpAddress }
      : {}),
    ...(typeof raw.user.clientUserAgent === "string"
      ? { clientUserAgent: raw.user.clientUserAgent }
      : {}),
    ...(typeof raw.user.fbc === "string" ? { fbc: raw.user.fbc } : {}),
    ...(typeof raw.user.fbp === "string" ? { fbp: raw.user.fbp } : {}),
    ...(typeof raw.user.ttclid === "string" ? { ttclid: raw.user.ttclid } : {}),
    ...(typeof raw.user.ttp === "string" ? { ttp: raw.user.ttp } : {}),
  };

  let items: CapiLineItemInput[] | undefined;
  if (raw.items !== undefined) {
    if (!Array.isArray(raw.items) || raw.items.length > MAX_LINE_ITEMS) {
      return { ok: false, reason: "invalid_items_array" };
    }
    items = [];
    for (const rawItem of raw.items) {
      if (!isRecord(rawItem)) {
        return { ok: false, reason: "invalid_item_entry" };
      }
      const id = readOptionalString(rawItem.id, 128);
      const itemPrice = parseValueCents(rawItem.unitPriceCents);
      if (
        !id ||
        typeof rawItem.quantity !== "number" ||
        !Number.isSafeInteger(rawItem.quantity) ||
        rawItem.quantity < 1 ||
        rawItem.quantity > 100 ||
        itemPrice === null
      ) {
        return { ok: false, reason: "invalid_item_fields" };
      }
      const name = readOptionalString(rawItem.name, 160);
      items.push({
        id,
        ...(name !== undefined ? { name } : {}),
        quantity: rawItem.quantity,
        unitPriceCents: itemPrice,
      });
    }
  }

  let contentIds: string[] | undefined;
  if (raw.contentIds !== undefined) {
    if (!Array.isArray(raw.contentIds) || raw.contentIds.length > MAX_CONTENT_IDS) {
      return { ok: false, reason: "invalid_content_ids" };
    }
    contentIds = [];
    for (const entry of raw.contentIds) {
      const cleanId = readOptionalString(entry, 128);
      if (!cleanId) {
        return { ok: false, reason: "invalid_content_id_entry" };
      }
      contentIds.push(cleanId);
    }
  }

  let destinations: CapiPlatformDestinations | undefined;
  if (raw.destinations !== undefined) {
    if (!isRecord(raw.destinations)) {
      return { ok: false, reason: "invalid_destinations" };
    }
    const meta = parseDestinationCredential(raw.destinations.meta);
    const tiktok = parseDestinationCredential(raw.destinations.tiktok);
    destinations = {
      ...(meta !== undefined ? { meta } : {}),
      ...(tiktok !== undefined ? { tiktok } : {}),
    };
  }

  const eventSourceUrl = readOptionalString(raw.eventSourceUrl, 2_048);
  const orderId = readOptionalString(raw.orderId, 128);
  const eventId = readOptionalString(raw.eventId, 128);
  const organizationId = readOptionalString(raw.organizationId, 128);
  const contentName = readOptionalString(raw.contentName, 160);

  return {
    ok: true,
    message: {
      analyticsEventId,
      eventName,
      ...(typeof raw.eventTimeSec === "number" ? { eventTimeSec: raw.eventTimeSec } : {}),
      ...(eventSourceUrl !== undefined ? { eventSourceUrl } : {}),
      ...(orderId !== undefined ? { orderId } : {}),
      ...(eventId !== undefined ? { eventId } : {}),
      ...(organizationId !== undefined ? { organizationId } : {}),
      currency: "MXN",
      valueCents,
      ...(contentIds !== undefined ? { contentIds } : {}),
      ...(contentName !== undefined ? { contentName } : {}),
      ...(items !== undefined ? { items } : {}),
      user,
      ...(typeof raw.consentMarketing === "boolean"
        ? { consentMarketing: raw.consentMarketing }
        : {}),
      ...(typeof raw.marketingOptOut === "boolean"
        ? { marketingOptOut: raw.marketingOptOut }
        : {}),
      ...(destinations !== undefined ? { destinations } : {}),
    },
  };
}

function resolveMetaDestination(
  message: CapiAttributionMessage,
  env: CapiConsumerEnv | Env,
): { readonly pixelId: string; readonly accessToken: string; readonly testEventCode?: string | undefined } | null {
  const pixelId = message.destinations?.meta?.pixelId?.trim() || readEnvString(env, "META_PIXEL_ID");
  const accessToken =
    message.destinations?.meta?.accessToken?.trim() || readEnvString(env, "META_CAPI_ACCESS_TOKEN");
  if (!pixelId || !accessToken) return null;
  const testEventCode =
    message.destinations?.meta?.testEventCode?.trim() ||
    readEnvString(env, "META_CAPI_TEST_EVENT_CODE");
  return {
    pixelId,
    accessToken,
    ...(testEventCode !== undefined ? { testEventCode } : {}),
  };
}

function resolveTikTokDestination(
  message: CapiAttributionMessage,
  env: CapiConsumerEnv | Env,
): { readonly pixelId: string; readonly accessToken: string; readonly testEventCode?: string | undefined } | null {
  const pixelId =
    message.destinations?.tiktok?.pixelId?.trim() || readEnvString(env, "TIKTOK_PIXEL_ID");
  const accessToken =
    message.destinations?.tiktok?.accessToken?.trim() ||
    readEnvString(env, "TIKTOK_EVENTS_ACCESS_TOKEN");
  if (!pixelId || !accessToken) return null;
  const testEventCode =
    message.destinations?.tiktok?.testEventCode?.trim() ||
    readEnvString(env, "TIKTOK_EVENTS_TEST_EVENT_CODE");
  return {
    pixelId,
    accessToken,
    ...(testEventCode !== undefined ? { testEventCode } : {}),
  };
}

/**
 * Despacha una conversión dual (Meta CAPI v22 + TikTok Events API v1.3) con:
 * 1. Supresión total LFPDPPP si `marketingOptOut === true` o `consentMarketing === false`.
 * 2. Deduplicación atómica acotada (LRU) por `(platform, pixelId, analyticsEventId)`.
 * 3. `event_id === analyticsEventId` exacto en ambos destinos.
 */
export async function dispatchDualCapiConversion(
  message: CapiAttributionMessage,
  env: CapiConsumerEnv | Env,
  options: CapiDispatchOptions = {},
): Promise<DualCapiDispatchResult> {
  const dedupCache = options.dedupCache ?? DEFAULT_CAPI_DEDUP_CACHE;
  const nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const eventTimeSec = message.eventTimeSec ?? nowSec();
  const timeoutMs =
    options.timeoutMs ?? parseTimeoutMs(readEnvString(env, "CAPI_TIMEOUT_MS")) ?? META_CAPI_DEFAULT_TIMEOUT_MS;

  // Regla LFPDPPP: opt-out o falta de consentimiento suprime completamente ambos destinos
  if (message.marketingOptOut === true || message.consentMarketing === false) {
    emitCapiLog("info", {
      event: "capi.suppressed_opt_out",
      analyticsEventId: message.analyticsEventId,
      eventName: message.eventName,
    });
    return {
      analyticsEventId: message.analyticsEventId,
      eventName: message.eventName,
      status: "suppressed_opt_out",
      shouldRetry: false,
      meta: {
        platform: "meta",
        status: "suppressed_opt_out",
        pixelId: null,
        analyticsEventId: message.analyticsEventId,
        httpStatus: null,
        errorCode: null,
      },
      tiktok: {
        platform: "tiktok",
        status: "suppressed_opt_out",
        pixelId: null,
        analyticsEventId: message.analyticsEventId,
        httpStatus: null,
        errorCode: null,
      },
    };
  }

  const metaDest = resolveMetaDestination(message, env);
  const tiktokDest = resolveTikTokDestination(message, env);
  const safeValueCents = cents(message.valueCents);

  const metaPromise: Promise<PlatformDeliveryOutcome> = (async () => {
    if (!metaDest) {
      return {
        platform: "meta",
        status: "skipped_unconfigured",
        pixelId: null,
        analyticsEventId: message.analyticsEventId,
        httpStatus: null,
        errorCode: null,
      };
    }

    if (!dedupCache.claim("meta", metaDest.pixelId, message.analyticsEventId)) {
      return {
        platform: "meta",
        status: "deduplicated",
        pixelId: metaDest.pixelId,
        analyticsEventId: message.analyticsEventId,
        httpStatus: null,
        errorCode: null,
      };
    }

    const res = await sendMetaCapiEvent(
      {
        analyticsEventId: message.analyticsEventId,
        eventName: message.eventName,
        eventTimeSec,
        ...(message.eventSourceUrl !== undefined ? { eventSourceUrl: message.eventSourceUrl } : {}),
        currency: "MXN",
        valueCents: safeValueCents,
        ...(message.orderId !== undefined ? { orderId: message.orderId } : {}),
        ...(message.contentIds !== undefined ? { contentIds: message.contentIds } : {}),
        ...(message.contentName !== undefined ? { contentName: message.contentName } : {}),
        ...(message.items !== undefined ? { items: message.items } : {}),
        user: {
          ...(message.user.email !== undefined ? { email: message.user.email } : {}),
          ...(message.user.phone !== undefined ? { phone: message.user.phone } : {}),
          ...(message.user.firstName !== undefined ? { firstName: message.user.firstName } : {}),
          ...(message.user.lastName !== undefined ? { lastName: message.user.lastName } : {}),
          ...(message.user.city !== undefined ? { city: message.user.city } : {}),
          ...(message.user.state !== undefined ? { state: message.user.state } : {}),
          ...(message.user.country !== undefined ? { country: message.user.country } : {}),
          ...(message.user.externalId !== undefined ? { externalId: message.user.externalId } : {}),
          ...(message.user.clientIpAddress !== undefined
            ? { clientIpAddress: message.user.clientIpAddress }
            : {}),
          ...(message.user.clientUserAgent !== undefined
            ? { clientUserAgent: message.user.clientUserAgent }
            : {}),
          ...(message.user.fbc !== undefined ? { fbc: message.user.fbc } : {}),
          ...(message.user.fbp !== undefined ? { fbp: message.user.fbp } : {}),
        },
        ...(metaDest.testEventCode !== undefined ? { testEventCode: metaDest.testEventCode } : {}),
      },
      {
        pixelId: metaDest.pixelId,
        accessToken: metaDest.accessToken,
        ...(options.metaApiBaseUrl !== undefined ? { apiBaseUrl: options.metaApiBaseUrl } : {}),
        timeoutMs,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      },
    );

    if (res.ok) {
      dedupCache.markDelivered("meta", metaDest.pixelId, message.analyticsEventId);
      return {
        platform: "meta",
        status: "delivered",
        pixelId: metaDest.pixelId,
        analyticsEventId: message.analyticsEventId,
        httpStatus: res.httpStatus,
        errorCode: null,
      };
    }

    dedupCache.release("meta", metaDest.pixelId, message.analyticsEventId);
    emitCapiLog("warn", {
      event: res.retryable ? "capi.retry_scheduled" : "capi.dlq.permanent_error",
      analyticsEventId: message.analyticsEventId,
      eventName: message.eventName,
      platform: "meta",
      httpStatus: res.httpStatus,
      errorCode: res.errorCode,
      ...(res.retryable ? { delaySeconds: CAPI_RETRY_DELAY_SECONDS } : {}),
    });

    return {
      platform: "meta",
      status: res.retryable ? "retryable_error" : "permanent_error",
      pixelId: metaDest.pixelId,
      analyticsEventId: message.analyticsEventId,
      httpStatus: res.httpStatus,
      errorCode: res.errorCode,
    };
  })();

  const tiktokPromise: Promise<PlatformDeliveryOutcome> = (async () => {
    if (!tiktokDest) {
      return {
        platform: "tiktok",
        status: "skipped_unconfigured",
        pixelId: null,
        analyticsEventId: message.analyticsEventId,
        httpStatus: null,
        errorCode: null,
      };
    }

    const tiktokEventName = mapCanonicalEventToTikTok(message.eventName);
    if (!tiktokEventName) {
      return {
        platform: "tiktok",
        status: "skipped_unsupported_event",
        pixelId: tiktokDest.pixelId,
        analyticsEventId: message.analyticsEventId,
        httpStatus: null,
        errorCode: null,
      };
    }

    if (!dedupCache.claim("tiktok", tiktokDest.pixelId, message.analyticsEventId)) {
      return {
        platform: "tiktok",
        status: "deduplicated",
        pixelId: tiktokDest.pixelId,
        analyticsEventId: message.analyticsEventId,
        httpStatus: null,
        errorCode: null,
      };
    }

    const res = await sendTikTokEvent(
      {
        analyticsEventId: message.analyticsEventId,
        event: tiktokEventName,
        eventTimeSec,
        ...(message.eventSourceUrl !== undefined ? { eventSourceUrl: message.eventSourceUrl } : {}),
        currency: "MXN",
        valueCents: safeValueCents,
        ...(message.orderId !== undefined ? { orderId: message.orderId } : {}),
        ...(message.contentIds !== undefined ? { contentIds: message.contentIds } : {}),
        ...(message.contentName !== undefined ? { contentName: message.contentName } : {}),
        ...(message.items !== undefined ? { items: message.items } : {}),
        user: {
          ...(message.user.email !== undefined ? { email: message.user.email } : {}),
          ...(message.user.phone !== undefined ? { phone: message.user.phone } : {}),
          ...(message.user.externalId !== undefined ? { externalId: message.user.externalId } : {}),
          ...(message.user.ttclid !== undefined ? { ttclid: message.user.ttclid } : {}),
          ...(message.user.ttp !== undefined ? { ttp: message.user.ttp } : {}),
          ...(message.user.clientIpAddress !== undefined ? { ip: message.user.clientIpAddress } : {}),
          ...(message.user.clientUserAgent !== undefined
            ? { userAgent: message.user.clientUserAgent }
            : {}),
        },
        ...(tiktokDest.testEventCode !== undefined ? { testEventCode: tiktokDest.testEventCode } : {}),
      },
      {
        pixelId: tiktokDest.pixelId,
        accessToken: tiktokDest.accessToken,
        ...(options.tiktokEndpointUrl !== undefined ? { endpointUrl: options.tiktokEndpointUrl } : {}),
        timeoutMs,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      },
    );

    if (res.ok) {
      dedupCache.markDelivered("tiktok", tiktokDest.pixelId, message.analyticsEventId);
      return {
        platform: "tiktok",
        status: "delivered",
        pixelId: tiktokDest.pixelId,
        analyticsEventId: message.analyticsEventId,
        httpStatus: res.httpStatus,
        errorCode: null,
      };
    }

    dedupCache.release("tiktok", tiktokDest.pixelId, message.analyticsEventId);
    emitCapiLog("warn", {
      event: res.retryable ? "capi.retry_scheduled" : "capi.dlq.permanent_error",
      analyticsEventId: message.analyticsEventId,
      eventName: message.eventName,
      platform: "tiktok",
      httpStatus: res.httpStatus,
      errorCode: res.errorCode,
      ...(res.retryable ? { delaySeconds: CAPI_RETRY_DELAY_SECONDS } : {}),
    });

    return {
      platform: "tiktok",
      status: res.retryable ? "retryable_error" : "permanent_error",
      pixelId: tiktokDest.pixelId,
      analyticsEventId: message.analyticsEventId,
      httpStatus: res.httpStatus,
      errorCode: res.errorCode,
    };
  })();

  const [meta, tiktok] = await Promise.all([metaPromise, tiktokPromise]);

  const outcomes = [meta.status, tiktok.status];
  const shouldRetry = outcomes.includes("retryable_error");
  const hasDelivered = outcomes.includes("delivered");
  const hasDeduplicated = outcomes.includes("deduplicated");
  const hasPermanentError = outcomes.includes("permanent_error");

  let status: DualCapiOverallStatus;
  if (shouldRetry) {
    status = hasDelivered || hasDeduplicated ? "partial_retry" : "retry";
  } else if (hasDelivered) {
    status = "delivered";
  } else if (hasDeduplicated && !hasPermanentError) {
    status = "deduplicated";
  } else if (hasPermanentError) {
    status = "permanent_error";
  } else {
    status = "unconfigured";
  }

  return {
    analyticsEventId: message.analyticsEventId,
    eventName: message.eventName,
    status,
    shouldRetry,
    meta,
    tiktok,
  };
}

/**
 * Consumidor de Cloudflare Queue (`capi-attribution-queue` / `eventos-capi-attribution`).
 * Invocable desde `WorkflowsWorkerEntrypoint.queue(batch)`.
 */
export async function handleCapiAttributionBatch(
  batch: MessageBatch<unknown>,
  env: CapiConsumerEnv | Env,
  options: CapiDispatchOptions = {},
): Promise<CapiBatchResult> {
  let deliveredCount = 0;
  let deduplicatedCount = 0;
  let suppressedOptOutCount = 0;
  let retriedCount = 0;
  let permanentErrorCount = 0;
  let invalidCount = 0;
  let unconfiguredCount = 0;
  const results: DualCapiDispatchResult[] = [];

  for (const msg of batch.messages) {
    const parsed = parseCapiAttributionMessage(msg.body);
    if (!parsed.ok) {
      invalidCount += 1;
      emitCapiLog("warn", {
        event: "capi.dlq.invalid_payload",
        messageId: msg.id,
        reason: parsed.reason,
      });
      msg.ack();
      continue;
    }

    const result = await dispatchDualCapiConversion(parsed.message, env, options);
    results.push(result);

    if (result.shouldRetry) {
      msg.retry({ delaySeconds: CAPI_RETRY_DELAY_SECONDS });
      retriedCount += 1;
      continue;
    }

    msg.ack();
    switch (result.status) {
      case "delivered":
        deliveredCount += 1;
        break;
      case "deduplicated":
        deduplicatedCount += 1;
        break;
      case "suppressed_opt_out":
        suppressedOptOutCount += 1;
        break;
      case "permanent_error":
        permanentErrorCount += 1;
        break;
      case "unconfigured":
        unconfiguredCount += 1;
        break;
    }
  }

  return {
    deliveredCount,
    deduplicatedCount,
    suppressedOptOutCount,
    retriedCount,
    permanentErrorCount,
    invalidCount,
    unconfiguredCount,
    results,
  };
}
