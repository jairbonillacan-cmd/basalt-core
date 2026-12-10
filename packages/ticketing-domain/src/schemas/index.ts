/**
 * Contratos Zod canónicos (docs/architecture/api-contracts.md) y proyección determinista
 * de estados PostgreSQL -> UI (@eventos/ui TicketPassStatus).
 */

import { z } from "zod";
import { RESERVED_SLUGS, SLUG_REGEX } from "../slugs";

export { z };

export const uuidSchema = z.string().uuid();
export const nonNegativeIntCentsSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const bpsSchema = z.number().int().min(0).max(10_000);
export const e164PhoneSchema = z.string().regex(/^\+[1-9][0-9]{7,14}$/, "Teléfono E.164 inválido");
export const slugStringSchema = z
  .string()
  .min(3)
  .max(80)
  .regex(SLUG_REGEX, "Slug inválido")
  .refine((slug) => !RESERVED_SLUGS.has(slug), "Slug reservado del sistema");

export const lineItemKindSchema = z.enum(["general", "seated", "table", "cortesia", "addon"]);
export const paymentMethodSchema = z.enum([
  "card",
  "apple_pay",
  "google_pay",
  "spei",
  "mp_wallet",
  "oxxo",
  "cash",
  "free",
]);
export const publicCheckoutMethodSchema = z.enum([
  "card",
  "apple_pay",
  "google_pay",
  "spei",
  "mp_wallet",
  "oxxo",
  "free",
]);
export const feeBearerSchema = z.enum(["buyer", "organizer", "split"]);

export const dbTicketStatusSchema = z.enum([
  "valid",
  "checked_in",
  "transferred",
  "resale_listed",
  "refunded",
  "revoked",
]);
export type DbTicketStatus = z.infer<typeof dbTicketStatusSchema>;

export const uiTicketPassStatusSchema = z.enum([
  "valid",
  "scanned",
  "courtesy",
  "vip-table",
  "transferred",
  "revoked",
]);
export type UiTicketPassStatus = z.infer<typeof uiTicketPassStatusSchema>;

/**
 * Proyección canónica PostgreSQL (tickets.status + ticket_types.kind) -> @eventos/ui TicketPassStatus
 * Ver docs/architecture/api-contracts.md §5.
 */
export function projectTicketPassStatus(
  dbStatus: DbTicketStatus,
  ticketKind: z.infer<typeof lineItemKindSchema>,
): UiTicketPassStatus {
  if (dbStatus === "checked_in") return "scanned";
  if (dbStatus === "transferred") return "transferred";
  if (dbStatus === "revoked" || dbStatus === "refunded") return "revoked";
  if (dbStatus === "valid" && ticketKind === "cortesia") return "courtesy";
  if (dbStatus === "valid" && ticketKind === "table") return "vip-table";
  return "valid";
}

export const feeSimulateRequestSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            kind: lineItemKindSchema,
            unitPriceCents: nonNegativeIntCentsSchema,
            qty: z.number().int().min(1).max(50),
          })
          .strict()
          .refine(
            (item) => item.kind !== "cortesia" || item.unitPriceCents === 0,
            "Las cortesías deben tener unitPriceCents === 0",
          ),
      )
      .min(1)
      .max(20),
    method: paymentMethodSchema,
    feeBearer: feeBearerSchema.default("buyer"),
    splitBuyerBps: bpsSchema.optional(),
    discountCents: nonNegativeIntCentsSchema.default(0),
  })
  .strict()
  .refine(
    (data) => data.feeBearer !== "split" || data.splitBuyerBps !== undefined,
    'feeBearer="split" requiere splitBuyerBps',
  );

export const createHoldRequestSchema = z
  .object({
    eventId: uuidSchema,
    items: z
      .array(
        z
          .object({
            releaseId: uuidSchema,
            qty: z.number().int().min(1).max(50),
            inventoryUnitIds: z.array(uuidSchema).max(50).optional(),
          })
          .strict()
          .refine(
            (item) =>
              item.inventoryUnitIds === undefined ||
              item.inventoryUnitIds.length === 0 ||
              item.inventoryUnitIds.length === item.qty,
            "inventoryUnitIds debe coincidir exactamente con qty",
          ),
      )
      .min(1)
      .max(20),
    promoCode: z.string().trim().min(2).max(40).optional(),
    rpCode: z.string().trim().regex(/^[a-z0-9_-]{3,40}$/i).optional(),
  })
  .strict()
  .refine((data) => {
    const seen = new Set<string>();
    for (const item of data.items) {
      if (!item.inventoryUnitIds) continue;
      for (const unitId of item.inventoryUnitIds) {
        if (seen.has(unitId)) return false;
        seen.add(unitId);
      }
    }
    return true;
  }, "No se permiten inventoryUnitIds duplicados en el mismo hold");

export const seatLockRequestSchema = z
  .object({
    eventId: uuidSchema,
    holdToken: uuidSchema,
    inventoryUnitId: uuidSchema,
  })
  .strict();

const customAnswersSchema = z
  .record(
    z.string().min(1).max(64),
    z.union([z.string().max(500), z.boolean(), z.number().finite()]),
  )
  .refine((rec) => Object.keys(rec).length <= 30, "Máximo 30 respuestas personalizadas");

export const checkoutIntentRequestSchema = z
  .object({
    orderId: uuidSchema,
    holdToken: uuidSchema,
    method: publicCheckoutMethodSchema,
    expectedTotalCents: nonNegativeIntCentsSchema,
    buyer: z
      .object({
        fullName: z.string().trim().min(1).max(120),
        email: z.string().trim().email().max(254),
        phoneE164: e164PhoneSchema.optional(),
        marketingOptIn: z.boolean().default(false),
        customAnswers: customAnswersSchema.optional(),
      })
      .strict(),
    analytics: z
      .object({
        eventId: uuidSchema,
        fbp: z.string().max(128).optional(),
        fbc: z.string().max(256).optional(),
      })
      .strict(),
  })
  .strict()
  .refine(
    (data) => data.method !== "free" || data.expectedTotalCents === 0,
    'method="free" solo es permitido cuando expectedTotalCents === 0',
  );

export const staffCheckinBatchSchema = z
  .object({
    deviceId: z.string().trim().min(4).max(120),
    scans: z
      .array(
        z
          .object({
            clientScanId: uuidSchema,
            ticketId: uuidSchema,
            nonceB64: z.string().regex(/^[A-Za-z0-9_-]{11}$/, "nonceB64 Base64URL inválido"),
            scannedAtDevice: z.string().datetime({ offset: true }),
            offlineMode: z.boolean(),
            localResult: z.enum(["accepted", "duplicate", "revoked", "invalid_sig", "wrong_event"]),
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict();

export const cashlessDebitRequestSchema = z
  .object({
    eventId: uuidSchema,
    ticketId: uuidSchema,
    amountCents: z.number().int().min(100).max(5_000_000),
    itemsSummary: z.string().trim().min(1).max(240),
    idempotencyKey: uuidSchema,
    offlineMode: z.boolean().default(false),
    deviceSig: z.string().min(16).max(256).optional(),
  })
  .strict()
  .refine(
    (data) => !data.offlineMode || data.deviceSig !== undefined,
    "Los débitos Cashless en modo offline requieren deviceSig",
  );

export const apiErrorEnvelopeSchema = z
  .object({
    error: z
      .object({
        code: z.string().min(2).max(64),
        message: z.string().min(1).max(400),
        retryable: z.boolean(),
        request_id: uuidSchema,
        details: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();

export const realtimeServerFrameSchema = z.discriminatedUnion("t", [
  z
    .object({
      t: z.literal("hello"),
      shard: z.number().int().min(0),
      seq: z.number().int().min(0),
      serverTimeMs: z.number().int(),
    })
    .strict(),
  z
    .object({
      t: z.literal("seat_delta"),
      seq: z.number().int().min(0),
      changes: z.array(z.tuple([uuidSchema, z.enum(["a", "h", "s", "b"])])),
    })
    .strict(),
  z
    .object({
      t: z.literal("release_delta"),
      seq: z.number().int().min(0),
      releases: z.array(z.tuple([uuidSchema, z.number().int().min(0), z.string()])),
    })
    .strict(),
  z.object({ t: z.literal("resync_required"), seq: z.number().int().min(0) }).strict(),
  z
    .object({
      t: z.literal("queue_state"),
      position: z.number().int().min(0),
      aheadEstimate: z.number().int().min(0),
      etaSeconds: z.number().int().min(0),
      dropLive: z.boolean(),
    })
    .strict(),
  z
    .object({
      t: z.literal("queue_pass"),
      token: z.string().min(16),
      expiresAt: z.string().datetime({ offset: true }),
    })
    .strict(),
  z.object({ t: z.literal("pong"), ts: z.number().int() }).strict(),
]);

export const realtimeClientFrameSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("ping"), ts: z.number().int() }).strict(),
  z.object({ t: z.literal("ack"), seq: z.number().int().min(0) }).strict(),
]);

export type RealtimeServerFrame = z.infer<typeof realtimeServerFrameSchema>;
export type RealtimeClientFrame = z.infer<typeof realtimeClientFrameSchema>;
