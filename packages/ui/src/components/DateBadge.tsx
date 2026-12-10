import { cn } from "../utils/cn";

export interface DateBadgeProps {
  /** Mes corto (ej. "ENE", "DIC") */
  month: string;
  /** Día numérico (ej. 30 o "18") */
  day: string | number;
  /** Etiqueta completa accesible (ej. "Sábado 30 de enero de 2027") */
  label?: string | undefined;
  size?: "sm" | "md";
  tone?: "surface" | "accent" | "primary";
  className?: string;
}

/**
 * Mosaico de calendario compacto estilo Stepbro squircle (replica el bloque "ENE / 30" de shows.link).
 */
export function DateBadge({
  month,
  day,
  label,
  size = "md",
  tone = "surface",
  className,
}: DateBadgeProps) {
  const stripClass =
    tone === "accent"
      ? "bg-[var(--ev-accent-bg)] text-[var(--ev-accent)]"
      : tone === "primary"
        ? "bg-[var(--ev-primary)] text-[var(--ev-on-primary)]"
        : "bg-[var(--ev-surface-high)] text-[var(--ev-muted)]";

  return (
    <span
      role="img"
      aria-label={label ?? `${day} ${month}`}
      className={cn(
        "inline-flex shrink-0 flex-col overflow-hidden rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] text-center shadow-[var(--ev-shadow-xs)] select-none",
        size === "sm" ? "w-10" : "w-12",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "block truncate px-1 font-semibold tracking-[0.06em] uppercase",
          size === "sm" ? "py-0.5 text-[0.5625rem]" : "py-0.5 text-[0.625rem]",
          stripClass,
        )}
      >
        {month}
      </span>
      <span
        aria-hidden="true"
        className={cn(
          "ev-tabular flex items-center justify-center font-bold leading-none text-[var(--ev-on-bg)]",
          size === "sm" ? "py-1 text-[0.9375rem]" : "py-1.5 text-lg",
        )}
      >
        {day}
      </span>
    </span>
  );
}
