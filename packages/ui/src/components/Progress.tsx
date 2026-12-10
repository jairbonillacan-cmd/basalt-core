import { useId } from "react";
import { cn } from "../utils/cn";

export type ProgressTone = "accent" | "primary" | "success" | "warning" | "danger";

export interface ProgressProps {
  label: string;
  /** Omitir para modo indeterminado (ej. procesando pago o cola virtual) */
  value?: number | undefined;
  max?: number;
  tone?: ProgressTone;
  /** Texto visible a la derecha (ej. "08:42" o "88% vendido") */
  valueText?: string | undefined;
  showHeader?: boolean;
  className?: string;
}

/**
 * Barra de progreso nativa `<progress>` (determinada e indeterminada) según Modern Web Guidance.
 * Ideal para countdown de hold de 10 min, ocupación de fase y cola virtual.
 */
export function Progress({
  label,
  value,
  max = 100,
  tone = "accent",
  valueText,
  showHeader = true,
  className,
}: ProgressProps) {
  const progressId = useId();
  const clamped =
    typeof value === "number" ? Math.min(Math.max(value, 0), max) : undefined;

  return (
    <div className={cn("flex w-full min-w-0 flex-col gap-1.5", className)}>
      {showHeader ? (
        <div className="flex items-baseline justify-between gap-2 text-[0.8125rem]">
          <label htmlFor={progressId} className="min-w-0 truncate font-medium text-[var(--ev-secondary)]">
            {label}
          </label>
          {valueText ? (
            <span className="ev-tabular shrink-0 font-semibold text-[var(--ev-on-bg)]">
              {valueText}
            </span>
          ) : null}
        </div>
      ) : null}
      <progress
        id={progressId}
        aria-label={showHeader ? undefined : label}
        value={clamped}
        max={max}
        data-tone={tone}
        className="ev-progress"
      />
    </div>
  );
}
