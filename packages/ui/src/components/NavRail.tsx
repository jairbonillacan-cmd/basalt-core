import { type ReactNode } from "react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface NavItem<T extends string> {
  id: T;
  label: string;
  icon: ReactNode;
  badge?: number;
}

function formatBadgeCount(badge: number): string {
  return badge > 99 ? "99+" : String(badge);
}

export interface NavRailProps<T extends string> {
  label?: string;
  brand?: ReactNode;
  items: ReadonlyArray<NavItem<T>>;
  activeId: T;
  onSelect: (id: T) => void;
  footerAction?: ReactNode;
  className?: string;
}

/**
 * Desktop floating rail estilo Stepbro `style-5`:
 * botones 52x52 circulares que se transforman con overshoot spring a cuadro redondeado (16px) al activarse.
 */
export function NavRail<T extends string>({
  label = "Navegación principal",
  brand,
  items,
  activeId,
  onSelect,
  footerAction,
  className,
}: NavRailProps<T>) {
  return (
    <nav
      aria-label={label}
      className={cn(
        "flex flex-col items-center justify-between gap-4 rounded-[var(--ev-radius-xl)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-2.5",
        className,
      )}
    >
      <div className="flex flex-col items-center gap-2">
        {brand ? (
          <div className="mb-1 flex size-12 items-center justify-center rounded-full bg-[var(--ev-surface)]">
            {brand}
          </div>
        ) : null}

        {items.map((item) => {
          const isActive = item.id === activeId;
          const badgeLabel =
            item.badge && item.badge > 0 ? `${item.label} (${item.badge})` : item.label;
          return (
            <div key={item.id} className="relative inline-flex">
              <button
                type="button"
                aria-label={badgeLabel}
                aria-current={isActive ? "page" : undefined}
                data-active={isActive ? "true" : undefined}
                onClick={() => {
                  triggerHaptic(12);
                  onSelect(item.id);
                }}
                className={cn(
                  "ev-btn ev-btn-morph size-13",
                  isActive
                    ? "bg-[var(--ev-primary)] text-[var(--ev-on-primary)] shadow-[var(--ev-shadow-xs)]"
                    : "bg-[var(--ev-surface)] text-[var(--ev-secondary)] hover:text-[var(--ev-on-bg)]",
                )}
              >
                {item.icon}
              </button>
              {item.badge && item.badge > 0 ? (
                <span
                  aria-hidden="true"
                  className="ev-tabular pointer-events-none absolute -top-1 -right-1 z-[2] flex min-w-5 items-center justify-center rounded-full bg-[var(--ev-accent)] px-1 py-0.5 text-xs leading-none font-bold text-[var(--ev-on-accent)] ring-2 ring-[var(--ev-surface-low)]"
                >
                  {formatBadgeCount(item.badge)}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>

      {footerAction ? <div className="pt-2">{footerAction}</div> : null}
    </nav>
  );
}

export interface MobileDockProps<T extends string> {
  label?: string;
  items: ReadonlyArray<NavItem<T>>;
  activeId: T;
  onSelect: (id: T) => void;
  actionButton?: ReactNode;
  className?: string;
}

/**
 * Floating bottom dock móvil estilo Stepbro:
 * píldora translúcida elevada + pastilla activa con acento + badge seguro + acción derecha.
 */
export function MobileDock<T extends string>({
  label = "Navegación móvil",
  items,
  activeId,
  onSelect,
  actionButton,
  className,
}: MobileDockProps<T>) {
  return (
    <div
      className={cn(
        "flex items-center justify-center gap-3 pb-[max(0.5rem,env(safe-area-inset-bottom))]",
        className,
      )}
    >
      <nav
        aria-label={label}
        className="flex items-center gap-1 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-glass-bg)] p-1.5 shadow-[var(--ev-shadow-md)] backdrop-blur-2xl"
      >
        {items.map((item) => {
          const isActive = item.id === activeId;
          const badgeLabel =
            item.badge && item.badge > 0 ? `${item.label} (${item.badge})` : item.label;
          return (
            <div key={item.id} className="relative inline-flex">
              <button
                type="button"
                aria-label={badgeLabel}
                aria-current={isActive ? "page" : undefined}
                data-active={isActive ? "true" : undefined}
                onClick={() => {
                  triggerHaptic(14);
                  onSelect(item.id);
                }}
                className={cn(
                  "ev-btn min-h-12 min-w-14 rounded-full px-4",
                  isActive
                    ? "bg-[var(--ev-accent)] text-[var(--ev-on-accent)] shadow-[var(--ev-shadow-xs)]"
                    : "bg-transparent text-[var(--ev-secondary)]",
                )}
              >
                {item.icon}
              </button>
              {item.badge && item.badge > 0 ? (
                <span
                  aria-hidden="true"
                  className="ev-tabular pointer-events-none absolute -top-1 right-0 z-[2] flex min-w-5 items-center justify-center rounded-full bg-[var(--ev-primary)] px-1 py-0.5 text-xs leading-none font-bold text-[var(--ev-on-primary)] ring-2 ring-[var(--ev-bg)]"
                >
                  {formatBadgeCount(item.badge)}
                </span>
              ) : null}
            </div>
          );
        })}
      </nav>
      {actionButton ? <div className="shrink-0">{actionButton}</div> : null}
    </div>
  );
}
