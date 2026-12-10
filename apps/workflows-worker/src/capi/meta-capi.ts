/**
 * F2-004 (RF-11, ADR-009) — Cliente Server-Side Meta Conversions API v22.0.
 * - Endpoint: `POST https://graph.facebook.com/v22.0/{pixelId}/events`
 * - Autenticación por cabecera `Authorization: Bearer` (jamás en query string ni body JSON).
 * - Deduplicación exacta vía `event_id === analyticsEventId`.
 * - PII 100% normalizada y hasheada SHA-256 hex lowercase (`em`, `ph`, `fn`, `ln`, `ct`, `st`, `country`, `external_id`).
 * - `custom_data.value` derivado de `Cents` BIGINT vía `centsToDecimalNumber` sin acumulación float.
 */

import { isValidUuid, type Cents } from "@eventos/ticketing-domain";
import {
  centsToDecimalNumber,
  hashUserPii,
  sanitizeEventSourceUrl,
  type RawUserPiiInput,
} from "./pii-hash";

export const META_CAPI_GRAPH_BASE_URL = "https://graph.facebook.com/v22.0";
export const META_CAPI_DEFAULT_TIMEOUT_MS = 8_000;

const SAFE_PIXEL_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;

export type MetaCapiEventName =
  | "ViewContent"
  | "InitiateCheckout"
  | "AddPaymentInfo"
  | "Purchase";

export type CapiFetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface MetaCapiContentItemInput {
  readonly id: string;
  readonly quantity: number;
  readonly unitPriceCents: Cents | number;
}

interface MetaCapiUserInput extends RawUserPiiInput {
  readonly clientIpAddress?: string | undefined;
  readonly clientUserAgent?: string | undefined;
  readonly fbc?: string | undefined;
  readonly fbp?: string | undefined;
}

export interface MetaCapiEventInput {
  readonly analyticsEventId: string;
  readonly eventName: MetaCapiEventName;
  readonly eventTimeSec: number;
  readonly eventSourceUrl?: string | undefined;
  readonly currency?: "MXN" | undefined;
  readonly valueCents: Cents | number;
  readonly orderId?: string | undefined;
  readonly contentIds?: readonly string[] | undefined;
  readonly contentName?: string | undefined;
  readonly items?: readonly MetaCapiContentItemInput[] | undefined;
  readonly user: MetaCapiUserInput;
  readonly testEventCode?: string | undefined;
}

interface MetaCapiUserData {
  readonly em?: readonly string[] | undefined;
  readonly ph?: readonly string[] | undefined;
  readonly fn?: readonly string[] | undefined;
  readonly ln?: readonly string[] | undefined;
  readonly ct?: readonly string[] | undefined;
  readonly st?: readonly string[] | undefined;
  readonly country: readonly string[];
  readonly external_id?: readonly string[] | undefined;
  readonly client_ip_address?: string | undefined;
  readonly client_user_agent?: string | undefined;
  readonly fbc?: string | undefined;
  readonly fbp?: string | undefined;
}

interface MetaCapiCustomData {
  readonly currency: "MXN";
  readonly value: number;
  readonly order_id?: string | undefined;
  readonly content_ids?: readonly string[] | undefined;
  readonly content_type?: "product" | undefined;
  readonly content_name?: string | undefined;
  readonly num_items?: number | undefined;
  readonly contents?: readonly {
    readonly id: string;
    readonly quantity: number;
    readonly item_price: number;
  }[] | undefined;
}

interface MetaCapiEventPayload {
  readonly event_name: MetaCapiEventName;
  readonly event_time: number;
  readonly event_id: string;
  readonly action_source: "website";
  readonly event_source_url?: string | undefined;
  readonly user_data: MetaCapiUserData;
  readonly custom_data: MetaCapiCustomData;
}

export interface MetaCapiRequestBody {
  readonly data: readonly MetaCapiEventPayload[];
  readonly test_event_code?: string | undefined;
}

export interface MetaCapiConfig {
  readonly pixelId: string;
  readonly accessToken: string;
  readonly apiBaseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: CapiFetchLike | undefined;
}

export interface MetaCapiDispatchResult {
  readonly ok: boolean;
  readonly httpStatus: number | null;
  readonly retryable: boolean;
  readonly eventsReceived: number;
  readonly fbtraceId: string | null;
  readonly errorCode: string | null;
}

function sanitizeOptionalHeaderToken(value: string | undefined, maxLen: number): string | undefined {
  if (!value || CONTROL_CHAR_RE.test(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Construye el payload canónico de Meta Conversions API v22.0 con hashes SHA-256
 * y `event_id === analyticsEventId`.
 */
export async function buildMetaCapiPayload(
  input: MetaCapiEventInput,
): Promise<MetaCapiRequestBody> {
  if (!isValidUuid(input.analyticsEventId)) {
    throw new Error("INVALID_ANALYTICS_EVENT_ID: analyticsEventId debe ser un UUID válido.");
  }
  if (!Number.isSafeInteger(input.eventTimeSec) || input.eventTimeSec <= 0) {
    throw new Error("INVALID_EVENT_TIME: eventTimeSec debe ser un Unix timestamp en segundos.");
  }
  if (input.currency !== undefined && input.currency !== "MXN") {
    throw new Error("INVALID_CURRENCY: Meta CAPI solo acepta moneda MXN en eventos.now.");
  }

  const hashed = await hashUserPii(input.user);

  const clientIp = sanitizeOptionalHeaderToken(input.user.clientIpAddress, 64);
  const clientUa = sanitizeOptionalHeaderToken(input.user.clientUserAgent, 512);
  const fbc = sanitizeOptionalHeaderToken(input.user.fbc, 256);
  const fbp = sanitizeOptionalHeaderToken(input.user.fbp, 128);

  const userData: MetaCapiUserData = {
    ...(hashed.emailHash !== undefined ? { em: [hashed.emailHash] } : {}),
    ...(hashed.phoneHash !== undefined ? { ph: [hashed.phoneHash] } : {}),
    ...(hashed.firstNameHash !== undefined ? { fn: [hashed.firstNameHash] } : {}),
    ...(hashed.lastNameHash !== undefined ? { ln: [hashed.lastNameHash] } : {}),
    ...(hashed.cityHash !== undefined ? { ct: [hashed.cityHash] } : {}),
    ...(hashed.stateHash !== undefined ? { st: [hashed.stateHash] } : {}),
    country: [hashed.countryHash],
    ...(hashed.externalIdHash !== undefined ? { external_id: [hashed.externalIdHash] } : {}),
    ...(clientIp !== undefined ? { client_ip_address: clientIp } : {}),
    ...(clientUa !== undefined ? { client_user_agent: clientUa } : {}),
    ...(fbc !== undefined ? { fbc } : {}),
    ...(fbp !== undefined ? { fbp } : {}),
  };

  const contents =
    input.items && input.items.length > 0
      ? input.items.map((item) => ({
          id: item.id.trim(),
          quantity: item.quantity,
          item_price: centsToDecimalNumber(item.unitPriceCents),
        }))
      : undefined;

  const derivedContentIds =
    input.contentIds && input.contentIds.length > 0
      ? input.contentIds.map((id) => id.trim()).filter((id) => id.length > 0)
      : contents?.map((item) => item.id);

  const numItems = contents
    ? contents.reduce((acc, item) => acc + item.quantity, 0)
    : undefined;

  const safeOrderId = sanitizeOptionalHeaderToken(input.orderId, 128);
  const safeContentName = sanitizeOptionalHeaderToken(input.contentName, 160);
  const safeSourceUrl = sanitizeEventSourceUrl(input.eventSourceUrl);
  const safeTestCode = sanitizeOptionalHeaderToken(input.testEventCode, 64);

  const customData: MetaCapiCustomData = {
    currency: "MXN",
    value: centsToDecimalNumber(input.valueCents),
    ...(safeOrderId !== undefined ? { order_id: safeOrderId } : {}),
    ...(derivedContentIds && derivedContentIds.length > 0
      ? { content_ids: derivedContentIds, content_type: "product" as const }
      : {}),
    ...(safeContentName !== undefined ? { content_name: safeContentName } : {}),
    ...(numItems !== undefined && numItems > 0 ? { num_items: numItems } : {}),
    ...(contents !== undefined ? { contents } : {}),
  };

  const eventPayload: MetaCapiEventPayload = {
    event_name: input.eventName,
    event_time: input.eventTimeSec,
    event_id: input.analyticsEventId,
    action_source: "website",
    ...(safeSourceUrl !== undefined ? { event_source_url: safeSourceUrl } : {}),
    user_data: userData,
    custom_data: customData,
  };

  return {
    data: [eventPayload],
    ...(safeTestCode !== undefined ? { test_event_code: safeTestCode } : {}),
  };
}

/**
 * Despacha un evento a Meta Conversions API v22.0 con timeout acotado (`8s` por defecto)
 * y clasificación estricta de errores transitorios (5xx/429/timeout) vs permanentes (4xx).
 */
export async function sendMetaCapiEvent(
  input: MetaCapiEventInput,
  config: MetaCapiConfig,
): Promise<MetaCapiDispatchResult> {
  const pixelId = config.pixelId.trim();
  const accessToken = config.accessToken.trim();
  if (!SAFE_PIXEL_ID_RE.test(pixelId)) {
    return {
      ok: false,
      httpStatus: null,
      retryable: false,
      eventsReceived: 0,
      fbtraceId: null,
      errorCode: "META_INVALID_PIXEL_ID",
    };
  }
  if (accessToken.length === 0 || CONTROL_CHAR_RE.test(accessToken)) {
    return {
      ok: false,
      httpStatus: null,
      retryable: false,
      eventsReceived: 0,
      fbtraceId: null,
      errorCode: "META_INVALID_ACCESS_TOKEN",
    };
  }

  const payload = await buildMetaCapiPayload(input);
  const baseUrl = (config.apiBaseUrl ?? META_CAPI_GRAPH_BASE_URL).replace(/\/+$/, "");
  const endpoint = `${baseUrl}/${encodeURIComponent(pixelId)}/events`;
  const timeoutMs = config.timeoutMs ?? META_CAPI_DEFAULT_TIMEOUT_MS;
  const fetchImpl: CapiFetchLike = config.fetchImpl ?? ((req, init) => fetch(req, init));

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let bodyJson: unknown = null;
    try {
      bodyJson = await response.json();
    } catch {
      bodyJson = null;
    }

    const fbtraceId =
      isRecord(bodyJson) && typeof bodyJson.fbtrace_id === "string"
        ? bodyJson.fbtrace_id
        : isRecord(bodyJson) && isRecord(bodyJson.error) && typeof bodyJson.error.fbtrace_id === "string"
          ? bodyJson.error.fbtrace_id
          : null;

    if (response.ok) {
      const eventsReceived =
        isRecord(bodyJson) && typeof bodyJson.events_received === "number"
          ? bodyJson.events_received
          : 1;
      return {
        ok: true,
        httpStatus: response.status,
        retryable: false,
        eventsReceived,
        fbtraceId,
        errorCode: null,
      };
    }

    const graphErrorCode =
      isRecord(bodyJson) && isRecord(bodyJson.error) && typeof bodyJson.error.code === "number"
        ? `META_GRAPH_${bodyJson.error.code}`
        : `META_HTTP_${response.status}`;

    return {
      ok: false,
      httpStatus: response.status,
      retryable: isRetryableHttpStatus(response.status),
      eventsReceived: 0,
      fbtraceId,
      errorCode: graphErrorCode,
    };
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      httpStatus: null,
      retryable: true,
      eventsReceived: 0,
      fbtraceId: null,
      errorCode: isTimeout ? "META_TIMEOUT" : "META_NETWORK_ERROR",
    };
  }
}
