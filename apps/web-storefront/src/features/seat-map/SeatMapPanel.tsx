/**
 * F2-001 — Panel Interactivo de Mapa de Asientos (100% Lazy-Loaded desde `/e/$slug`).
 * - 0 bytes en preload inicial de `/e/$slug`.
 * - Vista visual LOD (WebGL2 instanciado / Canvas 2D con culling espacial CSR O(visible))
 *   diseñada para 20,000 asientos a >= 55 FPS (< 18.18 ms/frame).
 * - Modo / fallback teclado ARIA completo con `@eventos/ui` `<SeatGrid>` (`role="grid"`,
 *   `ArrowKeys`, `Enter`/`Space`, `aria-live="polite"`, WCAG 2.2 AA).
 * - Bloqueo atómico de asientos (`POST /api/v1/events/:eventId/seats/lock`) y liberación
 *   anti-IDOR (`DELETE /api/v1/events/:eventId/seats/lock/:seatId`) sincronizados con `FanOutShardDO`.
 */

import { cents, formatMxnCents } from "@eventos/ticketing-domain/money";
import {
  Banner,
  Button,
  Chip,
  SeatGrid,
  SeatLegend,
  Select,
  SlotText,
  Surface,
  Tabs,
  type ButtonAsyncState,
  type SeatItem,
  type SelectOption,
  type TabItem,
} from "@eventos/ui";
import { Keyboard, Layers, Maximize2, Minus, Plus, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  applySeatMapDelta,
  benchmarkSeatMap20kFrames,
  buildSeatGridRowsForSection,
  buildSeatMapScene,
  codeToSeatStatus,
  createWebGL2SeatRenderer,
  fitCameraToScene,
  generateArenaSeatMap20k,
  generateSolarisSeatMap,
  hitTestSeatAtScreenPoint,
  renderSeatMapCanvas2D,
  resolveLodLevel,
  setLocalSeatSelection,
  type SeatDeltaWireFrame,
  type SeatMapBenchmarkReport,
  type SeatMapCamera,
  type SeatMapRenderStats,
  type SeatMapScene,
  type SeatMapSeat,
  type WebGL2SeatRenderer,
} from "./seat-map-engine";

interface SeatMapLockedSelection {
  readonly seatLabels: readonly string[];
  readonly seatIds: readonly string[];
  readonly sessionId: string;
  readonly totalCents: number;
  readonly expiresAtIso: string;
}

export interface SeatMapPanelProps {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly maxSelectableSeats?: number;
  readonly onClose: () => void;
  readonly onAnnounce?: (message: string) => void;
  readonly onLockedSeatsChange?: (lock: SeatMapLockedSelection | null) => void;
}

const SEAT_SESSION_STORAGE_KEY = "ev_seat_session_id";
let memoryFallbackSeatSessionId: string | null = null;

function getOrCreateSeatSessionId(): string {
  const buildFresh = (): string => {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `sess_${crypto.randomUUID().replace(/-/g, "")}`;
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return `sess_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  };
  if (typeof window === "undefined") {
    memoryFallbackSeatSessionId ??= buildFresh();
    return memoryFallbackSeatSessionId;
  }
  try {
    const existing = window.sessionStorage.getItem(SEAT_SESSION_STORAGE_KEY);
    if (existing && /^[A-Za-z0-9_.:-]{12,128}$/.test(existing)) {
      return existing;
    }
    const created = buildFresh();
    window.sessionStorage.setItem(SEAT_SESSION_STORAGE_KEY, created);
    return created;
  } catch {
    memoryFallbackSeatSessionId ??= buildFresh();
    return memoryFallbackSeatSessionId;
  }
}

type SeatMapViewMode = "canvas" | "aria";
type SeatMapDatasetMode = "event" | "arena20k";

interface ActiveSeatLockClient {
  readonly seatLockId: string;
  readonly lockToken: string;
  readonly sessionId: string;
  readonly seatLabels: readonly string[];
  readonly expiresAtIso: string;
}

function resolveSeatApiBaseUrl(): string {
  const configured: unknown = import.meta.env.VITE_API_CORE_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.replace(/\/$/, "");
  }
  return "";
}

function resolveRealtimeWsBaseUrl(): string | null {
  const configured: unknown = import.meta.env.VITE_REALTIME_WS_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.replace(/\/$/, "");
  }
  return null;
}

function detectDocumentTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

function isSeatDeltaWireFrame(raw: unknown): raw is SeatDeltaWireFrame {
  if (!raw || typeof raw !== "object") return false;
  const t: unknown = Reflect.get(raw, "t");
  return t === "hello" || t === "seat_delta" || t === "resync_required" || t === "pong";
}

const VIEW_TABS: readonly TabItem<SeatMapViewMode>[] = [
  {
    value: "canvas",
    label: "Plano",
    icon: <Layers className="size-4" aria-hidden="true" />,
  },
  {
    value: "aria",
    label: "Teclado accesible (ARIA)",
    icon: <Keyboard className="size-4" aria-hidden="true" />,
  },
];

const LOD_LABELS: Readonly<Record<0 | 1 | 2, string>> = {
  0: "Secciones",
  1: "Filas",
  2: "Asientos",
};

export default function SeatMapPanel({
  eventId,
  eventTitle,
  venueName,
  maxSelectableSeats = 8,
  onClose,
  onAnnounce,
  onLockedSeatsChange,
}: SeatMapPanelProps) {
  const [viewMode, setViewMode] = useState<SeatMapViewMode>("canvas");
  const [benchEnabled, setBenchEnabled] = useState(false);
  const [datasetMode, setDatasetMode] = useState<SeatMapDatasetMode>("event");
  const [scene, setScene] = useState<SeatMapScene>(() => generateSolarisSeatMap(eventId));
  const [sceneRevision, setSceneRevision] = useState(0);
  const [selectedSectionId, setSelectedSectionId] = useState<string>(
    () => scene.sections[0]?.id ?? "sec-platea-vip",
  );
  const [selectedSeatLabels, setSelectedSeatLabels] = useState<readonly string[]>([]);
  const [activeLock, setActiveLock] = useState<ActiveSeatLockClient | null>(null);
  const [lockSubmitting, setLockSubmitting] = useState(false);
  const [lockAsyncState, setLockAsyncState] = useState<ButtonAsyncState>("idle");
  const [feedback, setFeedback] = useState<{
    readonly tone: "info" | "success" | "warning" | "danger";
    readonly title: string;
    readonly description: string;
  } | null>(null);
  const [liveStatus, setLiveStatus] = useState("");
  const [renderStats, setRenderStats] = useState<SeatMapRenderStats>({
    lod: 0,
    renderedCount: scene.sections.length,
    culledCount: scene.seats.length,
    totalSeats: scene.seats.length,
    frameMs: 0.8,
    fpsEstimate: 120,
    backend: "canvas2d",
  });
  const [benchmark, setBenchmark] = useState<SeatMapBenchmarkReport | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const webglRendererRef = useRef<WebGL2SeatRenderer | null>(null);
  const ctx2dRef = useRef<CanvasRenderingContext2D | null>(null);
  const scratchBufferRef = useRef<Int32Array>(new Int32Array(20_048));
  const cameraRef = useRef<SeatMapCamera>(fitCameraToScene(scene, 760, 400));
  const dragStateRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    originOffsetX: number;
    originOffsetY: number;
    moved: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    originOffsetX: 0,
    originOffsetY: 0,
    moved: false,
  });

  const announce = useCallback(
    (msg: string) => {
      setLiveStatus(msg);
      onAnnounce?.(msg);
    },
    [onAnnounce],
  );

  // Activar modo benchmark 20k y métricas FPS únicamente cuando se solicita explícitamente con ?bench=1
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    setBenchEnabled(params.get("bench") === "1");
  }, []);

  // Hidratar mapa de asientos en vivo desde GET /api/v1/events/:eventId/seat-map (conserva fixture local si offline/404)
  useEffect(() => {
    if (datasetMode !== "event") return;
    const controller = new AbortController();
    const apiBase = resolveSeatApiBaseUrl();
    const url = `${apiBase}/api/v1/events/${encodeURIComponent(eventId)}/seat-map`;
    void fetch(url, {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted || !res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return;
        }
        const payload: unknown = await res.json().catch(() => null);
        if (!payload || typeof payload !== "object") return;
        const rawSections: unknown = Reflect.get(payload, "sections");
        const rawSeats: unknown = Reflect.get(payload, "seats");
        const rawWidth: unknown = Reflect.get(payload, "width");
        const rawHeight: unknown = Reflect.get(payload, "height");
        const rawVenueName: unknown = Reflect.get(payload, "venueName");
        const rawStageLabel: unknown = Reflect.get(payload, "stageLabel");
        const rawSeq: unknown = Reflect.get(payload, "seq");
        if (
          !Array.isArray(rawSections) ||
          !Array.isArray(rawSeats) ||
          rawSections.length === 0 ||
          rawSeats.length === 0 ||
          typeof rawWidth !== "number" ||
          typeof rawHeight !== "number"
        ) {
          return;
        }
        const parsedSections = rawSections.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const id = Reflect.get(item, "id");
          const name = Reflect.get(item, "name");
          const kind = Reflect.get(item, "kind");
          const tierId = Reflect.get(item, "tierId");
          const priceCents = Reflect.get(item, "priceCents");
          const color = Reflect.get(item, "color");
          const bounds = Reflect.get(item, "bounds");
          if (
            typeof id !== "string" ||
            typeof name !== "string" ||
            (kind !== "seated" && kind !== "table" && kind !== "general") ||
            typeof tierId !== "string" ||
            typeof priceCents !== "number" ||
            typeof color !== "string" ||
            !bounds ||
            typeof bounds !== "object"
          ) {
            return [];
          }
          const bx = Reflect.get(bounds, "x");
          const by = Reflect.get(bounds, "y");
          const bw = Reflect.get(bounds, "width");
          const bh = Reflect.get(bounds, "height");
          if (
            typeof bx !== "number" ||
            typeof by !== "number" ||
            typeof bw !== "number" ||
            typeof bh !== "number"
          ) {
            return [];
          }
          return [{ id, name, kind, tierId, priceCents, color, bounds: { x: bx, y: by, width: bw, height: bh } }];
        });
        const parsedSeats: SeatMapSeat[] = rawSeats.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const id = Reflect.get(item, "id");
          const label = Reflect.get(item, "label");
          const sectionId = Reflect.get(item, "sectionId");
          const row = Reflect.get(item, "row");
          const num = Reflect.get(item, "number");
          const x = Reflect.get(item, "x");
          const y = Reflect.get(item, "y");
          const tierId = Reflect.get(item, "tierId");
          const priceCents = Reflect.get(item, "priceCents");
          const status = Reflect.get(item, "status");
          if (
            typeof id !== "string" ||
            typeof label !== "string" ||
            typeof sectionId !== "string" ||
            typeof row !== "string" ||
            (typeof num !== "string" && typeof num !== "number") ||
            typeof x !== "number" ||
            typeof y !== "number" ||
            typeof tierId !== "string" ||
            typeof priceCents !== "number"
          ) {
            return [];
          }
          const safeStatus =
            status === "held" || status === "sold" ? status : ("available" as const);
          return [{ id, label, sectionId, row, number: num, x, y, tierId, priceCents, status: safeStatus }];
        });
        if (parsedSections.length === 0 || parsedSeats.length === 0) return;
        const hydrated = buildSeatMapScene({
          eventId,
          venueName: typeof rawVenueName === "string" && rawVenueName.trim() ? rawVenueName : venueName,
          stageLabel: typeof rawStageLabel === "string" && rawStageLabel.trim() ? rawStageLabel : "ESCENARIO",
          width: rawWidth,
          height: rawHeight,
          seq: typeof rawSeq === "number" ? rawSeq : 1,
          sections: parsedSections,
          seats: parsedSeats,
        });
        setScene(hydrated);
        setSelectedSectionId(hydrated.sections[0]?.id ?? "");
        const canvas = canvasRef.current;
        cameraRef.current = fitCameraToScene(
          hydrated,
          canvas?.clientWidth || 760,
          canvas?.clientHeight || 400,
        );
        setSceneRevision((r) => r + 1);
      })
      .catch(() => {
        // Sin conexión con api-core: conservar mapa local
      });

    return () => controller.abort();
  }, [datasetMode, eventId, venueName]);

  // Sincronizar escena si cambia eventId o datasetMode
  const switchDataset = useCallback(
    (nextMode: SeatMapDatasetMode) => {
      const nextScene =
        nextMode === "arena20k"
          ? generateArenaSeatMap20k(eventId)
          : generateSolarisSeatMap(eventId);
      setDatasetMode(nextMode);
      setScene(nextScene);
      setSelectedSectionId(nextScene.sections[0]?.id ?? "");
      setSelectedSeatLabels([]);
      setActiveLock(null);
      onLockedSeatsChange?.(null);
      setFeedback(null);
      setBenchmark(null);
      const canvas = canvasRef.current;
      const w = canvas?.clientWidth || 760;
      const h = canvas?.clientHeight || 400;
      cameraRef.current = fitCameraToScene(nextScene, w, h);
      setSceneRevision((r) => r + 1);
      announce(
        nextMode === "arena20k"
          ? "Modo Arena 20,000 asientos cargado con culling espacial LOD."
          : `Mapa de ${venueName} cargado con ${nextScene.seats.length} localidades.`,
      );
    },
    [announce, eventId, venueName],
  );

  // Suscripción opcional a deltas WebSocket de FanOutShardDO (solo cuando VITE_REALTIME_WS_URL está configurado)
  useEffect(() => {
    const wsBase = resolveRealtimeWsBaseUrl();
    if (!wsBase || typeof WebSocket === "undefined") return;
    const url = `${wsBase}/ws?channel=seat_map&eventId=${encodeURIComponent(eventId)}&since=${scene.seq}`;
    const socket = new WebSocket(url);

    socket.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const parsed: unknown = JSON.parse(ev.data);
        if (!isSeatDeltaWireFrame(parsed)) return;
        const applied = applySeatMapDelta(scene, parsed);
        if (applied.resyncRequired) {
          const rebuilt = buildSeatMapScene({
            eventId: scene.eventId,
            venueName: scene.venueName,
            stageLabel: scene.stageLabel,
            width: scene.width,
            height: scene.height,
            seq: applied.seq,
            sections: scene.sections,
            seats: scene.seats,
          });
          setScene(rebuilt);
          setSceneRevision((r) => r + 1);
          return;
        }
        if (applied.applied && applied.updatedSeatIds.length > 0) {
          setSceneRevision((r) => r + 1);
        }
      } catch {
        // Ignorar frame malformado del socket
      }
    };

    return () => {
      socket.close(1000, "panel_closed");
    };
  }, [eventId, scene]);

  const drawNow = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const cssWidth = Math.max(260, Math.round(canvas.clientWidth || 760));
    const cssHeight = Math.max(240, Math.round(canvas.clientHeight || 400));

    if (canvas.width !== cssWidth || canvas.height !== cssHeight) {
      canvas.width = cssWidth;
      canvas.height = cssHeight;
      cameraRef.current = {
        ...cameraRef.current,
        viewportWidth: cssWidth,
        viewportHeight: cssHeight,
      };
    }

    const theme = detectDocumentTheme();
    if (scratchBufferRef.current.length < scene.seats.length) {
      scratchBufferRef.current = new Int32Array(scene.seats.length);
    }

    // Preferir Canvas 2D con etiquetas legibles o WebGL2 hardware-only cuando se inicializó
    if (webglRendererRef.current) {
      const stats = webglRendererRef.current.render(
        scene,
        cameraRef.current,
        theme,
        scratchBufferRef.current,
      );
      setRenderStats(stats);
      return;
    }

    const ctx = ctx2dRef.current;
    if (!ctx) return;
    const stats = renderSeatMapCanvas2D(ctx, scene, cameraRef.current, theme, scratchBufferRef.current);
    setRenderStats(stats);
  }, [scene]);

  // Inicializar contexto de render del canvas al entrar en vista visual
  useEffect(() => {
    if (viewMode !== "canvas") return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Intentar WebGL2 solo en modo 20k si la GPU no es software rasterizer; en evento estándar usar Canvas 2D con etiquetas
    let activeWebgl: WebGL2SeatRenderer | null = null;
    if (!ctx2dRef.current && datasetMode === "arena20k") {
      try {
        const gl = canvas.getContext("webgl2", { antialias: false, powerPreference: "high-performance" });
        if (gl) {
          activeWebgl = createWebGL2SeatRenderer(gl);
        }
      } catch {
        activeWebgl = null;
      }
    }

    if (activeWebgl) {
      webglRendererRef.current = activeWebgl;
    } else {
      webglRendererRef.current = null;
      ctx2dRef.current = canvas.getContext("2d");
    }

    const w = Math.max(260, Math.round(canvas.clientWidth || 760));
    const h = Math.max(240, Math.round(canvas.clientHeight || 400));
    cameraRef.current = fitCameraToScene(scene, w, h);
    drawNow();

    // Si estamos en modo Arena 20k, ejecutar automáticamente benchmark multi-LOD en Canvas 2D
    if (datasetMode === "arena20k" && ctx2dRef.current) {
      const report = benchmarkSeatMap20kFrames(scene, cameraRef.current, ctx2dRef.current, 12);
      setBenchmark(report);
      // Re-dibujar vista ajustada limpia tras perfilar
      drawNow();
    }

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            drawNow();
          })
        : null;
    observer?.observe(canvas);

    return () => {
      observer?.disconnect();
      if (activeWebgl) {
        activeWebgl.dispose();
        webglRendererRef.current = null;
      }
    };
  }, [datasetMode, drawNow, scene, viewMode]);

  // Re-dibujar al cambiar selección o deltas
  useEffect(() => {
    if (viewMode === "canvas") {
      drawNow();
    }
  }, [drawNow, sceneRevision, viewMode]);

  const toggleSeatByLabel = useCallback(
    (label: string) => {
      const idx = scene.seatLabelToIndex.get(label.toUpperCase());
      if (idx === undefined) return;
      const currentStatus = codeToSeatStatus(scene.seatStatusCode[idx]!);

      if (currentStatus === "sold" || currentStatus === "held") {
        announce(`Asiento ${label} no está disponible.`);
        return;
      }

      if (currentStatus === "selected") {
        setLocalSeatSelection(scene, label, false);
        setSelectedSeatLabels((prev) => prev.filter((item) => item !== label));
        setSceneRevision((r) => r + 1);
        announce(`Asiento ${label} quitado de tu selección.`);
        return;
      }

      if (selectedSeatLabels.length >= maxSelectableSeats) {
        setFeedback({
          tone: "warning",
          title: `Máximo ${maxSelectableSeats} asientos por reserva`,
          description: "Quita un asiento antes de seleccionar otro.",
        });
        announce(`Límite de ${maxSelectableSeats} asientos alcanzado.`);
        return;
      }

      const updated = setLocalSeatSelection(scene, label, true);
      if (updated) {
        setSelectedSeatLabels((prev) => (prev.includes(updated.label) ? prev : [...prev, updated.label]));
        setFeedback(null);
        setSceneRevision((r) => r + 1);
        announce(
          `Asiento ${updated.label} seleccionado (${formatMxnCents(cents(updated.priceCents))}).`,
        );
      }
    },
    [announce, maxSelectableSeats, scene, selectedSeatLabels.length],
  );

  const handleZoomBy = useCallback(
    (factor: number, stepAcrossLod = false) => {
      const cam = cameraRef.current;
      let targetZoom = cam.zoom * factor;
      if (stepAcrossLod && factor > 1) {
        if (cam.zoom < 1.15) targetZoom = Math.max(targetZoom, 1.25);
        else if (cam.zoom < 2.1) targetZoom = Math.max(targetZoom, 2.25);
      } else if (stepAcrossLod && factor < 1) {
        if (cam.zoom >= 2.1) targetZoom = Math.min(targetZoom, 1.5);
        else if (cam.zoom >= 1.15) targetZoom = Math.min(targetZoom, 0.85);
      }
      const nextZoom = Math.max(0.15, Math.min(4.2, targetZoom));
      const cx = cam.viewportWidth / 2;
      const cy = cam.viewportHeight / 2;
      const worldCx = (cx - cam.offsetX) / cam.zoom;
      const worldCy = (cy - cam.offsetY) / cam.zoom;
      cameraRef.current = {
        ...cam,
        zoom: nextZoom,
        offsetX: cx - worldCx * nextZoom,
        offsetY: cy - worldCy * nextZoom,
      };
      drawNow();
    },
    [drawNow],
  );

  const handleResetView = useCallback(() => {
    const canvas = canvasRef.current;
    const w = Math.max(260, Math.round(canvas?.clientWidth || 760));
    const h = Math.max(240, Math.round(canvas?.clientHeight || 400));
    cameraRef.current = fitCameraToScene(scene, w, h);
    drawNow();
  }, [drawNow, scene]);

  const handleRun20kBenchmark = useCallback(() => {
    const targetScene = datasetMode === "arena20k" ? scene : generateArenaSeatMap20k(eventId);
    if (datasetMode !== "arena20k") {
      switchDataset("arena20k");
      return;
    }
    const ctx = ctx2dRef.current ?? canvasRef.current?.getContext("2d") ?? null;
    if (!ctx) return;
    const report = benchmarkSeatMap20kFrames(targetScene, cameraRef.current, ctx, 15);
    setBenchmark(report);
    drawNow();
    announce(
      `Perfil 20,000 asientos: promedio ${report.avgFrameMs} ms por frame (${report.fps} FPS).`,
    );
  }, [announce, datasetMode, drawNow, eventId, scene, switchDataset]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStateRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originOffsetX: cameraRef.current.offsetX,
      originOffsetY: cameraRef.current.offsetY,
      moved: false,
    };
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current;
    if (!drag.active || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      drag.moved = true;
    }
    cameraRef.current = {
      ...cameraRef.current,
      offsetX: drag.originOffsetX + dx,
      offsetY: drag.originOffsetY + dy,
    };
    drawNow();
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current;
    if (!drag.active || drag.pointerId !== e.pointerId) return;
    drag.active = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (drag.moved) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    // Si el usuario hace clic en LOD 0/1, acercar directamente hacia esa zona para inspeccionar asientos
    if (resolveLodLevel(cameraRef.current.zoom) < 2) {
      const worldX = (sx - cameraRef.current.offsetX) / cameraRef.current.zoom;
      const worldY = (sy - cameraRef.current.offsetY) / cameraRef.current.zoom;
      const targetZoom = 2.35;
      cameraRef.current = {
        ...cameraRef.current,
        zoom: targetZoom,
        offsetX: cameraRef.current.viewportWidth / 2 - worldX * targetZoom,
        offsetY: cameraRef.current.viewportHeight / 2 - worldY * targetZoom,
      };
      drawNow();
      announce("Acercando mapa al nivel de asientos individuales.");
      return;
    }

    const hit = hitTestSeatAtScreenPoint(scene, cameraRef.current, sx, sy);
    if (hit) {
      toggleSeatByLabel(hit.label);
    }
  };

  // Listener nativo non-passive para wheel (evita error de consola en Chromium y bloquea scroll al hacer zoom)
  useEffect(() => {
    if (viewMode !== "canvas") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onNativeWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 0.85;
      handleZoomBy(factor);
    };
    canvas.addEventListener("wheel", onNativeWheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", onNativeWheel);
    };
  }, [handleZoomBy, viewMode]);

  const handleConfirmSeatLock = async () => {
    if (selectedSeatLabels.length === 0 || lockSubmitting) return;
    setLockSubmitting(true);
    setLockAsyncState("loading");
    setFeedback(null);

    try {
      const apiBase = resolveSeatApiBaseUrl();
      const clientSessionId = getOrCreateSeatSessionId();
      const res = await fetch(`${apiBase}/api/v1/events/${encodeURIComponent(eventId)}/seats/lock`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Id": clientSessionId,
        },
        body: JSON.stringify({ seatIds: selectedSeatLabels }),
      });

      const payload: unknown = await res.json().catch(() => null);
      if (res.status === 201 && payload && typeof payload === "object") {
        const seatLockId = String(Reflect.get(payload, "seatLockId") ?? "");
        const lockToken = String(Reflect.get(payload, "lockToken") ?? "");
        const sessionId = String(Reflect.get(payload, "sessionId") ?? clientSessionId);
        const expiresAtIso = String(Reflect.get(payload, "expiresAtIso") ?? "");
        const rawSeatIds: unknown = Reflect.get(payload, "seatIds");
        const parsedSeatIds = Array.isArray(rawSeatIds)
          ? rawSeatIds.filter((v): v is string => typeof v === "string")
          : [];
        setActiveLock({
          seatLockId,
          lockToken,
          sessionId,
          seatLabels: [...selectedSeatLabels],
          expiresAtIso,
        });
        onLockedSeatsChange?.({
          seatLabels: [...selectedSeatLabels],
          seatIds: parsedSeatIds,
          sessionId,
          totalCents: totalSelectedCents,
          expiresAtIso,
        });
        setLockAsyncState("success");
        setFeedback({
          tone: "success",
          title: `Asientos bloqueados 10 min: ${selectedSeatLabels.join(", ")}`,
          description: "Tus asientos están protegidos en tiempo real mientras completas el pago.",
        });
        announce(`Bloqueo confirmado por 10 minutos para ${selectedSeatLabels.join(", ")}.`);
      } else if (res.status === 409) {
        setLockAsyncState("idle");
        setFeedback({
          tone: "danger",
          title: "Uno de los asientos acaba de ser tomado",
          description: "El mapa se actualizó; elige otro asiento disponible.",
        });
        announce("Conflicto 409: uno de los asientos seleccionados ya fue tomado.");
      } else {
        setLockAsyncState("idle");
        setFeedback({
          tone: "warning",
          title: "No se pudo confirmar el bloqueo en el servidor",
          description: "Intenta de nuevo en unos segundos.",
        });
      }
    } catch {
      setLockAsyncState("idle");
      setFeedback({
        tone: "warning",
        title: "Sin conexión al servicio de bloqueos",
        description: "Verifica tu conexión y vuelve a intentar.",
      });
    } finally {
      setLockSubmitting(false);
    }
  };

  const handleReleaseSeatLocks = async () => {
    if (!activeLock || lockSubmitting) return;
    setLockSubmitting(true);
    try {
      const apiBase = resolveSeatApiBaseUrl();
      const failedLabels: string[] = [];
      for (const label of activeLock.seatLabels) {
        try {
          const res = await fetch(
            `${apiBase}/api/v1/events/${encodeURIComponent(eventId)}/seats/lock/${encodeURIComponent(label)}`,
            {
              method: "DELETE",
              credentials: "include",
              headers: {
                "X-Lock-Token": activeLock.lockToken,
                "X-Session-Id": activeLock.sessionId,
              },
            },
          );
          await res.body?.cancel().catch(() => undefined);
          if (!res.ok && res.status !== 404) {
            failedLabels.push(label);
            continue;
          }
          setLocalSeatSelection(scene, label, false);
        } catch {
          failedLabels.push(label);
        }
      }
      if (failedLabels.length > 0) {
        setSceneRevision((r) => r + 1);
        setFeedback({
          tone: "danger",
          title: "No se pudieron liberar todos los asientos",
          description: `El servidor no confirmó la liberación de: ${failedLabels.join(", ")}. Intenta de nuevo en unos segundos.`,
        });
        announce("Error al liberar los asientos bloqueados en el servidor.");
        return;
      }
      setActiveLock(null);
      setLockAsyncState("idle");
      setSelectedSeatLabels([]);
      onLockedSeatsChange?.(null);
      setSceneRevision((r) => r + 1);
      setFeedback({
        tone: "info",
        title: "Asientos liberados",
        description: "Los asientos regresaron al mapa interactivo.",
      });
      announce("Asientos liberados y disponibles nuevamente.");
    } finally {
      setLockSubmitting(false);
    }
  };

  const sectionOptions: readonly SelectOption[] = useMemo(
    () =>
      scene.sections.map((sec) => ({
        value: sec.id,
        label: `${sec.name} · ${formatMxnCents(cents(sec.priceCents))} (${sec.availableCount} disp.)`,
      })),
    [scene, sceneRevision],
  );

  const ariaRows = useMemo(
    () => buildSeatGridRowsForSection(scene, selectedSectionId, 6, 16),
    [scene, selectedSectionId, sceneRevision],
  );

  const selectedSeatsDetail: readonly SeatMapSeat[] = useMemo(() => {
    const out: SeatMapSeat[] = [];
    for (const label of selectedSeatLabels) {
      const idx = scene.seatLabelToIndex.get(label.toUpperCase());
      if (idx !== undefined) out.push(scene.seats[idx]!);
    }
    return out;
  }, [scene, selectedSeatLabels]);

  const totalSelectedCents = useMemo(
    () => selectedSeatsDetail.reduce((sum, s) => sum + s.priceCents, 0),
    [selectedSeatsDetail],
  );

  const handleGridToggleSeat = useCallback(
    (item: SeatItem) => {
      toggleSeatByLabel(item.id);
    },
    [toggleSeatByLabel],
  );

  return (
    <Surface
      elevation="low"
      data-testid="seat-map-panel"
      aria-labelledby="seat-map-panel-heading"
      className="ev-stage-enter min-w-0 space-y-5 p-4 sm:p-5"
      style={{
        contentVisibility: "auto",
        containIntrinsicSize: "auto 640px",
      }}
    >
      <p role="status" aria-live="polite" aria-atomic="true" className="ev-sr-only">
        {liveStatus}
      </p>

      {/* Encabezado limpio sin jerga técnica */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--ev-outline-variant)] pb-4">
        <div className="min-w-0 flex-1 space-y-1">
          <h3
            id="seat-map-panel-heading"
            className="m-0 text-lg font-bold tracking-tight text-[var(--ev-on-bg)]"
            style={{ fontFamily: "var(--ev-font-display)" }}
          >
            Elige tus asientos · {eventTitle}
          </h3>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            {scene.venueName} · {scene.seats.length.toLocaleString("es-MX")} localidades disponibles
          </p>
        </div>

        <Button
          variant="surface"
          size="sm"
          shape="pill"
          onClick={onClose}
          leftIcon={<X className="size-4" aria-hidden="true" />}
          aria-label="Cerrar mapa de asientos"
        >
          Cerrar
        </Button>
      </div>

      {/* Selector de vista (Visual LOD vs Teclado ARIA) y Perfil 20k solo bajo ?bench=1 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          label="Modo de exploración del mapa de asientos"
          items={VIEW_TABS}
          value={viewMode}
          onChange={setViewMode}
          size="sm"
        />

        {benchEnabled ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={datasetMode === "event" ? "primary" : "surface"}
              size="sm"
              data-testid="seat-map-mode-event"
              onClick={() => switchDataset("event")}
            >
              Plano del evento
            </Button>
            <Button
              variant={datasetMode === "arena20k" ? "primary" : "surface"}
              size="sm"
              data-testid="seat-map-mode-20k"
              onClick={() => switchDataset("arena20k")}
            >
              Arena 20,000 asientos
            </Button>
          </div>
        ) : null}
      </div>

      {feedback ? (
        <Banner
          tone={feedback.tone}
          title={feedback.title}
          description={feedback.description}
          onDismiss={() => setFeedback(null)}
        />
      ) : null}

      {/* Modo 1: Canvas LOD / WebGL2 */}
      {viewMode === "canvas" ? (
        <div className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Chip tone="neutral" mono>
                {LOD_LABELS[renderStats.lod]}
              </Chip>
              {benchEnabled ? (
                <span
                  data-testid="seat-map-fps-meter"
                  data-total-seats={String(benchmark?.totalSeats ?? renderStats.totalSeats)}
                  data-frame-ms={String(benchmark?.avgFrameMs ?? Number(renderStats.frameMs.toFixed(2)))}
                  data-fps={String(benchmark?.fps ?? Math.round(renderStats.fpsEstimate))}
                  className="ev-tabular font-medium text-[var(--ev-on-bg)]"
                >
                  {benchmark
                    ? `20k benchmark: ${benchmark.avgFrameMs} ms/frame · ${benchmark.fps} FPS`
                    : `${renderStats.frameMs.toFixed(2)} ms/frame · ${Math.round(renderStats.fpsEstimate)} FPS (${renderStats.renderedCount} visibles)`}
                </span>
              ) : (
                <span className="text-[var(--ev-secondary)]">
                  Toca una zona o acerca para elegir asientos
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant="surface"
                size="sm"
                onClick={() => handleZoomBy(1.45, true)}
                aria-label="Acercar mapa"
                leftIcon={<Plus className="size-3.5" aria-hidden="true" />}
              >
                Acercar
              </Button>
              <Button
                variant="surface"
                size="sm"
                onClick={() => handleZoomBy(0.7, true)}
                aria-label="Alejar mapa"
                leftIcon={<Minus className="size-3.5" aria-hidden="true" />}
              >
                Alejar
              </Button>
              <Button
                variant="surface"
                size="sm"
                onClick={handleResetView}
                aria-label="Ajustar vista completa"
                leftIcon={<Maximize2 className="size-3.5" aria-hidden="true" />}
              >
                Ajustar
              </Button>
              {benchEnabled && datasetMode === "arena20k" ? (
                <Button
                  variant="tonal"
                  size="sm"
                  data-testid="seat-map-run-benchmark"
                  onClick={handleRun20kBenchmark}
                >
                  Medir 20k FPS
                </Button>
              ) : null}
            </div>
          </div>

          <div className="overflow-hidden rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)]">
            <canvas
              ref={canvasRef}
              data-testid="seat-map-canvas"
              role="img"
              aria-label={`Plano visual interactivo de ${scene.venueName} con ${scene.seats.length} asientos. Para navegar por teclado usa la pestaña Teclado accesible ARIA.`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              className="block h-[22rem] w-full max-w-full cursor-grab touch-none select-none active:cursor-grabbing sm:h-[26rem]"
            />
          </div>

          <SeatLegend />
        </div>
      ) : (
        /* Modo 2: Fallback 100% accesible por teclado con @eventos/ui SeatGrid */
        <div className="min-w-0 space-y-4" data-testid="seat-map-aria-fallback">
          <div className="grid gap-3 sm:grid-cols-2 sm:items-end">
            <div className="min-w-0">
              <Select
                id="seat-map-aria-section"
                name="seatSection"
                label="Sección del recinto"
                options={sectionOptions}
                value={selectedSectionId}
                onChange={(e) => setSelectedSectionId(e.target.value)}
                hint="Usa flechas (← ↑ ↓ →) para recorrer asientos y Enter o Espacio para seleccionar."
              />
            </div>
            <div className="flex flex-wrap items-center justify-start gap-2 sm:justify-end">
              <Chip tone="neutral" mono>
                Tab → Flechas → Enter
              </Chip>
            </div>
          </div>

          <div className="rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3 sm:p-4">
            <SeatGrid
              label={`Mapa accesible de asientos — ${scene.venueName}`}
              stageLabel={scene.stageLabel}
              rows={ariaRows}
              onToggleSeat={handleGridToggleSeat}
            />
          </div>

          <SeatLegend />
        </div>
      )}

      {/* Barra de resumen y bloqueo atómico */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3.5">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="m-0 text-xs font-semibold text-[var(--ev-on-bg)]">
            {selectedSeatsDetail.length === 0 ? (
              "Selecciona asientos en el plano o por teclado"
            ) : (
              <>
                <SlotText
                  text={`${selectedSeatsDetail.length} ${selectedSeatsDetail.length === 1 ? "asiento" : "asientos"}`}
                  tabular
                  durationMs={150}
                  staggerMs={10}
                />
                {`: ${selectedSeatLabels.join(", ")}`}
              </>
            )}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            Subtotal:{" "}
            <strong className="text-[var(--ev-on-bg)]">
              <SlotText
                text={formatMxnCents(cents(totalSelectedCents))}
                tabular
                durationMs={160}
                staggerMs={10}
              />
            </strong>
            {activeLock ? ` · Reserva activa (${activeLock.seatLockId.slice(0, 8)})` : " · Reserva 10 min"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeLock ? (
            <Button
              variant="surface"
              size="sm"
              shape="pill"
              loading={lockSubmitting}
              onClick={handleReleaseSeatLocks}
              data-testid="seat-map-release-lock"
            >
              Liberar bloqueo
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              shape="pill"
              depth="bright"
              motion="spring-pop"
              ripple
              disabled={selectedSeatLabels.length === 0}
              asyncState={lockAsyncState}
              loadingText="Bloqueando…"
              successText="Bloqueados"
              onClick={handleConfirmSeatLock}
              data-testid="seat-map-confirm-lock"
            >
              Bloquear asientos (10 min)
            </Button>
          )}
        </div>
      </div>
    </Surface>
  );
}
