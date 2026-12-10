/**
 * F2-004 (RF-11, ADR-009) — Suite de pruebas en runtime Cloudflare `workerd` para
 * Meta CAPI v22 + TikTok Events API v1.3:
 * 1. Meta CAPI + TikTok payload hash/dedup contract tests
 * 2. Brave Shields blocked Pixel -> CAPI server delivery proof
 */

import { calculateOrderBreakdown, cents, generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it, vi } from "vitest";
import {
  assertNoRawPiiInPayload,
  centsToDecimalNumber,
  hashUserPii,
  isSha256Hex,
  normalizeCountry,
  normalizeEmail,
  normalizeExternalId,
  normalizePhone,
  normalizePiiText,
  sanitizeEventSourceUrl,
  sha256Hex,
  type HashedUserPii,
  type SensitivePiiSignals,
} from "./pii-hash";
import {
  META_CAPI_DEFAULT_TIMEOUT_MS,
  META_CAPI_GRAPH_BASE_URL,
  buildMetaCapiPayload,
  sendMetaCapiEvent,
  type CapiFetchLike,
  type MetaCapiRequestBody,
} from "./meta-capi";
import {
  TIKTOK_DEFAULT_TIMEOUT_MS,
  TIKTOK_EVENTS_API_URL,
  buildTikTokEventsPayload,
  mapCanonicalEventToTikTok,
  sendTikTokEvent,
  type TikTokEventsRequestBody,
} from "./tiktok-events";
import {
  CAPI_RETRY_DELAY_SECONDS,
  createCapiDedupCache,
  dispatchDualCapiConversion,
  handleCapiAttributionBatch,
  type CapiAttributionMessage,
  type CapiConsumerEnv,
} from "./capi-consumer";

// Vectores SHA-256 independientes precalculados con OpenSSL/Node crypto
const EXPECTED_SHA256 = {
  email: "9088c63e3d13139930c4d5a443de02f3e04039b04f9ae7d02ec40526d92d0302", // "sofia.garcia@eventos.now"
  phone: "8f9d0944329b5338c6fb86f293ceb39385b596254748dd3628ec62f55c334811", // "525512345678"
  firstName: "fcf0b6cedd43ba0a0f151a05c602ba7e3e148394ff3f3c35b63aff5f373b2b5b", // "sofía"
  lastName: "ad321a21e537233f2cf61e749c48dba9461f84dec289e418ab8f9d73d6c83125", // "garcía"
  city: "da4612572bc9fefbf89a091032f912bb8883727e73ee8820066d24fe43caafe3", // "cdmx"
  state: "a73ade8992c272451e2975ea7f3ee3fbc82dacc9e1e458967e459f02a8872fba", // "nuevo león"
  countryMx: "d7f890c4f72a3d49b69870b2dc2850c698e7b841eb2dd7cd21e4de551a29f4c4", // "mx"
  externalId: "85c5fb4924345bd14bc0ea2a86682419122d98c6d8b077f7f9b07925e7118733", // "user-001"
} as const;

interface MockQueueMessage {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: unknown;
  readonly attempts: number;
  acked: boolean;
  retried: boolean;
  retryDelaySeconds?: number | undefined;
  ack(): void;
  retry(options?: QueueRetryOptions): void;
}

function createMockMessage(body: unknown, index: number): MockQueueMessage {
  const msg: MockQueueMessage = {
    id: `capi-msg-${index}`,
    timestamp: new Date("2026-12-10T15:00:00Z"),
    body,
    attempts: 1,
    acked: false,
    retried: false,
    ack() {
      msg.acked = true;
    },
    retry(options?: QueueRetryOptions) {
      msg.retried = true;
      msg.retryDelaySeconds = options?.delaySeconds;
    },
  };
  return msg;
}

function createMockBatch(bodies: readonly unknown[]): {
  readonly batch: MessageBatch<unknown>;
  readonly messages: readonly MockQueueMessage[];
} {
  const messages = bodies.map((body, idx) => createMockMessage(body, idx));
  const batch: MessageBatch<unknown> = {
    queue: "capi-attribution-queue",
    messages,
    metadata: {
      metrics: {
        backlogCount: messages.length,
        backlogBytes: 0,
      },
    },
    ackAll() {
      for (const m of messages) m.ack();
    },
    retryAll(options?: QueueRetryOptions) {
      for (const m of messages) m.retry(options);
    },
  };
  return { batch, messages };
}

const TEST_ENV: CapiConsumerEnv = {
  ENVIRONMENT: "test",
  META_PIXEL_ID: "123456789012345",
  META_CAPI_ACCESS_TOKEN: "meta_test_token_secret_001",
  TIKTOK_PIXEL_ID: "C123456789ABCDEF",
  TIKTOK_EVENTS_ACCESS_TOKEN: "tiktok_test_token_secret_001",
};

describe("apps/workflows-worker/src/capi - F2-004 Meta CAPI + TikTok payload hash/dedup contract tests", () => {
  it("normalizes PII strictly and matches independent SHA-256 hex lowercase test vectors", async () => {
    expect(normalizeEmail("  Sofia.Garcia@Eventos.NOW  ")).toBe("sofia.garcia@eventos.now");
    expect(normalizeEmail("invalid-email")).toBeNull();
    expect(normalizePhone("  +52 (55) 1234-5678 ")).toBe("525512345678");
    expect(normalizePhone("0052-55-1234-5678")).toBe("525512345678");
    expect(normalizePhone("123")).toBeNull();
    expect(normalizePiiText("  Sofía! ")).toBe("sofía");
    expect(normalizePiiText(" García. ")).toBe("garcía");
    expect(normalizePiiText(" CDMX, ")).toBe("cdmx");
    expect(normalizePiiText(" Nuevo   León! ")).toBe("nuevo león");
    expect(normalizeCountry()).toBe("mx");
    expect(normalizeCountry("México")).toBe("mx");
    expect(normalizeCountry(" US ")).toBe("us");
    expect(normalizeExternalId("  USER-001 ")).toBe("user-001");

    const hashed: HashedUserPii = await hashUserPii({
      email: "  Sofia.Garcia@Eventos.NOW  ",
      phone: "+52 (55) 1234-5678",
      firstName: " Sofía! ",
      lastName: "García.",
      city: "CDMX.",
      state: "Nuevo León!",
      externalId: "USER-001",
    });

    expect(hashed.emailHash).toBe(EXPECTED_SHA256.email);
    expect(hashed.phoneHash).toBe(EXPECTED_SHA256.phone);
    expect(hashed.firstNameHash).toBe(EXPECTED_SHA256.firstName);
    expect(hashed.lastNameHash).toBe(EXPECTED_SHA256.lastName);
    expect(hashed.cityHash).toBe(EXPECTED_SHA256.city);
    expect(hashed.stateHash).toBe(EXPECTED_SHA256.state);
    expect(hashed.countryHash).toBe(EXPECTED_SHA256.countryMx);
    expect(hashed.externalIdHash).toBe(EXPECTED_SHA256.externalId);
    expect(isSha256Hex(hashed.emailHash ?? "")).toBe(true);
    expect(await sha256Hex("mx")).toBe(EXPECTED_SHA256.countryMx);

    // Sanitización de URL elimina PII/tokens y conserva UTMs/click IDs
    expect(
      sanitizeEventSourceUrl(
        "https://eventos.now/e/nocturna-fest?utm_source=ig&fbclid=AbC12345&email=sofia.garcia@eventos.now&access_token=leak#section",
      ),
    ).toBe("https://eventos.now/e/nocturna-fest?utm_source=ig&fbclid=AbC12345");
  });

  it("derives cent-exact values from Cents BIGINT via centsToDecimalNumber without float drift", () => {
    // Prueba directa contra cálculo oficial de ticketing-domain ($1,000 tarjeta -> $1,109.04 MXN)
    const breakdown = calculateOrderBreakdown({
      items: [{ kind: "general", unitPriceCents: cents(100_000n), quantity: 1 }],
      method: "card",
      feeBearer: "buyer",
    });

    expect(breakdown.buyerTotalCents).toBe(110_904n);
    expect(centsToDecimalNumber(breakdown.buyerTotalCents)).toBe(1109.04);
    expect(centsToDecimalNumber(cents(1_999n))).toBe(19.99);
    expect(centsToDecimalNumber(cents(100_000n))).toBe(1000);
    expect(centsToDecimalNumber(cents(1n))).toBe(0.01);
    expect(centsToDecimalNumber(cents(0n))).toBe(0);
    expect(centsToDecimalNumber(cents(1_077_488n))).toBe(10774.88);
  });

  it("builds valid Meta CAPI v22 and TikTok Events API v1.3 payloads with identical event_id and zero raw PII", async () => {
    const analyticsEventId = generateUuidV7();
    const orderId = generateUuidV7();
    const eventTimeSec = 1_765_377_600;
    const valueCents = cents(110_904n);

    const sensitive: SensitivePiiSignals = {
      emails: ["Sofia.Garcia@Eventos.NOW"],
      phones: ["+52 (55) 1234-5678"],
      names: ["Sofía", "García"],
      secrets: [TEST_ENV.META_CAPI_ACCESS_TOKEN!, TEST_ENV.TIKTOK_EVENTS_ACCESS_TOKEN!],
    };

    const metaPayload: MetaCapiRequestBody = await buildMetaCapiPayload({
      analyticsEventId,
      eventName: "Purchase",
      eventTimeSec,
      eventSourceUrl: "https://eventos.now/e/nocturna-cdmx?fbclid=IwAR12345&email=Sofia.Garcia@Eventos.NOW",
      currency: "MXN",
      valueCents,
      orderId,
      contentIds: ["rel-vip-01"],
      contentName: "Nocturna Fest CDMX",
      items: [{ id: "rel-vip-01", quantity: 1, unitPriceCents: cents(100_000n) }],
      user: {
        email: "  Sofia.Garcia@Eventos.NOW ",
        phone: "+52 (55) 1234-5678",
        firstName: "Sofía",
        lastName: "García",
        city: "CDMX",
        state: "Nuevo León",
        externalId: "USER-001",
        clientIpAddress: "189.203.10.42",
        clientUserAgent: "Mozilla/5.0 Brave",
        fbc: "fb.1.1765377500000.IwAR12345",
        fbp: "fb.1.1765377400000.9988776655",
      },
    });

    const tiktokPayload: TikTokEventsRequestBody = await buildTikTokEventsPayload(
      TEST_ENV.TIKTOK_PIXEL_ID!,
      {
        analyticsEventId,
        event: mapCanonicalEventToTikTok("Purchase")!,
        eventTimeSec,
        eventSourceUrl: "https://eventos.now/e/nocturna-cdmx?ttclid=TT_CLICK_999&phone=+525512345678",
        currency: "MXN",
        valueCents,
        orderId,
        items: [{ id: "rel-vip-01", name: "Acceso General", quantity: 1, unitPriceCents: cents(100_000n) }],
        user: {
          email: "  Sofia.Garcia@Eventos.NOW ",
          phone: "+52 (55) 1234-5678",
          externalId: "USER-001",
          ttclid: "TT_CLICK_999",
          ttp: "ttp-cookie-001",
          ip: "189.203.10.42",
          userAgent: "Mozilla/5.0 Brave",
        },
      },
    );

    // Garantía 0 PII crudo y 0 secretos
    assertNoRawPiiInPayload(metaPayload, sensitive);
    assertNoRawPiiInPayload(tiktokPayload, sensitive);

    // Verificación contrato Meta CAPI v22
    const metaEvent = metaPayload.data[0]!;
    expect(metaEvent.event_id).toBe(analyticsEventId);
    expect(metaEvent.action_source).toBe("website");
    expect(metaEvent.event_name).toBe("Purchase");
    expect(metaEvent.custom_data.currency).toBe("MXN");
    expect(metaEvent.custom_data.value).toBe(1109.04);
    expect(metaEvent.custom_data.order_id).toBe(orderId);
    expect(metaEvent.custom_data.content_ids).toEqual(["rel-vip-01"]);
    expect(metaEvent.user_data.em).toEqual([EXPECTED_SHA256.email]);
    expect(metaEvent.user_data.ph).toEqual([EXPECTED_SHA256.phone]);
    expect(metaEvent.user_data.fn).toEqual([EXPECTED_SHA256.firstName]);
    expect(metaEvent.user_data.ln).toEqual([EXPECTED_SHA256.lastName]);
    expect(metaEvent.user_data.ct).toEqual([EXPECTED_SHA256.city]);
    expect(metaEvent.user_data.st).toEqual([EXPECTED_SHA256.state]);
    expect(metaEvent.user_data.country).toEqual([EXPECTED_SHA256.countryMx]);
    expect(metaEvent.user_data.fbc).toBe("fb.1.1765377500000.IwAR12345");
    expect(metaEvent.user_data.fbp).toBe("fb.1.1765377400000.9988776655");

    // Verificación contrato TikTok Events API v1.3
    const ttEvent = tiktokPayload.data[0]!;
    expect(tiktokPayload.event_source).toBe("web");
    expect(tiktokPayload.event_source_id).toBe(TEST_ENV.TIKTOK_PIXEL_ID);
    expect(ttEvent.event_id).toBe(analyticsEventId);
    expect(ttEvent.event_id).toBe(metaEvent.event_id);
    expect(ttEvent.event).toBe("CompletePayment");
    expect(ttEvent.properties.currency).toBe("MXN");
    expect(ttEvent.properties.value).toBe(1109.04);
    expect(ttEvent.properties.contents?.[0]?.price).toBe(1000);
    expect(ttEvent.user.email).toBe(EXPECTED_SHA256.email);
    expect(ttEvent.user.phone).toBe(EXPECTED_SHA256.phone);
    expect(ttEvent.user.external_id).toBe(EXPECTED_SHA256.externalId);
    expect(ttEvent.user.ttclid).toBe("TT_CLICK_999");
    expect(ttEvent.user.ttp).toBe("ttp-cookie-001");

    // Guardián assertNoRawPiiInPayload rechaza cualquier fuga de PII o tokens
    expect(() =>
      assertNoRawPiiInPayload({ user_data: { em: ["sofia.garcia@eventos.now"] } }),
    ).toThrow(/RAW_PII_LEAK_DETECTED/);
    expect(() =>
      assertNoRawPiiInPayload({ user: { phone: "+525512345678" } }),
    ).toThrow(/RAW_PII_LEAK_DETECTED/);
    expect(() =>
      assertNoRawPiiInPayload({ debug: "https://graph.facebook.com/?access_token=secret123" }),
    ).toThrow(/RAW_SECRET_LEAK_DETECTED/);
    expect(() =>
      assertNoRawPiiInPayload(
        { note: `leaked ${TEST_ENV.META_CAPI_ACCESS_TOKEN}` },
        sensitive,
      ),
    ).toThrow(/RAW_SECRET_LEAK_DETECTED/);
    expect(mapCanonicalEventToTikTok("AddPaymentInfo")).toBeNull();
    expect(META_CAPI_DEFAULT_TIMEOUT_MS).toBe(8_000);
    expect(TIKTOK_DEFAULT_TIMEOUT_MS).toBe(8_000);
  });

  it("enforces bounded LRU deduplication on replays, LFPDPPP opt-out suppression, retry on 503, and PII-free DLQ logs on 4xx/invalid", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dedupCache = createCapiDedupCache(2);

    const event1 = generateUuidV7();
    const eventOptOut = generateUuidV7();
    const eventConsentFalse = generateUuidV7();
    const eventRetry = generateUuidV7();
    const eventPerm4xx = generateUuidV7();

    const outboundCalls: Array<{
      readonly url: string;
      readonly headers: Headers;
      readonly body: unknown;
    }> = [];

    let tiktokFlakyAttempts = 0;

    const mockFetch: CapiFetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      outboundCalls.push({ url, headers, body });

      // Extraer event_id para simular respuestas deterministas por caso
      const dataArr = Array.isArray(body?.data) ? (body.data as Array<{ event_id?: string }>) : [];
      const evId = dataArr[0]?.event_id;

      if (evId === eventRetry && url.startsWith(TIKTOK_EVENTS_API_URL)) {
        tiktokFlakyAttempts += 1;
        if (tiktokFlakyAttempts === 1) {
          return new Response(JSON.stringify({ code: 50000, message: "Upstream unavailable" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      if (evId === eventPerm4xx) {
        return new Response(
          JSON.stringify({ error: { code: 100, message: "Invalid parameter", fbtrace_id: "trace-400" } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.startsWith(META_CAPI_GRAPH_BASE_URL)) {
        return Response.json({ events_received: 1, fbtrace_id: "fb-trace-ok" }, { status: 200 });
      }
      return Response.json({ code: 0, message: "OK", request_id: "tt-req-ok" }, { status: 200 });
    };

    const baseMessage = (
      analyticsEventId: string,
      overrides: Partial<CapiAttributionMessage> = {},
    ): CapiAttributionMessage => ({
      analyticsEventId,
      eventName: "Purchase",
      eventTimeSec: 1_765_377_600,
      eventSourceUrl: "https://eventos.now/e/festival-gdl",
      orderId: generateUuidV7(),
      currency: "MXN",
      valueCents: 55_916,
      contentIds: ["tier-general-1"],
      user: {
        email: "Sofia.Garcia@Eventos.NOW",
        phone: "+52 55 1234 5678",
        firstName: "Sofía",
        lastName: "García",
        city: "CDMX",
        externalId: "USER-001",
      },
      consentMarketing: true,
      ...overrides,
    });

    // Batch 1: evento normal + replay duplicado + opt-out + consent=false + fallo parcial 503 + 400 permanente + inválido
    const { batch, messages } = createMockBatch([
      baseMessage(event1),
      baseMessage(event1), // Replay exacto -> debe deduplicarse 100%
      baseMessage(eventOptOut, { marketingOptOut: true }),
      baseMessage(eventConsentFalse, { consentMarketing: false }),
      baseMessage(eventRetry), // Meta 200, TikTok 503 -> retry(15s)
      baseMessage(eventPerm4xx), // 400 permanente -> DLQ log sin PII + ack()
      { analyticsEventId: "not-a-uuid", eventName: "Purchase", valueCents: -5, user: { email: "leak@eventos.now" } },
    ]);

    const batchRes = await handleCapiAttributionBatch(batch, TEST_ENV, {
      fetchImpl: mockFetch,
      dedupCache: createCapiDedupCache(100),
    });

    expect(batchRes.deliveredCount).toBe(1);
    expect(batchRes.deduplicatedCount).toBe(1);
    expect(batchRes.suppressedOptOutCount).toBe(2);
    expect(batchRes.retriedCount).toBe(1);
    expect(batchRes.permanentErrorCount).toBe(1);
    expect(batchRes.invalidCount).toBe(1);

    // Mensajes ack/retry exactos
    expect(messages[0]?.acked).toBe(true);
    expect(messages[1]?.acked).toBe(true);
    expect(messages[2]?.acked).toBe(true);
    expect(messages[3]?.acked).toBe(true);
    expect(messages[4]?.retried).toBe(true);
    expect(messages[4]?.retryDelaySeconds).toBe(CAPI_RETRY_DELAY_SECONDS);
    expect(messages[4]?.acked).toBe(false);
    expect(messages[5]?.acked).toBe(true);
    expect(messages[6]?.acked).toBe(true);

    // Verificar exactamente 1 llamada a Meta y 1 a TikTok para event1 (0 duplicados) y 0 para opt-outs
    const callsForEvent1 = outboundCalls.filter((c) => {
      const b = c.body as { data?: Array<{ event_id?: string }> } | null;
      return b?.data?.[0]?.event_id === event1;
    });
    expect(callsForEvent1).toHaveLength(2);
    expect(callsForEvent1[0]?.headers.get("Authorization")).toBe(
      `Bearer ${TEST_ENV.META_CAPI_ACCESS_TOKEN}`,
    );
    expect(callsForEvent1[1]?.headers.get("Access-Token")).toBe(
      TEST_ENV.TIKTOK_EVENTS_ACCESS_TOKEN,
    );

    const callsForOptOuts = outboundCalls.filter((c) => {
      const b = c.body as { data?: Array<{ event_id?: string }> } | null;
      const id = b?.data?.[0]?.event_id;
      return id === eventOptOut || id === eventConsentFalse;
    });
    expect(callsForOptOuts).toHaveLength(0);

    // Prueba de reintento parcial idempotente: Meta ya se entregó en intento 1 -> NO se reenvía; solo TikTok reintenta y triunfa!
    const sharedDedup = createCapiDedupCache(100);
    let partialAttempt = 0;
    const partialCalls: string[] = [];
    const partialEventId = generateUuidV7();
    const partialFetch: CapiFetchLike = async (input) => {
      const url = String(input);
      partialCalls.push(url);
      if (url.startsWith(TIKTOK_EVENTS_API_URL)) {
        partialAttempt += 1;
        if (partialAttempt === 1) {
          return new Response("Service Unavailable", { status: 503 });
        }
      }
      return Response.json({ events_received: 1, code: 0 }, { status: 200 });
    };

    const firstTry = await dispatchDualCapiConversion(baseMessage(partialEventId), TEST_ENV, {
      fetchImpl: partialFetch,
      dedupCache: sharedDedup,
    });
    expect(firstTry.status).toBe("partial_retry");
    expect(firstTry.shouldRetry).toBe(true);
    expect(firstTry.meta.status).toBe("delivered");
    expect(firstTry.tiktok.status).toBe("retryable_error");

    const secondTry = await dispatchDualCapiConversion(baseMessage(partialEventId), TEST_ENV, {
      fetchImpl: partialFetch,
      dedupCache: sharedDedup,
    });
    expect(secondTry.status).toBe("delivered");
    expect(secondTry.shouldRetry).toBe(false);
    expect(secondTry.meta.status).toBe("deduplicated"); // ¡Cero doble disparo a Meta!
    expect(secondTry.tiktok.status).toBe("delivered");
    expect(partialCalls.filter((u) => u.startsWith(META_CAPI_GRAPH_BASE_URL))).toHaveLength(1);
    expect(partialCalls.filter((u) => u.startsWith(TIKTOK_EVENTS_API_URL))).toHaveLength(2);

    // Verificar límite estricto LRU (maxEntries = 2 evicta la entrada más antigua)
    const idA = generateUuidV7();
    const idB = generateUuidV7();
    const idC = generateUuidV7();
    expect(dedupCache.claim("meta", "px1", idA)).toBe(true);
    dedupCache.markDelivered("meta", "px1", idA);
    expect(dedupCache.claim("meta", "px1", idB)).toBe(true);
    dedupCache.markDelivered("meta", "px1", idB);
    expect(dedupCache.hasDelivered("meta", "px1", idA)).toBe(true); // Refresca idA como MRU
    expect(dedupCache.claim("meta", "px1", idC)).toBe(true); // Evicta idB (LRU)
    expect(dedupCache.size()).toBe(2);
    expect(dedupCache.hasDelivered("meta", "px1", idA)).toBe(true);
    expect(dedupCache.hasDelivered("meta", "px1", idB)).toBe(false);
    dedupCache.clear();
    expect(dedupCache.size()).toBe(0);

    // Verificar que TODOS los payloads enviados y TODOS los logs emitidos contienen 0 PII y 0 tokens
    const sensitive: SensitivePiiSignals = {
      emails: ["Sofia.Garcia@Eventos.NOW", "leak@eventos.now"],
      phones: ["+52 55 1234 5678"],
      names: ["Sofía", "García"],
      secrets: [TEST_ENV.META_CAPI_ACCESS_TOKEN!, TEST_ENV.TIKTOK_EVENTS_ACCESS_TOKEN!],
    };
    for (const call of outboundCalls) {
      assertNoRawPiiInPayload(call.body, sensitive);
      assertNoRawPiiInPayload(call.url, sensitive);
    }
    const allLoggedLines = [
      ...infoSpy.mock.calls.map((args) => String(args[0])),
      ...warnSpy.mock.calls.map((args) => String(args[0])),
    ];
    expect(allLoggedLines.length).toBeGreaterThan(0);
    for (const line of allLoggedLines) {
      assertNoRawPiiInPayload(line, sensitive);
      assertNoRawPiiInPayload(JSON.parse(line), sensitive);
    }

    // Verificar clientes directos sendMetaCapiEvent y sendTikTokEvent manejan timeouts como retryable
    const timeoutFetch: CapiFetchLike = async () => {
      const err = new Error("Request aborted by timeout");
      err.name = "TimeoutError";
      throw err;
    };
    const metaTimeout = await sendMetaCapiEvent(
      {
        analyticsEventId: generateUuidV7(),
        eventName: "ViewContent",
        eventTimeSec: 1_765_377_600,
        valueCents: cents(50_000n),
        user: { email: "sofia.garcia@eventos.now" },
      },
      { pixelId: "123456789012345", accessToken: "meta_tok", fetchImpl: timeoutFetch },
    );
    expect(metaTimeout.ok).toBe(false);
    expect(metaTimeout.retryable).toBe(true);
    expect(metaTimeout.errorCode).toBe("META_TIMEOUT");

    const tiktokTimeout = await sendTikTokEvent(
      {
        analyticsEventId: generateUuidV7(),
        event: "ViewContent",
        eventTimeSec: 1_765_377_600,
        valueCents: cents(50_000n),
        user: { email: "sofia.garcia@eventos.now" },
      },
      { pixelId: "C123456789ABCDEF", accessToken: "tt_tok", fetchImpl: timeoutFetch },
    );
    expect(tiktokTimeout.ok).toBe(false);
    expect(tiktokTimeout.retryable).toBe(true);
    expect(tiktokTimeout.errorCode).toBe("TIKTOK_TIMEOUT");

    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });
});

describe("apps/workflows-worker/src/capi - F2-004 Brave Shields blocked Pixel -> CAPI server delivery proof", () => {
  it("delivers 100% of Purchase conversion via first-party server CAPI when Brave Shields blocks fbevents.js and ttq", async () => {
    const analyticsEventId = generateUuidV7();
    const orderId = generateUuidV7();
    const eventId = generateUuidV7();

    // 1. Simular señal first-party recibida por el backend tras bloqueo de scripts externos en Brave Shields
    //    (el navegador NO pudo cargar `window.fbq` ni `window.ttq`, pero envió la señal first-party con `analyticsEventId` UUIDv7)
    const firstPartyBlockedPixelSignal: CapiAttributionMessage = {
      analyticsEventId,
      eventName: "Purchase",
      eventTimeSec: 1_765_381_200,
      eventSourceUrl: "https://eventos.now/e/nocturna-fest-cdmx?fbclid=BraveClick001&ttclid=BraveTT001",
      orderId,
      eventId,
      currency: "MXN",
      valueCents: cents(107_192n), // $1,071.92 MXN (SPEI)
      contentIds: [eventId],
      contentName: "Nocturna Fest CDMX — SPEI",
      items: [{ id: "rel-spei-01", name: "Acceso General Fase 2", quantity: 1, unitPriceCents: cents(100_000n) }],
      user: {
        email: "Sofia.Garcia@Eventos.NOW",
        phone: "+52 55 1234 5678",
        firstName: "Sofía",
        lastName: "García",
        city: "CDMX",
        externalId: "USER-001",
        clientIpAddress: "201.141.22.10",
        clientUserAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Brave/1.73",
        fbc: "fb.1.1765381190000.BraveClick001",
        fbp: "fb.1.1765381180000.5566778899",
        ttclid: "BraveTT001",
        ttp: "ttp-brave-firstparty-01",
      },
      consentMarketing: true,
    };

    const deliveredMeta: MetaCapiRequestBody[] = [];
    const deliveredTikTok: TikTokEventsRequestBody[] = [];

    const mockFetch: CapiFetchLike = async (input, init) => {
      const url = String(input);
      const parsed = JSON.parse(String(init?.body)) as unknown;
      if (url.startsWith(META_CAPI_GRAPH_BASE_URL)) {
        deliveredMeta.push(parsed as MetaCapiRequestBody);
        return Response.json({ events_received: 1, fbtrace_id: "brave-meta-ok" }, { status: 200 });
      }
      if (url === TIKTOK_EVENTS_API_URL) {
        deliveredTikTok.push(parsed as TikTokEventsRequestBody);
        return Response.json({ code: 0, message: "OK", request_id: "brave-tt-ok" }, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const { batch, messages } = createMockBatch([firstPartyBlockedPixelSignal]);
    const result = await handleCapiAttributionBatch(batch, TEST_ENV, {
      fetchImpl: mockFetch,
      dedupCache: createCapiDedupCache(32),
    });

    // 2. Prueba: conversión entregada 100% server-side a ambos destinos con el MISMO analyticsEventId y 0 PII crudo
    expect(result.deliveredCount).toBe(1);
    expect(result.retriedCount).toBe(0);
    expect(messages[0]?.acked).toBe(true);

    expect(deliveredMeta).toHaveLength(1);
    expect(deliveredTikTok).toHaveLength(1);

    const metaEv = deliveredMeta[0]!.data[0]!;
    const ttEv = deliveredTikTok[0]!.data[0]!;

    expect(metaEv.event_id).toBe(analyticsEventId);
    expect(ttEv.event_id).toBe(analyticsEventId);
    expect(metaEv.event_name).toBe("Purchase");
    expect(ttEv.event).toBe("CompletePayment");
    expect(metaEv.custom_data.value).toBe(1071.92);
    expect(ttEv.properties.value).toBe(1071.92);
    expect(metaEv.user_data.em).toEqual([EXPECTED_SHA256.email]);
    expect(metaEv.user_data.ph).toEqual([EXPECTED_SHA256.phone]);
    expect(ttEv.user.email).toBe(EXPECTED_SHA256.email);
    expect(ttEv.user.phone).toBe(EXPECTED_SHA256.phone);

    const sensitive: SensitivePiiSignals = {
      emails: ["Sofia.Garcia@Eventos.NOW"],
      phones: ["+52 55 1234 5678"],
      names: ["Sofía", "García"],
      secrets: [TEST_ENV.META_CAPI_ACCESS_TOKEN!, TEST_ENV.TIKTOK_EVENTS_ACCESS_TOKEN!],
    };
    assertNoRawPiiInPayload(deliveredMeta[0], sensitive);
    assertNoRawPiiInPayload(deliveredTikTok[0], sensitive);
  });
});
