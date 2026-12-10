/**
 * F2-002 (🔴 Tier Rojo) — Pruebas en `workerd` real (`@cloudflare/vitest-pool-workers`):
 * 1. Simulación 10,000 sesiones concurrentes en drop sobre 64 `FanOutShardDO`s + Fair Lottery CSPRNG
 *    + FIFO post-drop + admisión atómica exacta (capacidad = 500, 0 oversell, unicast `sendToClient`).
 * 2. Pruebas criptográficas `QueuePassToken` HMAC-SHA256 (`10m` = 600s TTL):
 *    válido 200, expirado >10m -> 403, tamper 1 bit -> 403, eventId cruzado -> 403,
 *    sessionId robado -> 403, replay `jti` -> 403, secreto <32B / ausente -> fail-closed.
 */

import { env } from "cloudflare:test";
import {
  decodeBase64UrlStrict,
  encodeBase64Url,
  generateUuidV7,
} from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import {
  InMemoryQueuePassReplayStore,
  MAX_WAITING_ROOM_ENTRIES,
  QUEUE_PASS_MIN_SECRET_BYTES,
  QUEUE_PASS_TTL_MS,
  QUEUE_PASS_TTL_SECONDS,
  WAITING_ROOM_SHARD_COUNT,
  WaitingRoomController,
  WaitingRoomService,
  computeSessionIdHash,
  createFanOutShardTransport,
  createQueuePassErrorResponse,
  fairLotteryShuffle,
  getWaitingRoomShardName,
  isValidWaitingRoomSessionId,
  issueQueuePassToken,
  resolveWaitingRoomShard,
  timingSafeEqualBytes,
  validateQueuePassSecret,
  verifyQueuePassToken,
  type AdmittedSessionRecord,
  type QueuePassErrorCode,
  type QueuePassPayload,
  type WaitingRoomEntry,
  type WaitingRoomMetrics,
} from "./waiting-room";

const TEST_HMAC_SECRET = "eventos-now-f2-002-test-hmac-secret-key-at-least-32-bytes-ok";
const OTHER_HMAC_SECRET = "eventos-now-f2-002-alternate-hmac-secret-key-32-bytes-valid";

function waitForWsMessage(ws: WebSocket, timeoutMs = 2_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error("Timeout waiting for WebSocket message"));
    }, timeoutMs);
    const onMessage = (ev: MessageEvent) => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      resolve(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    ws.addEventListener("message", onMessage);
  });
}

function expectNoWsMessage(ws: WebSocket, durationMs = 120): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMessage = (ev: MessageEvent) => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      reject(new Error(`Unexpected WebSocket frame received by unadmitted client: ${String(ev.data)}`));
    };
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      resolve();
    }, durationMs);
    ws.addEventListener("message", onMessage);
  });
}

async function openShardWebSocket(
  eventId: string,
  shard: number,
  clientId: string,
): Promise<WebSocket> {
  const shardStub = env.FANOUT_SHARD.getByName(getWaitingRoomShardName(eventId, shard));
  const res = await shardStub.fetch(
    new Request(
      `https://rt.eventos.now/ws?channel=waiting_room&eventId=${eventId}&shard=${shard}&clientId=${encodeURIComponent(clientId)}`,
      { headers: { Upgrade: "websocket" } },
    ),
  );
  expect(res.status).toBe(101);
  const clientWs = res.webSocket;
  expect(clientWs).not.toBeNull();
  clientWs!.accept();
  const hello = await waitForWsMessage(clientWs!);
  expect(hello.t).toBe("hello");
  expect(hello.shard).toBe(shard);
  return clientWs!;
}

describe("apps/realtime-engine - F2-002 Distributed Waiting Room (64 FanOutShardDOs + Fair Lottery + HMAC QueuePass)", () => {
  it("1. 10k concurrent drop -> exact capacity (500), 0 oversell, 64-shard routing, Fair Lottery CSPRNG + FIFO, unicast sendToClient", async () => {
    const eventId = generateUuidV7();
    const dropOpenAtMs = 1_765_100_000_000;
    const preDropCount = 7_000;
    const postDropCount = 3_000;
    const totalUsers = preDropCount + postDropCount;
    const capacity = 500;

    expect(WAITING_ROOM_SHARD_COUNT).toBe(64);
    expect(QUEUE_PASS_TTL_SECONDS).toBe(600);
    expect(QUEUE_PASS_TTL_MS).toBe(600_000);
    expect(QUEUE_PASS_MIN_SECRET_BYTES).toBe(32);
    expect(MAX_WAITING_ROOM_ENTRIES).toBeGreaterThanOrEqual(50_000);

    const controller = new WaitingRoomController({
      eventId,
      dropOpenAtMs,
      totalCapacity: capacity,
      shardCount: WAITING_ROOM_SHARD_COUNT,
    });

    // 1. Ingreso de 7,000 participantes pre-drop (antes de dropOpenAtMs)
    const preDropIds: string[] = [];
    for (let i = 0; i < preDropCount; i += 1) {
      const sessionId = `pre-fan-${i}`;
      preDropIds.push(sessionId);
      const joined = controller.join(sessionId, dropOpenAtMs - 30_000 + (i % 1_000));
      expect(joined.ok).toBe(true);
      if (joined.ok) {
        expect(joined.duplicate).toBe(false);
        expect(joined.phase).toBe("pre_drop");
        expect(joined.rank).toBeNull();
        expect(joined.shard).toBeGreaterThanOrEqual(0);
        expect(joined.shard).toBeLessThan(WAITING_ROOM_SHARD_COUNT);
        expect(joined.queueState.dropLive).toBe(false);
      }
    }

    // Idempotencia estricta: re-ingresar 200 usuarios NO crea boletos dobles ni altera totalEnqueued
    for (let i = 0; i < 200; i += 1) {
      const dup = controller.join(`pre-fan-${i}`, dropOpenAtMs - 1_000);
      expect(dup.ok).toBe(true);
      if (dup.ok) {
        expect(dup.duplicate).toBe(true);
        expect(dup.shard).toBe(resolveWaitingRoomShard(eventId, `pre-fan-${i}`));
      }
    }

    // Antes de abrir el drop: la admisión y el cierre temprano fallan cerrado
    expect(controller.finalizePreDropLottery(dropOpenAtMs - 1)).toEqual({
      ok: false,
      lotteryCount: 0,
    });
    const earlyAdmit = await controller.admitNextBatch({
      maxAdmit: 100,
      nowMs: dropOpenAtMs - 1,
      secret: TEST_HMAC_SECRET,
      environment: "production",
    });
    expect(earlyAdmit).toEqual({
      ok: false,
      code: "DROP_NOT_OPEN",
      reason: "drop_window_not_open",
    });

    // 2. Apertura exacta del drop: Fair Lottery CSPRNG + 3,000 ingresos post-drop en FIFO estricto
    const lotterySummary = controller.finalizePreDropLottery(dropOpenAtMs);
    expect(lotterySummary).toEqual({ ok: true, lotteryCount: preDropCount });
    // Idempotencia de finalizePreDropLottery: llamar de nuevo NO re-baraja los ranks
    const firstPreEntryBefore = controller.getEntry("pre-fan-0");
    expect(controller.finalizePreDropLottery(dropOpenAtMs + 5)).toEqual({
      ok: true,
      lotteryCount: preDropCount,
    });
    expect(controller.getEntry("pre-fan-0")?.rank).toBe(firstPreEntryBefore?.rank);

    const postDropIds: string[] = [];
    for (let i = 0; i < postDropCount; i += 1) {
      const sessionId = `post-fan-${i}`;
      postDropIds.push(sessionId);
      const joined = controller.join(sessionId, dropOpenAtMs + 100 + i);
      expect(joined.ok).toBe(true);
      if (joined.ok) {
        expect(joined.duplicate).toBe(false);
        expect(joined.phase).toBe("post_drop_fifo");
        expect(joined.rank).toBe(preDropCount + i + 1);
        expect(joined.queueState.dropLive).toBe(true);
      }
    }

    // Re-ingreso duplicado post-drop mantiene exactamente el mismo rank FIFO
    const dupPost = controller.join("post-fan-0", dropOpenAtMs + 9_999);
    expect(dupPost.ok).toBe(true);
    if (dupPost.ok) {
      expect(dupPost.duplicate).toBe(true);
      expect(dupPost.rank).toBe(preDropCount + 1);
    }

    // Verificar distribución sobre los 64 shards (`0..63`)
    const shardDist = controller.getShardDistribution();
    expect(shardDist).toHaveLength(WAITING_ROOM_SHARD_COUNT);
    const totalDistributed = shardDist.reduce((acc, n) => acc + n, 0);
    expect(totalDistributed).toBe(totalUsers);
    for (const count of shardDist) {
      expect(count).toBeGreaterThanOrEqual(80);
      expect(count).toBeLessThanOrEqual(250);
    }

    // Verificar Fair Lottery CSPRNG: permutación exacta 1..7000 y no idéntica al orden de llegada
    const preDropRanks = new Set<number>();
    let samePositionAsArrival = 0;
    for (let i = 0; i < preDropIds.length; i += 1) {
      const entry = controller.getEntry(preDropIds[i]!);
      expect(entry).not.toBeNull();
      expect(entry!.rank).toBeGreaterThanOrEqual(1);
      expect(entry!.rank).toBeLessThanOrEqual(preDropCount);
      preDropRanks.add(entry!.rank!);
      if (entry!.rank === i + 1) {
        samePositionAsArrival += 1;
      }
    }
    expect(preDropRanks.size).toBe(preDropCount);
    // Probabilidad de > 50 puntos fijos en permutación aleatoria uniforme de 7,000 es prácticamente 0
    expect(samePositionAsArrival).toBeLessThan(50);

    // 3. Conectar 2 WebSockets reales en el MISMO `FanOutShardDO`:
    //    - `rank1Session` (será admitido en el lote)
    //    - `unadmittedPeer` (en espera en el mismo shard, NO debe recibir `queue_pass`)
    const waitingBeforeAdmit = controller.getWaitingSnapshot();
    expect(waitingBeforeAdmit).toHaveLength(totalUsers);
    const rank1Entry: WaitingRoomEntry = waitingBeforeAdmit[0]!;
    expect(rank1Entry.rank).toBe(1);
    const unadmittedPeer = waitingBeforeAdmit.find(
      (entry, idx) => idx >= capacity && entry.shard === rank1Entry.shard,
    );
    expect(unadmittedPeer).toBeDefined();

    const admittedWs = await openShardWebSocket(eventId, rank1Entry.shard, rank1Entry.sessionId);
    const waitingPeerWs = await openShardWebSocket(
      eventId,
      unadmittedPeer!.shard,
      unadmittedPeer!.sessionId,
    );

    const admittedPassPromise = waitForWsMessage(admittedWs);
    const peerSilencePromise = expectNoWsMessage(waitingPeerWs, 250);

    // 4. Ráfaga concurrente de admisión (`Promise.all` intentando admitir 800 vs capacidad 500)
    //    Usando transporte real hacia `FanOutShardDO` solo en el shard conectado para velocidad determinista
    const realTransport = createFanOutShardTransport(env.FANOUT_SHARD);
    const observedBroadcastForbiddenTransport = {
      async sendToShardClient(
        evId: string,
        shard: number,
        clientId: string,
        frame: Parameters<typeof realTransport.sendToShardClient>[3],
      ) {
        if (shard === rank1Entry.shard && clientId === rank1Entry.sessionId) {
          return realTransport.sendToShardClient(evId, shard, clientId, frame);
        }
        return { delivered: 0 };
      },
    };

    const admitNowMs = dropOpenAtMs + 5_000;
    const batchResults = await Promise.all([
      controller.admitNextBatch({
        maxAdmit: 200,
        nowMs: admitNowMs,
        secret: TEST_HMAC_SECRET,
        environment: "production",
        shardTransport: observedBroadcastForbiddenTransport,
      }),
      controller.admitNextBatch({
        maxAdmit: 200,
        nowMs: admitNowMs,
        secret: TEST_HMAC_SECRET,
        environment: "production",
        shardTransport: observedBroadcastForbiddenTransport,
      }),
      controller.admitNextBatch({
        maxAdmit: 200,
        nowMs: admitNowMs,
        secret: TEST_HMAC_SECRET,
        environment: "production",
        shardTransport: observedBroadcastForbiddenTransport,
      }),
      controller.admitNextBatch({
        maxAdmit: 200,
        nowMs: admitNowMs,
        secret: TEST_HMAC_SECRET,
        environment: "production",
        shardTransport: observedBroadcastForbiddenTransport,
      }),
    ]);

    const allAdmitted: AdmittedSessionRecord[] = [];
    for (const batch of batchResults) {
      expect(batch.ok).toBe(true);
      if (batch.ok) {
        allAdmitted.push(...batch.admitted);
      }
    }

    // INVARIANTE CRÍTICA: Exactamente 500 admitidos, 0 oversell, 9,500 en espera ordenados sin duplicados
    expect(allAdmitted).toHaveLength(capacity);
    const admittedSessions = new Set(allAdmitted.map((a) => a.sessionId));
    const admittedRanks = new Set(allAdmitted.map((a) => a.rank));
    const admittedJtis = new Set(allAdmitted.map((a) => a.jti));
    expect(admittedSessions.size).toBe(capacity);
    expect(admittedRanks.size).toBe(capacity);
    expect(admittedJtis.size).toBe(capacity);

    for (let r = 1; r <= capacity; r += 1) {
      expect(admittedRanks.has(r)).toBe(true);
    }

    // Un lote extra tras agotar capacidad admite 0
    const afterFull = await controller.admitNextBatch({
      maxAdmit: 50,
      nowMs: admitNowMs + 1_000,
      secret: TEST_HMAC_SECRET,
      environment: "production",
    });
    expect(afterFull.ok).toBe(true);
    if (afterFull.ok) {
      expect(afterFull.admitted).toHaveLength(0);
      expect(afterFull.remainingCapacity).toBe(0);
    }

    const metrics: WaitingRoomMetrics = controller.getMetrics();
    expect(metrics).toEqual({
      eventId,
      shardCount: WAITING_ROOM_SHARD_COUNT,
      totalCapacity: capacity,
      totalEnqueued: totalUsers,
      preDropCount,
      postDropCount,
      admittedCount: capacity,
      waitingCount: totalUsers - capacity,
      remainingCapacity: 0,
      lotteryExecuted: true,
    });

    // Verificar 9,500 en espera estrictamente ordenados (ranks 501..10000) sin duplicados ni solapamiento
    const remainingWaiting = controller.getWaitingSnapshot();
    expect(remainingWaiting).toHaveLength(totalUsers - capacity);
    const waitingSessionIds = new Set<string>();
    for (let i = 0; i < remainingWaiting.length; i += 1) {
      const item = remainingWaiting[i]!;
      expect(item.rank).toBe(capacity + i + 1);
      expect(item.status).toBe("waiting");
      expect(admittedSessions.has(item.sessionId)).toBe(false);
      waitingSessionIds.add(item.sessionId);
    }
    expect(waitingSessionIds.size).toBe(totalUsers - capacity);

    // Verificar entrega unicast real en `FanOutShardDO`: solo el cliente admitido recibió `queue_pass`
    const deliveredFrame = await admittedPassPromise;
    await peerSilencePromise;
    expect(deliveredFrame.t).toBe("queue_pass");
    const rank1Record = allAdmitted.find((a) => a.sessionId === rank1Entry.sessionId)!;
    expect(rank1Record.deliveredSockets).toBe(1);
    expect(deliveredFrame.token).toBe(rank1Record.token);
    expect(deliveredFrame.expiresAt).toBe(rank1Record.expiresAt);

    // Estado de cola actualizado para el siguiente en espera (rank 501 -> position 1, ahead 0)
    const nextInLine = remainingWaiting[0]!;
    expect(controller.getQueueState(nextInLine.sessionId, admitNowMs)).toEqual({
      t: "queue_state",
      position: 1,
      aheadEstimate: 0,
      etaSeconds: 0,
      dropLive: true,
    });

    // Verificar criptográficamente TODOS los 500 tokens emitidos (status 200 y exp - iat === 600s)
    for (const rec of allAdmitted) {
      const verified = await verifyQueuePassToken({
        token: rec.token,
        expectedEventId: eventId,
        expectedSessionId: rec.sessionId,
        secret: TEST_HMAC_SECRET,
        environment: "production",
        nowMs: admitNowMs + 30_000,
      });
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.status).toBe(200);
        expect(verified.payload.rank).toBe(rec.rank);
        expect(verified.payload.exp - verified.payload.iat).toBe(QUEUE_PASS_TTL_SECONDS);
      }
    }

    admittedWs.close(1000, "done");
    waitingPeerWs.close(1000, "done");
  });

  it("2. QueuePass HMAC expiration (>10m -> 403), 1-bit tamper -> 403, cross-event/session -> 403, jti replay -> 403, fail-closed secret", async () => {
    const eventId = generateUuidV7();
    const otherEventId = generateUuidV7();
    const sessionId = "buyer-session-abc-123";
    const attackerSessionId = "attacker-session-xyz-999";
    const issuedAtMs = 1_765_200_000_000;

    // Emisión canónica: v1.<base64url(json)>.<base64url(hmac)> con exp - iat === 600s
    const issued = await issueQueuePassToken({
      eventId,
      sessionId,
      rank: 42,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: issuedAtMs,
    });

    const segments = issued.token.split(".");
    expect(segments).toHaveLength(3);
    expect(segments[0]).toBe("v1");
    expect(issued.payload.exp - issued.payload.iat).toBe(600);
    expect(issued.payload.sessionIdHash).toBe(await computeSessionIdHash(eventId, sessionId));
    expect(issued.expiresAtMs - issued.payload.iat * 1_000).toBe(QUEUE_PASS_TTL_MS);

    // 2a. Token válido dentro de 10m -> 200 OK
    const validEarly = await verifyQueuePassToken({
      token: issued.token,
      expectedEventId: eventId,
      expectedSessionId: sessionId,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: issuedAtMs + 599_000,
    });
    expect(validEarly.ok).toBe(true);
    if (validEarly.ok) {
      expect(validEarly.status).toBe(200);
      const payload: QueuePassPayload = validEarly.payload;
      expect(payload).toEqual(issued.payload);
    }

    // 2b. Expirado exactamente a los 10m (600s) y >10m (601s) -> 403 QUEUE_PASS_EXPIRED
    for (const offsetMs of [600_000, 601_000, 900_000]) {
      const expired = await verifyQueuePassToken({
        token: issued.token,
        expectedEventId: eventId,
        expectedSessionId: sessionId,
        secret: TEST_HMAC_SECRET,
        environment: "production",
        nowMs: issuedAtMs + offsetMs,
      });
      expect(expired).toMatchObject({
        ok: false,
        status: 403,
        code: "QUEUE_PASS_EXPIRED" satisfies QueuePassErrorCode,
      });
    }

    // 2c. Tamper de 1 solo bit en firma HMAC (primer y último byte) -> 403 QUEUE_PASS_INVALID
    const sigBytes = decodeBase64UrlStrict(segments[2]!)!;
    expect(sigBytes.byteLength).toBe(32);
    for (const bytePos of [0, 15, 31]) {
      const flipped = new Uint8Array(sigBytes);
      flipped[bytePos] = flipped[bytePos]! ^ 0x01;
      const tamperedToken = `${segments[0]}.${segments[1]}.${encodeBase64Url(flipped)}`;
      const res = await verifyQueuePassToken({
        token: tamperedToken,
        expectedEventId: eventId,
        expectedSessionId: sessionId,
        secret: TEST_HMAC_SECRET,
        environment: "production",
        nowMs: issuedAtMs + 10_000,
      });
      expect(res).toMatchObject({
        ok: false,
        status: 403,
        code: "QUEUE_PASS_INVALID",
        reason: "invalid_hmac",
      });
    }

    // 2d. Tamper de 1 bit en el payload -> 403 QUEUE_PASS_INVALID
    const payloadBytes = decodeBase64UrlStrict(segments[1]!)!;
    const flippedPayload = new Uint8Array(payloadBytes);
    flippedPayload[flippedPayload.byteLength - 2] = flippedPayload[flippedPayload.byteLength - 2]! ^ 0x01;
    const tamperedPayloadToken = `${segments[0]}.${encodeBase64Url(flippedPayload)}.${segments[2]}`;
    const tamperedPayloadRes = await verifyQueuePassToken({
      token: tamperedPayloadToken,
      expectedEventId: eventId,
      expectedSessionId: sessionId,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: issuedAtMs + 10_000,
    });
    expect(tamperedPayloadRes).toMatchObject({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_INVALID",
    });

    // 2e. Secreto distinto -> 403 QUEUE_PASS_INVALID
    const wrongSecretRes = await verifyQueuePassToken({
      token: issued.token,
      expectedEventId: eventId,
      expectedSessionId: sessionId,
      secret: OTHER_HMAC_SECRET,
      environment: "production",
      nowMs: issuedAtMs + 10_000,
    });
    expect(wrongSecretRes).toMatchObject({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_INVALID",
      reason: "invalid_hmac",
    });

    // 2f. Cross-event (`eventId` distinto) -> 403 QUEUE_PASS_EVENT_MISMATCH
    const wrongEventRes = await verifyQueuePassToken({
      token: issued.token,
      expectedEventId: otherEventId,
      expectedSessionId: sessionId,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: issuedAtMs + 10_000,
    });
    expect(wrongEventRes).toMatchObject({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_EVENT_MISMATCH",
    });

    // 2g. Sesión robada (`sessionId` distinto) -> 403 QUEUE_PASS_SESSION_MISMATCH
    //     Y NO quema el `jti` del dueño legítimo en el replayStore
    const replayStore = new InMemoryQueuePassReplayStore(100);
    const stolenSessionRes = await verifyQueuePassToken({
      token: issued.token,
      expectedEventId: eventId,
      expectedSessionId: attackerSessionId,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: issuedAtMs + 10_000,
      replayStore,
    });
    expect(stolenSessionRes).toMatchObject({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_SESSION_MISMATCH",
    });
    expect(replayStore.size).toBe(0);

    // 2h. Anti-replay single-use de `jti`: 10 verificaciones concurrentes -> 1 éxito 200, 9 rechazos 403 QUEUE_PASS_REPLAYED
    const concurrentVerifies = await Promise.all(
      Array.from({ length: 10 }, () =>
        verifyQueuePassToken({
          token: issued.token,
          expectedEventId: eventId,
          expectedSessionId: sessionId,
          secret: TEST_HMAC_SECRET,
          environment: "production",
          nowMs: issuedAtMs + 10_000,
          replayStore,
        }),
      ),
    );
    expect(concurrentVerifies.filter((r) => r.ok && r.status === 200)).toHaveLength(1);
    const replayedFailures = concurrentVerifies.filter((r) => !r.ok);
    expect(replayedFailures).toHaveLength(9);
    expect(
      replayedFailures.every((r) => !r.ok && r.status === 403 && r.code === "QUEUE_PASS_REPLAYED"),
    ).toBe(true);

    // Regresión P1: token verificado con skew previo (`iat - 4s` / `iat - 5s`) NO puede re-usarse en `exp - 2s`
    const skewIssued = await issueQueuePassToken({
      eventId,
      sessionId,
      rank: 43,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: issuedAtMs,
    });
    const skewReplayStore = new InMemoryQueuePassReplayStore(100);
    const skewFirst = await verifyQueuePassToken({
      token: skewIssued.token,
      expectedEventId: eventId,
      expectedSessionId: sessionId,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: issuedAtMs - 4_000,
      replayStore: skewReplayStore,
    });
    expect(skewFirst.ok).toBe(true);
    const skewReplayLate = await verifyQueuePassToken({
      token: skewIssued.token,
      expectedEventId: eventId,
      expectedSessionId: sessionId,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: issuedAtMs + 598_000,
      replayStore: skewReplayStore,
    });
    expect(skewReplayLate).toMatchObject({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_REPLAYED",
    });

    // 2i. Fail-closed por secreto < 32 bytes o ausente (incluyendo environment omitido -> default "production")
    const shortSecret31B = "x".repeat(31);
    expect(validateQueuePassSecret(shortSecret31B, "development")).toEqual({
      ok: false,
      reason: "secret_below_32_bytes",
    });
    expect(validateQueuePassSecret(undefined)).toEqual({
      ok: false,
      reason: "missing_secret_in_production",
    });
    expect(validateQueuePassSecret(undefined, "staging")).toEqual({
      ok: false,
      reason: "missing_secret_in_production",
    });
    expect(validateQueuePassSecret(undefined, "development")).toEqual({
      ok: false,
      reason: "missing_secret",
    });

    await expect(
      issueQueuePassToken({
        eventId,
        sessionId,
        rank: 1,
        secret: shortSecret31B,
        environment: "test",
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      issueQueuePassToken({
        eventId,
        sessionId,
        rank: 1,
        secret: undefined,
      }),
    ).rejects.toThrow(RangeError);

    const missingProdVerify = await verifyQueuePassToken({
      token: issued.token,
      expectedEventId: eventId,
      expectedSessionId: sessionId,
      secret: undefined,
      nowMs: issuedAtMs + 10_000,
    });
    expect(missingProdVerify).toEqual({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_INVALID",
      reason: "missing_secret_in_production",
    });

    const shortSecretVerify = await verifyQueuePassToken({
      token: issued.token,
      expectedEventId: eventId,
      expectedSessionId: sessionId,
      secret: shortSecret31B,
      environment: "development",
      nowMs: issuedAtMs + 10_000,
    });
    expect(shortSecretVerify).toEqual({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_INVALID",
      reason: "secret_below_32_bytes",
    });

    // 2j. Tokens malformados / padding '=' / versión inválida / fecha futura -> 403 QUEUE_PASS_INVALID
    for (const badToken of [
      "",
      "not-a-token",
      `v2.${segments[1]}.${segments[2]}`,
      `${issued.token}=`,
      ` ${issued.token}`,
      `${segments[0]}.${segments[1]}.short`,
    ]) {
      const badRes = await verifyQueuePassToken({
        token: badToken,
        expectedEventId: eventId,
        expectedSessionId: sessionId,
        secret: TEST_HMAC_SECRET,
        nowMs: issuedAtMs + 10_000,
      });
      expect(badRes).toMatchObject({ ok: false, status: 403, code: "QUEUE_PASS_INVALID" });
    }

    const futureIatRes = await verifyQueuePassToken({
      token: issued.token,
      expectedEventId: eventId,
      expectedSessionId: sessionId,
      secret: TEST_HMAC_SECRET,
      nowMs: issuedAtMs - 60_000,
    });
    expect(futureIatRes).toMatchObject({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_INVALID",
      reason: "token_not_yet_valid",
    });

    // 2k. Envelope HTTP 403 canónico: Cache-Control private/no-store y cero fuga de token/secreto
    if (!wrongEventRes.ok) {
      const errResponse = createQueuePassErrorResponse(wrongEventRes);
      expect(errResponse.status).toBe(403);
      expect(errResponse.headers.get("Cache-Control")).toBe("private, no-store");
      expect(errResponse.headers.get("X-Request-Id")).toBeTruthy();
      const bodyText = await errResponse.text();
      expect(bodyText).toContain("QUEUE_PASS_EVENT_MISMATCH");
      expect(bodyText).not.toContain(issued.token);
      expect(bodyText).not.toContain(TEST_HMAC_SECRET);
    }
  });

  it("3. enforces bounded queue capacity, secret fail-closed without consuming admission slots, and utility invariants", async () => {
    const eventId = generateUuidV7();
    const dropOpenAtMs = 1_765_300_000_000;
    const bounded = new WaitingRoomController({
      eventId,
      dropOpenAtMs,
      totalCapacity: 2,
      maxQueueEntries: 3,
    });

    expect(isValidWaitingRoomSessionId("valid-session_01:ok")).toBe(true);
    expect(isValidWaitingRoomSessionId("bad session!")).toBe(false);
    expect(bounded.join("bad session!", dropOpenAtMs)).toEqual({
      ok: false,
      code: "INVALID_SESSION_ID",
    });

    expect(bounded.join("u1", dropOpenAtMs + 1).ok).toBe(true);
    expect(bounded.join("u2", dropOpenAtMs + 2).ok).toBe(true);
    expect(bounded.join("u3", dropOpenAtMs + 3).ok).toBe(true);
    expect(bounded.join("u4", dropOpenAtMs + 4)).toEqual({
      ok: false,
      code: "WAITING_ROOM_FULL",
    });

    // Secreto inválido en admitNextBatch falla cerrado ANTES de consumir capacidad
    const badSecretBatch = await bounded.admitNextBatch({
      maxAdmit: 2,
      nowMs: dropOpenAtMs + 10,
      secret: "too-short",
    });
    expect(badSecretBatch).toEqual({
      ok: false,
      code: "SECRET_MISCONFIGURED",
      reason: "secret_below_32_bytes",
    });
    expect(bounded.getMetrics().admittedCount).toBe(0);
    expect(bounded.getMetrics().remainingCapacity).toBe(2);

    // availableCapacity override acota la admisión sin sobrepasar capacidad real
    const cappedBatch = await bounded.admitNextBatch({
      maxAdmit: 5,
      availableCapacity: 1,
      nowMs: dropOpenAtMs + 10,
      secret: TEST_HMAC_SECRET,
    });
    expect(cappedBatch.ok).toBe(true);
    if (cappedBatch.ok) {
      expect(cappedBatch.admitted).toHaveLength(1);
      expect(cappedBatch.remainingCapacity).toBe(1);
    }

    // fairLotteryShuffle preserva exactamente todos los elementos sin mutar el origen
    const source = Array.from({ length: 100 }, (_, i) => i);
    const shuffled = fairLotteryShuffle(source);
    expect(source).toEqual(Array.from({ length: 100 }, (_, i) => i));
    expect(shuffled).toHaveLength(100);
    expect(new Set(shuffled).size).toBe(100);

    // timingSafeEqualBytes comprueba longitud y contenido
    expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
  });

  it("4. WaitingRoomService RPC facade (joinWaitingRoom, admitWaitingRoomBatch, verifyQueuePass) delivers unicast via FanOutShardDO", async () => {
    const service = new WaitingRoomService({ fanoutShardNamespace: env.FANOUT_SHARD });
    const eventId = generateUuidV7();
    const uninitEventId = generateUuidV7();
    const dropOpenAtMs = 1_765_400_000_000;

    // Evento no inicializado falla cerrado
    expect(
      await service.admitWaitingRoomBatch({
        eventId: uninitEventId,
        maxAdmit: 1,
        secret: TEST_HMAC_SECRET,
        nowMs: dropOpenAtMs,
      }),
    ).toEqual({
      ok: false,
      code: "EVENT_NOT_INITIALIZED",
      reason: "waiting_room_not_initialized",
    });

    const joined = service.joinWaitingRoom({
      eventId,
      sessionId: "rpc-buyer-1",
      dropOpenAtMs,
      totalCapacity: 1,
      nowMs: dropOpenAtMs - 1_000,
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok) return;

    const ws = await openShardWebSocket(eventId, joined.shard, "rpc-buyer-1");
    const passMsgPromise = waitForWsMessage(ws);

    const admitted = await service.admitWaitingRoomBatch({
      eventId,
      maxAdmit: 5,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: dropOpenAtMs + 500,
    });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;
    expect(admitted.admitted).toHaveLength(1);
    const passToken = admitted.admitted[0]!.token;

    const wsFrame = await passMsgPromise;
    expect(wsFrame.t).toBe("queue_pass");
    expect(wsFrame.token).toBe(passToken);

    // Regresión P1: default fail-closed en WaitingRoomService.verifyQueuePass (sin pasar `singleUse`)
    const firstVerify = await service.verifyQueuePass({
      token: passToken,
      expectedEventId: eventId,
      expectedSessionId: "rpc-buyer-1",
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: dropOpenAtMs + 2_000,
    });
    expect(firstVerify.ok).toBe(true);

    const replayVerify = await service.verifyQueuePass({
      token: passToken,
      expectedEventId: eventId,
      expectedSessionId: "rpc-buyer-1",
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: dropOpenAtMs + 2_500,
    });
    expect(replayVerify).toMatchObject({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_REPLAYED",
    });

    // Opt-out explícito `singleUse: false` para inspección sin consumir replayStore
    const inspectPass = await issueQueuePassToken({
      eventId,
      sessionId: "rpc-buyer-1",
      rank: 2,
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: dropOpenAtMs + 1_000,
    });
    const inspect1 = await service.verifyQueuePass({
      token: inspectPass.token,
      expectedEventId: eventId,
      expectedSessionId: "rpc-buyer-1",
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: dropOpenAtMs + 2_000,
      singleUse: false,
    });
    const inspect2 = await service.verifyQueuePass({
      token: inspectPass.token,
      expectedEventId: eventId,
      expectedSessionId: "rpc-buyer-1",
      secret: TEST_HMAC_SECRET,
      environment: "production",
      nowMs: dropOpenAtMs + 2_100,
      singleUse: false,
    });
    expect(inspect1.ok && inspect2.ok).toBe(true);

    ws.close(1000, "done");
  });
});
