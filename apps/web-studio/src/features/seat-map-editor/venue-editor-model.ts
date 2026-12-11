/**
 * F2-001 — Modelo puro del Editor Visual de Venues en Promoter Studio (`0ms`, `Cents` enteros).
 * - Genera secciones, filas, asientos numerados y mesas VIP en lote con coordenadas `(x, y)` deterministas.
 * - Asigna precios en centavos enteros (`Cents`, cero aritmética flotante) y valida geometría,
 *   unicidad de IDs/etiquetas y cumplimiento estricto de paleta Brand v2.2.0 (cero `#837dff`).
 * - Exporta el contrato JSON exacto consumido por `PUT /api/v1/studio/orgs/:orgId/events/:eventId/venue-map`.
 */

import type { SeatRowData, SelectOption } from "@eventos/ui";

export type VenueEditorSectionKind = "seated" | "table";

interface VenueEditorBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface VenueEditorSection {
  readonly id: string;
  readonly name: string;
  readonly kind: VenueEditorSectionKind;
  readonly tierId: string;
  readonly priceCents: number;
  readonly color: string;
  readonly rowPrefix: string;
  readonly rowsCount: number;
  readonly seatsPerRow: number;
  readonly bounds: VenueEditorBounds;
}

export interface VenueEditorSeat {
  readonly id: string;
  readonly label: string;
  readonly sectionId: string;
  readonly row: string;
  readonly number: number;
  readonly x: number;
  readonly y: number;
  readonly tierId: string;
  readonly priceCents: number;
  readonly status: "available";
}

export interface VenueMapDraft {
  readonly eventId: string;
  readonly venueName: string;
  readonly stageLabel: string;
  readonly width: number;
  readonly height: number;
  readonly sections: readonly VenueEditorSection[];
  readonly seats: readonly VenueEditorSeat[];
}

export interface VenueMapExportPayload {
  readonly venueName: string;
  readonly stageLabel: string;
  readonly width: number;
  readonly height: number;
  readonly sections: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly kind: VenueEditorSectionKind;
    readonly tierId: string;
    readonly priceCents: number;
    readonly color: string;
    readonly bounds: VenueEditorBounds;
  }>;
  readonly seats: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly sectionId: string;
    readonly row: string;
    readonly number: number;
    readonly x: number;
    readonly y: number;
    readonly tierId: string;
    readonly priceCents: number;
  }>;
}

export interface VenueMapValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly totalSeats: number;
  readonly totalSections: number;
  readonly potentialGrossCents: number;
}

export interface AddVenueSectionInput {
  readonly name: string;
  readonly kind: VenueEditorSectionKind;
  readonly priceCents: number;
  readonly color: string;
  readonly rowPrefix: string;
  readonly rowsCount: number;
  readonly seatsPerRow: number;
}

const FORBIDDEN_BRAND_HEX = ["#", "837", "dff"].join("");
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const VENUE_SECTION_KIND_OPTIONS: readonly SelectOption[] = [
  { value: "seated", label: "Asientos numerados (filas)" },
  { value: "table", label: "Mesas VIP numeradas" },
];

export const VENUE_COLOR_OPTIONS: readonly SelectOption[] = [
  { value: "#00C853", label: "Signal Green (#00C853)" },
  { value: "#0284C7", label: "Cian Escenario (#0284C7)" },
  { value: "#D97706", label: "Ámbar VIP (#D97706)" },
  { value: "#DC2626", label: "Coral Platea (#DC2626)" },
  { value: "#52525B", label: "Grafito General (#52525B)" },
];

function deterministicVenueUuid(groupHex: string, index: number): string {
  const safeIdx = Math.max(1, Math.min(0xffff, index));
  const tail = safeIdx.toString(16).padStart(4, "0");
  return `019b04a2-8c1e-7a21-b410-${groupHex}${tail}`;
}

function slugSectionId(rawName: string, index: number): string {
  const base = rawName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `sec-${base || "zona"}-${index}`;
}

function computeRowCode(prefix: string, rowOffset: number, kind: VenueEditorSectionKind): string {
  const cleanPrefix = prefix.trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
  if (kind === "table") {
    return cleanPrefix ? `${cleanPrefix}${rowOffset + 1}` : `M${rowOffset + 1}`;
  }
  if (cleanPrefix.length === 1 && /^[A-Z]$/.test(cleanPrefix)) {
    const startCode = cleanPrefix.charCodeAt(0) - 65;
    const idx = startCode + rowOffset;
    if (idx < 26) {
      return String.fromCharCode(65 + idx);
    }
    const lead = String.fromCharCode(65 + Math.floor(idx / 26) - 1);
    const trail = String.fromCharCode(65 + (idx % 26));
    return `${lead}${trail}`;
  }
  const suffix = String.fromCharCode(65 + (rowOffset % 26));
  return cleanPrefix ? `${cleanPrefix}${suffix}` : suffix;
}

/**
 * Genera en lote los asientos o mesas de una sección dentro de sus límites `(bounds)`.
 */
function generateSectionSeats(
  section: VenueEditorSection,
  seatUuidStartIndex: number,
): readonly VenueEditorSeat[] {
  const seats: VenueEditorSeat[] = [];
  const padX = 28;
  const padTop = 58;
  const padBottom = 24;
  const innerW = Math.max(40, section.bounds.width - padX * 2);
  const innerH = Math.max(40, section.bounds.height - padTop - padBottom);
  const stepX = section.seatsPerRow > 1 ? innerW / (section.seatsPerRow - 1) : 0;
  const stepY = section.rowsCount > 1 ? innerH / (section.rowsCount - 1) : 0;

  let seq = seatUuidStartIndex;
  for (let r = 0; r < section.rowsCount; r += 1) {
    const rowCode = computeRowCode(section.rowPrefix, r, section.kind);
    const y = Math.round(
      section.rowsCount === 1
        ? section.bounds.y + padTop + innerH / 2
        : section.bounds.y + padTop + r * stepY,
    );
    for (let s = 1; s <= section.seatsPerRow; s += 1) {
      const x = Math.round(
        section.seatsPerRow === 1
          ? section.bounds.x + section.bounds.width / 2
          : section.bounds.x + padX + (s - 1) * stepX,
      );
      seats.push({
        id: deterministicVenueUuid("9f4a3000", seq),
        label: `${rowCode}-${s}`,
        sectionId: section.id,
        row: rowCode,
        number: s,
        x,
        y,
        tierId: section.tierId,
        priceCents: section.priceCents,
        status: "available",
      });
      seq += 1;
    }
  }
  return seats;
}

function rebuildDraftSeats(
  sections: readonly VenueEditorSection[],
): readonly VenueEditorSeat[] {
  const all: VenueEditorSeat[] = [];
  let seq = 1;
  for (const sec of sections) {
    const generated = generateSectionSeats(sec, seq);
    all.push(...generated);
    seq += generated.length;
  }
  return all;
}

export function createInitialVenueDraft(): VenueMapDraft {
  const sections: readonly VenueEditorSection[] = [
    {
      id: "sec-platea-vip",
      name: "Platea VIP",
      kind: "seated",
      tierId: "019b04a2-8c1e-7a21-b410-9f4a20261200",
      priceCents: 185_000,
      color: "#00C853",
      rowPrefix: "A",
      rowsCount: 3,
      seatsPerRow: 12,
      bounds: { x: 100, y: 140, width: 800, height: 180 },
    },
    {
      id: "sec-preferente",
      name: "Jardín Preferente",
      kind: "seated",
      tierId: "019b04a2-8c1e-7a21-b410-9f4a20261100",
      priceCents: 95_000,
      color: "#0284C7",
      rowPrefix: "E",
      rowsCount: 4,
      seatsPerRow: 14,
      bounds: { x: 80, y: 350, width: 840, height: 220 },
    },
    {
      id: "sec-mesas-vinedo",
      name: "Mesas Viñedo (6 pax)",
      kind: "table",
      tierId: "019b04a2-8c1e-7a21-b410-9f4a20261200",
      priceCents: 1_000_000,
      color: "#D97706",
      rowPrefix: "M",
      rowsCount: 1,
      seatsPerRow: 6,
      bounds: { x: 140, y: 600, width: 720, height: 120 },
    },
  ];

  return {
    eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
    venueName: "Vinícola El Marqués",
    stageLabel: "ESCENARIO PRINCIPAL",
    width: 1000,
    height: 960,
    sections,
    seats: rebuildDraftSeats(sections),
  };
}

export function addVenueSection(
  draft: VenueMapDraft,
  input: AddVenueSectionInput,
):
  | { readonly ok: true; readonly draft: VenueMapDraft; readonly section: VenueEditorSection }
  | { readonly ok: false; readonly error: string } {
  const name = input.name.trim();
  if (name.length < 2 || name.length > 80) {
    return { ok: false, error: "El nombre de la sección debe tener entre 2 y 80 caracteres." };
  }
  if (!Number.isSafeInteger(input.priceCents) || input.priceCents < 0) {
    return { ok: false, error: "El precio debe ser un entero no negativo en centavos MXN." };
  }
  if (!HEX_COLOR_RE.test(input.color) || input.color.toLowerCase() === FORBIDDEN_BRAND_HEX) {
    return { ok: false, error: "Color de sección inválido o no permitido por la marca eventos.now." };
  }
  if (!Number.isSafeInteger(input.rowsCount) || input.rowsCount < 1 || input.rowsCount > 40) {
    return { ok: false, error: "El número de filas debe estar entre 1 y 40." };
  }
  if (!Number.isSafeInteger(input.seatsPerRow) || input.seatsPerRow < 1 || input.seatsPerRow > 60) {
    return { ok: false, error: "Los asientos o mesas por fila deben estar entre 1 y 60." };
  }

  const nextIdx = draft.sections.length + 1;
  const sectionId = slugSectionId(name, nextIdx);
  const tierId = deterministicVenueUuid("9f4a2900", nextIdx);

  // Ubicar automáticamente la nueva sección debajo de la última existente
  const lowestBottom = draft.sections.reduce(
    (maxY, sec) => Math.max(maxY, sec.bounds.y + sec.bounds.height),
    110,
  );
  const heightNeeded = Math.max(110, Math.min(340, input.rowsCount * 42 + 56));
  const yStart = lowestBottom + 32;
  const requiredVenueHeight = Math.max(draft.height, yStart + heightNeeded + 80);

  const newSection: VenueEditorSection = {
    id: sectionId,
    name,
    kind: input.kind,
    tierId,
    priceCents: input.priceCents,
    color: input.color,
    rowPrefix: input.rowPrefix.trim().toUpperCase() || `Z${nextIdx}`,
    rowsCount: input.rowsCount,
    seatsPerRow: input.seatsPerRow,
    bounds: {
      x: 90,
      y: yStart,
      width: Math.max(300, draft.width - 180),
      height: heightNeeded,
    },
  };

  // Verificar que los nuevos labels no colisionen con los existentes
  const existingLabels = new Set(draft.seats.map((s) => s.label.toUpperCase()));
  const candidateSeats = generateSectionSeats(newSection, draft.seats.length + 1);
  for (const s of candidateSeats) {
    if (existingLabels.has(s.label.toUpperCase())) {
      return {
        ok: false,
        error: `La etiqueta "${s.label}" ya existe en otra sección. Cambia el prefijo de fila (ej. "P", "G", "V").`,
      };
    }
  }

  const nextSections = [...draft.sections, newSection];
  const nextDraft: VenueMapDraft = {
    ...draft,
    height: Math.min(20_000, requiredVenueHeight),
    sections: nextSections,
    seats: rebuildDraftSeats(nextSections),
  };

  return { ok: true, draft: nextDraft, section: newSection };
}

export function updateVenueSectionPrice(
  draft: VenueMapDraft,
  sectionId: string,
  priceCents: number,
):
  | { readonly ok: true; readonly draft: VenueMapDraft }
  | { readonly ok: false; readonly error: string } {
  if (!Number.isSafeInteger(priceCents) || priceCents < 0) {
    return { ok: false, error: "El precio debe ser un entero válido en centavos MXN (>= $0.00)." };
  }
  const found = draft.sections.some((sec) => sec.id === sectionId);
  if (!found) {
    return { ok: false, error: "Sección no encontrada en el plano." };
  }

  const nextSections = draft.sections.map((sec) =>
    sec.id === sectionId ? { ...sec, priceCents } : sec,
  );
  const nextSeats = draft.seats.map((seat) =>
    seat.sectionId === sectionId ? { ...seat, priceCents } : seat,
  );
  return {
    ok: true,
    draft: {
      ...draft,
      sections: nextSections,
      seats: nextSeats,
    },
  };
}

export function removeVenueSection(draft: VenueMapDraft, sectionId: string): VenueMapDraft {
  const nextSections = draft.sections.filter((sec) => sec.id !== sectionId);
  return {
    ...draft,
    sections: nextSections,
    seats: rebuildDraftSeats(nextSections),
  };
}

export function validateVenueMapDraft(draft: VenueMapDraft): VenueMapValidationResult {
  const errors: string[] = [];

  if (draft.venueName.trim().length < 2 || draft.venueName.trim().length > 120) {
    errors.push("El nombre del venue debe tener entre 2 y 120 caracteres.");
  }
  if (!Number.isSafeInteger(draft.width) || draft.width < 200 || draft.width > 20_000) {
    errors.push("El ancho del plano debe ser un entero entre 200 y 20,000 px.");
  }
  if (!Number.isSafeInteger(draft.height) || draft.height < 200 || draft.height > 20_000) {
    errors.push("La altura del plano debe ser un entero entre 200 y 20,000 px.");
  }
  if (draft.sections.length === 0) {
    errors.push("Agrega al menos una sección al plano.");
  }
  if (draft.seats.length === 0) {
    errors.push("El plano debe contener al menos una localidad generada.");
  }

  const sectionIds = new Set<string>();
  for (const sec of draft.sections) {
    if (sectionIds.has(sec.id)) {
      errors.push(`ID de sección duplicado: "${sec.id}".`);
    }
    sectionIds.add(sec.id);

    if (!Number.isSafeInteger(sec.priceCents) || sec.priceCents < 0) {
      errors.push(`Precio inválido en la sección "${sec.name}".`);
    }
    if (!HEX_COLOR_RE.test(sec.color) || sec.color.toLowerCase() === FORBIDDEN_BRAND_HEX) {
      errors.push(`Color inválido o prohibido en la sección "${sec.name}".`);
    }
    if (
      sec.bounds.x < 0 ||
      sec.bounds.y < 0 ||
      sec.bounds.x + sec.bounds.width > draft.width ||
      sec.bounds.y + sec.bounds.height > draft.height
    ) {
      errors.push(`La sección "${sec.name}" sale de los límites del plano (${draft.width}×${draft.height}).`);
    }
  }

  const seenSeatIds = new Set<string>();
  const seenSeatLabels = new Set<string>();
  let potentialGross = 0n;

  for (const seat of draft.seats) {
    if (!UUID_RE.test(seat.id)) {
      errors.push(`El asiento "${seat.label}" tiene un UUID inválido.`);
    }
    if (seenSeatIds.has(seat.id)) {
      errors.push(`ID de asiento duplicado: "${seat.id}".`);
    }
    seenSeatIds.add(seat.id);

    const upper = seat.label.trim().toUpperCase();
    if (seenSeatLabels.has(upper)) {
      errors.push(`Etiqueta de asiento duplicada: "${seat.label}".`);
    }
    seenSeatLabels.add(upper);

    if (!sectionIds.has(seat.sectionId)) {
      errors.push(`El asiento "${seat.label}" apunta a una sección inexistente.`);
    }
    if (!Number.isSafeInteger(seat.priceCents) || seat.priceCents < 0) {
      errors.push(`Precio inválido en el asiento "${seat.label}".`);
    } else {
      potentialGross += BigInt(seat.priceCents);
    }
    if (seat.x < 0 || seat.x > draft.width || seat.y < 0 || seat.y > draft.height) {
      errors.push(`El asiento "${seat.label}" está fuera de las dimensiones del plano.`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    totalSeats: draft.seats.length,
    totalSections: draft.sections.length,
    potentialGrossCents: Number(potentialGross),
  };
}

export function exportVenueMapPayload(draft: VenueMapDraft): VenueMapExportPayload {
  return {
    venueName: draft.venueName.trim(),
    stageLabel: draft.stageLabel.trim() || "ESCENARIO",
    width: draft.width,
    height: draft.height,
    sections: draft.sections.map((sec) => ({
      id: sec.id,
      name: sec.name,
      kind: sec.kind,
      tierId: sec.tierId,
      priceCents: sec.priceCents,
      color: sec.color,
      bounds: sec.bounds,
    })),
    seats: draft.seats.map((seat) => ({
      id: seat.id,
      label: seat.label,
      sectionId: seat.sectionId,
      row: seat.row,
      number: seat.number,
      x: seat.x,
      y: seat.y,
      tierId: seat.tierId,
      priceCents: seat.priceCents,
    })),
  };
}

export function buildEditorSeatGridRows(
  draft: VenueMapDraft,
  sectionId: string,
): readonly SeatRowData[] {
  const byRow = new Map<string, Array<{ id: string; row: string; number: number; status: "available" }>>();
  for (const seat of draft.seats) {
    if (seat.sectionId !== sectionId) continue;
    let bucket = byRow.get(seat.row);
    if (!bucket) {
      if (byRow.size >= 6) continue;
      bucket = [];
      byRow.set(seat.row, bucket);
    }
    if (bucket.length < 16) {
      bucket.push({
        id: seat.label,
        row: seat.row,
        number: seat.number,
        status: "available",
      });
    }
  }

  return Array.from(byRow.entries()).map(([rowLabel, seats]) => ({
    rowLabel,
    seats,
  }));
}
