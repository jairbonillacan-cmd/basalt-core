import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type PointerEvent,
  type ReactNode,
} from "react";
import { Check } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export type ButtonVariant =
  | "primary"
  | "surface"
  | "tonal"
  | "ghost"
  | "danger"
  | "glass"
  | "outline";
export type ButtonSize = "sm" | "md" | "lg" | "xl" | "icon";
export type ButtonShape = "squircle" | "pill" | "morph";
export type ButtonDepth = "flat" | "bright" | "cap";
export type ButtonAsyncState = "idle" | "loading" | "success";

interface RippleWave {
  id: number;
  x: number;
  y: number;
  size: number;
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  shape?: ButtonShape;
  depth?: ButtonDepth;
  motion?: "none" | "spring-pop";
  active?: boolean;
  loading?: boolean;
  loadingText?: string;
  /** Estado asíncrono (btn.async): transición idle -> loading -> success con ancho estable cero CLS */
  asyncState?: ButtonAsyncState;
  successText?: string;
  ripple?: boolean;
  haptic?: boolean;
  leftIcon?: ReactNode;
  rightIcon?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: "bg-[var(--ev-primary)] text-[var(--ev-on-primary)] shadow-[var(--ev-shadow-xs)]",
  surface: "bg-[var(--ev-surface)] text-[var(--ev-on-bg)] border-[var(--ev-outline-variant)]",
  tonal: "bg-[var(--ev-accent-bg)] text-[var(--ev-on-bg)] border-[var(--ev-accent-bd)]",
  ghost: "bg-transparent text-[var(--ev-on-bg)]",
  outline: "bg-transparent text-[var(--ev-on-bg)] border-[var(--ev-outline-strong)]",
  danger: "bg-[var(--ev-danger-bg)] text-[var(--ev-danger)] border-[var(--ev-danger-bd)]",
  glass: "bg-[var(--ev-glass-bg)] text-[var(--ev-on-bg)] border-[var(--ev-outline-variant)] backdrop-blur-xl",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: "min-h-11 px-3.5 py-2 text-[0.8125rem] sm:min-h-9",
  md: "min-h-11 px-4.5 py-2.5 text-sm",
  lg: "min-h-12 px-6 py-3 text-[0.9375rem]",
  xl: "min-h-14 px-7 py-3.5 text-base font-semibold",
  icon: "size-11 p-0",
};

const SHAPE_CLASSES: Record<ButtonShape, string> = {
  squircle: "rounded-[var(--ev-radius-sm)]",
  pill: "rounded-full",
  morph: "ev-btn-morph",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "surface",
    size = "md",
    shape = "squircle",
    depth = "flat",
    motion = "none",
    active = false,
    loading = false,
    loadingText,
    asyncState,
    successText = "Listo",
    ripple = true,
    haptic = false,
    leftIcon,
    rightIcon,
    className,
    children,
    onPointerDown,
    disabled,
    type = "button",
    ...rest
  },
  ref,
) {
  const [waves, setWaves] = useState<RippleWave[]>([]);
  const nextWaveId = useRef(0);
  const timersRef = useRef<Set<number>>(new Set());

  const resolvedState: ButtonAsyncState = asyncState ?? (loading ? "loading" : "idle");
  const isLoading = resolvedState === "loading";
  const isSuccess = resolvedState === "success";
  const isDisabled = Boolean(disabled || isLoading);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timerId of timers) window.clearTimeout(timerId);
      timers.clear();
    };
  }, []);

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      onPointerDown?.(event);
      if (isDisabled) return;
      if (haptic) triggerHaptic(16);
      if (!ripple) return;

      const rect = event.currentTarget.getBoundingClientRect();
      const maxDim = Math.max(rect.width, rect.height, 44);
      nextWaveId.current += 1;
      const id = nextWaveId.current;
      const wave: RippleWave = {
        id,
        x: event.clientX - rect.left - maxDim / 2,
        y: event.clientY - rect.top - maxDim / 2,
        size: maxDim,
      };
      setWaves((prev) => [...prev.slice(-2), wave]);
      const timerId = window.setTimeout(() => {
        timersRef.current.delete(timerId);
        setWaves((prev) => prev.filter((item) => item.id !== id));
      }, 460);
      timersRef.current.add(timerId);
    },
    [haptic, isDisabled, onPointerDown, ripple],
  );

  const toneClass = isSuccess
    ? "bg-[var(--ev-success-bg)] text-[var(--ev-success)] border-[var(--ev-success-bd)]"
    : active && variant !== "primary"
      ? "bg-[var(--ev-primary)] text-[var(--ev-on-primary)] shadow-[var(--ev-shadow-xs)]"
      : VARIANT_CLASSES[variant];

  const isAsync = asyncState !== undefined;

  return (
    <button
      ref={ref}
      type={type}
      disabled={isDisabled}
      aria-busy={isLoading || undefined}
      data-variant={variant}
      data-depth={depth !== "flat" ? depth : undefined}
      data-active={active ? "true" : undefined}
      data-state={isAsync ? resolvedState : undefined}
      onPointerDown={handlePointerDown}
      className={cn(
        "ev-btn",
        toneClass,
        SIZE_CLASSES[size],
        SHAPE_CLASSES[shape],
        motion === "spring-pop" && "ev-spring-pop",
        className,
      )}
      {...rest}
    >
      {waves.map((wave) => (
        <span
          key={wave.id}
          aria-hidden="true"
          className="ev-ripple-wave"
          style={{
            left: `${wave.x}px`,
            top: `${wave.y}px`,
            width: `${wave.size}px`,
            height: `${wave.size}px`,
          }}
        />
      ))}

      {isAsync ? (
        /* Grid superpuesto: reserva exactamente el ancho del estado más largo para CLS = 0.00 */
        <span className="relative z-1 inline-grid place-items-center">
          <span
            aria-hidden={resolvedState !== "idle"}
            className={cn(
              "col-start-1 row-start-1 inline-flex items-center gap-2 transition-opacity duration-150",
              resolvedState !== "idle" && "invisible opacity-0",
            )}
          >
            {leftIcon ? <span className="inline-flex shrink-0 items-center">{leftIcon}</span> : null}
            <span className="truncate">{children}</span>
            {rightIcon ? <span className="inline-flex shrink-0 items-center">{rightIcon}</span> : null}
          </span>
          <span
            aria-hidden={!isLoading}
            className={cn(
              "col-start-1 row-start-1 inline-flex items-center gap-2 transition-opacity duration-150",
              !isLoading && "invisible opacity-0",
            )}
          >
            <span className="ev-spinner-ring shrink-0" aria-hidden="true" />
            <span className="truncate">{loadingText ?? "Guardando…"}</span>
          </span>
          <span
            aria-hidden={!isSuccess}
            className={cn(
              "col-start-1 row-start-1 inline-flex items-center gap-1.5 transition-opacity duration-150",
              !isSuccess && "invisible opacity-0",
            )}
          >
            <Check className="size-4 shrink-0" aria-hidden="true" />
            <span className="truncate">{successText}</span>
          </span>
        </span>
      ) : (
        <>
          {isLoading ? (
            <span className="ev-spinner-ring relative z-1 shrink-0" aria-hidden="true" />
          ) : leftIcon ? (
            <span className="relative z-1 inline-flex shrink-0 items-center">{leftIcon}</span>
          ) : null}
          {isLoading && loadingText ? (
            <span className="relative z-1 min-w-0 truncate">{loadingText}</span>
          ) : children ? (
            <span className="relative z-1 min-w-0 truncate">{children}</span>
          ) : null}
          {!isLoading && rightIcon ? (
            <span className="relative z-1 inline-flex shrink-0 items-center">{rightIcon}</span>
          ) : null}
        </>
      )}
    </button>
  );
});
