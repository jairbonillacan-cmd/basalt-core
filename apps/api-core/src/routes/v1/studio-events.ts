/**
 * F1-010 (🟡 Tier Amarillo) — Promoter Studio Core API (`/api/v1/studio/orgs/:orgId/...`).
 * Cumple RF-10, ADR-002, ADR-005, ADR-006, ADR-010 y ADR-012:
 * - Todos los endpoints protegidos con `requireOrgPermission` (RBAC + aislamiento cross-tenant + CSRF `Origin` + `Cache-Control: private, no-store`).
 * - Aritmética 100% entera en centavos `Cents` (`BIGINT`), cero `float`, cero `Math.random()`.
 * - Publicación de eventos validada contra Trust Tiers vía `assertOrgCanPublishEvent` (`403 TIER_PAYMENTS_LOCKED` en Tier 1 pagado).
 * - Parser CSV estricto para cortesías masivas (`<= 500` filas, defensa anti CSV-Injection contra `=`, `+`, `-`, `@`, `\t`, `\r` y respeto atómico de capacidad).
 * - Escritura obligatoria e inmutable en `audit_logs` (sin PII sensible) en mutaciones de precio/fase y emisión de cortesías.
 */

import {
  ZERO_CENTS,
  addCents,
  cents,
  generateUuidV7,
  isValidUuid,
  lineItemKindSchema,
  nonNegativeIntCentsSchema,
  normalizeSlug,
  slugStringSchema,
  toSafeNumber,
  validateSlug,
  type Cents,
  type LineItemKind,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import { emitSafeAuditLog, sha256Base64Url } from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import { extractClientIp } from "../../auth/session";
import {
  authErrorResponse,
  isValidEmail,
  normalizeEmail,
  parseStrictJsonObject,
  type AuthAppEnv,
} from "../../auth/types";
import { hasOrgPermission, requireOrgPermission } from "../../middleware/rbac";
import {
  assertOrgCanPublishEvent,
  type OnboardingOrganizationRecord,
  type OnboardingStore,
} from "./orgs-onboarding";

export const MAX_CSV_COURTESY_ROWS = 500;
const MAX_CSV_BYTES = 128 * 1024;
const MAX_COURTESY_QTY_PER_ROW = 20;
const MAX_TIERS_PER_EVENT = 20;
const MAX_TIER_CAPACITY = 1_000_000;
const ISO_OFFSET_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const CONTROL_CHAR_RE = /\p{Cc}/u;

const ALLOWED_MX_CITIES = new Set<string>([
  "cdmx",
  "guadalajara",
  "monterrey",
  "queretaro",
  "puebla",
  "tulum",
  "cancun",
  "merida",
  "playa-del-carmen",
  "oaxaca",
  "tijuana",
]);

const ALLOWED_CATEGORIES = new Set<string>([
  "musica",
  "comedia",
  "networking",
  "teatro",
  "congresos",
  "festivales",
  "experiencias",
]);

const ALLOWED_MX_TIMEZONES = new Set<string>([
  "America/Mexico_City",
  "America/Monterrey",
  "America/Cancun",
  "America/Tijuana",
  "America/Mazatlan",
  "America/Merida",
  "America/Hermosillo",
]);

const ALLOWED_EVENT_STATUSES = new Set<StudioEventStatus>([
  "draft",
  "published",
  "paused",
  "ended",
]);

const ALLOWED_PATCH_EVENT_STATUSES = new Set<Exclude<StudioEventStatus, "published">>([
  "draft",
  "paused",
  "ended",
]);

const ALLOWED_TIER_STATUSES = new Set<StudioTierStatus>(["active", "paused", "scheduled"]);
const ALLOWED_ORDER_STATUSES = new Set<StudioOrderStatus>([
  "paid",
  "pending",
  "refunded",
  "cancelled",
]);

const CREATE_EVENT_KEYS = new Set<string>([
  "title",
  "slug",
  "city",
  "category",
  "venueName",
  "startsAt",
  "timezone",
  "description",
  "allowMixedCart",
  "tiers",
]);

const CREATE_TIER_KEYS = new Set<string>([
  "name",
  "kind",
  "priceCents",
  "capacity",
  "autoAdvance",
  "twoForOne",
]);

const PATCH_EVENT_KEYS = new Set<string>([
  "title",
  "venueName",
  "startsAt",
  "timezone",
  "description",
  "allowMixedCart",
  "status",
]);

const PATCH_TIER_KEYS = new Set<string>([
  "name",
  "priceCents",
  "capacity",
  "autoAdvance",
  "twoForOne",
  "status",
]);

const ISSUE_COURTESY_KEYS = new Set<string>([
  "mode",
  "recipientName",
  "recipientEmail",
  "tierId",
  "quantity",
  "note",
  "csv",
  "defaultTierId",
]);

type StudioEventStatus = "draft" | "published" | "paused" | "ended";
type StudioTierStatus = "active" | "paused" | "sold_out" | "scheduled";
type StudioOrderStatus = "paid" | "pending" | "refunded" | "cancelled";
type StudioOrderMethod =
  | "spei"
  | "card"
  | "apple_pay"
  | "google_pay"
  | "mp_wallet"
  | "oxxo"
  | "free"
  | "box_office_cash"
  | "box_office_tap";

type StudioAuditAction =
  | "event.created"
  | "event.updated"
  | "event.published"
  | "tier.price_updated"
  | "tier.updated"
  | "courtesy.issued"
  | "courtesy.csv_batch_issued";

const ALLOWED_STUDIO_AUDIT_ACTIONS = new Set<StudioAuditAction>([
  "event.created",
  "event.updated",
  "event.published",
  "tier.price_updated",
  "tier.updated",
  "courtesy.issued",
  "courtesy.csv_batch_issued",
]);

interface StudioTierRecord {
  readonly id: string;
  readonly eventId: string;
  readonly name: string;
  readonly kind: LineItemKind;
  readonly priceCents: Cents;
  readonly capacity: number;
  readonly soldCount: number;
  readonly courtesiesCount: number;
  readonly autoAdvance: boolean;
  readonly twoForOne: boolean;
  readonly status: StudioTierStatus;
  readonly sortOrder: number;
  readonly updatedAt: string;
}

export interface StudioTierDto {
  readonly id: string;
  readonly eventId: string;
  readonly name: string;
  readonly kind: LineItemKind;
  readonly priceCents: number;
  readonly capacity: number;
  readonly soldCount: number;
  readonly courtesiesCount: number;
  readonly remainingCapacity: number;
  readonly autoAdvance: boolean;
  readonly twoForOne: boolean;
  readonly status: StudioTierStatus;
  readonly sortOrder: number;
  readonly updatedAt: string;
}

export interface StudioEventRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly title: string;
  readonly slug: string;
  readonly city: string;
  readonly category: string;
  readonly venueName: string;
  readonly startsAt: string;
  readonly timezone: string;
  readonly status: StudioEventStatus;
  readonly description: string;
  readonly allowMixedCart: boolean;
  readonly tiers: readonly StudioTierRecord[];
  readonly publishedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StudioEventDto {
  readonly id: string;
  readonly organizationId: string;
  readonly title: string;
  readonly slug: string;
  readonly city: string;
  readonly category: string;
  readonly venueName: string;
  readonly startsAt: string;
  readonly timezone: string;
  readonly status: StudioEventStatus;
  readonly description: string;
  readonly allowMixedCart: boolean;
  readonly tiers: readonly StudioTierDto[];
  readonly publishedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StudioCourtesyRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly tierId: string;
  readonly recipientName: string;
  readonly recipientEmailHash: string;
  readonly recipientEmailMasked: string;
  readonly quantity: number;
  readonly note: string | null;
  readonly source: "single" | "csv_batch";
  readonly serialCodes: readonly string[];
  readonly issuedByUserId: string;
  readonly issuedAt: string;
}

interface StudioOrderRecord {
  readonly id: string;
  readonly orderCode: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerDisplayName: string;
  readonly buyerEmailMasked: string;
  readonly status: StudioOrderStatus;
  readonly method: StudioOrderMethod;
  readonly ticketsCount: number;
  readonly grossCents: Cents;
  readonly organizerNetCents: Cents;
  readonly rpCode: string | null;
  readonly rpCommissionCents: Cents;
  readonly createdAt: string;
}

export interface StudioOrderDto {
  readonly id: string;
  readonly orderCode: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerDisplayName: string;
  readonly buyerEmailMasked: string;
  readonly status: StudioOrderStatus;
  readonly method: StudioOrderMethod;
  readonly ticketsCount: number;
  readonly grossCents: number;
  readonly organizerNetCents: number;
  readonly rpCode: string | null;
  readonly rpCommissionCents: number;
  readonly createdAt: string;
}

export interface StudioAuditLogRecord {
  readonly id: string;
  readonly orgId: string;
  readonly actorUserId: string;
  readonly action: StudioAuditAction;
  readonly entityType: "event" | "tier" | "courtesy";
  readonly entityId: string;
  readonly before: Readonly<Record<string, unknown>> | null;
  readonly after: Readonly<Record<string, unknown>> | null;
  readonly occurredAt: string;
}

export interface StudioEventsStore {
  listEventsByOrg(orgId: string): readonly StudioEventRecord[];
  getEventByIdForOrg(orgId: string, eventId: string): StudioEventRecord | null;
  getEventById(eventId: string): StudioEventRecord | null;
  getEventBySlug(slug: string): StudioEventRecord | null;
  saveEvent(event: StudioEventRecord): StudioEventRecord;
  listCourtesiesByOrg(orgId: string): readonly StudioCourtesyRecord[];
  listCourtesiesByEvent(orgId: string, eventId: string): readonly StudioCourtesyRecord[];
  saveCourtesies(records: readonly StudioCourtesyRecord[]): void;
  recordOrder(order: StudioOrderRecord): StudioOrderRecord;
  updateOrderStatus(orgId: string, orderId: string, status: StudioOrderStatus): boolean;
  listOrdersByOrg(
    orgId: string,
    filters?: {
      readonly eventId?: string | undefined;
      readonly status?: StudioOrderStatus | undefined;
      readonly rpCode?: string | undefined;
    },
  ): readonly StudioOrderRecord[];
  appendAuditLog(entry: StudioAuditLogRecord): StudioAuditLogRecord;
  listAuditLogsByOrg(
    orgId: string,
    options?: {
      readonly entityId?: string | undefined;
      readonly action?: StudioAuditAction | undefined;
      readonly limit?: number | undefined;
    },
  ): readonly StudioAuditLogRecord[];
}

export interface StudioEventSyncedContext {
  readonly actorUserId: string;
  readonly isNew?: boolean | undefined;
  readonly env?: Env | undefined;
}

export interface StudioEventsRoutesOptions {
  readonly authService: AuthService;
  readonly onboardingStore: OnboardingStore;
  readonly store?: StudioEventsStore | undefined;
  readonly onEventSynced?:
    | ((event: StudioEventRecord, ctx?: StudioEventSyncedContext) => void | Promise<void>)
    | undefined;
}

interface ParsedCsvCourtesyRow {
  readonly lineNumber: number;
  readonly recipientName: string;
  readonly recipientEmail: string;
  readonly tierId: string;
  readonly quantity: number;
}

export type ParseCourtesiesCsvResult =
  | { readonly ok: true; readonly rows: readonly ParsedCsvCourtesyRow[] }
  | {
      readonly ok: false;
      readonly code: "VALIDATION_ERROR" | "CSV_ROW_LIMIT_EXCEEDED" | "CSV_INJECTION_DETECTED";
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>> | undefined;
    };

const LEADING_WS_AND_BOM_RE = /^[\s\uFEFF\u00A0\u200B-\u200D\u2060]+/u;

function hasCsvInjectionPrefix(raw: string): boolean {
  if (raw.length === 0) return false;
  if (CSV_FORMULA_PREFIX_RE.test(raw)) return true;
  const trimmedLeading = raw.replace(LEADING_WS_AND_BOM_RE, "");
  return trimmedLeading.length > 0 && CSV_FORMULA_PREFIX_RE.test(trimmedLeading);
}

function hasDisallowedControlChars(raw: string): boolean {
  return CONTROL_CHAR_RE.test(raw) || raw.includes("\uFEFF");
}

function maskEmail(email: string): string {
  const normalized = normalizeEmail(email);
  const atIdx = normalized.indexOf("@");
  if (atIdx <= 0) return "***";
  const local = normalized.slice(0, atIdx);
  const domain = normalized.slice(atIdx + 1);
  return `${local[0] ?? "*"}***@${domain}`;
}

function parseCsvRecords(rawCsv: string):
  | { readonly ok: true; readonly lines: ReadonlyArray<{ readonly lineNumber: number; readonly fields: readonly string[] }> }
  | { readonly ok: false; readonly lineNumber: number; readonly message: string } {
  const records: Array<{ lineNumber: number; fields: string[] }> = [];
  let fields: string[] = [];
  let current = "";
  let inQuotes = false;
  let fieldStart = true;
  let lineNumber = 1;
  let recordStartLine = 1;

  const pushRecord = () => {
    fields.push(current);
    const isEmptyLine = fields.length === 1 && (fields[0] ?? "").trim() === "";
    if (!isEmptyLine) {
      records.push({ lineNumber: recordStartLine, fields });
    }
    fields = [];
    current = "";
    fieldStart = true;
  };

  for (let i = 0; i < rawCsv.length; i += 1) {
    const ch = rawCsv[i]!;
    if (inQuotes) {
      if (ch === '"') {
        const next = rawCsv[i + 1];
        if (next === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") lineNumber += 1;
        current += ch;
      }
      continue;
    }

    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      continue;
    }

    if (ch === ",") {
      fields.push(current);
      current = "";
      fieldStart = true;
      continue;
    }

    if (ch === "\r" && rawCsv[i + 1] === "\n") {
      pushRecord();
      lineNumber += 1;
      recordStartLine = lineNumber;
      i += 1;
      continue;
    }

    if (ch === "\n") {
      pushRecord();
      lineNumber += 1;
      recordStartLine = lineNumber;
      continue;
    }

    fieldStart = false;
    current += ch;
  }

  if (inQuotes) {
    return {
      ok: false,
      lineNumber: recordStartLine,
      message: `Comillas sin cerrar en la fila ${recordStartLine} del CSV.`,
    };
  }

  if (current.length > 0 || fields.length > 0) {
    pushRecord();
  }

  return { ok: true, lines: records };
}

/**
 * Parser CSV estricto de cortesías (`recipientName,recipientEmail,tierId,quantity`):
 * - Tope duro `<= 500` filas y `<= 128 KB`.
 * - Rechaza CSV-Injection (`=`, `+`, `-`, `@`, `\t`, `\r`) en nombres y celdas de texto.
 * - Valida email, `tierId` UUID (o `defaultTierId` si la celda viene vacía) y `quantity` entero `[1..20]`.
 */
export function parseCourtesiesCsv(
  rawCsv: string,
  defaultTierId?: string,
): ParseCourtesiesCsvResult {
  if (typeof rawCsv !== "string" || rawCsv.trim().length === 0) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: "El contenido CSV no puede estar vacío.",
    };
  }

  if (new TextEncoder().encode(rawCsv).byteLength > MAX_CSV_BYTES) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: `El archivo CSV excede el límite máximo de ${MAX_CSV_BYTES / 1024} KB.`,
    };
  }

  const parsed = parseCsvRecords(rawCsv);
  if (!parsed.ok) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: parsed.message,
      details: { line: parsed.lineNumber },
    };
  }

  if (parsed.lines.length === 0) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: "El CSV no contiene filas válidas de destinatarios.",
    };
  }

  // Detectar encabezado opcional `recipientName,recipientEmail,tierId,quantity`
  let dataLines = parsed.lines;
  const firstFields = parsed.lines[0]!.fields.map((f) => f.trim().toLowerCase());
  if (
    firstFields.length === 4 &&
    (firstFields[0] === "recipientname" || firstFields[0] === "nombre") &&
    (firstFields[1] === "recipientemail" || firstFields[1] === "email")
  ) {
    dataLines = parsed.lines.slice(1);
  }

  if (dataLines.length === 0) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: "El CSV solo incluye encabezados; agrega al menos una fila de destinatario.",
    };
  }

  if (dataLines.length > MAX_CSV_COURTESY_ROWS) {
    return {
      ok: false,
      code: "CSV_ROW_LIMIT_EXCEEDED",
      message: `El lote CSV excede el máximo permitido de ${MAX_CSV_COURTESY_ROWS} filas por importación.`,
      details: {
        max_rows: MAX_CSV_COURTESY_ROWS,
        received_rows: dataLines.length,
      },
    };
  }

  const rows: ParsedCsvCourtesyRow[] = [];
  for (const record of dataLines) {
    if (record.fields.length !== 4) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `La fila ${record.lineNumber} debe tener exactamente 4 columnas: recipientName,recipientEmail,tierId,quantity.`,
        details: { line: record.lineNumber, columns: record.fields.length },
      };
    }

    const rawName = record.fields[0] ?? "";
    const rawEmail = record.fields[1] ?? "";
    const rawTierId = record.fields[2] ?? "";
    const rawQty = record.fields[3] ?? "";

    // Defensa estricta anti CSV-Injection (fórmulas de Excel/Sheets: =, +, -, @, \t, \r incluso tras \n / BOM / espacio Unicode)
    if (hasCsvInjectionPrefix(rawName) || hasCsvInjectionPrefix(rawEmail)) {
      return {
        ok: false,
        code: "CSV_INJECTION_DETECTED",
        message: `Posible inyección CSV detectada en la fila ${record.lineNumber}: se rechazan valores que inicien con =, +, -, @, tab o retorno de carro.`,
        details: { line: record.lineNumber, field: hasCsvInjectionPrefix(rawName) ? "recipientName" : "recipientEmail" },
      };
    }

    if (hasDisallowedControlChars(rawName)) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Nombre de destinatario inválido en la fila ${record.lineNumber}: no se permiten saltos de línea ni caracteres de control.`,
        details: { line: record.lineNumber, field: "recipientName" },
      };
    }

    const cleanName = rawName.trim();
    if (cleanName.length < 2 || cleanName.length > 120) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Nombre de destinatario inválido en la fila ${record.lineNumber} (2 a 120 caracteres sin caracteres de control).`,
        details: { line: record.lineNumber, field: "recipientName" },
      };
    }

    if (hasDisallowedControlChars(rawEmail)) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Correo electrónico inválido en la fila ${record.lineNumber}: no se permiten caracteres de control.`,
        details: { line: record.lineNumber, field: "recipientEmail" },
      };
    }

    const cleanEmail = normalizeEmail(rawEmail);
    if (!isValidEmail(cleanEmail)) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Correo electrónico inválido en la fila ${record.lineNumber}.`,
        details: { line: record.lineNumber, field: "recipientEmail" },
      };
    }

    const resolvedTierId = rawTierId.trim().length > 0 ? rawTierId.trim() : (defaultTierId ?? "");
    if (!isValidUuid(resolvedTierId)) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `tierId inválido en la fila ${record.lineNumber} (debe ser UUID válido).`,
        details: { line: record.lineNumber, field: "tierId" },
      };
    }

    const qtyText = rawQty.trim();
    if (!/^[1-9][0-9]*$/.test(qtyText)) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Cantidad inválida en la fila ${record.lineNumber} (entero entre 1 y ${MAX_COURTESY_QTY_PER_ROW}).`,
        details: { line: record.lineNumber, field: "quantity" },
      };
    }
    const quantity = Number.parseInt(qtyText, 10);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_COURTESY_QTY_PER_ROW) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: `Cantidad fuera de rango en la fila ${record.lineNumber} (1 a ${MAX_COURTESY_QTY_PER_ROW}).`,
        details: { line: record.lineNumber, field: "quantity" },
      };
    }

    rows.push({
      lineNumber: record.lineNumber,
      recipientName: cleanName,
      recipientEmail: cleanEmail,
      tierId: resolvedTierId,
      quantity,
    });
  }

  return { ok: true, rows };
}

function toTierDto(tier: StudioTierRecord): StudioTierDto {
  return {
    id: tier.id,
    eventId: tier.eventId,
    name: tier.name,
    kind: tier.kind,
    priceCents: toSafeNumber(tier.priceCents),
    capacity: tier.capacity,
    soldCount: tier.soldCount,
    courtesiesCount: tier.courtesiesCount,
    remainingCapacity: Math.max(0, tier.capacity - tier.soldCount - tier.courtesiesCount),
    autoAdvance: tier.autoAdvance,
    twoForOne: tier.twoForOne,
    status: tier.status,
    sortOrder: tier.sortOrder,
    updatedAt: tier.updatedAt,
  };
}

function toEventDto(event: StudioEventRecord): StudioEventDto {
  return {
    id: event.id,
    organizationId: event.organizationId,
    title: event.title,
    slug: event.slug,
    city: event.city,
    category: event.category,
    venueName: event.venueName,
    startsAt: event.startsAt,
    timezone: event.timezone,
    status: event.status,
    description: event.description,
    allowMixedCart: event.allowMixedCart,
    tiers: event.tiers.map(toTierDto),
    publishedAt: event.publishedAt,
    createdAt: event.createdAt,
    updatedAt: event.updatedAt,
  };
}

function toOrderDto(order: StudioOrderRecord): StudioOrderDto {
  return {
    id: order.id,
    orderCode: order.orderCode,
    organizationId: order.organizationId,
    eventId: order.eventId,
    eventTitle: order.eventTitle,
    buyerDisplayName: order.buyerDisplayName,
    buyerEmailMasked: order.buyerEmailMasked,
    status: order.status,
    method: order.method,
    ticketsCount: order.ticketsCount,
    grossCents: toSafeNumber(order.grossCents),
    organizerNetCents: toSafeNumber(order.organizerNetCents),
    rpCode: order.rpCode,
    rpCommissionCents: toSafeNumber(order.rpCommissionCents),
    createdAt: order.createdAt,
  };
}

const SEED_SOLARIS_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";
const SEED_SOLARIS_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";
const SEED_SOLARIS_TIER_1_ID = "019b04a2-8c1e-7a21-b410-9f4a20261101";
const SEED_SOLARIS_TIER_2_ID = "019b04a2-8c1e-7a21-b410-9f4a20261102";
const SEED_SOLARIS_TIER_3_ID = "019b04a2-8c1e-7a21-b410-9f4a20261103";
const SEED_SOLARIS_TABLE_ID = "019b04a2-8c1e-7a21-b410-9f4a20261201";

function buildSeedEvents(): readonly StudioEventRecord[] {
  return [
    {
      id: SEED_SOLARIS_EVENT_ID,
      organizationId: SEED_SOLARIS_ORG_ID,
      title: "Solaris Sessions · Vinícola El Marqués",
      slug: "solaris-sessions-vinicola-el-marques",
      city: "queretaro",
      category: "musica",
      venueName: "Vinícola El Marqués, Querétaro",
      startsAt: "2026-12-19T16:00:00-06:00",
      timezone: "America/Mexico_City",
      status: "published",
      description:
        "Sesión extendida al aire libre en Vinícola El Marqués con producción sonora Funktion-One, barra de vinos locales, zonas generales con promoción 2x1 en pares y mesas VIP con servicio dedicado.",
      allowMixedCart: true,
      tiers: [
        {
          id: SEED_SOLARIS_TIER_1_ID,
          eventId: SEED_SOLARIS_EVENT_ID,
          name: "Acceso General · Fase 1 (Early Bird)",
          kind: "general",
          priceCents: cents(75_000),
          capacity: 50,
          soldCount: 50,
          courtesiesCount: 0,
          autoAdvance: true,
          twoForOne: false,
          status: "sold_out",
          sortOrder: 0,
          updatedAt: "2026-12-08T16:00:00.000Z",
        },
        {
          id: SEED_SOLARIS_TIER_2_ID,
          eventId: SEED_SOLARIS_EVENT_ID,
          name: "Acceso General · Fase 2",
          kind: "general",
          priceCents: cents(95_000),
          capacity: 60,
          soldCount: 36,
          courtesiesCount: 0,
          autoAdvance: true,
          twoForOne: true,
          status: "active",
          sortOrder: 1,
          updatedAt: "2026-12-08T16:00:00.000Z",
        },
        {
          id: SEED_SOLARIS_TIER_3_ID,
          eventId: SEED_SOLARIS_EVENT_ID,
          name: "Acceso General · Fase 3 (Puerta)",
          kind: "general",
          priceCents: cents(125_000),
          capacity: 80,
          soldCount: 0,
          courtesiesCount: 0,
          autoAdvance: false,
          twoForOne: false,
          status: "scheduled",
          sortOrder: 2,
          updatedAt: "2026-12-08T16:00:00.000Z",
        },
        {
          id: SEED_SOLARIS_TABLE_ID,
          eventId: SEED_SOLARIS_EVENT_ID,
          name: "Mesa Viñedo (6 personas)",
          kind: "table",
          priceCents: cents(1_000_000),
          capacity: 6,
          soldCount: 2,
          courtesiesCount: 0,
          autoAdvance: false,
          twoForOne: false,
          status: "active",
          sortOrder: 3,
          updatedAt: "2026-12-08T16:00:00.000Z",
        },
      ],
      publishedAt: "2026-12-01T15:00:00.000Z",
      createdAt: "2026-12-01T14:30:00.000Z",
      updatedAt: "2026-12-08T16:00:00.000Z",
    },
  ];
}

function buildSeedOrders(): readonly StudioOrderRecord[] {
  return [
    {
      id: "019b04a2-8c1e-7a21-b410-9f4a20267001",
      orderCode: "EV-2026-9012",
      organizationId: SEED_SOLARIS_ORG_ID,
      eventId: SEED_SOLARIS_EVENT_ID,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      buyerDisplayName: "Camila Mendoza",
      buyerEmailMasked: "c***@correo.mx",
      status: "paid",
      method: "spei",
      ticketsCount: 2,
      grossCents: cents(190_000),
      organizerNetCents: cents(190_000),
      rpCode: "valeria-qro",
      rpCommissionCents: cents(19_000),
      createdAt: "2026-12-09T20:15:00.000Z",
    },
    {
      id: "019b04a2-8c1e-7a21-b410-9f4a20267002",
      orderCode: "EV-2026-9018",
      organizationId: SEED_SOLARIS_ORG_ID,
      eventId: SEED_SOLARIS_EVENT_ID,
      eventTitle: "Solaris Sessions · Vinícola El Marqués",
      buyerDisplayName: "Alejandro Navarro",
      buyerEmailMasked: "a***@ejemplo.mx",
      status: "paid",
      method: "apple_pay",
      ticketsCount: 1,
      grossCents: cents(900_000),
      organizerNetCents: cents(900_000),
      rpCode: null,
      rpCommissionCents: ZERO_CENTS,
      createdAt: "2026-12-09T22:05:00.000Z",
    },
  ];
}

class InMemoryStudioEventsStore implements StudioEventsStore {
  private readonly eventsById = new Map<string, StudioEventRecord>();
  private readonly eventIdBySlug = new Map<string, string>();
  private readonly courtesies: StudioCourtesyRecord[] = [];
  private readonly orders: StudioOrderRecord[] = [];
  private readonly auditLogs: StudioAuditLogRecord[] = [];

  constructor(seedDemoData: boolean) {
    if (seedDemoData) {
      for (const ev of buildSeedEvents()) {
        this.saveEvent(ev);
      }
      for (const order of buildSeedOrders()) {
        this.recordOrder(order);
      }
    }
  }

  listEventsByOrg(orgId: string): readonly StudioEventRecord[] {
    const out: StudioEventRecord[] = [];
    for (const ev of this.eventsById.values()) {
      if (ev.organizationId === orgId) out.push(ev);
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getEventByIdForOrg(orgId: string, eventId: string): StudioEventRecord | null {
    const found = this.eventsById.get(eventId);
    if (!found || found.organizationId !== orgId) return null;
    return found;
  }

  getEventById(eventId: string): StudioEventRecord | null {
    return this.eventsById.get(eventId) ?? null;
  }

  getEventBySlug(slug: string): StudioEventRecord | null {
    const id = this.eventIdBySlug.get(slug.trim().toLowerCase());
    if (!id) return null;
    return this.eventsById.get(id) ?? null;
  }

  saveEvent(event: StudioEventRecord): StudioEventRecord {
    const existing = this.eventsById.get(event.id);
    if (existing && existing.slug !== event.slug) {
      this.eventIdBySlug.delete(existing.slug);
    }
    const normalized: StudioEventRecord = {
      ...event,
      slug: event.slug.toLowerCase(),
    };
    this.eventsById.set(normalized.id, normalized);
    this.eventIdBySlug.set(normalized.slug, normalized.id);
    return normalized;
  }

  listCourtesiesByOrg(orgId: string): readonly StudioCourtesyRecord[] {
    return this.courtesies
      .filter((c) => c.organizationId === orgId)
      .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  }

  listCourtesiesByEvent(orgId: string, eventId: string): readonly StudioCourtesyRecord[] {
    return this.courtesies
      .filter((c) => c.organizationId === orgId && c.eventId === eventId)
      .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  }

  saveCourtesies(records: readonly StudioCourtesyRecord[]): void {
    for (const rec of records) {
      this.courtesies.push(rec);
    }
  }

  recordOrder(order: StudioOrderRecord): StudioOrderRecord {
    const idx = this.orders.findIndex((o) => o.id === order.id);
    if (idx >= 0) {
      this.orders[idx] = order;
    } else {
      this.orders.push(order);
    }
    return order;
  }

  updateOrderStatus(orgId: string, orderId: string, status: StudioOrderStatus): boolean {
    const idx = this.orders.findIndex((o) => o.id === orderId && o.organizationId === orgId);
    if (idx < 0) return false;
    const prev = this.orders[idx]!;
    this.orders[idx] = { ...prev, status };
    return true;
  }

  listOrdersByOrg(
    orgId: string,
    filters?: {
      readonly eventId?: string | undefined;
      readonly status?: StudioOrderStatus | undefined;
      readonly rpCode?: string | undefined;
    },
  ): readonly StudioOrderRecord[] {
    const targetRp = filters?.rpCode ? filters.rpCode.trim().toLowerCase() : undefined;
    return this.orders
      .filter((o) => {
        if (o.organizationId !== orgId) return false;
        if (filters?.eventId && o.eventId !== filters.eventId) return false;
        if (filters?.status && o.status !== filters.status) return false;
        if (targetRp && (o.rpCode ?? "").toLowerCase() !== targetRp) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  appendAuditLog(entry: StudioAuditLogRecord): StudioAuditLogRecord {
    this.auditLogs.push(entry);
    return entry;
  }

  listAuditLogsByOrg(
    orgId: string,
    options?: {
      readonly entityId?: string | undefined;
      readonly action?: StudioAuditAction | undefined;
      readonly limit?: number | undefined;
    },
  ): readonly StudioAuditLogRecord[] {
    const limit = options?.limit ?? 50;
    const filtered = this.auditLogs.filter((entry) => {
      if (entry.orgId !== orgId) return false;
      if (options?.entityId && entry.entityId !== options.entityId) return false;
      if (options?.action && entry.action !== options.action) return false;
      return true;
    });
    return filtered.reverse().slice(0, limit);
  }
}

export function createStudioEventsStore(options?: {
  readonly seedDemoData?: boolean | undefined;
}): StudioEventsStore {
  return new InMemoryStudioEventsStore(options?.seedDemoData ?? true);
}

interface ValidatedTierInput {
  readonly name: string;
  readonly kind: LineItemKind;
  readonly priceCents: Cents;
  readonly capacity: number;
  readonly autoAdvance: boolean;
  readonly twoForOne: boolean;
}

function validateTierInput(
  rawTier: unknown,
  idx: number,
):
  | { readonly ok: true; readonly data: ValidatedTierInput }
  | { readonly ok: false; readonly issues: ReadonlyArray<{ readonly path: string; readonly message: string }> } {
  const obj = parseStrictJsonObject(rawTier, CREATE_TIER_KEYS);
  if (!obj) {
    return {
      ok: false,
      issues: [{ path: `tiers.${idx}`, message: "Fase inválida o con campos no permitidos." }],
    };
  }

  const issues: Array<{ path: string; message: string }> = [];
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (name.length < 2 || name.length > 80) {
    issues.push({ path: `tiers.${idx}.name`, message: "El nombre de la fase debe tener 2 a 80 caracteres." });
  }

  const rawKind = obj.kind ?? "general";
  const kindParsed = lineItemKindSchema.safeParse(rawKind);
  if (!kindParsed.success) {
    issues.push({ path: `tiers.${idx}.kind`, message: "Tipo de boleto inválido." });
  }

  const priceParsed = nonNegativeIntCentsSchema.safeParse(obj.priceCents);
  if (!priceParsed.success) {
    issues.push({
      path: `tiers.${idx}.priceCents`,
      message: "priceCents debe ser un entero seguro >= 0 en centavos (cero float).",
    });
  }

  if (kindParsed.success && kindParsed.data === "cortesia" && priceParsed.success && priceParsed.data > 0) {
    issues.push({
      path: `tiers.${idx}.priceCents`,
      message: "Las fases de cortesía deben tener priceCents === 0.",
    });
  }

  const rawCap = obj.capacity;
  if (
    typeof rawCap !== "number" ||
    !Number.isSafeInteger(rawCap) ||
    rawCap < 1 ||
    rawCap > MAX_TIER_CAPACITY
  ) {
    issues.push({
      path: `tiers.${idx}.capacity`,
      message: `capacity debe ser un entero entre 1 y ${MAX_TIER_CAPACITY}.`,
    });
  }

  const autoAdvance = obj.autoAdvance === undefined ? true : obj.autoAdvance;
  if (typeof autoAdvance !== "boolean") {
    issues.push({ path: `tiers.${idx}.autoAdvance`, message: "autoAdvance debe ser booleano." });
  }

  const twoForOne = obj.twoForOne === undefined ? false : obj.twoForOne;
  if (typeof twoForOne !== "boolean") {
    issues.push({ path: `tiers.${idx}.twoForOne`, message: "twoForOne debe ser booleano." });
  }

  if (issues.length > 0 || !kindParsed.success || !priceParsed.success) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    data: {
      name,
      kind: kindParsed.data,
      priceCents: cents(priceParsed.data),
      capacity: rawCap as number,
      autoAdvance: autoAdvance as boolean,
      twoForOne: twoForOne as boolean,
    },
  };
}

function resolveOrganizationForPublish(
  orgId: string,
  onboardingStore: OnboardingStore,
  authService: AuthService,
): OnboardingOrganizationRecord | null {
  const fromOnboarding = onboardingStore.getOrganizationById(orgId);
  if (fromOnboarding) return fromOnboarding;

  const fromAuth = authService.store.getOrganizationById(orgId);
  if (!fromAuth) return null;

  // Fail-closed: si la org no tiene registro KYC/pasarela en onboardingStore, se evalúa con kycStatus="none"
  const nowIso = new Date(authService.nowMs()).toISOString();
  return {
    id: fromAuth.id,
    slug: fromAuth.slug,
    displayName: fromAuth.displayName,
    city: "cdmx",
    category: "musica",
    legalName: null,
    rfc: null,
    taxRegimeCode: null,
    bio: null,
    supportWhatsapp: null,
    trustTier: fromAuth.trustTier,
    kycStatus: "none",
    kycProviderRef: null,
    openSalesLimitCents: 0n,
    defaultCurrency: "MXN",
    historyMetrics: {
      completedEventsCount: 0,
      checkinRateBps: 0,
      disputeRateBps: 0,
    },
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function computeEventPricingCaps(tiers: readonly StudioTierRecord[]): {
  readonly maxPriceCents: Cents;
  readonly totalCapacity: number;
  readonly estimatedOpenSalesCents: Cents;
  readonly isPaid: boolean;
} {
  let maxPriceCents = ZERO_CENTS;
  let totalCapacity = 0;
  let estimatedOpenSalesCents = ZERO_CENTS;

  for (const tier of tiers) {
    if (tier.priceCents > maxPriceCents) {
      maxPriceCents = tier.priceCents;
    }
    totalCapacity += tier.capacity;
    estimatedOpenSalesCents = addCents(
      estimatedOpenSalesCents,
      cents(tier.priceCents * BigInt(tier.capacity)),
    );
  }

  return {
    maxPriceCents,
    totalCapacity,
    estimatedOpenSalesCents,
    isPaid: maxPriceCents > 0n,
  };
}

function recordStudioAudit(input: {
  readonly c: Context<AuthAppEnv>;
  readonly store: StudioEventsStore;
  readonly authService: AuthService;
  readonly orgId: string;
  readonly actorUserId: string;
  readonly action: StudioAuditAction;
  readonly entityType: "event" | "tier" | "courtesy";
  readonly entityId: string;
  readonly before: Readonly<Record<string, unknown>> | null;
  readonly after: Readonly<Record<string, unknown>> | null;
}): StudioAuditLogRecord {
  const nowMs = input.authService.nowMs();
  const occurredAt = new Date(nowMs).toISOString();
  const entry: StudioAuditLogRecord = {
    id: generateUuidV7(nowMs),
    orgId: input.orgId,
    actorUserId: input.actorUserId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    before: input.before,
    after: input.after,
    occurredAt,
  };

  input.store.appendAuditLog(entry);
  input.authService.store.appendAuditLog({
    id: entry.id,
    organizationId: entry.orgId,
    actorUserId: entry.actorUserId,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    diffJson: {
      before: entry.before,
      after: entry.after,
    },
    ipAddress: extractClientIp(
      input.c.req.raw,
      input.authService.resolveConfig(input.c.env).environment,
    ),
    createdAt: occurredAt,
  });

  emitSafeAuditLog({
    event: `studio.${entry.action}`,
    outcome: "allow",
    requestId: input.c.get("requestId"),
    userId: entry.actorUserId,
    organizationId: entry.orgId,
    timestamp: occurredAt,
  });

  return entry;
}

export function createStudioEventsRoutes(options: StudioEventsRoutesOptions): Hono<AuthAppEnv> {
  const { authService, onboardingStore } = options;
  const store = options.store ?? createStudioEventsStore();
  const router = new Hono<AuthAppEnv>();

  router.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  /**
   * 1. GET /orgs/:orgId/dashboard — KPIs agregados en enteros Cents + audit_logs recientes
   */
  router.get(
    "/orgs/:orgId/dashboard",
    requireOrgPermission(authService, { permission: "events:read" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const membership = c.get("orgMembership");
      const events = store.listEventsByOrg(orgId);
      const orders = store.listOrdersByOrg(orgId);
      const courtesies = store.listCourtesiesByOrg(orgId);

      let grossSalesCents = ZERO_CENTS;
      let organizerNetCents = ZERO_CENTS;
      let rpAttributedCents = ZERO_CENTS;
      let rpCommissionCents = ZERO_CENTS;
      let ticketsSold = 0;

      for (const order of orders) {
        if (order.status !== "paid") continue;
        grossSalesCents = addCents(grossSalesCents, order.grossCents);
        organizerNetCents = addCents(organizerNetCents, order.organizerNetCents);
        ticketsSold += order.ticketsCount;
        if (order.rpCode !== null) {
          rpAttributedCents = addCents(rpAttributedCents, order.grossCents);
          rpCommissionCents = addCents(rpCommissionCents, order.rpCommissionCents);
        }
      }

      let courtesiesIssued = 0;
      for (const courtesy of courtesies) {
        courtesiesIssued += courtesy.quantity;
      }

      const activeEventsCount = events.filter((ev) => ev.status === "published").length;
      const canReadFinancials =
        membership !== undefined && hasOrgPermission(membership.role, "orders:read");
      const canReadAuditLogs =
        membership !== undefined && hasOrgPermission(membership.role, "audit_logs:read");
      const recentAuditLogs = canReadAuditLogs ? store.listAuditLogsByOrg(orgId, { limit: 15 }) : [];

      return c.json(
        {
          organizationId: orgId,
          kpis: {
            grossSalesCents: canReadFinancials ? toSafeNumber(grossSalesCents) : null,
            organizerNetCents: canReadFinancials ? toSafeNumber(organizerNetCents) : null,
            ticketsSold,
            courtesiesIssued,
            activeEventsCount,
            totalEventsCount: events.length,
            rpAttributedCents: canReadFinancials ? toSafeNumber(rpAttributedCents) : null,
            rpCommissionCents: canReadFinancials ? toSafeNumber(rpCommissionCents) : null,
          },
          recentAuditLogs,
          request_id: c.get("requestId"),
        },
        200,
      );
    },
  );

  /**
   * 2. GET /orgs/:orgId/events — Listado filtrable de eventos de la organización
   */
  router.get(
    "/orgs/:orgId/events",
    requireOrgPermission(authService, { permission: "events:read" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const statusParam = c.req.query("status")?.trim();
      const qParam = c.req.query("q")?.trim().toLowerCase();

      if (statusParam && !ALLOWED_EVENT_STATUSES.has(statusParam as StudioEventStatus)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Filtro status inválido.", false);
      }

      let events = store.listEventsByOrg(orgId);
      if (statusParam) {
        events = events.filter((ev) => ev.status === statusParam);
      }
      if (qParam && qParam.length > 0) {
        events = events.filter(
          (ev) =>
            ev.title.toLowerCase().includes(qParam) ||
            ev.slug.toLowerCase().includes(qParam) ||
            ev.venueName.toLowerCase().includes(qParam),
        );
      }

      return c.json(
        {
          events: events.map(toEventDto),
          total: events.length,
          request_id: c.get("requestId"),
        },
        200,
      );
    },
  );

  /**
   * 3. POST /orgs/:orgId/events — Crear evento + fases (estado inicial draft)
   */
  router.post(
    "/orgs/:orgId/events",
    requireOrgPermission(authService, { permission: "events:write" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const authUser = c.get("authUser")!;

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const obj = parseStrictJsonObject(rawBody, CREATE_EVENT_KEYS);
      if (!obj) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Payload inválido o con campos no permitidos para crear evento.",
          false,
        );
      }

      const issues: Array<{ path: string; message: string }> = [];

      const title = typeof obj.title === "string" ? obj.title.trim() : "";
      if (title.length < 3 || title.length > 140) {
        issues.push({ path: "title", message: "El título debe tener entre 3 y 140 caracteres." });
      }

      const rawSlug =
        typeof obj.slug === "string" && obj.slug.trim().length > 0
          ? obj.slug.trim().toLowerCase()
          : normalizeSlug(title, 80);
      const slugCheck = validateSlug(rawSlug, { minLength: 3, maxLength: 80 });
      const slugZod = slugStringSchema.safeParse(rawSlug);
      if (!slugCheck.ok || !slugZod.success) {
        issues.push({
          path: "slug",
          message: "Slug canónico inválido o reservado por el sistema (3–80 chars [a-z0-9-]).",
        });
      }

      const city = typeof obj.city === "string" ? obj.city.trim().toLowerCase() : "";
      if (!ALLOWED_MX_CITIES.has(city)) {
        issues.push({ path: "city", message: "Ciudad MX no soportada." });
      }

      const category = typeof obj.category === "string" ? obj.category.trim().toLowerCase() : "";
      if (!ALLOWED_CATEGORIES.has(category)) {
        issues.push({ path: "category", message: "Categoría de evento no soportada." });
      }

      const venueName = typeof obj.venueName === "string" ? obj.venueName.trim() : "";
      if (venueName.length < 2 || venueName.length > 120) {
        issues.push({
          path: "venueName",
          message: "El nombre del venue debe tener entre 2 y 120 caracteres.",
        });
      }

      const startsAt = typeof obj.startsAt === "string" ? obj.startsAt.trim() : "";
      if (!ISO_OFFSET_DATETIME_RE.test(startsAt) || Number.isNaN(Date.parse(startsAt))) {
        issues.push({
          path: "startsAt",
          message: "startsAt debe ser una fecha ISO 8601 válida con zona horaria (offset).",
        });
      }

      const timezone =
        obj.timezone === undefined
          ? "America/Mexico_City"
          : typeof obj.timezone === "string"
            ? obj.timezone.trim()
            : "";
      if (!ALLOWED_MX_TIMEZONES.has(timezone)) {
        issues.push({ path: "timezone", message: "Zona horaria IANA de México no soportada." });
      }

      const description =
        obj.description === undefined
          ? ""
          : typeof obj.description === "string"
            ? obj.description.trim()
            : null;
      if (description === null || description.length > 2000) {
        issues.push({ path: "description", message: "description no puede exceder 2000 caracteres." });
      }

      const allowMixedCart = obj.allowMixedCart === undefined ? true : obj.allowMixedCart;
      if (typeof allowMixedCart !== "boolean") {
        issues.push({ path: "allowMixedCart", message: "allowMixedCart debe ser booleano." });
      }

      const validatedTiers: ValidatedTierInput[] = [];
      if (!Array.isArray(obj.tiers) || obj.tiers.length < 1 || obj.tiers.length > MAX_TIERS_PER_EVENT) {
        issues.push({
          path: "tiers",
          message: `El evento debe definir entre 1 y ${MAX_TIERS_PER_EVENT} fases/tiers.`,
        });
      } else {
        for (let idx = 0; idx < obj.tiers.length; idx += 1) {
          const res = validateTierInput(obj.tiers[idx], idx);
          if (!res.ok) {
            issues.push(...res.issues);
          } else {
            validatedTiers.push(res.data);
          }
        }
      }

      if (issues.length > 0) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Datos de evento inválidos.", false, {
          issues,
        });
      }

      if (store.getEventBySlug(rawSlug)) {
        return authErrorResponse(
          c,
          409,
          "EVENT_SLUG_TAKEN",
          `El slug "${rawSlug}" ya está en uso por otro evento.`,
          false,
        );
      }

      const nowMs = authService.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const eventId = generateUuidV7(nowMs);

      const tiers: StudioTierRecord[] = validatedTiers.map((tier, idx) => {
        // Si existe una fase anterior del mismo kind con autoAdvance=true, esta fase espera su turno ("scheduled")
        let precededByAutoAdvance = false;
        for (let prevIdx = idx - 1; prevIdx >= 0; prevIdx -= 1) {
          const prev = validatedTiers[prevIdx]!;
          if (prev.kind === tier.kind) {
            precededByAutoAdvance = prev.autoAdvance;
            break;
          }
        }
        const initialStatus: StudioTierStatus =
          idx === 0 || (!tier.autoAdvance && !precededByAutoAdvance) ? "active" : "scheduled";
        return {
          id: generateUuidV7(nowMs + idx + 1),
          eventId,
          name: tier.name,
          kind: tier.kind,
          priceCents: tier.priceCents,
          capacity: tier.capacity,
          soldCount: 0,
          courtesiesCount: 0,
          autoAdvance: tier.autoAdvance,
          twoForOne: tier.twoForOne,
          status: initialStatus,
          sortOrder: idx,
          updatedAt: nowIso,
        };
      });

      const saved = store.saveEvent({
        id: eventId,
        organizationId: orgId,
        title,
        slug: rawSlug,
        city,
        category,
        venueName,
        startsAt,
        timezone,
        status: "draft",
        description: description ?? "",
        allowMixedCart: allowMixedCart as boolean,
        tiers,
        publishedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await options.onEventSynced?.(saved, {
        actorUserId: authUser.id,
        isNew: true,
        env: c.env,
      });

      const auditLog = recordStudioAudit({
        c,
        store,
        authService,
        orgId,
        actorUserId: authUser.id,
        action: "event.created",
        entityType: "event",
        entityId: saved.id,
        before: null,
        after: {
          slug: saved.slug,
          status: saved.status,
          tiersCount: saved.tiers.length,
        },
      });

      return c.json(
        {
          event: toEventDto(saved),
          auditLog,
          request_id: c.get("requestId"),
        },
        201,
      );
    },
  );

  /**
   * 4. PATCH /orgs/:orgId/events/:eventId — Actualizar metadatos/estado no-publicación
   */
  router.patch(
    "/orgs/:orgId/events/:eventId",
    requireOrgPermission(authService, { permission: "events:write" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const eventId = c.req.param("eventId");
      const authUser = c.get("authUser")!;

      if (!isValidUuid(eventId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "eventId inválido.", false);
      }

      const existing = store.getEventByIdForOrg(orgId, eventId);
      if (!existing) {
        return authErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado en esta organización.", false);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const obj = parseStrictJsonObject(rawBody, PATCH_EVENT_KEYS);
      if (!obj || Object.keys(obj).length === 0) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Proporciona al menos un campo válido para actualizar el evento.",
          false,
        );
      }

      const issues: Array<{ path: string; message: string }> = [];

      let nextTitle = existing.title;
      if (obj.title !== undefined) {
        const t = typeof obj.title === "string" ? obj.title.trim() : "";
        if (t.length < 3 || t.length > 140) {
          issues.push({ path: "title", message: "El título debe tener entre 3 y 140 caracteres." });
        } else {
          nextTitle = t;
        }
      }

      let nextVenue = existing.venueName;
      if (obj.venueName !== undefined) {
        const v = typeof obj.venueName === "string" ? obj.venueName.trim() : "";
        if (v.length < 2 || v.length > 120) {
          issues.push({ path: "venueName", message: "venueName debe tener entre 2 y 120 caracteres." });
        } else {
          nextVenue = v;
        }
      }

      let nextStartsAt = existing.startsAt;
      if (obj.startsAt !== undefined) {
        const s = typeof obj.startsAt === "string" ? obj.startsAt.trim() : "";
        if (!ISO_OFFSET_DATETIME_RE.test(s) || Number.isNaN(Date.parse(s))) {
          issues.push({ path: "startsAt", message: "startsAt debe ser fecha ISO 8601 con offset." });
        } else {
          nextStartsAt = s;
        }
      }

      let nextTimezone = existing.timezone;
      if (obj.timezone !== undefined) {
        const tz = typeof obj.timezone === "string" ? obj.timezone.trim() : "";
        if (!ALLOWED_MX_TIMEZONES.has(tz)) {
          issues.push({ path: "timezone", message: "Zona horaria IANA no soportada." });
        } else {
          nextTimezone = tz;
        }
      }

      let nextDescription = existing.description;
      if (obj.description !== undefined) {
        if (typeof obj.description !== "string" || obj.description.trim().length > 2000) {
          issues.push({ path: "description", message: "description inválida (máximo 2000 caracteres)." });
        } else {
          nextDescription = obj.description.trim();
        }
      }

      let nextAllowMixedCart = existing.allowMixedCart;
      if (obj.allowMixedCart !== undefined) {
        if (typeof obj.allowMixedCart !== "boolean") {
          issues.push({ path: "allowMixedCart", message: "allowMixedCart debe ser booleano." });
        } else {
          nextAllowMixedCart = obj.allowMixedCart;
        }
      }

      let nextStatus: StudioEventStatus = existing.status;
      if (obj.status !== undefined) {
        if (obj.status === "published") {
          return authErrorResponse(
            c,
            400,
            "USE_PUBLISH_ENDPOINT",
            "Usa POST /events/:eventId/publish para publicar eventos bajo validación de Trust Tier.",
            false,
          );
        }
        if (
          typeof obj.status !== "string" ||
          !ALLOWED_PATCH_EVENT_STATUSES.has(obj.status as Exclude<StudioEventStatus, "published">)
        ) {
          issues.push({ path: "status", message: "Estado permitido en PATCH: draft, paused, ended." });
        } else {
          nextStatus = obj.status as Exclude<StudioEventStatus, "published">;
        }
      }

      if (issues.length > 0) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Datos inválidos al actualizar evento.", false, {
          issues,
        });
      }

      const nowIso = new Date(authService.nowMs()).toISOString();
      const updated = store.saveEvent({
        ...existing,
        title: nextTitle,
        venueName: nextVenue,
        startsAt: nextStartsAt,
        timezone: nextTimezone,
        description: nextDescription,
        allowMixedCart: nextAllowMixedCart,
        status: nextStatus,
        updatedAt: nowIso,
      });
      await options.onEventSynced?.(updated, {
        actorUserId: authUser.id,
        isNew: false,
        env: c.env,
      });

      const auditLog = recordStudioAudit({
        c,
        store,
        authService,
        orgId,
        actorUserId: authUser.id,
        action: "event.updated",
        entityType: "event",
        entityId: updated.id,
        before: {
          title: existing.title,
          venueName: existing.venueName,
          status: existing.status,
          allowMixedCart: existing.allowMixedCart,
        },
        after: {
          title: updated.title,
          venueName: updated.venueName,
          status: updated.status,
          allowMixedCart: updated.allowMixedCart,
        },
      });

      return c.json(
        {
          event: toEventDto(updated),
          auditLog,
          request_id: c.get("requestId"),
        },
        200,
      );
    },
  );

  /**
   * 5. POST /orgs/:orgId/events/:eventId/publish — Valida Trust Tier con `assertOrgCanPublishEvent`
   */
  router.post(
    "/orgs/:orgId/events/:eventId/publish",
    requireOrgPermission(authService, { permission: "events:write" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const eventId = c.req.param("eventId");
      const authUser = c.get("authUser")!;

      if (!isValidUuid(eventId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "eventId inválido.", false);
      }

      const existing = store.getEventByIdForOrg(orgId, eventId);
      if (!existing) {
        return authErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado en esta organización.", false);
      }

      const org = resolveOrganizationForPublish(orgId, onboardingStore, authService);
      if (!org) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      const paymentAccounts = onboardingStore.listPaymentAccountsByOrg(orgId);
      const caps = computeEventPricingCaps(existing.tiers);

      const capability = assertOrgCanPublishEvent({
        org,
        paymentAccounts,
        maxPriceCents: caps.maxPriceCents,
        isPaid: caps.isPaid,
        capacity: caps.totalCapacity,
        estimatedOpenSalesCents: caps.estimatedOpenSalesCents,
      });

      if (!capability.allowed) {
        emitSafeAuditLog({
          event: "studio.event.publish_denied",
          outcome: "deny",
          code: capability.code,
          requestId: c.get("requestId"),
          userId: authUser.id,
          organizationId: orgId,
          timestamp: new Date(authService.nowMs()).toISOString(),
        });
        return authErrorResponse(
          c,
          capability.status,
          capability.code,
          capability.message,
          false,
          capability.details ? { ...capability.details } : undefined,
        );
      }

      const nowIso = new Date(authService.nowMs()).toISOString();
      const published = store.saveEvent({
        ...existing,
        status: "published",
        publishedAt: existing.publishedAt ?? nowIso,
        updatedAt: nowIso,
      });
      await options.onEventSynced?.(published, {
        actorUserId: authUser.id,
        isNew: false,
        env: c.env,
      });

      const auditLog = recordStudioAudit({
        c,
        store,
        authService,
        orgId,
        actorUserId: authUser.id,
        action: "event.published",
        entityType: "event",
        entityId: published.id,
        before: { status: existing.status },
        after: {
          status: published.status,
          trustTier: capability.trustTier,
          mode: capability.mode,
          maxPriceCents: toSafeNumber(caps.maxPriceCents),
          totalCapacity: caps.totalCapacity,
        },
      });

      return c.json(
        {
          event: toEventDto(published),
          trustTier: capability.trustTier,
          mode: capability.mode,
          auditLog,
          request_id: c.get("requestId"),
        },
        200,
      );
    },
  );

  /**
   * 6. PATCH /orgs/:orgId/events/:eventId/tiers/:tierId — Mutación de precio/capacidad/fase + audit_logs obligatorio
   */
  router.patch(
    "/orgs/:orgId/events/:eventId/tiers/:tierId",
    requireOrgPermission(authService, { permission: "events:write" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const eventId = c.req.param("eventId");
      const tierId = c.req.param("tierId");
      const authUser = c.get("authUser")!;

      if (!isValidUuid(eventId) || !isValidUuid(tierId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "eventId o tierId inválido.", false);
      }

      const event = store.getEventByIdForOrg(orgId, eventId);
      if (!event) {
        return authErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado en esta organización.", false);
      }

      const tierIndex = event.tiers.findIndex((t) => t.id === tierId);
      if (tierIndex === -1) {
        return authErrorResponse(c, 404, "TIER_NOT_FOUND", "Fase no encontrada en este evento.", false);
      }
      const existingTier = event.tiers[tierIndex]!;

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const obj = parseStrictJsonObject(rawBody, PATCH_TIER_KEYS);
      if (!obj || Object.keys(obj).length === 0) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Proporciona al menos un campo válido para actualizar la fase.",
          false,
        );
      }

      const issues: Array<{ path: string; message: string }> = [];

      let nextName = existingTier.name;
      if (obj.name !== undefined) {
        const clean = typeof obj.name === "string" ? obj.name.trim() : "";
        if (clean.length < 2 || clean.length > 80) {
          issues.push({ path: "name", message: "El nombre de la fase debe tener entre 2 y 80 caracteres." });
        } else {
          nextName = clean;
        }
      }

      let nextPriceCents = existingTier.priceCents;
      if (obj.priceCents !== undefined) {
        const parsedPrice = nonNegativeIntCentsSchema.safeParse(obj.priceCents);
        if (!parsedPrice.success) {
          issues.push({
            path: "priceCents",
            message: "priceCents debe ser un entero seguro >= 0 en centavos (cero float).",
          });
        } else if (existingTier.kind === "cortesia" && parsedPrice.data > 0) {
          issues.push({
            path: "priceCents",
            message: "Las fases de cortesía deben mantener priceCents === 0.",
          });
        } else {
          nextPriceCents = cents(parsedPrice.data);
        }
      }

      let nextCapacity = existingTier.capacity;
      if (obj.capacity !== undefined) {
        if (
          typeof obj.capacity !== "number" ||
          !Number.isSafeInteger(obj.capacity) ||
          obj.capacity < 1 ||
          obj.capacity > MAX_TIER_CAPACITY
        ) {
          issues.push({
            path: "capacity",
            message: `capacity debe ser un entero entre 1 y ${MAX_TIER_CAPACITY}.`,
          });
        } else {
          nextCapacity = obj.capacity;
        }
      }

      let nextAutoAdvance = existingTier.autoAdvance;
      if (obj.autoAdvance !== undefined) {
        if (typeof obj.autoAdvance !== "boolean") {
          issues.push({ path: "autoAdvance", message: "autoAdvance debe ser booleano." });
        } else {
          nextAutoAdvance = obj.autoAdvance;
        }
      }

      let nextTwoForOne = existingTier.twoForOne;
      if (obj.twoForOne !== undefined) {
        if (typeof obj.twoForOne !== "boolean") {
          issues.push({ path: "twoForOne", message: "twoForOne debe ser booleano." });
        } else {
          nextTwoForOne = obj.twoForOne;
        }
      }

      let nextStatus = existingTier.status;
      if (obj.status !== undefined) {
        if (
          typeof obj.status !== "string" ||
          !ALLOWED_TIER_STATUSES.has(obj.status as StudioTierStatus)
        ) {
          issues.push({ path: "status", message: "Estado permitido de fase: active, paused, scheduled." });
        } else {
          nextStatus = obj.status as StudioTierStatus;
        }
      }

      if (issues.length > 0) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Datos inválidos al actualizar la fase.", false, {
          issues,
        });
      }

      const issuedTotal = existingTier.soldCount + existingTier.courtesiesCount;
      if (nextCapacity < issuedTotal) {
        return authErrorResponse(
          c,
          409,
          "CAPACITY_BELOW_ISSUED",
          `La capacidad (${nextCapacity}) no puede ser menor a los boletos y cortesías ya emitidos (${issuedTotal}).`,
          false,
          { issued_total: issuedTotal, requested_capacity: nextCapacity },
        );
      }

      const nowIso = new Date(authService.nowMs()).toISOString();
      const updatedTier: StudioTierRecord = {
        ...existingTier,
        name: nextName,
        priceCents: nextPriceCents,
        capacity: nextCapacity,
        autoAdvance: nextAutoAdvance,
        twoForOne: nextTwoForOne,
        status: nextCapacity === issuedTotal ? "sold_out" : nextStatus,
        updatedAt: nowIso,
      };

      const nextTiers = event.tiers.map((t, idx) => (idx === tierIndex ? updatedTier : t));

      // Defensa anti-bypass (fail-closed): si el evento YA está publicado, re-validar Trust Tier antes de subir a pagado o superar tope Tier 1
      if (event.status === "published") {
        const org = resolveOrganizationForPublish(orgId, onboardingStore, authService);
        if (!org) {
          return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
        }
        const caps = computeEventPricingCaps(nextTiers);
        const capCheck = assertOrgCanPublishEvent({
          org,
          paymentAccounts: onboardingStore.listPaymentAccountsByOrg(orgId),
          maxPriceCents: caps.maxPriceCents,
          isPaid: caps.isPaid,
          capacity: caps.totalCapacity,
          estimatedOpenSalesCents: caps.estimatedOpenSalesCents,
        });
        if (!capCheck.allowed) {
          return authErrorResponse(
            c,
            capCheck.status,
            capCheck.code,
            capCheck.message,
            false,
            capCheck.details ? { ...capCheck.details } : undefined,
          );
        }
      }

      const savedEvent = store.saveEvent({
        ...event,
        tiers: nextTiers,
        updatedAt: nowIso,
      });
      if (savedEvent.status === "published") {
        await options.onEventSynced?.(savedEvent, {
          actorUserId: authUser.id,
          isNew: false,
          env: c.env,
        });
      }

      const priceChanged = updatedTier.priceCents !== existingTier.priceCents;
      const auditLog = recordStudioAudit({
        c,
        store,
        authService,
        orgId,
        actorUserId: authUser.id,
        action: priceChanged ? "tier.price_updated" : "tier.updated",
        entityType: "tier",
        entityId: updatedTier.id,
        before: {
          eventId: event.id,
          name: existingTier.name,
          priceCents: toSafeNumber(existingTier.priceCents),
          capacity: existingTier.capacity,
          autoAdvance: existingTier.autoAdvance,
          twoForOne: existingTier.twoForOne,
          status: existingTier.status,
        },
        after: {
          eventId: event.id,
          name: updatedTier.name,
          priceCents: toSafeNumber(updatedTier.priceCents),
          capacity: updatedTier.capacity,
          autoAdvance: updatedTier.autoAdvance,
          twoForOne: updatedTier.twoForOne,
          status: updatedTier.status,
        },
      });

      return c.json(
        {
          event: toEventDto(savedEvent),
          tier: toTierDto(updatedTier),
          auditLog,
          request_id: c.get("requestId"),
        },
        200,
      );
    },
  );

  /**
   * 7. POST /orgs/:orgId/events/:eventId/courtesies — Cortesías individuales o CSV masivo + anti CSV-Injection + audit_logs obligatorio
   */
  router.post(
    "/orgs/:orgId/events/:eventId/courtesies",
    requireOrgPermission(authService, { permission: "courtesies:issue" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const eventId = c.req.param("eventId");
      const authUser = c.get("authUser")!;

      if (!isValidUuid(eventId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "eventId inválido.", false);
      }

      const event = store.getEventByIdForOrg(orgId, eventId);
      if (!event) {
        return authErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado en esta organización.", false);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const obj = parseStrictJsonObject(rawBody, ISSUE_COURTESY_KEYS);
      if (!obj) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Payload inválido o con campos no permitidos para emitir cortesías.",
          false,
        );
      }

      const isCsvBatch = obj.mode === "csv_batch" || typeof obj.csv === "string";

      const noteRaw = obj.note;
      let cleanNote: string | null = null;
      if (noteRaw !== undefined && noteRaw !== null) {
        if (typeof noteRaw !== "string" || noteRaw.length > 240) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "La nota de anfitrión debe ser texto de máximo 240 caracteres.",
            false,
          );
        }
        if (hasCsvInjectionPrefix(noteRaw)) {
          return authErrorResponse(
            c,
            400,
            "CSV_INJECTION_DETECTED",
            "La nota contiene un prefijo peligroso (=, +, -, @, tab o retorno de carro).",
            false,
            { field: "note" },
          );
        }
        if (hasDisallowedControlChars(noteRaw)) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "La nota no puede contener saltos de línea ni caracteres de control.",
            false,
            { field: "note" },
          );
        }
        cleanNote = noteRaw.trim().length > 0 ? noteRaw.trim() : null;
      }

      let rowsToIssue: readonly ParsedCsvCourtesyRow[];
      if (isCsvBatch) {
        const defaultTierId =
          typeof obj.defaultTierId === "string" && obj.defaultTierId.trim().length > 0
            ? obj.defaultTierId.trim()
            : undefined;
        if (defaultTierId !== undefined && !isValidUuid(defaultTierId)) {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "defaultTierId inválido.", false);
        }
        const parsedCsv = parseCourtesiesCsv(typeof obj.csv === "string" ? obj.csv : "", defaultTierId);
        if (!parsedCsv.ok) {
          return authErrorResponse(
            c,
            400,
            parsedCsv.code,
            parsedCsv.message,
            false,
            parsedCsv.details ? { ...parsedCsv.details } : undefined,
          );
        }
        rowsToIssue = parsedCsv.rows;
      } else {
        const rawName = typeof obj.recipientName === "string" ? obj.recipientName : "";
        const rawEmail = typeof obj.recipientEmail === "string" ? obj.recipientEmail : "";
        const rawTierId = typeof obj.tierId === "string" ? obj.tierId.trim() : "";
        const rawQty = obj.quantity;

        if (hasCsvInjectionPrefix(rawName) || hasCsvInjectionPrefix(rawEmail)) {
          return authErrorResponse(
            c,
            400,
            "CSV_INJECTION_DETECTED",
            "El nombre o correo de la cortesía inicia con un carácter peligroso (=, +, -, @, tab o retorno de carro).",
            false,
            { field: hasCsvInjectionPrefix(rawName) ? "recipientName" : "recipientEmail" },
          );
        }

        if (hasDisallowedControlChars(rawName) || hasDisallowedControlChars(rawEmail)) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "recipientName y recipientEmail no pueden contener caracteres de control.",
            false,
          );
        }

        const cleanName = rawName.trim();
        const cleanEmail = normalizeEmail(rawEmail);
        if (cleanName.length < 2 || cleanName.length > 120) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "recipientName debe tener entre 2 y 120 caracteres válidos.",
            false,
          );
        }
        if (!isValidEmail(cleanEmail)) {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "recipientEmail inválido.", false);
        }
        if (!isValidUuid(rawTierId)) {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "tierId debe ser un UUID válido.", false);
        }
        if (
          typeof rawQty !== "number" ||
          !Number.isSafeInteger(rawQty) ||
          rawQty < 1 ||
          rawQty > MAX_COURTESY_QTY_PER_ROW
        ) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            `quantity debe ser un entero entre 1 y ${MAX_COURTESY_QTY_PER_ROW}.`,
            false,
          );
        }

        rowsToIssue = [
          {
            lineNumber: 1,
            recipientName: cleanName,
            recipientEmail: cleanEmail,
            tierId: rawTierId,
            quantity: rawQty,
          },
        ];
      }

      // Precomputar todos los hashes SHA-256 ANTES de leer y mutar inventario (cero await en la sección crítica -> cero race TOCTOU)
      const precomputedEmailHashes = await Promise.all(
        rowsToIssue.map(async (row) => (await sha256Base64Url(row.recipientEmail)).slice(0, 16)),
      );

      const latestEvent = store.getEventByIdForOrg(orgId, eventId);
      if (!latestEvent) {
        return authErrorResponse(c, 404, "EVENT_NOT_FOUND", "Evento no encontrado en esta organización.", false);
      }

      // Validación y escritura 100% síncrona y atómica de capacidad para TODO el lote
      const requestedByTier = new Map<string, number>();
      for (const row of rowsToIssue) {
        requestedByTier.set(row.tierId, (requestedByTier.get(row.tierId) ?? 0) + row.quantity);
      }

      const tierById = new Map<string, StudioTierRecord>();
      for (const tier of latestEvent.tiers) {
        tierById.set(tier.id, tier);
      }

      const tierAvailabilityBefore: Record<string, number> = {};
      for (const [targetTierId, requestedQty] of requestedByTier.entries()) {
        const tier = tierById.get(targetTierId);
        if (!tier) {
          return authErrorResponse(
            c,
            404,
            "TIER_NOT_FOUND",
            `La fase ${targetTierId} no pertenece a este evento.`,
            false,
            { tier_id: targetTierId },
          );
        }
        const remaining = tier.capacity - tier.soldCount - tier.courtesiesCount;
        tierAvailabilityBefore[targetTierId] = remaining;
        if (requestedQty > remaining) {
          return authErrorResponse(
            c,
            409,
            "INSUFFICIENT_TIER_CAPACITY",
            `Capacidad insuficiente en "${tier.name}": disponibles ${remaining}, solicitadas ${requestedQty}.`,
            false,
            {
              tier_id: targetTierId,
              remaining_capacity: remaining,
              requested_quantity: requestedQty,
            },
          );
        }
      }

      const nowMs = authService.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const issuedRecords: StudioCourtesyRecord[] = [];
      let totalTicketsIssued = 0;

      for (let i = 0; i < rowsToIssue.length; i += 1) {
        const row = rowsToIssue[i]!;
        const courtesyId = generateUuidV7(nowMs + i);
        const emailHash = precomputedEmailHashes[i]!;

        const serialCodes: string[] = [];
        for (let q = 0; q < row.quantity; q += 1) {
          const serialUuid = generateUuidV7(nowMs + i * 32 + q);
          serialCodes.push(`CRT-${serialUuid.slice(0, 8).toUpperCase()}`);
        }

        totalTicketsIssued += row.quantity;
        issuedRecords.push({
          id: courtesyId,
          organizationId: orgId,
          eventId: latestEvent.id,
          tierId: row.tierId,
          recipientName: row.recipientName,
          recipientEmailHash: emailHash,
          recipientEmailMasked: maskEmail(row.recipientEmail),
          quantity: row.quantity,
          note: cleanNote,
          source: isCsvBatch ? "csv_batch" : "single",
          serialCodes,
          issuedByUserId: authUser.id,
          issuedAt: nowIso,
        });
      }

      const nextTiers = latestEvent.tiers.map((tier) => {
        const added = requestedByTier.get(tier.id) ?? 0;
        if (added === 0) return tier;
        const nextCourtesies = tier.courtesiesCount + added;
        const exhausted = tier.soldCount + nextCourtesies >= tier.capacity;
        return {
          ...tier,
          courtesiesCount: nextCourtesies,
          status: exhausted ? ("sold_out" as const) : tier.status,
          updatedAt: nowIso,
        };
      });

      store.saveEvent({
        ...latestEvent,
        tiers: nextTiers,
        updatedAt: nowIso,
      });
      store.saveCourtesies(issuedRecords);

      const auditLog = recordStudioAudit({
        c,
        store,
        authService,
        orgId,
        actorUserId: authUser.id,
        action: isCsvBatch ? "courtesy.csv_batch_issued" : "courtesy.issued",
        entityType: "courtesy",
        entityId: isCsvBatch ? latestEvent.id : issuedRecords[0]!.id,
        before: {
          eventId: latestEvent.id,
          tierAvailabilityBefore,
        },
        after: {
          eventId: latestEvent.id,
          source: isCsvBatch ? "csv_batch" : "single",
          recipientsCount: issuedRecords.length,
          ticketsIssuedCount: totalTicketsIssued,
          recipientEmailHashes: precomputedEmailHashes.slice(0, 20),
        },
      });

      return c.json(
        {
          source: isCsvBatch ? "csv_batch" : "single",
          recipientsCount: issuedRecords.length,
          issuedCount: totalTicketsIssued,
          courtesies: issuedRecords,
          auditLog,
          request_id: c.get("requestId"),
        },
        201,
      );
    },
  );

  /**
   * 8. GET /orgs/:orgId/orders — Órdenes filtrables por `eventId`, `status`, `rpCode`
   */
  router.get(
    "/orgs/:orgId/orders",
    requireOrgPermission(authService, { permission: "orders:read" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const eventId = c.req.query("eventId")?.trim();
      const statusParam = c.req.query("status")?.trim();
      const rpCode = c.req.query("rpCode")?.trim().toLowerCase();

      if (eventId && !isValidUuid(eventId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Filtro eventId inválido.", false);
      }
      if (statusParam && !ALLOWED_ORDER_STATUSES.has(statusParam as StudioOrderStatus)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Filtro status inválido.", false);
      }

      const orders = store.listOrdersByOrg(orgId, {
        eventId: eventId || undefined,
        status: statusParam ? (statusParam as StudioOrderStatus) : undefined,
        rpCode: rpCode || undefined,
      });

      let totalGrossCents = ZERO_CENTS;
      let totalOrganizerNetCents = ZERO_CENTS;
      for (const o of orders) {
        if (o.status === "paid") {
          totalGrossCents = addCents(totalGrossCents, o.grossCents);
          totalOrganizerNetCents = addCents(totalOrganizerNetCents, o.organizerNetCents);
        }
      }

      return c.json(
        {
          orders: orders.map(toOrderDto),
          summary: {
            count: orders.length,
            totalGrossCents: toSafeNumber(totalGrossCents),
            totalOrganizerNetCents: toSafeNumber(totalOrganizerNetCents),
          },
          request_id: c.get("requestId"),
        },
        200,
      );
    },
  );

  /**
   * 9. GET /orgs/:orgId/audit-logs — Bitácora inmutable de mutaciones de la organización
   */
  router.get(
    "/orgs/:orgId/audit-logs",
    requireOrgPermission(authService, { permission: "audit_logs:read" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const entityId = c.req.query("entityId")?.trim();
      const actionParam = c.req.query("action")?.trim();
      const limitRaw = c.req.query("limit")?.trim();

      if (entityId && !isValidUuid(entityId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Filtro entityId inválido.", false);
      }
      if (actionParam && !ALLOWED_STUDIO_AUDIT_ACTIONS.has(actionParam as StudioAuditAction)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Filtro action inválido.", false);
      }

      let limit = 50;
      if (limitRaw) {
        const parsedLimit = Number.parseInt(limitRaw, 10);
        if (!/^[1-9][0-9]*$/.test(limitRaw) || parsedLimit < 1 || parsedLimit > 200) {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "limit debe ser un entero entre 1 y 200.", false);
        }
        limit = parsedLimit;
      }

      const auditLogs = store.listAuditLogsByOrg(orgId, {
        entityId: entityId || undefined,
        action: actionParam ? (actionParam as StudioAuditAction) : undefined,
        limit,
      });

      return c.json(
        {
          auditLogs,
          total: auditLogs.length,
          request_id: c.get("requestId"),
        },
        200,
      );
    },
  );

  return router;
}
