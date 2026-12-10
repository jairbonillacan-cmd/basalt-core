import { useId, type TextareaHTMLAttributes } from "react";
import { cn } from "../utils/cn";

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  showCount?: boolean;
}

/**
 * Textarea elevado con auto-crecimiento progresivo CSS (field-sizing: content, MWG).
 * Mantiene 1rem anti-zoom iOS, hint superior y contador tabular opcional.
 */
export function Textarea({
  label,
  hint,
  error,
  showCount = false,
  maxLength,
  value,
  defaultValue,
  className,
  id,
  ...rest
}: TextareaProps) {
  const autoId = useId();
  const fieldId = id ?? autoId;
  const hintId = `${fieldId}-hint`;
  const errorId = `${fieldId}-err`;

  const currentLength =
    typeof value === "string"
      ? value.length
      : typeof defaultValue === "string"
        ? defaultValue.length
        : 0;

  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(" ");

  return (
    <div className={cn("ev-field-wrap", className)}>
      {hint ? (
        <p id={hintId} className="mt-0 mb-1.5 px-1 text-xs text-[var(--ev-muted)]">
          {hint}
        </p>
      ) : null}

      <div className="ev-field-box flex-col" data-error={error ? "true" : undefined}>
        <label
          htmlFor={fieldId}
          className="pointer-events-none absolute top-2 left-4 text-xs font-medium text-[var(--ev-muted)]"
        >
          {label}
        </label>

        <textarea
          id={fieldId}
          value={value}
          defaultValue={defaultValue}
          maxLength={maxLength}
          aria-invalid={error ? "true" : "false"}
          aria-describedby={describedBy || undefined}
          className="ev-textarea focus:outline-none"
          {...rest}
        />

        {showCount && maxLength ? (
          <div className="flex justify-end px-3.5 pb-2">
            <span
              className={cn(
                "ev-tabular text-[0.6875rem]",
                currentLength >= maxLength ? "text-[var(--ev-warning)]" : "text-[var(--ev-muted)]",
              )}
            >
              {currentLength}/{maxLength}
            </span>
          </div>
        ) : null}
      </div>

      {error ? (
        <p id={errorId} role="alert" className="mt-1.5 mb-0 px-1 text-xs font-medium text-[var(--ev-danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
