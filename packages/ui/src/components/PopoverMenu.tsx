import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface PopoverMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface PopoverMenuProps {
  triggerLabel: string;
  trigger: (props: {
    id: string;
    popoverTarget: string;
    expanded: boolean;
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  }) => ReactNode;
  items: ReadonlyArray<PopoverMenuItem>;
  align?: "start" | "end";
  variant?: "default" | "inverted" | "translucent";
  className?: string;
}

/**
 * Menú contextual nativo Top-Layer (`popover="auto"`) con CSS Anchor Positioning,
 * fallback por coordenadas para navegadores sin `position-area` y navegación por flechas.
 */
export function PopoverMenu({
  triggerLabel,
  trigger,
  items,
  align = "end",
  variant = "inverted",
  className,
}: PopoverMenuProps) {
  const baseId = useId();
  const anchorName = `--ev-menu-${baseId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const triggerId = `${baseId}-trigger`;
  const menuId = `${baseId}-menu`;
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerWrapRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);

  const getEnabledItems = useCallback((): HTMLButtonElement[] => {
    const menu = menuRef.current;
    if (!menu) return [];
    return Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));
  }, []);

  const positionFallback = useCallback(() => {
    const menu = menuRef.current;
    const triggerEl = triggerWrapRef.current?.querySelector<HTMLElement>("button");
    if (!menu || !triggerEl) return;
    if (typeof window === "undefined" || window.CSS?.supports?.("position-area", "block-end")) {
      return;
    }

    const triggerRect = triggerEl.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const gap = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let top = triggerRect.bottom + gap;
    if (top + menuRect.height > vh - 12 && triggerRect.top - menuRect.height - gap >= 12) {
      top = triggerRect.top - menuRect.height - gap;
    }

    let left =
      align === "end" ? triggerRect.right - menuRect.width : triggerRect.left;
    left = Math.min(Math.max(12, left), Math.max(12, vw - menuRect.width - 12));

    menu.style.top = `${Math.round(top)}px`;
    menu.style.left = `${Math.round(left)}px`;
  }, [align]);

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const controller = new AbortController();

    const handleToggle = (event: Event) => {
      const toggleEvent = event as Event & { newState?: "open" | "closed" };
      const isNowOpen = toggleEvent.newState === "open";
      setOpen(isNowOpen);
      if (isNowOpen) {
        positionFallback();
      }
    };

    menu.addEventListener("toggle", handleToggle, { signal: controller.signal });
    return () => controller.abort();
  }, [positionFallback]);

  const closeMenu = useCallback(() => {
    const menu = menuRef.current;
    if (!menu) return;
    if (typeof menu.hidePopover === "function") {
      try {
        menu.hidePopover();
      } catch {
        // Ignore if already closed (e.g. jsdom)
      }
    }
    setOpen(false);
  }, []);

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    const menu = menuRef.current;
    if (!menu) return;
    if (!open && typeof menu.showPopover === "function") {
      try {
        menu.showPopover();
      } catch {
        // Ignore if unsupported
      }
    }
    window.requestAnimationFrame(() => {
      getEnabledItems()[0]?.focus();
    });
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const enabled = getEnabledItems();
    if (enabled.length === 0) return;

    const current = enabled.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      enabled[(current + 1) % enabled.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      enabled[(current - 1 + enabled.length) % enabled.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      enabled[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      enabled[enabled.length - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeMenu();
      triggerWrapRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    }
  };

  return (
    <div ref={triggerWrapRef} style={{ anchorName } as CSSProperties} className="relative inline-flex">
      {trigger({
        id: triggerId,
        popoverTarget: menuId,
        expanded: open,
        onKeyDown: handleTriggerKeyDown,
      })}

      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        role="menu"
        aria-label={triggerLabel}
        data-align={align}
        data-variant={variant}
        style={{ positionAnchor: anchorName } as CSSProperties}
        onKeyDown={handleMenuKeyDown}
        className={cn("ev-popover-menu", className)}
      >
        {items.map((item) => (
          <div key={item.id}>
            {item.separatorBefore ? (
              <hr
                aria-hidden="true"
                className={cn(
                  "my-1.5 border-0 border-t",
                  variant === "inverted"
                    ? "border-[oklch(1_0_0/0.12)]"
                    : "border-[var(--ev-outline-variant)]",
                )}
              />
            ) : null}
            <button
              type="button"
              role="menuitem"
              disabled={item.disabled}
              data-danger={item.danger ? "true" : undefined}
              onClick={() => {
                if (item.disabled) return;
                triggerHaptic(12);
                item.onSelect();
                closeMenu();
              }}
              className="ev-menu-item disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span className="inline-flex size-4 shrink-0 items-center justify-center opacity-80" aria-hidden="true">
                {item.icon}
              </span>
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.shortcut ? (
                <span aria-hidden="true" className="ev-tabular ml-auto pl-3 text-xs opacity-55">
                  {item.shortcut}
                </span>
              ) : null}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
