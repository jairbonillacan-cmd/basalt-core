import { type ReactNode } from "react";
import { Check } from "lucide-react";
import { cn } from "../utils/cn";

export interface StepItem {
  id: string;
  title: string;
  description?: string | undefined;
  icon?: ReactNode;
}

export interface StepIndicatorProps {
  steps: readonly StepItem[];
  /** Índice basado en 0 del paso activo (los anteriores se marcan completados) */
  currentIndex: number;
  /** Permite hacer clic en cualquier paso para navegar directamente sin duplicar barras */
  onSelectStep?: ((index: number) => void) | undefined;
  label?: string;
  className?: string;
}

/**
 * Indicador de pasos 1-2-3 con orbes morph estilo Stepbro Tasks
 * (replica el flujo de activación /promoters#activate y checkout por pasos de shows.link).
 */
export function StepIndicator({
  steps,
  currentIndex,
  onSelectStep,
  label = "Progreso de pasos",
  className,
}: StepIndicatorProps) {
  return (
    <nav aria-label={label} className={cn("w-full min-w-0", className)}>
      <ol className="m-0 grid list-none gap-4 p-0 sm:grid-cols-3">
        {steps.map((step, index) => {
          const status =
            index < currentIndex ? "done" : index === currentIndex ? "current" : "upcoming";

          const stepBody = (
            <>
              <span className="relative inline-flex shrink-0">
                <span
                  className={cn(
                    "inline-flex size-12 items-center justify-center border transition-[border-radius,background-color,color,border-color] duration-200",
                    status === "current"
                      ? "rounded-[var(--ev-radius-md)] border-transparent bg-[var(--ev-primary)] text-[var(--ev-on-primary)] shadow-[var(--ev-shadow-xs)]"
                      : status === "done"
                        ? "rounded-full border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] text-[var(--ev-success)]"
                        : "rounded-full border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-muted)]",
                  )}
                >
                  {status === "done" ? (
                    <Check className="size-5" aria-hidden="true" />
                  ) : (
                    step.icon ?? <span className="ev-tabular text-[0.9375rem] font-semibold">{index + 1}</span>
                  )}
                </span>

                {step.icon ? (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "ev-tabular absolute -top-1 -right-1 inline-flex size-5 items-center justify-center rounded-full text-[0.6875rem] font-bold ring-2 ring-[var(--ev-bg)]",
                      status === "current"
                        ? "bg-[var(--ev-accent)] text-[var(--ev-on-accent)]"
                        : status === "done"
                          ? "bg-[var(--ev-success)] text-[#041a0d]"
                          : "bg-[var(--ev-surface-highest)] text-[var(--ev-on-bg)]",
                    )}
                  >
                    {index + 1}
                  </span>
                ) : null}
              </span>

              <div className="min-w-0 flex-1 space-y-0.5 pt-0.5 sm:pt-0">
                <p className="m-0 text-[0.9375rem] leading-snug font-semibold text-[var(--ev-on-bg)]">
                  {step.title}
                </p>
                {step.description ? (
                  <p className="m-0 text-[0.8125rem] leading-snug text-[var(--ev-muted)]">
                    {step.description}
                  </p>
                ) : null}
              </div>
            </>
          );

          return (
            <li
              key={step.id}
              aria-current={status === "current" ? "step" : undefined}
              className="relative flex items-start gap-3 sm:flex-col sm:items-center sm:text-center"
            >
              {/* Conector horizontal desktop */}
              {index < steps.length - 1 ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute top-6 left-[calc(50%+1.75rem)] hidden h-px w-[calc(100%-3.5rem)] sm:block",
                    index < currentIndex
                      ? "bg-[var(--ev-accent)]"
                      : "bg-[var(--ev-outline-variant)]",
                  )}
                />
              ) : null}

              {onSelectStep ? (
                <button
                  type="button"
                  onClick={() => onSelectStep(index)}
                  aria-pressed={status === "current"}
                  className="flex min-h-11 w-full cursor-pointer items-start gap-3 rounded-[var(--ev-radius-md)] border-0 bg-transparent p-1 text-left transition-colors hover:bg-[var(--ev-subtle-bg)] sm:flex-col sm:items-center sm:text-center"
                >
                  {stepBody}
                </button>
              ) : (
                stepBody
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
