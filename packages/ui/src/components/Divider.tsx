import { cn } from "../utils/cn";

export interface DividerProps {
  /** Texto centrado opcional (ej. "o continúa con" en /login) */
  label?: string | undefined;
  /** "perforated" dibuja una línea punteada con muescas laterales de boleto */
  variant?: "solid" | "perforated";
  className?: string;
}

export function Divider({ label, variant = "solid", className }: DividerProps) {
  if (variant === "perforated") {
    return (
      <div
        role="separator"
        className={cn("relative my-3 flex items-center", className)}
      >
        <span
          aria-hidden="true"
          className="w-full border-t border-dashed border-[var(--ev-outline-strong)]"
        />
      </div>
    );
  }

  if (label) {
    return (
      <div role="separator" className={cn("flex items-center gap-3", className)}>
        <span aria-hidden="true" className="h-px flex-1 bg-[var(--ev-outline-variant)]" />
        <span className="shrink-0 text-xs font-medium text-[var(--ev-muted)]">{label}</span>
        <span aria-hidden="true" className="h-px flex-1 bg-[var(--ev-outline-variant)]" />
      </div>
    );
  }

  return (
    <hr
      className={cn(
        "my-2 border-0 border-t border-[var(--ev-outline-variant)]",
        className,
      )}
    />
  );
}
