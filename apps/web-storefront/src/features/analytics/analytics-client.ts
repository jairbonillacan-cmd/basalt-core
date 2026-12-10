/**
 * F2-004 (RF-11, ADR-009) — Cliente First-Party Analytics ultraliviano (< 1.5 kB gzip, 0 deps externas).
 * - Genera `analyticsEventId` UUIDv7 vía `@eventos/ticketing-domain`.
 * - Captura parámetros de atribución (`fbclid`/`fbc`, `fbp`, `ttclid`, `ttp`) tolerando bloqueo de cookies.
 * - Dispara `window.fbq` / `window.ttq` opcionales con el mismo `eventID`/`event_id`.
 * - Entrega señal first-party a `/api/v1/analytics/capi` (`fetch` con `priority: "low"` + `keepalive: true`,
 *   fallback a `navigator.sendBeacon`) tolerando Brave Shields / uBlock con 0 errores en consola.
 * - Respeta opt-out LFPDPPP (`consentMarketing === false` o `marketingOptOut === true`).
 */

import { generateUuidV7, isValidUuid } from "@eventos/ticketing-domain";

export const DEFAULT_FIRST_PARTY_CAPI_ENDPOINT = "/api/v1/analytics/capi";

const JSON_MIME = "application/json";
const TOKEN_RE = /^[A-Za-z0-9._~-]{4,256}$/;
const SENSITIVE_QS_RE = /^(?:email|phone|tel|token|access_token|secret)$/i;

type StorefrontAnalyticsEventName =
  | "ViewContent"
  | "InitiateCheckout"
  | "AddPaymentInfo"
  | "Purchase";

type BrowserTikTokEventName = "ViewContent" | "InitiateCheckout" | "CompletePayment";

export interface CapturedAttributionParams {
  readonly fbclid?: string | undefined;
  readonly fbc?: string | undefined;
  readonly fbp?: string | undefined;
  readonly ttclid?: string | undefined;
  readonly ttp?: string | undefined;
}

export interface AnalyticsLineItem {
  readonly id: string;
  readonly name?: string | undefined;
  readonly quantity: number;
  readonly unitPriceCents: number;
}

interface AnalyticsUserContext {
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly firstName?: string | undefined;
  readonly lastName?: string | undefined;
  readonly city?: string | undefined;
  readonly state?: string | undefined;
  readonly country?: string | undefined;
  readonly externalId?: string | undefined;
}

type LowPriorityRequestInit = RequestInit & {
  readonly priority?: "low" | "high" | "auto" | undefined;
};

export interface TrackAnalyticsInput {
  readonly analyticsEventId?: string | undefined;
  readonly eventName: StorefrontAnalyticsEventName;
  readonly valueCents: number;
  readonly orderId?: string | undefined;
  readonly eventId?: string | undefined;
  readonly contentIds?: readonly string[] | undefined;
  readonly contentName?: string | undefined;
  readonly items?: readonly AnalyticsLineItem[] | undefined;
  readonly user?: AnalyticsUserContext | undefined;
  readonly consentMarketing?: boolean | undefined;
  readonly marketingOptOut?: boolean | undefined;
  readonly eventSourceUrl?: string | undefined;
  readonly attribution?: CapturedAttributionParams | undefined;
  readonly enabledPixels?: {
    readonly meta?: boolean | undefined;
    readonly tiktok?: boolean | undefined;
  } | undefined;
  readonly endpoint?: string | undefined;
  readonly preferBeacon?: boolean | undefined;
  readonly fetchImpl?: ((input: RequestInfo | URL, init?: LowPriorityRequestInit) => Promise<Response>) | undefined;
}

export interface FirstPartyCapiPayload {
  readonly analyticsEventId: string;
  readonly eventName: StorefrontAnalyticsEventName;
  readonly eventTimeSec: number;
  readonly eventSourceUrl?: string | undefined;
  readonly currency: "MXN";
  readonly valueCents: number;
  readonly orderId?: string | undefined;
  readonly eventId?: string | undefined;
  readonly contentIds?: readonly string[] | undefined;
  readonly contentName?: string | undefined;
  readonly items?: readonly AnalyticsLineItem[] | undefined;
  readonly user: AnalyticsUserContext & {
    readonly fbc?: string | undefined;
    readonly fbp?: string | undefined;
    readonly ttclid?: string | undefined;
    readonly ttp?: string | undefined;
  };
  readonly consentMarketing: true;
  readonly pixelBlocked: boolean;
}

export interface TrackAnalyticsResult {
  readonly analyticsEventId: string;
  readonly suppressed: boolean;
  readonly pixelBlocked: boolean;
  readonly metaPixelFired: boolean;
  readonly tiktokPixelFired: boolean;
  readonly serverDelivered: boolean;
  readonly transport: "fetch" | "beacon" | "none";
  readonly payload: FirstPartyCapiPayload | null;
}

interface MetaPixelFn {
  (
    command: "track",
    eventName: StorefrontAnalyticsEventName,
    params: Record<string, unknown>,
    options: { readonly eventID: string },
  ): void;
  readonly loaded?: boolean | undefined;
}

interface TikTokPixelQueue {
  track(
    eventName: BrowserTikTokEventName,
    params: Record<string, unknown>,
    options: { readonly event_id: string },
  ): void;
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function token(raw: string | null | undefined): string | undefined {
  const s = raw?.trim();
  return s && TOKEN_RE.test(s) ? s : undefined;
}

/**
 * Captura parámetros de atribución Meta/TikTok desde URL y cookies first-party sin lanzar excepciones.
 * Sintetiza `fbc` (`fb.1.<ms>.<fbclid>`) si existe `fbclid` y falta `_fbc`.
 */
export function captureAttributionParams(
  options: {
    readonly search?: string | undefined;
    readonly cookie?: string | undefined;
    readonly nowMs?: number | undefined;
  } = {},
): CapturedAttributionParams {
  const qs = safe(() => new URLSearchParams(options.search ?? window.location.search));
  const out: Record<string, string> = {};
  for (const pair of (options.cookie ?? safe(() => document.cookie) ?? "").split(";")) {
    const [rawKey, ...rest] = pair.split("=");
    const key = rawKey?.trim();
    if (key === "_fbc" || key === "_fbp" || key === "_ttp") {
      const val = token(rest.join("="));
      if (val) out[key.slice(1)] = val;
    }
  }
  const fbclid = token(qs?.get("fbclid"));
  const ttclid = token(qs?.get("ttclid"));
  if (fbclid) {
    out.fbclid = fbclid;
    if (!out.fbc) out.fbc = `fb.1.${options.nowMs ?? Date.now()}.${fbclid}`;
  }
  if (ttclid) out.ttclid = ttclid;
  return out;
}

/**
 * Registra un evento con deduplicación exacta por `analyticsEventId` (UUIDv7),
 * disparando píxeles opcionales y entregando siempre la señal first-party sin errores en consola.
 */
export async function trackAnalyticsEvent(
  input: TrackAnalyticsInput,
): Promise<TrackAnalyticsResult> {
  const analyticsEventId = isValidUuid(input.analyticsEventId ?? "")
    ? input.analyticsEventId!
    : generateUuidV7();
  const suppressed = input.consentMarketing === false || input.marketingOptOut === true;
  let pixelBlocked = false;
  let metaPixelFired = false;
  let tiktokPixelFired = false;
  let transport: "fetch" | "beacon" | "none" = "none";
  let payload: FirstPartyCapiPayload | null = null;

  if (!suppressed) {
    const valueCents =
      Number.isSafeInteger(input.valueCents) && input.valueCents >= 0 ? input.valueCents : 0;
    const value = Number(
      `${Math.trunc(valueCents / 100)}.${String(valueCents % 100).padStart(2, "0")}`,
    );
    const attr = input.attribution ?? captureAttributionParams();
    const expectMeta = input.enabledPixels?.meta !== false;
    const ttEvent: BrowserTikTokEventName | null =
      input.eventName === "Purchase"
        ? "CompletePayment"
        : input.eventName === "AddPaymentInfo"
          ? null
          : input.eventName;
    const expectTikTok = input.enabledPixels?.tiktok !== false && ttEvent !== null;
    const base: Record<string, unknown> = { currency: "MXN", value };
    if (input.orderId) base.order_id = input.orderId;

    metaPixelFired =
      expectMeta &&
      Boolean(
        safe(() => {
          const fbq = Reflect.get(window, "fbq") as MetaPixelFn | undefined;
          if (typeof fbq !== "function" || fbq.loaded === false) return false;
          fbq(
            "track",
            input.eventName,
            input.contentIds?.length
              ? { ...base, content_ids: [...input.contentIds], content_type: "product" }
              : base,
            { eventID: analyticsEventId },
          );
          return true;
        }),
      );

    tiktokPixelFired =
      expectTikTok &&
      Boolean(
        safe(() => {
          const ttq = Reflect.get(window, "ttq") as TikTokPixelQueue | undefined;
          if (!ttq?.track) return false;
          ttq.track(
            ttEvent,
            input.contentIds?.length ? { ...base, content_id: input.contentIds[0] } : base,
            { event_id: analyticsEventId },
          );
          return true;
        }),
      );

    pixelBlocked = (expectMeta && !metaPixelFired) || (expectTikTok && !tiktokPixelFired);

    const eventSourceUrl = safe(() => {
      const u = new URL(input.eventSourceUrl ?? window.location.href);
      if (!/^https?:$/.test(u.protocol)) return undefined;
      u.username = u.password = u.hash = "";
      for (const k of [...u.searchParams.keys()]) {
        if (SENSITIVE_QS_RE.test(k)) u.searchParams.delete(k);
      }
      return u.toString();
    });

    payload = {
      analyticsEventId,
      eventName: input.eventName,
      eventTimeSec: Math.floor(Date.now() / 1000),
      eventSourceUrl,
      currency: "MXN",
      valueCents,
      orderId: input.orderId,
      eventId: input.eventId,
      contentIds: input.contentIds,
      contentName: input.contentName,
      items: input.items,
      user: { ...input.user, fbc: attr.fbc, fbp: attr.fbp, ttclid: attr.ttclid, ttp: attr.ttp },
      consentMarketing: true,
      pixelBlocked,
    };

    const endpoint = input.endpoint ?? DEFAULT_FIRST_PARTY_CAPI_ENDPOINT;
    const body = JSON.stringify(payload);
    if (!input.preferBeacon) {
      try {
        const res = await (input.fetchImpl ?? globalThis.fetch)?.(endpoint, {
          method: "POST",
          headers: { "Content-Type": JSON_MIME },
          body,
          keepalive: true,
          credentials: "same-origin",
          priority: "low",
        });
        if (res?.ok) transport = "fetch";
      } catch {
        // Silencio ante bloqueadores o navegación; cae a sendBeacon
      }
    }
    if (
      transport === "none" &&
      safe(() => navigator.sendBeacon(endpoint, new Blob([body], { type: JSON_MIME }))) === true
    ) {
      transport = "beacon";
    }
  }

  return {
    analyticsEventId,
    suppressed,
    pixelBlocked,
    metaPixelFired,
    tiktokPixelFired,
    serverDelivered: transport !== "none",
    transport,
    payload,
  };
}
