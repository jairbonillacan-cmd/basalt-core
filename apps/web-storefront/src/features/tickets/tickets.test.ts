/**
 * F1-007 — Pruebas unitarias de Billetera `/tickets`:
 * - Generador QR SVG ISO/IEC 18004 determinista (0 deps, finder/timing/dark module, anti-XSS).
 * - Verificación criptográfica Ed25519 (<3ms) de todos los pases de `DEMO_WALLET_TICKETS`.
 * - Cómputo de totales en centavos `Cents` BIGINT y filtrado Próximos/Pasados.
 */

import {
  importEd25519PublicKey,
  parseTicketQrPayload,
  verifyTicketQr,
} from "@eventos/ticketing-domain/qr-crypto";
import { describe, expect, it } from "vitest";
import { encodeQrMatrix, encodeQrSvgData, renderQrSvgMarkup } from "./qr-svg";
import {
  DEMO_WALLET_PUBLIC_KEY_SPKI_B64URL,
  DEMO_WALLET_TICKETS,
  computeWalletOrderSummary,
  filterWalletTicketsByScope,
  isDemoFallbackEligible,
  parseWalletTicketsResponse,
} from "./wallet-data";

describe("F1-007 storefront tickets: deterministic QR SVG & Ed25519 wallet data", () => {
  it("generates deterministic ISO/IEC 18004 QR matrices with valid finder patterns, timing lines, and dark module", () => {
    const samplePayload = DEMO_WALLET_TICKETS[0]!.qrPayload;
    const m1 = encodeQrMatrix(samplePayload);
    const m2 = encodeQrMatrix(samplePayload);

    // Determinismo bit-a-bit
    expect(m1.version).toBe(7); // 138 bytes en modo Byte ECC-L -> Versión 7 (45x45)
    expect(m1.size).toBe(45);
    expect(m1.mask).toBe(m2.mask);
    expect(Array.from(m1.modules)).toEqual(Array.from(m2.modules));

    const at = (r: number, c: number) => m1.modules[r * m1.size + c];

    // Verificar centro 3x3 oscuro y anillo blanco de los 3 patrones finder 7x7
    const finderOrigins: ReadonlyArray<readonly [number, number]> = [
      [0, 0],
      [0, m1.size - 7],
      [m1.size - 7, 0],
    ];
    for (const [tr, lc] of finderOrigins) {
      expect(at(tr, lc)).toBe(1);
      expect(at(tr + 3, lc + 3)).toBe(1);
      expect(at(tr + 1, lc + 1)).toBe(0);
      expect(at(tr + 5, lc + 5)).toBe(0);
      expect(at(tr + 6, lc + 6)).toBe(1);
    }

    // Módulo oscuro fijo ISO/IEC 18004 en (size - 8, 8)
    expect(at(m1.size - 8, 8)).toBe(1);

    // Timing pattern alternante en fila 6 y columna 6 (entre 8 y size-9)
    for (let i = 8; i < m1.size - 8; i += 1) {
      expect(at(6, i)).toBe(i % 2 === 0 ? 1 : 0);
      expect(at(i, 6)).toBe(i % 2 === 0 ? 1 : 0);
    }

    // Payloads distintos generan QR distintos
    const otherSvg = encodeQrSvgData(DEMO_WALLET_TICKETS[1]!.qrPayload);
    const firstSvg = encodeQrSvgData(samplePayload);
    expect(firstSvg.viewBoxSize).toBe(53); // 45 + 2 * 4 quietZone
    expect(firstSvg.pathD).not.toBe(otherSvg.pathD);

    // SVG markup escapa atributos XML anti-XSS y mantiene contraste puro #000000 sobre #FFFFFF
    const markup = renderQrSvgMarkup(samplePayload, {
      label: `QR <script>"x"</script> & 'ok'`,
    });
    expect(markup).toContain('role="img"');
    expect(markup).toContain('fill="#FFFFFF"');
    expect(markup).toContain('fill="#000000"');
    expect(markup).not.toContain("<script>");
    expect(markup).toContain("&lt;script&gt;&quot;x&quot;&lt;/script&gt;");

    // Límites de entrada
    expect(() => encodeQrMatrix("")).toThrow(RangeError);
    expect(() => encodeQrMatrix("x".repeat(272))).toThrow(RangeError);
  });

  it("cryptographically verifies every DEMO_WALLET_TICKETS Ed25519 QR payload in <3ms and rejects tampered signatures", async () => {
    const publicKey = await importEd25519PublicKey(DEMO_WALLET_PUBLIC_KEY_SPKI_B64URL);

    // Warm-up de WebCrypto Ed25519 para evitar sesgo de JIT/cold-start bajo Turbo paralelo
    const warmup = DEMO_WALLET_TICKETS[0]!;
    await verifyTicketQr({
      payload: warmup.qrPayload,
      expectedEventId: warmup.eventId,
      publicKeysByVersion: new Map([[warmup.keyVersion, publicKey]]),
    });

    for (const ticket of DEMO_WALLET_TICKETS) {
      const parsed = parseTicketQrPayload(ticket.qrPayload);
      expect(parsed).not.toBeNull();
      expect(parsed?.ticketId).toBe(ticket.id);
      expect(parsed?.keyVersion).toBe(ticket.keyVersion);

      const samplesMs: number[] = [];
      let lastVerified = await verifyTicketQr({
        payload: ticket.qrPayload,
        expectedEventId: ticket.eventId,
        publicKeysByVersion: new Map([[ticket.keyVersion, publicKey]]),
      });
      for (let i = 0; i < 5; i += 1) {
        const start = performance.now();
        lastVerified = await verifyTicketQr({
          payload: ticket.qrPayload,
          expectedEventId: ticket.eventId,
          publicKeysByVersion: new Map([[ticket.keyVersion, publicKey]]),
        });
        samplesMs.push(performance.now() - start);
      }
      samplesMs.sort((a, b) => a - b);
      const medianMs = samplesMs[Math.floor(samplesMs.length / 2)] ?? Infinity;

      expect(lastVerified.ok).toBe(true);
      if (lastVerified.ok) {
        expect(lastVerified.ticketId).toBe(ticket.id);
      }
      expect(medianMs).toBeLessThan(3);
    }

    // Alterar 1 carácter en la firma Ed25519 -> rechazo estricto
    const first = DEMO_WALLET_TICKETS[0]!;
    const segs = first.qrPayload.split(".");
    const sig = segs[5]!;
    const tampered = `${segs.slice(0, 5).join(".")}.${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`;
    const tamperedRes = await verifyTicketQr({
      payload: tampered,
      expectedEventId: first.eventId,
      publicKeysByVersion: new Map([[first.keyVersion, publicKey]]),
    });
    expect(tamperedRes.ok).toBe(false);
  });

  it("filters upcoming/past tickets accurately and computes exact BIGINT Cents order summary", () => {
    const upcoming = filterWalletTicketsByScope(DEMO_WALLET_TICKETS, "upcoming");
    const past = filterWalletTicketsByScope(DEMO_WALLET_TICKETS, "past");

    expect(upcoming).toHaveLength(3);
    expect(past).toHaveLength(1);
    expect(past[0]?.status).toBe("scanned");

    const summary = computeWalletOrderSummary(DEMO_WALLET_TICKETS);
    expect(summary).toEqual({
      ticketCount: 4,
      upcomingCount: 3,
      pastCount: 1,
      subtotalFormatted: "$20,350.00 MXN",
      feesAndVatFormatted: "$792.86 MXN",
      totalPaidFormatted: "$21,142.86 MXN",
    });

    const emptySummary = computeWalletOrderSummary([]);
    expect(emptySummary).toEqual({
      ticketCount: 0,
      upcomingCount: 0,
      pastCount: 0,
      subtotalFormatted: "$0.00 MXN",
      feesAndVatFormatted: "$0.00 MXN",
      totalPaidFormatted: "$0.00 MXN",
    });
  });

  it("AUD1-07: gates demo ticket fallback strictly to dev or loopback ?demo=1 and parses authenticated /api/v1/me/tickets payloads safely", () => {
    // Nunca permite fallback demo en producción ni con ?demo=1
    expect(
      isDemoFallbackEligible({ isDev: false, demoRequested: false, hostname: "eventos.now" }),
    ).toBe(false);
    expect(
      isDemoFallbackEligible({ isDev: false, demoRequested: true, hostname: "eventos.now" }),
    ).toBe(false);
    expect(
      isDemoFallbackEligible({ isDev: false, demoRequested: true, hostname: "boletos.solaris.mx" }),
    ).toBe(false);
    expect(
      isDemoFallbackEligible({ isDev: false, demoRequested: false, hostname: "localhost" }),
    ).toBe(false);

    // Permitido solo en dev o ?demo=1 explícito en loopback local (preview/test)
    expect(
      isDemoFallbackEligible({ isDev: true, demoRequested: false, hostname: "localhost" }),
    ).toBe(true);
    expect(
      isDemoFallbackEligible({ isDev: false, demoRequested: true, hostname: "localhost" }),
    ).toBe(true);
    expect(
      isDemoFallbackEligible({ isDev: false, demoRequested: true, hostname: "127.0.0.1" }),
    ).toBe(true);

    // Respuesta vacía válida -> [] (jamás null ni fallback demo)
    expect(parseWalletTicketsResponse({ tickets: [] })).toEqual([]);
    expect(parseWalletTicketsResponse(null)).toBeNull();
    expect(parseWalletTicketsResponse({ invalid: true })).toBeNull();

    // Parseo compatible con WalletTicketPass y alias TicketPassDTO
    const parsed = parseWalletTicketsResponse({
      tickets: [
        {
          ticketId: "019b04a2-8c1e-7a21-b410-9f4a20269901",
          orderCode: "EV-2026-9901",
          eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
          eventSlug: "solaris-sessions-vinicola-el-marques",
          eventTitle: "Solaris Sessions · Real API Ticket",
          tierName: "VIP Mesa",
          holderName: "Carlos Rivera",
          venueName: "Vinícola El Marqués",
          startsAtIso: "2026-12-19T22:00:00.000Z",
          serialNumber: "EV-9901-API",
          uiStatus: "vip-table",
          qrPayloadV1: DEMO_WALLET_TICKETS[0]!.qrPayload,
          subtotalCents: 100_000,
          serviceFeeCents: 6_000,
          vatCents: 960,
          totalPaidCents: 106_960,
        },
        {
          // Malformed entry sin qrPayload se descarta
          id: "bad-ticket",
          eventTitle: "Incomplete",
        },
      ],
    });
    expect(parsed).toHaveLength(1);
    expect(parsed?.[0]).toMatchObject({
      id: "019b04a2-8c1e-7a21-b410-9f4a20269901",
      eventTitle: "Solaris Sessions · Real API Ticket",
      tierLabel: "VIP Mesa",
      venue: "Vinícola El Marqués",
      shortCode: "EV-9901-API",
      status: "vip-table",
      scope: "upcoming",
      month: "DIC",
      day: "19",
      totalPaidCents: 106_960,
    });
  });
});
