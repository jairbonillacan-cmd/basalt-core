import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ArrowRight, ArrowUpRight, LogIn, Menu, X } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";
import { Avatar } from "./Avatar";
import { BrandCoreLogo } from "./BrandMark";

export interface NavMenuLink {
  id: string;
  label: string;
  description?: string | undefined;
  href?: string | undefined;
  external?: boolean;
  current?: boolean;
  onClick?: (() => void) | undefined;
}

export interface NavMenuSection {
  id: string;
  title: string;
  links: readonly NavMenuLink[];
}

export interface TopNavbarProps {
  /** Por defecto renderiza el `<BrandLogo variant="horizontal" />` oficial de eventos.now */
  brand?: ReactNode;
  brandHref?: string | undefined;
  /** Activa `anim.sticky-fold` al hacer scroll > 28px (respeta safe-area-inset-top) */
  stickyFold?: boolean;
  /** Si se provee user, muestra la píldora autenticada con Avatar; si no, botón o enlace "Entrar" */
  user?: { name: string; email?: string; avatarSrc?: string } | null | undefined;
  loginHref?: string | undefined;
  loginLabel?: string | undefined;
  onLoginClick?: (() => void) | undefined;
  sections: readonly NavMenuSection[];
  promoCta?: { prefix: string; label: string; href?: string; onClick?: () => void } | undefined;
  /** Acción auxiliar opcional junto al botón de sesión (ej. selector de polaridad oscuro/claro) */
  trailingSlot?: ReactNode;
  /** "bar" = barra editorial de borde a borde con hairline inferior (default); "floating" = cápsula redondeada */
  variant?: "bar" | "floating";
  /** "auto" abre popover en escritorio (>=1024px) y cortina frosted 100dvh en móvil; forzable para vista previa */
  menuPresentation?: "auto" | "popover" | "fullscreen";
  className?: string;
}

/**
 * Cabecera pública de Storefront (replica header + menú desktop solid-panel + cortina móvil frosted 100dvh de shows.link).
 * Cumple Modern Web Guidance navbar: un solo <nav>, links en Tab order normal y <dialog> Top Layer con overscroll-behavior: contain.
 */
export function TopNavbar({
  brand,
  brandHref = "#main-content",
  stickyFold = false,
  user,
  loginHref,
  loginLabel = "Entrar",
  onLoginClick,
  sections,
  promoCta,
  trailingSlot,
  variant = "bar",
  menuPresentation = "auto",
  className,
}: TopNavbarProps) {
  const popId = useId();
  const anchorName = `--ev-nav-${popId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  const [mobileOpen, setMobileOpen] = useState(false);
  const [desktopOpen, setDesktopOpen] = useState(false);
  const [folded, setFolded] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(menuPresentation === "fullscreen");

  const resolvedBrand = brand ?? <BrandCoreLogo variant="horizontal" size="sm" decorative />;

  useEffect(() => {
    if (menuPresentation === "fullscreen") {
      setIsMobileViewport(true);
      return;
    }
    if (menuPresentation === "popover") {
      setIsMobileViewport(false);
      return;
    }
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      setIsMobileViewport(false);
      return;
    }
    const mq = window.matchMedia("(max-width: 1023px)");
    const sync = () => setIsMobileViewport(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [menuPresentation]);

  useEffect(() => {
    if (!stickyFold || typeof window === "undefined") {
      setFolded(false);
      return;
    }
    const controller = new AbortController();
    const onScroll = () => setFolded(window.scrollY > 28);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true, signal: controller.signal });
    return () => controller.abort();
  }, [stickyFold]);

  const useFullscreen = useCallback(() => {
    if (menuPresentation === "fullscreen") return true;
    if (menuPresentation === "popover") return false;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return isMobileViewport;
    return window.matchMedia("(max-width: 1023px)").matches;
  }, [isMobileViewport, menuPresentation]);

  const positionFallback = useCallback(() => {
    const trigger = triggerRef.current;
    const pop = popRef.current;
    if (!trigger || !pop) return;
    if (typeof window !== "undefined" && window.CSS?.supports?.("position-area", "block-end")) {
      return;
    }
    const r = trigger.getBoundingClientRect();
    const w = pop.offsetWidth || 304;
    pop.style.top = `${r.bottom + 8}px`;
    pop.style.left = `${Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8)}px`;
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (mobileOpen && !dialog.open) {
      dialog.showModal();
    } else if (!mobileOpen && dialog.open) {
      dialog.close();
    }
  }, [mobileOpen]);

  useEffect(() => {
    const dialog = dialogRef.current;
    const pop = popRef.current;
    const controller = new AbortController();
    const { signal } = controller;

    dialog?.addEventListener("close", () => setMobileOpen(false), { signal });
    pop?.addEventListener(
      "toggle",
      () => {
        try {
          const isOpen = Boolean(pop.matches(":popover-open"));
          setDesktopOpen(isOpen);
          if (isOpen) {
            positionFallback();
            window.dispatchEvent(new CustomEvent("ev:overlay-open", { detail: { id: popId } }));
          }
        } catch {
          // noop
        }
      },
      { signal },
    );
    return () => controller.abort();
  }, [popId, positionFallback]);

  const closeAll = () => {
    setMobileOpen(false);
    try {
      popRef.current?.hidePopover?.();
    } catch {
      // noop
    }
  };

  const toggleMenu = (usedDeclarativePopoverTarget: boolean) => {
    triggerHaptic(10);
    if (useFullscreen()) {
      window.dispatchEvent(new CustomEvent("ev:overlay-open", { detail: { id: popId } }));
      setMobileOpen((prev) => !prev);
      return;
    }
    const pop = popRef.current;
    // Si el botón ya lleva popoverTarget={popId}, el navegador gestiona abrir/cerrar sin conflicto con light-dismiss
    if (usedDeclarativePopoverTarget && pop && typeof pop.togglePopover === "function") {
      positionFallback();
      return;
    }
    try {
      if (pop && typeof pop.togglePopover === "function") {
        pop.togglePopover();
        positionFallback();
      } else {
        setMobileOpen((prev) => !prev);
      }
    } catch {
      setMobileOpen((prev) => !prev);
    }
  };

  const renderSections = () => (
    <div className="divide-y divide-[var(--ev-outline-variant)]">
      {sections.map((section) => (
        <div key={section.id} className="space-y-1 py-3 first:pt-1">
          <p className="m-0 px-2 text-xs font-medium text-[var(--ev-muted)]">{section.title}</p>
          <ul className="m-0 list-none space-y-0.5 p-0">
            {section.links.map((link) => {
              const cls = cn(
                "flex min-h-11 w-full items-center justify-between gap-3 rounded-[var(--ev-radius-sm)] px-2.5 py-2 text-left text-sm font-semibold text-[var(--ev-on-bg)] no-underline transition-colors hover:bg-[var(--ev-subtle-bg)]",
                link.current ? "bg-[var(--ev-accent-bg)]" : "bg-transparent",
              );
              const content = (
                <>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{link.label}</span>
                    {link.description ? (
                      <span className="block truncate text-xs font-normal text-[var(--ev-muted)]">
                        {link.description}
                      </span>
                    ) : null}
                  </span>
                  {link.external ? (
                    <ArrowUpRight className="size-4 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
                  ) : null}
                </>
              );

              return (
                <li key={link.id}>
                  {link.href ? (
                    <a
                      href={link.href}
                      target={link.external ? "_blank" : undefined}
                      rel={link.external ? "noopener noreferrer" : undefined}
                      aria-current={link.current ? "page" : undefined}
                      onClick={() => {
                        link.onClick?.();
                        closeAll();
                      }}
                      className={cls}
                    >
                      {content}
                    </a>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        link.onClick?.();
                        closeAll();
                      }}
                      className={cn(cls, "cursor-pointer border-0")}
                    >
                      {content}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}

      {promoCta ? (
        <div className="pt-3">
          <p className="m-0 px-2 text-xs text-[var(--ev-muted)]">{promoCta.prefix}</p>
          {promoCta.href ? (
            <a
              href={promoCta.href}
              onClick={() => {
                promoCta.onClick?.();
                closeAll();
              }}
              className="mt-1 inline-flex min-h-11 items-center gap-1.5 rounded-[var(--ev-radius-sm)] px-2 text-sm font-semibold text-[var(--ev-accent)] no-underline hover:bg-[var(--ev-subtle-bg)] sm:min-h-10"
            >
              <span>{promoCta.label}</span>
              <ArrowRight className="size-4" aria-hidden="true" />
            </a>
          ) : (
            <button
              type="button"
              onClick={() => {
                promoCta.onClick?.();
                closeAll();
              }}
              className="mt-1 inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-[var(--ev-radius-sm)] border-0 bg-transparent px-2 text-sm font-semibold text-[var(--ev-accent)] hover:bg-[var(--ev-subtle-bg)] sm:min-h-10"
            >
              <span>{promoCta.label}</span>
              <ArrowRight className="size-4" aria-hidden="true" />
            </button>
          )}
        </div>
      ) : null}
    </div>
  );

  const closedByProp = { closedby: "any" } as Record<string, string>;

  const isBar = variant === "bar";

  return (
    <header
      data-folded={folded ? "true" : undefined}
      data-nav-variant={variant}
      className={cn(
        "ev-sticky-fold w-full min-w-0 backdrop-blur-xl",
        isBar
          ? "border-b border-[var(--ev-outline-variant)] bg-[color-mix(in_srgb,var(--ev-bg)_84%,transparent)] pt-[env(safe-area-inset-top,0px)]"
          : "flex min-h-16 items-center justify-between gap-2.5 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-glass-bg)] px-3.5 sm:px-4",
        stickyFold && (isBar ? "sticky top-0 z-30" : "sticky top-[max(0.5rem,env(safe-area-inset-top))] z-30"),
        className,
      )}
    >
      <div
        className={cn(
          isBar
            ? "mx-auto flex min-h-14 w-full max-w-[82rem] items-center justify-between gap-2 px-4 sm:min-h-16 sm:px-6 lg:px-8"
            : "contents",
        )}
      >
      <a
        href={brandHref}
        translate="no"
        aria-label="Inicio de eventos.now"
        className="inline-flex min-h-11 shrink-0 items-center gap-2 text-base font-bold tracking-[-0.03em] whitespace-nowrap text-[var(--ev-on-bg)] no-underline sm:min-h-10"
      >
        {resolvedBrand}
      </a>

      <nav aria-label="Navegación principal" className="flex min-w-0 items-center gap-1.5 sm:gap-2">
        {trailingSlot}
        {user ? (
          <button
            type="button"
            popoverTarget={!isMobileViewport ? popId : undefined}
            popoverTargetAction={!isMobileViewport ? "toggle" : undefined}
            onClick={() => toggleMenu(!isMobileViewport)}
            className="ev-btn inline-flex min-h-11 min-w-0 max-w-[10rem] cursor-pointer items-center gap-1.5 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3 py-1.5 text-[0.8125rem] font-medium text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)] sm:min-h-9 sm:max-w-[13rem] sm:px-3.5"
          >
            <Avatar name={user.name} src={user.avatarSrc} size="xs" />
            <span className="min-w-0 truncate">{user.name}</span>
          </button>
        ) : loginHref ? (
          <a
            href={loginHref}
            onClick={onLoginClick}
            className="ev-btn inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3 py-1.5 text-xs font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-9 sm:px-3.5"
          >
            <LogIn className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{loginLabel}</span>
          </a>
        ) : (
          <button
            type="button"
            onClick={onLoginClick}
            className="ev-btn inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3 py-1.5 text-[0.8125rem] font-medium whitespace-nowrap text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface-high)] sm:min-h-9 sm:px-3.5"
          >
            <LogIn className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{loginLabel}</span>
          </button>
        )}

        <button
          ref={triggerRef}
          type="button"
          popoverTarget={!isMobileViewport ? popId : undefined}
          popoverTargetAction={!isMobileViewport ? "toggle" : undefined}
          onClick={() => toggleMenu(!isMobileViewport)}
          aria-expanded={desktopOpen || mobileOpen}
          aria-label={desktopOpen || mobileOpen ? "Cerrar menú" : "Abrir menú"}
          style={{ anchorName } as CSSProperties}
          className="ev-btn size-11 shrink-0 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)] sm:size-10"
        >
          {desktopOpen || mobileOpen ? (
            <X className="size-4" aria-hidden="true" />
          ) : (
            <Menu className="size-4" aria-hidden="true" />
          )}
        </button>

        {/* Tarjeta flotante translúcida anclada para escritorio (menu.options-translucent) */}
        <div
          ref={popRef}
          id={popId}
          popover="auto"
          data-align="end"
          data-variant="translucent"
          style={{ positionAnchor: anchorName } as CSSProperties}
          className="ev-popover-menu max-h-[calc(100dvh-5rem)] w-72 overflow-y-auto overscroll-contain p-4"
        >
          {!mobileOpen && menuPresentation !== "fullscreen" ? renderSections() : null}
        </div>

        {/* Cortina móvil frosted 100dvh (<dialog data-placement="fullscreen">) */}
        <dialog
          ref={dialogRef}
          data-placement="fullscreen"
          aria-label="Menú de navegación"
          className="ev-dialog"
          {...closedByProp}
        >
          <div className="flex min-h-dvh flex-col px-5 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))]">
            <div className="flex min-h-14 items-center justify-between gap-3 border-b border-[var(--ev-outline-variant)] pb-3">
              <span translate="no" className="inline-flex items-center gap-2 text-base font-bold">
                {resolvedBrand}
              </span>
              <button
                type="button"
                onClick={closeAll}
                aria-label="Cerrar menú"
                className="ev-btn size-11 rounded-full bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)]"
              >
                <X className="size-5" aria-hidden="true" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto py-3">{mobileOpen ? renderSections() : null}</div>
          </div>
        </dialog>
      </nav>
      </div>
    </header>
  );
}
