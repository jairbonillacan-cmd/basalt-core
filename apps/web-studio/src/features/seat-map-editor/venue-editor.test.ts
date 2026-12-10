/**
 * F2-001 — Pruebas unitarias del Editor Visual de Venues de Promoter Studio (`venue-editor-model.ts`):
 * - Generación en lote de filas/asientos y mesas VIP con coordenadas `(x, y)` y UUIDs únicos
 * - Actualización de precios en centavos enteros (`Cents`) y cálculo de aforo potencial sin float
 * - Validación estricta (duplicados, coordenadas fuera de rango, color prohibido `#837dff`)
 * - Exportación JSON compatible 1:1 con `PUT /api/v1/studio/orgs/:orgId/events/:eventId/venue-map`
 */

import { describe, expect, it } from "vitest";
import {
  addVenueSection,
  buildEditorSeatGridRows,
  createInitialVenueDraft,
  exportVenueMapPayload,
  removeVenueSection,
  updateVenueSectionPrice,
  validateVenueMapDraft,
} from "./venue-editor-model";

const FORBIDDEN_PURPLE = ["#", "837", "dff"].join("");

describe("F2-001 web-studio venue-editor-model: batch generation, Cents pricing & JSON validation", () => {
  it("initializes Solaris venue draft validly and generates batch rows/seats and VIP tables with unique labels", () => {
    const initial = createInitialVenueDraft();
    const initialCheck = validateVenueMapDraft(initial);
    expect(initialCheck.valid).toBe(true);
    expect(initialCheck.errors).toEqual([]);
    expect(initialCheck.totalSections).toBe(3);
    expect(initialCheck.totalSeats).toBe(3 * 12 + 4 * 14 + 6); // 98 localidades

    // Agregar sección de Palcos VIP en lote (2 filas × 5 mesas = 10 mesas a $12,500.00 MXN)
    const added = addVenueSection(initial, {
      name: "Palco Terraza Norte",
      kind: "table",
      priceCents: 1_250_000,
      color: "#00C853",
      rowPrefix: "P",
      rowsCount: 2,
      seatsPerRow: 5,
    });

    expect(added.ok).toBe(true);
    if (!added.ok) return;

    expect(added.draft.sections).toHaveLength(4);
    expect(added.draft.seats).toHaveLength(108);
    const palcoSeats = added.draft.seats.filter((s) => s.sectionId === added.section.id);
    expect(palcoSeats).toHaveLength(10);
    expect(palcoSeats[0]?.label).toBe("P1-1");
    expect(palcoSeats[9]?.label).toBe("P2-5");
    expect(palcoSeats.every((s) => s.priceCents === 1_250_000)).toBe(true);

    const afterAddCheck = validateVenueMapDraft(added.draft);
    expect(afterAddCheck.valid).toBe(true);
    expect(afterAddCheck.totalSeats).toBe(108);

    // Proyección ARIA para <SeatGrid>
    const gridRows = buildEditorSeatGridRows(added.draft, added.section.id);
    expect(gridRows).toHaveLength(2);
    expect(gridRows[0]?.rowLabel).toBe("P1");
    expect(gridRows[0]?.seats).toHaveLength(5);
  });

  it("updates section Cents pricing atomically, removes sections cleanly, and exports PUT /venue-map JSON", () => {
    const initial = createInitialVenueDraft();
    const vipSection = initial.sections[0]!;

    // Rechaza flotantes en precio
    const floatErr = updateVenueSectionPrice(initial, vipSection.id, 1850.5);
    expect(floatErr.ok).toBe(false);

    // Actualiza precio entero exacto
    const priced = updateVenueSectionPrice(initial, vipSection.id, 210_000);
    expect(priced.ok).toBe(true);
    if (!priced.ok) return;

    const vipSeats = priced.draft.seats.filter((s) => s.sectionId === vipSection.id);
    expect(vipSeats.every((s) => s.priceCents === 210_000)).toBe(true);

    const payload = exportVenueMapPayload(priced.draft);
    expect(payload.venueName).toBe("Vinícola El Marqués");
    expect(payload.sections).toHaveLength(3);
    expect(payload.seats).toHaveLength(98);
    expect(payload.sections[0]?.priceCents).toBe(210_000);

    // Eliminar última sección reduce correctamente localidades y mantiene plano válido
    const trimmed = removeVenueSection(priced.draft, initial.sections[2]!.id);
    expect(trimmed.sections).toHaveLength(2);
    expect(trimmed.seats).toHaveLength(92);
    expect(validateVenueMapDraft(trimmed).valid).toBe(true);
  });

  it("rejects duplicate labels, forbidden brand purple color, and out-of-bounds seat geometry", () => {
    const initial = createInitialVenueDraft();

    // Rechaza color prohibido al crear sección
    const badColor = addVenueSection(initial, {
      name: "Zona Inválida",
      kind: "seated",
      priceCents: 50_000,
      color: FORBIDDEN_PURPLE,
      rowPrefix: "Z",
      rowsCount: 2,
      seatsPerRow: 5,
    });
    expect(badColor.ok).toBe(false);

    // Rechaza colisión de prefijo de fila existente ("A")
    const dupPrefix = addVenueSection(initial, {
      name: "Duplicada A",
      kind: "seated",
      priceCents: 50_000,
      color: "#0284C7",
      rowPrefix: "A",
      rowsCount: 1,
      seatsPerRow: 4,
    });
    expect(dupPrefix.ok).toBe(false);

    // Validador detecta asiento fuera de límites y etiqueta duplicada en un borrador corrupto
    const corrupted = {
      ...initial,
      seats: [
        initial.seats[0]!,
        { ...initial.seats[1]!, label: initial.seats[0]!.label, x: initial.width + 50 },
      ],
    };
    const check = validateVenueMapDraft(corrupted);
    expect(check.valid).toBe(false);
    expect(check.errors.some((e) => e.includes("duplicada"))).toBe(true);
    expect(check.errors.some((e) => e.includes("fuera de las dimensiones"))).toBe(true);
  });
});
