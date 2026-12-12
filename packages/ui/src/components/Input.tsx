import { forwardRef, useEffect, useId, useRef, type InputHTMLAttributes, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "../utils/cn";
import { isReducedMotion } from "../utils/tilt";

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  label: string;
  error?: string | undefined;
  /** Incrementa este contador en envíos inválidos repetidos para reproducir `ev-error-shake` sin perder foco */
  errorNonce?: number | undefined;
  hint?: string | undefined;
  /** Coloca pistas arriba del campo por defecto para que autofill/teclado móvil no las tape */
  hintPosition?: "top" | "bottom";
  /** Acabado táctil (elevated, filled o glass) mapeado a tokens --ev-* */
  surfaceStyle?: "elevated" | "filled" | "glass";
  mono?: boolean;
  otp?: boolean;
  clearable?: boolean;
  onClear?: () => void;
  trailing?: ReactNode;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    label,
    error,
    errorNonce = 0,
    hint,
    hintPosition = "top",
    surfaceStyle = "elevated",
    mono = false,
    otp = false,
    clearable = false,
    onClear,
    trailing,
    className,
    id,
    type,
    value,
    required,
    inputMode,
    autoComplete,
    spellCheck,
    autoCorrect,
    autoCapitalize,
    pattern,
    ...rest
  },
  ref,
) {
  const autoId = useId();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const inputId = id ?? autoId;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  const hasError = Boolean(error);

  useEffect(() => {
    if (!hasError || errorNonce <= 0 || isReducedMotion()) return;
    const box = boxRef.current;
    if (!box || typeof box.animate !== "function") return;
    const anim = box.animate(
      [
        { transform: "translateX(0)" },
        { transform: "translateX(-5px)" },
        { transform: "translateX(5px)" },
        { transform: "translateX(-3.5px)" },
        { transform: "translateX(3px)" },
        { transform: "translateX(0)" },
      ],
      { duration: 280, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
    );
    return () => {
      try {
        anim.cancel();
      } catch {
        // noop
      }
    };
  }, [errorNonce, hasError]);

  const resolvedType = otp ? "text" : (type ?? "text");
  const isIdentifier =
    otp || resolvedType === "email" || resolvedType === "search" || resolvedType === "url";

  const hasValue = typeof value === "string" ? value.length > 0 : Boolean(value);
  const showClear = Boolean(clearable && onClear && hasValue && !rest.disabled && !rest.readOnly);

  const describedByIds = [hint ? hintId : null, hasError ? errorId : null].filter(Boolean);
  const describedBy = describedByIds.length > 0 ? describedByIds.join(" ") : undefined;

  return (
    <div className={cn("ev-field-wrap gap-1.5", className)}>
      {hint && hintPosition === "top" ? (
        <p id={hintId} className="m-0 px-1 text-xs leading-snug text-[var(--ev-muted)]">
          {hint}
        </p>
      ) : null}

      <div
        ref={boxRef}
        className="ev-field-box"
        data-surface={surfaceStyle !== "elevated" ? surfaceStyle : undefined}
        data-error={hasError ? "true" : undefined}
      >
        <label
          htmlFor={inputId}
          className={cn(
            "pointer-events-none absolute top-2.5 right-4 left-4 truncate text-xs font-medium tracking-tight transition-colors duration-150",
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
        <input
          ref={ref}
          id={inputId}
          type={resolvedType}
          value={value}
          required={required}
          inputMode={otp ? (inputMode ?? "numeric") : inputMode}
          autoComplete={otp ? (autoComplete ?? "one-time-code") : autoComplete}
          pattern={otp ? (pattern ?? "\\d{6}") : pattern}
          spellCheck={spellCheck ?? (isIdentifier ? false : undefined)}
          autoCorrect={autoCorrect ?? (isIdentifier ? "off" : undefined)}
          autoCapitalize={autoCapitalize ?? (isIdentifier ? "none" : undefined)}
          aria-invalid={hasError ? "true" : "false"}
          aria-describedby={describedBy}
          className={cn(
            "w-full min-w-0 bg-transparent px-4 pt-6 pb-2.5 text-base text-[var(--ev-on-bg)] placeholder:text-[var(--ev-muted)] focus-visible:outline-none",
            mono && "ev-tabular",
            otp && "ev-tabular text-center text-xl font-semibold tracking-[0.42em]",
            Boolean(trailing || showClear) && "pr-2",
          )}
          {...rest}
        />
        {showClear ? (
          <div className="flex shrink-0 items-center pr-2">
            <button
              type="button"
              onClick={onClear}
              aria-label={`Limpiar ${label}`}
              className="ev-btn size-8 min-h-8 rounded-full bg-[var(--ev-surface)] text-[var(--ev-muted)] hover:text-[var(--ev-on-bg)]"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {trailing ? (
          <div className="flex shrink-0 items-center pr-3">{trailing}</div>
        ) : null}
      </div>

      {hasError ? (
        <p id={errorId} role="alert" className="m-0 px-1 text-xs font-medium text-[var(--ev-danger)]">
          {error}
        </p>
      ) : null}
      {hint && hintPosition === "bottom" && !hasError ? (
        <p id={hintId} className="m-0 px-1 text-xs leading-snug text-[var(--ev-muted)]">
          {hint}
        </p>
      ) : null}
    </div>
  );
});
