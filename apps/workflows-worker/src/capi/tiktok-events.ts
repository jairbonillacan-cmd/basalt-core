/**
 * F2-004 (RF-11, ADR-009) — Cliente Server-Side TikTok Events API v1.3.
 * - Endpoint: `POST https://business-api.tiktok.com/open_api/v1.3/event/track/`
 * - Cabecera de autenticación: `Access-Token`
 * - Deduplicación exacta vía `event_id === analyticsEventId`
 * - PII hasheada SHA-256 hex lowercase (`email`, `phone`, `external_id`) + `ttclid`/`ttp`/`ip`/`user_agent`
 * - `properties.value` y `contents[].price` derivados de `Cents` BIGINT vía `centsToDecimalNumber`.
 */

import { isValidUuid, type Cents } from "@eventos/ticketing-domain";
import {
  centsToDecimalNumber,
  hashUserPii,
  sanitizeEventSourceUrl,
  type RawUserPiiInput,
} from "./pii-hash";
import type { CapiFetchLike, MetaCapiEventName } from "./meta-capi";

export const TIKTOK_EVENTS_API_URL =
  "https://business-api.tiktok.com/open_api/v1.3/event/track/";
export const TIKTOK_DEFAULT_TIMEOUT_MS = 8_000;

const SAFE_PIXEL_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;

export type TikTokEventName = "ViewContent" | "InitiateCheckout" | "CompletePayment";

interface TikTokContentItemInput {
  readonly id: string;
  readonly name?: string | undefined;
  readonly quantity: number;
  readonly unitPriceCents: Cents | number;
}

interface TikTokUserInput extends RawUserPiiInput {
  readonly ttclid?: string | undefined;
  readonly ttp?: string | undefined;
  readonly ip?: string | undefined;
  readonly userAgent?: string | undefined;
}

export interface TikTokEventInput {
  readonly analyticsEventId: string;
  readonly event: TikTokEventName;
  readonly eventTimeSec: number;
  readonly eventSourceUrl?: string | undefined;
  readonly currency?: "MXN" | undefined;
  readonly valueCents: Cents | number;
  readonly orderId?: string | undefined;
  readonly contentIds?: readonly string[] | undefined;
  readonly contentName?: string | undefined;
  readonly items?: readonly TikTokContentItemInput[] | undefined;
  readonly user: TikTokUserInput;
  readonly testEventCode?: string | undefined;
}

interface TikTokUserData {
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly external_id?: string | undefined;
  readonly ttclid?: string | undefined;
  readonly ttp?: string | undefined;
  readonly ip?: string | undefined;
  readonly user_agent?: string | undefined;
}

interface TikTokContentItem {
  readonly content_id: string;
  readonly content_type: "product";
  readonly content_name?: string | undefined;
  readonly quantity: number;
  readonly price: number;
}

interface TikTokEventProperties {
  readonly currency: "MXN";
  readonly value: number;
  readonly order_id?: string | undefined;
  readonly contents?: readonly TikTokContentItem[] | undefined;
}

interface TikTokEventPayload {
  readonly event: TikTokEventName;
  readonly event_time: number;
  readonly event_id: string;
  readonly user: TikTokUserData;
  readonly properties: TikTokEventProperties;
  readonly page?: {
    readonly url: string;
  } | undefined;
}

export interface TikTokEventsRequestBody {
  readonly event_source: "web";
  readonly event_source_id: string;
  readonly data: readonly TikTokEventPayload[];
  readonly test_event_code?: string | undefined;
}

export interface TikTokEventsConfig {
  readonly pixelId: string;
  readonly accessToken: string;
  readonly endpointUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: CapiFetchLike | undefined;
}

export interface TikTokDispatchResult {
  readonly ok: boolean;
  readonly httpStatus: number | null;
  readonly retryable: boolean;
  readonly requestId: string | null;
  readonly errorCode: string | null;
}

function sanitizeOptionalString(value: string | undefined, maxLen: number): string | undefined {
  if (!value || CONTROL_CHAR_RE.test(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function isRetryableTikTokCode(code: number): boolean {
  return code === 40100 || code === 40105 || code >= 50000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Mapea nombres canónicos de conversión hacia TikTok Events API v1.3.
 * `AddPaymentInfo` no forma parte de los 3 eventos estándar configurados en TikTok (`null`).
 */
export function mapCanonicalEventToTikTok(eventName: MetaCapiEventName): TikTokEventName | null {
  switch (eventName) {
    case "ViewContent":
      return "ViewContent";
    case "InitiateCheckout":
      return "InitiateCheckout";
    case "Purchase":
      return "CompletePayment";
    case "AddPaymentInfo":
      return null;
  }
}

/**
 * Construye el payload oficial de TikTok Events API v1.3 con `event_id === analyticsEventId`
 * y PII normalizada/hasheada SHA-256 hex lowercase.
 */
export async function buildTikTokEventsPayload(
  pixelId: string,
  input: TikTokEventInput,
): Promise<TikTokEventsRequestBody> {
  const safePixelId = pixelId.trim();
  if (!SAFE_PIXEL_ID_RE.test(safePixelId)) {
    throw new Error("TIKTOK_INVALID_PIXEL_ID: pixelId de TikTok inválido.");
  }
  if (!isValidUuid(input.analyticsEventId)) {
    throw new Error("INVALID_ANALYTICS_EVENT_ID: analyticsEventId debe ser un UUID válido.");
  }
  if (!Number.isSafeInteger(input.eventTimeSec) || input.eventTimeSec <= 0) {
    throw new Error("INVALID_EVENT_TIME: eventTimeSec debe ser un Unix timestamp en segundos.");
  }
  if (input.currency !== undefined && input.currency !== "MXN") {
    throw new Error("INVALID_CURRENCY: TikTok Events API solo acepta moneda MXN en eventos.now.");
  }

  const hashed = await hashUserPii(input.user);

  const ttclid = sanitizeOptionalString(input.user.ttclid, 256);
  const ttp = sanitizeOptionalString(input.user.ttp, 128);
  const ip = sanitizeOptionalString(input.user.ip, 64);
  const userAgent = sanitizeOptionalString(input.user.userAgent, 512);

  const user: TikTokUserData = {
    ...(hashed.emailHash !== undefined ? { email: hashed.emailHash } : {}),
    ...(hashed.phoneHash !== undefined ? { phone: hashed.phoneHash } : {}),
    ...(hashed.externalIdHash !== undefined ? { external_id: hashed.externalIdHash } : {}),
    ...(ttclid !== undefined ? { ttclid } : {}),
    ...(ttp !== undefined ? { ttp } : {}),
    ...(ip !== undefined ? { ip } : {}),
    ...(userAgent !== undefined ? { user_agent: userAgent } : {}),
  };

  const decimalValue = centsToDecimalNumber(input.valueCents);
  const safeContentName = sanitizeOptionalString(input.contentName, 160);

  let contents: readonly TikTokContentItem[] | undefined;
  if (input.items && input.items.length > 0) {
    contents = input.items.map((item) => {
      const itemName = sanitizeOptionalString(item.name, 160);
      return {
        content_id: item.id.trim(),
        content_type: "product" as const,
        ...(itemName !== undefined ? { content_name: itemName } : {}),
        quantity: item.quantity,
        price: centsToDecimalNumber(item.unitPriceCents),
      };
    });
  } else if (input.contentIds && input.contentIds.length > 0) {
    const cleanIds = input.contentIds.map((id) => id.trim()).filter((id) => id.length > 0);
    if (cleanIds.length > 0) {
      contents = cleanIds.map((id) => ({
        content_id: id,
        content_type: "product" as const,
        ...(safeContentName !== undefined ? { content_name: safeContentName } : {}),
        quantity: 1,
        price: decimalValue,
      }));
    }
  }

  const safeOrderId = sanitizeOptionalString(input.orderId, 128);
  const safeSourceUrl = sanitizeEventSourceUrl(input.eventSourceUrl);
  const safeTestCode = sanitizeOptionalString(input.testEventCode, 64);

  const properties: TikTokEventProperties = {
    currency: "MXN",
    value: decimalValue,
    ...(safeOrderId !== undefined ? { order_id: safeOrderId } : {}),
    ...(contents !== undefined ? { contents } : {}),
  };

  const eventPayload: TikTokEventPayload = {
    event: input.event,
    event_time: input.eventTimeSec,
    event_id: input.analyticsEventId,
    user,
    properties,
    ...(safeSourceUrl !== undefined ? { page: { url: safeSourceUrl } } : {}),
  };

  return {
    event_source: "web",
    event_source_id: safePixelId,
    data: [eventPayload],
    ...(safeTestCode !== undefined ? { test_event_code: safeTestCode } : {}),
  };
}

/**
 * Despacha un evento a TikTok Events API v1.3 (`Access-Token`, `AbortSignal.timeout(8_000)`).
 */
export async function sendTikTokEvent(
  input: TikTokEventInput,
  config: TikTokEventsConfig,
): Promise<TikTokDispatchResult> {
  const pixelId = config.pixelId.trim();
  const accessToken = config.accessToken.trim();
  if (!SAFE_PIXEL_ID_RE.test(pixelId)) {
    return {
      ok: false,
      httpStatus: null,
      retryable: false,
      requestId: null,
      errorCode: "TIKTOK_INVALID_PIXEL_ID",
    };
  }
  if (accessToken.length === 0 || CONTROL_CHAR_RE.test(accessToken)) {
    return {
      ok: false,
      httpStatus: null,
      retryable: false,
      requestId: null,
      errorCode: "TIKTOK_INVALID_ACCESS_TOKEN",
    };
  }

  const payload = await buildTikTokEventsPayload(pixelId, input);
  const endpoint = config.endpointUrl ?? TIKTOK_EVENTS_API_URL;
  const timeoutMs = config.timeoutMs ?? TIKTOK_DEFAULT_TIMEOUT_MS;
  const fetchImpl: CapiFetchLike = config.fetchImpl ?? ((req, init) => fetch(req, init));

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Access-Token": accessToken,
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

    const requestId =
      isRecord(bodyJson) && typeof bodyJson.request_id === "string"
        ? bodyJson.request_id
        : null;

    if (!response.ok) {
      return {
        ok: false,
        httpStatus: response.status,
        retryable: isRetryableHttpStatus(response.status),
        requestId,
        errorCode: `TIKTOK_HTTP_${response.status}`,
      };
    }

    // TikTok Open API puede responder HTTP 200 con `{ code: != 0 }`
    if (isRecord(bodyJson) && typeof bodyJson.code === "number" && bodyJson.code !== 0) {
      return {
        ok: false,
        httpStatus: response.status,
        retryable: isRetryableTikTokCode(bodyJson.code),
        requestId,
        errorCode: `TIKTOK_API_${bodyJson.code}`,
      };
    }

    return {
      ok: true,
      httpStatus: response.status,
      retryable: false,
      requestId,
      errorCode: null,
    };
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      httpStatus: null,
      retryable: true,
      requestId: null,
      errorCode: isTimeout ? "TIKTOK_TIMEOUT" : "TIKTOK_NETWORK_ERROR",
    };
  }
}
