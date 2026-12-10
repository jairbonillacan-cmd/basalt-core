import { useEffect, useId, useRef, type InputHTMLAttributes, type ReactNode } from "react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface CheckboxProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "children"> {
  label: ReactNode;
  description?: string | undefined;
  error?: string | undefined;
  indeterminate?: boolean;
  tone?: "primary" | "accent";
  haptic?: boolean;
}

/**
 * Checkbox táctil nativo (<input type="checkbox">) al estilo Stepbro Tasks.
 * Cumple Modern Web Guidance: target táctil >= 44px en <label>, soporte :indeterminate,
 * forced-colors: active y error anunciado por aria-invalid + role="alert".
 */
export function Checkbox({
  label,
  description,
  error,
  indeterminate = false,
  tone = "primary",
  haptic = true,
  className,
  id,
  onChange,
  disabled,
  ...rest
}: CheckboxProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const descId = `${inputId}-desc`;
  const errorId = `${inputId}-err`;
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  const describedBy = [description ? descId : null, error ? errorId : null]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={cn("min-w-0", className)}>
      <label
        htmlFor={inputId}
        className={cn(
          "flex min-h-[max(2.75rem,var(--ev-target-min))] items-start gap-3 py-1.5",
          disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
        )}
      >
        <input
          ref={inputRef}
          id={inputId}
          type="checkbox"
          disabled={disabled}
          aria-invalid={error ? "true" : "false"}
          aria-describedby={describedBy || undefined}
          data-tone={tone}
          data-error={error ? "true" : undefined}
          className="ev-checkbox-input mt-0.5"
          onChange={(event) => {
            if (haptic) triggerHaptic(10);
            onChange?.(event);
          }}
          {...rest}
        />
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="block text-sm leading-snug text-[var(--ev-on-bg)]">
            {label}
          </span>
          {description ? (
            <span id={descId} className="block text-xs leading-snug text-[var(--ev-muted)]">
              {description}
            </span>
          ) : null}
        </span>
      </label>

      {error ? (
        <p id={errorId} role="alert" className="mt-1 mb-0 pl-8 text-xs font-medium text-[var(--ev-danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
