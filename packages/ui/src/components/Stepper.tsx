import { useRef, useState } from "react";
import { Minus, Plus } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";
import { SlotText } from "./SlotText";

export interface StepperProps {
  label: string;
  value: number;
  onChange: (nextValue: number) => void;
  min?: number;
  max?: number;
  step?: number;
  unitSingular?: string;
  unitPlural?: string;
  disabled?: boolean;
  className?: string;
}

/**
 * Selector táctil de cantidad de boletos/mesas (- 2 +) con dígito animado SlotText,
 * targets >= 44px en táctil (WCAG 2.5.8) y anuncio accesible de límites.
 */
export function Stepper({
  label,
  value,
  onChange,
  min = 0,
  max = 8,
  step = 1,
  unitSingular = "boleto",
  unitPlural = "boletos",
  disabled = false,
  className,
}: StepperProps) {
  const [direction, setDirection] = useState<"up" | "down">("up");
  const prevRef = useRef(value);

  const canDec = !disabled && value - step >= min;
  const canInc = !disabled && value + step <= max;

  const commit = (next: number) => {
    const clamped = Math.min(Math.max(next, min), max);
    if (clamped === value) return;
    setDirection(clamped > prevRef.current ? "up" : "down");
    prevRef.current = clamped;
    triggerHaptic(14);
    onChange(clamped);
  };

  const unit = value === 1 ? unitSingular : unitPlural;

  return (
    <div
      role="group"
      aria-label={label}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-1 shadow-[var(--ev-shadow-xs)]",
        disabled && "opacity-50",
        className,
      )}
    >
      <button
        type="button"
        disabled={!canDec}
        aria-label={`Quitar 1 ${unitSingular} de ${label}`}
        onClick={() => commit(value - step)}
        className="ev-btn size-11 rounded-full bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)] sm:size-10"
      >
        <Minus className="size-4" aria-hidden="true" />
      </button>

      <div
        aria-live="polite"
        aria-atomic="true"
        className="ev-tabular flex min-w-10 items-center justify-center px-1 text-base font-semibold text-[var(--ev-on-bg)]"
      >
        <SlotText text={String(value)} direction={direction} durationMs={180} staggerMs={12} maxTiltDeg={2} />
        <span className="ev-sr-only">
          {" "}
          {unit}
        </span>
      </div>

      <button
        type="button"
        disabled={!canInc}
        aria-label={`Agregar 1 ${unitSingular} a ${label}`}
        onClick={() => commit(value + step)}
        className={cn(
          "ev-btn size-11 rounded-full p-0 sm:size-10",
          canInc
            ? "bg-[var(--ev-primary)] text-[var(--ev-on-primary)]"
            : "bg-[var(--ev-surface)] text-[var(--ev-muted)]",
        )}
      >
        <Plus className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}
