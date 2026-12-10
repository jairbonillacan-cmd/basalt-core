/**
 * F2-001 — Pruebas de rendimiento y lógica del motor de mapas de asientos 20,000 asientos:
 * - Generación determinista exacta de 20,000 asientos (`generateArenaSeatMap20k`, cero `Math.random()`)
 * - Culling espacial CSR O(visible) + render pass multi-LOD `< 18.18ms` (`>= 55 FPS`)
 * - Aplicación de deltas WebSocket (`FanOutShardDO` `seat_delta`, secuencia `seq` monotónica, `resync_required`)
 * - Hit-testing O(1) y proyección ARIA `<SeatGrid>` con asiento `A-12` accesible
 */

import { describe, expect, it } from "vitest";
import {
  applySeatMapDelta,
  benchmarkSeatMap20kFrames,
  buildSeatGridRowsForSection,
  codeToSeatStatus,
  computeVisibleSeatIndices,
  fitCameraToScene,
  generateArenaSeatMap20k,
  generateSolarisSeatMap,
  hitTestSeatAtScreenPoint,
  renderSeatMapCanvas2D,
  resolveLodLevel,
  setLocalSeatSelection,
  type SeatMapCanvas2DLike,
} from "./seat-map-engine";

const SOLARIS_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";

function createFastMockCanvas2D(): {
  readonly ctx: SeatMapCanvas2DLike;
  readonly stats: { rects: number; fills: number; texts: number };
} {
  const stats = { rects: 0, fills: 0, texts: 0 };
  const ctx: SeatMapCanvas2DLike = {
    fillStyle: "#000000",
    strokeStyle: "#ffffff",
    lineWidth: 1,
    font: "12px sans-serif",
    textAlign: "left",
    textBaseline: "top",
    globalAlpha: 1,
    save() {},
    restore() {},
    clearRect() {},
    fillRect() {
      stats.rects += 1;
    },
    strokeRect() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    rect() {
      stats.rects += 1;
    },
    arc() {},
    fill() {
      stats.fills += 1;
    },
    stroke() {},
    fillText() {
      stats.texts += 1;
    },
  };
  return { ctx, stats };
}

describe("F2-001 seat-map-engine: 20,000-seat LOD benchmark >=55 FPS, spatial culling & WebSocket deltas", () => {
  it("generates 20,000 seats deterministically, culls O(visible) via CSR spatial grid, and renders < 18.18ms (>= 55 FPS)", () => {
    const tGen0 = performance.now();
    const scene = generateArenaSeatMap20k(SOLARIS_EVENT_ID);
    const genMs = performance.now() - tGen0;

    expect(scene.seats).toHaveLength(20_000);
    expect(scene.sections).toHaveLength(16);
    expect(scene.seatX.length).toBe(20_000);
    expect(scene.seatY.length).toBe(20_000);
    expect(scene.seatStatusCode.length).toBe(20_000);
    expect(genMs).toBeLessThan(500);

    // Verificar resolución LOD en 3 niveles
    expect(resolveLodLevel(0.4)).toBe(0);
    expect(resolveLodLevel(1.5)).toBe(1);
    expect(resolveLodLevel(2.5)).toBe(2);

    // Verificar culling espacial estricto en zoom cercano (solo una fracción visible de 20,000)
    const scratch = new Int32Array(20_000);
    const zoomedCam = {
      offsetX: -120,
      offsetY: -360,
      zoom: 2.5,
      viewportWidth: 960,
      viewportHeight: 540,
    };
    const visibleCount = computeVisibleSeatIndices(scene, zoomedCam, scratch);
    expect(visibleCount).toBeGreaterThan(50);
    expect(visibleCount).toBeLessThan(2_500); // > 87% culled en viewport cercano

    // Render pass real LOD 2 + benchmark multi-frame >= 55 FPS (< 18.18 ms/frame)
    const { ctx, stats } = createFastMockCanvas2D();
    const lod2Stats = renderSeatMapCanvas2D(ctx, scene, zoomedCam, "dark", scratch);
    expect(lod2Stats.lod).toBe(2);
    expect(lod2Stats.renderedCount).toBe(visibleCount);
    expect(lod2Stats.culledCount).toBe(20_000 - visibleCount);
    expect(lod2Stats.frameMs).toBeLessThan(18.18);
    expect(stats.fills).toBe(4); // Batching exacto de 4 pasadas por estado

    const baseCam = fitCameraToScene(scene, 960, 540);
    const report = benchmarkSeatMap20kFrames(scene, baseCam, ctx, 18);
    expect(report.totalSeats).toBe(20_000);
    expect(report.avgFrameMs).toBeLessThan(18.18);
    expect(report.fps).toBeGreaterThanOrEqual(55);
    expect(report.passed55Fps).toBe(true);
  });

  it("applies FanOutShardDO seat_delta WebSocket frames with strict monotonic seq, local selection, hit-test and ARIA SeatGrid projection", () => {
    const scene = generateSolarisSeatMap(SOLARIS_EVENT_ID);
    const a12Idx = scene.seatLabelToIndex.get("A-12");
    expect(a12Idx).toBeDefined();
    const seatA12 = scene.seats[a12Idx!]!;
    expect(codeToSeatStatus(scene.seatStatusCode[a12Idx!]!)).toBe("available");

    const vipSec = scene.sections[0]!;
    const availBefore = vipSec.availableCount;

    // 1. Frame hello actualiza seq inicial
    const helloRes = applySeatMapDelta(scene, {
      t: "hello",
      shard: 2,
      seq: 5,
      serverTimeMs: Date.now(),
    });
    expect(helloRes.applied).toBe(true);
    expect(scene.seq).toBe(5);

    // 2. Delta con seq obsoleto (<= 5) es ignorado
    const staleRes = applySeatMapDelta(scene, {
      t: "seat_delta",
      seq: 5,
      changes: [[seatA12.id, "h"]],
    });
    expect(staleRes.applied).toBe(false);
    expect(codeToSeatStatus(scene.seatStatusCode[a12Idx!]!)).toBe("available");

    // 3. Delta fresco marca A-12 como "held" y decrementa availableCount en O(1)
    const holdDelta = applySeatMapDelta(scene, {
      t: "seat_delta",
      seq: 6,
      changes: [[seatA12.id, "h"]],
    });
    expect(holdDelta.applied).toBe(true);
    expect(holdDelta.updatedSeatIds).toEqual([seatA12.id]);
    expect(codeToSeatStatus(scene.seatStatusCode[a12Idx!]!)).toBe("held");
    expect(vipSec.availableCount).toBe(availBefore - 1);
    expect(vipSec.heldCount).toBeGreaterThan(0);

    // Selección local no puede sobrescribir asiento en hold por otro usuario
    expect(setLocalSeatSelection(scene, "A-12", true)).toBeNull();

    // 4. Delta libera A-12 a "available" y permite selección local + hit-test O(1)
    const releaseDelta = applySeatMapDelta(scene, {
      t: "seat_delta",
      seq: 7,
      changes: [[seatA12.id, "a"]],
    });
    expect(releaseDelta.applied).toBe(true);
    expect(codeToSeatStatus(scene.seatStatusCode[a12Idx!]!)).toBe("available");
    expect(vipSec.availableCount).toBe(availBefore);

    const selected = setLocalSeatSelection(scene, "A-12", true);
    expect(selected?.status).toBe("selected");

    const cam = { offsetX: 0, offsetY: 0, zoom: 2.5, viewportWidth: 1000, viewportHeight: 900 };
    const hit = hitTestSeatAtScreenPoint(scene, cam, seatA12.x * 2.5, seatA12.y * 2.5);
    expect(hit?.label).toBe("A-12");
    expect(hit?.status).toBe("selected");

    // 5. Proyección ARIA <SeatGrid>: Fila A incluye A-11 disponible y A-12 seleccionada contigua
    const ariaRows = buildSeatGridRowsForSection(scene, "sec-platea-vip");
    const rowA = ariaRows.find((r) => r.rowLabel === "A");
    expect(rowA).toBeDefined();
    const nonNullSeats = rowA!.seats.filter((s) => s !== null);
    const a11 = nonNullSeats.find((s) => s.id === "A-11");
    const a12 = nonNullSeats.find((s) => s.id === "A-12");
    expect(a11?.status).toBe("available");
    expect(a12?.status).toBe("selected");

    // 6. Frame resync_required reporta resyncRequired: true
    const resync = applySeatMapDelta(scene, { t: "resync_required", seq: 99 });
    expect(resync.resyncRequired).toBe(true);
  });
});
