/**
 * F2-004 (RF-11, ADR-009) — Pruebas del cliente First-Party Analytics (`apps/web-storefront`):
 * - Brave Shields / uBlock blocked Pixel (`window.fbq` / `window.ttq` ausentes o lanzando error):
 *   `pixelBlocked: true`, `serverDelivered: true` con `analyticsEventId` UUIDv7 exacto y 0 errores en consola.
 * - Fallback automático a `navigator.sendBeacon` si `fetch` falla.
 * - Deduplicación exacta cuando los píxeles sí están activos (`eventID === event_id === analyticsEventId`).
 * - Captura segura de parámetros (`fbclid`/`fbc`, `fbp`, `ttclid`, `ttp`) y supresión opt-out LFPDPPP.
 */

import { isValidUuid } from "@eventos/ticketing-domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FIRST_PARTY_CAPI_ENDPOINT,
  captureAttributionParams,
  trackAnalyticsEvent,
  type AnalyticsLineItem,
  type FirstPartyCapiPayload,
  type TrackAnalyticsResult,
} from "./analytics-client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("apps/web-storefront/src/features/analytics - F2-004 First-Party Analytics & Brave Shields Proof", () => {
  it("Brave Shields blocked Pixel (missing fbq/ttq) -> pixelBlocked: true, serverDelivered: true with exact UUIDv7 and 0 console errors", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    vi.stubGlobal("window", {
      location: {
        href: "https://eventos.now/e/nocturna-fest?fbclid=BraveClick999&ttclid=TikTokClick888&email=no-leak@eventos.now",
        search: "?fbclid=BraveClick999&ttclid=TikTokClick888",
      },
      // Brave Shields bloqueó fbevents.js y analytics.tiktok.com -> fbq y ttq indefinidos
    });
    vi.stubGlobal("document", {
      cookie: "_fbp=fb.1.1765370000000.123456789; _ttp=ttp-brave-001",
    });

    const sentRequests: Array<{
      readonly url: string;
      readonly body: FirstPartyCapiPayload;
      readonly keepalive: boolean | undefined;
      readonly priority: string | undefined;
    }> = [];

    const fetchMock = vi.fn(
      async (
        input: RequestInfo | URL,
        init?: RequestInit & { readonly priority?: "low" | "high" | "auto" | undefined },
      ) => {
        sentRequests.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as FirstPartyCapiPayload,
          keepalive: init?.keepalive,
          priority: init?.priority,
        });
        return new Response(JSON.stringify({ accepted: true }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        });
      },
    );

    const items: readonly AnalyticsLineItem[] = [
      { id: "rel-vip-01", name: "VIP Mesa 4", quantity: 1, unitPriceCents: 100_000 },
    ];

    const result: TrackAnalyticsResult = await trackAnalyticsEvent({
      eventName: "Purchase",
      valueCents: 110_904,
      orderId: "019b04a2-8c1e-7a21-b410-9f4a20260111",
      eventId: "019b04a2-8c1e-7a21-b410-9f4a20260222",
      contentIds: ["rel-vip-01"],
      contentName: "Nocturna Fest CDMX",
      items,
      user: { email: "sofia@eventos.now", country: "mx" },
      consentMarketing: true,
      fetchImpl: fetchMock,
    });

    expect(isValidUuid(result.analyticsEventId)).toBe(true);
    expect(result.suppressed).toBe(false);
    expect(result.pixelBlocked).toBe(true);
    expect(result.metaPixelFired).toBe(false);
    expect(result.tiktokPixelFired).toBe(false);
    expect(result.serverDelivered).toBe(true);
    expect(result.transport).toBe("fetch");

    expect(sentRequests).toHaveLength(1);
    const req = sentRequests[0]!;
    expect(req.url).toBe(DEFAULT_FIRST_PARTY_CAPI_ENDPOINT);
    expect(req.keepalive).toBe(true);
    expect(req.priority).toBe("low");
    expect(req.body.analyticsEventId).toBe(result.analyticsEventId);
    expect(req.body.valueCents).toBe(110_904);
    expect(req.body.currency).toBe("MXN");
    expect(req.body.pixelBlocked).toBe(true);
    expect(req.body.user.fbc).toMatch(/^fb\.1\.\d+\.BraveClick999$/);
    expect(req.body.user.fbp).toBe("fb.1.1765370000000.123456789");
    expect(req.body.user.ttclid).toBe("TikTokClick888");
    expect(req.body.user.ttp).toBe("ttp-brave-001");
    // Email en URL query string se limpia antes de enviar eventSourceUrl
    expect(req.body.eventSourceUrl).not.toContain("no-leak@eventos.now");

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });

  it("Brave Shields throwing Pixel shims + failed fetch -> falls back to navigator.sendBeacon with 0 uncaught errors", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    vi.stubGlobal("window", {
      location: { href: "https://eventos.now/e/rooftop-mty", search: "" },
      fbq: () => {
        throw new TypeError("Blocked by Brave Shields");
      },
      ttq: {
        track: () => {
          throw new Error("Blocked by uBlock Origin");
        },
      },
    });
    vi.stubGlobal("document", {
      get cookie(): string {
        throw new Error("SecurityError: cookie access blocked");
      },
    });

    const beaconCalls: Array<{ readonly url: string; readonly size: number }> = [];
    vi.stubGlobal("navigator", {
      sendBeacon: vi.fn((url: string, data: BodyInit | null) => {
        beaconCalls.push({
          url,
          size: data instanceof Blob ? data.size : String(data ?? "").length,
        });
        return true;
      }),
    });

    const failingFetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch (page unload)");
    });

    const result = await trackAnalyticsEvent({
      eventName: "InitiateCheckout",
      valueCents: 55_916,
      consentMarketing: true,
      fetchImpl: failingFetch,
    });

    expect(result.pixelBlocked).toBe(true);
    expect(result.metaPixelFired).toBe(false);
    expect(result.tiktokPixelFired).toBe(false);
    expect(result.serverDelivered).toBe(true);
    expect(result.transport).toBe("beacon");
    expect(beaconCalls).toHaveLength(1);
    expect(beaconCalls[0]?.url).toBe(DEFAULT_FIRST_PARTY_CAPI_ENDPOINT);
    expect(beaconCalls[0]?.size).toBeGreaterThan(20);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("fires browser Meta fbq and TikTok ttq with identical analyticsEventId alongside first-party CAPI when pixels are allowed", async () => {
    const fbqSpy = vi.fn();
    const ttqTrackSpy = vi.fn();

    vi.stubGlobal("window", {
      location: { href: "https://eventos.now/e/concierto-gdl", search: "" },
      fbq: fbqSpy,
      ttq: { track: ttqTrackSpy },
    });
    vi.stubGlobal("document", {
      cookie: "_fbc=fb.1.1765300000000.ExistingFbc; _fbp=fb.1.1765300000000.ExistingFbp; _ttp=ttp-999",
    });

    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));

    const result = await trackAnalyticsEvent({
      eventName: "Purchase",
      valueCents: 107_192,
      orderId: "019b04a2-8c1e-7a21-b410-9f4a20260555",
      contentIds: ["rel-spei-01"],
      consentMarketing: true,
      fetchImpl: fetchMock,
    });

    expect(result.pixelBlocked).toBe(false);
    expect(result.metaPixelFired).toBe(true);
    expect(result.tiktokPixelFired).toBe(true);
    expect(result.serverDelivered).toBe(true);
    expect(result.payload?.analyticsEventId).toBe(result.analyticsEventId);

    // Deduplicación exacta browser <-> server: mismo UUIDv7 en fbq, ttq y payload first-party
    expect(fbqSpy).toHaveBeenCalledWith(
      "track",
      "Purchase",
      expect.objectContaining({
        currency: "MXN",
        value: 1071.92,
        content_ids: ["rel-spei-01"],
        content_type: "product",
        order_id: "019b04a2-8c1e-7a21-b410-9f4a20260555",
      }),
      { eventID: result.analyticsEventId },
    );

    expect(ttqTrackSpy).toHaveBeenCalledWith(
      "CompletePayment",
      expect.objectContaining({
        currency: "MXN",
        value: 1071.92,
        content_id: "rel-spei-01",
      }),
      { event_id: result.analyticsEventId },
    );
  });

  it("suppresses both browser pixels and first-party CAPI delivery on LFPDPPP opt-out and captures attribution safely", async () => {
    const fbqSpy = vi.fn();
    const ttqTrackSpy = vi.fn();
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    const beaconSpy = vi.fn(() => true);

    vi.stubGlobal("window", {
      location: { href: "https://eventos.now/e/show-cdmx", search: "?fbclid=ClickOptOut&ttclid=TTOptOut" },
      fbq: fbqSpy,
      ttq: { track: ttqTrackSpy },
    });
    vi.stubGlobal("navigator", { sendBeacon: beaconSpy });

    const optOutRes = await trackAnalyticsEvent({
      eventName: "Purchase",
      valueCents: 50_000,
      consentMarketing: false,
      fetchImpl: fetchSpy,
    });
    expect(optOutRes.suppressed).toBe(true);
    expect(optOutRes.serverDelivered).toBe(false);
    expect(optOutRes.transport).toBe("none");
    expect(optOutRes.payload).toBeNull();

    const explicitOptOutRes = await trackAnalyticsEvent({
      eventName: "ViewContent",
      valueCents: 50_000,
      marketingOptOut: true,
      fetchImpl: fetchSpy,
    });
    expect(explicitOptOutRes.suppressed).toBe(true);
    expect(explicitOptOutRes.serverDelivered).toBe(false);

    expect(fbqSpy).not.toHaveBeenCalled();
    expect(ttqTrackSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beaconSpy).not.toHaveBeenCalled();

    // Captura pura de atribución con síntesis de fbc y sanitización contra tokens maliciosos
    const captured = captureAttributionParams({
      search: "?fbclid=ValidFbClick_123&ttclid=ValidTtClick_456",
      cookie: "_fbp=fb.1.1700000000000.7777; _ttp=ttp_clean_888",
      nowMs: 1_765_377_600_000,
    });
    expect(captured).toEqual({
      fbclid: "ValidFbClick_123",
      fbc: "fb.1.1765377600000.ValidFbClick_123",
      fbp: "fb.1.1700000000000.7777",
      ttclid: "ValidTtClick_456",
      ttp: "ttp_clean_888",
    });

    const sanitizedBad = captureAttributionParams({
      search: "?fbclid=<script>alert(1)</script>&ttclid=ok_token_999",
      cookie: "_fbc=invalid\r\nheader",
      nowMs: 1_765_377_600_000,
    });
    expect(sanitizedBad.fbclid).toBeUndefined();
    expect(sanitizedBad.fbc).toBeUndefined();
    expect(sanitizedBad.ttclid).toBe("ok_token_999");
  });
});
