import { generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import {
  MEILISEARCH_INDEX_SETTINGS,
  MEILISEARCH_MX_SYNONYMS,
  handleSearchIndexBatch,
  syncMeilisearchIndexSettings,
  type FetchLike,
  type SearchIndexDocument,
  type SearchIndexMessage,
} from "./search";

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
    id: `msg-${index}`,
    timestamp: new Date("2026-12-10T00:00:00Z"),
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
    queue: "search-index-queue",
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

function buildSampleDoc(
  id: string,
  overrides: Partial<SearchIndexDocument> = {},
): SearchIndexDocument {
  return {
    id,
    slug: "nocturna-fest-cdmx",
    title: "Nocturna Fest CDMX",
    startsAt: "2027-01-23T15:00:00-06:00",
    endsAt: "2027-01-24T04:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Sáb 23 Ene · 3:00 PM",
    venue: {
      name: "Parque Bicentenario",
      addressLine: "Av. 5 de Mayo 290",
      cityLabel: "Ciudad de México",
      stateLabel: "CDMX",
      postalCode: "11210",
      countryCode: "MX",
    },
    citySlug: "cdmx",
    cityLabel: "CDMX",
    categorySlug: "festivales",
    categoryLabel: "Festivales",
    windowSlug: "este-mes",
    organizer: {
      id: generateUuidV7(),
      slug: "distrito-vivo",
      name: "Distrito Vivo",
      trustTier: 3,
    },
    status: "published",
    trending: true,
    trendingScore: 95,
    imageSrc: "/posters/trending-forosol.webp",
    imageAlt: "Escenario en Ciudad de México",
    accentColor: "#3b82f6",
    currency: "MXN",
    minPriceCents: 145_000,
    keywords: ["festival", "cdmx", "electronica"],
    ...overrides,
  };
}

describe("apps/workflows-worker/src/consumers/search - F1-002 Meilisearch Queue Consumer", () => {
  it("deduplicates revisions idempotently, removes cancelled/unlisted events, and syncs MX synonyms", async () => {
    const eventA = generateUuidV7();
    const eventB = generateUuidV7();
    const eventC = generateUuidV7();

    const payloadMessages: readonly (SearchIndexMessage | Record<string, unknown>)[] = [
      { action: "sync_settings", idempotencyKey: "settings-v1" },
      { action: "sync_settings", idempotencyKey: "settings-v1" },
      // Revisión vieja y revisión nueva del mismo evento A -> solo debe indexarse rev 2
      {
        action: "upsert",
        eventId: eventA,
        revision: 2,
        updatedAt: "2026-12-10T01:02:00Z",
        document: buildSampleDoc(eventA, { title: "Nocturna Fest Rev 2" }),
      },
      {
        action: "upsert",
        eventId: eventA,
        revision: 1,
        updatedAt: "2026-12-10T01:00:00Z",
        document: buildSampleDoc(eventA, { title: "Nocturna Fest Rev 1 (stale)" }),
      },
      // Evento B publicado y luego cancelado en el mismo batch -> debe ir a delete-batch (ADR-008 Guardrail #1)
      {
        action: "upsert",
        eventId: eventB,
        revision: 1,
        updatedAt: "2026-12-10T01:00:00Z",
        document: buildSampleDoc(eventB, { status: "published" }),
      },
      {
        action: "upsert",
        eventId: eventB,
        revision: 2,
        updatedAt: "2026-12-10T01:05:00Z",
        document: buildSampleDoc(eventB, { status: "cancelled" }),
      },
      // Borrado explícito de evento C
      {
        action: "delete",
        eventId: eventC,
        revision: 1,
        reason: "deleted",
      },
      // Poison-pill malformado -> ack inmediato sin reintentos infinitos
      { action: "upsert", eventId: "not-a-uuid", revision: 0 },
    ];

    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      return Response.json({ taskUid: calls.length, status: "enqueued" }, { status: 202 });
    };

    const { batch, messages } = createMockBatch(payloadMessages);
    const result = await handleSearchIndexBatch(
      batch,
      {
        ENVIRONMENT: "development",
        MEILISEARCH_URL: "https://meili.internal.eventos.now",
        MEILISEARCH_API_KEY: "admin_key_test",
        MEILISEARCH_INDEX: "eventos_public_v1",
      },
      { fetchImpl: mockFetch },
    );

    expect(result.settingsSynced).toBe(true);
    expect(result.upsertedIds).toEqual([eventA]);
    expect(result.deletedIds).toEqual([eventB, eventC]);
    expect(result.deduplicatedCount).toBe(3);
    expect(result.invalidCount).toBe(1);
    expect(result.retriedCount).toBe(0);
    expect(result.skippedUnconfigured).toBe(false);
    expect(messages.every((m) => m.acked && !m.retried)).toBe(true);

    expect(calls).toHaveLength(3);
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.url).toBe("https://meili.internal.eventos.now/indexes/eventos_public_v1/settings");
    expect(calls[0]?.body).toEqual(MEILISEARCH_INDEX_SETTINGS);

    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.url).toBe(
      "https://meili.internal.eventos.now/indexes/eventos_public_v1/documents?primaryKey=id",
    );
    expect(calls[1]?.body).toMatchObject([{ id: eventA, title: "Nocturna Fest Rev 2" }]);

    expect(calls[2]?.method).toBe("POST");
    expect(calls[2]?.url).toBe(
      "https://meili.internal.eventos.now/indexes/eventos_public_v1/documents/delete-batch",
    );
    expect(calls[2]?.body).toEqual([eventB, eventC]);
  });

  it("retries messages cleanly when Meilisearch returns 503 or times out, and configures MX synonyms helper", async () => {
    const eventId = generateUuidV7();
    const { batch, messages } = createMockBatch([
      {
        action: "upsert",
        eventId,
        revision: 1,
        updatedAt: "2026-12-10T02:00:00Z",
        document: buildSampleDoc(eventId),
      },
    ]);

    const failingFetch: FetchLike = async () =>
      new Response("Service Unavailable", { status: 503 });

    const res = await handleSearchIndexBatch(
      batch,
      {
        ENVIRONMENT: "development",
        MEILISEARCH_URL: "https://meili.internal.eventos.now",
      },
      { fetchImpl: failingFetch },
    );

    expect(res.upsertedIds).toEqual([]);
    expect(res.retriedCount).toBe(1);
    expect(messages[0]?.retried).toBe(true);
    expect(messages[0]?.retryDelaySeconds).toBe(15);
    expect(messages[0]?.acked).toBe(false);

    // Verificar helper directo de configuración de sinónimos MX
    let syncedPayload: unknown;
    await syncMeilisearchIndexSettings(
      { baseUrl: "https://meili.internal.eventos.now", apiKey: "k" },
      async (_url, init) => {
        syncedPayload = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        return Response.json({ taskUid: 99 }, { status: 202 });
      },
    );
    expect(syncedPayload).toEqual(MEILISEARCH_INDEX_SETTINGS);
    expect(MEILISEARCH_MX_SYNONYMS.cdmx).toContain("df");
    expect(MEILISEARCH_MX_SYNONYMS.mty).toContain("monterrey");
    expect(MEILISEARCH_MX_SYNONYMS.gdl).toContain("guadalajara");
    expect(MEILISEARCH_MX_SYNONYMS.qro).toContain("queretaro");
    expect(MEILISEARCH_MX_SYNONYMS.slp).toContain("san luis potosi");
    expect(MEILISEARCH_MX_SYNONYMS["cd juarez"]).toContain("ciudad juarez");
  });

  it("acks cleanly without retry loops when MEILISEARCH_URL is not configured and prefers delete over upsert on equal revision", async () => {
    const eventId = generateUuidV7();
    const { batch: unconfiguredBatch, messages: unconfiguredMessages } = createMockBatch([
      {
        action: "upsert",
        eventId,
        revision: 1,
        updatedAt: "2026-12-10T03:00:00Z",
        document: buildSampleDoc(eventId),
      },
    ]);

    const skippedRes = await handleSearchIndexBatch(unconfiguredBatch, { ENVIRONMENT: "development" });
    expect(skippedRes.skippedUnconfigured).toBe(true);
    expect(skippedRes.retriedCount).toBe(0);
    expect(unconfiguredMessages[0]?.acked).toBe(true);

    // En producción sin MEILISEARCH_URL NO se descartan mensajes: se reintentan con delaySeconds=60
    const { batch: prodUnconfBatch, messages: prodUnconfMsgs } = createMockBatch([
      {
        action: "upsert",
        eventId,
        revision: 2,
        updatedAt: "2026-12-10T03:00:30Z",
        document: buildSampleDoc(eventId),
      },
    ]);
    const prodSkippedRes = await handleSearchIndexBatch(prodUnconfBatch, { ENVIRONMENT: "production" });
    expect(prodSkippedRes.skippedUnconfigured).toBe(true);
    expect(prodSkippedRes.retriedCount).toBe(1);
    expect(prodUnconfMsgs[0]?.acked).toBe(false);
    expect(prodUnconfMsgs[0]?.retried).toBe(true);
    expect(prodUnconfMsgs[0]?.retryDelaySeconds).toBe(60);

    // A igual revision (rev=3), un delete explícito prevalece sobre upsert
    const deletedIdsCaptured: string[] = [];
    const { batch: tieBatch, messages: tieMessages } = createMockBatch([
      {
        action: "upsert",
        eventId,
        revision: 3,
        updatedAt: "2026-12-10T03:01:00Z",
        document: buildSampleDoc(eventId),
      },
      {
        action: "delete",
        eventId,
        revision: 3,
        reason: "cancelled",
      },
    ]);

    const tieRes = await handleSearchIndexBatch(
      tieBatch,
      { ENVIRONMENT: "development", MEILISEARCH_URL: "https://meili.internal.eventos.now" },
      {
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/delete-batch") && typeof init?.body === "string") {
            const ids = JSON.parse(init.body) as string[];
            deletedIdsCaptured.push(...ids);
          }
          return Response.json({ taskUid: 1 }, { status: 202 });
        },
      },
    );

    expect(tieRes.upsertedIds).toEqual([]);
    expect(tieRes.deletedIds).toEqual([eventId]);
    expect(deletedIdsCaptured).toEqual([eventId]);
    expect(tieRes.deduplicatedCount).toBe(1);
    expect(tieMessages.every((m) => m.acked)).toBe(true);
  });
});
