import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { HelpCircle } from "lucide-react";
import { cn } from "../utils/cn";

// Grupo global de skip-delay (Emil Kowalski): si un tooltip se abrió recientemente, los siguientes abren al instante
let lastTooltipClosedAt = 0;

export interface TooltipProps {
  content: ReactNode;
  /** Render prop del trigger cuando variant="tooltip" */
  children?: (triggerProps: {
    ref: (node: HTMLElement | null) => void;
    "aria-describedby": string;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onFocus: () => void;
    onBlur: () => void;
  }) => ReactNode;
  /** "toggletip" renderiza un botón "?" accesible por toque y teclado (MWG tooltip/toggletip) */
  variant?: "tooltip" | "toggletip";
  /** Nombre accesible para variant="toggletip" (ej. "Más información sobre el IVA 16%") */
  label?: string | undefined;
  delayMs?: number;
  className?: string;
}

/**
 * Tooltip y Toggletip Top-Layer nativo (Modern Web Guidance tooltip + Emil skip-delay).
 * Cumple WCAG 1.4.13 (hoverable, dismissible con Esc, persistent) y funciona en móvil vía toggletip.
 */
export function Tooltip({
  content,
  children,
  variant = "tooltip",
  label = "Más información",
  delayMs = 260,
  className,
}: TooltipProps) {
  const tipId = useId();
  const anchorName = `--ev-tip-${tipId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const triggerRef = useRef<HTMLElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);

  const [open, setOpen] = useState(false);
  const [instant, setInstant] = useState(false);

  const clearTimers = useCallback(() => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current);
      openTimer.current = null;
    }
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const positionFallback = useCallback(() => {
    const trigger = triggerRef.current;
    const pop = popRef.current;
    if (!trigger || !pop) return;
    if (typeof window !== "undefined" && window.CSS?.supports?.("position-area", "block-start")) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const top = Math.max(8, rect.top - (pop.offsetHeight || 36) - 8);
    const left = Math.min(
      Math.max(8, rect.left + rect.width / 2 - (pop.offsetWidth || 160) / 2),
      window.innerWidth - (pop.offsetWidth || 160) - 8,
    );
    pop.style.top = `${top}px`;
    pop.style.left = `${left}px`;
  }, []);

  const show = useCallback(
    (skipDelay = false) => {
      clearTimers();
      const recent = performance.now() - lastTooltipClosedAt < 450;
      const shouldInstant = skipDelay || recent;
      setInstant(shouldInstant);

      const reveal = () => {
        const pop = popRef.current;
        if (!pop) return;
        try {
          if (typeof pop.showPopover === "function" && !pop.matches(":popover-open")) {
            pop.showPopover();
          }
        } catch {
          // jsdom / fallback sin popover API
        }
        setOpen(true);
        positionFallback();
      };

      if (shouldInstant) {
        reveal();
      } else {
        openTimer.current = window.setTimeout(reveal, delayMs);
      }
    },
    [clearTimers, delayMs, positionFallback],
  );

  const hide = useCallback(
    (immediate = false) => {
      clearTimers();
      const closeNow = () => {
        const pop = popRef.current;
        try {
          if (pop && typeof pop.hidePopover === "function" && pop.matches(":popover-open")) {
            pop.hidePopover();
          }
        } catch {
          // noop
        }
        setOpen(false);
        lastTooltipClosedAt = performance.now();
      };

      if (immediate) {
        closeNow();
      } else {
        closeTimer.current = window.setTimeout(closeNow, 110);
      }
    },
    [clearTimers],
  );

  useEffect(() => {
    const pop = popRef.current;
    if (!pop) return;
    const onToggle = () => {
      try {
        const isOpen = pop.matches(":popover-open");
        setOpen(isOpen);
        if (isOpen) positionFallback();
      } catch {
        // noop
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && open) hide(true);
    };
    pop.addEventListener("toggle", onToggle);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimers();
      pop.removeEventListener("toggle", onToggle);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [clearTimers, hide, open, positionFallback]);

  const setTriggerNode = useCallback(
    (node: HTMLElement | null) => {
      triggerRef.current = node;
      if (node) {
        node.style.setProperty("anchor-name", anchorName);
      }
    },
    [anchorName],
  );

  if (variant === "toggletip") {
    // Dejamos que el atributo nativo popoverTarget gestione el toggle en click/Enter/Espacio sin doble disparo
    return (
      <span className={cn("inline-flex items-center", className)}>
        <button
          ref={setTriggerNode}
          type="button"
          popoverTarget={tipId}
          aria-label={label}
          aria-expanded={open}
          onClick={() => {
            // Fallback para entornos sin Popover API (ej. jsdom)
            const pop = popRef.current;
            if (pop && typeof pop.togglePopover !== "function") {
              setOpen((prev) => !prev);
            }
          }}
          className="ev-btn size-11 rounded-full bg-[var(--ev-surface)] p-0 text-[var(--ev-muted)] sm:size-7 sm:min-h-7 sm:min-w-7"
        >
          <HelpCircle className="size-3.5" aria-hidden="true" />
        </button>

        <div
          ref={popRef}
          id={tipId}
          role="tooltip"
          popover="auto"
          style={{ positionAnchor: anchorName } as CSSProperties}
          className="ev-tooltip"
        >
          {content}
        </div>
      </span>
    );
  }

  return (
    <span className={cn("inline-flex items-center", className)}>
      {children?.({
        ref: setTriggerNode,
        "aria-describedby": tipId,
        onMouseEnter: () => show(false),
        onMouseLeave: () => hide(false),
        onFocus: () => show(true),
        onBlur: () => hide(true),
      })}

      <div
        ref={popRef}
        id={tipId}
        role="tooltip"
        popover="manual"
        data-instant={instant ? "true" : undefined}
        onMouseEnter={clearTimers}
        onMouseLeave={() => hide(false)}
        style={{ positionAnchor: anchorName } as React.CSSProperties}
        className="ev-tooltip"
      >
        {content}
      </div>
    </span>
  );
}
