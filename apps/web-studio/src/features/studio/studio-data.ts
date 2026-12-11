/**
 * F1-010 — Modelo puro, aritmética en centavos enteros y estado operativo de Promoter Studio (`0ms`).
 * - Cero aritmética flotante en dinero (`BigInt` / enteros `Cents`) y cero `Math.random()`.
 * - Persistencia cliente segura en `sessionStorage` post-hidratación para mantener consistencia
 *   entre `/`, `/events`, `/events/new` y `/events/$eventId` sin disparar errores de red offline.
 * - Toda mutación de precio/capacidad de fase y emisión de cortesías (individual o CSV) escribe
 *   una entrada verificable e inmutable en `auditLogs` sin PII sensible.
 */

import type { SelectOption, TrustTierLevel } from "@eventos/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  apiCancelEvent,
  apiCreateRpLink,
  apiCreateStudioEvent,
  apiIssueCourtesy,
  apiRefundOrder,
  apiUpdateStudioTier,
  fetchMeSummary,
  fetchStudioAuditLogs,
  fetchStudioEvents,
  fetchStudioOrders,
  fetchStudioRps,
  generateClientIdempotencyKey,
  type ApiStudioAuditLogDto,
  type ApiStudioEventDto,
  type ApiStudioOrderDto,
  type ApiStudioRpDto,
} from "./studio-api";
import {
  buildRecipientAuditTag,
  hasCsvFormulaInjectionPrefix,
  hasDisallowedCourtesyControlChars,
  isValidCourtesyEmail,
  maskRecipientEmail,
  parseStudioCourtesiesCsv,
} from "./csv-courtesies";

const STUDIO_STORAGE_KEY = "eventos_studio_workspace_v1";
const RP_CODE_RE = /^[a-z0-9_-]{3,32}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PESOS_INPUT_RE = /^(\d{1,9})(?:\.(\d{1,2}))?$/;
const PERCENT_INPUT_RE = /^(\d{1,2})(?:\.(\d{1,2}))?$/;

const WHOLE_MX_FORMATTER = new Intl.NumberFormat("es-MX", {
  maximumFractionDigits: 0,
});

const INTEGER_MX_FORMATTER = new Intl.NumberFormat("es-MX", {
  maximumFractionDigits: 0,
});

const STUDIO_DATETIME_FORMATTER = new Intl.DateTimeFormat("es-MX", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "America/Mexico_City",
});

export const STUDIO_CITY_OPTIONS: readonly SelectOption[] = [
  { value: "cdmx", label: "Ciudad de México (CDMX)" },
  { value: "queretaro", label: "Querétaro" },
  { value: "guadalajara", label: "Guadalajara, Jalisco" },
  { value: "monterrey", label: "Monterrey, Nuevo León" },
  { value: "puebla", label: "Puebla" },
  { value: "tulum", label: "Tulum, Quintana Roo" },
  { value: "cancun", label: "Cancún, Quintana Roo" },
  { value: "merida", label: "Mérida, Yucatán" },
  { value: "oaxaca", label: "Oaxaca" },
] as const;

export const STUDIO_CATEGORY_OPTIONS: readonly SelectOption[] = [
  { value: "musica", label: "Música en vivo y clubes" },
  { value: "festivales", label: "Festivales y conciertos" },
  { value: "comedia", label: "Comedia y stand-up" },
  { value: "teatro", label: "Teatro y artes escénicas" },
  { value: "experiencias", label: "Experiencias y gastronomía" },
  { value: "networking", label: "Networking y comunidad" },
  { value: "congresos", label: "Congresos y conferencias" },
] as const;

export const STUDIO_TIMEZONE_OPTIONS: readonly SelectOption[] = [
  { value: "America/Mexico_City", label: "Centro MX (America/Mexico_City)" },
  { value: "America/Monterrey", label: "Norte MX (America/Monterrey)" },
  { value: "America/Cancun", label: "Sureste MX (America/Cancun)" },
  { value: "America/Tijuana", label: "Pacífico MX (America/Tijuana)" },
] as const;

export const STUDIO_TIER_KIND_OPTIONS: readonly SelectOption[] = [
  { value: "general", label: "Acceso general" },
  { value: "table", label: "Mesa VIP" },
  { value: "seated", label: "Asiento numerado" },
  { value: "cortesia", label: "Lista de cortesías ($0)" },
] as const;

const CITY_LABELS: Readonly<Record<string, string>> = {
  cdmx: "CDMX",
  queretaro: "Querétaro",
  guadalajara: "Guadalajara",
  monterrey: "Monterrey",
  puebla: "Puebla",
  tulum: "Tulum",
  cancun: "Cancún",
  merida: "Mérida",
  oaxaca: "Oaxaca",
};

type StudioEventStatus = "draft" | "published" | "paused" | "ended";
export type StudioTierKind = "general" | "seated" | "table" | "cortesia";
type StudioTierStatus = "active" | "paused" | "sold_out" | "scheduled";
type StudioOrderStatus = "paid" | "pending" | "refunded" | "cancelled";

type StudioAuditAction =
  | "event.created"
  | "event.published"
  | "event.cancelled_and_revoked"
  | "tier.price_updated"
  | "tier.updated"
  | "courtesy.issued"
  | "courtesy.csv_batch_issued"
  | "rp.created"
  | "order.refunded_and_revoked"
  | "report.export_generated";

interface StudioOrganizationProfile {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly trustTier: TrustTierLevel;
  readonly actorUserId: string;
  readonly actorLabel: string;
}

export interface StudioTierItem {
  readonly id: string;
  readonly name: string;
  readonly kind: StudioTierKind;
  readonly priceCents: number;
  readonly capacity: number;
  readonly soldCount: number;
  readonly courtesiesCount: number;
  readonly autoAdvance: boolean;
  readonly twoForOne: boolean;
  readonly status: StudioTierStatus;
}

export interface StudioEventItem {
  readonly id: string;
  readonly orgId: string;
  readonly title: string;
  readonly slug: string;
  readonly city: string;
  readonly cityLabel: string;
  readonly category: string;
  readonly venueName: string;
  readonly startsAt: string;
  readonly timezone: string;
  readonly status: StudioEventStatus;
  readonly description: string;
  readonly allowMixedCart: boolean;
  readonly tiers: readonly StudioTierItem[];
}

export interface StudioCourtesyItem {
  readonly id: string;
  readonly eventId: string;
  readonly tierId: string;
  readonly tierName: string;
  readonly recipientName: string;
  readonly recipientEmailMasked: string;
  readonly quantity: number;
  readonly note: string | null;
  readonly source: "single" | "csv_batch";
  readonly serialCodes: readonly string[];
  readonly issuedAt: string;
}

export interface StudioRpLinkItem {
  readonly id: string;
  readonly eventId: string;
  readonly code: string;
  readonly displayName: string;
  readonly commissionBps: number;
  readonly courtesyQuota: number;
  readonly clicks: number;
  readonly attributedOrders: number;
  readonly attributedRevenueCents: number;
  readonly isActive: boolean;
}

export interface StudioOrderItem {
  readonly id: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerDisplayName: string;
  readonly buyerEmailMasked: string;
  readonly status: StudioOrderStatus;
  readonly method: "spei" | "card" | "apple_pay" | "mp_wallet" | "free";
  readonly ticketsCount: number;
  readonly grossCents: number;
  readonly organizerNetCents: number;
  readonly rpCode: string | null;
  readonly rpCommissionCents: number;
  readonly createdAt: string;
  readonly revocationRef?: string | undefined;
  readonly refundedAtIso?: string | undefined;
}

export interface StudioAuditLogItem {
  readonly id: string;
  readonly orgId: string;
  readonly actorUserId: string;
  readonly actorLabel: string;
  readonly action: StudioAuditAction;
  readonly entityType: "event" | "tier" | "courtesy" | "rp" | "order" | "export";
  readonly entityId: string;
  readonly eventId: string;
  readonly summary: string;
  readonly before: Readonly<Record<string, unknown>> | null;
  readonly after: Readonly<Record<string, unknown>> | null;
  readonly occurredAt: string;
}

export interface StudioWorkspaceState {
  readonly organization: StudioOrganizationProfile;
  readonly events: readonly StudioEventItem[];
  readonly courtesies: readonly StudioCourtesyItem[];
  readonly rpLinks: readonly StudioRpLinkItem[];
  readonly orders: readonly StudioOrderItem[];
  readonly auditLogs: readonly StudioAuditLogItem[];
}

export interface StudioDashboardKpis {
  readonly grossSalesCents: number;
  readonly organizerNetCents: number;
  readonly ticketsSold: number;
  readonly courtesiesIssued: number;
  readonly activeEventsCount: number;
  readonly totalEventsCount: number;
  readonly rpAttributedCents: number;
  readonly rpCommissionCents: number;
}

let fallbackCounter = 1;

function nextStudioId(prefix: string): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const seq = String(fallbackCounter).padStart(12, "0");
  fallbackCounter += 1;
  return `${prefix}-0000-7000-8000-${seq}`;
}

export function slugifyEventTitle(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

/**
 * Formatea centavos enteros a moneda MXN usando `BigInt` + `Intl.NumberFormat` (cero float).
 */
export function formatMxnCents(amountCents: number): string {
  const safeInt = Number.isSafeInteger(amountCents) && amountCents >= 0 ? amountCents : 0;
  const big = BigInt(safeInt);
  const whole = big / 100n;
  const frac = (big % 100n).toString().padStart(2, "0");
  return `$${WHOLE_MX_FORMATTER.format(whole)}.${frac} MXN`;
}

export function formatIntegerCount(value: number): string {
  return INTEGER_MX_FORMATTER.format(Number.isFinite(value) ? Math.trunc(value) : 0);
}

/**
 * Convierte texto de pesos (`"950"`, `"950.50"`, `"1,250.00"`) a centavos enteros sin aritmética flotante.
 */
export function parsePesosInputToCents(raw: string): number | null {
  const cleaned = raw.trim().replace(/[$,\s]/g, "");
  const match = PESOS_INPUT_RE.exec(cleaned);
  if (!match) return null;
  const pesosPart = BigInt(match[1]!);
  const fracRaw = (match[2] ?? "").padEnd(2, "0");
  const centsPart = BigInt(fracRaw);
  const total = pesosPart * 100n + centsPart;
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(total);
}

export function formatCentsForPesosInput(amountCents: number): string {
  const safeInt = Number.isSafeInteger(amountCents) && amountCents >= 0 ? amountCents : 0;
  const big = BigInt(safeInt);
  const whole = big / 100n;
  const frac = big % 100n;
  if (frac === 0n) return whole.toString();
  return `${whole.toString()}.${frac.toString().padStart(2, "0")}`;
}

export function formatBpsPercent(bps: number): string {
  const safe = Number.isSafeInteger(bps) && bps >= 0 ? bps : 0;
  const big = BigInt(safe);
  const whole = big / 100n;
  const frac = (big % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}%`;
}

export function parsePercentInputToBps(raw: string): number | null {
  const cleaned = raw.trim().replace(/[%\s]/g, "");
  const match = PERCENT_INPUT_RE.exec(cleaned);
  if (!match) return null;
  const whole = Number.parseInt(match[1]!, 10);
  const frac = Number.parseInt((match[2] ?? "").padEnd(2, "0"), 10);
  const bps = whole * 100 + frac;
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 3000) return null;
  return bps;
}

export function formatStudioDateTime(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return STUDIO_DATETIME_FORMATTER.format(new Date(parsed));
}

export function createInitialStudioWorkspace(): StudioWorkspaceState {
  const orgId = "019b04a2-8c1e-7a21-b410-9f4a20260011";
  const eventSolarisId = "019b04a2-8c1e-7a21-b410-9f4a20260101";
  const eventTokioId = "019b04a2-8c1e-7a21-b410-9f4a20260102";
  const eventFreeId = "019b04a2-8c1e-7a21-b410-9f4a20260103";

  const tierSolarisGen = "019b04a2-8c1e-7a21-b410-9f4a20261101";
  const tierSolarisVip = "019b04a2-8c1e-7a21-b410-9f4a20261102";
  const tierTokioEarly = "019b04a2-8c1e-7a21-b410-9f4a20261201";
  const tierTokioGen = "019b04a2-8c1e-7a21-b410-9f4a20261202";
  const tierFreeRsvp = "019b04a2-8c1e-7a21-b410-9f4a20261301";

  return {
    organization: {
      id: orgId,
      slug: "solaris-mx",
      displayName: "Solaris MX",
      trustTier: 3,
      actorUserId: "019b04a2-8c1e-7a21-b410-9f4a20269901",
      actorLabel: "Operador Principal (owner)",
    },
    events: [
      {
        id: eventSolarisId,
        orgId,
        title: "Solaris Sessions · Vinícola El Marqués",
        slug: "solaris-sessions-vinicola-el-marques",
        city: "queretaro",
        cityLabel: "Querétaro",
        category: "musica",
        venueName: "Vinícola El Marqués, Querétaro",
        startsAt: "2026-12-19T16:00:00-06:00",
        timezone: "America/Mexico_City",
        status: "published",
        description:
          "Sesión curada de organic house al atardecer entre viñedos con acceso QR offline Ed25519.",
        allowMixedCart: true,
        tiers: [
          {
            id: tierSolarisGen,
            name: "Acceso General · Fase 2",
            kind: "general",
            priceCents: 95_000,
            capacity: 400,
            soldCount: 2,
            courtesiesCount: 2,
            autoAdvance: true,
            twoForOne: true,
            status: "active",
          },
          {
            id: tierSolarisVip,
            name: "Mesa Viñedo · 6 Personas",
            kind: "table",
            priceCents: 1_000_000,
            capacity: 24,
            soldCount: 1,
            courtesiesCount: 0,
            autoAdvance: false,
            twoForOne: false,
            status: "active",
          },
        ],
      },
      {
        id: eventTokioId,
        orgId,
        title: "Solaris Afterhours · Roma Norte",
        slug: "solaris-afterhours-roma",
        city: "cdmx",
        cityLabel: "CDMX",
        category: "musica",
        venueName: "Terraza Álvaro Obregón, Roma Norte CDMX",
        startsAt: "2026-12-26T22:00:00-06:00",
        timezone: "America/Mexico_City",
        status: "published",
        description: "Selección en vinilo Hi-Fi y house clásico hasta el amanecer.",
        allowMixedCart: true,
        tiers: [
          {
            id: tierTokioEarly,
            name: "Fase 1 · Early Bird",
            kind: "general",
            priceCents: 35_000,
            capacity: 180,
            soldCount: 3,
            courtesiesCount: 0,
            autoAdvance: true,
            twoForOne: true,
            status: "active",
          },
          {
            id: tierTokioGen,
            name: "Fase 2 · Regular",
            kind: "general",
            priceCents: 48_000,
            capacity: 220,
            soldCount: 0,
            courtesiesCount: 0,
            autoAdvance: true,
            twoForOne: false,
            status: "scheduled",
          },
        ],
      },
      {
        id: eventFreeId,
        orgId,
        title: "Showcase Talento Emergente CDMX",
        slug: "showcase-talento-emergente-cdmx",
        city: "cdmx",
        cityLabel: "CDMX",
        category: "networking",
        venueName: "Foro Creativo Condesa",
        startsAt: "2027-01-08T19:00:00-06:00",
        timezone: "America/Mexico_City",
        status: "draft",
        description: "Encuentro abierto gratuito para productores, DJs y promotores independientes.",
        allowMixedCart: false,
        tiers: [
          {
            id: tierFreeRsvp,
            name: "Registro RSVP Gratis",
            kind: "general",
            priceCents: 0,
            capacity: 300,
            soldCount: 0,
            courtesiesCount: 0,
            autoAdvance: false,
            twoForOne: false,
            status: "active",
          },
        ],
      },
    ],
    courtesies: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20265001",
        eventId: eventSolarisId,
        tierId: tierSolarisGen,
        tierName: "Acceso General · Fase 2",
        recipientName: "Sofía Velasco (Prensa)",
        recipientEmailMasked: "s***@revistasonora.mx",
        quantity: 2,
        note: "Acreditación editorial",
        source: "single",
        serialCodes: ["CRT-8A12F001", "CRT-8A12F002"],
        issuedAt: "2026-12-09T17:45:00.000Z",
      },
    ],
    rpLinks: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20268002",
        eventId: eventSolarisId,
        code: "valeria-qro",
        displayName: "Valeria Ríos · Embajadora QRO",
        commissionBps: 1000,
        courtesyQuota: 12,
        clicks: 68,
        attributedOrders: 1,
        attributedRevenueCents: 190_000,
        isActive: true,
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20268001",
        eventId: eventTokioId,
        code: "camila-solaris",
        displayName: "Camila Ortega · RP CDMX",
        commissionBps: 800,
        courtesyQuota: 10,
        clicks: 42,
        attributedOrders: 1,
        attributedRevenueCents: 105_000,
        isActive: true,
      },
    ],
    orders: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20267001",
        orderCode: "EV-2026-9012",
        eventId: eventSolarisId,
        eventTitle: "Solaris Sessions · Vinícola El Marqués",
        buyerDisplayName: "Camila Mendoza",
        buyerEmailMasked: "c***@correo.mx",
        status: "paid",
        method: "spei",
        ticketsCount: 2,
        grossCents: 190_000,
        organizerNetCents: 190_000,
        rpCode: "valeria-qro",
        rpCommissionCents: 19_000,
        createdAt: "2026-12-09T20:15:00.000Z",
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20267002",
        orderCode: "EV-2026-9018",
        eventId: eventSolarisId,
        eventTitle: "Solaris Sessions · Vinícola El Marqués",
        buyerDisplayName: "Alejandro Navarro",
        buyerEmailMasked: "a***@ejemplo.mx",
        status: "paid",
        method: "apple_pay",
        ticketsCount: 1,
        grossCents: 1_000_000,
        organizerNetCents: 1_000_000,
        rpCode: null,
        rpCommissionCents: 0,
        createdAt: "2026-12-09T22:05:00.000Z",
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20267003",
        orderCode: "EV-2026-9024",
        eventId: eventTokioId,
        eventTitle: "Solaris Afterhours · Roma Norte",
        buyerDisplayName: "Renata Castellanos",
        buyerEmailMasked: "r***@musica.mx",
        status: "paid",
        method: "card",
        ticketsCount: 3,
        grossCents: 105_000,
        organizerNetCents: 105_000,
        rpCode: "camila-solaris",
        rpCommissionCents: 8_400,
        createdAt: "2026-12-10T01:30:00.000Z",
      },
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20267004",
        orderCode: "EV-2026-9031",
        eventId: eventSolarisId,
        eventTitle: "Solaris Sessions · Vinícola El Marqués",
        buyerDisplayName: "Héctor Domínguez",
        buyerEmailMasked: "h***@correo.mx",
        status: "refunded",
        method: "card",
        ticketsCount: 1,
        grossCents: 95_000,
        organizerNetCents: 95_000,
        rpCode: "valeria-qro",
        rpCommissionCents: 0,
        createdAt: "2026-12-10T03:10:00.000Z",
      },
    ],
    auditLogs: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20266001",
        orgId,
        actorUserId: "019b04a2-8c1e-7a21-b410-9f4a20269901",
        actorLabel: "Operador Principal (owner)",
        action: "event.published",
        entityType: "event",
        entityId: eventSolarisId,
        eventId: eventSolarisId,
        summary: "Publicó Solaris Sessions · Vinícola El Marqués (Tier 3 verificado)",
        before: { status: "draft" },
        after: { status: "published", trustTier: 3 },
        occurredAt: "2026-12-08T15:30:00.000Z",
      },
    ],
  };
}

export function computeDashboardKpis(state: StudioWorkspaceState): StudioDashboardKpis {
  let grossSalesCents = 0n;
  let organizerNetCents = 0n;
  let rpAttributedCents = 0n;
  let rpCommissionCents = 0n;
  let ticketsSold = 0;

  for (const order of state.orders) {
    if (order.status !== "paid") continue;
    grossSalesCents += BigInt(order.grossCents);
    organizerNetCents += BigInt(order.organizerNetCents);
    ticketsSold += order.ticketsCount;
    if (order.rpCode !== null) {
      rpAttributedCents += BigInt(order.grossCents);
      rpCommissionCents += BigInt(order.rpCommissionCents);
    }
  }

  let courtesiesIssued = 0;
  for (const ev of state.events) {
    for (const tier of ev.tiers) {
      courtesiesIssued += tier.courtesiesCount;
    }
  }

  const activeEventsCount = state.events.filter((ev) => ev.status === "published").length;

  return {
    grossSalesCents: Number(grossSalesCents),
    organizerNetCents: Number(organizerNetCents),
    ticketsSold,
    courtesiesIssued,
    activeEventsCount,
    totalEventsCount: state.events.length,
    rpAttributedCents: Number(rpAttributedCents),
    rpCommissionCents: Number(rpCommissionCents),
  };
}

export interface CreateStudioEventInput {
  readonly title: string;
  readonly slug: string;
  readonly city: string;
  readonly category: string;
  readonly venueName: string;
  readonly startsAt: string;
  readonly timezone: string;
  readonly description: string;
  readonly allowMixedCart: boolean;
  readonly tiers: ReadonlyArray<{
    readonly name: string;
    readonly kind: StudioTierKind;
    readonly priceCents: number;
    readonly capacity: number;
    readonly autoAdvance: boolean;
    readonly twoForOne: boolean;
  }>;
}

export function createStudioEventInState(
  state: StudioWorkspaceState,
  input: CreateStudioEventInput,
  nowIso = new Date().toISOString(),
):
  | { readonly ok: true; readonly state: StudioWorkspaceState; readonly event: StudioEventItem }
  | { readonly ok: false; readonly error: string } {
  const title = input.title.trim();
  const slug = input.slug.trim().toLowerCase();
  const venueName = input.venueName.trim();

  if (title.length < 3 || title.length > 140) {
    return { ok: false, error: "El título del evento debe tener entre 3 y 140 caracteres." };
  }
  if (!SLUG_RE.test(slug) || slug.length < 3 || slug.length > 80) {
    return { ok: false, error: "El slug debe usar minúsculas, números y guiones (3–80 chars)." };
  }
  if (state.events.some((ev) => ev.slug === slug)) {
    return { ok: false, error: `El slug "${slug}" ya existe en tu organización.` };
  }
  if (venueName.length < 2 || venueName.length > 120) {
    return { ok: false, error: "Ingresa el nombre del recinto (2 a 120 caracteres)." };
  }
  if (input.tiers.length === 0) {
    return { ok: false, error: "Agrega al menos una fase de boletos." };
  }

  const eventId = nextStudioId("ev");
  const tiers: StudioTierItem[] = [];

  for (let idx = 0; idx < input.tiers.length; idx += 1) {
    const rawTier = input.tiers[idx]!;
    const tierName = rawTier.name.trim();
    if (tierName.length < 2 || tierName.length > 80) {
      return { ok: false, error: `La fase #${idx + 1} requiere un nombre de 2 a 80 caracteres.` };
    }
    if (!Number.isSafeInteger(rawTier.priceCents) || rawTier.priceCents < 0) {
      return { ok: false, error: `Precio inválido en la fase "${tierName}".` };
    }
    if (rawTier.kind === "cortesia" && rawTier.priceCents > 0) {
      return { ok: false, error: `La fase de cortesía "${tierName}" debe tener precio $0.00 MXN.` };
    }
    if (!Number.isSafeInteger(rawTier.capacity) || rawTier.capacity < 1 || rawTier.capacity > 1_000_000) {
      return { ok: false, error: `Capacidad inválida en la fase "${tierName}".` };
    }

    tiers.push({
      id: nextStudioId("tr"),
      name: tierName,
      kind: rawTier.kind,
      priceCents: rawTier.priceCents,
      capacity: rawTier.capacity,
      soldCount: 0,
      courtesiesCount: 0,
      autoAdvance: rawTier.autoAdvance,
      twoForOne: rawTier.twoForOne,
      status: idx === 0 || !rawTier.autoAdvance ? "active" : "scheduled",
    });
  }

  const createdEvent: StudioEventItem = {
    id: eventId,
    orgId: state.organization.id,
    title,
    slug,
    city: input.city,
    cityLabel: CITY_LABELS[input.city] ?? input.city.toUpperCase(),
    category: input.category,
    venueName,
    startsAt: input.startsAt,
    timezone: input.timezone,
    status: "draft",
    description: input.description.trim(),
    allowMixedCart: input.allowMixedCart,
    tiers,
  };

  const auditEntry: StudioAuditLogItem = {
    id: nextStudioId("al"),
    orgId: state.organization.id,
    actorUserId: state.organization.actorUserId,
    actorLabel: state.organization.actorLabel,
    action: "event.created",
    entityType: "event",
    entityId: createdEvent.id,
    eventId: createdEvent.id,
    summary: `Creó "${createdEvent.title}" con ${createdEvent.tiers.length} fase(s)`,
    before: null,
    after: {
      slug: createdEvent.slug,
      status: createdEvent.status,
      tiersCount: createdEvent.tiers.length,
    },
    occurredAt: nowIso,
  };

  return {
    ok: true,
    event: createdEvent,
    state: {
      ...state,
      events: [createdEvent, ...state.events],
      auditLogs: [auditEntry, ...state.auditLogs],
    },
  };
}

export interface UpdateStudioTierInput {
  readonly eventId: string;
  readonly tierId: string;
  readonly priceCents: number;
  readonly capacity: number;
  readonly autoAdvance: boolean;
  readonly twoForOne: boolean;
}

export function updateStudioTierInState(
  state: StudioWorkspaceState,
  input: UpdateStudioTierInput,
  nowIso = new Date().toISOString(),
):
  | {
      readonly ok: true;
      readonly state: StudioWorkspaceState;
      readonly auditLog: StudioAuditLogItem;
    }
  | { readonly ok: false; readonly error: string } {
  const event = state.events.find((ev) => ev.id === input.eventId);
  if (!event) return { ok: false, error: "Evento no encontrado." };
  const tier = event.tiers.find((t) => t.id === input.tierId);
  if (!tier) return { ok: false, error: "Fase no encontrada." };

  if (!Number.isSafeInteger(input.priceCents) || input.priceCents < 0) {
    return { ok: false, error: "El precio debe ser un monto válido en centavos enteros (>= $0.00)." };
  }
  if (tier.kind === "cortesia" && input.priceCents > 0) {
    return { ok: false, error: "Las fases de cortesía siempre deben costar $0.00 MXN." };
  }
  const issued = tier.soldCount + tier.courtesiesCount;
  if (!Number.isSafeInteger(input.capacity) || input.capacity < issued) {
    return {
      ok: false,
      error: `La capacidad no puede ser menor a los boletos ya emitidos (${issued}).`,
    };
  }

  const updatedTier: StudioTierItem = {
    ...tier,
    priceCents: input.priceCents,
    capacity: input.capacity,
    autoAdvance: input.autoAdvance,
    twoForOne: input.twoForOne,
    status: input.capacity === issued ? "sold_out" : tier.status === "sold_out" ? "active" : tier.status,
  };

  const priceChanged = updatedTier.priceCents !== tier.priceCents;
  const auditLog: StudioAuditLogItem = {
    id: nextStudioId("al"),
    orgId: state.organization.id,
    actorUserId: state.organization.actorUserId,
    actorLabel: state.organization.actorLabel,
    action: priceChanged ? "tier.price_updated" : "tier.updated",
    entityType: "tier",
    entityId: tier.id,
    eventId: event.id,
    summary: priceChanged
      ? `Actualizó precio de "${tier.name}": ${formatMxnCents(tier.priceCents)} → ${formatMxnCents(updatedTier.priceCents)} (aforo ${updatedTier.capacity})`
      : `Actualizó fase "${tier.name}" (aforo ${tier.capacity} → ${updatedTier.capacity})`,
    before: {
      priceCents: tier.priceCents,
      capacity: tier.capacity,
      autoAdvance: tier.autoAdvance,
      twoForOne: tier.twoForOne,
    },
    after: {
      priceCents: updatedTier.priceCents,
      capacity: updatedTier.capacity,
      autoAdvance: updatedTier.autoAdvance,
      twoForOne: updatedTier.twoForOne,
    },
    occurredAt: nowIso,
  };

  const nextEvents = state.events.map((ev) =>
    ev.id !== event.id
      ? ev
      : {
          ...ev,
          tiers: ev.tiers.map((t) => (t.id === tier.id ? updatedTier : t)),
        },
  );

  return {
    ok: true,
    auditLog,
    state: {
      ...state,
      events: nextEvents,
      auditLogs: [auditLog, ...state.auditLogs],
    },
  };
}

export interface IssueSingleCourtesyInput {
  readonly eventId: string;
  readonly tierId: string;
  readonly recipientName: string;
  readonly recipientEmail: string;
  readonly quantity: number;
  readonly note: string;
}

export function issueSingleCourtesyInState(
  state: StudioWorkspaceState,
  input: IssueSingleCourtesyInput,
  nowIso = new Date().toISOString(),
):
  | {
      readonly ok: true;
      readonly state: StudioWorkspaceState;
      readonly courtesy: StudioCourtesyItem;
      readonly auditLog: StudioAuditLogItem;
    }
  | { readonly ok: false; readonly error: string } {
  if (
    hasCsvFormulaInjectionPrefix(input.recipientName) ||
    hasCsvFormulaInjectionPrefix(input.recipientEmail) ||
    hasCsvFormulaInjectionPrefix(input.note)
  ) {
    return {
      ok: false,
      error: "Bloqueado por seguridad (anti CSV-Injection): evita prefijos =, +, -, @, tab o retorno de carro.",
    };
  }
  if (
    hasDisallowedCourtesyControlChars(input.recipientName) ||
    hasDisallowedCourtesyControlChars(input.recipientEmail) ||
    hasDisallowedCourtesyControlChars(input.note)
  ) {
    return {
      ok: false,
      error: "Los datos de la cortesía no pueden contener saltos de línea ni caracteres de control.",
    };
  }

  const name = input.recipientName.trim();
  const email = input.recipientEmail.trim().toLowerCase();
  if (name.length < 2 || name.length > 120) {
    return { ok: false, error: "Ingresa el nombre completo del invitado (2 a 120 caracteres)." };
  }
  if (!isValidCourtesyEmail(email)) {
    return { ok: false, error: "Ingresa un correo electrónico válido (ej. invitado@correo.mx)." };
  }
  if (!Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > 20) {
    return { ok: false, error: "La cantidad por cortesía debe estar entre 1 y 20 boletos." };
  }

  const event = state.events.find((ev) => ev.id === input.eventId);
  if (!event) return { ok: false, error: "Evento no encontrado." };
  const tier = event.tiers.find((t) => t.id === input.tierId);
  if (!tier) return { ok: false, error: "Selecciona una fase válida." };

  const remaining = tier.capacity - tier.soldCount - tier.courtesiesCount;
  if (input.quantity > remaining) {
    return {
      ok: false,
      error: `Capacidad insuficiente en "${tier.name}": disponibles ${remaining}, solicitadas ${input.quantity}.`,
    };
  }

  const courtesyId = nextStudioId("ct");
  const serialCodes = Array.from(
    { length: input.quantity },
    (_, idx) => `CRT-${courtesyId.replace(/-/g, "").slice(0, 6).toUpperCase()}${String(idx + 1).padStart(2, "0")}`,
  );

  const courtesy: StudioCourtesyItem = {
    id: courtesyId,
    eventId: event.id,
    tierId: tier.id,
    tierName: tier.name,
    recipientName: name,
    recipientEmailMasked: maskRecipientEmail(email),
    quantity: input.quantity,
    note: input.note.trim().length > 0 ? input.note.trim() : null,
    source: "single",
    serialCodes,
    issuedAt: nowIso,
  };

  const auditLog: StudioAuditLogItem = {
    id: nextStudioId("al"),
    orgId: state.organization.id,
    actorUserId: state.organization.actorUserId,
    actorLabel: state.organization.actorLabel,
    action: "courtesy.issued",
    entityType: "courtesy",
    entityId: courtesy.id,
    eventId: event.id,
    summary: `Emitió ${input.quantity} cortesía(s) en "${tier.name}" (destinatario redactado ${buildRecipientAuditTag(email)})`,
    before: { remainingCapacity: remaining },
    after: {
      source: "single",
      ticketsIssuedCount: input.quantity,
      recipientTag: buildRecipientAuditTag(email),
      remainingCapacity: remaining - input.quantity,
    },
    occurredAt: nowIso,
  };

  const nextEvents = state.events.map((ev) =>
    ev.id !== event.id
      ? ev
      : {
          ...ev,
          tiers: ev.tiers.map((t) =>
            t.id !== tier.id
              ? t
              : {
                  ...t,
                  courtesiesCount: t.courtesiesCount + input.quantity,
                  status:
                    t.soldCount + t.courtesiesCount + input.quantity >= t.capacity
                      ? ("sold_out" as const)
                      : t.status,
                },
          ),
        },
  );

  return {
    ok: true,
    courtesy,
    auditLog,
    state: {
      ...state,
      events: nextEvents,
      courtesies: [courtesy, ...state.courtesies],
      auditLogs: [auditLog, ...state.auditLogs],
    },
  };
}

export function issueCsvCourtesiesInState(
  state: StudioWorkspaceState,
  input: {
    readonly eventId: string;
    readonly rawCsv: string;
    readonly defaultTierId?: string | undefined;
  },
  nowIso = new Date().toISOString(),
):
  | {
      readonly ok: true;
      readonly state: StudioWorkspaceState;
      readonly issuedCount: number;
      readonly recipientsCount: number;
      readonly auditLog: StudioAuditLogItem;
    }
  | { readonly ok: false; readonly error: string } {
  const event = state.events.find((ev) => ev.id === input.eventId);
  if (!event) return { ok: false, error: "Evento no encontrado." };

  const tierMap = new Map(event.tiers.map((t) => [t.id, t]));
  const parsed = parseStudioCourtesiesCsv(
    input.rawCsv,
    event.tiers.map((t) => t.id),
    input.defaultTierId,
  );
  if (!parsed.ok) {
    return { ok: false, error: parsed.message };
  }

  // Verificar capacidad atómicamente antes de mutar
  const requestedPerTier = new Map<string, number>();
  for (const row of parsed.rows) {
    requestedPerTier.set(row.tierId, (requestedPerTier.get(row.tierId) ?? 0) + row.quantity);
  }
  for (const [tierId, reqQty] of requestedPerTier.entries()) {
    const tier = tierMap.get(tierId);
    if (!tier) return { ok: false, error: `La fase ${tierId} no existe en este evento.` };
    const remaining = tier.capacity - tier.soldCount - tier.courtesiesCount;
    if (reqQty > remaining) {
      return {
        ok: false,
        error: `Capacidad insuficiente en "${tier.name}": disponibles ${remaining}, lote solicita ${reqQty}.`,
      };
    }
  }

  const createdCourtesies: StudioCourtesyItem[] = [];
  const recipientTags: string[] = [];

  for (const row of parsed.rows) {
    const tier = tierMap.get(row.tierId)!;
    const id = nextStudioId("ct");
    const serialCodes = Array.from(
      { length: row.quantity },
      (_, idx) => `CRT-${id.replace(/-/g, "").slice(0, 6).toUpperCase()}${String(idx + 1).padStart(2, "0")}`,
    );
    recipientTags.push(buildRecipientAuditTag(row.recipientEmail));
    createdCourtesies.push({
      id,
      eventId: event.id,
      tierId: tier.id,
      tierName: tier.name,
      recipientName: row.recipientName,
      recipientEmailMasked: maskRecipientEmail(row.recipientEmail),
      quantity: row.quantity,
      note: "Importación CSV Studio",
      source: "csv_batch",
      serialCodes,
      issuedAt: nowIso,
    });
  }

  const auditLog: StudioAuditLogItem = {
    id: nextStudioId("al"),
    orgId: state.organization.id,
    actorUserId: state.organization.actorUserId,
    actorLabel: state.organization.actorLabel,
    action: "courtesy.csv_batch_issued",
    entityType: "courtesy",
    entityId: event.id,
    eventId: event.id,
    summary: `Importó lote CSV: ${parsed.rows.length} destinatario(s), ${parsed.totalTickets} cortesía(s) (PII redactada)`,
    before: null,
    after: {
      source: "csv_batch",
      recipientsCount: parsed.rows.length,
      ticketsIssuedCount: parsed.totalTickets,
      recipientTags: recipientTags.slice(0, 20),
    },
    occurredAt: nowIso,
  };

  const nextEvents = state.events.map((ev) =>
    ev.id !== event.id
      ? ev
      : {
          ...ev,
          tiers: ev.tiers.map((t) => {
            const added = requestedPerTier.get(t.id) ?? 0;
            if (added === 0) return t;
            const nextCount = t.courtesiesCount + added;
            return {
              ...t,
              courtesiesCount: nextCount,
              status: t.soldCount + nextCount >= t.capacity ? ("sold_out" as const) : t.status,
            };
          }),
        },
  );

  return {
    ok: true,
    issuedCount: parsed.totalTickets,
    recipientsCount: parsed.rows.length,
    auditLog,
    state: {
      ...state,
      events: nextEvents,
      courtesies: [...createdCourtesies, ...state.courtesies],
      auditLogs: [auditLog, ...state.auditLogs],
    },
  };
}

export function createRpLinkInState(
  state: StudioWorkspaceState,
  input: {
    readonly eventId: string;
    readonly code: string;
    readonly displayName: string;
    readonly commissionBps: number;
    readonly courtesyQuota: number;
  },
  nowIso = new Date().toISOString(),
):
  | {
      readonly ok: true;
      readonly state: StudioWorkspaceState;
      readonly rpLink: StudioRpLinkItem;
    }
  | { readonly ok: false; readonly error: string } {
  const code = input.code.trim().toLowerCase();
  const displayName = input.displayName.trim();

  if (!RP_CODE_RE.test(code)) {
    return {
      ok: false,
      error: "El código RP debe tener 3 a 32 caracteres (minúsculas, números, guion o guion bajo).",
    };
  }
  if (state.rpLinks.some((rp) => rp.code === code)) {
    return { ok: false, error: `El código "/r/${code}" ya está registrado.` };
  }
  if (displayName.length < 2 || displayName.length > 80) {
    return { ok: false, error: "Ingresa el nombre del promotor RP (2 a 80 caracteres)." };
  }
  if (!Number.isSafeInteger(input.commissionBps) || input.commissionBps < 0 || input.commissionBps > 3000) {
    return { ok: false, error: "La comisión debe estar entre 0.00% y 30.00% (0–3000 bps)." };
  }
  if (!Number.isSafeInteger(input.courtesyQuota) || input.courtesyQuota < 0 || input.courtesyQuota > 500) {
    return { ok: false, error: "El cupo de cortesías debe estar entre 0 y 500." };
  }

  const rpLink: StudioRpLinkItem = {
    id: nextStudioId("rp"),
    eventId: input.eventId,
    code,
    displayName,
    commissionBps: input.commissionBps,
    courtesyQuota: input.courtesyQuota,
    clicks: 0,
    attributedOrders: 0,
    attributedRevenueCents: 0,
    isActive: true,
  };

  const auditLog: StudioAuditLogItem = {
    id: nextStudioId("al"),
    orgId: state.organization.id,
    actorUserId: state.organization.actorUserId,
    actorLabel: state.organization.actorLabel,
    action: "rp.created",
    entityType: "rp",
    entityId: rpLink.id,
    eventId: input.eventId,
    summary: `Creó enlace RP /r/${rpLink.code} (${formatBpsPercent(rpLink.commissionBps)} comisión)`,
    before: null,
    after: {
      code: rpLink.code,
      commissionBps: rpLink.commissionBps,
      courtesyQuota: rpLink.courtesyQuota,
    },
    occurredAt: nowIso,
  };

  return {
    ok: true,
    rpLink,
    state: {
      ...state,
      rpLinks: [rpLink, ...state.rpLinks],
      auditLogs: [auditLog, ...state.auditLogs],
    },
  };
}

export function refundStudioOrderInState(
  state: StudioWorkspaceState,
  input: {
    readonly orderId: string;
    readonly revocationRef: string;
  },
  nowIso = new Date().toISOString(),
):
  | {
      readonly ok: true;
      readonly state: StudioWorkspaceState;
      readonly order: StudioOrderItem;
      readonly auditLog: StudioAuditLogItem;
    }
  | { readonly ok: false; readonly error: string } {
  const existing = state.orders.find((o) => o.id === input.orderId);
  if (!existing) {
    return { ok: false, error: "Orden no encontrada en la organización." };
  }
  if (existing.status !== "paid") {
    return { ok: false, error: "La orden ya fue reembolsada o no está pagada." };
  }

  const updatedOrder: StudioOrderItem = {
    ...existing,
    status: "refunded",
    rpCommissionCents: 0,
    revocationRef: input.revocationRef,
    refundedAtIso: nowIso,
  };

  const auditLog: StudioAuditLogItem = {
    id: nextStudioId("al-ref"),
    orgId: state.organization.id,
    actorUserId: state.organization.actorUserId,
    actorLabel: state.organization.actorLabel,
    action: "order.refunded_and_revoked",
    entityType: "order",
    entityId: existing.id,
    eventId: existing.eventId,
    summary: `Reembolsó orden ${existing.orderCode} (${formatMxnCents(existing.grossCents)}) y revocó ${formatIntegerCount(existing.ticketsCount)} código(s) QR al instante (${input.revocationRef})`,
    before: { status: "paid", qrRevoked: false },
    after: {
      status: "refunded",
      qrRevoked: true,
      revokedNoncesCount: existing.ticketsCount,
      refundedCents: existing.grossCents,
    },
    occurredAt: nowIso,
  };

  return {
    ok: true,
    order: updatedOrder,
    auditLog,
    state: {
      ...state,
      orders: state.orders.map((o) => (o.id === existing.id ? updatedOrder : o)),
      auditLogs: [auditLog, ...state.auditLogs],
    },
  };
}

export function cancelStudioEventInState(
  state: StudioWorkspaceState,
  input: { readonly eventId: string; readonly reason: string },
  nowIso = new Date().toISOString(),
):
  | {
      readonly ok: true;
      readonly state: StudioWorkspaceState;
      readonly refundedOrdersCount: number;
      readonly revokedTicketsCount: number;
      readonly auditLog: StudioAuditLogItem;
    }
  | { readonly ok: false; readonly error: string } {
  const target = state.events.find((ev) => ev.id === input.eventId);
  if (!target) return { ok: false, error: "Evento no encontrado en la organización." };
  if (target.status === "ended") {
    return { ok: false, error: "El evento ya está finalizado o cancelado." };
  }

  let refundedOrdersCount = 0;
  let revokedTicketsCount = 0;
  const nextOrders = state.orders.map((order) => {
    if (order.eventId !== target.id || order.status !== "paid") return order;
    refundedOrdersCount += 1;
    revokedTicketsCount += order.ticketsCount;
    return {
      ...order,
      status: "refunded" as const,
      rpCommissionCents: 0,
      revocationRef: "REV-EVENT-CANCEL",
      refundedAtIso: nowIso,
    };
  });

  const nextEvents = state.events.map((ev) =>
    ev.id === target.id ? { ...ev, status: "ended" as const } : ev,
  );

  const auditLog: StudioAuditLogItem = {
    id: nextStudioId("al-can"),
    orgId: state.organization.id,
    actorUserId: state.organization.actorUserId,
    actorLabel: state.organization.actorLabel,
    action: "event.cancelled_and_revoked",
    entityType: "event",
    entityId: target.id,
    eventId: target.id,
    summary: `Canceló "${target.title}": ${formatIntegerCount(refundedOrdersCount)} orden(es) reembolsada(s) y ${formatIntegerCount(revokedTicketsCount)} boleto(s) QR revocado(s) (${input.reason})`,
    before: { status: target.status },
    after: { status: "ended", refundedOrdersCount, revokedTicketsCount },
    occurredAt: nowIso,
  };

  return {
    ok: true,
    refundedOrdersCount,
    revokedTicketsCount,
    auditLog,
    state: {
      ...state,
      events: nextEvents,
      orders: nextOrders,
      auditLogs: [auditLog, ...state.auditLogs],
    },
  };
}

export function recordStudioExportInState(
  state: StudioWorkspaceState,
  input: {
    readonly eventId: string;
    readonly jobId: string;
    readonly rowCount: number;
    readonly byteLength: number;
    readonly sha256Hex: string;
    readonly engine: "export_container_do" | "worker_stream";
  },
  nowIso = new Date().toISOString(),
): { readonly state: StudioWorkspaceState; readonly auditLog: StudioAuditLogItem } {
  const auditLog: StudioAuditLogItem = {
    id: nextStudioId("al-exp"),
    orgId: state.organization.id,
    actorUserId: state.organization.actorUserId,
    actorLabel: state.organization.actorLabel,
    action: "report.export_generated",
    entityType: "export",
    entityId: input.jobId,
    eventId: input.eventId,
    summary: `Generó exportación CSV masiva (${formatIntegerCount(input.rowCount)} filas · SHA-256 ${input.sha256Hex.slice(0, 12)}…) vía ExportContainerDO`,
    before: null,
    after: {
      rowCount: input.rowCount,
      byteLength: input.byteLength,
      sha256Prefix: input.sha256Hex.slice(0, 16),
      engine: input.engine,
    },
    occurredAt: nowIso,
  };

  return {
    auditLog,
    state: {
      ...state,
      auditLogs: [auditLog, ...state.auditLogs],
    },
  };
}

function readPersistedWorkspace(): StudioWorkspaceState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(STUDIO_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const events: unknown = Reflect.get(parsed, "events");
    const auditLogs: unknown = Reflect.get(parsed, "auditLogs");
    if (!Array.isArray(events) || !Array.isArray(auditLogs)) return null;
    return parsed as StudioWorkspaceState;
  } catch {
    return null;
  }
}

function writePersistedWorkspace(state: StudioWorkspaceState): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(STUDIO_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignorar cuotas de almacenamiento en modo privado
  }
}

export type StudioSyncMode = "loading" | "api" | "preview" | "error";

function mapApiTrustTier(raw: string): TrustTierLevel {
  if (raw === "tier_3") return 3;
  if (raw === "tier_2") return 2;
  return 1;
}

function mapApiEventToStudioItem(ev: ApiStudioEventDto): StudioEventItem {
  return {
    id: ev.id,
    orgId: ev.organizationId,
    title: ev.title,
    slug: ev.slug,
    city: ev.city,
    cityLabel: CITY_LABELS[ev.city] ?? ev.city.toUpperCase(),
    category: ev.category,
    venueName: ev.venueName,
    startsAt: ev.startsAt,
    timezone: ev.timezone,
    status: ev.status,
    description: ev.description,
    allowMixedCart: ev.allowMixedCart,
    tiers: ev.tiers.map((t) => ({
      id: t.id,
      name: t.name,
      kind: t.kind === "addon" ? "general" : t.kind,
      priceCents: t.priceCents,
      capacity: t.capacity,
      soldCount: t.soldCount,
      courtesiesCount: t.courtesiesCount,
      autoAdvance: t.autoAdvance,
      twoForOne: t.twoForOne,
      status: t.status,
    })),
  };
}

function mapApiOrderToStudioItem(order: ApiStudioOrderDto): StudioOrderItem {
  const validMethod: StudioOrderItem["method"] =
    order.method === "spei" ||
    order.method === "card" ||
    order.method === "apple_pay" ||
    order.method === "mp_wallet" ||
    order.method === "free"
      ? order.method
      : "card";
  return {
    id: order.id,
    orderCode: order.orderCode,
    eventId: order.eventId,
    eventTitle: order.eventTitle,
    buyerDisplayName: order.buyerDisplayName,
    buyerEmailMasked: order.buyerEmailMasked,
    status: order.status,
    method: validMethod,
    ticketsCount: order.ticketsCount,
    grossCents: order.grossCents,
    organizerNetCents: order.organizerNetCents,
    rpCode: order.rpCode,
    rpCommissionCents: order.rpCommissionCents,
    createdAt: order.createdAt,
  };
}

function mapApiRpToStudioItem(rp: ApiStudioRpDto, fallbackEventId: string): StudioRpLinkItem {
  return {
    id: rp.id,
    eventId: rp.eventId ?? fallbackEventId,
    code: rp.code,
    displayName: rp.displayName,
    commissionBps: rp.commissionBps,
    courtesyQuota: rp.courtesyQuota,
    clicks: rp.clicksCount ?? 0,
    attributedOrders: rp.attributedOrdersCount ?? 0,
    attributedRevenueCents: rp.attributedRevenueCents ?? 0,
    isActive: rp.isActive,
  };
}

function mapApiAuditToStudioItem(entry: ApiStudioAuditLogDto): StudioAuditLogItem {
  const knownAction: StudioAuditAction =
    entry.action === "event.created" ||
    entry.action === "event.published" ||
    entry.action === "event.cancelled_and_revoked" ||
    entry.action === "tier.price_updated" ||
    entry.action === "tier.updated" ||
    entry.action === "courtesy.issued" ||
    entry.action === "courtesy.csv_batch_issued" ||
    entry.action === "rp.created" ||
    entry.action === "order.refunded_and_revoked" ||
    entry.action === "report.export_generated"
      ? entry.action
      : "event.created";
  return {
    id: entry.id,
    orgId: entry.orgId,
    actorUserId: entry.actorUserId,
    actorLabel: "Operador autenticado",
    action: knownAction,
    entityType: entry.entityType,
    entityId: entry.entityId,
    eventId: entry.entityType === "event" ? entry.entityId : "",
    summary: `Acción ${entry.action} sobre ${entry.entityType} (${entry.entityId.slice(0, 8)})`,
    before: entry.before,
    after: entry.after,
    occurredAt: entry.occurredAt,
  };
}

export function useStudioWorkspace() {
  const [workspace, setWorkspace] = useState<StudioWorkspaceState>(() =>
    createInitialStudioWorkspace(),
  );
  const [syncMode, setSyncMode] = useState<StudioSyncMode>("loading");
  const [syncError, setSyncError] = useState<string | null>(null);

  const workspaceRef = useRef<StudioWorkspaceState>(workspace);
  const syncModeRef = useRef<StudioSyncMode>(syncMode);
  const syncErrorRef = useRef<string | null>(syncError);
  const hydrationPromiseRef = useRef<Promise<{
    readonly mode: Exclude<StudioSyncMode, "loading">;
    readonly workspace: StudioWorkspaceState;
    readonly error: string | null;
  }> | null>(null);

  workspaceRef.current = workspace;
  syncModeRef.current = syncMode;
  syncErrorRef.current = syncError;

  const hydrateFromApi = useCallback(async (signal?: AbortSignal) => {
    const run = async (): Promise<{
      readonly mode: Exclude<StudioSyncMode, "loading">;
      readonly workspace: StudioWorkspaceState;
      readonly error: string | null;
    }> => {
      setSyncError(null);
      syncErrorRef.current = null;
      const me = await fetchMeSummary(signal);
      if (signal?.aborted) {
        return { mode: "preview", workspace: workspaceRef.current, error: null };
      }

      if (!me.ok) {
        if (me.kind === "unauthenticated" || me.kind === "offline") {
          const stored = readPersistedWorkspace() ?? workspaceRef.current;
          setWorkspace(stored);
          workspaceRef.current = stored;
          setSyncMode("preview");
          syncModeRef.current = "preview";
          return { mode: "preview", workspace: stored, error: null };
        }
        setSyncError(me.message);
        syncErrorRef.current = me.message;
        setSyncMode("error");
        syncModeRef.current = "error";
        return { mode: "error", workspace: workspaceRef.current, error: me.message };
      }

      if (!me.data.authenticated || !me.data.user) {
        const stored = readPersistedWorkspace() ?? workspaceRef.current;
        setWorkspace(stored);
        workspaceRef.current = stored;
        setSyncMode("preview");
        syncModeRef.current = "preview";
        return { mode: "preview", workspace: stored, error: null };
      }

      const membership = me.data.memberships?.[0];
      if (!membership) {
        setSyncMode("preview");
        syncModeRef.current = "preview";
        return { mode: "preview", workspace: workspaceRef.current, error: null };
      }

      const orgId = membership.organizationId;
      const [eventsRes, ordersRes, auditsRes, rpsRes] = await Promise.all([
        fetchStudioEvents(orgId, signal),
        fetchStudioOrders(orgId, signal),
        fetchStudioAuditLogs(orgId, signal),
        fetchStudioRps(orgId, signal),
      ]);
      if (signal?.aborted) {
        return { mode: "preview", workspace: workspaceRef.current, error: null };
      }

      // MEDIUM-3: Nunca degradar silenciosamente a modo preview/demo cuando una sesión real recibe 403/500
      if (!eventsRes.ok) {
        setSyncError(eventsRes.message);
        syncErrorRef.current = eventsRes.message;
        setSyncMode("error");
        syncModeRef.current = "error";
        return { mode: "error", workspace: workspaceRef.current, error: eventsRes.message };
      }

      const partialErrors: string[] = [];
      if (!ordersRes.ok) partialErrors.push(`órdenes (${ordersRes.message})`);
      if (!auditsRes.ok) partialErrors.push(`auditoría (${auditsRes.message})`);
      if (!rpsRes.ok) partialErrors.push(`RPs (${rpsRes.message})`);
      const partialMessage =
        partialErrors.length > 0
          ? `Sincronización parcial: no se pudieron cargar ${partialErrors.join(", ")}.`
          : null;
      if (partialMessage) {
        setSyncError(partialMessage);
        syncErrorRef.current = partialMessage;
      }

      const mappedEvents = eventsRes.data.events.map(mapApiEventToStudioItem);
      const defaultEventId = mappedEvents[0]?.id ?? "";
      const mappedOrders = ordersRes.ok ? ordersRes.data.orders.map(mapApiOrderToStudioItem) : [];
      const mappedAudits = auditsRes.ok ? auditsRes.data.auditLogs.map(mapApiAuditToStudioItem) : [];
      const mappedRps = rpsRes.ok
        ? rpsRes.data.rps.map((rp) => mapApiRpToStudioItem(rp, defaultEventId))
        : [];

      const nextWorkspace: StudioWorkspaceState = {
        organization: {
          id: orgId,
          slug: membership.slug,
          displayName: membership.displayName,
          trustTier: mapApiTrustTier(membership.trustTier),
          actorUserId: me.data.user.id,
          actorLabel: `${me.data.user.fullName} (${membership.role})`,
        },
        events: mappedEvents,
        courtesies: [],
        rpLinks: mappedRps,
        orders: mappedOrders,
        auditLogs: mappedAudits,
      };
      setWorkspace(nextWorkspace);
      workspaceRef.current = nextWorkspace;
      setSyncMode("api");
      syncModeRef.current = "api";
      return { mode: "api", workspace: nextWorkspace, error: partialMessage };
    };

    const promise = run();
    hydrationPromiseRef.current = promise;
    return promise;
  }, []);

  // Hidrata desde api-core si hay sesión activa; de lo contrario conserva sessionStorage local sin diferencias SSR
  useEffect(() => {
    const controller = new AbortController();
    void hydrateFromApi(controller.signal);
    return () => controller.abort();
  }, [hydrateFromApi]);

  const waitUntilSynced = useCallback(async () => {
    if (syncModeRef.current !== "loading") {
      return {
        mode: syncModeRef.current,
        workspace: workspaceRef.current,
        error: syncErrorRef.current,
      };
    }
    if (hydrationPromiseRef.current) {
      return hydrationPromiseRef.current;
    }
    return hydrateFromApi();
  }, [hydrateFromApi]);

  const commit = useCallback((next: StudioWorkspaceState, modeOverride?: StudioSyncMode) => {
    setWorkspace(next);
    workspaceRef.current = next;
    const effectiveMode = modeOverride ?? syncModeRef.current;
    if (effectiveMode === "preview") {
      writePersistedWorkspace(next);
    }
  }, []);

  const createEvent = useCallback(
    async (input: CreateStudioEventInput) => {
      const synced = await waitUntilSynced();
      if (synced.mode === "error") {
        return {
          ok: false as const,
          error: synced.error ?? "No hay sincronización válida con el servidor.",
        };
      }
      const currentWorkspace = synced.workspace;
      if (synced.mode === "api") {
        const apiRes = await apiCreateStudioEvent(currentWorkspace.organization.id, {
          title: input.title,
          slug: input.slug,
          city: input.city,
          category: input.category,
          venueName: input.venueName,
          startsAt: input.startsAt,
          timezone: input.timezone,
          description: input.description,
          allowMixedCart: input.allowMixedCart,
          tiers: input.tiers,
        });
        if (!apiRes.ok) {
          return { ok: false as const, error: apiRes.message };
        }
        const created = mapApiEventToStudioItem(apiRes.data.event);
        const nextState: StudioWorkspaceState = {
          ...currentWorkspace,
          events: [created, ...currentWorkspace.events],
        };
        commit(nextState, "api");
        return { ok: true as const, state: nextState, event: created };
      }
      const res = createStudioEventInState(currentWorkspace, input);
      if (res.ok) commit(res.state, "preview");
      return res;
    },
    [commit, waitUntilSynced],
  );

  const updateTier = useCallback(
    async (input: UpdateStudioTierInput) => {
      const synced = await waitUntilSynced();
      if (synced.mode === "error") {
        return {
          ok: false as const,
          error: synced.error ?? "No hay sincronización válida con el servidor.",
        };
      }
      const currentWorkspace = synced.workspace;
      if (synced.mode === "api") {
        const apiRes = await apiUpdateStudioTier(
          currentWorkspace.organization.id,
          input.eventId,
          input.tierId,
          {
            priceCents: input.priceCents,
            capacity: input.capacity,
            autoAdvance: input.autoAdvance,
            twoForOne: input.twoForOne,
          },
        );
        if (!apiRes.ok) {
          return { ok: false as const, error: apiRes.message };
        }
      }
      const res = updateStudioTierInState(currentWorkspace, input);
      if (res.ok) commit(res.state, synced.mode);
      return res;
    },
    [commit, waitUntilSynced],
  );

  const issueSingleCourtesy = useCallback(
    async (input: IssueSingleCourtesyInput) => {
      const synced = await waitUntilSynced();
      if (synced.mode === "error") {
        return {
          ok: false as const,
          error: synced.error ?? "No hay sincronización válida con el servidor.",
        };
      }
      const currentWorkspace = synced.workspace;
      if (synced.mode === "api") {
        const apiRes = await apiIssueCourtesy(currentWorkspace.organization.id, input.eventId, {
          mode: "single",
          recipientName: input.recipientName,
          recipientEmail: input.recipientEmail,
          tierId: input.tierId,
          quantity: input.quantity,
          ...(input.note.trim().length > 0 ? { note: input.note.trim() } : {}),
        });
        if (!apiRes.ok) {
          return { ok: false as const, error: apiRes.message };
        }
      }
      const res = issueSingleCourtesyInState(currentWorkspace, input);
      if (res.ok) commit(res.state, synced.mode);
      return res;
    },
    [commit, waitUntilSynced],
  );

  const issueCsvCourtesies = useCallback(
    async (input: {
      readonly eventId: string;
      readonly rawCsv: string;
      readonly defaultTierId?: string | undefined;
    }) => {
      const synced = await waitUntilSynced();
      if (synced.mode === "error") {
        return {
          ok: false as const,
          error: synced.error ?? "No hay sincronización válida con el servidor.",
        };
      }
      const currentWorkspace = synced.workspace;
      if (synced.mode === "api") {
        const apiRes = await apiIssueCourtesy(currentWorkspace.organization.id, input.eventId, {
          mode: "csv",
          csv: input.rawCsv,
          ...(input.defaultTierId ? { defaultTierId: input.defaultTierId } : {}),
        });
        if (!apiRes.ok) {
          return { ok: false as const, error: apiRes.message };
        }
      }
      const res = issueCsvCourtesiesInState(currentWorkspace, input);
      if (res.ok) commit(res.state, synced.mode);
      return res;
    },
    [commit, waitUntilSynced],
  );

  const createRpLink = useCallback(
    async (input: {
      readonly eventId: string;
      readonly code: string;
      readonly displayName: string;
      readonly commissionBps: number;
      readonly courtesyQuota: number;
    }) => {
      const synced = await waitUntilSynced();
      if (synced.mode === "error") {
        return {
          ok: false as const,
          error: synced.error ?? "No hay sincronización válida con el servidor.",
        };
      }
      const currentWorkspace = synced.workspace;
      if (synced.mode === "api") {
        const apiRes = await apiCreateRpLink(currentWorkspace.organization.id, {
          eventId: input.eventId,
          code: input.code,
          displayName: input.displayName,
          commissionBps: input.commissionBps,
          courtesyQuota: input.courtesyQuota,
        });
        if (!apiRes.ok) {
          return { ok: false as const, error: apiRes.message };
        }
      }
      const res = createRpLinkInState(currentWorkspace, input);
      if (res.ok) commit(res.state, synced.mode);
      return res;
    },
    [commit, waitUntilSynced],
  );

  const refundOrder = useCallback(
    async (input: { readonly orderId: string; readonly revocationRef: string }) => {
      const synced = await waitUntilSynced();
      if (synced.mode === "error") {
        return {
          ok: false as const,
          error: synced.error ?? "No hay sincronización válida con el servidor.",
        };
      }
      const currentWorkspace = synced.workspace;
      if (synced.mode === "api") {
        const apiRes = await apiRefundOrder(
          currentWorkspace.organization.id,
          input.orderId,
          generateClientIdempotencyKey(`refund-${input.orderId.slice(0, 8)}`),
          "refund",
        );
        if (!apiRes.ok) {
          return {
            ok: false as const,
            error: apiRes.message,
            stepUpRequired: apiRes.kind === "step_up_required",
          };
        }
      }
      const res = refundStudioOrderInState(currentWorkspace, input);
      if (res.ok) commit(res.state, synced.mode);
      return res;
    },
    [commit, waitUntilSynced],
  );

  const cancelEvent = useCallback(
    async (input: { readonly eventId: string; readonly reason: string }) => {
      const synced = await waitUntilSynced();
      if (synced.mode === "error") {
        return {
          ok: false as const,
          error: synced.error ?? "No hay sincronización válida con el servidor.",
        };
      }
      const currentWorkspace = synced.workspace;
      if (synced.mode === "api") {
        const apiRes = await apiCancelEvent(
          currentWorkspace.organization.id,
          input.eventId,
          generateClientIdempotencyKey(`cancel-${input.eventId.slice(0, 8)}`),
          input.reason,
        );
        if (!apiRes.ok) {
          return {
            ok: false as const,
            error: apiRes.message,
            stepUpRequired: apiRes.kind === "step_up_required",
          };
        }
      }
      const res = cancelStudioEventInState(currentWorkspace, input);
      if (res.ok) commit(res.state, synced.mode);
      return res;
    },
    [commit, waitUntilSynced],
  );

  const recordExport = useCallback(
    (input: {
      readonly eventId: string;
      readonly jobId: string;
      readonly rowCount: number;
      readonly byteLength: number;
      readonly sha256Hex: string;
      readonly engine: "export_container_do" | "worker_stream";
    }) => {
      const res = recordStudioExportInState(workspaceRef.current, input);
      commit(res.state);
      return res.auditLog;
    },
    [commit],
  );

  const kpis = useMemo(() => computeDashboardKpis(workspace), [workspace]);

  return {
    workspace,
    syncMode,
    syncError,
    kpis,
    refreshWorkspace: hydrateFromApi,
    waitUntilSynced,
    createEvent,
    updateTier,
    issueSingleCourtesy,
    issueCsvCourtesies,
    createRpLink,
    refundOrder,
    cancelEvent,
    recordExport,
  };
}
