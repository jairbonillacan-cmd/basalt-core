/**
 * F1-005 (🔴 Tier Rojo) — API de Evento Público, Auto-Advance de Fases, Promos (2x1 + Códigos),
 * Carrito Mixto (Mesa VIP + General) y Holds Atómicos de 10 minutos (`600_000 ms`).
 *
 * Cumple RF-02, RF-04, ADR-004, ADR-005, ADR-010 y api-contracts.md §2.2–§2.3:
 * - Todo cálculo monetario delega al 100 % en `@eventos/ticketing-domain` (`Cents` BIGINT, IVA 16 %, cero float).
 * - `POST /api/v1/holds` protegido con `requireTurnstile({ expectedAction: "create_hold" })` + `Idempotency-Key` + Zod estricto.
 * - Adaptador `InventoryCoordinatorAdapter` alineado 1:1 con `InventoryCoordinatorDO` (`createHold`, `releaseHold`, `getAvailability`, `runAlarm`).
 * - Verificación anti-IDOR en tiempo constante (SHA-256 + XOR acumulador) en `GET/DELETE /api/v1/holds/:holdId`.
 * - Cero `Math.random()`, cero `any`, cero secretos en respuestas o logs.
 */

import {
  MoneyDomainError,
  ZERO_CENTS,
  addCents,
  basisPoints,
  calculateOrderBreakdown,
  cents,
  createHoldRequestSchema,
  encodeBase64Url,
  formatMxnCents,
  generateUuidV7,
  isValidUuid,
  publicCheckoutMethodSchema,
  roundBps,
  subCents,
  toSafeNumber,
  validateSlug,
  type Cents,
  type FeeBearer,
  type LineItemKind,
  type OrderPricingBreakdown,
  type PaymentMethod,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  InMemoryTurnstileReplayStore,
  requireTurnstile,
  type TurnstileAppEnv,
  type TurnstileFetchLike,
  type TurnstileReplayStore,
} from "../../middleware/turnstile";
import { queryCatalog } from "./catalog";
import type { CheckoutStore } from "./checkout";

export const HOLD_TTL_SECONDS = 600;
export const HOLD_TTL_MS = HOLD_TTL_SECONDS * 1_000;

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{6,128}$/;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_IDEMPOTENCY_ENTRIES = 10_000;
const MAX_STORED_HOLDS = 20_000;
const ORDER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const TEXT_ENCODER = new TextEncoder();

type ReleasePhaseStatus = "active" | "scheduled" | "sold_out" | "ended" | "paused";
type AvailabilityUrgency = "available" | "low" | "sold_out";

interface EventReleaseDefinition {
  readonly id: string;
  readonly ticketTypeId: string;
  readonly name: string;
  readonly priceCents: number;
  readonly capacity: number;
  readonly initialSoldCount: number;
  readonly minPerOrder: number;
  readonly maxPerOrder: number;
  readonly sortOrder: number;
  readonly autoAdvance: boolean;
  readonly promo2x1: boolean;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly manualStatus?: "paused" | "ended" | undefined;
  readonly note: string;
}

interface EventTicketTypeDefinition {
  readonly id: string;
  readonly name: string;
  readonly kind: Extract<LineItemKind, "general" | "seated" | "table" | "cortesia" | "addon">;
  readonly description: string;
  readonly seatsPerUnit: number;
  readonly sortOrder: number;
  readonly releases: readonly EventReleaseDefinition[];
}

interface EventPromoCodeDefinition {
  readonly code: string;
  readonly discountType: "percent_bps" | "fixed_cents";
  readonly discountValue: bigint;
  readonly appliesToTypeIds: readonly string[] | null;
  readonly minPurchaseCents: Cents;
  readonly maxRedemptions: number | null;
  readonly initialRedemptions?: number | undefined;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly isActive: boolean;
  readonly label: string;
}

export interface EventCatalogDefinition {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly subtitle: string;
  readonly description: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timezone: string;
  readonly dateLabel: string;
  readonly ageRestriction: string;
  readonly venue: {
    readonly name: string;
    readonly addressLine: string;
    readonly cityLabel: string;
    readonly stateLabel: string;
    readonly postalCode: string;
    readonly countryCode: "MX";
  };
  readonly citySlug: string;
  readonly cityLabel: string;
  readonly categorySlug: string;
  readonly categoryLabel: string;
  readonly organizer: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly trustTier: 1 | 2 | 3;
  };
  readonly status: "published" | "sold_out" | "past" | "cancelled";
  readonly waitingRoomActive?: boolean | undefined;
  readonly imageSrc: string;
  readonly imageAlt: string;
  readonly accentColor: string;
  readonly currency: "MXN";
  readonly allowMixedCart: boolean;
  readonly maxTicketsPerOrder: number;
  readonly feeBearer: FeeBearer;
  readonly feeSplitBuyerBps?: number | undefined;
  readonly lineup: readonly string[];
  readonly ticketTypes: readonly EventTicketTypeDefinition[];
  readonly promoCodes: readonly EventPromoCodeDefinition[];
}

interface InventoryHoldItem {
  readonly releaseId: string;
  readonly qty: number;
  readonly unitIds?: readonly string[] | undefined;
}

interface InventoryCreateHoldInput {
  readonly eventId: string;
  readonly holdToken: string;
  readonly sessionId: string;
  readonly items: readonly InventoryHoldItem[];
  readonly ttlSeconds: number;
}

type InventoryCreateHoldResult =
  | { readonly ok: true; readonly expiresAt: string; readonly seq: number }
  | {
      readonly ok: false;
      readonly code: "HOLD_SOLD_OUT" | "SEAT_ALREADY_HELD" | "INVALID_HOLD_REQUEST";
      readonly conflictUnitId?: string | undefined;
    };

interface InventoryReleaseAvailability {
  readonly releaseId: string;
  readonly capacity: number;
  readonly soldCount: number;
  readonly heldCount: number;
  readonly remaining: number;
}

interface InventoryAvailabilitySnapshot {
  readonly seq: number;
  readonly activeHoldsCount: number;
  readonly releases: readonly InventoryReleaseAvailability[];
  readonly nextAlarmAtMs?: number | null | undefined;
}

/**
 * Contrato alineado 1:1 con `InventoryCoordinatorDO` (`apps/realtime-engine/src/inventory-coordinator-do.ts`).
 */
export interface InventoryCoordinatorAdapter {
  createHold(input: InventoryCreateHoldInput): Promise<InventoryCreateHoldResult>;
  releaseHold(
    eventId: string,
    holdToken: string,
  ): Promise<{ readonly released: boolean; readonly seq: number }>;
  markHoldSold?(
    eventId: string,
    holdToken: string,
    orderId: string,
  ): Promise<{ readonly finalized: boolean; readonly seq: number }>;
  extendInventoryHold?(
    eventId: string,
    holdToken: string,
    newTtlSeconds: number,
  ): Promise<{ readonly extended: boolean; readonly expiresAtMs?: number | undefined; readonly reason?: string | undefined }>;
  restoreSoldUnits?(
    eventId: string,
    items: readonly { readonly releaseId: string; readonly qty: number }[],
  ): Promise<{ readonly restored: boolean; readonly seq: number }>;
  getAvailability(eventId: string): Promise<InventoryAvailabilitySnapshot>;
  runAlarm?(
    eventId: string,
  ): Promise<{ readonly expiredHoldTokens: readonly string[]; readonly seq: number }>;
}

interface RealtimeServiceBindingLike {
  createHold(input: {
    readonly eventId: string;
    readonly holdToken: string;
    readonly sessionId: string;
    readonly items: ReadonlyArray<{
      readonly releaseId: string;
      readonly qty: number;
      readonly unitIds?: readonly string[];
    }>;
    readonly ttlSeconds: number;
  }): Promise<InventoryCreateHoldResult>;
  releaseHold(
    eventId: string,
    holdToken: string,
  ): Promise<{ readonly released: boolean; readonly seq: number }>;
  markHoldSold?(
    eventId: string,
    holdToken: string,
    orderId: string,
  ): Promise<{ readonly finalized: boolean; readonly seq: number }>;
  extendInventoryHold?(
    eventId: string,
    holdToken: string,
    newTtlSeconds: number,
  ): Promise<{ readonly extended: boolean; readonly expiresAtMs?: number | undefined; readonly reason?: string | undefined }>;
  restoreSoldUnits?(
    eventId: string,
    items: readonly { readonly releaseId: string; readonly qty: number }[],
  ): Promise<{ readonly restored: boolean; readonly seq: number }>;
  getEventSnapshot(eventId: string): Promise<{
    readonly seq: number;
    readonly activeHoldsCount: number;
    readonly releases: readonly InventoryReleaseAvailability[];
  }>;
}

interface StoredDoRelease {
  capacity: number;
  soldCount: number;
  heldCount: number;
}

interface StoredDoActiveHold {
  readonly holdToken: string;
  readonly sessionId: string;
  readonly items: readonly InventoryHoldItem[];
  expiresAtMs: number;
}

interface StoredDoEventState {
  seq: number;
  nextAlarmAtMs: number | null;
  readonly releases: Map<string, StoredDoRelease>;
  readonly unitHolds: Map<string, string>;
  readonly soldUnits: Set<string>;
  readonly activeHolds: Map<string, StoredDoActiveHold>;
  readonly finalizedHolds: Map<string, { readonly orderId: string; readonly seq: number }>;
}

/**
 * Adaptador determinista en memoria que replica 1:1 las invariantes single-thread de `InventoryCoordinatorDO`
 * (cero sobreventa, `CHECK sold + held <= capacity`, alarma única `MIN(expires_at)` y liberación en lote).
 */
export class InMemoryInventoryCoordinatorAdapter implements InventoryCoordinatorAdapter {
  private readonly events = new Map<string, StoredDoEventState>();
  private readonly nowFn: () => number;
  private readonly onExpiredCallback?: ((eventId: string, holdTokens: readonly string[]) => void) | undefined;

  constructor(options: {
    readonly events: readonly EventCatalogDefinition[];
    readonly now?: (() => number) | undefined;
    readonly onExpired?: ((eventId: string, holdTokens: readonly string[]) => void) | undefined;
  }) {
    this.nowFn = options.now ?? (() => Date.now());
    this.onExpiredCallback = options.onExpired;
    for (const ev of options.events) {
      this.seedEvent(ev);
    }
  }

  private seedEvent(event: EventCatalogDefinition): void {
    const existing = this.events.get(event.id);
    if (existing) {
      for (const tt of event.ticketTypes) {
        for (const rel of tt.releases) {
          const prev = existing.releases.get(rel.id);
          if (prev) {
            prev.capacity = Math.max(rel.capacity, prev.soldCount + prev.heldCount);
          } else {
            existing.releases.set(rel.id, {
              capacity: rel.capacity,
              soldCount: rel.initialSoldCount,
              heldCount: 0,
            });
          }
        }
      }
      return;
    }

    const releases = new Map<string, StoredDoRelease>();
    for (const tt of event.ticketTypes) {
      for (const rel of tt.releases) {
        releases.set(rel.id, {
          capacity: rel.capacity,
          soldCount: rel.initialSoldCount,
          heldCount: 0,
        });
      }
    }
    this.events.set(event.id, {
      seq: 0,
      nextAlarmAtMs: null,
      releases,
      unitHolds: new Map(),
      soldUnits: new Set(),
      activeHolds: new Map(),
      finalizedHolds: new Map(),
    });
  }

  upsertEvent(event: EventCatalogDefinition): void {
    this.seedEvent(event);
  }

  private recomputeNextAlarm(state: StoredDoEventState): void {
    let minExp: number | null = null;
    for (const hold of state.activeHolds.values()) {
      if (minExp === null || hold.expiresAtMs < minExp) {
        minExp = hold.expiresAtMs;
      }
    }
    state.nextAlarmAtMs = minExp;
  }

  private releaseHoldSync(state: StoredDoEventState, holdToken: string): boolean {
    const hold = state.activeHolds.get(holdToken);
    if (!hold) return false;

    for (const item of hold.items) {
      const rel = state.releases.get(item.releaseId);
      if (rel) {
        rel.heldCount = Math.max(0, rel.heldCount - item.qty);
      }
      if (item.unitIds) {
        for (const unitId of item.unitIds) {
          if (state.unitHolds.get(unitId) === holdToken) {
            state.unitHolds.delete(unitId);
          }
        }
      }
    }

    state.activeHolds.delete(holdToken);
    state.seq += 1;
    return true;
  }

  private expireDueHoldsSync(eventId: string, state: StoredDoEventState): readonly string[] {
    const nowMs = this.nowFn();
    if (state.nextAlarmAtMs === null || nowMs < state.nextAlarmAtMs) {
      return [];
    }

    const expiredTokens: string[] = [];
    for (const hold of state.activeHolds.values()) {
      if (hold.expiresAtMs <= nowMs) {
        expiredTokens.push(hold.holdToken);
      }
    }
    for (const token of expiredTokens) {
      this.releaseHoldSync(state, token);
    }
    this.recomputeNextAlarm(state);
    if (expiredTokens.length > 0 && this.onExpiredCallback) {
      this.onExpiredCallback(eventId, expiredTokens);
    }
    return expiredTokens;
  }

  async createHold(input: InventoryCreateHoldInput): Promise<InventoryCreateHoldResult> {
    if (
      !input.holdToken ||
      !input.sessionId ||
      input.items.length === 0 ||
      !Number.isSafeInteger(input.ttlSeconds) ||
      input.ttlSeconds < 1 ||
      input.ttlSeconds > 3600
    ) {
      return { ok: false, code: "INVALID_HOLD_REQUEST" };
    }

    const state = this.events.get(input.eventId);
    if (!state) {
      return { ok: false, code: "HOLD_SOLD_OUT" };
    }

    // Sección crítica 100 % síncrona (cero await entre verificación y mutación)
    this.expireDueHoldsSync(input.eventId, state);

    // Prohibir reutilizar un holdToken ya vendido/finalizado (paridad con InventoryCoordinatorDO)
    if (state.finalizedHolds.has(input.holdToken)) {
      return { ok: false, code: "INVALID_HOLD_REQUEST" };
    }

    const existing = state.activeHolds.get(input.holdToken);
    if (existing) {
      if (existing.sessionId !== input.sessionId) {
        return { ok: false, code: "INVALID_HOLD_REQUEST" };
      }
      return {
        ok: true,
        expiresAt: new Date(existing.expiresAtMs).toISOString(),
        seq: state.seq,
      };
    }

    const uniqueUnits = new Set<string>();
    const qtyByRelease = new Map<string, number>();

    for (const item of input.items) {
      if (!Number.isSafeInteger(item.qty) || item.qty < 1 || item.qty > 50) {
        return { ok: false, code: "INVALID_HOLD_REQUEST" };
      }
      if (item.unitIds && item.unitIds.length > 0) {
        if (item.unitIds.length !== item.qty) {
          return { ok: false, code: "INVALID_HOLD_REQUEST" };
        }
        for (const unitId of item.unitIds) {
          if (uniqueUnits.has(unitId)) {
            return { ok: false, code: "INVALID_HOLD_REQUEST" };
          }
          uniqueUnits.add(unitId);
        }
      }
      qtyByRelease.set(item.releaseId, (qtyByRelease.get(item.releaseId) ?? 0) + item.qty);
    }

    // 1. Verificar TODA la capacidad antes de mutar cualquier contador
    for (const [releaseId, totalQty] of qtyByRelease.entries()) {
      const rel = state.releases.get(releaseId);
      if (!rel) {
        return { ok: false, code: "HOLD_SOLD_OUT" };
      }
      const remaining = rel.capacity - rel.soldCount - rel.heldCount;
      if (remaining < totalQty) {
        return { ok: false, code: "HOLD_SOLD_OUT" };
      }
    }

    // 2. Verificar TODOS los asientos/mesas antes de mutar (ni retenidos ni vendidos)
    for (const unitId of uniqueUnits) {
      if (state.unitHolds.has(unitId) || state.soldUnits.has(unitId)) {
        return { ok: false, code: "SEAT_ALREADY_HELD", conflictUnitId: unitId };
      }
    }

    // 3. Aplicar mutación atómica
    for (const [releaseId, totalQty] of qtyByRelease.entries()) {
      const rel = state.releases.get(releaseId)!;
      rel.heldCount += totalQty;
    }
    for (const unitId of uniqueUnits) {
      state.unitHolds.set(unitId, input.holdToken);
    }

    const nowMs = this.nowFn();
    const expiresAtMs = nowMs + input.ttlSeconds * 1_000;
    state.activeHolds.set(input.holdToken, {
      holdToken: input.holdToken,
      sessionId: input.sessionId,
      items: input.items,
      expiresAtMs,
    });
    state.seq += 1;
    this.recomputeNextAlarm(state);

    return {
      ok: true,
      expiresAt: new Date(expiresAtMs).toISOString(),
      seq: state.seq,
    };
  }

  async releaseHold(
    eventId: string,
    holdToken: string,
  ): Promise<{ readonly released: boolean; readonly seq: number }> {
    const state = this.events.get(eventId);
    if (!state) return { released: false, seq: 0 };
    if (state.finalizedHolds.has(holdToken)) {
      return { released: false, seq: state.seq };
    }

    this.expireDueHoldsSync(eventId, state);
    const released = this.releaseHoldSync(state, holdToken);
    if (released) {
      this.recomputeNextAlarm(state);
    }
    return { released, seq: state.seq };
  }

  async markHoldSold(
    eventId: string,
    holdToken: string,
    orderId: string,
  ): Promise<{ readonly finalized: boolean; readonly seq: number }> {
    const state = this.events.get(eventId);
    if (!state) return { finalized: false, seq: 0 };

    const already = state.finalizedHolds.get(holdToken);
    if (already) {
      return { finalized: already.orderId === orderId, seq: already.seq };
    }

    this.expireDueHoldsSync(eventId, state);

    const hold = state.activeHolds.get(holdToken);
    if (!hold) {
      return { finalized: false, seq: state.seq };
    }

    for (const item of hold.items) {
      const rel = state.releases.get(item.releaseId);
      if (rel) {
        rel.heldCount = Math.max(0, rel.heldCount - item.qty);
        rel.soldCount += item.qty;
      }
      if (item.unitIds) {
        for (const unitId of item.unitIds) {
          if (state.unitHolds.get(unitId) === holdToken) {
            state.unitHolds.delete(unitId);
          }
          state.soldUnits.add(unitId);
        }
      }
    }

    state.activeHolds.delete(holdToken);
    state.seq += 1;
    state.finalizedHolds.set(holdToken, { orderId, seq: state.seq });
    this.recomputeNextAlarm(state);
    return { finalized: true, seq: state.seq };
  }

  async extendInventoryHold(
    eventId: string,
    holdToken: string,
    newTtlSeconds: number,
  ): Promise<{
    readonly extended: boolean;
    readonly expiresAtMs?: number | undefined;
    readonly reason?: string | undefined;
  }> {
    const state = this.events.get(eventId);
    if (!state) return { extended: false, reason: "event_not_found" };
    if (!Number.isFinite(newTtlSeconds) || newTtlSeconds < 60 || newTtlSeconds > 86_400) {
      return { extended: false, reason: "invalid_ttl" };
    }
    this.expireDueHoldsSync(eventId, state);
    const hold = state.activeHolds.get(holdToken);
    if (!hold) {
      return { extended: false, reason: "hold_not_active" };
    }
    const candidateExpiresAtMs = this.nowFn() + Math.floor(newTtlSeconds) * 1_000;
    if (candidateExpiresAtMs > hold.expiresAtMs) {
      hold.expiresAtMs = candidateExpiresAtMs;
      this.recomputeNextAlarm(state);
    }
    return { extended: true, expiresAtMs: hold.expiresAtMs };
  }

  async restoreSoldUnits(
    eventId: string,
    items: readonly { readonly releaseId: string; readonly qty: number }[],
  ): Promise<{ readonly restored: boolean; readonly seq: number }> {
    const state = this.events.get(eventId);
    if (!state) return { restored: false, seq: 0 };
    let changed = false;
    for (const item of items) {
      const rel = state.releases.get(item.releaseId);
      if (rel && item.qty > 0) {
        rel.soldCount = Math.max(0, rel.soldCount - item.qty);
        changed = true;
      }
    }
    if (changed) {
      state.seq += 1;
    }
    return { restored: changed, seq: state.seq };
  }

  async getAvailability(eventId: string): Promise<InventoryAvailabilitySnapshot> {
    const state = this.events.get(eventId);
    if (!state) {
      return { seq: 0, activeHoldsCount: 0, releases: [], nextAlarmAtMs: null };
    }

    this.expireDueHoldsSync(eventId, state);
    const releases: InventoryReleaseAvailability[] = [];
    for (const [releaseId, rel] of state.releases.entries()) {
      releases.push({
        releaseId,
        capacity: rel.capacity,
        soldCount: rel.soldCount,
        heldCount: rel.heldCount,
        remaining: Math.max(0, rel.capacity - rel.soldCount - rel.heldCount),
      });
    }

    return {
      seq: state.seq,
      activeHoldsCount: state.activeHolds.size,
      releases,
      nextAlarmAtMs: state.nextAlarmAtMs,
    };
  }

  async runAlarm(
    eventId: string,
  ): Promise<{ readonly expiredHoldTokens: readonly string[]; readonly seq: number }> {
    const state = this.events.get(eventId);
    if (!state) return { expiredHoldTokens: [], seq: 0 };
    const expiredHoldTokens = this.expireDueHoldsSync(eventId, state);
    return { expiredHoldTokens, seq: state.seq };
  }
}

function readRealtimeBinding(env: Env | undefined): RealtimeServiceBindingLike | null {
  if (!env) return null;
  const candidate: unknown = Reflect.get(env, "REALTIME");
  if (!candidate || typeof candidate !== "object") return null;
  const createHoldFn: unknown = Reflect.get(candidate, "createHold");
  const releaseHoldFn: unknown = Reflect.get(candidate, "releaseHold");
  const markHoldSoldFn: unknown = Reflect.get(candidate, "markHoldSold");
  const extendHoldFn: unknown = Reflect.get(candidate, "extendInventoryHold");
  const restoreSoldUnitsFn: unknown = Reflect.get(candidate, "restoreSoldUnits");
  const getSnapshotFn: unknown = Reflect.get(candidate, "getEventSnapshot");
  if (
    typeof createHoldFn !== "function" ||
    typeof releaseHoldFn !== "function" ||
    typeof getSnapshotFn !== "function"
  ) {
    return null;
  }
  return {
    createHold: (input) => createHoldFn.call(candidate, input) as Promise<InventoryCreateHoldResult>,
    releaseHold: (eventId, holdToken) =>
      releaseHoldFn.call(candidate, eventId, holdToken) as Promise<{
        readonly released: boolean;
        readonly seq: number;
      }>,
    ...(typeof markHoldSoldFn === "function"
      ? {
          markHoldSold: (eventId: string, holdToken: string, orderId: string) =>
            markHoldSoldFn.call(candidate, eventId, holdToken, orderId) as Promise<{
              readonly finalized: boolean;
              readonly seq: number;
            }>,
        }
      : {}),
    ...(typeof extendHoldFn === "function"
      ? {
          extendInventoryHold: (eventId: string, holdToken: string, newTtlSeconds: number) =>
            extendHoldFn.call(candidate, eventId, holdToken, newTtlSeconds) as Promise<{
              readonly extended: boolean;
              readonly expiresAtMs?: number | undefined;
              readonly reason?: string | undefined;
            }>,
        }
      : {}),
    ...(typeof restoreSoldUnitsFn === "function"
      ? {
          restoreSoldUnits: (
            eventId: string,
            items: readonly { readonly releaseId: string; readonly qty: number }[],
          ) =>
            restoreSoldUnitsFn.call(candidate, eventId, items) as Promise<{
              readonly restored: boolean;
              readonly seq: number;
            }>,
        }
      : {}),
    getEventSnapshot: (eventId) =>
      getSnapshotFn.call(candidate, eventId) as Promise<{
        readonly seq: number;
        readonly activeHoldsCount: number;
        readonly releases: readonly InventoryReleaseAvailability[];
      }>,
  };
}

function createRealtimeBindingAdapter(
  binding: RealtimeServiceBindingLike,
): InventoryCoordinatorAdapter {
  return {
    createHold: (input) =>
      binding.createHold({
        eventId: input.eventId,
        holdToken: input.holdToken,
        sessionId: input.sessionId,
        items: input.items.map((item) => ({
          releaseId: item.releaseId,
          qty: item.qty,
          ...(item.unitIds ? { unitIds: item.unitIds } : {}),
        })),
        ttlSeconds: input.ttlSeconds,
      }),
    releaseHold: (eventId, holdToken) => binding.releaseHold(eventId, holdToken),
    ...(binding.markHoldSold
      ? {
          markHoldSold: (eventId: string, holdToken: string, orderId: string) =>
            binding.markHoldSold!(eventId, holdToken, orderId),
        }
      : {}),
    ...(binding.extendInventoryHold
      ? {
          extendInventoryHold: (eventId: string, holdToken: string, newTtlSeconds: number) =>
            binding.extendInventoryHold!(eventId, holdToken, newTtlSeconds),
        }
      : {}),
    ...(binding.restoreSoldUnits
      ? {
          restoreSoldUnits: (
            eventId: string,
            items: readonly { readonly releaseId: string; readonly qty: number }[],
          ) => binding.restoreSoldUnits!(eventId, items),
        }
      : {}),
    getAvailability: async (eventId) => {
      const snap = await binding.getEventSnapshot(eventId);
      return {
        seq: snap.seq,
        activeHoldsCount: snap.activeHoldsCount,
        releases: snap.releases,
      };
    },
  };
}

/**
 * Catálogo determinista de eventos con fases auto-advance, mesas VIP, reglas 2x1 y códigos promo.
 * Alineado 1:1 en IDs y slugs con `apps/api-core/src/routes/v1/catalog.ts` y `apps/web-storefront/src/data/catalog.ts`.
 */
const FLAGSHIP_EVENT_CATALOG: readonly EventCatalogDefinition[] = [
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260101",
    slug: "solaris-sessions-vinicola-el-marques",
    title: "Solaris Sessions · Vinícola El Marqués",
    subtitle: "Organic house al atardecer entre viñedos y arcos de piedra en Querétaro",
    description:
      "Sesión extendida al aire libre en Vinícola El Marqués con producción sonora Funktion-One, barra de vinos locales, zonas generales con promoción 2x1 en pares y mesas VIP con servicio dedicado.",
    startsAt: "2026-12-19T16:00:00-06:00",
    endsAt: "2026-12-20T01:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Sáb 19 Dic · 4:00 PM",
    ageRestriction: "+18 con identificación oficial vigente",
    venue: {
      name: "Vinícola El Marqués",
      addressLine: "Carretera Estatal 200 Km 22, El Marqués",
      cityLabel: "Querétaro",
      stateLabel: "QRO",
      postalCode: "76240",
      countryCode: "MX",
    },
    citySlug: "queretaro",
    cityLabel: "Querétaro",
    categorySlug: "musica",
    categoryLabel: "Música",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      slug: "solaris-mx",
      name: "Solaris MX",
      trustTier: 3,
    },
    status: "published",
    imageSrc: "/posters/trending-vinicola.webp",
    imageAlt: "Cabina de DJ al atardecer entre arcos de piedra y viñedos en Querétaro",
    accentColor: "#c98541",
    currency: "MXN",
    allowMixedCart: true,
    maxTicketsPerOrder: 10,
    feeBearer: "buyer",
    lineup: ["Sébastien Léger (Live)", "Mita Gami", "Noor & Calma", "Mateo del Valle"],
    ticketTypes: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20261100",
        name: "Acceso General",
        kind: "general",
        description: "Acceso general al jardín de viñedos de 4:00 PM a cierre. Fases automáticas.",
        seatsPerUnit: 1,
        sortOrder: 0,
        releases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261101",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20261100",
            name: "Acceso General · Fase 1 (Early Bird)",
            priceCents: 75_000,
            capacity: 50,
            initialSoldCount: 50,
            minPerOrder: 1,
            maxPerOrder: 8,
            sortOrder: 0,
            autoAdvance: true,
            promo2x1: false,
            startsAt: "2026-10-01T12:00:00-06:00",
            endsAt: "2026-11-30T23:59:59-06:00",
            note: "Fase 1 agotada · avanzó automáticamente a Fase 2",
          },
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261102",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20261100",
            name: "Acceso General · Fase 2",
            priceCents: 95_000,
            capacity: 60,
            initialSoldCount: 36,
            minPerOrder: 1,
            maxPerOrder: 8,
            sortOrder: 1,
            autoAdvance: true,
            promo2x1: true,
            startsAt: "2026-12-01T00:00:00-06:00",
            endsAt: "2026-12-19T14:00:00-06:00",
            note: "2x1 automático en pares · Acceso 4:00 PM a cierre",
          },
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261103",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20261100",
            name: "Acceso General · Fase 3 (Puerta)",
            priceCents: 125_000,
            capacity: 80,
            initialSoldCount: 0,
            minPerOrder: 1,
            maxPerOrder: 8,
            sortOrder: 2,
            autoAdvance: false,
            promo2x1: false,
            startsAt: "2026-12-19T14:00:00-06:00",
            endsAt: "2026-12-19T23:30:00-06:00",
            note: "Se activa automáticamente al agotarse Fase 2",
          },
        ],
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20261200",
        name: "Mesa Viñedo (6 personas)",
        kind: "table",
        description: "Mesa reservada frente al escenario principal para 6 invitados con 2 botellas y servicio a la mesa.",
        seatsPerUnit: 6,
        sortOrder: 1,
        releases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261201",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20261200",
            name: "Mesa Viñedo (6 personas)",
            priceCents: 1_000_000,
            capacity: 6,
            initialSoldCount: 2,
            minPerOrder: 1,
            maxPerOrder: 2,
            sortOrder: 0,
            autoAdvance: false,
            promo2x1: false,
            startsAt: "2026-10-01T12:00:00-06:00",
            endsAt: "2026-12-19T16:00:00-06:00",
            note: "Incluye 6 accesos VIP, 2 botellas y servicio directo",
          },
        ],
      },
    ],
    promoCodes: [
      {
        code: "NOCHE10",
        discountType: "percent_bps",
        discountValue: 1_000n,
        appliesToTypeIds: null,
        minPurchaseCents: cents(50_000),
        maxRedemptions: 200,
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: "2027-02-01T00:00:00Z",
        isActive: true,
        label: "10% de descuento en boletos y mesas",
      },
      {
        code: "SOLARIS500",
        discountType: "fixed_cents",
        discountValue: 50_000n,
        appliesToTypeIds: null,
        minPurchaseCents: cents(150_000),
        maxRedemptions: 50,
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: "2027-02-01T00:00:00Z",
        isActive: true,
        label: "$500.00 MXN de descuento en compras desde $1,500",
      },
    ],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260102",
    slug: "nocturna-fest-parque-bicentenario",
    title: "Nocturna Fest 2027 · Parque Bicentenario",
    subtitle: "3 escenarios, 14 horas de electrónica e indie en la Ciudad de México",
    description:
      "La edición invernal de Nocturna Fest regresa al Parque Bicentenario con accesos generales en fases escalonadas, Zona Comfort y Palcos elevados para grupos de 8 personas.",
    startsAt: "2027-01-23T15:00:00-06:00",
    endsAt: "2027-01-24T04:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Sáb 23 Ene · 3:00 PM",
    ageRestriction: "+18 con identificación oficial",
    venue: {
      name: "Parque Bicentenario",
      addressLine: "Av. 5 de Mayo 290, San Lorenzo Tlaltenango",
      cityLabel: "Ciudad de México",
      stateLabel: "CDMX",
      postalCode: "11210",
      countryCode: "MX",
    },
    citySlug: "cdmx",
    cityLabel: "CDMX",
    categorySlug: "festivales",
    categoryLabel: "Festivales",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260012",
      slug: "distrito-vivo",
      name: "Distrito Vivo",
      trustTier: 3,
    },
    status: "published",
    imageSrc: "/posters/trending-forosol.webp",
    imageAlt: "Escenario monumental al anochecer con monolitos de luz azul y ámbar en Ciudad de México",
    accentColor: "#3b82f6",
    currency: "MXN",
    allowMixedCart: true,
    maxTicketsPerOrder: 10,
    feeBearer: "buyer",
    lineup: ["Bicep (Chroma AV)", "Peggy Gou", "Röyksopp DJ Set", "Zombies in Miami"],
    ticketTypes: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20262100",
        name: "General Festival",
        kind: "general",
        description: "Acceso a los 3 escenarios durante las 14 horas del festival.",
        seatsPerUnit: 1,
        sortOrder: 0,
        releases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20262101",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20262100",
            name: "General · Fase 1",
            priceCents: 145_000,
            capacity: 150,
            initialSoldCount: 90,
            minPerOrder: 1,
            maxPerOrder: 8,
            sortOrder: 0,
            autoAdvance: true,
            promo2x1: true,
            startsAt: "2026-11-01T12:00:00-06:00",
            endsAt: "2027-01-10T23:59:59-06:00",
            note: "3 escenarios · 14 horas · 2x1 en pares",
          },
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20262102",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20262100",
            name: "General · Fase 2",
            priceCents: 175_000,
            capacity: 200,
            initialSoldCount: 0,
            minPerOrder: 1,
            maxPerOrder: 8,
            sortOrder: 1,
            autoAdvance: false,
            promo2x1: false,
            startsAt: "2027-01-11T00:00:00-06:00",
            endsAt: "2027-01-23T22:00:00-06:00",
            note: "Se activa al agotar Fase 1",
          },
        ],
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20262200",
        name: "Zona Comfort Pass",
        kind: "general",
        description: "Carril fast-track, baños exclusivos y terrazas laterales.",
        seatsPerUnit: 1,
        sortOrder: 1,
        releases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20262201",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20262200",
            name: "Zona Comfort Pass",
            priceCents: 240_000,
            capacity: 100,
            initialSoldCount: 25,
            minPerOrder: 1,
            maxPerOrder: 6,
            sortOrder: 0,
            autoAdvance: false,
            promo2x1: false,
            startsAt: "2026-11-01T12:00:00-06:00",
            endsAt: "2027-01-23T22:00:00-06:00",
            note: "Acceso rápido y terrazas con vista",
          },
        ],
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20262300",
        name: "Palco Escenario (8 personas)",
        kind: "table",
        description: "Zona elevada frente al escenario principal con barra dedicada y mesero.",
        seatsPerUnit: 8,
        sortOrder: 2,
        releases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20262301",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20262300",
            name: "Palco Escenario (8 personas)",
            priceCents: 1_850_000,
            capacity: 5,
            initialSoldCount: 2,
            minPerOrder: 1,
            maxPerOrder: 2,
            sortOrder: 0,
            autoAdvance: false,
            promo2x1: false,
            startsAt: "2026-11-01T12:00:00-06:00",
            endsAt: "2027-01-23T15:00:00-06:00",
            note: "Zona elevada y barra dedicada",
          },
        ],
      },
    ],
    promoCodes: [
      {
        code: "NOCHE10",
        discountType: "percent_bps",
        discountValue: 1_000n,
        appliesToTypeIds: null,
        minPurchaseCents: cents(100_000),
        maxRedemptions: 300,
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: "2027-02-01T00:00:00Z",
        isActive: true,
        label: "10% de descuento en Nocturna Fest",
      },
    ],
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20260104",
    slug: "noche-de-vinilo-club-tokio",
    title: "Noche de Vinilo · Club Tokio",
    subtitle: "Listening bar analógico Hi-Fi en Roma Norte",
    description:
      "Selección 100 % en vinilo sobre sistema Klipsch Heritage con aforo íntimo de 180 personas y mesas de cabina con crédito completo en consumo.",
    startsAt: "2026-12-10T21:30:00-06:00",
    endsAt: "2026-12-11T03:00:00-06:00",
    timezone: "America/Mexico_City",
    dateLabel: "Jue 10 Dic · 9:30 PM",
    ageRestriction: "+18 con identificación oficial",
    venue: {
      name: "Departamento Studio · Roma Norte",
      addressLine: "Álvaro Obregón 154, Roma Norte",
      cityLabel: "Ciudad de México",
      stateLabel: "CDMX",
      postalCode: "06700",
      countryCode: "MX",
    },
    citySlug: "cdmx",
    cityLabel: "CDMX",
    categorySlug: "musica",
    categoryLabel: "Música",
    organizer: {
      id: "019b04a2-8c1e-7a21-b410-9f4a20260014",
      slug: "roma-sound-system",
      name: "Roma Sound System",
      trustTier: 2,
    },
    status: "published",
    imageSrc: "/posters/poster-club-cdmx.webp",
    imageAlt: "Manos mezclando un vinilo en tornamesa analógica con luz carmesí en bar de escucha",
    accentColor: "#dc2626",
    currency: "MXN",
    allowMixedCart: true,
    maxTicketsPerOrder: 8,
    feeBearer: "buyer",
    lineup: ["Kazuo Hi-Fi", "Mónica Salgado", "Selector Roma"],
    ticketTypes: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20264100",
        name: "Acceso General",
        kind: "general",
        description: "Acceso pista y barra principal Hi-Fi.",
        seatsPerUnit: 1,
        sortOrder: 0,
        releases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20264101",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20264100",
            name: "Acceso General",
            priceCents: 35_000,
            capacity: 120,
            initialSoldCount: 40,
            minPerOrder: 1,
            maxPerOrder: 6,
            sortOrder: 0,
            autoAdvance: false,
            promo2x1: true,
            startsAt: null,
            endsAt: "2026-12-11T02:00:00-06:00",
            note: "Audio Hi-Fi Klipsch · 2x1 en pares",
          },
        ],
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20264200",
        name: "Mesa Cabina (4 personas)",
        kind: "table",
        description: "Mesa reservada junto a tornamesas con crédito completo en consumo.",
        seatsPerUnit: 4,
        sortOrder: 1,
        releases: [
          {
            id: "019b04a2-8c1e-7a21-b410-9f4a20264201",
            ticketTypeId: "019b04a2-8c1e-7a21-b410-9f4a20264200",
            name: "Mesa Cabina (4 personas)",
            priceCents: 320_000,
            capacity: 8,
            initialSoldCount: 3,
            minPerOrder: 1,
            maxPerOrder: 2,
            sortOrder: 0,
            autoAdvance: false,
            promo2x1: false,
            startsAt: null,
            endsAt: "2026-12-10T23:00:00-06:00",
            note: "Crédito completo en consumo",
          },
        ],
      },
    ],
    promoCodes: [
      {
        code: "NOCHE10",
        discountType: "percent_bps",
        discountValue: 1_000n,
        appliesToTypeIds: null,
        minPurchaseCents: cents(30_000),
        maxRedemptions: 100,
        startsAt: null,
        endsAt: "2027-01-01T00:00:00Z",
        isActive: true,
        label: "10% de descuento en Club Tokio",
      },
    ],
  },
];

function deterministicCatalogUuid(eventIndex: number, tierIndex: number, kindOffset: number): string {
  const block = String(eventIndex * 100 + tierIndex * 10 + kindOffset).padStart(4, "0");
  return `019b04a2-8c1e-7a21-b410-9f4a2027${block}`;
}

function buildDefaultEventCatalog(): readonly EventCatalogDefinition[] {
  const bySlug = new Map<string, EventCatalogDefinition>();
  for (const ev of FLAGSHIP_EVENT_CATALOG) {
    bySlug.set(ev.slug, ev);
  }

  const catalogRes = queryCatalog({ includePast: true });
  const allCatalogEvents = [...catalogRes.events, ...catalogRes.pastEvents];
  allCatalogEvents.forEach((ev, evIdx) => {
    if (bySlug.has(ev.slug)) return;
    const isPast = ev.status === "past";
    bySlug.set(ev.slug, {
      id: ev.id,
      slug: ev.slug,
      title: ev.title,
      subtitle: `${ev.categoryLabel} en ${ev.venue.name}, ${ev.cityLabel}`,
      description: `${ev.title} en ${ev.venue.name} (${ev.venue.addressLine}). Compra directa sin custodia con IVA 16% transparente y ahorro SPEI.`,
      startsAt: ev.startsAt,
      endsAt: ev.endsAt,
      timezone: ev.timezone,
      dateLabel: ev.dateLabel,
      ageRestriction: "+18 con identificación oficial",
      venue: ev.venue,
      citySlug: ev.citySlug,
      cityLabel: ev.cityLabel,
      categorySlug: ev.categorySlug,
      categoryLabel: ev.categoryLabel,
      organizer: ev.organizer,
      status: ev.status,
      imageSrc: ev.imageSrc,
      imageAlt: ev.imageAlt,
      accentColor: ev.accentColor,
      currency: "MXN",
      allowMixedCart: true,
      maxTicketsPerOrder: 8,
      feeBearer: "buyer",
      lineup: [ev.organizer.name],
      ticketTypes: ev.tiers.map((tier, tierIdx) => {
        const typeId = deterministicCatalogUuid(evIdx + 1, tierIdx + 1, 0);
        const relId = deterministicCatalogUuid(evIdx + 1, tierIdx + 1, 1);
        const capacity = tier.kind === "table" ? 6 : 120;
        const soldCount =
          isPast || tier.availability === "SoldOut"
            ? capacity
            : tier.availability === "LimitedAvailability"
              ? Math.max(0, capacity - 4)
              : Math.floor(capacity / 4);
        return {
          id: typeId,
          name: tier.name,
          kind: tier.kind,
          description: tier.note,
          seatsPerUnit: tier.kind === "table" ? 6 : 1,
          sortOrder: tierIdx,
          releases: [
            {
              id: relId,
              ticketTypeId: typeId,
              name: tier.name,
              priceCents: tier.priceCents,
              capacity,
              initialSoldCount: soldCount,
              minPerOrder: 1,
              maxPerOrder: tier.kind === "table" ? 2 : 8,
              sortOrder: 0,
              autoAdvance: false,
              promo2x1: false,
              startsAt: null,
              endsAt: isPast ? ev.endsAt : null,
              note: tier.note,
            },
          ],
        };
      }),
      promoCodes: isPast
        ? []
        : [
            {
              code: "NOCHE10",
              discountType: "percent_bps",
              discountValue: 1_000n,
              appliesToTypeIds: null,
              minPurchaseCents: cents(30_000),
              maxRedemptions: 100,
              startsAt: null,
              endsAt: "2027-02-01T00:00:00Z",
              isActive: true,
              label: "10% de descuento",
            },
          ],
    });
  });

  return Array.from(bySlug.values());
}

export const DEFAULT_EVENT_CATALOG: readonly EventCatalogDefinition[] = buildDefaultEventCatalog();

interface ResolvedPhaseDto {
  readonly id: string;
  readonly ticketTypeId: string;
  readonly name: string;
  readonly priceCents: number;
  readonly priceFormatted: string;
  readonly capacity: number;
  readonly soldCount: number;
  readonly heldCount: number;
  readonly available: number;
  readonly status: ReleasePhaseStatus;
  readonly autoAdvance: boolean;
  readonly autoAdvanced: boolean;
  readonly promo2x1: boolean;
  readonly minPerOrder: number;
  readonly maxPerOrder: number;
  readonly sortOrder: number;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly urgency: AvailabilityUrgency;
  readonly note: string;
}

interface ResolvedTicketTypeDto {
  readonly id: string;
  readonly name: string;
  readonly kind: EventTicketTypeDefinition["kind"];
  readonly description: string;
  readonly seatsPerUnit: number;
  readonly sortOrder: number;
  readonly activeReleaseId: string | null;
  readonly phases: readonly ResolvedPhaseDto[];
}

export interface EventDetailDto {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly subtitle: string;
  readonly description: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timezone: string;
  readonly dateLabel: string;
  readonly ageRestriction: string;
  readonly venue: EventCatalogDefinition["venue"];
  readonly citySlug: string;
  readonly cityLabel: string;
  readonly categorySlug: string;
  readonly categoryLabel: string;
  readonly organizer: EventCatalogDefinition["organizer"];
  readonly status: EventCatalogDefinition["status"];
  readonly imageSrc: string;
  readonly imageAlt: string;
  readonly accentColor: string;
  readonly currency: "MXN";
  readonly allowMixedCart: boolean;
  readonly maxTicketsPerOrder: number;
  readonly feeBearer: FeeBearer;
  readonly holdTtlSeconds: number;
  readonly lineup: readonly string[];
  readonly availabilitySeq: number;
  readonly promotions: {
    readonly has2x1: boolean;
    readonly acceptsPromoCodes: boolean;
  };
  readonly ticketTypes: readonly ResolvedTicketTypeDto[];
}

interface HoldBreakdownMethodDto {
  readonly method: PaymentMethod;
  readonly ticketSubtotalCents: number;
  readonly promo2x1DiscountCents: number;
  readonly promoCodeDiscountCents: number;
  readonly discountCents: number;
  readonly netTicketCents: number;
  readonly platformFeeCents: number;
  readonly platformVatCents: number;
  readonly gatewayFeeCents: number;
  readonly gatewayVatCents: number;
  readonly totalFeesCents: number;
  readonly buyerFeeShareCents: number;
  readonly organizerFeeShareCents: number;
  readonly buyerTotalCents: number;
  readonly organizerNetCents: number;
  readonly applicationFeeCents: number;
  readonly speiSavingsCents: number;
  readonly formatted: {
    readonly ticketSubtotal: string;
    readonly discount: string;
    readonly netTicket: string;
    readonly totalFees: string;
    readonly buyerTotal: string;
    readonly organizerNet: string;
    readonly speiSavings: string;
  };
}

interface HoldItemDto {
  readonly releaseId: string;
  readonly ticketTypeId: string;
  readonly name: string;
  readonly kind: EventTicketTypeDefinition["kind"];
  readonly qty: number;
  readonly unitPriceCents: number;
  readonly lineSubtotalCents: number;
  readonly promo2x1FreeQty: number;
  readonly promo2x1DiscountCents: number;
}

export interface HoldResponseDto {
  readonly holdId: string;
  readonly holdToken?: string | undefined;
  readonly sessionId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly eventSlug: string;
  readonly status: "active" | "converted" | "released" | "expired";
  readonly rpCode?: string | null | undefined;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
  readonly ttlMs: number;
  readonly remainingSeconds: number;
  readonly seq: number;
  readonly items: readonly HoldItemDto[];
  readonly promo: {
    readonly promo2x1Applied: boolean;
    readonly promo2x1DiscountCents: number;
    readonly promoCode: string | null;
    readonly promoCodeDiscountCents: number;
    readonly totalDiscountCents: number;
  };
  readonly breakdown: {
    readonly selectedMethod: PaymentMethod;
    readonly selected: HoldBreakdownMethodDto;
    readonly card: HoldBreakdownMethodDto;
    readonly spei: HoldBreakdownMethodDto;
  };
}

interface StoredHoldRecord {
  readonly holdId: string;
  readonly holdTokenHash: Uint8Array;
  readonly sessionId: string;
  readonly sessionIdHash: Uint8Array;
  readonly orderCode: string;
  readonly eventId: string;
  readonly eventSlug: string;
  status: "active" | "converted" | "released" | "expired";
  readonly rpCode: string | null;
  readonly createdAtMs: number;
  expiresAtMs: number;
  readonly seq: number;
  readonly items: readonly HoldItemDto[];
  readonly promoCodeApplied: string | null;
  promoReleased: boolean;
  readonly promoSummary: HoldResponseDto["promo"];
  readonly breakdown: HoldResponseDto["breakdown"];
}

interface IdempotencyRecord {
  readonly sessionIdHash: Uint8Array;
  readonly payloadHash: Uint8Array;
  readonly responseBody: HoldResponseDto;
  readonly expiresAtMs: number;
}

type InFlightHoldOutcome =
  | { readonly ok: true; readonly responseBody: HoldResponseDto }
  | {
      readonly ok: false;
      readonly status: ContentfulStatusCode;
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly details?: Record<string, unknown> | undefined;
    };

interface InFlightIdempotencyEntry {
  readonly sessionIdHash: Uint8Array;
  readonly payloadHash: Uint8Array;
  readonly promise: Promise<InFlightHoldOutcome>;
}

type QueuePassVerifyResult =
  | { readonly ok: true; readonly status?: number | undefined; readonly expiresAt?: string | undefined }
  | {
      readonly ok: false;
      readonly status?: number | undefined;
      readonly code:
        | "QUEUE_PASS_REQUIRED"
        | "QUEUE_PASS_INVALID"
        | "QUEUE_PASS_EXPIRED"
        | "QUEUE_PASS_EVENT_MISMATCH"
        | "QUEUE_PASS_SESSION_MISMATCH"
        | "QUEUE_PASS_REPLAYED"
        | "QUEUE_PASS_VERIFIER_UNAVAILABLE";
      readonly message?: string | undefined;
      readonly reason?: string | undefined;
    };

export type VerifyQueuePassFn = (
  input: { readonly eventId: string; readonly sessionId: string; readonly token: string },
  env?: Env,
) => Promise<QueuePassVerifyResult>;

export interface HoldsRuntimeController {
  markHoldSold(
    holdId: string,
    orderId: string,
    env?: Env,
  ): Promise<{ readonly finalized: boolean; readonly seq: number }>;
  extendHold(
    holdId: string,
    newTtlSeconds: number,
    env?: Env,
  ): Promise<{
    readonly extended: boolean;
    readonly expiresAtMs?: number | undefined;
    readonly reason?: string | undefined;
  }>;
  reserveDirectInventory(
    input: {
      readonly eventId: string;
      readonly orderId: string;
      readonly sessionId: string;
      readonly items: readonly { readonly releaseId: string; readonly qty: number }[];
    },
    env?: Env,
  ): Promise<
    | { readonly ok: true; readonly holdToken: string; readonly seq: number }
    | { readonly ok: false; readonly code: "HOLD_SOLD_OUT" | "INVALID_HOLD_REQUEST" }
  >;
  releaseDirectInventory(
    input: {
      readonly eventId: string;
      readonly items: readonly { readonly releaseId: string; readonly qty: number }[];
    },
    env?: Env,
  ): Promise<{ readonly restored: boolean; readonly seq: number }>;
  upsertEvent(event: EventCatalogDefinition): void;
  setEventStatus(eventId: string, status: EventCatalogDefinition["status"]): void;
  getEventById(eventId: string): EventCatalogDefinition | null;
}

interface CreateHoldsRoutesOptions {
  readonly events?: readonly EventCatalogDefinition[] | undefined;
  readonly inventoryAdapter?: InventoryCoordinatorAdapter | undefined;
  readonly checkoutStore?: CheckoutStore | undefined;
  readonly verifyQueuePass?: VerifyQueuePassFn | undefined;
  readonly onControllerReady?: ((controller: HoldsRuntimeController) => void) | undefined;
  readonly turnstileFetchImpl?: TurnstileFetchLike | undefined;
  readonly turnstileReplayStore?: TurnstileReplayStore | undefined;
  readonly turnstileSecretOverride?: string | undefined;
  readonly turnstileAllowedHostnamesOverride?: string | undefined;
  readonly turnstileEnvironmentOverride?: string | undefined;
  readonly turnstileTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

async function sha256Bytes(value: string): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = TEXT_ENCODER.encode(value);
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return new Uint8Array(digest);
}

/**
 * Comparación en tiempo constante para digests SHA-256 de longitud fija (32 bytes).
 */
function timingSafeEqualFixedBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

function generateOrderCode(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  let suffix = "";
  for (let i = 0; i < bytes.length; i += 1) {
    suffix += ORDER_CODE_ALPHABET[(bytes[i] ?? 0) % ORDER_CODE_ALPHABET.length]!;
  }
  return `EV-${suffix}`;
}

function computeUrgency(remaining: number, capacity: number): AvailabilityUrgency {
  if (remaining <= 0) return "sold_out";
  if (remaining <= 5 || remaining * 5 <= capacity) return "low";
  return "available";
}

/**
 * Motor determinista de auto-advance de fases por TicketType.
 * Cuando Fase 1 llega a `available === 0` o pasa su `endsAt`, promueve automáticamente Fase 2
 * sin abrir dos fases simultáneas y sin oversell.
 */
function resolveTicketTypePhases(
  ticketType: EventTicketTypeDefinition,
  availabilityByRelease: ReadonlyMap<string, InventoryReleaseAvailability>,
  nowMs: number,
): ResolvedTicketTypeDto {
  const sorted = [...ticketType.releases].sort((a, b) => a.sortOrder - b.sortOrder);

  let foundActive = false;
  let activeReleaseId: string | null = null;
  let previousExhaustedWithAutoAdvance = false;

  const phases: ResolvedPhaseDto[] = sorted.map((rel, index) => {
    const live = availabilityByRelease.get(rel.id);
    const capacity = live ? live.capacity : rel.capacity;
    const soldCount = live ? live.soldCount : rel.initialSoldCount;
    const heldCount = live ? live.heldCount : 0;
    const available = live ? Math.max(0, live.remaining) : Math.max(0, capacity - soldCount - heldCount);

    const endsAtMs = rel.endsAt !== null ? Date.parse(rel.endsAt) : null;
    const startsAtMs = rel.startsAt !== null ? Date.parse(rel.startsAt) : null;

    let status: ReleasePhaseStatus;
    let autoAdvanced = false;

    if (rel.manualStatus === "paused") {
      status = "paused";
      previousExhaustedWithAutoAdvance = false;
    } else if (rel.manualStatus === "ended" || (endsAtMs !== null && !Number.isNaN(endsAtMs) && nowMs >= endsAtMs)) {
      status = "ended";
      previousExhaustedWithAutoAdvance = rel.autoAdvance;
    } else if (available <= 0) {
      status = "sold_out";
      previousExhaustedWithAutoAdvance = rel.autoAdvance;
    } else {
      const timeWindowOpen = startsAtMs === null || Number.isNaN(startsAtMs) || nowMs >= startsAtMs;
      if (!foundActive && (timeWindowOpen || previousExhaustedWithAutoAdvance)) {
        status = "active";
        activeReleaseId = rel.id;
        foundActive = true;
        autoAdvanced = index > 0 && previousExhaustedWithAutoAdvance;
        previousExhaustedWithAutoAdvance = false;
      } else {
        status = "scheduled";
        previousExhaustedWithAutoAdvance = false;
      }
    }

    return {
      id: rel.id,
      ticketTypeId: rel.ticketTypeId,
      name: rel.name,
      priceCents: rel.priceCents,
      priceFormatted: formatMxnCents(cents(rel.priceCents)),
      capacity,
      soldCount,
      heldCount,
      available,
      status,
      autoAdvance: rel.autoAdvance,
      autoAdvanced,
      promo2x1: rel.promo2x1,
      minPerOrder: rel.minPerOrder,
      maxPerOrder: rel.maxPerOrder,
      sortOrder: rel.sortOrder,
      startsAt: rel.startsAt,
      endsAt: rel.endsAt,
      urgency: status === "active" ? computeUrgency(available, capacity) : "sold_out",
      note: rel.note,
    };
  });

  return {
    id: ticketType.id,
    name: ticketType.name,
    kind: ticketType.kind,
    description: ticketType.description,
    seatsPerUnit: ticketType.seatsPerUnit,
    sortOrder: ticketType.sortOrder,
    activeReleaseId,
    phases,
  };
}

function serializeBreakdown(
  method: PaymentMethod,
  breakdown: OrderPricingBreakdown,
  promo2x1DiscountCents: Cents,
  promoCodeDiscountCents: Cents,
): HoldBreakdownMethodDto {
  return {
    method,
    ticketSubtotalCents: toSafeNumber(breakdown.ticketSubtotalCents),
    promo2x1DiscountCents: toSafeNumber(promo2x1DiscountCents),
    promoCodeDiscountCents: toSafeNumber(promoCodeDiscountCents),
    discountCents: toSafeNumber(breakdown.discountCents),
    netTicketCents: toSafeNumber(breakdown.netTicketCents),
    platformFeeCents: toSafeNumber(breakdown.platformFeeCents),
    platformVatCents: toSafeNumber(breakdown.platformVatCents),
    gatewayFeeCents: toSafeNumber(breakdown.gatewayFeeCents),
    gatewayVatCents: toSafeNumber(breakdown.gatewayVatCents),
    totalFeesCents: toSafeNumber(breakdown.totalFeesCents),
    buyerFeeShareCents: toSafeNumber(breakdown.buyerFeeShareCents),
    organizerFeeShareCents: toSafeNumber(breakdown.organizerFeeShareCents),
    buyerTotalCents: toSafeNumber(breakdown.buyerTotalCents),
    organizerNetCents: toSafeNumber(breakdown.organizerNetCents),
    applicationFeeCents: toSafeNumber(breakdown.applicationFeeCents),
    speiSavingsCents: toSafeNumber(breakdown.speiSavingsCents),
    formatted: {
      ticketSubtotal: formatMxnCents(breakdown.ticketSubtotalCents),
      discount: formatMxnCents(breakdown.discountCents),
      netTicket: formatMxnCents(breakdown.netTicketCents),
      totalFees: formatMxnCents(breakdown.totalFeesCents),
      buyerTotal: formatMxnCents(breakdown.buyerTotalCents),
      organizerNet: formatMxnCents(breakdown.organizerNetCents),
      speiSavings: formatMxnCents(breakdown.speiSavingsCents),
    },
  };
}

function resolveRequestId(c: Context<TurnstileAppEnv>): string {
  const existing = c.get("requestId");
  if (typeof existing === "string" && existing.length > 0) return existing;
  const fresh = generateUuidV7();
  c.set("requestId", fresh);
  return fresh;
}

function holdsErrorResponse(
  c: Context<TurnstileAppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, unknown>,
): Response {
  const requestId = resolveRequestId(c);
  c.header("X-Request-Id", requestId);
  c.header("Cache-Control", "private, no-store");
  return c.json(
    {
      error: {
        code,
        message,
        retryable,
        request_id: requestId,
        ...(details ? { details } : {}),
      },
    },
    status,
  );
}

const ALLOWED_CREATE_HOLD_BODY_KEYS = new Set([
  "eventId",
  "items",
  "promoCode",
  "rpCode",
  "method",
  "turnstileToken",
]);

function extractBearerOrHoldToken(c: Context<TurnstileAppEnv>): string | null {
  const headerToken = c.req.header("X-Hold-Token")?.trim();
  if (headerToken && headerToken.length > 0) {
    return headerToken;
  }
  const authHeader = c.req.header("Authorization")?.trim();
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

function buildEventDetail(
  event: EventCatalogDefinition,
  snapshot: InventoryAvailabilitySnapshot,
  nowMs: number,
): EventDetailDto {
  const availabilityByRelease = new Map<string, InventoryReleaseAvailability>();
  for (const rel of snapshot.releases) {
    availabilityByRelease.set(rel.releaseId, rel);
  }

  const ticketTypes = [...event.ticketTypes]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((tt) => resolveTicketTypePhases(tt, availabilityByRelease, nowMs));

  const has2x1 = ticketTypes.some((tt) =>
    tt.phases.some((p) => p.status === "active" && p.promo2x1),
  );
  const acceptsPromoCodes = event.promoCodes.some((p) => p.isActive);

  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
    subtitle: event.subtitle,
    description: event.description,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    timezone: event.timezone,
    dateLabel: event.dateLabel,
    ageRestriction: event.ageRestriction,
    venue: event.venue,
    citySlug: event.citySlug,
    cityLabel: event.cityLabel,
    categorySlug: event.categorySlug,
    categoryLabel: event.categoryLabel,
    organizer: event.organizer,
    status: event.status,
    imageSrc: event.imageSrc,
    imageAlt: event.imageAlt,
    accentColor: event.accentColor,
    currency: event.currency,
    allowMixedCart: event.allowMixedCart,
    maxTicketsPerOrder: event.maxTicketsPerOrder,
    feeBearer: event.feeBearer,
    holdTtlSeconds: HOLD_TTL_SECONDS,
    lineup: event.lineup,
    availabilitySeq: snapshot.seq,
    promotions: {
      has2x1,
      acceptsPromoCodes,
    },
    ticketTypes,
  };
}

/**
 * Router Hono de F1-005 listo para montarse en `/api/v1` dentro de `apps/api-core/src/index.ts`:
 * - `GET /api/v1/events/:slug`
 * - `GET /api/v1/events/:slug/availability`
 * - `POST /api/v1/holds`
 * - `GET /api/v1/holds/:holdId`
 * - `DELETE /api/v1/holds/:holdId`
 */
export function createHoldsRoutes(options: CreateHoldsRoutesOptions = {}): Hono<TurnstileAppEnv> {
  const catalog = options.events ?? DEFAULT_EVENT_CATALOG;
  const nowFn = options.now ?? (() => Date.now());

  const eventsBySlug = new Map<string, EventCatalogDefinition>();
  const eventsById = new Map<string, EventCatalogDefinition>();
  const promoRedemptions = new Map<string, number>();

  for (const ev of catalog) {
    eventsBySlug.set(ev.slug, ev);
    eventsById.set(ev.id, ev);
    for (const promo of ev.promoCodes) {
      promoRedemptions.set(`${ev.id}:${promo.code.toUpperCase()}`, promo.initialRedemptions ?? 0);
    }
  }

  const holdsById = new Map<string, StoredHoldRecord>();
  const idempotencyStore = new Map<string, IdempotencyRecord>();
  const inFlightIdempotency = new Map<string, InFlightIdempotencyEntry>();

  const releasePromoUsage = (hold: StoredHoldRecord): void => {
    if (hold.promoReleased || !hold.promoCodeApplied) return;
    hold.promoReleased = true;
    const key = `${hold.eventId}:${hold.promoCodeApplied}`;
    const current = promoRedemptions.get(key) ?? 0;
    if (current > 0) {
      promoRedemptions.set(key, current - 1);
    }
  };

  const markExpiredHolds = (_eventId: string, expiredHoldIds: readonly string[]): void => {
    for (const holdId of expiredHoldIds) {
      const hold = holdsById.get(holdId);
      if (hold && hold.status === "active") {
        hold.status = "expired";
        releasePromoUsage(hold);
        if (options.checkoutStore?.getHold(holdId)?.status === "active") {
          options.checkoutStore.markHoldStatus(holdId, "expired");
        }
      }
    }
  };

  const sweepExpiredLocalHolds = (nowMs: number): void => {
    for (const hold of holdsById.values()) {
      if (hold.status === "active" && nowMs >= hold.expiresAtMs) {
        hold.status = "expired";
        releasePromoUsage(hold);
        if (options.checkoutStore?.getHold(hold.holdId)?.status === "active") {
          options.checkoutStore.markHoldStatus(hold.holdId, "expired");
        }
      }
    }
  };

  const storeIdempotencyRecord = (key: string, entry: IdempotencyRecord, nowMs: number): void => {
    if (idempotencyStore.size >= MAX_IDEMPOTENCY_ENTRIES) {
      for (const [k, v] of idempotencyStore) {
        if (v.expiresAtMs <= nowMs) idempotencyStore.delete(k);
      }
      while (idempotencyStore.size >= MAX_IDEMPOTENCY_ENTRIES) {
        const oldest = idempotencyStore.keys().next().value;
        if (oldest === undefined) break;
        idempotencyStore.delete(oldest);
      }
    }
    idempotencyStore.set(key, entry);
  };

  const defaultAdapter = new InMemoryInventoryCoordinatorAdapter({
    events: catalog,
    now: nowFn,
    onExpired: markExpiredHolds,
  });

  const resolveInventoryAdapter = (env: Env | undefined): InventoryCoordinatorAdapter => {
    if (options.inventoryAdapter) return options.inventoryAdapter;
    const binding = readRealtimeBinding(env);
    if (binding) return createRealtimeBindingAdapter(binding);
    return defaultAdapter;
  };

  const resolveQueuePassVerifier = (env: Env | undefined): VerifyQueuePassFn | null => {
    if (options.verifyQueuePass) return options.verifyQueuePass;
    if (!env) return null;
    const realtimeCandidate: unknown = Reflect.get(env, "REALTIME");
    if (!realtimeCandidate || typeof realtimeCandidate !== "object") return null;
    const verifyFn: unknown = Reflect.get(realtimeCandidate, "verifyQueuePass");
    if (typeof verifyFn !== "function") return null;
    return async (input) => {
      const rpcRes = await (
        verifyFn as (args: {
          readonly token: string;
          readonly expectedEventId: string;
          readonly expectedSessionId: string;
        }) => Promise<QueuePassVerifyResult>
      ).call(realtimeCandidate, {
        token: input.token,
        expectedEventId: input.eventId,
        expectedSessionId: input.sessionId,
      });
      if (rpcRes.ok) return rpcRes;
      return {
        ...rpcRes,
        message: rpcRes.message ?? rpcRes.reason ?? "Pase de fila virtual inválido o expirado.",
      };
    };
  };

  const controller: HoldsRuntimeController = {
    async markHoldSold(holdId: string, orderId: string, env?: Env) {
      const hold = holdsById.get(holdId);
      const eventId = hold?.eventId ?? options.checkoutStore?.getHold(holdId)?.eventId;
      if (!eventId) {
        return { finalized: false, seq: 0 };
      }
      const adapter = resolveInventoryAdapter(env);
      const result = adapter.markHoldSold
        ? await adapter.markHoldSold(eventId, holdId, orderId)
        : { finalized: true, seq: 0 };
      if (result.finalized && hold) {
        hold.status = "converted";
      }
      return result;
    },
    async extendHold(holdId: string, newTtlSeconds: number, env?: Env) {
      const hold = holdsById.get(holdId);
      const eventId = hold?.eventId ?? options.checkoutStore?.getHold(holdId)?.eventId;
      if (!eventId) {
        return { extended: false, reason: "hold_not_found" };
      }
      const adapter = resolveInventoryAdapter(env);
      if (!adapter.extendInventoryHold) {
        return { extended: false, reason: "extend_unsupported" };
      }
      const result = await adapter.extendInventoryHold(eventId, holdId, newTtlSeconds);
      if (result.extended && hold && result.expiresAtMs !== undefined) {
        hold.expiresAtMs = result.expiresAtMs;
      }
      return result;
    },
    async reserveDirectInventory(input, env?: Env) {
      const hasDistributedAdapter =
        options.inventoryAdapter !== undefined || readRealtimeBinding(env) !== null;
      // NEW-HIGH-2: Con binding distribuido REALTIME nunca omitir por mapa RAM local de un isolate frío
      if (!hasDistributedAdapter && !eventsById.has(input.eventId)) {
        return { ok: true as const, holdToken: "untracked", seq: 0 };
      }
      const adapter = resolveInventoryAdapter(env);
      const holdToken = `direct:${input.orderId}`;
      const holdRes = await adapter.createHold({
        eventId: input.eventId,
        holdToken,
        sessionId: input.sessionId,
        items: input.items.map((item) => ({ releaseId: item.releaseId, qty: item.qty })),
        ttlSeconds: 60,
      });
      if (!holdRes.ok) {
        return {
          ok: false as const,
          code: holdRes.code === "HOLD_SOLD_OUT" ? "HOLD_SOLD_OUT" : "INVALID_HOLD_REQUEST",
        };
      }
      if (adapter.markHoldSold) {
        const finalized = await adapter.markHoldSold(input.eventId, holdToken, input.orderId);
        if (!finalized.finalized) {
          await adapter.releaseHold(input.eventId, holdToken).catch(() => undefined);
          return { ok: false as const, code: "HOLD_SOLD_OUT" as const };
        }
        return { ok: true as const, holdToken, seq: finalized.seq };
      }
      return { ok: true as const, holdToken, seq: holdRes.seq };
    },
    async releaseDirectInventory(input, env?: Env) {
      const hasDistributedAdapter =
        options.inventoryAdapter !== undefined || readRealtimeBinding(env) !== null;
      if (!hasDistributedAdapter && !eventsById.has(input.eventId)) {
        return { restored: false, seq: 0 };
      }
      const adapter = resolveInventoryAdapter(env);
      if (adapter.restoreSoldUnits) {
        return adapter.restoreSoldUnits(input.eventId, input.items);
      }
      return { restored: false, seq: 0 };
    },
    upsertEvent(event: EventCatalogDefinition) {
      const prev = eventsById.get(event.id);
      if (prev && prev.slug !== event.slug) {
        eventsBySlug.delete(prev.slug);
      }
      eventsById.set(event.id, event);
      eventsBySlug.set(event.slug, event);
      for (const promo of event.promoCodes) {
        const key = `${event.id}:${promo.code.toUpperCase()}`;
        if (!promoRedemptions.has(key)) {
          promoRedemptions.set(key, promo.initialRedemptions ?? 0);
        }
      }
      defaultAdapter.upsertEvent(event);
    },
    setEventStatus(eventId: string, status: EventCatalogDefinition["status"]) {
      const existing = eventsById.get(eventId);
      if (!existing) return;
      const updated: EventCatalogDefinition = { ...existing, status };
      eventsById.set(eventId, updated);
      eventsBySlug.set(updated.slug, updated);
    },
    getEventById(eventId: string) {
      return eventsById.get(eventId) ?? null;
    },
  };
  options.onControllerReady?.(controller);

  const syncSingleHoldExpiration = async (
    adapter: InventoryCoordinatorAdapter,
    hold: StoredHoldRecord,
    nowMs: number,
  ): Promise<void> => {
    if (hold.status !== "active" || nowMs < hold.expiresAtMs) return;
    if (adapter.runAlarm) {
      const res = await adapter.runAlarm(hold.eventId);
      markExpiredHolds(hold.eventId, res.expiredHoldTokens);
    }
    if (hold.status === "active" && nowMs >= hold.expiresAtMs) {
      hold.status = "expired";
      releasePromoUsage(hold);
    }
  };

  const router = new Hono<TurnstileAppEnv>();

  // 1. GET /events/:slug — Detalle de evento, fases con auto-advance y disponibilidad viva
  router.get("/events/:slug", async (c) => {
    const requestId = resolveRequestId(c);
    const rawSlug = c.req.param("slug")?.trim().toLowerCase() ?? "";
    const slugCheck = validateSlug(rawSlug);
    if (!slugCheck.ok) {
      return holdsErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        `Slug de evento inválido: "${rawSlug}".`,
        false,
      );
    }

    const event = eventsBySlug.get(slugCheck.slug);
    if (!event) {
      return holdsErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
    }

    const nowMs = nowFn();
    const adapter = resolveInventoryAdapter(c.env);
    sweepExpiredLocalHolds(nowMs);
    const snapshot = await adapter.getAvailability(event.id);
    const detail = buildEventDetail(event, snapshot, nowMs);

    c.header("X-Request-Id", requestId);
    c.header("Cache-Control", "public, max-age=5, s-maxage=10, stale-while-revalidate=30");
    c.header("Cache-Tag", `event:${event.slug}`);
    return c.json(detail, 200);
  });

  // 1b. GET /events/:slug/availability — Snapshot ligero alineado a api-contracts.md §2.2
  router.get("/events/:slug/availability", async (c) => {
    const requestId = resolveRequestId(c);
    const rawSlug = c.req.param("slug")?.trim().toLowerCase() ?? "";
    const slugCheck = validateSlug(rawSlug);
    if (!slugCheck.ok) {
      return holdsErrorResponse(c, 400, "VALIDATION_ERROR", "Slug de evento inválido.", false);
    }

    const event = eventsBySlug.get(slugCheck.slug);
    if (!event) {
      return holdsErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
    }

    const nowMs = nowFn();
    const adapter = resolveInventoryAdapter(c.env);
    sweepExpiredLocalHolds(nowMs);
    const snapshot = await adapter.getAvailability(event.id);
    const detail = buildEventDetail(event, snapshot, nowMs);

    c.header("X-Request-Id", requestId);
    c.header("Cache-Control", "public, max-age=5, s-maxage=5");
    c.header("Cache-Tag", `event:${event.slug}`);
    return c.json(
      {
        eventId: detail.id,
        status: detail.status,
        waitingRoomActive: event.waitingRoomActive === true,
        seq: detail.availabilitySeq,
        releases: detail.ticketTypes.flatMap((tt) =>
          tt.phases.map((p) => ({
            id: p.id,
            ticketTypeId: tt.id,
            status: p.status,
            autoAdvanced: p.autoAdvanced,
            remaining: p.available,
            urgency: p.urgency,
          })),
        ),
      },
      200,
    );
  });

  // 2. POST /holds — Protegido con Turnstile fail-closed (`hold_create`) + Idempotency-Key + Zod
  const turnstileMiddleware = requireTurnstile({
    expectedAction: "hold_create",
    replayStore: options.turnstileReplayStore ?? new InMemoryTurnstileReplayStore(),
    fetchImpl: options.turnstileFetchImpl,
    secretOverride: options.turnstileSecretOverride,
    allowedHostnamesOverride: options.turnstileAllowedHostnamesOverride,
    environmentOverride: options.turnstileEnvironmentOverride,
    timeoutMs: options.turnstileTimeoutMs,
    now: nowFn,
  });

  router.post("/holds", turnstileMiddleware, async (c) => {
    const requestId = resolveRequestId(c);
    const nowMs = nowFn();

    // 2.1 Validar Idempotency-Key obligatorio
    const rawIdemKey = c.req.header("Idempotency-Key")?.trim() ?? "";
    if (!IDEMPOTENCY_KEY_RE.test(rawIdemKey)) {
      return holdsErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Header Idempotency-Key obligatorio (8–128 caracteres alfanuméricos o UUID).",
        false,
      );
    }

    // 2.2 Validar sesión explícita o generar sesión efímera segura (cero Math.random)
    const incomingSessionId = c.req.header("X-Session-Id")?.trim();
    if (incomingSessionId !== undefined && !SESSION_ID_RE.test(incomingSessionId)) {
      return holdsErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Header X-Session-Id inválido.",
        false,
      );
    }
    const sessionId = incomingSessionId ?? `sess_${randomBase64Url(18)}`;

    // 2.3 Parsear JSON y validar estrictamente con Zod (`createHoldRequestSchema` de @eventos/ticketing-domain)
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return holdsErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return holdsErrorResponse(c, 400, "VALIDATION_ERROR", "El cuerpo debe ser un objeto JSON.", false);
    }

    for (const key of Object.keys(rawBody)) {
      if (!ALLOWED_CREATE_HOLD_BODY_KEYS.has(key)) {
        return holdsErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `Campo no permitido en solicitud de hold: "${key}".`,
          false,
        );
      }
    }

    const rawMethod: unknown = Reflect.get(rawBody, "method");
    let selectedMethod: PaymentMethod = "spei";
    if (rawMethod !== undefined) {
      const parsedMethod = publicCheckoutMethodSchema.safeParse(rawMethod);
      if (!parsedMethod.success) {
        return holdsErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Método de pago inválido para cálculo de desglose.",
          false,
        );
      }
      selectedMethod = parsedMethod.data;
    }

    const coreCandidate: Record<string, unknown> = {
      eventId: Reflect.get(rawBody, "eventId"),
      items: Reflect.get(rawBody, "items"),
    };
    const rawPromo: unknown = Reflect.get(rawBody, "promoCode");
    if (rawPromo !== undefined) coreCandidate.promoCode = rawPromo;
    const rawRp: unknown = Reflect.get(rawBody, "rpCode");
    if (rawRp !== undefined) coreCandidate.rpCode = rawRp;

    const parsedHold = createHoldRequestSchema.safeParse(coreCandidate);
    if (!parsedHold.success) {
      return holdsErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Payload de hold inválido.",
        false,
        {
          issues: parsedHold.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
      );
    }

    const reqData = parsedHold.data;

    // 2.4 Verificar Idempotency-Key contra sesión + hash del payload (en tiempo constante)
    const [sessionIdHash, payloadHash] = await Promise.all([
      sha256Bytes(`session:v1:${sessionId}`),
      sha256Bytes(
        JSON.stringify({
          eventId: reqData.eventId,
          items: reqData.items,
          promoCode: reqData.promoCode?.toUpperCase() ?? null,
          rpCode: reqData.rpCode ?? null,
          method: selectedMethod,
        }),
      ),
    ]);

    const existingIdem = idempotencyStore.get(rawIdemKey);
    if (existingIdem && existingIdem.expiresAtMs > nowMs) {
      const sameSession = timingSafeEqualFixedBytes(existingIdem.sessionIdHash, sessionIdHash);
      const samePayload = timingSafeEqualFixedBytes(existingIdem.payloadHash, payloadHash);
      if (!sameSession || !samePayload) {
        return holdsErrorResponse(
          c,
          409,
          "IDEMPOTENCY_KEY_CONFLICT",
          "La llave Idempotency-Key ya fue usada con una solicitud o sesión diferente.",
          false,
        );
      }
      c.header("X-Request-Id", requestId);
      c.header("Cache-Control", "private, no-store");
      c.header("Idempotent-Replayed", "true");
      return c.json(existingIdem.responseBody, 201);
    }

    // Deduplicación atómica anti-TOCTOU para solicitudes concurrentes con la misma Idempotency-Key
    const existingInFlight = inFlightIdempotency.get(rawIdemKey);
    if (existingInFlight) {
      const sameSession = timingSafeEqualFixedBytes(existingInFlight.sessionIdHash, sessionIdHash);
      const samePayload = timingSafeEqualFixedBytes(existingInFlight.payloadHash, payloadHash);
      if (!sameSession || !samePayload) {
        return holdsErrorResponse(
          c,
          409,
          "IDEMPOTENCY_KEY_CONFLICT",
          "La llave Idempotency-Key ya está en curso con una solicitud o sesión diferente.",
          false,
        );
      }
      const sharedOutcome = await existingInFlight.promise;
      if (sharedOutcome.ok) {
        c.header("X-Request-Id", requestId);
        c.header("Cache-Control", "private, no-store");
        c.header("Idempotent-Replayed", "true");
        return c.json(sharedOutcome.responseBody, 201);
      }
      return holdsErrorResponse(
        c,
        sharedOutcome.status,
        sharedOutcome.code,
        sharedOutcome.message,
        sharedOutcome.retryable,
        sharedOutcome.details,
      );
    }

    // Registrar bloqueo síncrono ANTES de cualquier `await` subsiguiente
    let resolveInFlight!: (outcome: InFlightHoldOutcome) => void;
    const inFlightPromise = new Promise<InFlightHoldOutcome>((resolve) => {
      resolveInFlight = resolve;
    });
    inFlightIdempotency.set(rawIdemKey, {
      sessionIdHash,
      payloadHash,
      promise: inFlightPromise,
    });

    let promoKeyReserved: string | null = null;
    let promoCommitted = false;
    const rollbackReservedPromo = (): void => {
      if (!promoKeyReserved || promoCommitted) return;
      const cur = promoRedemptions.get(promoKeyReserved) ?? 0;
      if (cur > 0) promoRedemptions.set(promoKeyReserved, cur - 1);
      promoKeyReserved = null;
    };

    const failOutcome = (
      status: ContentfulStatusCode,
      code: string,
      message: string,
      retryable: boolean,
      details?: Record<string, unknown>,
    ): InFlightHoldOutcome => ({
      ok: false,
      status,
      code,
      message,
      retryable,
      ...(details ? { details } : {}),
    });

    let finalOutcome: InFlightHoldOutcome = failOutcome(
      500,
      "INTERNAL_ERROR",
      "Error interno al procesar la reserva.",
      true,
    );

    try {
      // 2.5 Cargar evento y disponibilidad viva del DO (ejecutando auto-advance determinista)
      const event = eventsById.get(reqData.eventId);
      if (!event) {
        finalOutcome = failOutcome(404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
        return holdsErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado.", false);
      }
      if (event.status !== "published") {
        finalOutcome = failOutcome(
          409,
          "EVENT_NOT_ON_SALE",
          "Este evento no se encuentra disponible para venta.",
          false,
        );
        return holdsErrorResponse(
          c,
          409,
          "EVENT_NOT_ON_SALE",
          "Este evento no se encuentra disponible para venta.",
          false,
        );
      }

      // AUD2-07: Cuando la fila virtual está activa en el evento, exigir y verificar X-Queue-Pass (fail-closed)
      if (event.waitingRoomActive === true) {
        const queuePassToken = c.req.header("X-Queue-Pass")?.trim() ?? "";
        if (!queuePassToken) {
          finalOutcome = failOutcome(
            403,
            "QUEUE_PASS_REQUIRED",
            "Este evento requiere un pase de fila virtual (X-Queue-Pass) vigente para reservar.",
            false,
          );
          return holdsErrorResponse(
            c,
            403,
            "QUEUE_PASS_REQUIRED",
            "Este evento requiere un pase de fila virtual (X-Queue-Pass) vigente para reservar.",
            false,
          );
        }

        const queueVerifier = resolveQueuePassVerifier(c.env);
        if (!queueVerifier) {
          finalOutcome = failOutcome(
            503,
            "QUEUE_PASS_VERIFIER_UNAVAILABLE",
            "El servicio de verificación de fila virtual no está disponible.",
            true,
          );
          return holdsErrorResponse(
            c,
            503,
            "QUEUE_PASS_VERIFIER_UNAVAILABLE",
            "El servicio de verificación de fila virtual no está disponible.",
            true,
          );
        }

        const qpResult = await queueVerifier(
          { eventId: event.id, sessionId, token: queuePassToken },
          c.env,
        );
        if (!qpResult.ok) {
          const qpStatus = qpResult.status === 503 ? 503 : 403;
          const qpMessage =
            qpResult.message ?? qpResult.reason ?? "Pase de fila virtual inválido o expirado.";
          finalOutcome = failOutcome(qpStatus, qpResult.code, qpMessage, qpStatus === 503);
          return holdsErrorResponse(c, qpStatus, qpResult.code, qpMessage, qpStatus === 503);
        }
      }

      const adapter = resolveInventoryAdapter(c.env);
      sweepExpiredLocalHolds(nowMs);
      const snapshot = await adapter.getAvailability(event.id);
      const availabilityByRelease = new Map<string, InventoryReleaseAvailability>();
      for (const rel of snapshot.releases) {
        availabilityByRelease.set(rel.releaseId, rel);
      }

      const resolvedTypes = event.ticketTypes.map((tt) =>
        resolveTicketTypePhases(tt, availabilityByRelease, nowMs),
      );
      const phaseLookup = new Map<
        string,
        {
          readonly ticketType: ResolvedTicketTypeDto;
          readonly phase: ResolvedPhaseDto;
        }
      >();
      for (const tt of resolvedTypes) {
        for (const phase of tt.phases) {
          phaseLookup.set(phase.id, { ticketType: tt, phase });
        }
      }

      // 2.6 Consolidar cantidades por releaseId para impedir evasión de topes maxPerOrder
      const aggregatedItems = new Map<
        string,
        {
          readonly ticketType: ResolvedTicketTypeDto;
          readonly phase: ResolvedPhaseDto;
          qty: number;
          readonly unitIds: string[];
        }
      >();

      let totalRequestedUnits = 0;
      let hasTable = false;
      let hasNonTable = false;

      for (const item of reqData.items) {
        const found = phaseLookup.get(item.releaseId);
        if (!found) {
          finalOutcome = failOutcome(
            404,
            "RELEASE_NOT_FOUND",
            "Una o más fases solicitadas no pertenecen a este evento.",
            false,
          );
          return holdsErrorResponse(
            c,
            404,
            "RELEASE_NOT_FOUND",
            "Una o más fases solicitadas no pertenecen a este evento.",
            false,
          );
        }

        if (found.phase.status === "sold_out") {
          const details: Record<string, unknown> = {
            release_id: found.phase.id,
            ...(found.ticketType.activeReleaseId
              ? { next_active_release_id: found.ticketType.activeReleaseId }
              : {}),
          };
          finalOutcome = failOutcome(
            409,
            "HOLD_SOLD_OUT",
            `La fase "${found.phase.name}" está agotada.`,
            false,
            details,
          );
          return holdsErrorResponse(
            c,
            409,
            "HOLD_SOLD_OUT",
            `La fase "${found.phase.name}" está agotada.`,
            false,
            details,
          );
        }

        if (found.phase.status !== "active") {
          const details: Record<string, unknown> = {
            release_id: found.phase.id,
            phase_status: found.phase.status,
            ...(found.ticketType.activeReleaseId
              ? { active_release_id: found.ticketType.activeReleaseId }
              : {}),
          };
          finalOutcome = failOutcome(
            409,
            "PHASE_NOT_ACTIVE",
            `La fase "${found.phase.name}" no está activa en este momento.`,
            false,
            details,
          );
          return holdsErrorResponse(
            c,
            409,
            "PHASE_NOT_ACTIVE",
            `La fase "${found.phase.name}" no está activa en este momento.`,
            false,
            details,
          );
        }

        if (found.ticketType.kind === "table") {
          hasTable = true;
        } else {
          hasNonTable = true;
        }

        const prev = aggregatedItems.get(item.releaseId);
        if (prev) {
          prev.qty += item.qty;
          if (item.inventoryUnitIds) prev.unitIds.push(...item.inventoryUnitIds);
        } else {
          aggregatedItems.set(item.releaseId, {
            ticketType: found.ticketType,
            phase: found.phase,
            qty: item.qty,
            unitIds: item.inventoryUnitIds ? [...item.inventoryUnitIds] : [],
          });
        }
        totalRequestedUnits += item.qty;
      }

      // Validar carrito mixto permitido por evento (api-contracts.md §1.3)
      if (hasTable && hasNonTable && !event.allowMixedCart) {
        finalOutcome = failOutcome(
          400,
          "MIXED_CART_DISABLED",
          "Este evento no permite combinar mesas VIP y boletos generales en la misma orden.",
          false,
        );
        return holdsErrorResponse(
          c,
          400,
          "MIXED_CART_DISABLED",
          "Este evento no permite combinar mesas VIP y boletos generales en la misma orden.",
          false,
        );
      }

      if (totalRequestedUnits > event.maxTicketsPerOrder) {
        finalOutcome = failOutcome(
          400,
          "VALIDATION_ERROR",
          `El máximo permitido por orden es de ${event.maxTicketsPerOrder} unidades.`,
          false,
        );
        return holdsErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          `El máximo permitido por orden es de ${event.maxTicketsPerOrder} unidades.`,
          false,
        );
      }

      for (const entry of aggregatedItems.values()) {
        if (entry.qty < entry.phase.minPerOrder || entry.qty > entry.phase.maxPerOrder) {
          const msg = `La cantidad para "${entry.phase.name}" debe estar entre ${entry.phase.minPerOrder} y ${entry.phase.maxPerOrder}.`;
          finalOutcome = failOutcome(400, "VALIDATION_ERROR", msg, false);
          return holdsErrorResponse(c, 400, "VALIDATION_ERROR", msg, false);
        }
      }

      // 2.7 Calcular promociones 2x1 + código promocional 100 % en centavos BIGINT (cero float)
      let ticketSubtotalCents = ZERO_CENTS;
      let promo2x1DiscountCents = ZERO_CENTS;
      const holdItemsDto: HoldItemDto[] = [];
      const lineNetAfter2x1 = new Map<string, Cents>();

      for (const entry of aggregatedItems.values()) {
        const unitPrice = cents(entry.phase.priceCents);
        const lineSubtotal = (unitPrice * BigInt(entry.qty)) as Cents;
        const freeQtyBig = entry.phase.promo2x1 ? BigInt(entry.qty) / 2n : 0n;
        const line2x1Discount = (freeQtyBig * unitPrice) as Cents;
        const after2x1 = subCents(lineSubtotal, line2x1Discount);

        ticketSubtotalCents = addCents(ticketSubtotalCents, lineSubtotal);
        promo2x1DiscountCents = addCents(promo2x1DiscountCents, line2x1Discount);
        lineNetAfter2x1.set(entry.phase.id, after2x1);

        holdItemsDto.push({
          releaseId: entry.phase.id,
          ticketTypeId: entry.ticketType.id,
          name: entry.phase.name,
          kind: entry.ticketType.kind,
          qty: entry.qty,
          unitPriceCents: entry.phase.priceCents,
          lineSubtotalCents: toSafeNumber(lineSubtotal),
          promo2x1FreeQty: Number(freeQtyBig),
          promo2x1DiscountCents: toSafeNumber(line2x1Discount),
        });
      }

      let promoCodeApplied: string | null = null;
      let promoCodeDiscountCents = ZERO_CENTS;

      if (reqData.promoCode !== undefined) {
        const normalizedCode = reqData.promoCode.trim().toUpperCase();
        const promoDef = event.promoCodes.find(
          (p) => p.code.toUpperCase() === normalizedCode,
        );

        if (!promoDef || !promoDef.isActive) {
          const msg = `El código promocional "${normalizedCode}" no es válido para este evento.`;
          finalOutcome = failOutcome(400, "PROMO_INVALID", msg, false);
          return holdsErrorResponse(c, 400, "PROMO_INVALID", msg, false);
        }

        const startsAtMs = promoDef.startsAt ? Date.parse(promoDef.startsAt) : null;
        const endsAtMs = promoDef.endsAt ? Date.parse(promoDef.endsAt) : null;
        if (
          (startsAtMs !== null && !Number.isNaN(startsAtMs) && nowMs < startsAtMs) ||
          (endsAtMs !== null && !Number.isNaN(endsAtMs) && nowMs >= endsAtMs)
        ) {
          const msg = `El código promocional "${normalizedCode}" se encuentra fuera de vigencia.`;
          finalOutcome = failOutcome(409, "PROMO_LIMIT_REACHED", msg, false);
          return holdsErrorResponse(c, 409, "PROMO_LIMIT_REACHED", msg, false);
        }

        const promoKey = `${event.id}:${normalizedCode}`;
        const usedCount = promoRedemptions.get(promoKey) ?? 0;
        if (promoDef.maxRedemptions !== null && usedCount >= promoDef.maxRedemptions) {
          const msg = `El código promocional "${normalizedCode}" alcanzó su límite máximo de usos.`;
          finalOutcome = failOutcome(409, "PROMO_LIMIT_REACHED", msg, false);
          return holdsErrorResponse(c, 409, "PROMO_LIMIT_REACHED", msg, false);
        }

        let eligibleAfter2x1 = ZERO_CENTS;
        for (const entry of aggregatedItems.values()) {
          if (
            promoDef.appliesToTypeIds === null ||
            promoDef.appliesToTypeIds.includes(entry.ticketType.id)
          ) {
            eligibleAfter2x1 = addCents(
              eligibleAfter2x1,
              lineNetAfter2x1.get(entry.phase.id) ?? ZERO_CENTS,
            );
          }
        }

        if (eligibleAfter2x1 === 0n) {
          const msg = `El código "${normalizedCode}" no aplica a los boletos seleccionados.`;
          finalOutcome = failOutcome(422, "PROMO_NOT_APPLICABLE", msg, false);
          return holdsErrorResponse(c, 422, "PROMO_NOT_APPLICABLE", msg, false);
        }

        if (eligibleAfter2x1 < promoDef.minPurchaseCents) {
          const msg = `El código "${normalizedCode}" requiere una compra mínima de ${formatMxnCents(promoDef.minPurchaseCents)}.`;
          const details = { min_purchase_cents: toSafeNumber(promoDef.minPurchaseCents) };
          finalOutcome = failOutcome(422, "PROMO_MIN_PURCHASE_NOT_MET", msg, false, details);
          return holdsErrorResponse(c, 422, "PROMO_MIN_PURCHASE_NOT_MET", msg, false, details);
        }

        const rawPromoDiscount =
          promoDef.discountType === "percent_bps"
            ? roundBps(eligibleAfter2x1, basisPoints(promoDef.discountValue))
            : cents(promoDef.discountValue);

        promoCodeDiscountCents =
          rawPromoDiscount > eligibleAfter2x1 ? eligibleAfter2x1 : rawPromoDiscount;
        promoCodeApplied = normalizedCode;

        // Reservar atómicamente 1 redención antes de llamar al DO (se revierte en `finally` ante cualquier fallo o excepción)
        promoRedemptions.set(promoKey, usedCount + 1);
        promoKeyReserved = promoKey;
      }

      let totalDiscountCents = addCents(promo2x1DiscountCents, promoCodeDiscountCents);
      if (totalDiscountCents > ticketSubtotalCents) {
        totalDiscountCents = ticketSubtotalCents;
      }

      // 2.8 Delegar TODOS los cálculos de comisiones, IVA 16 % y ahorro SPEI a @eventos/ticketing-domain
      const pricingLines = holdItemsDto.map((line) => ({
        kind: line.kind,
        unitPriceCents: cents(line.unitPriceCents),
        quantity: line.qty,
      }));
      const netTicketCents = subCents(ticketSubtotalCents, totalDiscountCents);
      const effectiveCardMethod: PaymentMethod = netTicketCents === 0n ? "free" : "card";
      const effectiveSpeiMethod: PaymentMethod = netTicketCents === 0n ? "free" : "spei";
      const effectiveSelectedMethod: PaymentMethod =
        netTicketCents === 0n ? "free" : selectedMethod === "free" ? "spei" : selectedMethod;

      const splitOpt =
        event.feeBearer === "split" && event.feeSplitBuyerBps !== undefined
          ? { splitBuyerBps: basisPoints(event.feeSplitBuyerBps) }
          : {};

      let cardCalc: OrderPricingBreakdown;
      let speiCalc: OrderPricingBreakdown;
      let selectedCalc: OrderPricingBreakdown;
      try {
        cardCalc = calculateOrderBreakdown({
          items: pricingLines,
          method: effectiveCardMethod,
          feeBearer: event.feeBearer,
          ...splitOpt,
          discountCents: totalDiscountCents,
        });
        speiCalc = calculateOrderBreakdown({
          items: pricingLines,
          method: effectiveSpeiMethod,
          feeBearer: event.feeBearer,
          ...splitOpt,
          discountCents: totalDiscountCents,
        });
        selectedCalc =
          effectiveSelectedMethod === effectiveSpeiMethod
            ? speiCalc
            : effectiveSelectedMethod === effectiveCardMethod
              ? cardCalc
              : calculateOrderBreakdown({
                  items: pricingLines,
                  method: effectiveSelectedMethod,
                  feeBearer: event.feeBearer,
                  ...splitOpt,
                  discountCents: totalDiscountCents,
                });
      } catch (err) {
        rollbackReservedPromo();
        if (err instanceof MoneyDomainError) {
          finalOutcome = failOutcome(422, err.code, err.message, false);
          return holdsErrorResponse(c, 422, err.code, err.message, false);
        }
        throw err;
      }

      // 2.9 Reservar stock atómicamente por 10 minutos (`600_000 ms`) en InventoryCoordinatorDO
      const holdId = generateUuidV7(nowMs);
      const holdToken = randomBase64Url(32);
      const orderCode = generateOrderCode();

      const doItems: InventoryHoldItem[] = Array.from(aggregatedItems.values()).map((entry) => ({
        releaseId: entry.phase.id,
        qty: entry.qty,
        ...(entry.unitIds.length > 0 ? { unitIds: entry.unitIds } : {}),
      }));

      let doResult: InventoryCreateHoldResult;
      try {
        doResult = await adapter.createHold({
          eventId: event.id,
          holdToken: holdId,
          sessionId,
          items: doItems,
          ttlSeconds: HOLD_TTL_SECONDS,
        });
      } catch {
        rollbackReservedPromo();
        finalOutcome = failOutcome(
          503,
          "INVENTORY_UNAVAILABLE",
          "El coordinador de inventario no respondió. Intenta nuevamente.",
          true,
        );
        return holdsErrorResponse(
          c,
          503,
          "INVENTORY_UNAVAILABLE",
          "El coordinador de inventario no respondió. Intenta nuevamente.",
          true,
        );
      }

      if (!doResult.ok) {
        rollbackReservedPromo();
        if (doResult.code === "SEAT_ALREADY_HELD") {
          const details = doResult.conflictUnitId
            ? { inventory_unit_id: doResult.conflictUnitId }
            : undefined;
          finalOutcome = failOutcome(
            409,
            "SEAT_ALREADY_HELD",
            "Una o más localidades ya fueron apartadas por otro comprador.",
            false,
            details,
          );
          return holdsErrorResponse(
            c,
            409,
            "SEAT_ALREADY_HELD",
            "Una o más localidades ya fueron apartadas por otro comprador.",
            false,
            details,
          );
        }
        if (doResult.code === "HOLD_SOLD_OUT") {
          finalOutcome = failOutcome(
            409,
            "HOLD_SOLD_OUT",
            "Sin disponibilidad suficiente para completar tu reserva en este momento.",
            false,
          );
          return holdsErrorResponse(
            c,
            409,
            "HOLD_SOLD_OUT",
            "Sin disponibilidad suficiente para completar tu reserva en este momento.",
            false,
          );
        }
        finalOutcome = failOutcome(
          400,
          "VALIDATION_ERROR",
          "Solicitud de reserva rechazada por reglas de inventario.",
          false,
        );
        return holdsErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Solicitud de reserva rechazada por reglas de inventario.",
          false,
        );
      }

      const holdTokenHash = await sha256Bytes(`hold-token:v1:${holdToken}`);
      const expiresAtMs = Date.parse(doResult.expiresAt);
      const breakdownPayload: HoldResponseDto["breakdown"] = {
        selectedMethod: effectiveSelectedMethod,
        selected: serializeBreakdown(
          effectiveSelectedMethod,
          selectedCalc,
          promo2x1DiscountCents,
          promoCodeDiscountCents,
        ),
        card: serializeBreakdown(
          effectiveCardMethod,
          cardCalc,
          promo2x1DiscountCents,
          promoCodeDiscountCents,
        ),
        spei: serializeBreakdown(
          effectiveSpeiMethod,
          speiCalc,
          promo2x1DiscountCents,
          promoCodeDiscountCents,
        ),
      };

      const promoSummary: HoldResponseDto["promo"] = {
        promo2x1Applied: promo2x1DiscountCents > 0n,
        promo2x1DiscountCents: toSafeNumber(promo2x1DiscountCents),
        promoCode: promoCodeApplied,
        promoCodeDiscountCents: toSafeNumber(promoCodeDiscountCents),
        totalDiscountCents: toSafeNumber(totalDiscountCents),
      };

      const normalizedRpCode = reqData.rpCode ? reqData.rpCode.trim().toLowerCase() : null;
      const record: StoredHoldRecord = {
        holdId,
        holdTokenHash,
        sessionId,
        sessionIdHash,
        orderCode,
        eventId: event.id,
        eventSlug: event.slug,
        status: "active",
        rpCode: normalizedRpCode,
        createdAtMs: nowMs,
        expiresAtMs: Number.isNaN(expiresAtMs) ? nowMs + HOLD_TTL_MS : expiresAtMs,
        seq: doResult.seq,
        items: holdItemsDto,
        promoCodeApplied,
        promoReleased: false,
        promoSummary,
        breakdown: breakdownPayload,
      };
      if (holdsById.size >= MAX_STORED_HOLDS) {
        for (const [k, existing] of holdsById) {
          if (existing.status !== "active" || existing.expiresAtMs <= nowMs) {
            holdsById.delete(k);
          }
        }
        while (holdsById.size >= MAX_STORED_HOLDS) {
          const oldestHoldId = holdsById.keys().next().value;
          if (oldestHoldId === undefined) break;
          holdsById.delete(oldestHoldId);
        }
      }
      holdsById.set(holdId, record);
      promoCommitted = true;

      if (options.checkoutStore) {
        await options.checkoutStore.registerHold({
          holdId,
          holdToken,
          sessionId,
          orderCode,
          eventId: event.id,
          eventSlug: event.slug,
          eventTitle: event.title,
          organizationId: event.organizer.id,
          status: "active",
          expiresAtMs: record.expiresAtMs,
          feeBearer: event.feeBearer,
          ...(event.feeSplitBuyerBps !== undefined
            ? { splitBuyerBps: event.feeSplitBuyerBps }
            : {}),
          discountCents: totalDiscountCents,
          rpCode: normalizedRpCode,
          items: holdItemsDto.map((item) => ({
            releaseId: item.releaseId,
            ticketTypeId: item.ticketTypeId,
            name: item.name,
            kind: item.kind,
            qty: item.qty,
            unitPriceCents: cents(item.unitPriceCents),
          })),
        });
      }

      const responseBody: HoldResponseDto = {
        holdId,
        holdToken,
        sessionId,
        orderCode,
        eventId: event.id,
        eventSlug: event.slug,
        status: "active",
        ...(normalizedRpCode !== null ? { rpCode: normalizedRpCode } : {}),
        createdAt: new Date(record.createdAtMs).toISOString(),
        expiresAt: new Date(record.expiresAtMs).toISOString(),
        ttlSeconds: HOLD_TTL_SECONDS,
        ttlMs: HOLD_TTL_MS,
        remainingSeconds: HOLD_TTL_SECONDS,
        seq: doResult.seq,
        items: holdItemsDto,
        promo: promoSummary,
        breakdown: breakdownPayload,
      };

      // Guardar en caché de idempotencia (24h TTL acotado) protegido por hash de sesión y payload
      storeIdempotencyRecord(
        rawIdemKey,
        {
          sessionIdHash,
          payloadHash,
          responseBody,
          expiresAtMs: nowMs + IDEMPOTENCY_TTL_MS,
        },
        nowMs,
      );

      finalOutcome = { ok: true, responseBody };

      console.info(
        JSON.stringify({
          service: "eventos-api-core",
          domain: "holds",
          event: "hold.created",
          holdId,
          eventId: event.id,
          ttlSeconds: HOLD_TTL_SECONDS,
          seq: doResult.seq,
          requestId,
          timestamp: new Date(nowMs).toISOString(),
        }),
      );

      c.header("X-Request-Id", requestId);
      c.header("Cache-Control", "private, no-store");
      return c.json(responseBody, 201);
    } catch {
      rollbackReservedPromo();
      finalOutcome = failOutcome(
        500,
        "INTERNAL_ERROR",
        "Error interno al procesar la reserva.",
        true,
      );
      return holdsErrorResponse(
        c,
        500,
        "INTERNAL_ERROR",
        "Error interno al procesar la reserva.",
        true,
      );
    } finally {
      rollbackReservedPromo();
      inFlightIdempotency.delete(rawIdemKey);
      resolveInFlight(finalOutcome);
    }
  });

  // Helper anti-IDOR compartido para GET y DELETE /holds/:holdId
  const authenticateHoldOwner = async (
    c: Context<TurnstileAppEnv>,
  ): Promise<
    | { readonly ok: true; readonly hold: StoredHoldRecord }
    | { readonly ok: false; readonly response: Response }
  > => {
    const holdId = c.req.param("holdId")?.trim() ?? "";
    if (!isValidUuid(holdId)) {
      return {
        ok: false,
        response: holdsErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Identificador holdId inválido.",
          false,
        ),
      };
    }

    // Fail-closed: exigir token de posesión ANTES de revelar existencia de holdId (anti-enumeración/IDOR)
    const providedHoldToken = extractBearerOrHoldToken(c);
    if (!providedHoldToken) {
      return {
        ok: false,
        response: holdsErrorResponse(
          c,
          403,
          "HOLD_ACCESS_DENIED",
          "Se requiere X-Hold-Token válido para consultar o liberar esta reserva.",
          false,
        ),
      };
    }

    const hold = holdsById.get(holdId);
    if (!hold) {
      return {
        ok: false,
        response: holdsErrorResponse(c, 404, "HOLD_NOT_FOUND", "Reserva no encontrada.", false),
      };
    }

    const providedTokenHash = await sha256Bytes(`hold-token:v1:${providedHoldToken}`);
    const tokenMatches = timingSafeEqualFixedBytes(providedTokenHash, hold.holdTokenHash);

    const providedSessionId = c.req.header("X-Session-Id")?.trim();
    let sessionMatches = true;
    if (providedSessionId !== undefined && providedSessionId.length > 0) {
      const providedSessionHash = await sha256Bytes(`session:v1:${providedSessionId}`);
      sessionMatches = timingSafeEqualFixedBytes(providedSessionHash, hold.sessionIdHash);
    }

    if (!tokenMatches || !sessionMatches) {
      return {
        ok: false,
        response: holdsErrorResponse(
          c,
          403,
          "HOLD_ACCESS_DENIED",
          "No tienes permiso para acceder o liberar esta reserva.",
          false,
        ),
      };
    }

    return { ok: true, hold };
  };

  // 3. GET /holds/:holdId — Consulta estado y desglose con verificación anti-IDOR
  router.get("/holds/:holdId", async (c) => {
    const requestId = resolveRequestId(c);
    const auth = await authenticateHoldOwner(c);
    if (!auth.ok) return auth.response;

    const nowMs = nowFn();
    const adapter = resolveInventoryAdapter(c.env);
    await syncSingleHoldExpiration(adapter, auth.hold, nowMs);

    const remainingSeconds =
      auth.hold.status === "active"
        ? Math.max(0, Math.ceil((auth.hold.expiresAtMs - nowMs) / 1_000))
        : 0;

    const dto: HoldResponseDto = {
      holdId: auth.hold.holdId,
      sessionId: auth.hold.sessionId,
      orderCode: auth.hold.orderCode,
      eventId: auth.hold.eventId,
      eventSlug: auth.hold.eventSlug,
      status:
        options.checkoutStore?.getHold(auth.hold.holdId)?.status === "converted"
          ? "converted"
          : auth.hold.status,
      ...(auth.hold.rpCode !== null ? { rpCode: auth.hold.rpCode } : {}),
      createdAt: new Date(auth.hold.createdAtMs).toISOString(),
      expiresAt: new Date(auth.hold.expiresAtMs).toISOString(),
      ttlSeconds: HOLD_TTL_SECONDS,
      ttlMs: HOLD_TTL_MS,
      remainingSeconds,
      seq: auth.hold.seq,
      items: auth.hold.items,
      promo: auth.hold.promoSummary,
      breakdown: auth.hold.breakdown,
    };

    c.header("X-Request-Id", requestId);
    c.header("Cache-Control", "private, no-store");
    return c.json(dto, 200);
  });

  // 4. DELETE /holds/:holdId — Libera hold en DO con verificación anti-IDOR en tiempo constante
  router.delete("/holds/:holdId", async (c) => {
    const requestId = resolveRequestId(c);
    const auth = await authenticateHoldOwner(c);
    if (!auth.ok) return auth.response;

    const checkoutHold = options.checkoutStore?.getHold(auth.hold.holdId);
    if (
      auth.hold.status === "converted" ||
      checkoutHold?.status === "converting" ||
      checkoutHold?.status === "converted"
    ) {
      if (checkoutHold?.status === "converted") {
        auth.hold.status = "converted";
      }
      return holdsErrorResponse(
        c,
        409,
        "HOLD_ALREADY_CONVERTED",
        "Esta reserva ya fue convertida o está en proceso de checkout y no puede liberarse.",
        false,
        checkoutHold?.convertedOrderId ? { order_id: checkoutHold.convertedOrderId } : undefined,
      );
    }

    const nowMs = nowFn();
    const adapter = resolveInventoryAdapter(c.env);
    await syncSingleHoldExpiration(adapter, auth.hold, nowMs);

    // Re-verificar después del await por si una sesión de checkout inició la conversión concurrentemente
    const checkoutHoldAfterAwait = options.checkoutStore?.getHold(auth.hold.holdId);
    if (
      checkoutHoldAfterAwait?.status === "converting" ||
      checkoutHoldAfterAwait?.status === "converted"
    ) {
      return holdsErrorResponse(
        c,
        409,
        "HOLD_ALREADY_CONVERTED",
        "Esta reserva ya fue convertida o está en proceso de checkout y no puede liberarse.",
        false,
        checkoutHoldAfterAwait.convertedOrderId
          ? { order_id: checkoutHoldAfterAwait.convertedOrderId }
          : undefined,
      );
    }

    if (auth.hold.status === "active") {
      // Transición síncrona ANTES del await para cerrar carrera TOCTOU contra POST /checkout/sessions
      auth.hold.status = "released";
      const hadActiveCheckoutHold = checkoutHoldAfterAwait?.status === "active";
      if (hadActiveCheckoutHold) {
        options.checkoutStore?.markHoldStatus(auth.hold.holdId, "released");
      }
      try {
        await adapter.releaseHold(auth.hold.eventId, auth.hold.holdId);
      } catch (err) {
        auth.hold.status = "active";
        if (hadActiveCheckoutHold) {
          options.checkoutStore?.markHoldStatus(auth.hold.holdId, "active");
        }
        throw err;
      }
      releasePromoUsage(auth.hold);

      console.info(
        JSON.stringify({
          service: "eventos-api-core",
          domain: "holds",
          event: "hold.released",
          holdId: auth.hold.holdId,
          eventId: auth.hold.eventId,
          requestId,
          timestamp: new Date(nowMs).toISOString(),
        }),
      );
    }

    return new Response(null, {
      status: 204,
      headers: {
        "X-Request-Id": requestId,
        "Cache-Control": "private, no-store",
      },
    });
  });

  return router;
}
