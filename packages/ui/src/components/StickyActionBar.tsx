import { type ReactNode } from "react";
import { cn } from "../utils/cn";

export interface StickyActionBarProps {
  open: boolean;
  /** Resumen izquierdo (ej. SlotText total + conteo de boletos) */
  summary: ReactNode;
  /** Botón de acción principal (ej. "Comprar 2 boletos") */
  action: ReactNode;
  /** Nota inferior opcional (ej. "Pago directo al organizador · SPEI $7") */
  footnote?: ReactNode;
  ariaLabel?: string;
  /** Si es false, se renderiza inline/static para vistas de demostración o paneles contenidos */
  fixed?: boolean;
  className?: string;
}

/**
 * Barra inferior flotante frosted al estilo Stepbro Tasks (replica #cart-sheet de shows.link).
 * Transición interrumpible por CSS transform/opacity y respeto a safe-area-inset-bottom.
 */
export function StickyActionBar({
  open,
  summary,
  action,
  footnote,
  ariaLabel = "Resumen de compra",
  fixed = true,
  className,
}: StickyActionBarProps) {
  return (
    <div
      role="region"
      aria-label={ariaLabel}
      inert={!open}
      className={cn(fixed ? "ev-sticky-bar" : "flex justify-center", className)}
    >
      <div
        data-open={open ? "true" : "false"}
        className="ev-sticky-bar-panel px-4 py-3 sm:px-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">{summary}</div>
          <div className="shrink-0">{action}</div>
        </div>
        {footnote ? (
          <p className="mt-2 mb-0 border-t border-[var(--ev-outline-variant)] pt-2 text-center text-xs text-[var(--ev-muted)]">
            {footnote}
          </p>
        ) : null}
      </div>
    </div>
  );
}
