import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface PaginationProps {
  page: number;
  totalPages: number;
  onPageChange: (nextPage: number) => void;
  className?: string;
}

function buildPages(current: number, total: number): Array<number | "ellipsis"> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages: Array<number | "ellipsis"> = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push("ellipsis");
  for (let p = start; p <= end; p += 1) pages.push(p);
  if (end < total - 1) pages.push("ellipsis");
  pages.push(total);
  return pages;
}

/**
 * Paginación semántica con morph Stepbro y resumen compacto móvil (tablas Studio y /past-shows).
 */
export function Pagination({ page, totalPages, onPageChange, className }: PaginationProps) {
  if (totalPages <= 1) return null;
  const clamped = Math.min(Math.max(1, page), totalPages);
  const items = buildPages(clamped, totalPages);

  const go = (target: number) => {
    const next = Math.min(Math.max(1, target), totalPages);
    if (next === clamped) return;
    triggerHaptic(8);
    onPageChange(next);
  };

  return (
    <nav
      aria-label="Paginación"
      className={cn("flex flex-wrap items-center justify-between gap-2", className)}
    >
      <span className="ev-tabular text-xs text-[var(--ev-muted)] sm:hidden">
        Página {clamped} de {totalPages}
      </span>

      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={clamped <= 1}
          onClick={() => go(clamped - 1)}
          aria-label="Página anterior"
          className="ev-btn size-9 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)]"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>

        <div className="hidden items-center gap-1 sm:flex">
          {items.map((item, idx) =>
            item === "ellipsis" ? (
              <span
                key={`el-${idx}`}
                aria-hidden="true"
                className="px-2 text-[0.8125rem] text-[var(--ev-muted)]"
              >
                …
              </span>
            ) : (
              <button
                key={item}
                type="button"
                aria-current={item === clamped ? "page" : undefined}
                onClick={() => go(item)}
                className={cn(
                  "ev-btn ev-tabular size-9 p-0 text-[0.8125rem]",
                  item === clamped
                    ? "rounded-[var(--ev-radius-sm)] bg-[var(--ev-primary)] font-semibold text-[var(--ev-on-primary)]"
                    : "rounded-full bg-transparent text-[var(--ev-secondary)] hover:bg-[var(--ev-surface)]",
                )}
              >
                {item}
              </button>
            ),
          )}
        </div>

        <button
          type="button"
          disabled={clamped >= totalPages}
          onClick={() => go(clamped + 1)}
          aria-label="Página siguiente"
          className="ev-btn size-9 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)]"
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
