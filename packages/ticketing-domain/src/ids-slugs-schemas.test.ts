import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  RESERVED_SLUGS,
  SLUG_REGEX,
  bytesToUuid,
  cashlessDebitRequestSchema,
  checkoutIntentRequestSchema,
  createHoldRequestSchema,
  feeSimulateRequestSchema,
  generateUuidV7,
  isValidUuid,
  normalizeSlug,
  projectTicketPassStatus,
  realtimeClientFrameSchema,
  realtimeServerFrameSchema,
  seatLockRequestSchema,
  slugStringSchema,
  staffCheckinBatchSchema,
  uuidToBytes,
  validateSlug,
} from "./index";

describe("ids.ts — UUIDv7 RFC 9562 monotonic ordering", () => {
  it("generates strictly monotonic, RFC 9562 compliant UUIDv7 across 5,000 burst calls", () => {
    const fixedMs = Date.now() + 100_000;
    let prev = "";
    for (let i = 0; i < 5_000; i += 1) {
      const id = generateUuidV7(fixedMs);
      expect(isValidUuid(id)).toBe(true);
      const bytes = uuidToBytes(id);
      expect((bytes[6]! & 0xf0) >>> 4).toBe(7); // version 7
      expect((bytes[8]! & 0xc0) >>> 6).toBe(2); // variant 10
      expect(bytesToUuid(bytes)).toBe(id);
      if (prev) {
        expect(id > prev).toBe(true);
      }
      prev = id;
    }

    expect(() => generateUuidV7(-1)).toThrow(RangeError);
    expect(() => generateUuidV7(0xffff_ffff_ffff + 1)).toThrow(RangeError);
    expect(() => bytesToUuid(new Uint8Array(8))).toThrow(RangeError);
    expect(() => uuidToBytes("not-a-uuid")).toThrow(RangeError);
  });

  it("isolates explicit timestamps from wall-clock state and throws RangeError on 48-bit overflow", () => {
    const extractTimestampMs = (uuid: string): number => {
      const b = uuidToBytes(uuid);
      return (
        b[0]! * 0x10000000000 +
        b[1]! * 0x100000000 +
        ((b[2]! << 24) >>> 0) +
        (b[3]! << 16) +
        (b[4]! << 8) +
        b[5]!
      );
    };

    // Un timestamp futuro explícito NO envenena llamadas de reloj real (`generateUuidV7()`)
    const farFutureMs = Date.now() + 365 * 24 * 60 * 60 * 1000;
    const futureId = generateUuidV7(farFutureMs);
    expect(extractTimestampMs(futureId)).toBe(farFutureMs);

    const beforeWall = Date.now();
    let prevWall = "";
    for (let i = 0; i < 64; i += 1) {
      const wallId = generateUuidV7();
      const wallTs = extractTimestampMs(wallId);
      expect(wallTs).toBeGreaterThanOrEqual(beforeWall);
      expect(wallTs).toBeLessThan(farFutureMs);
      if (prevWall) {
        expect(wallId > prevWall).toBe(true);
      }
      prevWall = wallId;
    }

    // Cambiar a un timestamp explícito previo conserva su valor exacto sin quedar clavado al futuro
    const historicalMs = 1_700_000_000_000;
    expect(extractTimestampMs(generateUuidV7(historicalMs))).toBe(historicalMs);

    // Desbordamiento sobre MAX_48BIT_MS durante ráfaga lanza RangeError (nunca envuelve a 1970)
    expect(() => {
      for (let i = 0; i < 4_100; i += 1) {
        generateUuidV7(0xffff_ffff_ffff);
      }
    }).toThrow(RangeError);
  });
});

describe("slugs.ts — Strict URL slug validation & reserved route protection", () => {
  it("blocks every reserved system/taxonomy slug and normalizes Spanish diacritics", () => {
    for (const reserved of RESERVED_SLUGS) {
      if (reserved.length >= 3) {
        expect(validateSlug(reserved)).toEqual({ ok: false, reason: "reserved" });
        expect(slugStringSchema.safeParse(reserved).success).toBe(false);
      }
    }
    expect(slugStringSchema.safeParse("afrodise-helipad-cdmx").success).toBe(true);
    expect(slugStringSchema.safeParse("a".repeat(81)).success).toBe(false);
    expect(normalizeSlug("  ¡Fiesta Electrónica CDMX 2026!  ")).toBe("fiesta-electronica-cdmx-2026");
    expect(validateSlug("afrodise-helipad-cdmx")).toEqual({ ok: true, slug: "afrodise-helipad-cdmx" });
    expect(validateSlug("ab")).toEqual({ ok: false, reason: "too_short" });
    expect(validateSlug("a".repeat(81))).toEqual({ ok: false, reason: "too_long" });
    expect(validateSlug("Bad_Slug!")).toEqual({ ok: false, reason: "invalid_chars" });
  });

  it("guarantees every normalized non-empty slug of length >= 3 matches SLUG_REGEX", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 140 }), (raw) => {
        const norm = normalizeSlug(raw);
        if (norm.length > 0) {
          expect(SLUG_REGEX.test(norm)).toBe(true);
          expect(norm.length).toBeLessThanOrEqual(80);
        }
      }),
      { numRuns: 1_000 },
    );
  });
});

describe("schemas/index.ts — Zod API/WS contracts & TicketPass UI state projection", () => {
  it("projects all PostgreSQL (tickets.status, ticket_types.kind) states deterministically to @eventos/ui", () => {
    expect(projectTicketPassStatus("checked_in", "general")).toBe("scanned");
    expect(projectTicketPassStatus("transferred", "table")).toBe("transferred");
    expect(projectTicketPassStatus("revoked", "general")).toBe("revoked");
    expect(projectTicketPassStatus("refunded", "table")).toBe("revoked");
    expect(projectTicketPassStatus("valid", "cortesia")).toBe("courtesy");
    expect(projectTicketPassStatus("valid", "table")).toBe("vip-table");
    expect(projectTicketPassStatus("valid", "general")).toBe("valid");
    expect(projectTicketPassStatus("resale_listed", "table")).toBe("valid");
    expect(projectTicketPassStatus("resale_listed", "seated")).toBe("valid");
  });

  it("validates canonical REST/WS payloads strictly and blocks Tier Rojo abuse vectors", () => {
    const id = generateUuidV7();
    const id2 = generateUuidV7();
    const id3 = generateUuidV7();

    expect(
      feeSimulateRequestSchema.parse({
        items: [{ kind: "general", unitPriceCents: 100_000, qty: 2 }],
        method: "spei",
      }).feeBearer,
    ).toBe("buyer");

    // Paid courtesy rejected at schema boundary
    expect(
      feeSimulateRequestSchema.safeParse({
        items: [{ kind: "cortesia", unitPriceCents: 50_000, qty: 1 }],
        method: "card",
      }).success,
    ).toBe(false);

    // feeBearer="split" without splitBuyerBps rejected
    expect(
      feeSimulateRequestSchema.safeParse({
        items: [{ kind: "general", unitPriceCents: 50_000, qty: 1 }],
        method: "card",
        feeBearer: "split",
      }).success,
    ).toBe(false);

    // Valid split accepted
    expect(
      feeSimulateRequestSchema.safeParse({
        items: [{ kind: "general", unitPriceCents: 50_000, qty: 1 }],
        method: "card",
        feeBearer: "split",
        splitBuyerBps: 5_000,
      }).success,
    ).toBe(true);

    // Valid hold with matching seat count & unique IDs
    expect(
      createHoldRequestSchema.safeParse({
        eventId: id,
        items: [
          { releaseId: id, qty: 2, inventoryUnitIds: [id2, id3] },
          { releaseId: id2, qty: 1 },
        ],
        rpCode: "sofia-cdmx",
      }).success,
    ).toBe(true);

    // Mismatched inventoryUnitIds.length vs qty rejected
    expect(
      createHoldRequestSchema.safeParse({
        eventId: id,
        items: [{ releaseId: id, qty: 1, inventoryUnitIds: [id2, id3] }],
      }).success,
    ).toBe(false);

    // Duplicate inventoryUnitId across hold rejected
    expect(
      createHoldRequestSchema.safeParse({
        eventId: id,
        items: [{ releaseId: id, qty: 2, inventoryUnitIds: [id2, id2] }],
      }).success,
    ).toBe(false);

    expect(
      seatLockRequestSchema.safeParse({ eventId: id, holdToken: id, inventoryUnitId: id }).success,
    ).toBe(true);

    expect(
      checkoutIntentRequestSchema.safeParse({
        orderId: id,
        holdToken: id,
        method: "apple_pay",
        expectedTotalCents: 110_904,
        buyer: {
          fullName: "Sofía Mendoza",
          email: "sofia@eventos.now",
          phoneE164: "+525512345678",
          customAnswers: { talla: "M", edad: 27, newsletter: true },
        },
        analytics: { eventId: id },
      }).success,
    ).toBe(true);

    // Public checkout rejects method="cash"
    expect(
      checkoutIntentRequestSchema.safeParse({
        orderId: id,
        holdToken: id,
        method: "cash",
        expectedTotalCents: 10_000,
        buyer: { fullName: "A", email: "a@b.mx" },
        analytics: { eventId: id },
      }).success,
    ).toBe(false);

    // Public checkout rejects method="free" when expectedTotalCents > 0
    expect(
      checkoutIntentRequestSchema.safeParse({
        orderId: id,
        holdToken: id,
        method: "free",
        expectedTotalCents: 100,
        buyer: { fullName: "A", email: "a@b.mx" },
        analytics: { eventId: id },
      }).success,
    ).toBe(false);

    // Reject extra unexpected keys (.strict()) both top-level and nested
    expect(
      checkoutIntentRequestSchema.safeParse({
        orderId: id,
        holdToken: id,
        method: "spei",
        expectedTotalCents: 100,
        buyer: { fullName: "A", email: "a@b.mx", isAdmin: true },
        analytics: { eventId: id },
      }).success,
    ).toBe(false);

    // Reject DoS customAnswers (> 30 keys)
    const bigAnswers: Record<string, string> = {};
    for (let i = 0; i < 31; i += 1) bigAnswers[`k${i}`] = "v";
    expect(
      checkoutIntentRequestSchema.safeParse({
        orderId: id,
        holdToken: id,
        method: "spei",
        expectedTotalCents: 100,
        buyer: { fullName: "A", email: "a@b.mx", customAnswers: bigAnswers },
        analytics: { eventId: id },
      }).success,
    ).toBe(false);

    // Staff batch aligned with api-contracts.md (`nonceB64` Base64URL 11 chars)
    expect(
      staffCheckinBatchSchema.safeParse({
        deviceId: "iphone-puerta-1",
        scans: [
          {
            clientScanId: id,
            ticketId: id,
            nonceB64: "AbCdEf01_-9",
            scannedAtDevice: "2026-12-18T22:05:00-06:00",
            offlineMode: true,
            localResult: "accepted",
          },
        ],
      }).success,
    ).toBe(true);

    // Invalid non-Base64URL nonceB64 rejected
    expect(
      staffCheckinBatchSchema.safeParse({
        deviceId: "iphone-puerta-1",
        scans: [
          {
            clientScanId: id,
            ticketId: id,
            nonceB64: "not valid!!",
            scannedAtDevice: "2026-12-18T22:05:00-06:00",
            offlineMode: false,
            localResult: "accepted",
          },
        ],
      }).success,
    ).toBe(false);

    // Online cashless debit allowed without deviceSig
    expect(
      cashlessDebitRequestSchema.safeParse({
        eventId: id,
        ticketId: id,
        amountCents: 18_000,
        itemsSummary: "2x Mezcal Tonic",
        idempotencyKey: id,
      }).success,
    ).toBe(true);

    // Offline cashless debit MUST include deviceSig (T7 / RF-13)
    expect(
      cashlessDebitRequestSchema.safeParse({
        eventId: id,
        ticketId: id,
        amountCents: 18_000,
        itemsSummary: "2x Mezcal Tonic",
        idempotencyKey: id,
        offlineMode: true,
      }).success,
    ).toBe(false);

    expect(
      cashlessDebitRequestSchema.safeParse({
        eventId: id,
        ticketId: id,
        amountCents: 18_000,
        itemsSummary: "2x Mezcal Tonic",
        idempotencyKey: id,
        offlineMode: true,
        deviceSig: "sig_device_ed25519_verified_placeholder",
      }).success,
    ).toBe(true);

    expect(
      realtimeServerFrameSchema.safeParse({ t: "seat_delta", seq: 42, changes: [[id, "h"]] }).success,
    ).toBe(true);
    expect(realtimeClientFrameSchema.safeParse({ t: "ping", ts: Date.now() }).success).toBe(true);
  });
});
