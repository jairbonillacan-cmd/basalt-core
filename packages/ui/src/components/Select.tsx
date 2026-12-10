import { forwardRef, useId, type SelectHTMLAttributes } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "../utils/cn";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  label: string;
  options: ReadonlyArray<SelectOption>;
  hint?: string | undefined;
  error?: string | undefined;
}

/**
 * Selector nativo `<select>` con estética elevada de 4rem, `font-size >= 1rem` anti-zoom iOS,
 * colores seguros en Windows dark mode y mejora progresiva `appearance: base-select`.
 */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { label, options, hint, error, required, className, id, ...rest },
  ref,
) {
  const autoId = useId();
  const selectId = id ?? autoId;
  const hintId = `${selectId}-hint`;
  const errorId = `${selectId}-error`;
  const hasError = Boolean(error);

  const describedByIds = [hint ? hintId : null, hasError ? errorId : null].filter(Boolean);
  const describedBy = describedByIds.length > 0 ? describedByIds.join(" ") : undefined;

  return (
    <div className={cn("ev-field-wrap gap-1.5", className)}>
      {hint ? (
        <p id={hintId} className="m-0 px-1 text-xs leading-snug text-[var(--ev-muted)]">
          {hint}
        </p>
      ) : null}

      <div className="ev-field-box" data-error={hasError ? "true" : undefined}>
        <label
          htmlFor={selectId}
          className={cn(
            "pointer-events-none absolute top-2.5 right-10 left-4 truncate text-xs font-medium tracking-tight",
            hasError ? "text-[var(--ev-danger)]" : "text-[var(--ev-muted)]",
          )}
        >
          {label}
          {required ? (
            <span aria-hidden="true" className="ml-0.5 text-[var(--ev-danger)]">
              *
            </span>
          ) : null}
        </label>

        <select
          ref={ref}
          id={selectId}
          required={required}
          aria-invalid={hasError ? "true" : "false"}
          aria-describedby={describedBy}
          className="ev-select focus-visible:outline-none"
          {...rest}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </select>

        <ChevronDown
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 right-3.5 size-4 -translate-y-1/2 text-[var(--ev-muted)]"
        />
      </div>

      {hasError ? (
        <p id={errorId} role="alert" className="m-0 px-1 text-xs font-medium text-[var(--ev-danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
});
