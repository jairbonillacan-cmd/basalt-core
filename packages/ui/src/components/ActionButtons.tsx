import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";
import { PopoverMenu, type PopoverMenuItem } from "./PopoverMenu";

export interface HoldConfirmButtonProps {
  label: string;
  ariaLabel?: string | undefined;
  confirmedLabel?: string;
  /** Duración en ms que el usuario debe mantener presionado (default 900ms) */
  holdMs?: number;
  onConfirm: () => void;
  icon?: ReactNode;
  disabled?: boolean;
  className?: string;
}

/**
 * Botón destructivo Hold-to-Confirm (`btn.hold-confirm` de devand-ui).
 * Requiere mantener presionado (pointer o Space/Enter) para evitar reembolsos o revocaciones accidentales.
 */
export function HoldConfirmButton({
  label,
  ariaLabel,
  confirmedLabel = "Confirmado",
  holdMs = 900,
  onConfirm,
  icon,
  disabled = false,
  className,
}: HoldConfirmButtonProps) {
  const [holding, setHolding] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [pct, setPct] = useState(0);
  const rafRef = useRef<number | null>(null);
  const resetTimerRef = useRef<number | null>(null);
  const startAtRef = useRef(0);

  const stopHold = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setHolding(false);
    setPct(0);
  }, []);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  const startHold = useCallback(() => {
    if (disabled || confirmed || rafRef.current !== null) return;
    startAtRef.current = performance.now();
    setHolding(true);

    const tick = (now: number) => {
      const progress = Math.min(1, (now - startAtRef.current) / Math.max(120, holdMs));
      setPct(progress * 100);
      if (progress >= 1) {
        rafRef.current = null;
        setHolding(false);
        setConfirmed(true);
        triggerHaptic(22);
        onConfirm();
        resetTimerRef.current = window.setTimeout(() => {
          setConfirmed(false);
          setPct(0);
        }, 1600);
        return;
      }
      rafRef.current = window.requestAnimationFrame(tick);
    };
    rafRef.current = window.requestAnimationFrame(tick);
  }, [confirmed, disabled, holdMs, onConfirm]);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if ((event.key === " " || event.key === "Enter") && !event.repeat) {
      event.preventDefault();
      startHold();
    }
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === " " || event.key === "Enter") {
      stopHold();
    }
  };

  return (
    <button
      type="button"
      aria-label={ariaLabel}
      disabled={disabled}
      data-holding={holding ? "true" : undefined}
      data-confirmed={confirmed ? "true" : undefined}
      onPointerDown={(event) => {
        if (event.button === 0) startHold();
      }}
      onPointerUp={stopHold}
      onPointerLeave={stopHold}
      onPointerCancel={stopHold}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onBlur={stopHold}
      style={{ "--ev-hold-pct": `${pct.toFixed(1)}%` } as CSSProperties}
      className={cn(
        "ev-btn ev-hold-btn rounded-full border px-4.5 py-2.5 text-sm font-medium",
        confirmed
          ? "border-transparent bg-[var(--ev-danger)] text-[var(--ev-on-danger)]"
          : "border-[var(--ev-danger-bd)] bg-[var(--ev-danger-bg)] text-[var(--ev-danger)]",
        className,
      )}
    >
      <span aria-hidden="true" className="ev-hold-fill" />
      <span className="relative z-1 inline-flex items-center gap-2">
        {confirmed ? <Check className="size-4 shrink-0" aria-hidden="true" /> : icon}
        <span className="truncate">{confirmed ? confirmedLabel : label}</span>
      </span>
    </button>
  );
}

export interface SplitButtonProps {
  label: string;
  onAction: () => void;
  items: readonly PopoverMenuItem[];
  menuLabel?: string;
  leftIcon?: ReactNode;
  variant?: "primary" | "surface";
  disabled?: boolean;
  className?: string;
}

/**
 * Botón dividido (`btn.split` de devand-ui): acción primaria + disparador Popover Top-Layer acoplado.
 */
export function SplitButton({
  label,
  onAction,
  items,
  menuLabel = "Más acciones",
  leftIcon,
  variant = "primary",
  disabled = false,
  className,
}: SplitButtonProps) {
  const isPrimary = variant === "primary";

  return (
    <div
      role="group"
      aria-label={label}
      className={cn(
        "inline-flex items-stretch rounded-full border shadow-[var(--ev-shadow-xs)]",
        isPrimary
          ? "border-transparent bg-[var(--ev-primary)] text-[var(--ev-on-primary)]"
          : "border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-on-bg)]",
        disabled && "opacity-45",
        className,
      )}
    >
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          triggerHaptic(12);
          onAction();
        }}
        className="ev-btn min-h-11 rounded-l-full rounded-r-none border-0 bg-transparent py-2 pr-3.5 pl-4.5 text-sm font-medium text-inherit"
      >
        {leftIcon ? <span className="inline-flex shrink-0 items-center">{leftIcon}</span> : null}
        <span className="truncate">{label}</span>
      </button>

      <span
        aria-hidden="true"
        className="my-2 w-px shrink-0 bg-current opacity-20"
      />

      <PopoverMenu
        triggerLabel={menuLabel}
        align="end"
        variant="translucent"
        items={items}
        trigger={({ id, popoverTarget, expanded, onKeyDown }) => (
          <button
            id={id}
            type="button"
            disabled={disabled}
            popoverTarget={popoverTarget}
            aria-label={menuLabel}
            aria-haspopup="menu"
            aria-expanded={expanded}
            onKeyDown={onKeyDown}
            className="ev-btn min-h-11 rounded-l-none rounded-r-full border-0 bg-transparent px-3 text-inherit"
          >
            <ChevronDown
              className={cn("size-4 transition-transform duration-150", expanded && "rotate-180")}
              aria-hidden="true"
            />
          </button>
        )}
      />
    </div>
  );
}

export interface IconSwapButtonProps {
  icon: ReactNode;
  swappedIcon: ReactNode;
  label: string;
  swappedLabel: string;
  /** Estado controlado opcional (ej. selector de tema claro/oscuro) */
  active?: boolean | undefined;
  /** Renderiza botón circular solo con ícono y `aria-label` accesible */
  iconOnly?: boolean;
  /** Tono al estar activo: "success" (confirmaciones) o "neutral" (toggles monocromos) */
  tone?: "success" | "neutral";
  /** Elemento auxiliar derecho opcional (ej. chevron en fila de acción) */
  trailing?: ReactNode;
  ariaLabel?: string | undefined;
  /** Duración del estado confirmado antes de volver (0 = controlado por toggle) */
  revertMs?: number;
  onSwap?: (active: boolean) => void;
  variant?: "surface" | "outline" | "ghost";
  className?: string;
}

/**
 * Botón Icon-Swap (`btn.icon-swap` de devand-ui) con transición de ícono con blur suave (<= 2px).
 */
export function IconSwapButton({
  icon,
  swappedIcon,
  label,
  swappedLabel,
  active,
  iconOnly = false,
  tone = "success",
  trailing,
  ariaLabel,
  revertMs = 1600,
  onSwap,
  variant = "surface",
  className,
}: IconSwapButtonProps) {
  const [internalSwapped, setInternalSwapped] = useState(false);
  const timerRef = useRef<number | null>(null);
  const isControlled = active !== undefined;
  const swapped = isControlled ? active : internalSwapped;

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleClick = () => {
    triggerHaptic(12);
    if (isControlled) {
      onSwap?.(!swapped);
      return;
    }
    if (revertMs === 0) {
      setInternalSwapped((prev) => {
        const next = !prev;
        onSwap?.(next);
        return next;
      });
      return;
    }
    setInternalSwapped(true);
    onSwap?.(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setInternalSwapped(false);
    }, revertMs);
  };

  const resolvedAriaLabel = ariaLabel ?? (iconOnly ? (swapped ? swappedLabel : label) : undefined);

  return (
    <button
      type="button"
      aria-label={resolvedAriaLabel}
      aria-pressed={isControlled || revertMs === 0 ? swapped : undefined}
      onClick={handleClick}
      data-variant={variant}
      data-swapped={swapped ? "true" : undefined}
      className={cn(
        "ev-btn rounded-full border text-sm font-medium",
        iconOnly ? "size-11 shrink-0 p-0 sm:size-10" : "px-4 py-2",
        swapped && tone === "success"
          ? "border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] text-[var(--ev-success)]"
          : variant === "outline"
            ? "border-[var(--ev-outline-strong)] bg-transparent text-[var(--ev-on-bg)]"
            : variant === "ghost"
              ? "border-transparent bg-transparent text-[var(--ev-on-bg)]"
              : "border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-on-bg)]",
        className,
      )}
    >
      <span className="inline-grid size-4 shrink-0 place-items-center" aria-hidden="true">
        <span className="ev-copy-icon" data-visible={swapped ? "false" : "true"}>
          {icon}
        </span>
        <span className="ev-copy-icon" data-visible={swapped ? "true" : "false"}>
          {swappedIcon}
        </span>
      </span>
      {!iconOnly ? <span className="min-w-0 flex-1 truncate text-left">{swapped ? swappedLabel : label}</span> : null}
      {trailing ? <span className="inline-flex shrink-0 items-center">{trailing}</span> : null}
    </button>
  );
}
