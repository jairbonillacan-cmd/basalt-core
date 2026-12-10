import { forwardRef, useEffect, useId, useRef, type InputHTMLAttributes } from "react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface SwitchProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size"> {
  label: string;
  description?: string | undefined;
  tone?: "primary" | "accent";
  haptic?: boolean;
}

/**
 * Toggle binario nativo (<input type="checkbox" role="switch" switch>) con pista táctil
 * spring y fila clicable completa (sin zonas muertas ni wrappers de div).
 */
export const Switch = forwardRef<HTMLInputElement, SwitchProps>(function Switch(
  {
    label,
    description,
    tone = "accent",
    haptic = true,
    className,
    id,
    onChange,
    disabled,
    ...rest
  },
  forwardedRef,
) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const descId = `${inputId}-desc`;
  const innerRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    // Progresivamente añade el atributo HTML nativo `switch` (Safari 17.4+)
    el.setAttribute("switch", "");
  }, []);

  const setRefs = (node: HTMLInputElement | null) => {
    innerRef.current = node;
    if (typeof forwardedRef === "function") forwardedRef(node);
    else if (forwardedRef) forwardedRef.current = node;
  };

  return (
    <label
      htmlFor={inputId}
      className={cn(
        "flex min-h-12 cursor-pointer items-center justify-between gap-4 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-4 py-3 transition-colors duration-150",
        disabled ? "cursor-not-allowed opacity-50" : "hover:border-[var(--ev-outline-strong)]",
        className,
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[0.9375rem] leading-snug font-medium text-[var(--ev-on-bg)]">
          {label}
        </span>
        {description ? (
          <span
            id={descId}
            className="mt-0.5 block text-[0.8125rem] leading-snug text-[var(--ev-muted)]"
          >
            {description}
          </span>
        ) : null}
      </span>

      <input
        ref={setRefs}
        id={inputId}
        type="checkbox"
        role="switch"
        disabled={disabled}
        data-tone={tone}
        aria-describedby={description ? descId : undefined}
        onChange={(event) => {
          if (haptic) triggerHaptic(14);
          onChange?.(event);
        }}
        className="ev-switch-input"
        {...rest}
      />
    </label>
  );
});
