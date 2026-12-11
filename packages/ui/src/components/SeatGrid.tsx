import {
  useCallback,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Lock, X } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export type SeatStatus = "available" | "selected" | "held" | "unavailable";

export interface SeatItem {
  id: string;
  row: string;
  number: string | number;
  status: SeatStatus;
}

export interface SeatRowData {
  rowLabel: string;
  seats: readonly (SeatItem | null)[];
}

export interface SeatGridProps {
  label: string;
  stageLabel?: string | undefined;
  rows: readonly SeatRowData[];
  onToggleSeat: (seat: SeatItem) => void;
  haptic?: boolean;
  className?: string;
}

const STATUS_LABEL: Record<SeatStatus, string> = {
  available: "Disponible",
  selected: "Seleccionado",
  held: "En proceso por otro comprador",
  unavailable: "No disponible",
};

/**
 * Navegación espacial 2D por geometría viva getBoundingClientRect() (Modern Web Guidance spatial-navigation).
 * Preserva el scroll nativo del viewport cuando no hay candidato en la dirección presionada.
 */
function findSpatialCandidate(
  current: HTMLElement,
  candidates: HTMLElement[],
  direction: "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight",
): HTMLElement | null {
  const cur = current.getBoundingClientRect();
  const curCx = (cur.left + cur.right) / 2;
  const curCy = (cur.top + cur.bottom) / 2;
  const tol = 2;

  let bestAligned: { el: HTMLElement; gap: number; perp: number } | null = null;
  let bestFallback: { el: HTMLElement; score: number } | null = null;

  for (const el of candidates) {
    if (el === current) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;

    const cx = (rect.left + rect.right) / 2;
    const cy = (rect.top + rect.bottom) / 2;

    let inDirection: boolean;
    let gap: number;
    let aligned: boolean;
    let perp: number;

    if (direction === "ArrowRight") {
      inDirection = rect.left >= cur.right - tol;
      gap = Math.max(0, rect.left - cur.right);
      aligned = rect.bottom > cur.top + tol && rect.top < cur.bottom - tol;
      perp = Math.abs(cy - curCy);
    } else if (direction === "ArrowLeft") {
      inDirection = rect.right <= cur.left + tol;
      gap = Math.max(0, cur.left - rect.right);
      aligned = rect.bottom > cur.top + tol && rect.top < cur.bottom - tol;
      perp = Math.abs(cy - curCy);
    } else if (direction === "ArrowDown") {
      inDirection = rect.top >= cur.bottom - tol;
      gap = Math.max(0, rect.top - cur.bottom);
      aligned = rect.right > cur.left + tol && rect.left < cur.right - tol;
      perp = Math.abs(cx - curCx);
    } else {
      inDirection = rect.bottom <= cur.top + tol;
      gap = Math.max(0, cur.top - rect.bottom);
      aligned = rect.right > cur.left + tol && rect.left < cur.right - tol;
      perp = Math.abs(cx - curCx);
    }

    if (!inDirection) continue;

    if (aligned) {
      if (
        !bestAligned ||
        gap < bestAligned.gap - 1 ||
        (Math.abs(gap - bestAligned.gap) <= 1 && perp < bestAligned.perp)
      ) {
        bestAligned = { el, gap, perp };
      }
    } else {
      const score = gap + 2.5 * perp;
      if (!bestFallback || score < bestFallback.score) {
        bestFallback = { el, score };
      }
    }
  }

  return bestAligned?.el ?? bestFallback?.el ?? null;
}

/**
 * Matriz de asientos numerados al estilo Stepbro Tasks (replica seat-picker de shows.link).
 * Implementa Roving Tabindex + navegación 2D por geometría viva y distinción no solo por color.
 */
export function SeatGrid({
  label,
  stageLabel = "ESCENARIO",
  rows,
  onToggleSeat,
  haptic = true,
  className,
}: SeatGridProps) {
  const gridRef = useRef<HTMLDivElement | null>(null);

  const { firstFocusableId, focusableIds } = (() => {
    const ids = new Set<string>();
    let first: string | null = null;
    for (const row of rows) {
      for (const seat of row.seats) {
        if (seat && (seat.status === "available" || seat.status === "selected")) {
          if (first === null) first = seat.id;
          ids.add(seat.id);
        }
      }
    }
    return { firstFocusableId: first, focusableIds: ids };
  })();

  const [focusedSeatId, setFocusedSeatId] = useState<string | null>(firstFocusableId);
  const activeTabSeatId =
    focusedSeatId && focusableIds.has(focusedSeatId) ? focusedSeatId : firstFocusableId;

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "ArrowUp" &&
      event.key !== "ArrowDown" &&
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight"
    ) {
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;

    const container = gridRef.current;
    const current = document.activeElement as HTMLElement | null;
    if (!container || !current || !current.matches("button[data-seat-id]")) return;

    const candidates = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button[data-seat-id]:not(:disabled)"),
    );
    const next = findSpatialCandidate(current, candidates, event.key);
    if (!next) return; // Sin candidato: deja pasar el evento para scroll nativo

    event.preventDefault();
    const nextId = next.getAttribute("data-seat-id");
    if (nextId) setFocusedSeatId(nextId);
    next.focus();
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);

  return (
    <div className={cn("space-y-4", className)}>
      {stageLabel ? (
        <div className="flex flex-col items-center gap-1.5" aria-hidden="true">
          <div className="h-1.5 w-44 max-w-[70%] rounded-full bg-[linear-gradient(90deg,transparent,var(--ev-outline-strong),transparent)]" />
          <span className="text-[0.6875rem] font-semibold tracking-[0.2em] text-[var(--ev-muted)] uppercase">
            {stageLabel}
          </span>
        </div>
      ) : null}

      <div
        tabIndex={0}
        role="region"
        aria-label={`Desplazamiento horizontal — ${label}`}
        style={{ "--ev-fade-size": "1.75rem" } as CSSProperties}
        className="ev-scroll-rail max-w-full overflow-x-auto pb-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-focus-ring)]"
      >
        <div
          ref={gridRef}
          role="grid"
          aria-label={label}
          onKeyDown={handleKeyDown}
          className="inline-flex min-w-max flex-col items-start gap-2 px-1 sm:min-w-full sm:items-center"
        >
          {rows.map((row) => (
            <div key={row.rowLabel} role="row" className="flex items-center gap-1.5">
              <span
                role="rowheader"
                className="ev-tabular mr-0.5 w-5 shrink-0 text-right text-xs font-semibold text-[var(--ev-muted)]"
              >
                {row.rowLabel}
              </span>

              {row.seats.map((seat, idx) => {
                if (!seat) {
                  return (
                    <span
                      key={`${row.rowLabel}-aisle-${idx}`}
                      role="presentation"
                      aria-hidden="true"
                      className="inline-block w-5 shrink-0"
                    />
                  );
                }

                const disabled = seat.status === "held" || seat.status === "unavailable";
                const isTabStop = !disabled && activeTabSeatId === seat.id;

                return (
                  <span key={seat.id} role="gridcell" className="inline-flex">
                    <button
                      type="button"
                      data-seat-id={seat.id}
                      data-state={seat.status}
                      disabled={disabled}
                      tabIndex={isTabStop ? 0 : -1}
                      aria-pressed={seat.status === "selected"}
                      aria-label={`Fila ${seat.row}, asiento ${seat.number} — ${STATUS_LABEL[seat.status]}`}
                      onFocus={() => setFocusedSeatId(seat.id)}
                      onClick={() => {
                        if (haptic) triggerHaptic(12);
                        onToggleSeat(seat);
                      }}
                      className="ev-seat"
                    >
                      {seat.status === "unavailable" ? (
                        <X className="size-3" aria-hidden="true" />
                      ) : seat.status === "held" ? (
                        <Lock className="size-3" aria-hidden="true" />
                      ) : (
                        seat.number
                      )}
                    </button>
                  </span>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function SeatLegend({ className }: { className?: string }) {
  const items: Array<{ state: SeatStatus; label: string; sample: ReactNode }> = [
    { state: "available", label: "Disponible", sample: "12" },
    { state: "selected", label: "Seleccionado", sample: "12" },
    { state: "held", label: "En proceso", sample: <Lock className="size-2.5" aria-hidden="true" /> },
    { state: "unavailable", label: "No disponible", sample: <X className="size-2.5" aria-hidden="true" /> },
  ];

  return (
    <ul
      aria-label="Leyenda de estados de asiento"
      className={cn("m-0 flex list-none flex-wrap items-center justify-center gap-x-4 gap-y-2 p-0", className)}
    >
      {items.map((item) => (
        <li key={item.state} className="inline-flex items-center gap-1.5 text-xs text-[var(--ev-secondary)]">
          <span
            aria-hidden="true"
            data-state={item.state}
            className="ev-seat pointer-events-none min-h-5 min-w-5 rounded-[0.375rem] text-[0.625rem]"
          >
            {item.sample}
          </span>
          <span>{item.label}</span>
        </li>
      ))}
    </ul>
  );
}
