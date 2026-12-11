import { createExecutionContext, env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import RealtimeEngineEntrypoint from "./index";
import {
  computeKeyedShard,
  resolveShardRoutingSecret,
  signWaitingRoomWsTicket,
} from "./waiting-room";

function waitForMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timeout waiting for WebSocket message")), 3000);
    const onMessage = (ev: MessageEvent) => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      resolve(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    ws.addEventListener("message", onMessage);
  });
}

describe("apps/realtime-engine - Golden Path GP-3 (Two-Tier Sharded DOs + CashlessEventDO)", () => {
  it("1. handles 100 concurrent holds with 0 oversell, 25 concurrent seat locks with 1 winner, idempotency & markHoldSold", async () => {
    const eventId = generateUuidV7();
    const relGeneral = generateUuidV7();
    const relVip = generateUuidV7();
    const vipUnit1 = generateUuidV7();
    const vipUnit2 = generateUuidV7();

    const stub = env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    await stub.seedInventory({
      releases: [
        { releaseId: relGeneral, capacity: 15 },
        { releaseId: relVip, capacity: 2 },
      ],
      units: [
        { unitId: vipUnit1, sectionCode: "VIP-A", status: "available" },
        { unitId: vipUnit2, sectionCode: "VIP-A", status: "available" },
      ],
    });

    // 100 holds concurrentes (Promise.all) contra capacidad = 15 -> EXACTAMENTE 15 ganadores, 0 sobreventa
    const concurrentResults = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        stub.createHold({
          holdToken: generateUuidV7(),
          sessionId: `fan-session-${i}`,
          items: [{ releaseId: relGeneral, qty: 1 }],
          ttlSeconds: 600,
        }),
      ),
    );

    const successes = concurrentResults.filter((r) => r.ok);
    const failures = concurrentResults.filter((r) => !r.ok);
    expect(successes).toHaveLength(15);
    expect(failures).toHaveLength(85);
    expect(failures.every((f) => !f.ok && f.code === "HOLD_SOLD_OUT")).toBe(true);

    // 25 holds concurrentes compitiendo por exactamente la misma mesa VIP `vipUnit1` -> 1 ganador, 24 SEAT_ALREADY_HELD
    const vipTokens = Array.from({ length: 25 }, () => generateUuidV7());
    const seatRace = await Promise.all(
      vipTokens.map((token, i) =>
        stub.createHold({
          holdToken: token,
          sessionId: `vip-fan-${i}`,
          items: [{ releaseId: relVip, qty: 1, unitIds: [vipUnit1] }],
          ttlSeconds: 600,
        }),
      ),
    );

    const vipWinnerIdx = seatRace.findIndex((r) => r.ok);
    expect(vipWinnerIdx).toBeGreaterThanOrEqual(0);
    expect(seatRace.filter((r) => r.ok)).toHaveLength(1);
    expect(
      seatRace
        .filter((r) => !r.ok)
        .every((r) => !r.ok && r.code === "SEAT_ALREADY_HELD" && r.conflictUnitId === vipUnit1),
    ).toBe(true);

    const winnerToken = vipTokens[vipWinnerIdx]!;
    const winnerSession = `vip-fan-${vipWinnerIdx}`;

    // Idempotencia del mismo holdToken + sessionId no duplica held_count
    const replay = await stub.createHold({
      holdToken: winnerToken,
      sessionId: winnerSession,
      items: [{ releaseId: relVip, qty: 1, unitIds: [vipUnit1] }],
      ttlSeconds: 600,
    });
    expect(replay.ok).toBe(true);

    // Reutilizar holdToken con otro sessionId falla cerrado
    const hijack = await stub.createHold({
      holdToken: winnerToken,
      sessionId: "attacker-session",
      items: [{ releaseId: relVip, qty: 1, unitIds: [vipUnit1] }],
      ttlSeconds: 600,
    });
    expect(hijack).toEqual({ ok: false, code: "INVALID_HOLD_REQUEST" });

    // markHoldSold promueve held -> sold de forma atómica
    const soldRes = await stub.markHoldSold(winnerToken, generateUuidV7());
    expect(soldRes.finalized).toBe(true);

    const snapshot = await stub.getSnapshot();
    const genSnap = snapshot.releases.find((r) => r.releaseId === relGeneral);
    const vipSnap = snapshot.releases.find((r) => r.releaseId === relVip);
    const unit1Snap = snapshot.units.find((u) => u.unitId === vipUnit1);
    expect(genSnap).toEqual({
      releaseId: relGeneral,
      capacity: 15,
      soldCount: 0,
      heldCount: 15,
      remaining: 0,
    });
    expect(vipSnap).toEqual({
      releaseId: relVip,
      capacity: 2,
      soldCount: 1,
      heldCount: 0,
      remaining: 1,
    });
    expect(unit1Snap?.status).toBe("sold");
  });

  it("2. expires holds automatically via DO Alarm, restores stock/seat, and reschedules remaining alarms", async () => {
    const eventId = generateUuidV7();
    const relId = generateUuidV7();
    const seatA = generateUuidV7();
    const seatB = generateUuidV7();
    const holdExpiring = generateUuidV7();
    const holdActive = generateUuidV7();

    const stub = env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    await stub.seedInventory({
      releases: [{ releaseId: relId, capacity: 2 }],
      units: [
        { unitId: seatA, sectionCode: "SEC-1", status: "available" },
        { unitId: seatB, sectionCode: "SEC-1", status: "available" },
      ],
    });

    const r1 = await stub.createHold({
      holdToken: holdExpiring,
      sessionId: "buyer-expiring",
      items: [{ releaseId: relId, qty: 1, unitIds: [seatA] }],
      ttlSeconds: 5,
    });
    const r2 = await stub.createHold({
      holdToken: holdActive,
      sessionId: "buyer-active",
      items: [{ releaseId: relId, qty: 1, unitIds: [seatB] }],
      ttlSeconds: 600,
    });
    expect(r1.ok && r2.ok).toBe(true);

    // Simular vencimiento exacto del primer hold en SQLite y disparar alarm() determinísticamente
    await runInDurableObject(stub, async (_instance, state) => {
      const scheduledBefore = await state.storage.getAlarm();
      expect(scheduledBefore).not.toBeNull();
      state.storage.sql.exec(
        "UPDATE active_holds SET expires_at = ? WHERE hold_id = ?",
        Date.now() - 1_000,
        holdExpiring,
      );
    });

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const snap = await stub.getSnapshot();
    expect(snap.activeHoldsCount).toBe(1);
    expect(snap.releases[0]?.heldCount).toBe(1);
    expect(snap.releases[0]?.remaining).toBe(1);
    expect(snap.units.find((u) => u.unitId === seatA)?.status).toBe("available");
    expect(snap.units.find((u) => u.unitId === seatB)?.status).toBe("held");

    // Verificar que la alarma quedó reprogramada para `holdActive`
    const nextAlarm = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(nextAlarm).not.toBeNull();
  });

  it("3. restores WebSocket Hibernation attachments and broadcasts deltas via FanOutShardDO", async () => {
    const eventId = generateUuidV7();
    const clientId = "fan-mobile-01";
    const unitId = generateUuidV7();

    const health = await SELF.fetch("https://rt.eventos.now/health");
    expect(health.status).toBe(200);

    const badWs = await SELF.fetch("https://rt.eventos.now/ws?eventId=not-a-uuid", {
      headers: { Upgrade: "websocket" },
    });
    expect(badWs.status).toBe(400);

    const wsResp = await SELF.fetch(
      `https://rt.eventos.now/ws?channel=seat_map&eventId=${eventId}&shard=0&clientId=${clientId}&since=2`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(wsResp.status).toBe(101);
    const clientWs = wsResp.webSocket;
    expect(clientWs).not.toBeNull();
    clientWs!.accept();

    const hello = await waitForMessage(clientWs!);
    expect(hello.t).toBe("hello");
    const assignedShard = Number(hello.shard);
    expect(Number.isSafeInteger(assignedShard)).toBe(true);
    expect(assignedShard).toBeGreaterThanOrEqual(0);
    expect(assignedShard).toBeLessThan(8);

    // Ping -> Pong sobre Hibernation handler
    const pongPromise = waitForMessage(clientWs!);
    clientWs!.send(JSON.stringify({ t: "ping", ts: 987654 }));
    const pong = await pongPromise;
    expect(pong).toEqual({ t: "pong", ts: 987654 });

    // Ack actualiza lastSeq dentro del attachment serializado (sin RAM)
    clientWs!.send(JSON.stringify({ t: "ack", seq: 7 }));

    const shardStub = env.FANOUT_SHARD.getByName(`shard:${eventId}:${assignedShard}`);
    // Broadcast en vivo fuerza entrega y sincronización de attachment
    const deltaPromise = waitForMessage(clientWs!);
    const broadcastRes = await shardStub.broadcastFrame({
      t: "seat_delta",
      seq: 8,
      changes: [[unitId, "h"]],
    });
    expect(broadcastRes.delivered).toBe(1);
    const delta = await deltaPromise;
    expect(delta).toEqual({ t: "seat_delta", seq: 8, changes: [[unitId, "h"]] });

    // Verificar restauración 100% desde ws.deserializeAttachment()
    const clients = await shardStub.getConnectedClients();
    expect(clients).toHaveLength(1);
    expect(clients[0]).toEqual({
      channel: "seat_map",
      eventId,
      clientId,
      shard: assignedShard,
      lastSeq: 7,
    });

    clientWs!.close(1000, "done");
  });

  it("4. enforces CashlessEventDO atomic balance >= 0, 5x idempotency replay, and freezeWallet", async () => {
    const eventId = generateUuidV7();
    const ticketId = generateUuidV7();
    const topupKey = generateUuidV7();
    const debitKey = generateUuidV7();

    const cashless = env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    const top1 = await cashless.topUp(ticketId, 50_000, topupKey);
    const top2 = await cashless.topUp(ticketId, 50_000, topupKey);
    expect(top1.balanceCents).toBe(50_000);
    expect(top1.replayed).toBe(false);
    expect(top2.balanceCents).toBe(50_000);
    expect(top2.replayed).toBe(true);

    // Reenviar 5× el mismo débito en paralelo -> descuenta exactamente 1 vez (PRD RF-13)
    const debits = await Promise.all(
      Array.from({ length: 5 }, () =>
        cashless.debit({
          ticketId,
          amountCents: 18_000,
          idempotencyKey: debitKey,
          deviceId: "barra-vip-01",
        }),
      ),
    );
    expect(debits.every((d) => d.ok && d.newBalanceCents === 32_000)).toBe(true);
    expect(debits.filter((d) => d.ok && !d.replayed)).toHaveLength(1);

    // Sobregiro rechazado fail-closed
    const overdraft = await cashless.debit({
      ticketId,
      amountCents: 40_000,
      idempotencyKey: generateUuidV7(),
      deviceId: "barra-vip-01",
    });
    expect(overdraft).toEqual({
      ok: false,
      code: "CASHLESS_INSUFFICIENT_FUNDS",
      balanceCents: 32_000,
    });

    // Congelar wallet bloquea nuevos débitos inmediatamente
    await cashless.freezeWallet(ticketId);
    const frozenDebit = await cashless.debit({
      ticketId,
      amountCents: 1_000,
      idempotencyKey: generateUuidV7(),
      deviceId: "barra-vip-01",
    });
    expect(frozenDebit).toEqual({
      ok: false,
      code: "WALLET_FROZEN",
      balanceCents: 32_000,
    });
  });

  it("5. enforces hardening invariants: markHoldSold idempotency, hold payload mismatch, channel/unicast isolation, cashless zero-leak & RPC validation", async () => {
    const eventId = generateUuidV7();
    const relId = generateUuidV7();
    const seat1 = generateUuidV7();
    const holdToken = generateUuidV7();
    const orderId = generateUuidV7();

    const inv = env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    await inv.seedInventory({
      releases: [{ releaseId: relId, capacity: 100 }],
      units: [{ unitId: seat1, sectionCode: "VIP", status: "available" }],
    });

    // Rechaza totalQty > 50 entre varias líneas
    const hugeHold = await inv.createHold({
      holdToken: generateUuidV7(),
      sessionId: "sess-huge",
      items: [
        { releaseId: relId, qty: 30 },
        { releaseId: relId, qty: 21 },
      ],
      ttlSeconds: 300,
    });
    expect(hugeHold).toEqual({ ok: false, code: "INVALID_HOLD_REQUEST" });

    // Hold válido + reintento con payload diferente DEBE ser rechazado
    const created = await inv.createHold({
      holdToken,
      sessionId: "sess-1",
      items: [{ releaseId: relId, qty: 1, unitIds: [seat1] }],
      ttlSeconds: 300,
    });
    expect(created.ok).toBe(true);

    const mismatchReplay = await inv.createHold({
      holdToken,
      sessionId: "sess-1",
      items: [{ releaseId: relId, qty: 2 }],
      ttlSeconds: 300,
    });
    expect(mismatchReplay).toEqual({ ok: false, code: "INVALID_HOLD_REQUEST" });

    // getDeltasSince incremental NO serializa `units` completos
    const incDeltas = await inv.getDeltasSince(0);
    expect(incDeltas.fullSnapshotRequired).toBe(false);
    expect(incDeltas.units).toHaveLength(0);
    expect(incDeltas.deltas.length).toBeGreaterThanOrEqual(1);

    // getDeltasSince inválido exige fullSnapshotRequired con units
    const badSince = await inv.getDeltasSince(-1);
    expect(badSince.fullSnapshotRequired).toBe(true);
    expect(badSince.units).toHaveLength(1);

    // markHoldSold es 100% idempotente para (holdToken, orderId) y rechaza otro orderId
    const sold1 = await inv.markHoldSold(holdToken, orderId);
    const sold2 = await inv.markHoldSold(holdToken, orderId);
    const soldOtherOrder = await inv.markHoldSold(holdToken, generateUuidV7());
    expect(sold1.finalized).toBe(true);
    expect(sold2).toEqual(sold1);
    expect(soldOtherOrder.finalized).toBe(false);

    // Reutilizar un holdToken ya vendido en createHold DEBE ser rechazado sin descontar inventario
    const reuseFinalizedHold = await inv.createHold({
      holdToken,
      sessionId: "sess-1",
      items: [{ releaseId: relId, qty: 1 }],
      ttlSeconds: 300,
    });
    expect(reuseFinalizedHold).toEqual({ ok: false, code: "INVALID_HOLD_REQUEST" });
    const postReuseSnap = await inv.getSnapshot();
    expect(postReuseSnap.activeHoldsCount).toBe(0);
    expect(postReuseSnap.releases[0]?.heldCount).toBe(0);
    expect(postReuseSnap.releases[0]?.soldCount).toBe(1);

    // FanOutShardDO: rechazo de clientId malformado en /ws, aislamiento de canal y unicast queue_pass
    const badClientRes = await SELF.fetch(
      `https://rt.eventos.now/ws?channel=seat_map&eventId=${eventId}&clientId=bad%20id!`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(badClientRes.status).toBe(400);

    // AUD2-09: ?shard=0 es IGNORADO en seat_map (derivado server-side con HMAC-SHA256)
    // y /ws?channel=waiting_room exige wsTicket firmado válido (rechaza ausente 401 y forjado 403).
    const devShardSecret = resolveShardRoutingSecret(undefined, "development")!;
    let waitClientId = "wait-fan-1";
    let waitShard = await computeKeyedShard({
      secretBytes: devShardSecret,
      channel: "waiting_room",
      eventId,
      clientId: waitClientId,
      shardCount: 64,
    });
    for (let attempt = 1; attempt <= 256 && (waitShard === 0 || waitShard >= 8); attempt += 1) {
      waitClientId = `wait-fan-${attempt}`;
      waitShard = await computeKeyedShard({
        secretBytes: devShardSecret,
        channel: "waiting_room",
        eventId,
        clientId: waitClientId,
        shardCount: 64,
      });
    }
    expect(waitShard).toBeGreaterThanOrEqual(1);
    expect(waitShard).toBeLessThan(8);

    // RE-AUD-02: repetir conexiones seat_map con el mismo clientId + ?shard=0 JAMÁS clava tráfico en un solo shard
    const seatProbeShards = new Set<number>();
    for (let i = 0; i < 16; i += 1) {
      const probeRes = await SELF.fetch(
        `https://rt.eventos.now/ws?channel=seat_map&eventId=${eventId}&shard=0&clientId=pin-attacker`,
        { headers: { Upgrade: "websocket" } },
      );
      expect(probeRes.status).toBe(101);
      const probeWs = probeRes.webSocket!;
      probeWs.accept();
      const probeHello = await waitForMessage(probeWs);
      const assigned = Number(probeHello["shard"]);
      expect(assigned).toBeGreaterThanOrEqual(0);
      expect(assigned).toBeLessThan(8);
      seatProbeShards.add(assigned);
      probeWs.close(1000, "probe");
    }
    expect(seatProbeShards.size).toBeGreaterThanOrEqual(2);

    // Sin wsTicket -> 401; con wsTicket forjado -> 403
    const missingTicketRes = await SELF.fetch(
      `https://rt.eventos.now/ws?channel=waiting_room&eventId=${eventId}&clientId=${waitClientId}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(missingTicketRes.status).toBe(401);

    const forgedTicketRes = await SELF.fetch(
      `https://rt.eventos.now/ws?channel=waiting_room&eventId=${eventId}&clientId=${waitClientId}&wsTicket=v1.Zm9yZ2Vk.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(forgedTicketRes.status).toBe(403);

    // Obtener wsTicket legítimo vía joinWaitingRoom RPC
    const joinRpcWorker = new RealtimeEngineEntrypoint(createExecutionContext(), env);
    const joinedWait = await joinRpcWorker.joinWaitingRoom({
      eventId,
      sessionId: waitClientId,
      dropOpenAtMs: Date.now() - 1_000,
      totalCapacity: 100,
    });
    expect(joinedWait.ok).toBe(true);
    if (!joinedWait.ok) throw new Error("Expected joinWaitingRoom ok");
    expect(joinedWait.shard).toBe(waitShard);
    expect(typeof joinedWait.wsTicket).toBe("string");

    // Ticket legítimo usado con otro clientId -> 403
    const stolenTicketRes = await SELF.fetch(
      `https://rt.eventos.now/ws?channel=waiting_room&eventId=${eventId}&clientId=other-client&wsTicket=${encodeURIComponent(joinedWait.wsTicket!)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(stolenTicketRes.status).toBe(403);

    const waitWsRes = await SELF.fetch(
      `https://rt.eventos.now/ws?channel=waiting_room&eventId=${eventId}&shard=0&clientId=${waitClientId}&wsTicket=${encodeURIComponent(joinedWait.wsTicket!)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(waitWsRes.status).toBe(101);
    const waitWs = waitWsRes.webSocket!;
    waitWs.accept();
    const waitHello = await waitForMessage(waitWs);
    // Anti-DoS: ?shard=0 del cliente fue ignorado y enrutado al shard HMAC server-side
    expect(waitHello["shard"]).toBe(waitShard);

    // RE-AUD-01: aunque un socket seat_map no autenticado viva en el MISMO FanOutShardDO con el MISMO clientId
    // que la víctima en waiting_room, JAMÁS puede recibir su queue_pass privado.
    const shardStub = env.FANOUT_SHARD.getByName(`shard:${eventId}:${waitShard}`);
    const eavesdropSeatRes = await shardStub.fetch(
      `https://rt.eventos.now/ws?channel=seat_map&eventId=${eventId}&shard=${waitShard}&clientId=${waitClientId}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(eavesdropSeatRes.status).toBe(101);
    const seatWs = eavesdropSeatRes.webSocket!;
    seatWs.accept();
    const seatHello = await waitForMessage(seatWs);
    expect(seatHello["shard"]).toBe(waitShard);

    // broadcastFrame(seat_delta) solo entrega al canal seat_map (1 cliente, NO al de waiting_room)
    const seatDeltaPromise = waitForMessage(seatWs);
    const seatBroadcast = await shardStub.broadcastFrame({
      t: "seat_delta",
      seq: 10,
      changes: [[seat1, "s"]],
    });
    expect(seatBroadcast.delivered).toBe(1);
    await seatDeltaPromise;

    // broadcastFrame(queue_pass) DEBE estar prohibido globalmente
    await runInDurableObject(shardStub, async (instance) => {
      await expect(
        instance.broadcastFrame({
          t: "queue_pass",
          token: "secret-admission-token",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      ).rejects.toThrow(/queue_pass/);
    });

    // sendToClient entrega queue_pass únicamente al socket autenticado waiting_room (delivered=1, NO al seat_map homónimo)
    const passPromise = waitForMessage(waitWs);
    const passRes = await shardStub.sendToClient(waitClientId, {
      t: "queue_pass",
      token: "secret-admission-token",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(passRes.delivered).toBe(1);
    expect((await passPromise).t).toBe("queue_pass");

    seatWs.close(1000, "done");
    waitWs.close(1000, "done");

    // CashlessEventDO: sin fuga de saldo cross-ticket, rechazo de topUp con distinto monto, y freezeWallet("")
    const cashless = env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    const victimTicket = generateUuidV7();
    const attackerTicket = generateUuidV7();
    const sharedKey = generateUuidV7();

    await cashless.topUp(victimTicket, 50_000, sharedKey);
    await runInDurableObject(cashless, async (instance) => {
      await expect(instance.topUp(victimTicket, 10_000, sharedKey)).rejects.toThrow(RangeError);
      await expect(instance.freezeWallet("")).rejects.toThrow(RangeError);
    });
    const crossTicketLeakCheck = await cashless.debit({
      ticketId: attackerTicket,
      amountCents: 1_000,
      idempotencyKey: sharedKey,
      deviceId: "bar-1",
    });
    expect(crossTicketLeakCheck).toEqual({ ok: false, code: "INVALID_AMOUNT", balanceCents: 0 });
    const blankDeviceDebit = await cashless.debit({
      ticketId: victimTicket,
      amountCents: 1_000,
      idempotencyKey: generateUuidV7(),
      deviceId: "   ",
    });
    expect(blankDeviceDebit).toEqual({ ok: false, code: "INVALID_AMOUNT", balanceCents: 0 });

    // RPC entrypoint: rechaza eventId no UUID y shardIndex fuera de rango
    const rpcWorker = new RealtimeEngineEntrypoint(createExecutionContext(), env);
    await expect(rpcWorker.getEventSnapshot("not-a-uuid")).rejects.toThrow(RangeError);
    await expect(
      rpcWorker.broadcastToShard(eventId, 999, { t: "seat_delta", seq: 1, changes: [] }),
    ).rejects.toThrow(RangeError);
  });

  it("6. AUD2-04: InventoryCoordinatorDO.extendHold & RealtimeEngine.extendInventoryHold extend SPEI holds atomically, clamp TTL [60..86400], reschedule alarm, and reject finalized/expired/missing holds", async () => {
    const eventId = generateUuidV7();
    const releaseId = generateUuidV7();
    const holdToken = generateUuidV7();
    const expiredHoldToken = generateUuidV7();
    const rpcWorker = new RealtimeEngineEntrypoint(createExecutionContext(), env);

    await rpcWorker.seedEventInventory({
      eventId,
      releases: [{ releaseId, capacity: 10 }],
    });

    const created = await rpcWorker.createHold({
      eventId,
      holdToken,
      sessionId: "spei-buyer-1",
      items: [{ releaseId, qty: 2 }],
      ttlSeconds: 30,
    });
    expect(created.ok).toBe(true);

    // Clamping inferior (< 60s -> 60s)
    const minClamped = await rpcWorker.extendInventoryHold(eventId, holdToken, 10);
    expect(minClamped.extended).toBe(true);
    expect(minClamped.expiresAtMs).toBeGreaterThanOrEqual(Date.now() + 55_000);

    // Extensión SPEI 24h + clamping superior (> 86400s -> 86400s)
    const beforeExtend = Date.now();
    const speiExtended = await rpcWorker.extendInventoryHold(eventId, holdToken, 200_000);
    expect(speiExtended.extended).toBe(true);
    expect(speiExtended.expiresAtMs).toBeGreaterThanOrEqual(beforeExtend + 86_395_000);
    expect(speiExtended.expiresAtMs).toBeLessThanOrEqual(Date.now() + 86_405_000);

    // Verificar que la DO Alarm quedó reprogramada a la nueva expiración SPEI
    const stub = env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    const alarmMs = await runInDurableObject(stub, async (_inst, state) => state.storage.getAlarm());
    expect(alarmMs).toBe(speiExtended.expiresAtMs);

    // Hold inexistente y TTL inválido fallan cerrado
    expect(await rpcWorker.extendInventoryHold(eventId, generateUuidV7(), 3_600)).toEqual({
      extended: false,
      reason: "HOLD_NOT_FOUND",
    });
    expect(await rpcWorker.extendInventoryHold(eventId, holdToken, -5)).toEqual({
      extended: false,
      reason: "INVALID_EXTEND_REQUEST",
    });

    // Hold ya finalizado (vendido) NO se puede extender
    await rpcWorker.markHoldSold(eventId, holdToken, generateUuidV7());
    expect(await rpcWorker.extendInventoryHold(eventId, holdToken, 3_600)).toEqual({
      extended: false,
      reason: "HOLD_ALREADY_FINALIZED",
    });

    // Hold expirado falla con HOLD_EXPIRED y libera stock inmediatamente
    await rpcWorker.createHold({
      eventId,
      holdToken: expiredHoldToken,
      sessionId: "spei-buyer-expired",
      items: [{ releaseId, qty: 3 }],
      ttlSeconds: 60,
    });
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec(
        "UPDATE active_holds SET expires_at = ? WHERE hold_id = ?",
        Date.now() - 5_000,
        expiredHoldToken,
      );
    });
    expect(await rpcWorker.extendInventoryHold(eventId, expiredHoldToken, 3_600)).toEqual({
      extended: false,
      reason: "HOLD_EXPIRED",
    });
    const snapAfter = await rpcWorker.getEventSnapshot(eventId);
    expect(snapAfter.activeHoldsCount).toBe(0);
    expect(snapAfter.releases[0]?.heldCount).toBe(0);
    expect(snapAfter.releases[0]?.soldCount).toBe(2);
    expect(snapAfter.releases[0]?.remaining).toBe(8);
  });

  it("7. AUD2-07 & AUD2-09: WaitingRoomDO SQLite persists state + single-use QueuePass anti-replay across independent RealtimeEngine instances, and /ws fails closed 503 in prod without SHARD_ROUTING_SECRET", async () => {
    const eventId = generateUuidV7();
    const dropOpenAtMs = Date.now() - 5_000;
    const queueSecret = "eventos-now-aud2-07-durable-queue-pass-secret-32-bytes";

    // Dos instancias totalmente independientes de RealtimeEngineEntrypoint (sin compartir RAM!)
    const workerA = new RealtimeEngineEntrypoint(createExecutionContext(), env);
    const workerB = new RealtimeEngineEntrypoint(createExecutionContext(), env);

    const configured = await workerA.configureWaitingRoom({
      eventId,
      dropOpenAtMs,
      totalCapacity: 5,
    });
    expect(configured.totalCapacity).toBe(5);

    const joined = await workerA.joinWaitingRoom({
      eventId,
      sessionId: "durable-buyer-01",
      dropOpenAtMs,
      totalCapacity: 5,
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok) throw new Error("Expected join ok");
    expect(typeof joined.wsTicket).toBe("string");

    // Instancia B lee estado y admite al usuario registrado por instancia A (100% SQLite DO)
    const statusFromB = await workerB.getWaitingRoomStatus(eventId, "durable-buyer-01");
    expect(statusFromB.initialized).toBe(true);
    expect(statusFromB.metrics?.totalEnqueued).toBe(1);
    expect(statusFromB.entry?.sessionId).toBe("durable-buyer-01");

    const promoted = await workerB.promoteWaitingRoomBatch({
      eventId,
      maxAdmit: 2,
      secret: queueSecret,
      environment: "production",
    });
    expect(promoted.ok).toBe(true);
    if (!promoted.ok) throw new Error("Expected promote ok");
    expect(promoted.admitted).toHaveLength(1);
    const token = promoted.admitted[0]!.token;

    // Primera verificación desde workerA -> 200 OK
    const firstCheck = await workerA.verifyQueuePass({
      token,
      expectedEventId: eventId,
      expectedSessionId: "durable-buyer-01",
      secret: queueSecret,
      environment: "production",
    });
    expect(firstCheck.ok).toBe(true);

    // Replay desde workerB (instancia separada) -> 403 QUEUE_PASS_REPLAYED persistido en WaitingRoomDO SQLite
    const replayCheck = await workerB.verifyQueuePass({
      token,
      expectedEventId: eventId,
      expectedSessionId: "durable-buyer-01",
      secret: queueSecret,
      environment: "production",
    });
    expect(replayCheck).toMatchObject({
      ok: false,
      status: 403,
      code: "QUEUE_PASS_REPLAYED",
    });

    // AUD2-09: en producción sin SHARD_ROUTING_SECRET -> /ws falla cerrado con 503
    const prodEnvNoSecret: Env = {
      ...env,
      ENVIRONMENT: "production",
    };
    const prodWorker = new RealtimeEngineEntrypoint(createExecutionContext(), prodEnvNoSecret);
    const prodWsRes = await prodWorker.fetch(
      new Request(`https://rt.eventos.now/ws?channel=seat_map&eventId=${eventId}&clientId=fan-prod-1`, {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(prodWsRes.status).toBe(503);

    // AUD2-09: wsTicket expirado -> 403 WS_TICKET_EXPIRED
    const devSecret = resolveShardRoutingSecret(undefined, "development")!;
    const expiredTicket = await signWaitingRoomWsTicket({
      secretBytes: devSecret,
      eventId,
      clientId: "durable-buyer-01",
      shard: joined.shard,
      nowMs: Date.now() - 600_000,
      ttlSeconds: 60,
    });
    const expiredRes = await SELF.fetch(
      `https://rt.eventos.now/ws?channel=waiting_room&eventId=${eventId}&clientId=durable-buyer-01&wsTicket=${encodeURIComponent(expiredTicket)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(expiredRes.status).toBe(403);
  });

  it("8. restores sold units atomically in InventoryCoordinatorDO via restoreSoldUnits RPC (NEW-HIGH-2)", async () => {
    const eventId = generateUuidV7();
    const releaseId = generateUuidV7();
    const holdToken = `direct:${generateUuidV7()}`;
    const orderId = generateUuidV7();
    const worker = new RealtimeEngineEntrypoint(createExecutionContext(), env);

    const inv = env.INVENTORY_COORDINATOR.getByName(`event:${eventId}`);
    await inv.seedInventory({
      releases: [{ releaseId, capacity: 3 }],
      units: [],
    });

    const hold = await worker.createHold({
      eventId,
      holdToken,
      sessionId: "box_office:shift-1",
      items: [{ releaseId, qty: 2 }],
      ttlSeconds: 60,
    });
    expect(hold.ok).toBe(true);
    const sold = await worker.markHoldSold(eventId, holdToken, orderId);
    expect(sold.finalized).toBe(true);

    const snapAfterSell = await worker.getEventSnapshot(eventId);
    expect(snapAfterSell.releases[0]?.soldCount).toBe(2);
    expect(snapAfterSell.releases[0]?.remaining).toBe(1);

    const restored = await worker.restoreSoldUnits(eventId, [{ releaseId, qty: 2 }]);
    expect(restored.restored).toBe(true);
    expect(restored.seq).toBeGreaterThan(snapAfterSell.seq);

    const snapAfterRestore = await worker.getEventSnapshot(eventId);
    expect(snapAfterRestore.releases[0]?.soldCount).toBe(0);
    expect(snapAfterRestore.releases[0]?.remaining).toBe(3);
  });
});
