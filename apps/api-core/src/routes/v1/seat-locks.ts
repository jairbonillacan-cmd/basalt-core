/**
 * F2-001 (🟡 Tier Amarillo) — API de Mapas de Asientos Interactivos, Bloqueo Atómico Anti-Race
 * y Editor Visual de Venues (`/api/v1/events/:eventId/...` y `/api/v1/studio/orgs/:orgId/...`).
 *
 * Cumple RF-03, RF-10, ADR-004, ADR-006, ADR-010 y ADR-012:
 * - `GET /api/v1/events/:eventId/seat-map`: devuelve secciones, asientos con `(x, y)`, `row`,
 *   `number`, `tierId`, `priceCents` (entero `Cents`), `status` y `seq` monotónico.
 * - `POST /api/v1/events/:eventId/seats/lock`: bloqueo atómico 100% síncrono (cero `await` entre
 *   verificación y mutación) con TTL `10m` (`600s`). Ante carrera concurrente (`Promise.all`),
 *   exactamente 1 comprador recibe `201 Created` y el resto `409 SEAT_ALREADY_LOCKED` (0 doble asignación).
 *   Emite `onSeatDeltaBroadcast` hacia `FanOutShardDO` (`channel: "seat_map"`).
 * - `DELETE /api/v1/events/:eventId/seats/lock/:seatId`: libera asiento verificando posesión
 *   (`X-Lock-Token` y/o `X-Session-Id`) en tiempo constante anti-IDOR (`403 SEAT_LOCK_FORBIDDEN`),
 *   emitiendo delta `"available"`.
 * - `PUT /api/v1/studio/orgs/:orgId/events/:eventId/venue-map`: protegido con
 *   `requireOrgPermission(authService, { permission: "events:write" })` + CSRF `Origin` +
 *   aislamiento cross-org (`403 RBAC_FORBIDDEN`), valida geometría, asientos únicos, precios `Cents`
 *   enteros y paleta sin `#837dff`.
 */

import {
  generateUuidV7,
  isValidUuid,
  nonNegativeIntCentsSchema,
  realtimeServerFrameSchema,
  type RealtimeServerFrame,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { emitSafeAuditLog, randomBase64Url, timingSafeEqualString } from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import { parseStrictJsonObject, type AuthAppEnv } from "../../auth/types";
import { requireOrgPermission } from "../../middleware/rbac";

export const SEAT_LOCK_TTL_SECONDS = 600;
export const SEAT_LOCK_TTL_MS = SEAT_LOCK_TTL_SECONDS * 1_000;

const MAX_SEATS_PER_LOCK = 10;
const MAX_SECTIONS_PER_VENUE = 64;
const MAX_SEATS_PER_VENUE = 25_000;
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{6,128}$/;
const LOCK_TOKEN_RE = /^[A-Za-z0-9_.-]{16,256}$/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const FORBIDDEN_BRAND_HEX = ["#", "837", "dff"].join("");

export const SOLARIS_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";
export const SOLARIS_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";
const SOLARIS_GENERAL_TIER_ID = "019b04a2-8c1e-7a21-b410-9f4a20261100";
const SOLARIS_VIP_TIER_ID = "019b04a2-8c1e-7a21-b410-9f4a20261200";

type SeatMapStatus = "available" | "held" | "sold";
type VenueSectionKind = "seated" | "table" | "general";

interface VenueSectionBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface VenueSectionInput {
  readonly id: string;
  readonly name: string;
  readonly kind: VenueSectionKind;
  readonly tierId: string;
  readonly priceCents: number;
  readonly color: string;
  readonly bounds: VenueSectionBounds;
}

interface VenueSeatInput {
  readonly id: string;
  readonly label: string;
  readonly sectionId: string;
  readonly row: string;
  readonly number: string | number;
  readonly x: number;
  readonly y: number;
  readonly tierId: string;
  readonly priceCents: number;
  readonly status?: SeatMapStatus | undefined;
}

interface SeatMapSectionDto {
  readonly id: string;
  readonly name: string;
  readonly kind: VenueSectionKind;
  readonly tierId: string;
  readonly priceCents: number;
  readonly color: string;
  readonly bounds: VenueSectionBounds;
  readonly capacity: number;
  readonly availableCount: number;
  readonly heldCount: number;
  readonly soldCount: number;
}

interface SeatMapSeatDto {
  readonly id: string;
  readonly label: string;
  readonly sectionId: string;
  readonly row: string;
  readonly number: string | number;
  readonly x: number;
  readonly y: number;
  readonly tierId: string;
  readonly priceCents: number;
  readonly status: SeatMapStatus;
}

export interface SeatMapResponseDto {
  readonly eventId: string;
  readonly organizationId: string;
  readonly venueName: string;
  readonly stageLabel: string;
  readonly width: number;
  readonly height: number;
  readonly seq: number;
  readonly ttlSeconds: number;
  readonly sections: readonly SeatMapSectionDto[];
  readonly seats: readonly SeatMapSeatDto[];
}

export interface SeatLockResponseDto {
  readonly seatLockId: string;
  readonly lockToken: string;
  readonly sessionId: string;
  readonly eventId: string;
  readonly seatIds: readonly string[];
  readonly seatLabels: readonly string[];
  readonly expiresAtIso: string;
  readonly ttlSeconds: number;
  readonly seq: number;
}

interface SeatDeltaBroadcastChange {
  readonly seatId: string;
  readonly seatLabel: string;
  readonly status: SeatMapStatus;
}

type SeatDeltaFrame = Extract<RealtimeServerFrame, { readonly t: "seat_delta" }>;

export interface SeatDeltaBroadcastEvent {
  readonly channel: "seat_map";
  readonly eventId: string;
  readonly seq: number;
  readonly frame: SeatDeltaFrame;
  readonly changes: readonly SeatDeltaBroadcastChange[];
}

interface StoredSeatRecord {
  readonly id: string;
  readonly label: string;
  readonly normalizedLabel: string;
  readonly sectionId: string;
  readonly row: string;
  readonly number: string | number;
  readonly x: number;
  readonly y: number;
  readonly tierId: string;
  readonly priceCents: number;
  status: SeatMapStatus;
}

interface ActiveSeatLockRecord {
  readonly seatLockId: string;
  readonly lockToken: string;
  readonly sessionId: string;
  readonly seatIds: Set<string>;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

interface StoredVenueMapState {
  readonly eventId: string;
  readonly organizationId: string;
  venueName: string;
  stageLabel: string;
  width: number;
  height: number;
  seq: number;
  sections: readonly VenueSectionInput[];
  seats: StoredSeatRecord[];
  seatsById: Map<string, StoredSeatRecord>;
  seatsByLabel: Map<string, StoredSeatRecord>;
  readonly lockIdBySeatId: Map<string, string>;
  readonly activeLocksById: Map<string, ActiveSeatLockRecord>;
}

const SEAT_LOCK_BODY_KEYS = new Set<string>(["seatIds", "sessionId"]);
const VENUE_MAP_BODY_KEYS = new Set<string>([
  "venueName",
  "stageLabel",
  "width",
  "height",
  "sections",
  "seats",
]);
const VENUE_SECTION_KEYS = new Set<string>([
  "id",
  "name",
  "kind",
  "tierId",
  "priceCents",
  "color",
  "bounds",
]);
const VENUE_BOUNDS_KEYS = new Set<string>(["x", "y", "width", "height"]);
const VENUE_SEAT_KEYS = new Set<string>([
  "id",
  "label",
  "sectionId",
  "row",
  "number",
  "x",
  "y",
  "tierId",
  "priceCents",
  "status",
]);

function parseSeatLockBody(raw: unknown):
  | { readonly ok: true; readonly seatIds: readonly string[]; readonly sessionId?: string | undefined }
  | { readonly ok: false; readonly message: string } {
  const obj = parseStrictJsonObject(raw, SEAT_LOCK_BODY_KEYS);
  if (!obj) return { ok: false, message: "El cuerpo debe ser un objeto JSON válido sin campos desconocidos." };

  const rawSeatIds = obj["seatIds"];
  if (!Array.isArray(rawSeatIds) || rawSeatIds.length < 1 || rawSeatIds.length > MAX_SEATS_PER_LOCK) {
    return {
      ok: false,
      message: `seatIds debe contener entre 1 y ${MAX_SEATS_PER_LOCK} asientos.`,
    };
  }
  const seatIds: string[] = [];
  for (const item of rawSeatIds) {
    if (typeof item !== "string") {
      return { ok: false, message: "Cada identificador en seatIds debe ser texto." };
    }
    const trimmed = item.trim();
    if (trimmed.length < 1 || trimmed.length > 64) {
      return { ok: false, message: "Identificador de asiento fuera de longitud permitida." };
    }
    seatIds.push(trimmed);
  }

  let sessionId: string | undefined;
  if (obj["sessionId"] !== undefined) {
    if (typeof obj["sessionId"] !== "string" || !SESSION_ID_RE.test(obj["sessionId"].trim())) {
      return { ok: false, message: "sessionId inválido." };
    }
    sessionId = obj["sessionId"].trim();
  }

  return { ok: true, seatIds, ...(sessionId !== undefined ? { sessionId } : {}) };
}

function parseVenueMapUpdateBody(raw: unknown):
  | {
      readonly ok: true;
      readonly data: {
        readonly venueName: string;
        readonly stageLabel: string;
        readonly width: number;
        readonly height: number;
        readonly sections: readonly VenueSectionInput[];
        readonly seats: readonly VenueSeatInput[];
      };
    }
  | { readonly ok: false; readonly message: string } {
  const obj = parseStrictJsonObject(raw, VENUE_MAP_BODY_KEYS);
  if (!obj) return { ok: false, message: "El cuerpo del plano debe ser un objeto JSON válido sin campos desconocidos." };

  const rawVenueName = obj["venueName"];
  if (typeof rawVenueName !== "string" || rawVenueName.trim().length < 2 || rawVenueName.trim().length > 120) {
    return { ok: false, message: "venueName debe tener entre 2 y 120 caracteres." };
  }
  const rawStageLabel = obj["stageLabel"];
  const stageLabel =
    rawStageLabel === undefined
      ? "ESCENARIO"
      : typeof rawStageLabel === "string" && rawStageLabel.trim().length >= 1 && rawStageLabel.trim().length <= 60
        ? rawStageLabel.trim()
        : null;
  if (stageLabel === null) {
    return { ok: false, message: "stageLabel debe tener entre 1 y 60 caracteres." };
  }

  const width = obj["width"];
  const height = obj["height"];
  if (
    typeof width !== "number" ||
    !Number.isSafeInteger(width) ||
    width < 200 ||
    width > 20_000 ||
    typeof height !== "number" ||
    !Number.isSafeInteger(height) ||
    height < 200 ||
    height > 20_000
  ) {
    return { ok: false, message: "Dimensiones width y height deben ser enteros entre 200 y 20000." };
  }

  const rawSections = obj["sections"];
  if (
    !Array.isArray(rawSections) ||
    rawSections.length < 1 ||
    rawSections.length > MAX_SECTIONS_PER_VENUE
  ) {
    return { ok: false, message: "sections debe incluir entre 1 y 64 secciones válidas." };
  }

  const sections: VenueSectionInput[] = [];
  for (const rawSec of rawSections) {
    const secObj = parseStrictJsonObject(rawSec, VENUE_SECTION_KEYS);
    if (!secObj) return { ok: false, message: "Sección malformada o con propiedades no permitidas." };

    const id = typeof secObj["id"] === "string" ? secObj["id"].trim() : "";
    const name = typeof secObj["name"] === "string" ? secObj["name"].trim() : "";
    const kind = secObj["kind"];
    const tierId = typeof secObj["tierId"] === "string" ? secObj["tierId"].trim() : "";
    const priceCents = secObj["priceCents"];
    const color = typeof secObj["color"] === "string" ? secObj["color"].trim() : "";
    const boundsObj = parseStrictJsonObject(secObj["bounds"], VENUE_BOUNDS_KEYS);

    if (id.length < 1 || id.length > 64) return { ok: false, message: "ID de sección inválido." };
    if (name.length < 2 || name.length > 80) return { ok: false, message: "Nombre de sección inválido." };
    if (kind !== "seated" && kind !== "table" && kind !== "general") {
      return { ok: false, message: "Tipo de sección inválido." };
    }
    if (!isValidUuid(tierId)) return { ok: false, message: "tierId de sección debe ser UUID válido." };
    if (!nonNegativeIntCentsSchema.safeParse(priceCents).success) {
      return { ok: false, message: "priceCents de sección debe ser entero no negativo (Cents)." };
    }
    if (!HEX_COLOR_RE.test(color) || color.toLowerCase() === FORBIDDEN_BRAND_HEX) {
      return {
        ok: false,
        message: "Color de sección inválido o prohibido por Brand v2.2.0.",
      };
    }
    if (!boundsObj) return { ok: false, message: "bounds de sección inválido." };
    const bx = boundsObj["x"];
    const by = boundsObj["y"];
    const bw = boundsObj["width"];
    const bh = boundsObj["height"];
    if (
      typeof bx !== "number" ||
      !Number.isFinite(bx) ||
      bx < 0 ||
      bx > 20_000 ||
      typeof by !== "number" ||
      !Number.isFinite(by) ||
      by < 0 ||
      by > 20_000 ||
      typeof bw !== "number" ||
      !Number.isFinite(bw) ||
      bw < 20 ||
      bw > 20_000 ||
      typeof bh !== "number" ||
      !Number.isFinite(bh) ||
      bh < 20 ||
      bh > 20_000
    ) {
      return { ok: false, message: "Coordenadas bounds de sección fuera de rango." };
    }

    sections.push({
      id,
      name,
      kind,
      tierId,
      priceCents: priceCents as number,
      color,
      bounds: { x: bx, y: by, width: bw, height: bh },
    });
  }

  const rawSeats = obj["seats"];
  if (!Array.isArray(rawSeats) || rawSeats.length < 1 || rawSeats.length > MAX_SEATS_PER_VENUE) {
    return { ok: false, message: "seats debe incluir entre 1 y 25,000 asientos." };
  }

  const seats: VenueSeatInput[] = [];
  for (const rawSeat of rawSeats) {
    const seatObj = parseStrictJsonObject(rawSeat, VENUE_SEAT_KEYS);
    if (!seatObj) return { ok: false, message: "Asiento malformado o con propiedades no permitidas." };

    const id = typeof seatObj["id"] === "string" ? seatObj["id"].trim() : "";
    const label = typeof seatObj["label"] === "string" ? seatObj["label"].trim() : "";
    const sectionId = typeof seatObj["sectionId"] === "string" ? seatObj["sectionId"].trim() : "";
    const row = typeof seatObj["row"] === "string" ? seatObj["row"].trim() : "";
    const rawNumber = seatObj["number"];
    const x = seatObj["x"];
    const y = seatObj["y"];
    const tierId = typeof seatObj["tierId"] === "string" ? seatObj["tierId"].trim() : "";
    const priceCents = seatObj["priceCents"];
    const rawStatus = seatObj["status"];

    if (!isValidUuid(id)) return { ok: false, message: "Cada asiento debe tener un id UUID válido." };
    if (label.length < 1 || label.length > 24) return { ok: false, message: "Etiqueta de asiento inválida." };
    if (sectionId.length < 1 || sectionId.length > 64) return { ok: false, message: "sectionId de asiento inválido." };
    if (row.length < 1 || row.length > 12) return { ok: false, message: "Fila de asiento inválida." };

    let seatNumber: string | number;
    if (typeof rawNumber === "number" && Number.isSafeInteger(rawNumber) && rawNumber >= 1 && rawNumber <= 99_999) {
      seatNumber = rawNumber;
    } else if (typeof rawNumber === "string" && rawNumber.trim().length >= 1 && rawNumber.trim().length <= 12) {
      seatNumber = rawNumber.trim();
    } else {
      return { ok: false, message: "Número de asiento inválido." };
    }

    if (
      typeof x !== "number" ||
      !Number.isFinite(x) ||
      x < 0 ||
      x > 20_000 ||
      typeof y !== "number" ||
      !Number.isFinite(y) ||
      y < 0 ||
      y > 20_000
    ) {
      return { ok: false, message: `Coordenadas inválidas en asiento "${label}".` };
    }
    if (!isValidUuid(tierId)) return { ok: false, message: "tierId de asiento debe ser UUID válido." };
    if (!nonNegativeIntCentsSchema.safeParse(priceCents).success) {
      return { ok: false, message: `priceCents en asiento "${label}" debe ser entero no negativo (Cents).` };
    }

    let status: SeatMapStatus | undefined;
    if (rawStatus !== undefined) {
      if (rawStatus !== "available" && rawStatus !== "held" && rawStatus !== "sold") {
        return { ok: false, message: "Estado de asiento inválido." };
      }
      status = rawStatus;
    }

    seats.push({
      id,
      label,
      sectionId,
      row,
      number: seatNumber,
      x,
      y,
      tierId,
      priceCents: priceCents as number,
      ...(status !== undefined ? { status } : {}),
    });
  }

  return {
    ok: true,
    data: {
      venueName: rawVenueName.trim(),
      stageLabel,
      width,
      height,
      sections,
      seats,
    },
  };
}

function deterministicSeatUuid(index: number): string {
  const hex = index.toString(16).padStart(4, "0");
  return `019b04a2-8c1e-7a21-b410-9f4a2028${hex}`;
}

function statusToFrameCode(status: SeatMapStatus): "a" | "h" | "s" {
  if (status === "held") return "h";
  if (status === "sold") return "s";
  return "a";
}

function buildSeatDeltaFrame(
  seq: number,
  changes: readonly SeatDeltaBroadcastChange[],
): SeatDeltaFrame {
  const frame: SeatDeltaFrame = {
    t: "seat_delta",
    seq,
    changes: changes.map((c) => [c.seatId, statusToFrameCode(c.status)] as [string, "a" | "h" | "s"]),
  };
  realtimeServerFrameSchema.parse(frame);
  return frame;
}

function createSolarisSeedVenue(): {
  readonly eventId: string;
  readonly organizationId: string;
  readonly venueName: string;
  readonly stageLabel: string;
  readonly width: number;
  readonly height: number;
  readonly sections: readonly VenueSectionInput[];
  readonly seats: readonly VenueSeatInput[];
} {
  const sections: readonly VenueSectionInput[] = [
    {
      id: "sec-platea-vip",
      name: "Platea VIP",
      kind: "seated",
      tierId: SOLARIS_VIP_TIER_ID,
      priceCents: 185_000,
      color: "#00C853",
      bounds: { x: 120, y: 150, width: 760, height: 220 },
    },
    {
      id: "sec-preferente",
      name: "Jardín Preferente",
      kind: "seated",
      tierId: SOLARIS_GENERAL_TIER_ID,
      priceCents: 95_000,
      color: "#0284C7",
      bounds: { x: 100, y: 400, width: 800, height: 260 },
    },
    {
      id: "sec-mesas-vinedo",
      name: "Mesas Viñedo (6 pax)",
      kind: "table",
      tierId: SOLARIS_VIP_TIER_ID,
      priceCents: 1_000_000,
      color: "#D97706",
      bounds: { x: 140, y: 690, width: 720, height: 150 },
    },
  ];

  const seats: VenueSeatInput[] = [];
  let seqIdx = 1;

  // Platea VIP: Filas A-D, asientos 1..16 (incluye A-12 disponible!)
  const vipRows = ["A", "B", "C", "D"];
  for (let r = 0; r < vipRows.length; r += 1) {
    const row = vipRows[r]!;
    for (let n = 1; n <= 16; n += 1) {
      const label = `${row}-${n}`;
      const isPreSold = row === "A" && n <= 10;
      seats.push({
        id: deterministicSeatUuid(seqIdx),
        label,
        sectionId: "sec-platea-vip",
        row,
        number: n,
        x: 160 + (n - 1) * 44 + (n > 8 ? 24 : 0),
        y: 190 + r * 44,
        tierId: SOLARIS_VIP_TIER_ID,
        priceCents: 185_000,
        status: isPreSold ? "sold" : "available",
      });
      seqIdx += 1;
    }
  }

  // Jardín Preferente: Filas E-H, asientos 1..18
  const prefRows = ["E", "F", "G", "H"];
  for (let r = 0; r < prefRows.length; r += 1) {
    const row = prefRows[r]!;
    for (let n = 1; n <= 18; n += 1) {
      const label = `${row}-${n}`;
      seats.push({
        id: deterministicSeatUuid(seqIdx),
        label,
        sectionId: "sec-preferente",
        row,
        number: n,
        x: 135 + (n - 1) * 41 + (n > 9 ? 20 : 0),
        y: 440 + r * 52,
        tierId: SOLARIS_GENERAL_TIER_ID,
        priceCents: 95_000,
        status: (r + n) % 11 === 0 ? "sold" : "available",
      });
      seqIdx += 1;
    }
  }

  // Mesas Viñedo: 8 mesas VIP
  for (let m = 1; m <= 8; m += 1) {
    seats.push({
      id: deterministicSeatUuid(seqIdx),
      label: `M-${m}`,
      sectionId: "sec-mesas-vinedo",
      row: "M",
      number: m,
      x: 190 + (m - 1) * 86,
      y: 765,
      tierId: SOLARIS_VIP_TIER_ID,
      priceCents: 1_000_000,
      status: m <= 2 ? "sold" : "available",
    });
    seqIdx += 1;
  }

  return {
    eventId: SOLARIS_EVENT_ID,
    organizationId: SOLARIS_ORG_ID,
    venueName: "Vinícola El Marqués",
    stageLabel: "ESCENARIO PRINCIPAL",
    width: 1000,
    height: 900,
    sections,
    seats,
  };
}

export interface SeatLocksStore {
  getSeatMap(eventId: string): SeatMapResponseDto | null;
  getEventOrganizationId(eventId: string): string | null;
  seedVenueMap(input: {
    readonly eventId: string;
    readonly organizationId: string;
    readonly venueName: string;
    readonly stageLabel: string;
    readonly width: number;
    readonly height: number;
    readonly sections: readonly VenueSectionInput[];
    readonly seats: readonly VenueSeatInput[];
  }): SeatMapResponseDto;
  lockSeatsAtomic(input: {
    readonly eventId: string;
    readonly seatIdentifiers: readonly string[];
    readonly sessionId: string;
  }):
    | {
        readonly ok: true;
        readonly lock: SeatLockResponseDto;
        readonly broadcast: SeatDeltaBroadcastEvent;
      }
    | {
        readonly ok: false;
        readonly status: 400 | 404 | 409;
        readonly code:
          | "EVENT_NOT_FOUND"
          | "SEAT_NOT_FOUND"
          | "DUPLICATE_SEAT_REQUEST"
          | "SEAT_ALREADY_LOCKED"
          | "SEAT_ALREADY_SOLD";
        readonly message: string;
        readonly details?: Record<string, unknown> | undefined;
      };
  inspectSeatLockForRelease(
    eventId: string,
    seatIdentifier: string,
  ):
    | { readonly kind: "event_not_found" }
    | { readonly kind: "seat_not_found" }
    | { readonly kind: "not_locked"; readonly seat: StoredSeatRecord; readonly seq: number }
    | {
        readonly kind: "locked";
        readonly seat: StoredSeatRecord;
        readonly lock: ActiveSeatLockRecord;
      };
  releaseSeatAfterAuthSync(input: {
    readonly eventId: string;
    readonly seatId: string;
    readonly expectedSeatLockId: string;
  }): {
    readonly released: boolean;
    readonly seq: number;
    readonly broadcast: SeatDeltaBroadcastEvent | null;
  };
  expireDueLocks(eventId: string): SeatDeltaBroadcastEvent | null;
  updateVenueMapForOrg(input: {
    readonly organizationId: string;
    readonly eventId: string;
    readonly venueName: string;
    readonly stageLabel: string;
    readonly width: number;
    readonly height: number;
    readonly sections: readonly VenueSectionInput[];
    readonly seats: readonly VenueSeatInput[];
  }):
    | { readonly ok: true; readonly seatMap: SeatMapResponseDto }
    | {
        readonly ok: false;
        readonly status: 400 | 403 | 409;
        readonly code:
          | "RBAC_FORBIDDEN"
          | "VALIDATION_ERROR"
          | "DUPLICATE_SEAT_ID"
          | "DUPLICATE_SEAT_LABEL"
          | "SEATS_ALREADY_SOLD";
        readonly message: string;
        readonly details?: Record<string, unknown> | undefined;
      };
}

export function createSeatLocksStore(options?: {
  readonly now?: (() => number) | undefined;
  readonly seedDemoData?: boolean | undefined;
}): SeatLocksStore {
  const nowFn = options?.now ?? (() => Date.now());
  const venuesByEventId = new Map<string, StoredVenueMapState>();

  const buildVenueState = (input: {
    readonly eventId: string;
    readonly organizationId: string;
    readonly venueName: string;
    readonly stageLabel: string;
    readonly width: number;
    readonly height: number;
    readonly sections: readonly VenueSectionInput[];
    readonly seats: readonly VenueSeatInput[];
    readonly initialSeq?: number;
  }): StoredVenueMapState => {
    const seats: StoredSeatRecord[] = [];
    const seatsById = new Map<string, StoredSeatRecord>();
    const seatsByLabel = new Map<string, StoredSeatRecord>();
    for (const raw of input.seats) {
      const normalizedLabel = raw.label.trim().toUpperCase();
      const rec: StoredSeatRecord = {
        id: raw.id,
        label: raw.label.trim(),
        normalizedLabel,
        sectionId: raw.sectionId,
        row: raw.row.trim(),
        number: raw.number,
        x: raw.x,
        y: raw.y,
        tierId: raw.tierId,
        priceCents: raw.priceCents,
        status: raw.status ?? "available",
      };
      seats.push(rec);
      seatsById.set(rec.id, rec);
      seatsByLabel.set(normalizedLabel, rec);
    }

    return {
      eventId: input.eventId,
      organizationId: input.organizationId,
      venueName: input.venueName,
      stageLabel: input.stageLabel,
      width: input.width,
      height: input.height,
      seq: input.initialSeq ?? 0,
      sections: input.sections,
      seats,
      seatsById,
      seatsByLabel,
      lockIdBySeatId: new Map(),
      activeLocksById: new Map(),
    };
  };

  const expireDueLocksSync = (state: StoredVenueMapState): SeatDeltaBroadcastEvent | null => {
    const nowMs = nowFn();
    const expiredChanges: SeatDeltaBroadcastChange[] = [];

    for (const [lockId, lock] of state.activeLocksById.entries()) {
      if (lock.expiresAtMs > nowMs) continue;
      for (const seatId of lock.seatIds) {
        if (state.lockIdBySeatId.get(seatId) === lockId) {
          state.lockIdBySeatId.delete(seatId);
        }
        const seat = state.seatsById.get(seatId);
        if (seat && seat.status === "held") {
          seat.status = "available";
          expiredChanges.push({
            seatId: seat.id,
            seatLabel: seat.label,
            status: "available",
          });
        }
      }
      state.activeLocksById.delete(lockId);
    }

    if (expiredChanges.length === 0) return null;
    state.seq += 1;
    return {
      channel: "seat_map",
      eventId: state.eventId,
      seq: state.seq,
      frame: buildSeatDeltaFrame(state.seq, expiredChanges),
      changes: expiredChanges,
    };
  };

  const toSeatMapDto = (state: StoredVenueMapState): SeatMapResponseDto => {
    const countsBySection = new Map<
      string,
      { capacity: number; available: number; held: number; sold: number }
    >();
    for (const sec of state.sections) {
      countsBySection.set(sec.id, { capacity: 0, available: 0, held: 0, sold: 0 });
    }
    for (const seat of state.seats) {
      const counters = countsBySection.get(seat.sectionId);
      if (!counters) continue;
      counters.capacity += 1;
      if (seat.status === "available") counters.available += 1;
      else if (seat.status === "held") counters.held += 1;
      else counters.sold += 1;
    }

    return {
      eventId: state.eventId,
      organizationId: state.organizationId,
      venueName: state.venueName,
      stageLabel: state.stageLabel,
      width: state.width,
      height: state.height,
      seq: state.seq,
      ttlSeconds: SEAT_LOCK_TTL_SECONDS,
      sections: state.sections.map((sec) => {
        const c = countsBySection.get(sec.id) ?? { capacity: 0, available: 0, held: 0, sold: 0 };
        return {
          ...sec,
          capacity: c.capacity,
          availableCount: c.available,
          heldCount: c.held,
          soldCount: c.sold,
        };
      }),
      seats: state.seats.map((s) => ({
        id: s.id,
        label: s.label,
        sectionId: s.sectionId,
        row: s.row,
        number: s.number,
        x: s.x,
        y: s.y,
        tierId: s.tierId,
        priceCents: s.priceCents,
        status: s.status,
      })),
    };
  };

  const resolveSeatSync = (
    state: StoredVenueMapState,
    identifier: string,
  ): StoredSeatRecord | null => {
    const trimmed = identifier.trim();
    if (!trimmed) return null;
    return state.seatsById.get(trimmed) ?? state.seatsByLabel.get(trimmed.toUpperCase()) ?? null;
  };

  if (options?.seedDemoData !== false) {
    const solaris = createSolarisSeedVenue();
    venuesByEventId.set(solaris.eventId, buildVenueState(solaris));
  }

  return {
    getSeatMap(eventId) {
      const state = venuesByEventId.get(eventId);
      if (!state) return null;
      expireDueLocksSync(state);
      return toSeatMapDto(state);
    },

    getEventOrganizationId(eventId) {
      return venuesByEventId.get(eventId)?.organizationId ?? null;
    },

    seedVenueMap(input) {
      const state = buildVenueState(input);
      venuesByEventId.set(input.eventId, state);
      return toSeatMapDto(state);
    },

    /**
     * Sección crítica 100% síncrona: cero `await` entre lectura, validación y escritura.
     * Garantiza exclusión mutua física ante carreras concurrentes `Promise.all` sobre el mismo asiento.
     */
    lockSeatsAtomic(input) {
      const state = venuesByEventId.get(input.eventId);
      if (!state) {
        return {
          ok: false,
          status: 404,
          code: "EVENT_NOT_FOUND",
          message: "Mapa de asientos no encontrado para este evento.",
        };
      }

      expireDueLocksSync(state);

      const resolvedSeats: StoredSeatRecord[] = [];
      const seenIds = new Set<string>();

      for (const rawId of input.seatIdentifiers) {
        const seat = resolveSeatSync(state, rawId);
        if (!seat) {
          return {
            ok: false,
            status: 404,
            code: "SEAT_NOT_FOUND",
            message: `El asiento "${rawId}" no existe en el plano del evento.`,
            details: { seatIdentifier: rawId },
          };
        }
        if (seenIds.has(seat.id)) {
          return {
            ok: false,
            status: 400,
            code: "DUPLICATE_SEAT_REQUEST",
            message: `Asiento duplicado en la misma solicitud: "${seat.label}".`,
            details: { seatId: seat.id, seatLabel: seat.label },
          };
        }
        seenIds.add(seat.id);
        resolvedSeats.push(seat);
      }

      // Paso 1: verificar TODOS los asientos antes de mutar cualquiera (todo-o-nada)
      for (const seat of resolvedSeats) {
        if (seat.status === "sold") {
          return {
            ok: false,
            status: 409,
            code: "SEAT_ALREADY_SOLD",
            message: `El asiento ${seat.label} ya fue vendido.`,
            details: { conflictSeatId: seat.id, conflictSeatLabel: seat.label },
          };
        }
        if (seat.status === "held" || state.lockIdBySeatId.has(seat.id)) {
          return {
            ok: false,
            status: 409,
            code: "SEAT_ALREADY_LOCKED",
            message: `El asiento ${seat.label} ya está bloqueado por otro comprador.`,
            details: { conflictSeatId: seat.id, conflictSeatLabel: seat.label },
          };
        }
      }

      // Paso 2: aplicar mutación atómica
      const nowMs = nowFn();
      const seatLockId = generateUuidV7(nowMs);
      const lockToken = randomBase64Url(32);
      const expiresAtMs = nowMs + SEAT_LOCK_TTL_MS;
      const lockedSeatIds = new Set<string>();
      const changes: SeatDeltaBroadcastChange[] = [];

      for (const seat of resolvedSeats) {
        seat.status = "held";
        state.lockIdBySeatId.set(seat.id, seatLockId);
        lockedSeatIds.add(seat.id);
        changes.push({
          seatId: seat.id,
          seatLabel: seat.label,
          status: "held",
        });
      }

      state.activeLocksById.set(seatLockId, {
        seatLockId,
        lockToken,
        sessionId: input.sessionId,
        seatIds: lockedSeatIds,
        createdAtMs: nowMs,
        expiresAtMs,
      });

      state.seq += 1;

      const lockDto: SeatLockResponseDto = {
        seatLockId,
        lockToken,
        sessionId: input.sessionId,
        eventId: state.eventId,
        seatIds: resolvedSeats.map((s) => s.id),
        seatLabels: resolvedSeats.map((s) => s.label),
        expiresAtIso: new Date(expiresAtMs).toISOString(),
        ttlSeconds: SEAT_LOCK_TTL_SECONDS,
        seq: state.seq,
      };

      const broadcast: SeatDeltaBroadcastEvent = {
        channel: "seat_map",
        eventId: state.eventId,
        seq: state.seq,
        frame: buildSeatDeltaFrame(state.seq, changes),
        changes,
      };

      return { ok: true, lock: lockDto, broadcast };
    },

    inspectSeatLockForRelease(eventId, seatIdentifier) {
      const state = venuesByEventId.get(eventId);
      if (!state) return { kind: "event_not_found" };
      expireDueLocksSync(state);

      const seat = resolveSeatSync(state, seatIdentifier);
      if (!seat) return { kind: "seat_not_found" };

      const lockId = state.lockIdBySeatId.get(seat.id);
      if (!lockId) {
        return { kind: "not_locked", seat, seq: state.seq };
      }
      const lock = state.activeLocksById.get(lockId);
      if (!lock) {
        state.lockIdBySeatId.delete(seat.id);
        if (seat.status === "held") seat.status = "available";
        return { kind: "not_locked", seat, seq: state.seq };
      }
      return { kind: "locked", seat, lock };
    },

    releaseSeatAfterAuthSync(input) {
      const state = venuesByEventId.get(input.eventId);
      if (!state) return { released: false, seq: 0, broadcast: null };

      // Revalidar sincrónicamente post-await para evitar TOCTOU
      const activeLockId = state.lockIdBySeatId.get(input.seatId);
      if (activeLockId !== input.expectedSeatLockId) {
        return { released: false, seq: state.seq, broadcast: null };
      }

      const seat = state.seatsById.get(input.seatId);
      const lock = state.activeLocksById.get(input.expectedSeatLockId);
      if (!seat || !lock) {
        return { released: false, seq: state.seq, broadcast: null };
      }

      state.lockIdBySeatId.delete(seat.id);
      lock.seatIds.delete(seat.id);
      if (lock.seatIds.size === 0) {
        state.activeLocksById.delete(lock.seatLockId);
      }

      if (seat.status === "held") {
        seat.status = "available";
      }
      state.seq += 1;

      const changes: readonly SeatDeltaBroadcastChange[] = [
        { seatId: seat.id, seatLabel: seat.label, status: "available" },
      ];
      return {
        released: true,
        seq: state.seq,
        broadcast: {
          channel: "seat_map",
          eventId: state.eventId,
          seq: state.seq,
          frame: buildSeatDeltaFrame(state.seq, changes),
          changes,
        },
      };
    },

    expireDueLocks(eventId) {
      const state = venuesByEventId.get(eventId);
      if (!state) return null;
      return expireDueLocksSync(state);
    },

    updateVenueMapForOrg(input) {
      const existing = venuesByEventId.get(input.eventId);
      if (existing && existing.organizationId !== input.organizationId) {
        return {
          ok: false,
          status: 403,
          code: "RBAC_FORBIDDEN",
          message: "No tienes permisos para modificar el mapa de un evento de otra organización.",
        };
      }

      const sectionIds = new Set<string>();
      for (const sec of input.sections) {
        if (sectionIds.has(sec.id)) {
          return {
            ok: false,
            status: 400,
            code: "VALIDATION_ERROR",
            message: `Sección duplicada "${sec.id}" en el plano.`,
          };
        }
        if (sec.bounds.x + sec.bounds.width > input.width || sec.bounds.y + sec.bounds.height > input.height) {
          return {
            ok: false,
            status: 400,
            code: "VALIDATION_ERROR",
            message: `Los límites de la sección "${sec.name}" exceden las dimensiones del venue.`,
          };
        }
        sectionIds.add(sec.id);
      }

      const seenSeatIds = new Set<string>();
      const seenSeatLabels = new Set<string>();

      for (const seat of input.seats) {
        if (!sectionIds.has(seat.sectionId)) {
          return {
            ok: false,
            status: 400,
            code: "VALIDATION_ERROR",
            message: `El asiento "${seat.label}" referencia una sección inexistente ("${seat.sectionId}").`,
          };
        }
        if (seat.x > input.width || seat.y > input.height) {
          return {
            ok: false,
            status: 400,
            code: "VALIDATION_ERROR",
            message: `Las coordenadas (${seat.x}, ${seat.y}) del asiento "${seat.label}" exceden el plano.`,
          };
        }
        if (seenSeatIds.has(seat.id)) {
          return {
            ok: false,
            status: 400,
            code: "DUPLICATE_SEAT_ID",
            message: `ID de asiento duplicado: ${seat.id}.`,
          };
        }
        const normalizedLabel = seat.label.trim().toUpperCase();
        if (seenSeatLabels.has(normalizedLabel)) {
          return {
            ok: false,
            status: 400,
            code: "DUPLICATE_SEAT_LABEL",
            message: `Etiqueta de asiento duplicada: "${seat.label}".`,
          };
        }
        seenSeatIds.add(seat.id);
        seenSeatLabels.add(normalizedLabel);
      }

      // Proteger asientos ya vendidos contra eliminación accidental
      const preservedSoldIds = new Set<string>();
      if (existing) {
        for (const prevSeat of existing.seats) {
          if (prevSeat.status === "sold") {
            if (!seenSeatIds.has(prevSeat.id)) {
              return {
                ok: false,
                status: 409,
                code: "SEATS_ALREADY_SOLD",
                message: `No se puede eliminar el asiento ya vendido ${prevSeat.label}.`,
                details: { soldSeatId: prevSeat.id, soldSeatLabel: prevSeat.label },
              };
            }
            preservedSoldIds.add(prevSeat.id);
          }
        }
      }

      const nextSeq = (existing?.seq ?? 0) + 1;
      const mergedSeats: VenueSeatInput[] = input.seats.map((seat) => ({
        ...seat,
        status: preservedSoldIds.has(seat.id) ? "sold" : seat.status ?? "available",
      }));

      const nextState = buildVenueState({
        eventId: input.eventId,
        organizationId: input.organizationId,
        venueName: input.venueName,
        stageLabel: input.stageLabel,
        width: input.width,
        height: input.height,
        sections: input.sections,
        seats: mergedSeats,
        initialSeq: nextSeq,
      });

      venuesByEventId.set(input.eventId, nextState);
      return { ok: true, seatMap: toSeatMapDto(nextState) };
    },
  };
}

export interface CreateSeatLocksRoutesOptions {
  readonly authService: AuthService;
  readonly store?: SeatLocksStore | undefined;
  readonly now?: (() => number) | undefined;
  readonly onSeatDeltaBroadcast?: ((event: SeatDeltaBroadcastEvent) => void | Promise<void>) | undefined;
  readonly resolveEventOrgId?: ((eventId: string) => string | null) | undefined;
}

function resolveRequestId(c: Context<AuthAppEnv>): string {
  const existing = c.get("requestId");
  if (existing) return existing;
  const fresh = generateUuidV7();
  c.set("requestId", fresh);
  return fresh;
}

function seatErrorResponse(
  c: Context<AuthAppEnv>,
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

async function dispatchSeatDeltaBroadcast(
  event: SeatDeltaBroadcastEvent,
  options: CreateSeatLocksRoutesOptions,
  env: Env | undefined,
): Promise<void> {
  if (options.onSeatDeltaBroadcast) {
    await options.onSeatDeltaBroadcast(event);
  }

  // Si existe Service Binding REALTIME en Cloudflare Workers, difundir al shard 0..N-1 en best-effort
  if (!env) return;
  const realtimeCandidate: unknown = Reflect.get(env, "REALTIME");
  if (!realtimeCandidate || typeof realtimeCandidate !== "object") return;
  const broadcastFn: unknown = Reflect.get(realtimeCandidate, "broadcastToShard");
  if (typeof broadcastFn !== "function") return;

  const shardCountRaw: unknown = Reflect.get(env, "DEFAULT_FANOUT_SHARDS");
  const shardCount =
    typeof shardCountRaw === "string" ? Math.max(1, Number.parseInt(shardCountRaw, 10) || 1) : 1;

  for (let shardIdx = 0; shardIdx < shardCount; shardIdx += 1) {
    try {
      await (
        broadcastFn as (
          eventId: string,
          shardIndex: number,
          frame: SeatDeltaFrame,
        ) => Promise<{ readonly delivered: number }>
      ).call(realtimeCandidate, event.eventId, shardIdx, event.frame);
    } catch {
      // Best-effort fan-out: nunca revertir un lock válido si un shard no tiene clientes activos
    }
  }
}

/**
 * Router Hono de F2-001 listo para montarse bajo `/api/v1` en `apps/api-core/src/index.ts`:
 * - `GET /api/v1/events/:eventId/seat-map`
 * - `POST /api/v1/events/:eventId/seats/lock`
 * - `DELETE /api/v1/events/:eventId/seats/lock/:seatId`
 * - `PUT /api/v1/studio/orgs/:orgId/events/:eventId/venue-map`
 */
export function createSeatLocksRoutes(options: CreateSeatLocksRoutesOptions): Hono<AuthAppEnv> {
  const router = new Hono<AuthAppEnv>();
  const nowFn = options.now ?? (() => Date.now());
  const store = options.store ?? createSeatLocksStore({ now: nowFn });

  // 1. GET /events/:eventId/seat-map
  router.get("/events/:eventId/seat-map", async (c) => {
    const requestId = resolveRequestId(c);
    const eventId = c.req.param("eventId")?.trim() ?? "";
    if (!isValidUuid(eventId)) {
      return seatErrorResponse(c, 400, "VALIDATION_ERROR", "Identificador eventId inválido.", false);
    }

    const expiredBroadcast = store.expireDueLocks(eventId);
    if (expiredBroadcast) {
      await dispatchSeatDeltaBroadcast(expiredBroadcast, options, c.env);
    }

    const seatMap = store.getSeatMap(eventId);
    if (!seatMap) {
      return seatErrorResponse(
        c,
        404,
        "EVENT_NOT_FOUND",
        "No existe un plano de asientos configurado para este evento.",
        false,
      );
    }

    c.header("X-Request-Id", requestId);
    c.header("Cache-Control", "no-store");
    return c.json(seatMap, 200);
  });

  // 2. POST /events/:eventId/seats/lock
  router.post("/events/:eventId/seats/lock", async (c) => {
    const requestId = resolveRequestId(c);
    const eventId = c.req.param("eventId")?.trim() ?? "";
    if (!isValidUuid(eventId)) {
      return seatErrorResponse(c, 400, "VALIDATION_ERROR", "Identificador eventId inválido.", false);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return seatErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
    }

    const parsed = parseSeatLockBody(rawBody);
    if (!parsed.ok) {
      return seatErrorResponse(c, 400, "VALIDATION_ERROR", parsed.message, false);
    }

    const headerSessionId = c.req.header("X-Session-Id")?.trim();
    if (headerSessionId && !SESSION_ID_RE.test(headerSessionId)) {
      return seatErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Encabezado X-Session-Id inválido.",
        false,
      );
    }

    const sessionId =
      headerSessionId ?? parsed.sessionId ?? `sess_${randomBase64Url(18)}`;

    // Mutación 100% síncrona y atómica (0 doble asignación ante Promise.all)
    const result = store.lockSeatsAtomic({
      eventId,
      seatIdentifiers: parsed.seatIds,
      sessionId,
    });

    if (!result.ok) {
      return seatErrorResponse(c, result.status, result.code, result.message, false, result.details);
    }

    await dispatchSeatDeltaBroadcast(result.broadcast, options, c.env);

    c.header("X-Request-Id", requestId);
    c.header("Cache-Control", "private, no-store");
    return c.json(result.lock, 201);
  });

  // 3. DELETE /events/:eventId/seats/lock/:seatId
  router.delete("/events/:eventId/seats/lock/:seatId", async (c) => {
    const requestId = resolveRequestId(c);
    const eventId = c.req.param("eventId")?.trim() ?? "";
    const seatParam = c.req.param("seatId")?.trim() ?? "";

    if (!isValidUuid(eventId) || seatParam.length === 0 || seatParam.length > 64) {
      return seatErrorResponse(
        c,
        400,
        "VALIDATION_ERROR",
        "Parámetros eventId o seatId inválidos.",
        false,
      );
    }

    const providedLockToken = c.req.header("X-Lock-Token")?.trim() ?? "";
    const providedSessionId = c.req.header("X-Session-Id")?.trim() ?? "";

    // Fail-closed anti-IDOR: exigir X-Lock-Token válido ANTES de revelar si el asiento tiene bloqueo
    if (!providedLockToken || !LOCK_TOKEN_RE.test(providedLockToken)) {
      return seatErrorResponse(
        c,
        403,
        "SEAT_LOCK_FORBIDDEN",
        "Se requiere X-Lock-Token válido para liberar este asiento.",
        false,
      );
    }
    if (providedSessionId && !SESSION_ID_RE.test(providedSessionId)) {
      return seatErrorResponse(
        c,
        403,
        "SEAT_LOCK_FORBIDDEN",
        "Identificador de sesión inválido para liberar el asiento.",
        false,
      );
    }

    const inspected = store.inspectSeatLockForRelease(eventId, seatParam);
    if (inspected.kind === "event_not_found") {
      return seatErrorResponse(
        c,
        404,
        "EVENT_NOT_FOUND",
        "Evento no encontrado para el plano de asientos.",
        false,
      );
    }
    if (inspected.kind === "seat_not_found") {
      return seatErrorResponse(c, 404, "SEAT_NOT_FOUND", "Asiento no encontrado.", false);
    }
    if (inspected.kind === "not_locked") {
      return seatErrorResponse(
        c,
        404,
        "SEAT_LOCK_NOT_FOUND",
        "El asiento no tiene un bloqueo activo.",
        false,
      );
    }

    // Verificación en tiempo constante anti-IDOR:
    // Exige X-Lock-Token coincidente (y si también viene X-Session-Id, ambos deben coincidir).
    const tokenProvided = providedLockToken.length > 0;
    const tokenOk = tokenProvided
      ? await timingSafeEqualString(providedLockToken, inspected.lock.lockToken)
      : false;
    const sessionOk =
      providedSessionId.length > 0
        ? await timingSafeEqualString(providedSessionId, inspected.lock.sessionId)
        : true;

    if (!tokenOk || !sessionOk) {
      return seatErrorResponse(
        c,
        403,
        "SEAT_LOCK_FORBIDDEN",
        "No tienes permiso para liberar el bloqueo de este asiento.",
        false,
      );
    }

    const releaseOutcome = store.releaseSeatAfterAuthSync({
      eventId,
      seatId: inspected.seat.id,
      expectedSeatLockId: inspected.lock.seatLockId,
    });

    if (releaseOutcome.broadcast) {
      await dispatchSeatDeltaBroadcast(releaseOutcome.broadcast, options, c.env);
    }

    c.header("X-Request-Id", requestId);
    c.header("Cache-Control", "private, no-store");
    return c.json(
      {
        released: releaseOutcome.released,
        seatId: inspected.seat.id,
        seatLabel: inspected.seat.label,
        status: "available" as const,
        seq: releaseOutcome.seq,
      },
      200,
    );
  });

  // 4. PUT /studio/orgs/:orgId/events/:eventId/venue-map (RBAC events:write + CSRF + cross-org 403)
  router.put(
    "/studio/orgs/:orgId/events/:eventId/venue-map",
    requireOrgPermission(options.authService, { permission: "events:write" }),
    async (c) => {
      const requestId = resolveRequestId(c);
      const orgId = c.req.param("orgId")?.trim() ?? "";
      const eventId = c.req.param("eventId")?.trim() ?? "";

      if (!isValidUuid(eventId)) {
        return seatErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Identificador eventId inválido.",
          false,
        );
      }

      // Verificar aislamiento cross-org contra dueño conocido del evento
      const externalOwnerOrgId = options.resolveEventOrgId?.(eventId) ?? null;
      const storeOwnerOrgId = store.getEventOrganizationId(eventId);
      const knownOwnerOrgId = externalOwnerOrgId ?? storeOwnerOrgId;
      if (knownOwnerOrgId && knownOwnerOrgId !== orgId) {
        emitSafeAuditLog({
          event: "seat_map.cross_org_denied",
          outcome: "deny",
          code: "RBAC_FORBIDDEN",
          requestId,
          userId: c.get("authUser")?.id,
          organizationId: orgId,
          timestamp: new Date(nowFn()).toISOString(),
        });
        return seatErrorResponse(
          c,
          403,
          "RBAC_FORBIDDEN",
          "El evento pertenece a otra organización.",
          false,
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return seatErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const parsed = parseVenueMapUpdateBody(rawBody);
      if (!parsed.ok) {
        return seatErrorResponse(c, 400, "VALIDATION_ERROR", parsed.message, false);
      }

      const updated = store.updateVenueMapForOrg({
        organizationId: orgId,
        eventId,
        venueName: parsed.data.venueName,
        stageLabel: parsed.data.stageLabel,
        width: parsed.data.width,
        height: parsed.data.height,
        sections: parsed.data.sections,
        seats: parsed.data.seats,
      });

      if (!updated.ok) {
        return seatErrorResponse(
          c,
          updated.status,
          updated.code,
          updated.message,
          false,
          updated.details,
        );
      }

      emitSafeAuditLog({
        event: "seat_map.venue_updated",
        outcome: "allow",
        requestId,
        userId: c.get("authUser")?.id,
        organizationId: orgId,
        timestamp: new Date(nowFn()).toISOString(),
      });

      c.header("X-Request-Id", requestId);
      c.header("Cache-Control", "private, no-store");
      return c.json(updated.seatMap, 200);
    },
  );

  return router;
}
