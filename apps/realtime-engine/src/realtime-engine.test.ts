import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";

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
    expect(hello.shard).toBe(0);

    // Ping -> Pong sobre Hibernation handler
    const pongPromise = waitForMessage(clientWs!);
    clientWs!.send(JSON.stringify({ t: "ping", ts: 987654 }));
    const pong = await pongPromise;
    expect(pong).toEqual({ t: "pong", ts: 987654 });

    // Ack actualiza lastSeq dentro del attachment serializado (sin RAM)
    clientWs!.send(JSON.stringify({ t: "ack", seq: 7 }));

    const shardStub = env.FANOUT_SHARD.getByName(`shard:${eventId}:0`);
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
      shard: 0,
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
});
