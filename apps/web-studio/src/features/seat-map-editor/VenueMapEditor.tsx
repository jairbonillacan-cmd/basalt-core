/**
 * F2-001 — Editor Visual de Venues para Promoter Studio (`data-motion="studio"`, `0ms`).
 * - Cumple `remove-animations` (cero animaciones decorativas, `ripple={false} motion="none"`).
 * - Crea secciones y genera filas/asientos/mesas VIP en lote con precios `Cents` enteros.
 * - Previsualización interactiva Canvas 2D + vista accesible ARIA `<SeatGrid>`.
 * - Validación estricta y exportación JSON compatible 1:1 con `PUT /api/v1/studio/orgs/:orgId/events/:eventId/venue-map`.
 */

import {
  Banner,
  Button,
  Chip,
  CopyButton,
  Input,
  SeatGrid,
  SeatLegend,
  Select,
  Surface,
  Tabs,
  type SeatItem,
  type SelectOption,
  type TabItem,
} from "@eventos/ui";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { apiSaveVenueMap } from "../studio/studio-api";
import {
  formatCentsForPesosInput,
  formatIntegerCount,
  formatMxnCents,
  parsePesosInputToCents,
  useStudioWorkspace,
} from "../studio/studio-data";
import {
  VENUE_COLOR_OPTIONS,
  VENUE_SECTION_KIND_OPTIONS,
  addVenueSection,
  buildEditorSeatGridRows,
  createInitialVenueDraft,
  exportVenueMapPayload,
  removeVenueSection,
  updateVenueSectionPrice,
  validateVenueMapDraft,
  type VenueEditorSeat,
  type VenueEditorSectionKind,
  type VenueMapDraft,
} from "./venue-editor-model";

type PreviewTab = "canvas" | "aria";

const PREVIEW_TABS: readonly TabItem<PreviewTab>[] = [
  { value: "canvas", label: "Vista plano Canvas" },
  { value: "aria", label: "Vista teclado ARIA" },
];

function detectStudioTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

export function VenueMapEditor() {
  const { workspace, syncMode, syncError, waitUntilSynced } = useStudioWorkspace();
  const [draft, setDraft] = useState<VenueMapDraft>(() => createInitialVenueDraft());
  const [savingToServer, setSavingToServer] = useState(false);

  // MEDIUM-4: Vincular el plano al evento activo de la organización (o ?eventId=) en lugar de UUID fijo
  useEffect(() => {
    const params =
      typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
    const requestedEventId = params?.get("eventId")?.trim() ?? "";
    const matchedEvent =
      (requestedEventId
        ? workspace.events.find((ev) => ev.id === requestedEventId)
        : undefined) ?? workspace.events[0];
    if (!matchedEvent) return;
    if (syncMode !== "api" && !requestedEventId) return;
    setDraft((prev) =>
      prev.eventId === matchedEvent.id
        ? prev
        : {
            ...prev,
            eventId: matchedEvent.id,
            eventTitle: matchedEvent.title,
            venueName: matchedEvent.venueName,
          },
    );
  }, [syncMode, workspace.events]);
  const [previewTab, setPreviewTab] = useState<PreviewTab>("canvas");
  const [activeAriaSectionId, setActiveAriaSectionId] = useState<string>(
    () => draft.sections[0]?.id ?? "",
  );
  const [inspectedSeat, setInspectedSeat] = useState<VenueEditorSeat | null>(null);

  // Formulario para agregar nueva sección en lote
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<VenueEditorSectionKind>("seated");
  const [newPricePesos, setNewPricePesos] = useState("1200");
  const [newRowPrefix, setNewRowPrefix] = useState("V");
  const [newRowsCount, setNewRowsCount] = useState("3");
  const [newSeatsPerRow, setNewSeatsPerRow] = useState("10");
  const [newColor, setNewColor] = useState("#00C853");

  // Edición de precio por sección
  const [priceInputs, setPriceInputs] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const sec of draft.sections) {
      initial[sec.id] = formatCentsForPesosInput(sec.priceCents);
    }
    return initial;
  });

  const [banner, setBanner] = useState<{
    readonly tone: "info" | "success" | "warning" | "danger";
    readonly title: string;
    readonly description: string;
  } | null>(null);
  const [liveStatus, setLiveStatus] = useState("");

  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const validation = useMemo(() => validateVenueMapDraft(draft), [draft]);
  const exportedJson = useMemo(
    () => JSON.stringify(exportVenueMapPayload(draft), null, 2),
    [draft],
  );

  // Asegurar que activeAriaSectionId siempre apunte a una sección existente
  const resolvedAriaSectionId = draft.sections.some((s) => s.id === activeAriaSectionId)
    ? activeAriaSectionId
    : (draft.sections[0]?.id ?? "");

  const ariaSectionOptions: readonly SelectOption[] = useMemo(
    () =>
      draft.sections.map((sec) => ({
        value: sec.id,
        label: `${sec.name} · ${formatMxnCents(sec.priceCents)} (${sec.rowsCount * sec.seatsPerRow} loc.)`,
      })),
    [draft.sections],
  );

  const ariaRows = useMemo(
    () => (resolvedAriaSectionId ? buildEditorSeatGridRows(draft, resolvedAriaSectionId) : []),
    [draft, resolvedAriaSectionId],
  );

  // Render Canvas 2D instantáneo (0ms, sin animaciones)
  useEffect(() => {
    if (previewTab !== "canvas") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const cssW = Math.max(280, Math.round(canvas.clientWidth || 720));
    const cssH = Math.max(260, Math.round(canvas.clientHeight || 400));
    canvas.width = cssW;
    canvas.height = cssH;

    const theme = detectStudioTheme();
    const isLight = theme === "light";
    const bg = isLight ? "#f5f3f6" : "#070708";
    const cardBg = isLight ? "#ffffff" : "#101012";
    const textFg = isLight ? "#17171b" : "#ecebef";
    const stageBg = isLight ? "#e5e3e9" : "#17171a";
    const stageStroke = isLight ? "#75777e" : "#3a3a42";

    const pad = 20;
    const scale = Math.min((cssW - pad * 2) / draft.width, (cssH - pad * 2) / draft.height);
    const offsetX = (cssW - draft.width * scale) / 2;
    const offsetY = (cssH - draft.height * scale) / 2;

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cssW, cssH);

    // Escenario
    const stageW = Math.min(draft.width * 0.56, 560) * scale;
    const stageH = Math.max(22, 48 * scale);
    const stageX = offsetX + (draft.width * scale - stageW) / 2;
    const stageY = offsetY + 24 * scale;
    ctx.fillStyle = stageBg;
    ctx.strokeStyle = stageStroke;
    ctx.lineWidth = 1.5;
    ctx.fillRect(stageX, stageY, stageW, stageH);
    ctx.strokeRect(stageX, stageY, stageW, stageH);
    ctx.fillStyle = textFg;
    ctx.font = `600 11px "DM Sans", system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(draft.stageLabel, stageX + stageW / 2, stageY + stageH / 2);

    // Secciones
    for (const sec of draft.sections) {
      const sx = offsetX + sec.bounds.x * scale;
      const sy = offsetY + sec.bounds.y * scale;
      const sw = sec.bounds.width * scale;
      const sh = sec.bounds.height * scale;
      ctx.fillStyle = cardBg;
      ctx.fillRect(sx, sy, sw, sh);
      ctx.strokeStyle = sec.color;
      ctx.lineWidth = 1.75;
      ctx.strokeRect(sx, sy, sw, sh);

      ctx.fillStyle = textFg;
      ctx.font = `600 11px "DM Sans", system-ui, sans-serif`;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(`${sec.name} · ${formatMxnCents(sec.priceCents)}`, sx + 8, sy + 6, Math.max(40, sw - 16));
    }

    // Asientos y mesas
    const seatR = Math.max(3, Math.min(7, 10 * scale));
    for (const seat of draft.seats) {
      const sx = offsetX + seat.x * scale;
      const sy = offsetY + seat.y * scale;
      const isSelected = inspectedSeat?.id === seat.id;
      const sec = draft.sections.find((s) => s.id === seat.sectionId);
      ctx.fillStyle = isSelected ? "#00C853" : (sec?.color ?? textFg);
      ctx.fillRect(sx - seatR, sy - seatR, seatR * 2, seatR * 2);
    }
  }, [draft, inspectedSeat, previewTab]);

  const handleCanvasClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const clickX = event.clientX - rect.left;
    const clickY = event.clientY - rect.top;
    const pad = 20;
    const scale = Math.min((rect.width - pad * 2) / draft.width, (rect.height - pad * 2) / draft.height);
    const offsetX = (rect.width - draft.width * scale) / 2;
    const offsetY = (rect.height - draft.height * scale) / 2;
    const worldX = (clickX - offsetX) / Math.max(0.05, scale);
    const worldY = (clickY - offsetY) / Math.max(0.05, scale);

    let best: VenueEditorSeat | null = null;
    let bestDistSq = 36 * 36;
    for (const seat of draft.seats) {
      const dx = seat.x - worldX;
      const dy = seat.y - worldY;
      const d2 = dx * dx + dy * dy;
      if (d2 <= bestDistSq) {
        bestDistSq = d2;
        best = seat;
      }
    }
    if (best) {
      setInspectedSeat(best);
      setLiveStatus(
        `Asiento ${best.label} inspeccionado: ${formatMxnCents(best.priceCents)} en (${best.x}, ${best.y}).`,
      );
    }
  };

  const handleAddSection = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsedCents = parsePesosInputToCents(newPricePesos);
    if (parsedCents === null) {
      setBanner({
        tone: "danger",
        title: "Precio MXN inválido",
        description: "Ingresa un monto válido en pesos (ej. 1200 o 1200.50).",
      });
      return;
    }
    const rowsInt = Number.parseInt(newRowsCount.trim(), 10);
    const perRowInt = Number.parseInt(newSeatsPerRow.trim(), 10);

    const res = addVenueSection(draft, {
      name: newName,
      kind: newKind,
      priceCents: parsedCents,
      color: newColor,
      rowPrefix: newRowPrefix,
      rowsCount: rowsInt,
      seatsPerRow: perRowInt,
    });

    if (!res.ok) {
      setBanner({
        tone: "danger",
        title: "No se pudo agregar la sección",
        description: res.error,
      });
      return;
    }

    setDraft(res.draft);
    setPriceInputs((prev) => ({
      ...prev,
      [res.section.id]: formatCentsForPesosInput(res.section.priceCents),
    }));
    setActiveAriaSectionId(res.section.id);
    setNewName("");
    setNewRowPrefix(String.fromCharCode(65 + ((res.draft.sections.length + 10) % 26)));
    setBanner({
      tone: "success",
      title: `Sección "${res.section.name}" generada`,
      description: `Se generaron ${res.section.rowsCount * res.section.seatsPerRow} localidades a ${formatMxnCents(res.section.priceCents)}.`,
    });
  };

  const handleApplySectionPrice = (sectionId: string, sectionName: string) => {
    const raw = priceInputs[sectionId] ?? "";
    const parsedCents = parsePesosInputToCents(raw);
    if (parsedCents === null) {
      setBanner({
        tone: "danger",
        title: `Precio inválido en ${sectionName}`,
        description: "Ingresa un número entero o con hasta 2 decimales (ej. 950 o 950.00).",
      });
      return;
    }
    const updated = updateVenueSectionPrice(draft, sectionId, parsedCents);
    if (!updated.ok) {
      setBanner({ tone: "danger", title: "Error al actualizar precio", description: updated.error });
      return;
    }
    setDraft(updated.draft);
    setBanner({
      tone: "success",
      title: `Precio actualizado en ${sectionName}`,
      description: `Nuevo precio entero: ${formatMxnCents(parsedCents)} (${parsedCents} Cents).`,
    });
  };

  const handleRemoveSection = (sectionId: string, sectionName: string) => {
    const next = removeVenueSection(draft, sectionId);
    setDraft(next);
    if (inspectedSeat?.sectionId === sectionId) {
      setInspectedSeat(null);
    }
    setLiveStatus(`Sección ${sectionName} eliminada del borrador.`);
  };

  const handleValidatePlan = () => {
    if (validation.valid) {
      setBanner({
        tone: "success",
        title: "Plano de venue válido y listo para publicar",
        description: `${validation.totalSections} secciones, ${formatIntegerCount(validation.totalSeats)} localidades únicas, aforo potencial ${formatMxnCents(validation.potentialGrossCents)}.`,
      });
    } else {
      setBanner({
        tone: "danger",
        title: `Se detectaron ${validation.errors.length} errores en el plano`,
        description: validation.errors[0] ?? "Revisa las secciones y coordenadas.",
      });
    }
  };

  const handleSaveToServer = async () => {
    if (savingToServer) return;
    if (!validation.valid) {
      handleValidatePlan();
      return;
    }
    setSavingToServer(true);
    try {
      const resolved = await waitUntilSynced();
      if (resolved.mode === "error") {
        setBanner({
          tone: "danger",
          title: "Sincronización requerida para guardar el plano",
          description:
            resolved.error ??
            syncError ??
            "Verifica tu sesión antes de guardar el plano en el servidor.",
        });
        return;
      }
      // NEW-MEDIUM-2: Preservar el evento seleccionado (`draft.eventId` / `?eventId=`) si pertenece a la org
      const selectedEvent =
        resolved.workspace.events.find((ev) => ev.id === draft.eventId) ??
        resolved.workspace.events[0];
      if (!selectedEvent) {
        setBanner({
          tone: "danger",
          title: "No hay evento activo en tu organización",
          description: "Crea o selecciona un evento antes de guardar un plano de asientos.",
        });
        return;
      }
      const targetEventId = selectedEvent.id;
      const payload = exportVenueMapPayload({
        ...draft,
        eventId: targetEventId,
      });
      const res = await apiSaveVenueMap(resolved.workspace.organization.id, targetEventId, payload);
      if (!res.ok) {
        setBanner({
          tone: res.kind === "unauthenticated" ? "warning" : "danger",
          title:
            res.kind === "unauthenticated"
              ? "Inicia sesión para guardar el plano en servidor"
              : "No se pudo guardar el plano en servidor",
          description: res.message,
        });
        return;
      }
      setBanner({
        tone: "success",
        title: `Plano guardado en servidor (rev. #${res.data.seq})`,
        description: `Se sincronizaron ${formatIntegerCount(res.data.seatsCount)} localidades en el recinto y se propagó la actualización al mapa público.`,
      });
    } finally {
      setSavingToServer(false);
    }
  };

  const handleDownloadJson = () => {
    const blob = new Blob([exportedJson], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `venue-map-${draft.eventId.slice(0, 8)}.json`;
    link.click();
    URL.revokeObjectURL(url);
    setLiveStatus("Archivo JSON del plano descargado.");
  };

  const handleAriaSeatInspect = (item: SeatItem) => {
    const found = draft.seats.find((s) => s.label === item.id) ?? null;
    setInspectedSeat(found);
    if (found) {
      setLiveStatus(`Asiento ${found.label}: ${formatMxnCents(found.priceCents)}.`);
    }
  };

  return (
    <div
      className="min-w-0 space-y-6 pb-10"
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 900px" }}
    >
      <p role="status" aria-live="polite" aria-atomic="true" className="ev-sr-only">
        {liveStatus}
      </p>

      {/* Encabezado y KPIs del plano */}
      <div className="flex flex-col items-start justify-between gap-4 sm:flex-row">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone={validation.valid ? "success" : "danger"} mono>
              {validation.valid ? "Plano válido" : `${validation.errors.length} error(es)`}
            </Chip>
            <Chip tone="neutral" mono>
              Studio 0ms · Cents BIGINT
            </Chip>
          </div>
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)]"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Editor visual de venue y mapa de asientos
          </h1>
          <p className="m-0 max-w-2xl text-sm text-[var(--ev-secondary)]">
            Crea secciones, genera filas de asientos o mesas VIP en lote, asigna precios en centavos
            MXN y exporta el plano validado para{" "}
            <code className="font-mono text-xs text-[var(--ev-on-bg)]">PUT /venue-map</code>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="surface"
            size="md"
            ripple={false}
            motion="none"
            data-testid="venue-validate-btn"
            onClick={handleValidatePlan}
          >
            Validar plano
          </Button>
          <Button
            variant="primary"
            size="md"
            ripple={false}
            motion="none"
            disabled={savingToServer}
            data-testid="venue-save-server-btn"
            onClick={() => {
              void handleSaveToServer();
            }}
          >
            {savingToServer ? "Guardando…" : "Guardar plano en servidor"}
          </Button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid gap-3 sm:grid-cols-3">
        <Surface elevation="low" className="min-w-0 space-y-1 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-secondary)]">Secciones activas</p>
          <p
            data-testid="venue-kpi-sections"
            className="ev-tabular m-0 text-2xl font-bold text-[var(--ev-on-bg)]"
          >
            {formatIntegerCount(validation.totalSections)}
          </p>
        </Surface>
        <Surface elevation="low" className="min-w-0 space-y-1 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-secondary)]">Localidades totales</p>
          <p
            data-testid="venue-kpi-seats"
            className="ev-tabular m-0 text-2xl font-bold text-[var(--ev-on-bg)]"
          >
            {formatIntegerCount(validation.totalSeats)}
          </p>
        </Surface>
        <Surface elevation="low" className="min-w-0 space-y-1 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-secondary)]">Aforo bruto potencial</p>
          <p
            data-testid="venue-kpi-gross"
            className="ev-tabular m-0 text-2xl font-bold text-[var(--ev-on-bg)]"
          >
            {formatMxnCents(validation.potentialGrossCents)}
          </p>
        </Surface>
      </div>

      {banner ? (
        <Banner
          tone={banner.tone}
          title={banner.title}
          description={banner.description}
          onDismiss={() => setBanner(null)}
        />
      ) : null}

      {/* Grid principal: Constructor + Previsualización */}
      <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]">
        {/* Columna izquierda: Datos del recinto + Generador de secciones en lote */}
        <div className="min-w-0 space-y-5">
          <Surface elevation="low" className="min-w-0 space-y-4 p-4 sm:p-5">
            <h2 className="m-0 text-base font-bold text-[var(--ev-on-bg)]">
              1. Metadatos del recinto
            </h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="min-w-0">
                <Input
                  id="venue-editor-name"
                  name="venueName"
                  label="Nombre del recinto"
                  value={draft.venueName}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, venueName: e.target.value }))
                  }
                  maxLength={120}
                  autoComplete="off"
                />
              </div>
              <div className="min-w-0">
                <Input
                  id="venue-editor-stage"
                  name="stageLabel"
                  label="Etiqueta de escenario"
                  value={draft.stageLabel}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, stageLabel: e.target.value }))
                  }
                  maxLength={60}
                  autoComplete="off"
                />
              </div>
            </div>
          </Surface>

          <Surface elevation="low" className="min-w-0 space-y-4 p-4 sm:p-5">
            <h2 className="m-0 text-base font-bold text-[var(--ev-on-bg)]">
              2. Crear sección y generar filas/mesas en lote
            </h2>

            <form noValidate onSubmit={handleAddSection} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="min-w-0 sm:col-span-2">
                  <Input
                    id="venue-new-section-name"
                    name="sectionName"
                    label="Nombre de la sección"
                    placeholder="Ej. Palco Terraza Norte"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    required
                    maxLength={80}
                    autoComplete="off"
                  />
                </div>

                <div className="min-w-0 sm:col-span-2">
                  <Select
                    id="venue-new-section-kind"
                    name="sectionKind"
                    label="Tipo de localidad"
                    options={VENUE_SECTION_KIND_OPTIONS}
                    value={newKind}
                    onChange={(e) => setNewKind(e.target.value as VenueEditorSectionKind)}
                  />
                </div>

                <div className="min-w-0">
                  <Input
                    id="venue-new-section-price"
                    name="sectionPrice"
                    label="Precio MXN (enteros o .00)"
                    value={newPricePesos}
                    onChange={(e) => setNewPricePesos(e.target.value)}
                    inputMode="decimal"
                    mono
                    required
                    autoComplete="off"
                  />
                </div>

                <div className="min-w-0">
                  <Input
                    id="venue-new-section-prefix"
                    name="rowPrefix"
                    label="Prefijo de fila"
                    value={newRowPrefix}
                    onChange={(e) => setNewRowPrefix(e.target.value)}
                    maxLength={4}
                    mono
                    autoComplete="off"
                  />
                </div>

                <div className="min-w-0 sm:col-span-2">
                  <Select
                    id="venue-new-section-color"
                    name="sectionColor"
                    label="Color de zona (Brand v2.2.0)"
                    options={VENUE_COLOR_OPTIONS}
                    value={newColor}
                    onChange={(e) => setNewColor(e.target.value)}
                  />
                </div>

                <div className="min-w-0">
                  <Input
                    id="venue-new-section-rows"
                    name="rowsCount"
                    label="Cantidad de filas (1–40)"
                    value={newRowsCount}
                    onChange={(e) => setNewRowsCount(e.target.value)}
                    inputMode="numeric"
                    mono
                    required
                    autoComplete="off"
                  />
                </div>

                <div className="min-w-0">
                  <Input
                    id="venue-new-section-seats"
                    name="seatsPerRow"
                    label="Asientos / mesas por fila"
                    value={newSeatsPerRow}
                    onChange={(e) => setNewSeatsPerRow(e.target.value)}
                    inputMode="numeric"
                    mono
                    required
                    autoComplete="off"
                  />
                </div>
              </div>

              <Button
                type="submit"
                variant="primary"
                size="md"
                ripple={false}
                motion="none"
                data-testid="venue-add-section-btn"
              >
                Agregar sección y generar lote
              </Button>
            </form>
          </Surface>

          {/* Lista de secciones y precios en Cents */}
          <Surface elevation="low" className="min-w-0 space-y-3 p-4 sm:p-5">
            <h2 className="m-0 text-base font-bold text-[var(--ev-on-bg)]">
              3. Secciones configuradas y precios (Cents)
            </h2>

            <div className="space-y-3">
              {draft.sections.map((sec) => (
                <Surface
                  key={sec.id}
                  elevation="lowest"
                  className="min-w-0 space-y-3 p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="inline-block size-3 shrink-0 rounded-full"
                        style={{ backgroundColor: sec.color }}
                      />
                      <span className="truncate text-sm font-semibold text-[var(--ev-on-bg)]">
                        {sec.name}
                      </span>
                    </div>
                    <Chip tone="neutral" mono>
                      {sec.rowsCount}×{sec.seatsPerRow} ({sec.rowsCount * sec.seatsPerRow})
                    </Chip>
                  </div>

                  <div className="flex flex-wrap items-end gap-2">
                    <div className="min-w-0 flex-1">
                      <Input
                        id={`section-price-${sec.id}`}
                        name={`price-${sec.id}`}
                        label={`Precio MXN de ${sec.name}`}
                        value={priceInputs[sec.id] ?? formatCentsForPesosInput(sec.priceCents)}
                        onChange={(e) =>
                          setPriceInputs((prev) => ({ ...prev, [sec.id]: e.target.value }))
                        }
                        inputMode="decimal"
                        mono
                      />
                    </div>
                    <Button
                      variant="surface"
                      size="sm"
                      ripple={false}
                      motion="none"
                      onClick={() => handleApplySectionPrice(sec.id, sec.name)}
                    >
                      Aplicar precio
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      ripple={false}
                      motion="none"
                      disabled={draft.sections.length <= 1}
                      onClick={() => handleRemoveSection(sec.id, sec.name)}
                    >
                      Quitar
                    </Button>
                  </div>
                </Surface>
              ))}
            </div>
          </Surface>
        </div>

        {/* Columna derecha: Previsualización interactiva + Exportador JSON */}
        <div className="min-w-0 space-y-5">
          <Surface elevation="low" className="min-w-0 space-y-4 p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="m-0 text-base font-bold text-[var(--ev-on-bg)]">
                Previsualización interactiva del plano
              </h2>
              <Tabs
                label="Modo de previsualización del venue"
                items={PREVIEW_TABS}
                value={previewTab}
                onChange={setPreviewTab}
                size="sm"
              />
            </div>

            {previewTab === "canvas" ? (
              <div className="space-y-3">
                <div className="overflow-hidden rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)]">
                  <canvas
                    ref={canvasRef}
                    data-testid="venue-editor-canvas"
                    role="img"
                    aria-label={`Previsualización del plano ${draft.venueName} con ${draft.seats.length} localidades`}
                    onClick={handleCanvasClick}
                    className="block h-[22rem] w-full max-w-full cursor-crosshair sm:h-[25rem]"
                  />
                </div>
                <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
                  {inspectedSeat
                    ? `Inspeccionando ${inspectedSeat.label} · Fila ${inspectedSeat.row} · (${inspectedSeat.x}, ${inspectedSeat.y}) · ${formatMxnCents(inspectedSeat.priceCents)}`
                    : "Haz clic en cualquier asiento del plano para inspeccionar sus coordenadas (x, y) y precio exacto."}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                <Select
                  id="venue-aria-section-select"
                  name="ariaSectionSelect"
                  label="Sección a inspeccionar con teclado"
                  options={ariaSectionOptions}
                  value={resolvedAriaSectionId}
                  onChange={(e) => setActiveAriaSectionId(e.target.value)}
                />
                <div className="rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3">
                  <SeatGrid
                    label={`Previsualización accesible de ${draft.venueName}`}
                    stageLabel={draft.stageLabel}
                    rows={ariaRows}
                    onToggleSeat={handleAriaSeatInspect}
                    haptic={false}
                  />
                </div>
                <SeatLegend />
              </div>
            )}
          </Surface>

          {/* Exportador JSON validado */}
          <Surface elevation="low" className="min-w-0 space-y-3 p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h2 className="m-0 text-base font-bold text-[var(--ev-on-bg)]">
                  JSON del venue (contrato PUT /venue-map)
                </h2>
                <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
                  {draft.width}×{draft.height} px · {formatIntegerCount(draft.seats.length)} asientos ·
                  precios enteros en centavos
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <CopyButton value={exportedJson} label="Copiar JSON" copiedLabel="JSON copiado" />
                <Button
                  variant="surface"
                  size="sm"
                  ripple={false}
                  motion="none"
                  onClick={handleDownloadJson}
                >
                  Descargar JSON
                </Button>
              </div>
            </div>

            <pre
              role="region"
              aria-label="JSON exportable del plano del venue"
              tabIndex={0}
              data-testid="venue-exported-json"
              className="ev-tabular m-0 max-h-64 overflow-auto rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3 text-xs leading-relaxed text-[var(--ev-on-bg)]"
            >
              {exportedJson}
            </pre>
          </Surface>
        </div>
      </div>
    </div>
  );
}
