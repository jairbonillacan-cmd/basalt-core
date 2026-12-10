/**
 * F2-005 (🔴 Tier Rojo) — Suite workerd `@rf07-transfer-resale` para el consumidor FIFO
 * `waitlist-queue` (`apps/workflows-worker/src/consumers/waitlist.ts`).
 */

import { generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it, vi } from "vitest";
import type {
  CloudflareEmailSendPayload,
  CloudflareEmailSender,
  FulfillmentFetchLike,
} from "../workflows/order-fulfillment";
import {
  createWaitlistDeduplicationStore,
  handleWaitlistQueueBatch,
  type WaitlistBatchResult,
  type WaitlistConsumerDeps,
  type WaitlistConsumerEnv,
  type WaitlistDeduplicationStore,
  type WaitlistDispatchedRecord,
  type WaitlistQueueMessage,
} from "./waitlist";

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
    id: `wl-msg-${index}`,
    timestamp: new Date("2026-12-10T18:00:00.000Z"),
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

function createMockWaitlistBatch(bodies: readonly unknown[]): {
  readonly batch: MessageBatch<unknown>;
  readonly messages: readonly MockQueueMessage[];
} {
  const messages = bodies.map((body, idx) => createMockMessage(body, idx));
  const batch: MessageBatch<unknown> = {
    queue: "waitlist-queue",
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

function buildValidWaitlistMessage(
  overrides: Partial<WaitlistQueueMessage> = {},
): WaitlistQueueMessage {
  const entryId = overrides.entryId ?? generateUuidV7();
  return {
    claimId: generateUuidV7(),
    entryId,
    eventId: generateUuidV7(),
    releaseId: generateUuidV7(),
    eventTitle: "Solaris Sessions · Vinícola El Marqués",
    email: "fan.waitlist@example.com",
    fullName: "Camila Mendoza",
    qty: 2,
    fifoPosition: 1,
    joinedAtMs: Date.parse("2026-12-10T17:00:00.000Z"),
    claimUrl: `https://eventos.now/e/solaris-sessions/waitlist/claim?token=wlc1.${entryId}.SecretTokenValue1234567890abcdef123456`,
    claimExpiresAtIso: "2026-12-10T18:30:00.000Z",
    ...overrides,
  };
}

describe("@rf07-transfer-resale - waitlist-queue FIFO Consumer (workerd)", () => {
  it("@rf07-transfer-resale FIFO waitlist batch notify test: dispatches strictly in FIFO order (1st, 2nd, 3rd), escapes HTML, and deduplicates replays by claimId", async () => {
    const nowMs = Date.parse("2026-12-10T18:05:00.000Z");
    const eventId = generateUuidV7();
    const releaseId = generateUuidV7();

    const msgPos1 = buildValidWaitlistMessage({
      eventId,
      releaseId,
      fifoPosition: 1,
      joinedAtMs: nowMs - 30_000,
      email: "primero.fifo@example.com",
      fullName: "Ana <script>alert(1)</script>",
      qty: 2,
    });
    const msgPos2 = buildValidWaitlistMessage({
      eventId,
      releaseId,
      fifoPosition: 2,
      joinedAtMs: nowMs - 20_000,
      email: "segundo.fifo@example.com",
      fullName: "Beto Segundo",
      qty: 1,
    });
    const msgPos3 = buildValidWaitlistMessage({
      eventId,
      releaseId,
      fifoPosition: 3,
      joinedAtMs: nowMs - 10_000,
      email: "tercero.fifo@example.com",
      fullName: "Clara Tercera",
      qty: 4,
    });

    const sentPayloads: CloudflareEmailSendPayload[] = [];
    const cfEmailSender: CloudflareEmailSender = {
      async send(payload) {
        sentPayloads.push(payload);
        return { messageId: `cf-msg-${sentPayloads.length}` };
      },
    };

    const dedup: WaitlistDeduplicationStore = createWaitlistDeduplicationStore(64);
    const env: WaitlistConsumerEnv = {
      ENVIRONMENT: "production",
      EMAIL_FROM: "tickets@eventos.now",
    };
    const deps: WaitlistConsumerDeps = {
      deduplicationStore: dedup,
      cfEmailSender,
      now: () => nowMs,
    };

    // Entregar DESORDENADO [3º, 1º, 2º] + duplicado de 1º -> debe enviarse estrictamente 1º -> 2º -> 3º sin duplicado
    const { batch, messages } = createMockWaitlistBatch([
      msgPos3,
      msgPos1,
      { ...msgPos1 },
      msgPos2,
    ]);
    const res: WaitlistBatchResult = await handleWaitlistQueueBatch(batch, env, deps);

    expect(res.dispatched).toHaveLength(3);
    const dispatchedPositions = res.dispatched.map((d: WaitlistDispatchedRecord) => d.fifoPosition);
    expect(dispatchedPositions).toEqual([1, 2, 3]);
    expect(res.dispatched.map((d) => d.claimId)).toEqual([
      msgPos1.claimId,
      msgPos2.claimId,
      msgPos3.claimId,
    ]);
    expect(res.deduplicatedCount).toBe(1);
    expect(res.expiredCount).toBe(0);
    expect(res.invalidCount).toBe(0);
    expect(res.retriedCount).toBe(0);
    expect(messages.every((m) => m.acked && !m.retried)).toBe(true);

    // Verificar orden real de envío al proveedor CF Email + escape XSS HTML
    expect(sentPayloads.map((p) => p.to)).toEqual([
      "primero.fifo@example.com",
      "segundo.fifo@example.com",
      "tercero.fifo@example.com",
    ]);
    expect(sentPayloads[0]?.html).not.toContain("<script>");
    expect(sentPayloads[0]?.html).toContain("&lt;script&gt;");
    expect(sentPayloads[0]?.headers?.["Idempotency-Key"]).toBe(`waitlist-claim-${msgPos1.claimId}`);

    // Replay en un batch posterior -> dedup impide doble correo
    const { batch: replayBatch, messages: replayMsgs } = createMockWaitlistBatch([msgPos2]);
    const replayRes = await handleWaitlistQueueBatch(replayBatch, env, deps);
    expect(replayRes.dispatched).toHaveLength(0);
    expect(replayRes.deduplicatedCount).toBe(1);
    expect(replayMsgs[0]?.acked).toBe(true);
    expect(sentPayloads).toHaveLength(3);
  });

  it("@rf07-transfer-resale skips expired claim links cleanly with ack() and sends zero emails", async () => {
    const nowMs = Date.parse("2026-12-10T18:35:00.000Z");
    const expiredMsg = buildValidWaitlistMessage({
      claimExpiresAtIso: "2026-12-10T18:30:00.000Z", // vencido hace 5 min
    });

    let sendCalls = 0;
    const cfEmailSender: CloudflareEmailSender = {
      async send() {
        sendCalls += 1;
        return { messageId: "never" };
      },
    };

    const { batch, messages } = createMockWaitlistBatch([expiredMsg]);
    const res = await handleWaitlistQueueBatch(
      batch,
      { ENVIRONMENT: "production" },
      {
        deduplicationStore: createWaitlistDeduplicationStore(),
        cfEmailSender,
        now: () => nowMs,
      },
    );

    expect(res.expiredCount).toBe(1);
    expect(res.dispatched).toHaveLength(0);
    expect(res.retriedCount).toBe(0);
    expect(sendCalls).toBe(0);
    expect(messages[0]?.acked).toBe(true);
    expect(messages[0]?.retried).toBe(false);
  });

  it("@rf07-transfer-resale fails over from CF Email Service to Resend, and retries with 15s delay on 503/429/timeout releasing dedup lock", async () => {
    const nowMs = Date.parse("2026-12-10T18:05:00.000Z");
    const msgFailover = buildValidWaitlistMessage({ fifoPosition: 1 });
    const msgTransient503 = buildValidWaitlistMessage({ fifoPosition: 2 });
    const msgTransient429 = buildValidWaitlistMessage({ fifoPosition: 3 });
    const msgTransientTimeout = buildValidWaitlistMessage({ fifoPosition: 4 });

    const cfFailing: CloudflareEmailSender = {
      async send() {
        throw new Error("Cloudflare Email Service HTTP 503 Service Unavailable");
      },
    };

    let transient503Attempts = 0;
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    const fetchMock: FulfillmentFetchLike = async (_url, init) => {
      seenSignals.push(init?.signal);
      const idemKey =
        init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)
          ? init.headers["Idempotency-Key"]
          : undefined;

      if (idemKey === `waitlist-claim-${msgFailover.claimId}`) {
        return Response.json({ id: "re_waitlist_ok_001" }, { status: 200 });
      }
      if (idemKey === `waitlist-claim-${msgTransient503.claimId}`) {
        transient503Attempts += 1;
        if (transient503Attempts === 1) {
          return Response.json({ message: "upstream unavailable" }, { status: 503 });
        }
        return Response.json({ id: "re_waitlist_recovered_002" }, { status: 200 });
      }
      if (idemKey === `waitlist-claim-${msgTransient429.claimId}`) {
        return Response.json({ message: "rate limited" }, { status: 429 });
      }
      const timeoutErr = new Error("The operation was aborted due to timeout");
      timeoutErr.name = "TimeoutError";
      throw timeoutErr;
    };

    const dedup = createWaitlistDeduplicationStore();
    const env: WaitlistConsumerEnv = {
      ENVIRONMENT: "production",
      RESEND_API_KEY: "test_resend_placeholder_key",
    };

    const { batch, messages } = createMockWaitlistBatch([
      msgFailover,
      msgTransient503,
      msgTransient429,
      msgTransientTimeout,
    ]);
    const res = await handleWaitlistQueueBatch(batch, env, {
      deduplicationStore: dedup,
      cfEmailSender: cfFailing,
      fetchImpl: fetchMock,
      now: () => nowMs,
      timeoutMs: 8_000,
    });

    expect(res.dispatched).toHaveLength(1);
    expect(res.dispatched[0]?.claimId).toBe(msgFailover.claimId);
    expect(res.dispatched[0]?.providerUsed).toBe("resend_fallback");
    expect(res.dispatched[0]?.failoverReason).toBe("cf_email_http_503");
    expect(res.dispatched[0]?.messageId).toBe("re_waitlist_ok_001");
    expect(res.retriedCount).toBe(3);

    expect(messages[0]?.acked).toBe(true);
    expect(messages[1]?.retried).toBe(true);
    expect(messages[1]?.retryDelaySeconds).toBe(15);
    expect(messages[2]?.retried).toBe(true);
    expect(messages[2]?.retryDelaySeconds).toBe(15);
    expect(messages[3]?.retried).toBe(true);
    expect(messages[3]?.retryDelaySeconds).toBe(15);
    // AbortSignal.timeout(8_000) estuvo presente en cada llamada HTTP a Resend
    expect(seenSignals.every((sig) => sig instanceof AbortSignal)).toBe(true);

    // El lock de dedup se liberó en el error 503, por lo que el retry posterior SÍ entrega
    expect(dedup.has(msgTransient503.claimId)).toBe(false);
    const { batch: retryBatch, messages: retryMsgs } = createMockWaitlistBatch([msgTransient503]);
    const retryRes = await handleWaitlistQueueBatch(retryBatch, env, {
      deduplicationStore: dedup,
      cfEmailSender: cfFailing,
      fetchImpl: fetchMock,
      now: () => nowMs,
    });
    expect(retryRes.dispatched).toHaveLength(1);
    expect(retryRes.dispatched[0]?.messageId).toBe("re_waitlist_recovered_002");
    expect(retryMsgs[0]?.acked).toBe(true);
  });

  it("@rf07-transfer-resale acks 4xx permanent failures and malformed/phishing payloads without retry and logs zero PII or claim tokens", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const nowMs = Date.parse("2026-12-10T18:05:00.000Z");
      const validFor422 = buildValidWaitlistMessage({
        email: "secreto.422@example.com",
        fullName: "Nombre Privado 422",
      });
      const phishingMsg = buildValidWaitlistMessage({
        email: "phishing.target@example.com",
        claimUrl: "https://evil-phish.example/waitlist/claim?token=wlc1.leak.SuperSecretToken999",
      });

      const invalidPayloads: readonly unknown[] = [
        null,
        "poison-string",
        { ...buildValidWaitlistMessage(), claimId: "not-a-uuid", email: "bad.uuid@example.com" },
        { ...buildValidWaitlistMessage(), qty: 7, email: "bad.qty@example.com" },
        phishingMsg,
        validFor422,
      ];

      const fetch422: FulfillmentFetchLike = async () =>
        Response.json({ message: "validation error for secreto.422@example.com" }, { status: 422 });

      const { batch, messages } = createMockWaitlistBatch(invalidPayloads);
      const res = await handleWaitlistQueueBatch(
        batch,
        { ENVIRONMENT: "production", RESEND_API_KEY: "test_resend_placeholder_key" },
        {
          deduplicationStore: createWaitlistDeduplicationStore(),
          fetchImpl: fetch422,
          now: () => nowMs,
        },
      );

      expect(res.invalidCount).toBe(5);
      expect(res.permanentFailureCount).toBe(1);
      expect(res.retriedCount).toBe(0);
      expect(res.dispatched).toHaveLength(0);
      expect(messages.every((m) => m.acked && !m.retried)).toBe(true);

      // Cero PII y cero tokens/URLs en todos los logs estructurados
      const allLogs = [...infoSpy.mock.calls, ...warnSpy.mock.calls]
        .map((args) => args.map(String).join(" "))
        .join("\n");
      expect(allLogs).not.toContain("secreto.422@example.com");
      expect(allLogs).not.toContain("Nombre Privado 422");
      expect(allLogs).not.toContain("phishing.target@example.com");
      expect(allLogs).not.toContain("bad.uuid@example.com");
      expect(allLogs).not.toContain("bad.qty@example.com");
      expect(allLogs).not.toContain("wlc1.");
      expect(allLogs).not.toContain("SuperSecretToken999");
      expect(allLogs).not.toContain("SecretTokenValue");
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
