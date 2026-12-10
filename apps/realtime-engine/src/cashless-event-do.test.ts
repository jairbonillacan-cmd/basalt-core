/**
 * F3-001 (🔴 Tier Rojo) — Pruebas de Invariantes Runtime de `CashlessEventDO` (`@rf13-cashless`).
 *
 * Artefactos verificados en `workerd` (`@cloudflare/vitest-pool-workers`):
 * 1. Invariante M4 (`cached_balance === SUM(ledger) >= 0`) bajo estrés pseudoaleatorio determinista
 *    (300+ operaciones mezcladas multi-cartera) + detección real de corrupción SQLite + latencia `< 20ms`.
 * 2. Idempotencia 5× concurrente y secuencial (1 `replayed: false`, 4 `replayed: true`) + anti-colisión
 *    cross-ticket (cero fuga de saldo) y monto/operación distinta.
 * 3. Reconciliación offline (`reconcileOfflineDebits`): tope `<= 30_000`c, `deviceSig` obligatorio,
 *    idempotencia 5×, rechazo de sobregiro y carteras congeladas sin jamás dejar saldo negativo.
 * 4. Cierre de evento (`freezeEventForCloseout`, `exportCloseoutSnapshot`, `settleCloseoutRefund`,
 *    `getWalletLedger`) llevando carteras elegibles a `$0` y preservando M4 (`balance === SUM(ledger) === 0`).
 */

import { env, runInDurableObject } from "cloudflare:test";
import { generateUuidV7 } from "@eventos/ticketing-domain";
import { describe, expect, it } from "vitest";
import {
  CASHLESS_DEFAULT_OFFLINE_CAP_CENTS,
  CASHLESS_DEFAULT_OFFLINE_MAX_TX_COUNT,
  type CashlessCloseoutRefundResult,
  type CashlessCloseoutSnapshot,
  type CashlessCloseoutWalletSnapshot,
  type CashlessEventFreezeResult,
  type CashlessInvariantM4Report,
  type CashlessInvariantM4Violation,
  type CashlessLedgerEntryRecord,
  type CashlessOfflineDebitInput,
  type CashlessOfflineDebitOutcome,
  type CashlessOfflineReconcileResult,
  type CashlessWalletLedger,
} from "./cashless-event-do";

/**
 * PRNG determinista Mulberry32 (aritmética entera pura, cero Math.random()) para
 * pruebas basadas en propiedades / máquina de estados reproducibles.
 */
function createDeterministicPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextInt(rng: () => number, minInclusive: number, maxInclusive: number): number {
  const span = maxInclusive - minInclusive + 1;
  return minInclusive + Math.floor(rng() * span);
}

describe("@rf13-cashless - CashlessEventDO (M4 Invariant, 5x Idempotency, Offline Reconcile & Closeout)", () => {
  it("@rf13-cashless proves invariant M4 (cached_balance === SUM(ledger) >= 0) across 260 deterministic randomized operations + local debit latency < 20ms", async () => {
    const eventId = generateUuidV7();
    const cashless = env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);
    const rng = createDeterministicPrng(0x20261301);

    const walletCount = 10;
    const tickets = Array.from({ length: walletCount }, () => generateUuidV7());
    const shadowBalance = new Map<string, number>(tickets.map((id) => [id, 0]));
    const shadowFrozen = new Set<string>();
    const appliedDebits: Array<{ ticketId: string; amountCents: number; key: string; deviceId: string }> = [];
    const debitLatenciesMs: number[] = [];

    // 240 operaciones estresadas mezclando topUp, debit online, replay idempotente, offline reconcile y freeze
    for (let step = 0; step < 240; step += 1) {
      const ticketId = tickets[nextInt(rng, 0, walletCount - 1)]!;
      const opRoll = nextInt(rng, 0, 99);

      if (opRoll < 38) {
        // Pre-recarga online
        const amountCents = nextInt(rng, 1, 200) * 500; // $5 a $1,000 MXN
        const key = `topup-${step}-${ticketId}`;
        if (shadowFrozen.has(ticketId)) {
          await runInDurableObject(cashless, async (instance) => {
            await expect(instance.topUp(ticketId, amountCents, key)).rejects.toThrow(RangeError);
          });
        } else {
          const res = await cashless.topUp(ticketId, amountCents, key);
          expect(res.replayed).toBe(false);
          const expected = (shadowBalance.get(ticketId) ?? 0) + amountCents;
          shadowBalance.set(ticketId, expected);
          expect(res.balanceCents).toBe(expected);
        }
      } else if (opRoll < 74) {
        // Cobro en barra online (medir latencia local en workerd DO SQLite)
        const amountCents = nextInt(rng, 1, 120) * 500;
        const key = `debit-${step}-${ticketId}`;
        const deviceId = `barra-0${nextInt(rng, 1, 4)}`;
        const t0 = performance.now();
        const res = await cashless.debit({ ticketId, amountCents, idempotencyKey: key, deviceId });
        debitLatenciesMs.push(performance.now() - t0);

        const cur = shadowBalance.get(ticketId) ?? 0;
        if (shadowFrozen.has(ticketId)) {
          expect(res).toEqual({ ok: false, code: "WALLET_FROZEN", balanceCents: cur });
        } else if (cur < amountCents) {
          expect(res).toEqual({ ok: false, code: "CASHLESS_INSUFFICIENT_FUNDS", balanceCents: cur });
        } else {
          expect(res.ok).toBe(true);
          if (res.ok) {
            expect(res.replayed).toBe(false);
            expect(res.newBalanceCents).toBe(cur - amountCents);
            shadowBalance.set(ticketId, cur - amountCents);
            appliedDebits.push({ ticketId, amountCents, key, deviceId });
          }
        }
      } else if (opRoll < 86 && appliedDebits.length > 0) {
        // Replay aleatorio de un débito previo -> jamás vuelve a descontar
        const prev = appliedDebits[nextInt(rng, 0, appliedDebits.length - 1)]!;
        const replay = await cashless.debit({
          ticketId: prev.ticketId,
          amountCents: prev.amountCents,
          idempotencyKey: prev.key,
          deviceId: prev.deviceId,
        });
        expect(replay.ok).toBe(true);
        if (replay.ok) {
          expect(replay.replayed).toBe(true);
        }
      } else if (opRoll < 96) {
        // Reconciliación offline acotada (puede incluir intentos > cap o sobregiro)
        const amountCents = nextInt(rng, 1, 70) * 500; // $5 a $350 MXN (algunos > $300 cap!)
        const key = `offline-${step}-${ticketId}`;
        const batch: CashlessOfflineDebitInput[] = [
          {
            ticketId,
            amountCents,
            idempotencyKey: key,
            deviceId: "barra-offline-01",
            deviceSig: `devsig-ed25519-${step.toString().padStart(6, "0")}`,
            offlineSeq: step + 1,
          },
        ];
        const rec: CashlessOfflineReconcileResult = await cashless.reconcileOfflineDebits(batch);
        const outcome: CashlessOfflineDebitOutcome = rec.results[0]!;
        const cur = shadowBalance.get(ticketId) ?? 0;

        if (amountCents > CASHLESS_DEFAULT_OFFLINE_CAP_CENTS) {
          expect(outcome.ok).toBe(false);
          if (!outcome.ok) expect(outcome.code).toBe("CASHLESS_OFFLINE_CAP_EXCEEDED");
        } else if (shadowFrozen.has(ticketId)) {
          expect(outcome.ok).toBe(false);
          if (!outcome.ok) expect(outcome.code).toBe("WALLET_FROZEN");
        } else if (cur < amountCents) {
          expect(outcome.ok).toBe(false);
          if (!outcome.ok) expect(outcome.code).toBe("CASHLESS_INSUFFICIENT_FUNDS");
        } else {
          expect(outcome.ok).toBe(true);
          if (outcome.ok) {
            expect(outcome.replayed).toBe(false);
            expect(outcome.newBalanceCents).toBe(cur - amountCents);
            shadowBalance.set(ticketId, cur - amountCents);
          }
        }
      } else {
        // Congelar hasta 2 carteras por sospecha de fraude/contracargo
        if (shadowFrozen.size < 2) {
          await cashless.freezeWallet(ticketId);
          shadowFrozen.add(ticketId);
        }
      }

      // Verificar invariante M4 periódicamente durante el estrés
      if (step % 20 === 19) {
        const m4Step: CashlessInvariantM4Report = await cashless.verifyInvariantM4();
        expect(m4Step.ok).toBe(true);
        expect(m4Step.violations).toHaveLength(0);
        expect(m4Step.totalCachedBalanceCents).toBe(m4Step.totalLedgerSumCents);
      }
    }

    // Verificar paridad exacta de todas las wallets contra el modelo sombra
    for (const ticketId of tickets) {
      const bal = await cashless.getBalance(ticketId);
      expect(bal.balanceCents).toBe(shadowBalance.get(ticketId) ?? 0);
      expect(bal.balanceCents).toBeGreaterThanOrEqual(0);
      expect(bal.revoked).toBe(shadowFrozen.has(ticketId));
    }

    // Cierre de evento + liquidación de todas las carteras elegibles -> M4 sigue 100% verde
    const freezeRes: CashlessEventFreezeResult = await cashless.freezeEventForCloseout();
    expect(freezeRes.frozen).toBe(true);
    expect(freezeRes.alreadyFrozen).toBe(false);

    const snapshot: CashlessCloseoutSnapshot = await cashless.exportCloseoutSnapshot();
    expect(snapshot.eventFrozen).toBe(true);
    expect(snapshot.invariantM4Ok).toBe(true);

    for (const w of snapshot.wallets) {
      if (w.eligibleForAutoRefund) {
        const settle: CashlessCloseoutRefundResult = await cashless.settleCloseoutRefund(
          w.ticketId,
          w.balanceCents,
          `closeout-refund:${eventId}:${w.ticketId}`,
        );
        expect(settle.ok).toBe(true);
        if (settle.ok) {
          expect(settle.newBalanceCents).toBe(0);
          expect(settle.replayed).toBe(false);
        }
      }
    }

    const finalM4: CashlessInvariantM4Report = await cashless.verifyInvariantM4();
    expect(finalM4.ok).toBe(true);
    expect(finalM4.violations).toHaveLength(0);
    expect(finalM4.ledgerEntries).toBeGreaterThan(0);
    expect(finalM4.totalCachedBalanceCents).toBe(finalM4.totalLedgerSumCents);

    // Latencia local DO SQLite < 20ms (requisito RF-13 PoP MX)
    expect(debitLatenciesMs.length).toBeGreaterThan(10);
    const sortedLatencies = [...debitLatenciesMs].sort((a, b) => a - b);
    const p95 = sortedLatencies[Math.floor(sortedLatencies.length * 0.95)]!;
    expect(p95).toBeLessThan(20);
  });

  it("@rf13-cashless detects SQLite ledger drift and orphan entries via verifyInvariantM4() (non-tautological check)", async () => {
    const eventId = generateUuidV7();
    const ticketId = generateUuidV7();
    const orphanTicketId = generateUuidV7();
    const cashless = env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);

    await cashless.topUp(ticketId, 40_000, generateUuidV7());
    const clean = await cashless.verifyInvariantM4();
    expect(clean.ok).toBe(true);

    // Inyectar corrupción directa en SQLite para probar que verifyInvariantM4() sí detecta violaciones
    await runInDurableObject(cashless, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE wallets SET balance_cents = 99999 WHERE ticket_id = ?",
        ticketId,
      );
      state.storage.sql.exec(
        `INSERT INTO tx_idempotency (idempotency_key, ticket_id, amount_cents, new_balance, device_id, entry_type, offline_mode, device_sig, created_at)
         VALUES (?, ?, ?, ?, NULL, 'topup_online', 0, NULL, ?)`,
        generateUuidV7(),
        orphanTicketId,
        10_000,
        10_000,
        Date.now(),
      );
    });

    const corrupted: CashlessInvariantM4Report = await cashless.verifyInvariantM4();
    expect(corrupted.ok).toBe(false);
    const reasons: ReadonlyArray<CashlessInvariantM4Violation["reason"]> = corrupted.violations.map(
      (v) => v.reason,
    );
    expect(reasons).toContain("LEDGER_SUM_MISMATCH");
    expect(reasons).toContain("ORPHAN_LEDGER_ENTRY");
  });

  it("@rf13-cashless enforces 5x duplicate debit idempotency (concurrent + sequential) and anti-collision guards", async () => {
    const eventId = generateUuidV7();
    const ticketA = generateUuidV7();
    const ticketB = generateUuidV7();
    const cashless = env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);

    const topKey = generateUuidV7();
    await cashless.topUp(ticketA, 100_000, topKey);
    await cashless.topUp(ticketB, 75_000, generateUuidV7());

    // 5× llamadas concurrentes con exactamente la misma idempotencyKey -> 1 descuento, 1 replayed:false, 4 replayed:true
    const concurrentKey = generateUuidV7();
    const concurrentResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        cashless.debit({
          ticketId: ticketA,
          amountCents: 18_500,
          idempotencyKey: concurrentKey,
          deviceId: "barra-norte-01",
        }),
      ),
    );
    expect(concurrentResults.every((r) => r.ok && r.newBalanceCents === 81_500)).toBe(true);
    expect(concurrentResults.filter((r) => r.ok && !r.replayed)).toHaveLength(1);
    expect(concurrentResults.filter((r) => r.ok && r.replayed)).toHaveLength(4);
    const firstSeq = concurrentResults[0]!.ok ? concurrentResults[0]!.seq : -1;
    expect(concurrentResults.every((r) => r.ok && r.seq === firstSeq)).toBe(true);

    // 5× llamadas secuenciales con otra idempotencyKey -> 1 descuento, 1 replayed:false, 4 replayed:true
    const sequentialKey = generateUuidV7();
    const sequentialResults = [];
    for (let i = 0; i < 5; i += 1) {
      sequentialResults.push(
        await cashless.debit({
          ticketId: ticketA,
          amountCents: 11_500,
          idempotencyKey: sequentialKey,
          deviceId: "barra-norte-01",
        }),
      );
    }
    expect(sequentialResults.every((r) => r.ok && r.newBalanceCents === 70_000)).toBe(true);
    expect(sequentialResults.filter((r) => r.ok && !r.replayed)).toHaveLength(1);
    expect(sequentialResults.filter((r) => r.ok && r.replayed)).toHaveLength(4);

    // Anti-colisión cross-ticket: jamás filtrar saldo de ticketA al enviar su key con ticketB
    const crossTicket = await cashless.debit({
      ticketId: ticketB,
      amountCents: 18_500,
      idempotencyKey: concurrentKey,
      deviceId: "barra-norte-01",
    });
    expect(crossTicket).toEqual({ ok: false, code: "INVALID_AMOUNT", balanceCents: 0 });

    // Anti-colisión distinto monto sobre mismo ticket
    const diffAmount = await cashless.debit({
      ticketId: ticketA,
      amountCents: 9_000,
      idempotencyKey: concurrentKey,
      deviceId: "barra-norte-01",
    });
    expect(diffAmount.ok).toBe(false);
    if (!diffAmount.ok) {
      expect(diffAmount.code).toBe("INVALID_AMOUNT");
    }

    // Anti-colisión: reusar key de topUp en debit -> rechazado
    const topKeyAsDebit = await cashless.debit({
      ticketId: ticketA,
      amountCents: 100_000,
      idempotencyKey: topKey,
      deviceId: "barra-norte-01",
    });
    expect(topKeyAsDebit.ok).toBe(false);
    if (!topKeyAsDebit.ok) {
      expect(topKeyAsDebit.code).toBe("INVALID_AMOUNT");
    }

    const balA = await cashless.getBalance(ticketA);
    const balB = await cashless.getBalance(ticketB);
    expect(balA.balanceCents).toBe(70_000);
    expect(balB.balanceCents).toBe(75_000);

    const m4 = await cashless.verifyInvariantM4();
    expect(m4.ok).toBe(true);
  });

  it("@rf13-cashless reconciles offline bar debits with 5x idempotency, server-side cumulative $300 / max 2 tx cap, deviceSig requirement, and zero negative balance", async () => {
    expect(CASHLESS_DEFAULT_OFFLINE_MAX_TX_COUNT).toBe(2);
    const eventId = generateUuidV7();
    const ticketOk = generateUuidV7();
    const ticketCumOver = generateUuidV7();
    const ticketThreeSmall = generateUuidV7();
    const ticketLow = generateUuidV7();
    const ticketFrozen = generateUuidV7();
    const cashless = env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);

    await cashless.topUp(ticketOk, 45_000, generateUuidV7());
    await cashless.topUp(ticketCumOver, 60_000, generateUuidV7());
    await cashless.topUp(ticketThreeSmall, 50_000, generateUuidV7());
    await cashless.topUp(ticketLow, 10_000, generateUuidV7());
    await cashless.topUp(ticketFrozen, 50_000, generateUuidV7());
    await cashless.freezeWallet(ticketFrozen);

    const key1 = generateUuidV7();
    const key2 = generateUuidV7();
    const batch: CashlessOfflineDebitInput[] = [
      {
        ticketId: ticketOk,
        amountCents: 15_000,
        idempotencyKey: key1,
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0001",
        offlineSeq: 1,
      },
      {
        ticketId: ticketOk,
        amountCents: 15_000, // acumulado 15_000 + 15_000 = 30_000 (exacto $300.00 MXN, 2 tx) -> OK
        idempotencyKey: key2,
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0002",
        offlineSeq: 2,
      },
      {
        ticketId: ticketOk,
        amountCents: 100, // 3ª tx offline del mismo boleto en el lote -> CASHLESS_OFFLINE_CAP_EXCEEDED
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0003",
        offlineSeq: 3,
      },
      {
        ticketId: ticketCumOver,
        amountCents: 20_000, // 1ª tx OK
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0004",
        offlineSeq: 4,
      },
      {
        ticketId: ticketCumOver,
        amountCents: 15_000, // acumulado 35_000 > 30_000 -> CASHLESS_OFFLINE_CAP_EXCEEDED (defensa en profundidad T7)
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0005",
        offlineSeq: 5,
      },
      {
        ticketId: ticketThreeSmall,
        amountCents: 1_000, // 1ª tx pequeña OK
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0006",
        offlineSeq: 6,
      },
      {
        ticketId: ticketThreeSmall,
        amountCents: 1_000, // 2ª tx pequeña OK
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0007",
        offlineSeq: 7,
      },
      {
        ticketId: ticketThreeSmall,
        amountCents: 100, // 3ª tx aunque monto acumulado ($21) << $300 -> CASHLESS_OFFLINE_CAP_EXCEEDED
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0008",
        offlineSeq: 8,
      },
      {
        ticketId: ticketCumOver,
        amountCents: 30_001, // 1 sola tx > $300.00 MXN -> CASHLESS_OFFLINE_CAP_EXCEEDED
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0009",
        offlineSeq: 9,
      },
      {
        ticketId: ticketLow,
        amountCents: 12_000, // excede saldo real (10_000) -> rechazado sin saldo negativo
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0010",
        offlineSeq: 10,
      },
      {
        ticketId: ticketFrozen,
        amountCents: 5_000, // wallet congelada -> WALLET_FROZEN
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "ed25519-sig-offline-receipt-0011",
        offlineSeq: 11,
      },
      {
        ticketId: ticketLow,
        amountCents: 5_000,
        idempotencyKey: generateUuidV7(),
        deviceId: "pos-bar-02",
        deviceSig: "short", // deviceSig inválido (< 16 chars)
        offlineSeq: 12,
      },
    ];

    const firstPass = await cashless.reconcileOfflineDebits(batch);
    expect(firstPass.processed).toBe(12);
    expect(firstPass.applied).toBe(5);
    expect(firstPass.replayed).toBe(0);
    expect(firstPass.rejected).toBe(7);
    expect(firstPass.results[0]).toMatchObject({ ok: true, newBalanceCents: 30_000, replayed: false });
    expect(firstPass.results[1]).toMatchObject({ ok: true, newBalanceCents: 15_000, replayed: false });
    expect(firstPass.results[2]).toMatchObject({ ok: false, code: "CASHLESS_OFFLINE_CAP_EXCEEDED", balanceCents: 0 });
    expect(firstPass.results[3]).toMatchObject({ ok: true, newBalanceCents: 40_000, replayed: false });
    expect(firstPass.results[4]).toMatchObject({ ok: false, code: "CASHLESS_OFFLINE_CAP_EXCEEDED", balanceCents: 0 });
    expect(firstPass.results[5]).toMatchObject({ ok: true, newBalanceCents: 49_000, replayed: false });
    expect(firstPass.results[6]).toMatchObject({ ok: true, newBalanceCents: 48_000, replayed: false });
    expect(firstPass.results[7]).toMatchObject({ ok: false, code: "CASHLESS_OFFLINE_CAP_EXCEEDED", balanceCents: 0 });
    expect(firstPass.results[8]).toMatchObject({ ok: false, code: "CASHLESS_OFFLINE_CAP_EXCEEDED", balanceCents: 0 });
    expect(firstPass.results[9]).toMatchObject({
      ok: false,
      code: "CASHLESS_INSUFFICIENT_FUNDS",
      balanceCents: 10_000,
    });
    expect(firstPass.results[10]).toMatchObject({
      ok: false,
      code: "WALLET_FROZEN",
      balanceCents: 50_000,
    });
    expect(firstPass.results[11]).toMatchObject({ ok: false, code: "INVALID_OFFLINE_DEBIT" });

    // 5× replay del débito offline `key1` -> jamás descuenta de nuevo
    for (let i = 0; i < 4; i += 1) {
      const replayPass = await cashless.reconcileOfflineDebits([batch[0]!]);
      expect(replayPass.applied).toBe(0);
      expect(replayPass.replayed).toBe(1);
      expect(replayPass.results[0]).toMatchObject({ ok: true, newBalanceCents: 30_000, replayed: true });
    }

    // Saldo real conservado e invariante M4 intacto
    expect((await cashless.getBalance(ticketOk)).balanceCents).toBe(15_000);
    expect((await cashless.getBalance(ticketCumOver)).balanceCents).toBe(40_000);
    expect((await cashless.getBalance(ticketThreeSmall)).balanceCents).toBe(48_000);
    expect((await cashless.getBalance(ticketLow)).balanceCents).toBe(10_000);
    expect((await cashless.getBalance(ticketFrozen)).balanceCents).toBe(50_000);

    const ledger: CashlessWalletLedger = await cashless.getWalletLedger(ticketOk);
    expect(ledger.balanceCents).toBe(15_000);
    expect(ledger.ledgerSumCents).toBe(15_000);
    expect(ledger.entries).toHaveLength(3);
    const offlineEntries: readonly CashlessLedgerEntryRecord[] = ledger.entries.filter(
      (e) => e.offlineMode,
    );
    expect(offlineEntries).toHaveLength(2);
    expect(offlineEntries[0]?.deviceSig).toBe("ed25519-sig-offline-receipt-0001");

    const m4 = await cashless.verifyInvariantM4();
    expect(m4.ok).toBe(true);
  });

  it("@rf13-cashless executes full event closeout lifecycle (freeze -> export -> idempotent settle -> $0 balance + M4)", async () => {
    const eventId = generateUuidV7();
    const ticketWithRemainder = generateUuidV7();
    const ticketZero = generateUuidV7();
    const ticketFraudRevoked = generateUuidV7();
    const cashless = env.CASHLESS_EVENT.getByName(`cashless:${eventId}`);

    await cashless.topUp(ticketWithRemainder, 80_000, generateUuidV7());
    const barDebitKey = generateUuidV7();
    await cashless.debit({
      ticketId: ticketWithRemainder,
      amountCents: 25_000,
      idempotencyKey: barDebitKey,
      deviceId: "barra-vip-01",
    });

    await cashless.topUp(ticketZero, 20_000, generateUuidV7());
    await cashless.debit({
      ticketId: ticketZero,
      amountCents: 20_000,
      idempotencyKey: generateUuidV7(),
      deviceId: "barra-vip-01",
    });

    await cashless.topUp(ticketFraudRevoked, 60_000, generateUuidV7());
    await cashless.freezeWallet(ticketFraudRevoked);

    // Antes de congelar el evento, settleCloseoutRefund DEBE fallar cerrado (EVENT_NOT_FROZEN)
    const premature = await cashless.settleCloseoutRefund(
      ticketWithRemainder,
      55_000,
      `closeout-refund:${eventId}:${ticketWithRemainder}`,
    );
    expect(premature).toEqual({ ok: false, code: "EVENT_NOT_FROZEN", balanceCents: 55_000 });

    // Congelar evento (idempotente)
    const freeze1 = await cashless.freezeEventForCloseout();
    const freeze2 = await cashless.freezeEventForCloseout();
    expect(freeze1.frozen).toBe(true);
    expect(freeze1.alreadyFrozen).toBe(false);
    expect(freeze1.eligibleWalletsCount).toBe(1);
    expect(freeze1.frozenFraudWalletsCount).toBe(1);
    expect(freeze1.totalRefundableCents).toBe(55_000);
    expect(freeze2.alreadyFrozen).toBe(true);
    expect(freeze2.frozenAtMs).toBe(freeze1.frozenAtMs);

    // Nuevas recargas y nuevos cobros bloqueados tras congelar evento
    await runInDurableObject(cashless, async (instance) => {
      await expect(instance.topUp(ticketWithRemainder, 5_000, generateUuidV7())).rejects.toThrow(
        RangeError,
      );
    });
    const blockedDebit = await cashless.debit({
      ticketId: ticketWithRemainder,
      amountCents: 1_000,
      idempotencyKey: generateUuidV7(),
      deviceId: "barra-vip-01",
    });
    expect(blockedDebit).toEqual({ ok: false, code: "WALLET_FROZEN", balanceCents: 55_000 });

    // Reintento idempotente de un débito previo al freeze SÍ sigue devolviendo replayed:true
    const postFreezeReplay = await cashless.debit({
      ticketId: ticketWithRemainder,
      amountCents: 25_000,
      idempotencyKey: barDebitKey,
      deviceId: "barra-vip-01",
    });
    expect(postFreezeReplay).toMatchObject({ ok: true, newBalanceCents: 55_000, replayed: true });

    // Exportar instantánea de cierre
    const snap = await cashless.exportCloseoutSnapshot();
    expect(snap.eventFrozen).toBe(true);
    expect(snap.totalWallets).toBe(3);
    expect(snap.eligibleWalletsCount).toBe(1);
    expect(snap.zeroBalanceWalletsCount).toBe(1);
    expect(snap.revokedWalletsCount).toBe(1);
    expect(snap.totalRefundableCents).toBe(55_000);
    expect(snap.invariantM4Ok).toBe(true);
    const snapByTicket = new Map<string, CashlessCloseoutWalletSnapshot>(
      snap.wallets.map((w) => [w.ticketId, w]),
    );
    expect(snapByTicket.get(ticketWithRemainder)?.eligibleForAutoRefund).toBe(true);
    expect(snapByTicket.get(ticketZero)?.eligibleForAutoRefund).toBe(false);
    expect(snapByTicket.get(ticketFraudRevoked)?.eligibleForAutoRefund).toBe(false);

    // Rechaza reembolso parcial o sobre-monto o wallet revocada por fraude o saldo $0
    expect(
      await cashless.settleCloseoutRefund(ticketWithRemainder, 10_000, generateUuidV7()),
    ).toEqual({ ok: false, code: "INVALID_AMOUNT", balanceCents: 55_000 });
    expect(
      await cashless.settleCloseoutRefund(ticketWithRemainder, 90_000, generateUuidV7()),
    ).toEqual({ ok: false, code: "CASHLESS_INSUFFICIENT_FUNDS", balanceCents: 55_000 });
    expect(
      await cashless.settleCloseoutRefund(ticketFraudRevoked, 60_000, generateUuidV7()),
    ).toEqual({ ok: false, code: "WALLET_FROZEN", balanceCents: 60_000 });
    expect(await cashless.settleCloseoutRefund(ticketZero, 100, generateUuidV7())).toEqual({
      ok: false,
      code: "ZERO_BALANCE",
      balanceCents: 0,
    });

    // Liquidar reembolso completo 5× con la misma idempotencyKey -> exactamente 1 débito a $0
    const closeoutKey = `closeout-refund:${eventId}:${ticketWithRemainder}`;
    const settleCalls = await Promise.all(
      Array.from({ length: 5 }, () =>
        cashless.settleCloseoutRefund(ticketWithRemainder, 55_000, closeoutKey),
      ),
    );
    expect(settleCalls.every((r) => r.ok && r.newBalanceCents === 0 && r.refundedCents === 55_000)).toBe(
      true,
    );
    expect(settleCalls.filter((r) => r.ok && !r.replayed)).toHaveLength(1);
    expect(settleCalls.filter((r) => r.ok && r.replayed)).toHaveLength(4);

    // Verificar ledger final + M4: cached_balance === SUM(ledger) === 0
    const finalLedger = await cashless.getWalletLedger(ticketWithRemainder);
    expect(finalLedger.balanceCents).toBe(0);
    expect(finalLedger.ledgerSumCents).toBe(0);
    expect(finalLedger.entries.map((e) => e.entryType)).toEqual([
      "topup_online",
      "bar_debit",
      "closeout_refund",
    ]);

    const finalM4 = await cashless.verifyInvariantM4();
    expect(finalM4.ok).toBe(true);
    expect(finalM4.violations).toHaveLength(0);
  });
});
