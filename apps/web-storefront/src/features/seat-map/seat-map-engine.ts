/**
 * F2-001 — Motor Interactivo de Mapas de Asientos (WebGL2 Instanced + Canvas 2D LOD Fallback).
 * Diseñado sin dependencias npm pesadas para 20,000+ asientos a >= 55 FPS (< 18.18 ms/frame):
 * - Almacenamiento plano Struct-of-Arrays (Float32Array / Uint8Array / Uint16Array) + índice
 *   espacial CSR uniforme (`SpatialGridIndex`) con culling O(visible) y cero allocs por frame.
 * - Level-of-Detail (LOD) en 3 niveles:
 *     LOD 0 (zoom < 1.15): polígonos/bloques agregados por sección con disponibilidad y precio.
 *     LOD 1 (1.15 <= zoom < 2.1): bandas agregadas por fila con tasa de ocupación.
 *     LOD 2 (zoom >= 2.1): asientos individuales visibles (culling espacial + batching por estado).
 * - Reconciliación WebSocket en O(changes) alineada 1:1 con `FanOutShardDO` (`seat_delta`, `seq`).
 * - Cero `Math.random()`, cero `any`, cero color prohibido `#837dff` (Brand v2.2.0 OLED + Alabastro).
 */

import type { SeatRowData, SeatStatus } from "@eventos/ui";

export type SeatRenderStatus = "available" | "held" | "sold" | "selected";
export type SeatMapLodLevel = 0 | 1 | 2;

const STATUS_CODE_AVAILABLE = 0;
const STATUS_CODE_HELD = 1;
const STATUS_CODE_SOLD = 2;
const STATUS_CODE_SELECTED = 3;

export interface SeatMapSectionBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface SeatMapSection {
  readonly id: string;
  readonly name: string;
  readonly kind: "seated" | "table" | "general";
  readonly tierId: string;
  readonly priceCents: number;
  readonly color: string;
  readonly bounds: SeatMapSectionBounds;
  capacity: number;
  availableCount: number;
  heldCount: number;
  soldCount: number;
  selectedCount: number;
}

export interface SeatMapSeat {
  readonly id: string;
  readonly label: string;
  readonly sectionId: string;
  readonly row: string;
  readonly number: string | number;
  readonly x: number;
  readonly y: number;
  readonly tierId: string;
  readonly priceCents: number;
  readonly status: SeatRenderStatus;
}

interface RowAggregateBand {
  readonly sectionIndex: number;
  readonly rowLabel: string;
  readonly minX: number;
  readonly maxX: number;
  readonly y: number;
  readonly seatStartIndex: number;
  readonly seatCount: number;
  readonly color: string;
}

interface SpatialGridIndex {
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  readonly cellOffsets: Int32Array;
  readonly cellSeatIndices: Int32Array;
}

export interface SeatMapScene {
  readonly eventId: string;
  readonly venueName: string;
  readonly stageLabel: string;
  readonly width: number;
  readonly height: number;
  readonly seatRadius: number;
  seq: number;
  readonly sections: readonly SeatMapSection[];
  readonly seats: readonly SeatMapSeat[];
  readonly seatX: Float32Array;
  readonly seatY: Float32Array;
  readonly seatStatusCode: Uint8Array;
  readonly seatSectionIdx: Uint16Array;
  readonly seatIdToIndex: ReadonlyMap<string, number>;
  readonly seatLabelToIndex: ReadonlyMap<string, number>;
  readonly sectionIdToIndex: ReadonlyMap<string, number>;
  readonly rowBands: readonly RowAggregateBand[];
  readonly spatialGrid: SpatialGridIndex;
}

export interface SeatMapCamera {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly zoom: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

export interface SeatMapRenderStats {
  readonly lod: SeatMapLodLevel;
  readonly renderedCount: number;
  readonly culledCount: number;
  readonly totalSeats: number;
  readonly frameMs: number;
  readonly fpsEstimate: number;
  readonly backend: "webgl2" | "canvas2d";
}

export interface SeatMapBenchmarkReport {
  readonly frames: number;
  readonly totalSeats: number;
  readonly avgFrameMs: number;
  readonly maxFrameMs: number;
  readonly fps: number;
  readonly passed55Fps: boolean;
  readonly lastLod: SeatMapLodLevel;
  readonly lastCulledCount: number;
  readonly lastRenderedCount: number;
}

export type SeatDeltaWireFrame =
  | {
      readonly t: "hello";
      readonly shard: number;
      readonly seq: number;
      readonly serverTimeMs: number;
    }
  | {
      readonly t: "seat_delta";
      readonly seq: number;
      readonly changes: ReadonlyArray<readonly [string, "a" | "h" | "s" | "b"]>;
    }
  | {
      readonly t: "resync_required";
      readonly seq: number;
    }
  | {
      readonly t: "pong";
      readonly ts: number;
    };

export interface SeatMapDeltaApplyResult {
  readonly applied: boolean;
  readonly resyncRequired: boolean;
  readonly updatedSeatIds: readonly string[];
  readonly seq: number;
}

export interface SeatMapCanvas2DLike {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  globalAlpha: number;
  save(): void;
  restore(): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  arc(x: number, y: number, r: number, startAngle: number, endAngle: number): void;
  fill(): void;
  stroke(): void;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
}

export interface WebGL2SeatRenderer {
  readonly backend: "webgl2";
  render(
    scene: SeatMapScene,
    camera: SeatMapCamera,
    theme: "dark" | "light",
    visibleScratch: Int32Array,
  ): SeatMapRenderStats;
  dispose(): void;
}

const SOLARIS_GENERAL_TIER_ID = "019b04a2-8c1e-7a21-b410-9f4a20261100";
const SOLARIS_VIP_TIER_ID = "019b04a2-8c1e-7a21-b410-9f4a20261200";
const MAX_FRAME_BUDGET_55_FPS_MS = 1000 / 55; // 18.1818 ms

function statusToCode(status: SeatRenderStatus): number {
  if (status === "held") return STATUS_CODE_HELD;
  if (status === "sold") return STATUS_CODE_SOLD;
  if (status === "selected") return STATUS_CODE_SELECTED;
  return STATUS_CODE_AVAILABLE;
}

export function codeToSeatStatus(code: number): SeatRenderStatus {
  if (code === STATUS_CODE_HELD) return "held";
  if (code === STATUS_CODE_SOLD) return "sold";
  if (code === STATUS_CODE_SELECTED) return "selected";
  return "available";
}

function deterministicUuid(prefixHex: string, index: number): string {
  const tail = index.toString(16).padStart(4, "0");
  return `019b04a2-8c1e-7a21-b410-${prefixHex}${tail}`;
}

function nowHighResMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

export function resolveLodLevel(zoom: number): SeatMapLodLevel {
  if (zoom < 1.15) return 0;
  if (zoom < 2.1) return 1;
  return 2;
}

function buildSpatialGrid(
  seatX: Float32Array,
  seatY: Float32Array,
  width: number,
  height: number,
  cellSize: number,
): SpatialGridIndex {
  const cols = Math.max(1, Math.ceil(width / cellSize));
  const rows = Math.max(1, Math.ceil(height / cellSize));
  const totalCells = cols * rows;
  const counts = new Int32Array(totalCells);
  const n = seatX.length;

  for (let i = 0; i < n; i += 1) {
    const cx = Math.min(cols - 1, Math.max(0, Math.floor(seatX[i]! / cellSize)));
    const cy = Math.min(rows - 1, Math.max(0, Math.floor(seatY[i]! / cellSize)));
    counts[cy * cols + cx] = (counts[cy * cols + cx] ?? 0) + 1;
  }

  const cellOffsets = new Int32Array(totalCells + 1);
  for (let c = 0; c < totalCells; c += 1) {
    cellOffsets[c + 1] = cellOffsets[c]! + counts[c]!;
  }

  const cursors = cellOffsets.slice(0, totalCells);
  const cellSeatIndices = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    const cx = Math.min(cols - 1, Math.max(0, Math.floor(seatX[i]! / cellSize)));
    const cy = Math.min(rows - 1, Math.max(0, Math.floor(seatY[i]! / cellSize)));
    const cellIdx = cy * cols + cx;
    const pos = cursors[cellIdx]!;
    cellSeatIndices[pos] = i;
    cursors[cellIdx] = pos + 1;
  }

  return { cellSize, cols, rows, cellOffsets, cellSeatIndices };
}

export function buildSeatMapScene(input: {
  readonly eventId: string;
  readonly venueName: string;
  readonly stageLabel: string;
  readonly width: number;
  readonly height: number;
  readonly seq?: number;
  readonly seatRadius?: number;
  readonly sections: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly kind: "seated" | "table" | "general";
    readonly tierId: string;
    readonly priceCents: number;
    readonly color: string;
    readonly bounds: SeatMapSectionBounds;
  }>;
  readonly seats: readonly SeatMapSeat[];
}): SeatMapScene {
  const n = input.seats.length;
  const seatX = new Float32Array(n);
  const seatY = new Float32Array(n);
  const seatStatusCode = new Uint8Array(n);
  const seatSectionIdx = new Uint16Array(n);
  const seatIdToIndex = new Map<string, number>();
  const seatLabelToIndex = new Map<string, number>();
  const sectionIdToIndex = new Map<string, number>();

  const sections: SeatMapSection[] = input.sections.map((sec, idx) => {
    sectionIdToIndex.set(sec.id, idx);
    return {
      ...sec,
      capacity: 0,
      availableCount: 0,
      heldCount: 0,
      soldCount: 0,
      selectedCount: 0,
    };
  });

  const rowMap = new Map<
    string,
    {
      sectionIndex: number;
      rowLabel: string;
      minX: number;
      maxX: number;
      y: number;
      seatStartIndex: number;
      seatCount: number;
      color: string;
    }
  >();

  for (let i = 0; i < n; i += 1) {
    const seat = input.seats[i]!;
    const secIdx = sectionIdToIndex.get(seat.sectionId) ?? 0;
    const sec = sections[secIdx];
    const code = statusToCode(seat.status);

    seatX[i] = seat.x;
    seatY[i] = seat.y;
    seatStatusCode[i] = code;
    seatSectionIdx[i] = secIdx;
    seatIdToIndex.set(seat.id, i);
    seatLabelToIndex.set(seat.label.toUpperCase(), i);

    if (sec) {
      sec.capacity += 1;
      if (code === STATUS_CODE_AVAILABLE) sec.availableCount += 1;
      else if (code === STATUS_CODE_HELD) sec.heldCount += 1;
      else if (code === STATUS_CODE_SOLD) sec.soldCount += 1;
      else sec.selectedCount += 1;
    }

    const rowKey = `${secIdx}:${seat.row}`;
    const existingBand = rowMap.get(rowKey);
    if (!existingBand) {
      rowMap.set(rowKey, {
        sectionIndex: secIdx,
        rowLabel: seat.row,
        minX: seat.x,
        maxX: seat.x,
        y: seat.y,
        seatStartIndex: i,
        seatCount: 1,
        color: sec?.color ?? "#00C853",
      });
    } else {
      if (seat.x < existingBand.minX) existingBand.minX = seat.x;
      if (seat.x > existingBand.maxX) existingBand.maxX = seat.x;
      existingBand.seatCount += 1;
    }
  }

  const cellSize = n >= 5_000 ? 120 : 96;
  const spatialGrid = buildSpatialGrid(seatX, seatY, input.width, input.height, cellSize);

  return {
    eventId: input.eventId,
    venueName: input.venueName,
    stageLabel: input.stageLabel,
    width: input.width,
    height: input.height,
    seatRadius: input.seatRadius ?? (n >= 5_000 ? 5.5 : 13),
    seq: input.seq ?? 0,
    sections,
    seats: input.seats,
    seatX,
    seatY,
    seatStatusCode,
    seatSectionIdx,
    seatIdToIndex,
    seatLabelToIndex,
    sectionIdToIndex,
    rowBands: Array.from(rowMap.values()),
    spatialGrid,
  };
}

/**
 * Genera el plano realista de Vinícola El Marqués (Solaris Sessions) alineado 1:1 con `seat-locks.ts`:
 * Fila A tiene A-1..A-10 vendidos y A-11, A-12, A-13, A-14 disponibles (foco inicial en A-11 -> ArrowRight -> A-12).
 */
export function generateSolarisSeatMap(eventId: string): SeatMapScene {
  const sections = [
    {
      id: "sec-platea-vip",
      name: "Platea VIP",
      kind: "seated" as const,
      tierId: SOLARIS_VIP_TIER_ID,
      priceCents: 185_000,
      color: "#00C853",
      bounds: { x: 110, y: 150, width: 780, height: 220 },
    },
    {
      id: "sec-preferente",
      name: "Jardín Preferente",
      kind: "seated" as const,
      tierId: SOLARIS_GENERAL_TIER_ID,
      priceCents: 95_000,
      color: "#0284C7",
      bounds: { x: 90, y: 400, width: 820, height: 255 },
    },
    {
      id: "sec-mesas-vinedo",
      name: "Mesas Viñedo (6 pax)",
      kind: "table" as const,
      tierId: SOLARIS_VIP_TIER_ID,
      priceCents: 1_000_000,
      color: "#D97706",
      bounds: { x: 130, y: 690, width: 740, height: 150 },
    },
  ];

  const seats: SeatMapSeat[] = [];
  let seqIdx = 1;

  const vipRows = ["A", "B", "C", "D"];
  for (let r = 0; r < vipRows.length; r += 1) {
    const row = vipRows[r]!;
    for (let n = 1; n <= 16; n += 1) {
      const status: SeatRenderStatus =
        row === "A" && n <= 10
          ? "sold"
          : row === "B" && (n === 5 || n === 6)
            ? "held"
            : "available";
      seats.push({
        id: deterministicUuid("9f4a2028", seqIdx),
        label: `${row}-${n}`,
        sectionId: "sec-platea-vip",
        row,
        number: n,
        x: 152 + (n - 1) * 44 + (n > 8 ? 24 : 0),
        y: 192 + r * 44,
        tierId: SOLARIS_VIP_TIER_ID,
        priceCents: 185_000,
        status,
      });
      seqIdx += 1;
    }
  }

  const prefRows = ["E", "F", "G", "H"];
  for (let r = 0; r < prefRows.length; r += 1) {
    const row = prefRows[r]!;
    for (let n = 1; n <= 18; n += 1) {
      const status: SeatRenderStatus =
        (r + n) % 11 === 0 ? "sold" : (r + n) % 13 === 0 ? "held" : "available";
      seats.push({
        id: deterministicUuid("9f4a2028", seqIdx),
        label: `${row}-${n}`,
        sectionId: "sec-preferente",
        row,
        number: n,
        x: 130 + (n - 1) * 42 + (n > 9 ? 20 : 0),
        y: 440 + r * 52,
        tierId: SOLARIS_GENERAL_TIER_ID,
        priceCents: 95_000,
        status,
      });
      seqIdx += 1;
    }
  }

  for (let m = 1; m <= 8; m += 1) {
    seats.push({
      id: deterministicUuid("9f4a2028", seqIdx),
      label: `M-${m}`,
      sectionId: "sec-mesas-vinedo",
      row: "M",
      number: m,
      x: 190 + (m - 1) * 88,
      y: 765,
      tierId: SOLARIS_VIP_TIER_ID,
      priceCents: 1_000_000,
      status: m <= 2 ? "sold" : "available",
    });
    seqIdx += 1;
  }

  return buildSeatMapScene({
    eventId,
    venueName: "Vinícola El Marqués",
    stageLabel: "ESCENARIO PRINCIPAL",
    width: 1000,
    height: 900,
    seatRadius: 13,
    sections,
    seats,
  });
}

/**
 * Generador determinista de estadio/arena con exactamente 20,000 asientos (16 secciones × 25 filas × 50 asientos)
 * para perfilado real de rendimiento LOD >= 55 FPS (< 18.18 ms/frame). Cero `Math.random()`.
 */
export function generateArenaSeatMap20k(eventId: string): SeatMapScene {
  const sectionCols = 4;
  const sectionRows = 4;
  const rowsPerSection = 25;
  const seatsPerRow = 50; // 16 * 25 * 50 === 20,000 asientos exactos

  const seatStepX = 16;
  const seatStepY = 18;
  const sectionWidth = seatsPerRow * seatStepX + 40; // 840
  const sectionHeight = rowsPerSection * seatStepY + 50; // 500
  const gapX = 64;
  const gapY = 64;
  const startX = 80;
  const startY = 220;

  const worldWidth = startX * 2 + sectionCols * sectionWidth + (sectionCols - 1) * gapX;
  const worldHeight = startY + sectionRows * sectionHeight + (sectionRows - 1) * gapY + 120;

  const sectionSpecs: ReadonlyArray<{
    readonly prefix: string;
    readonly priceCents: number;
    readonly color: string;
    readonly tierId: string;
  }> = [
    { prefix: "Platea VIP", priceCents: 245_000, color: "#00C853", tierId: SOLARIS_VIP_TIER_ID },
    { prefix: "Preferente", priceCents: 145_000, color: "#0284C7", tierId: SOLARIS_GENERAL_TIER_ID },
    { prefix: "Grada Baja", priceCents: 85_000, color: "#D97706", tierId: SOLARIS_GENERAL_TIER_ID },
    { prefix: "Grada Alta", priceCents: 48_000, color: "#52525B", tierId: SOLARIS_GENERAL_TIER_ID },
  ];

  const sections: Array<{
    readonly id: string;
    readonly name: string;
    readonly kind: "seated";
    readonly tierId: string;
    readonly priceCents: number;
    readonly color: string;
    readonly bounds: SeatMapSectionBounds;
  }> = [];

  const seats: SeatMapSeat[] = new Array<SeatMapSeat>(sectionCols * sectionRows * rowsPerSection * seatsPerRow);
  let writeIdx = 0;

  for (let sr = 0; sr < sectionRows; sr += 1) {
    const spec = sectionSpecs[sr]!;
    for (let sc = 0; sc < sectionCols; sc += 1) {
      const secNum = sr * sectionCols + sc + 1;
      const secId = `arena-sec-${secNum}`;
      const bx = startX + sc * (sectionWidth + gapX);
      const by = startY + sr * (sectionHeight + gapY);

      sections.push({
        id: secId,
        name: `${spec.prefix} ${secNum}`,
        kind: "seated",
        tierId: spec.tierId,
        priceCents: spec.priceCents,
        color: spec.color,
        bounds: { x: bx, y: by, width: sectionWidth, height: sectionHeight },
      });

      for (let r = 0; r < rowsPerSection; r += 1) {
        const rowLetter = String.fromCharCode(65 + r);
        const rowCode = secNum === 1 ? rowLetter : `S${secNum}${rowLetter}`;
        const y = by + 32 + r * seatStepY;
        for (let s = 1; s <= seatsPerRow; s += 1) {
          const x = bx + 20 + (s - 1) * seatStepX;
          const hash = ((writeIdx + 1) * 2654435761) >>> 0;
          const isCanonicalFront = secNum === 1 && r === 0;
          const status: SeatRenderStatus = isCanonicalFront
            ? s <= 10
              ? "sold"
              : "available"
            : hash % 10 < 2
              ? "sold"
              : hash % 29 === 0
                ? "held"
                : "available";

          seats[writeIdx] = {
            id: deterministicUuid("9f4a2029", writeIdx + 1),
            label: `${rowCode}-${s}`,
            sectionId: secId,
            row: rowCode,
            number: s,
            x,
            y,
            tierId: spec.tierId,
            priceCents: spec.priceCents,
            status,
          };
          writeIdx += 1;
        }
      }
    }
  }

  return buildSeatMapScene({
    eventId,
    venueName: "Arena México Live · Perfil 20,000",
    stageLabel: "ESCENARIO ARENA 360",
    width: worldWidth,
    height: worldHeight,
    seatRadius: 5.2,
    sections,
    seats,
  });
}

export function fitCameraToScene(
  scene: SeatMapScene,
  viewportWidth: number,
  viewportHeight: number,
): SeatMapCamera {
  const safeW = Math.max(240, viewportWidth);
  const safeH = Math.max(220, viewportHeight);
  const pad = 24;
  const zoom = Math.min((safeW - pad * 2) / scene.width, (safeH - pad * 2) / scene.height);
  const clampedZoom = Math.max(0.12, Math.min(2.5, zoom));
  const offsetX = (safeW - scene.width * clampedZoom) / 2;
  const offsetY = (safeH - scene.height * clampedZoom) / 2;
  return {
    offsetX,
    offsetY,
    zoom: clampedZoom,
    viewportWidth: safeW,
    viewportHeight: safeH,
  };
}

/**
 * Culling espacial O(visible) sobre el índice CSR uniforme.
 * No realiza asignaciones de heap en el loop de render si se reutiliza `outBuffer`.
 */
export function computeVisibleSeatIndices(
  scene: SeatMapScene,
  camera: SeatMapCamera,
  outBuffer: Int32Array,
): number {
  const { spatialGrid, seatX, seatY, seatRadius } = scene;
  const invZoom = 1 / Math.max(0.05, camera.zoom);
  const margin = seatRadius * 2;

  const minWorldX = -camera.offsetX * invZoom - margin;
  const maxWorldX = (camera.viewportWidth - camera.offsetX) * invZoom + margin;
  const minWorldY = -camera.offsetY * invZoom - margin;
  const maxWorldY = (camera.viewportHeight - camera.offsetY) * invZoom + margin;

  const minCol = Math.max(0, Math.floor(minWorldX / spatialGrid.cellSize));
  const maxCol = Math.min(spatialGrid.cols - 1, Math.floor(maxWorldX / spatialGrid.cellSize));
  const minRow = Math.max(0, Math.floor(minWorldY / spatialGrid.cellSize));
  const maxRow = Math.min(spatialGrid.rows - 1, Math.floor(maxWorldY / spatialGrid.cellSize));

  if (minCol > maxCol || minRow > maxRow) return 0;

  let count = 0;
  const maxOut = outBuffer.length;
  const offsets = spatialGrid.cellOffsets;
  const indices = spatialGrid.cellSeatIndices;
  const cols = spatialGrid.cols;

  for (let r = minRow; r <= maxRow; r += 1) {
    const rowBase = r * cols;
    for (let c = minCol; c <= maxCol; c += 1) {
      const cellIdx = rowBase + c;
      const start = offsets[cellIdx]!;
      const end = offsets[cellIdx + 1]!;
      for (let p = start; p < end; p += 1) {
        const seatIdx = indices[p]!;
        const x = seatX[seatIdx]!;
        const y = seatY[seatIdx]!;
        if (x >= minWorldX && x <= maxWorldX && y >= minWorldY && y <= maxWorldY) {
          if (count < maxOut) {
            outBuffer[count] = seatIdx;
            count += 1;
          }
        }
      }
    }
  }

  return count;
}

export function hitTestSeatAtScreenPoint(
  scene: SeatMapScene,
  camera: SeatMapCamera,
  screenX: number,
  screenY: number,
): SeatMapSeat | null {
  const worldX = (screenX - camera.offsetX) / Math.max(0.05, camera.zoom);
  const worldY = (screenY - camera.offsetY) / Math.max(0.05, camera.zoom);
  const hitRadius = Math.max(scene.seatRadius * 1.45, 16 / Math.max(0.25, camera.zoom));
  const hitRadiusSq = hitRadius * hitRadius;

  const { spatialGrid, seatX, seatY } = scene;
  const minCol = Math.max(0, Math.floor((worldX - hitRadius) / spatialGrid.cellSize));
  const maxCol = Math.min(
    spatialGrid.cols - 1,
    Math.floor((worldX + hitRadius) / spatialGrid.cellSize),
  );
  const minRow = Math.max(0, Math.floor((worldY - hitRadius) / spatialGrid.cellSize));
  const maxRow = Math.min(
    spatialGrid.rows - 1,
    Math.floor((worldY + hitRadius) / spatialGrid.cellSize),
  );

  let bestIdx = -1;
  let bestDistSq = hitRadiusSq;

  for (let r = minRow; r <= maxRow; r += 1) {
    const rowBase = r * spatialGrid.cols;
    for (let c = minCol; c <= maxCol; c += 1) {
      const cellIdx = rowBase + c;
      const start = spatialGrid.cellOffsets[cellIdx]!;
      const end = spatialGrid.cellOffsets[cellIdx + 1]!;
      for (let p = start; p < end; p += 1) {
        const idx = spatialGrid.cellSeatIndices[p]!;
        const dx = seatX[idx]! - worldX;
        const dy = seatY[idx]! - worldY;
        const distSq = dx * dx + dy * dy;
        if (distSq <= bestDistSq) {
          bestDistSq = distSq;
          bestIdx = idx;
        }
      }
    }
  }

  if (bestIdx < 0) return null;
  const base = scene.seats[bestIdx]!;
  return {
    ...base,
    status: codeToSeatStatus(scene.seatStatusCode[bestIdx]!),
  };
}

function updateSectionCounter(scene: SeatMapScene, seatIdx: number, prevCode: number, nextCode: number): void {
  if (prevCode === nextCode) return;
  const sec = scene.sections[scene.seatSectionIdx[seatIdx]!];
  if (!sec) return;
  if (prevCode === STATUS_CODE_AVAILABLE) sec.availableCount = Math.max(0, sec.availableCount - 1);
  else if (prevCode === STATUS_CODE_HELD) sec.heldCount = Math.max(0, sec.heldCount - 1);
  else if (prevCode === STATUS_CODE_SOLD) sec.soldCount = Math.max(0, sec.soldCount - 1);
  else if (prevCode === STATUS_CODE_SELECTED) sec.selectedCount = Math.max(0, sec.selectedCount - 1);

  if (nextCode === STATUS_CODE_AVAILABLE) sec.availableCount += 1;
  else if (nextCode === STATUS_CODE_HELD) sec.heldCount += 1;
  else if (nextCode === STATUS_CODE_SOLD) sec.soldCount += 1;
  else if (nextCode === STATUS_CODE_SELECTED) sec.selectedCount += 1;
}

/**
 * Aplica un frame WebSocket `RealtimeServerFrame` procedente de `FanOutShardDO` en O(changes),
 * respetando secuencia monotónica `seq` y protegiendo la selección local cuando corresponde.
 */
export function applySeatMapDelta(
  scene: SeatMapScene,
  frame: SeatDeltaWireFrame,
): SeatMapDeltaApplyResult {
  if (frame.t === "pong") {
    return { applied: false, resyncRequired: false, updatedSeatIds: [], seq: scene.seq };
  }
  if (frame.t === "hello") {
    if (frame.seq > scene.seq) scene.seq = frame.seq;
    return { applied: true, resyncRequired: false, updatedSeatIds: [], seq: scene.seq };
  }
  if (frame.t === "resync_required") {
    return { applied: false, resyncRequired: true, updatedSeatIds: [], seq: scene.seq };
  }

  // Ignorar deltas antiguos o duplicados fuera de orden
  if (frame.seq <= scene.seq) {
    return { applied: false, resyncRequired: false, updatedSeatIds: [], seq: scene.seq };
  }

  const updatedSeatIds: string[] = [];
  for (const [seatIdOrLabel, codeChar] of frame.changes) {
    const idx =
      scene.seatIdToIndex.get(seatIdOrLabel) ??
      scene.seatLabelToIndex.get(seatIdOrLabel.toUpperCase());
    if (idx === undefined) continue;

    const prevCode = scene.seatStatusCode[idx]!;
    const nextCode =
      codeChar === "h"
        ? STATUS_CODE_HELD
        : codeChar === "s" || codeChar === "b"
          ? STATUS_CODE_SOLD
          : STATUS_CODE_AVAILABLE;

    if (prevCode !== nextCode) {
      scene.seatStatusCode[idx] = nextCode;
      updateSectionCounter(scene, idx, prevCode, nextCode);
      updatedSeatIds.push(scene.seats[idx]!.id);
    }
  }

  scene.seq = frame.seq;
  return {
    applied: true,
    resyncRequired: false,
    updatedSeatIds,
    seq: scene.seq,
  };
}

export function setLocalSeatSelection(
  scene: SeatMapScene,
  seatIdOrLabel: string,
  selected: boolean,
): SeatMapSeat | null {
  const idx =
    scene.seatIdToIndex.get(seatIdOrLabel) ??
    scene.seatLabelToIndex.get(seatIdOrLabel.toUpperCase());
  if (idx === undefined) return null;

  const prevCode = scene.seatStatusCode[idx]!;
  if (prevCode === STATUS_CODE_SOLD || prevCode === STATUS_CODE_HELD) {
    return null;
  }

  const nextCode = selected ? STATUS_CODE_SELECTED : STATUS_CODE_AVAILABLE;
  if (prevCode !== nextCode) {
    scene.seatStatusCode[idx] = nextCode;
    updateSectionCounter(scene, idx, prevCode, nextCode);
  }
  const base = scene.seats[idx]!;
  return { ...base, status: codeToSeatStatus(nextCode) };
}

interface PaletteTokens {
  readonly bg: string;
  readonly stageFill: string;
  readonly stageStroke: string;
  readonly stageText: string;
  readonly cardFill: string;
  readonly cardBorder: string;
  readonly textPrimary: string;
  readonly textMuted: string;
  readonly seatAvailable: string;
  readonly seatSelected: string;
  readonly seatHeld: string;
  readonly seatSold: string;
}

const DARK_PALETTE: PaletteTokens = {
  bg: "#070708",
  stageFill: "#17171a",
  stageStroke: "#3a3a42",
  stageText: "#ecebef",
  cardFill: "#101012",
  cardBorder: "#2a2a30",
  textPrimary: "#ecebef",
  textMuted: "#aeb6c7",
  seatAvailable: "#ecebef",
  seatSelected: "#00c853",
  seatHeld: "#fbbf24",
  seatSold: "#34343c",
};

const LIGHT_PALETTE: PaletteTokens = {
  bg: "#f5f3f6",
  stageFill: "#e5e3e9",
  stageStroke: "#75777e",
  stageText: "#17171b",
  cardFill: "#ffffff",
  cardBorder: "#c5c3cc",
  textPrimary: "#17171b",
  textMuted: "#585e6d",
  seatAvailable: "#242429",
  seatSelected: "#008a38",
  seatHeld: "#b45309",
  seatSold: "#cbd5e1",
};

function formatCompactPesos(priceCents: number): string {
  const whole = Math.floor(priceCents / 100);
  return `$${whole.toLocaleString("es-MX")}`;
}

/**
 * Renderizador LOD de alto rendimiento en Canvas 2D:
 * - LOD 0: Bloques de sección (O(sections))
 * - LOD 1: Bandas de fila con culling de viewport (O(visible rows))
 * - LOD 2: Asientos individuales con culling espacial CSR O(visible) + batching por estado (4 fills)
 */
export function renderSeatMapCanvas2D(
  ctx: SeatMapCanvas2DLike,
  scene: SeatMapScene,
  camera: SeatMapCamera,
  theme: "dark" | "light",
  visibleScratch: Int32Array,
): SeatMapRenderStats {
  const t0 = nowHighResMs();
  const palette = theme === "light" ? LIGHT_PALETTE : DARK_PALETTE;
  const lod = resolveLodLevel(camera.zoom);
  const { offsetX, offsetY, zoom, viewportWidth, viewportHeight } = camera;

  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, viewportWidth, viewportHeight);

  // Escenario superior
  const stageW = Math.min(scene.width * 0.56, 760) * zoom;
  const stageH = Math.max(24, 52 * zoom);
  const stageX = offsetX + (scene.width * zoom - stageW) / 2;
  const stageY = offsetY + 26 * zoom;
  if (stageY + stageH >= 0 && stageY <= viewportHeight) {
    ctx.fillStyle = palette.stageFill;
    ctx.strokeStyle = palette.stageStroke;
    ctx.lineWidth = 1.5;
    ctx.fillRect(stageX, stageY, stageW, stageH);
    ctx.strokeRect(stageX, stageY, stageW, stageH);
    ctx.fillStyle = palette.stageText;
    ctx.font = `600 ${Math.max(10, Math.min(14, Math.round(12 * zoom)))}px "DM Sans", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(scene.stageLabel, stageX + stageW / 2, stageY + stageH / 2);
  }

  let renderedCount = 0;
  let culledCount: number;

  if (lod === 0) {
    for (const sec of scene.sections) {
      const sx = offsetX + sec.bounds.x * zoom;
      const sy = offsetY + sec.bounds.y * zoom;
      const sw = sec.bounds.width * zoom;
      const sh = sec.bounds.height * zoom;
      if (sx + sw < 0 || sx > viewportWidth || sy + sh < 0 || sy > viewportHeight) {
        continue;
      }

      ctx.fillStyle = palette.cardFill;
      ctx.fillRect(sx, sy, sw, sh);
      ctx.strokeStyle = sec.color;
      ctx.lineWidth = 2;
      ctx.strokeRect(sx, sy, sw, sh);

      // Barra de disponibilidad en la parte inferior del bloque
      const availRatio = sec.capacity > 0 ? sec.availableCount / sec.capacity : 0;
      ctx.fillStyle = sec.color;
      ctx.fillRect(sx + 6, sy + sh - 10, Math.max(0, (sw - 12) * availRatio), 4);

      if (sw >= 72 && sh >= 38) {
        ctx.fillStyle = palette.textPrimary;
        ctx.font = `700 ${Math.max(10, Math.min(14, Math.round(13 * Math.sqrt(zoom))))}px "DM Sans", system-ui, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(sec.name, sx + sw / 2, sy + sh * 0.38, sw - 12);

        ctx.fillStyle = palette.textMuted;
        ctx.font = `500 ${Math.max(9, Math.min(12, Math.round(11 * Math.sqrt(zoom))))}px "Geist Mono", monospace`;
        ctx.fillText(
          `${sec.availableCount} disp · ${formatCompactPesos(sec.priceCents)}`,
          sx + sw / 2,
          sy + sh * 0.64,
          sw - 12,
        );
      }

      renderedCount += 1;
    }
    culledCount = Math.max(0, scene.seats.length - renderedCount);
  } else if (lod === 1) {
    // Contornos ligeros de sección + bandas de fila culled
    for (const sec of scene.sections) {
      const sx = offsetX + sec.bounds.x * zoom;
      const sy = offsetY + sec.bounds.y * zoom;
      const sw = sec.bounds.width * zoom;
      const sh = sec.bounds.height * zoom;
      if (sx + sw < 0 || sx > viewportWidth || sy + sh < 0 || sy > viewportHeight) continue;
      ctx.strokeStyle = palette.cardBorder;
      ctx.lineWidth = 1;
      ctx.strokeRect(sx, sy, sw, sh);
    }

    const barH = Math.max(4, scene.seatRadius * 1.1 * zoom);
    for (const band of scene.rowBands) {
      const x1 = offsetX + band.minX * zoom;
      const x2 = offsetX + band.maxX * zoom;
      const y = offsetY + band.y * zoom - barH / 2;
      if (x2 < -10 || x1 > viewportWidth + 10 || y + barH < -10 || y > viewportHeight + 10) {
        continue;
      }
      ctx.fillStyle = band.color;
      ctx.fillRect(x1, y, Math.max(barH, x2 - x1), barH);
      renderedCount += 1;
    }
    culledCount = Math.max(0, scene.seats.length - renderedCount);
  } else {
    // LOD 2: Culling espacial CSR O(visible) + batching de 4 pasadas por estado
    const visibleCount = computeVisibleSeatIndices(scene, camera, visibleScratch);
    const r = Math.max(2.5, scene.seatRadius * zoom);
    const size = r * 2;
    const seatX = scene.seatX;
    const seatY = scene.seatY;
    const statusCodes = scene.seatStatusCode;

    const statusPasses: ReadonlyArray<{ readonly code: number; readonly color: string }> = [
      { code: STATUS_CODE_SOLD, color: palette.seatSold },
      { code: STATUS_CODE_HELD, color: palette.seatHeld },
      { code: STATUS_CODE_AVAILABLE, color: palette.seatAvailable },
      { code: STATUS_CODE_SELECTED, color: palette.seatSelected },
    ];

    for (const pass of statusPasses) {
      ctx.fillStyle = pass.color;
      ctx.beginPath();
      for (let i = 0; i < visibleCount; i += 1) {
        const idx = visibleScratch[i]!;
        if (statusCodes[idx] !== pass.code) continue;
        const px = offsetX + seatX[idx]! * zoom - r;
        const py = offsetY + seatY[idx]! * zoom - r;
        ctx.rect(px, py, size, size);
      }
      ctx.fill();
    }

    // Contraste no dependiente solo de color cuando hay acercamiento suficiente
    if (r >= 9 && visibleCount <= 350) {
      ctx.font = `600 ${Math.min(11, Math.max(8, Math.round(r * 0.8)))}px "Geist Mono", monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < visibleCount; i += 1) {
        const idx = visibleScratch[i]!;
        const code = statusCodes[idx]!;
        const cx = offsetX + seatX[idx]! * zoom;
        const cy = offsetY + seatY[idx]! * zoom;
        if (code === STATUS_CODE_SOLD) {
          ctx.fillStyle = palette.textMuted;
          ctx.fillText("×", cx, cy);
        } else if (code === STATUS_CODE_HELD) {
          ctx.fillStyle = "#070708";
          ctx.fillText("•", cx, cy);
        } else {
          ctx.fillStyle = code === STATUS_CODE_SELECTED ? "#04130a" : palette.bg;
          ctx.fillText(String(scene.seats[idx]!.number), cx, cy);
        }
      }
    }

    renderedCount = visibleCount;
    culledCount = Math.max(0, scene.seats.length - visibleCount);
  }

  const frameMs = Math.max(0.01, nowHighResMs() - t0);
  return {
    lod,
    renderedCount,
    culledCount,
    totalSeats: scene.seats.length,
    frameMs,
    fpsEstimate: Math.min(240, 1000 / frameMs),
    backend: "canvas2d",
  };
}

const VERT_SHADER_SRC = `#version 300 es
precision mediump float;
layout(location = 0) in vec2 a_quad;
layout(location = 1) in vec4 a_instanceRect;
layout(location = 2) in vec4 a_instanceColor;
uniform vec2 u_viewport;
out vec4 v_color;
void main() {
  vec2 px = a_instanceRect.xy + a_quad * a_instanceRect.zw;
  vec2 clip = (px / u_viewport) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_color = a_instanceColor;
}`;

const FRAG_SHADER_SRC = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 outColor;
void main() {
  outColor = v_color;
}`;

function hexToRgba01(hex: string): readonly [number, number, number, number] {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return [0.9, 0.9, 0.9, 1];
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  return [r, g, b, 1];
}

/**
 * Renderizador WebGL2 instanciado puro (sin dependencias npm) para GPUs de hardware.
 * Retorna `null` si WebGL2 no está disponible o corre sobre rasterizador software (SwiftShader),
 * delegando limpiamente en el motor Canvas 2D LOD.
 */
export function createWebGL2SeatRenderer(gl: WebGL2RenderingContext): WebGL2SeatRenderer | null {
  try {
    const rendererInfo = String(gl.getParameter(gl.RENDERER) ?? "");
    if (/swiftshader|llvmpipe|software/i.test(rendererInfo)) {
      return null;
    }

    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!vs || !fs || !program) return null;

    gl.shaderSource(vs, VERT_SHADER_SRC);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) return null;

    gl.shaderSource(fs, FRAG_SHADER_SRC);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) return null;

    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;

    const vao = gl.createVertexArray();
    const quadBuf = gl.createBuffer();
    const instanceBuf = gl.createBuffer();
    const viewportLoc = gl.getUniformLocation(program, "u_viewport");
    if (!vao || !quadBuf || !instanceBuf || !viewportLoc) return null;

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const maxInstances = 20_048;
    const instanceData = new Float32Array(maxInstances * 8);
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuf);
    gl.bufferData(gl.ARRAY_BUFFER, instanceData.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);

    return {
      backend: "webgl2",
      render(scene, camera, theme, visibleScratch) {
        const t0 = nowHighResMs();
        const lod = resolveLodLevel(camera.zoom);
        const palette = theme === "light" ? LIGHT_PALETTE : DARK_PALETTE;
        const bgRgba = hexToRgba01(palette.bg);
        const availRgba = hexToRgba01(palette.seatAvailable);
        const selRgba = hexToRgba01(palette.seatSelected);
        const heldRgba = hexToRgba01(palette.seatHeld);
        const soldRgba = hexToRgba01(palette.seatSold);

        gl.viewport(0, 0, camera.viewportWidth, camera.viewportHeight);
        gl.clearColor(bgRgba[0], bgRgba[1], bgRgba[2], 1);
        gl.clear(gl.COLOR_BUFFER_BIT);

        let count = 0;
        const pushRect = (
          x: number,
          y: number,
          w: number,
          h: number,
          rgba: readonly [number, number, number, number],
        ) => {
          if (count >= maxInstances) return;
          const base = count * 8;
          instanceData[base] = x;
          instanceData[base + 1] = y;
          instanceData[base + 2] = w;
          instanceData[base + 3] = h;
          instanceData[base + 4] = rgba[0];
          instanceData[base + 5] = rgba[1];
          instanceData[base + 6] = rgba[2];
          instanceData[base + 7] = rgba[3];
          count += 1;
        };

        if (lod === 0) {
          for (const sec of scene.sections) {
            const sx = camera.offsetX + sec.bounds.x * camera.zoom;
            const sy = camera.offsetY + sec.bounds.y * camera.zoom;
            const sw = sec.bounds.width * camera.zoom;
            const sh = sec.bounds.height * camera.zoom;
            if (sx + sw < 0 || sx > camera.viewportWidth || sy + sh < 0 || sy > camera.viewportHeight) {
              continue;
            }
            pushRect(sx, sy, sw, sh, hexToRgba01(sec.color));
          }
        } else if (lod === 1) {
          const barH = Math.max(4, scene.seatRadius * 1.1 * camera.zoom);
          for (const band of scene.rowBands) {
            const x1 = camera.offsetX + band.minX * camera.zoom;
            const x2 = camera.offsetX + band.maxX * camera.zoom;
            const y = camera.offsetY + band.y * camera.zoom - barH / 2;
            if (x2 < 0 || x1 > camera.viewportWidth || y + barH < 0 || y > camera.viewportHeight) {
              continue;
            }
            pushRect(x1, y, Math.max(barH, x2 - x1), barH, hexToRgba01(band.color));
          }
        } else {
          const vis = computeVisibleSeatIndices(scene, camera, visibleScratch);
          const r = Math.max(2.5, scene.seatRadius * camera.zoom);
          const d = r * 2;
          for (let i = 0; i < vis; i += 1) {
            const idx = visibleScratch[i]!;
            const code = scene.seatStatusCode[idx]!;
            const rgba =
              code === STATUS_CODE_SELECTED
                ? selRgba
                : code === STATUS_CODE_HELD
                  ? heldRgba
                  : code === STATUS_CODE_SOLD
                    ? soldRgba
                    : availRgba;
            pushRect(
              camera.offsetX + scene.seatX[idx]! * camera.zoom - r,
              camera.offsetY + scene.seatY[idx]! * camera.zoom - r,
              d,
              d,
              rgba,
            );
          }
        }

        if (count > 0) {
          gl.useProgram(program);
          gl.uniform2f(viewportLoc, camera.viewportWidth, camera.viewportHeight);
          gl.bindVertexArray(vao);
          gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuf);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, instanceData.subarray(0, count * 8));
          gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
          gl.bindVertexArray(null);
        }

        const frameMs = Math.max(0.01, nowHighResMs() - t0);
        return {
          lod,
          renderedCount: count,
          culledCount: Math.max(0, scene.seats.length - count),
          totalSeats: scene.seats.length,
          frameMs,
          fpsEstimate: Math.min(240, 1000 / frameMs),
          backend: "webgl2",
        };
      },
      dispose() {
        gl.deleteBuffer(quadBuf);
        gl.deleteBuffer(instanceBuf);
        gl.deleteVertexArray(vao);
        gl.deleteProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
      },
    };
  } catch {
    return null;
  }
}

/**
 * Ejecuta una serie determinista de frames sobre los 3 niveles LOD (zoom macro, filas y zoom cercano 2.4x)
 * para perfilar el presupuesto de frame real de 20,000 asientos (`< 18.18 ms` >= 55 FPS).
 */
export function benchmarkSeatMap20kFrames(
  scene: SeatMapScene,
  baseCamera: SeatMapCamera,
  ctx: SeatMapCanvas2DLike,
  frames = 12,
): SeatMapBenchmarkReport {
  const scratch = new Int32Array(scene.seats.length);
  const safeFrames = Math.max(3, frames);
  let totalMs = 0;
  let maxFrameMs = 0;
  let lastStats: SeatMapRenderStats = {
    lod: 2,
    renderedCount: 0,
    culledCount: scene.seats.length,
    totalSeats: scene.seats.length,
    frameMs: 0.1,
    fpsEstimate: 60,
    backend: "canvas2d",
  };

  for (let f = 0; f < safeFrames; f += 1) {
    const phase = f % 3;
    const camera: SeatMapCamera =
      phase === 0
        ? baseCamera
        : phase === 1
          ? { ...baseCamera, zoom: 1.45, offsetX: -180, offsetY: -120 }
          : { ...baseCamera, zoom: 2.5, offsetX: -220 - f * 18, offsetY: -460 };

    lastStats = renderSeatMapCanvas2D(ctx, scene, camera, "dark", scratch);
    totalMs += lastStats.frameMs;
    if (lastStats.frameMs > maxFrameMs) {
      maxFrameMs = lastStats.frameMs;
    }
  }

  const avgFrameMs = totalMs / safeFrames;
  const fps = Math.min(240, 1000 / Math.max(0.01, avgFrameMs));
  return {
    frames: safeFrames,
    totalSeats: scene.seats.length,
    avgFrameMs: Number(avgFrameMs.toFixed(2)),
    maxFrameMs: Number(maxFrameMs.toFixed(2)),
    fps: Math.round(fps),
    passed55Fps: avgFrameMs < MAX_FRAME_BUDGET_55_FPS_MS,
    lastLod: lastStats.lod,
    lastCulledCount: lastStats.culledCount,
    lastRenderedCount: lastStats.renderedCount,
  };
}

/**
 * Proyecta los asientos de una sección en filas estructuradas compatibles con `@eventos/ui` `<SeatGrid>`
 * (con pasillo central automático y mapeo estricto de estado para navegación ARIA por teclado).
 */
export function buildSeatGridRowsForSection(
  scene: SeatMapScene,
  sectionId: string,
  maxRows = 8,
  maxSeatsPerRow = 16,
): readonly SeatRowData[] {
  const byRow = new Map<string, Array<{ id: string; row: string; number: string | number; status: SeatStatus }>>();

  for (let i = 0; i < scene.seats.length; i += 1) {
    const seat = scene.seats[i]!;
    if (seat.sectionId !== sectionId) continue;
    let bucket = byRow.get(seat.row);
    if (!bucket) {
      if (byRow.size >= maxRows) continue;
      bucket = [];
      byRow.set(seat.row, bucket);
    }
    if (bucket.length >= maxSeatsPerRow) continue;

    const code = scene.seatStatusCode[i]!;
    const uiStatus: SeatStatus =
      code === STATUS_CODE_SELECTED
        ? "selected"
        : code === STATUS_CODE_HELD
          ? "held"
          : code === STATUS_CODE_SOLD
            ? "unavailable"
            : "available";

    bucket.push({
      id: seat.label,
      row: seat.row,
      number: seat.number,
      status: uiStatus,
    });
  }

  const rows: SeatRowData[] = [];
  for (const [rowLabel, items] of byRow.entries()) {
    const mid = items.length >= 10 ? Math.floor(items.length / 2) : -1;
    const withAisle: Array<{ id: string; row: string; number: string | number; status: SeatStatus } | null> = [];
    for (let idx = 0; idx < items.length; idx += 1) {
      if (idx === mid) withAisle.push(null);
      withAisle.push(items[idx]!);
    }
    rows.push({ rowLabel, seats: withAisle });
  }
  return rows;
}
