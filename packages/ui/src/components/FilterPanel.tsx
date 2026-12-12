import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Check, SlidersHorizontal } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

const LazyDialog = lazy(() => import("./Dialog").then((m) => ({ default: m.Dialog })));
const LazyButton = lazy(() => import("./Button").then((m) => ({ default: m.Button })));

export interface FilterOptionItem {
  id: string;
  label: string;
  count?: number | undefined;
  icon?: ReactNode;
}

export interface FilterGroup {
  id: string;
  label: string;
  options: readonly FilterOptionItem[];
}

export interface FilterPanelProps {
  groups: readonly FilterGroup[];
  selectedId: string;
  onSelect: (id: string) => void;
  /** "auto" usa Popover en escritorio (>=768px) y Bottom Sheet arrastrable en móvil; forzable para vista previa */
  presentation?: "auto" | "popover" | "sheet";
  triggerLabel?: string;
  title?: string;
  onReset?: (() => void) | undefined;
  className?: string;
}

/**
 * Panel de filtros de cartelera (replica el botón de filtros de shows.link:
 * Popover anclado con conteos en escritorio y Bottom Sheet deslizable en móvil).
 */
export function FilterPanel({
  groups,
  selectedId,
  onSelect,
  presentation = "auto",
  triggerLabel = "Filtros",
  title = "Filtrar eventos",
  onReset,
  className,
}: FilterPanelProps) {
  const popId = useId();
  const anchorName = `--ev-flt-${popId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [popOpen, setPopOpen] = useState(false);
  const [isSheetViewport, setIsSheetViewport] = useState(presentation === "sheet");

  useEffect(() => {
    if (presentation === "sheet") {
      setIsSheetViewport(true);
      return;
    }
    if (presentation === "popover") {
      setIsSheetViewport(false);
      return;
    }
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      setIsSheetViewport(false);
      return;
    }
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setIsSheetViewport(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [presentation]);

  const shouldUseSheet = useCallback(() => {
    if (presentation === "sheet") return true;
    if (presentation === "popover") return false;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return isSheetViewport;
    return window.matchMedia("(max-width: 767px)").matches;
  }, [isSheetViewport, presentation]);

  const positionFallback = useCallback(() => {
    const trigger = triggerRef.current;
    const pop = popRef.current;
    if (!trigger || !pop) return;
    if (typeof window !== "undefined" && window.CSS?.supports?.("position-area", "block-end")) {
      return;
    }
    const r = trigger.getBoundingClientRect();
    const w = pop.offsetWidth || 288;
    const left = Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8);
    pop.style.top = `${Math.min(r.bottom + 8, window.innerHeight - 240)}px`;
    pop.style.left = `${left}px`;
  }, []);

  useEffect(() => {
    const pop = popRef.current;
    if (!pop) return;
    const controller = new AbortController();
    const onToggle = () => {
      try {
        const isOpen = pop.matches(":popover-open");
        setPopOpen(isOpen);
        if (isOpen) {
          positionFallback();
          window.dispatchEvent(new CustomEvent("ev:overlay-open", { detail: { id: popId } }));
        }
      } catch {
        // noop
      }
    };
    pop.addEventListener("toggle", onToggle, { signal: controller.signal });
    return () => controller.abort();
  }, [popId, positionFallback]);

  const handleTrigger = () => {
    triggerHaptic(10);
    window.dispatchEvent(new CustomEvent("ev:overlay-open", { detail: { id: popId } }));
    if (shouldUseSheet()) {
      setSheetOpen(true);
      return;
    }
    const pop = popRef.current;
    if (!pop) return;
    // En modo popover desktop el atributo nativo popoverTarget gestiona abrir/cerrar sin conflicto con light-dismiss
    if (!isSheetViewport && typeof pop.togglePopover === "function") {
      positionFallback();
      return;
    }
    try {
      if (typeof pop.togglePopover === "function") {
        pop.togglePopover();
        positionFallback();
      } else {
        setSheetOpen(true);
      }
    } catch {
      setSheetOpen(true);
    }
  };

  const choose = (id: string) => {
    triggerHaptic(10);
    onSelect(id);
    setSheetOpen(false);
    try {
      popRef.current?.hidePopover?.();
    } catch {
      // noop
    }
  };

  const renderGroups = () => (
    <div className="space-y-3">
      {groups.map((group) => (
        <div key={group.id} data-unfold-item="" className="space-y-1">
          <p className="m-0 px-2.5 py-1 text-xs font-semibold text-[var(--ev-muted)]">
            {group.label}
          </p>
          <div className="space-y-0.5">
            {group.options.map((opt) => {
              const active = opt.id === selectedId;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => choose(opt.id)}
                  className={cn(
                    "ev-menu-item justify-between",
                    active && "bg-[var(--ev-accent-bg)] text-[var(--ev-on-bg)]",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    {opt.icon ? (
                      <span className="shrink-0 text-[var(--ev-muted)]">{opt.icon}</span>
                    ) : null}
                    <span className="truncate">{opt.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {opt.count !== undefined ? (
                      <span className="ev-tabular rounded-full bg-[var(--ev-subtle-bg)] px-2 py-0.5 text-xs text-[var(--ev-secondary)]">
                        {opt.count}
                      </span>
                    ) : null}
                    {active ? (
                      <Check className="size-3.5 text-[var(--ev-accent)]" aria-hidden="true" />
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div className={cn("inline-flex", className)}>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={!isSheetViewport ? popId : undefined}
        popoverTargetAction={!isSheetViewport ? "toggle" : undefined}
        onClick={handleTrigger}
        aria-label={triggerLabel}
        aria-expanded={popOpen || sheetOpen}
        style={{ anchorName } as CSSProperties}
        className="ev-btn size-11 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)]"
      >
        <SlidersHorizontal className="size-4" aria-hidden="true" />
      </button>

      {/* Popover translúcido anclado para escritorio (menu.options-translucent) */}
      <div
        ref={popRef}
        id={popId}
        popover="auto"
        data-align="end"
        data-variant="translucent"
        style={{ positionAnchor: anchorName } as CSSProperties}
        className="ev-popover-menu max-h-[26rem] min-w-[17rem] overflow-y-auto overscroll-contain p-2.5"
      >
        {!sheetOpen && presentation !== "sheet" ? (
          <>
            {renderGroups()}
            {onReset ? (
              <div className="mt-2 border-t border-[var(--ev-outline-variant)] pt-2">
                <button
                  type="button"
                  onClick={() => {
                    onReset();
                    try {
                      popRef.current?.hidePopover?.();
                    } catch {
                      // noop
                    }
                  }}
                  className="ev-btn min-h-9 w-full justify-center rounded-full border-0 bg-transparent px-3 py-1.5 text-xs font-medium text-[var(--ev-secondary)] hover:bg-[var(--ev-subtle-bg)] hover:text-[var(--ev-on-bg)]"
                >
                  Limpiar filtros
                </button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {/* Bottom Sheet táctil con snap points para móvil (sheet.bottom-snap, carga diferida) */}
      {sheetOpen ? (
        <Suspense fallback={null}>
          <LazyDialog
            open={sheetOpen}
            onClose={() => setSheetOpen(false)}
            placement="sheet"
            animation="sheet-slide"
            originEl={triggerRef.current}
            snapPoints={["half", "full"]}
            title={title}
            footer={
              onReset ? (
                <LazyButton
                  variant="ghost"
                  shape="pill"
                  size="sm"
                  onClick={() => {
                    onReset();
                    setSheetOpen(false);
                  }}
                >
                  Limpiar filtros
                </LazyButton>
              ) : undefined
            }
          >
            {renderGroups()}
          </LazyDialog>
        </Suspense>
      ) : null}
    </div>
  );
}
