import { useId, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { ArrowRight, ArrowUpRight, ChevronDown, Globe } from "lucide-react";
import { cn } from "../utils/cn";
import { BrandCoreLogo } from "./BrandMark";

export interface DirectoryEntry {
  id: string;
  label: string;
  meta?: string | undefined;
  href?: string | undefined;
  onClick?: (() => void) | undefined;
}

export interface DirectoryTab {
  id: string;
  label: string;
  entries: readonly DirectoryEntry[];
}

export interface FooterColumn {
  title: string;
  links: ReadonlyArray<{
    label: string;
    href?: string | undefined;
    external?: boolean;
    onClick?: (() => void) | undefined;
  }>;
}

export interface LocaleSelectProps {
  value: string;
  onChange: (nextLocale: string) => void;
  options?: ReadonlyArray<{ value: string; label: string }>;
  className?: string;
}

/**
 * Selector de idioma compacto nativo (<select> con >=1rem en móvil, paridad footer shows.link).
 */
export function LocaleSelect({
  value,
  onChange,
  options = [
    { value: "es-MX", label: "Español (MX)" },
    { value: "en-US", label: "English" },
  ],
  className,
}: LocaleSelectProps) {
  const id = useId();
  return (
    <div
      className={cn(
        "relative inline-flex items-center rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3",
        className,
      )}
    >
      <Globe className="pointer-events-none size-3.5 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
      <label htmlFor={id} className="ev-sr-only">
        Idioma
      </label>
      <select
        id={id}
        aria-label="Idioma"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="ev-select-inline inline-flex min-h-10 cursor-pointer items-center border-0 bg-transparent py-1.5 pr-7 pl-2 text-base font-medium text-[var(--ev-on-bg)] sm:text-xs"
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value} className="bg-[var(--ev-surface-lowest)] text-[var(--ev-on-bg)]">
            {opt.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 size-3.5 text-[var(--ev-muted)]" aria-hidden="true" />
    </div>
  );
}

export interface SiteFooterProps {
  /** Por defecto renderiza el `<BrandLogo variant="horizontal" />` oficial */
  brand?: ReactNode;
  /** Muestra el badge oficial `Powered by eventos.now` (para páginas de organizador / white-label) */
  showPoweredBy?: boolean;
  promoterCta?: { prefix: string; label: string; href?: string; onClick?: () => void } | undefined;
  directoryTabs?: readonly DirectoryTab[] | undefined;
  columns: readonly FooterColumn[];
  copyright: string;
  locale?: string;
  onLocaleChange?: ((next: string) => void) | undefined;
  className?: string;
}

/**
 * Footer programático con directorio SEO en pestañas (Ciudades, Fechas, Música, Organizadores),
 * columnas responsivas y selector de idioma nativo (paridad components.footer de shows.link).
 */
export function SiteFooter({
  brand,
  showPoweredBy = false,
  promoterCta,
  directoryTabs,
  columns,
  copyright,
  locale = "es-MX",
  onLocaleChange,
  className,
}: SiteFooterProps) {
  const firstTab = directoryTabs?.[0]?.id ?? "";
  const [activeTab, setActiveTab] = useState(firstTab);
  const currentTab = directoryTabs?.find((t) => t.id === activeTab) ?? directoryTabs?.[0];
  const resolvedBrand = brand ?? <BrandCoreLogo variant="horizontal" size="sm" />;

  const handleDirectoryKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!directoryTabs || directoryTabs.length <= 1 || !currentTab) return;
    const idx = directoryTabs.findIndex((t) => t.id === currentTab.id);
    if (idx < 0) return;
    let nextIdx = -1;
    if (event.key === "ArrowRight") nextIdx = (idx + 1) % directoryTabs.length;
    else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + directoryTabs.length) % directoryTabs.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = directoryTabs.length - 1;
    const next = nextIdx >= 0 ? directoryTabs[nextIdx] : undefined;
    if (next) {
      event.preventDefault();
      setActiveTab(next.id);
    }
  };

  return (
    <footer
      className={cn(
        "space-y-8 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-5 sm:p-7",
        className,
      )}
    >
      {directoryTabs && directoryTabs.length > 0 && currentTab ? (
        <div className="space-y-4 border-b border-[var(--ev-outline-variant)] pb-6">
          <div className="overflow-x-auto pb-1">
            <div
              role="tablist"
              aria-label="Explorar cartelera"
              onKeyDown={handleDirectoryKeyDown}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-1"
            >
              {directoryTabs.map((tab) => {
                const selected = tab.id === currentTab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setActiveTab(tab.id)}
                    className={cn(
                      "inline-flex min-h-11 cursor-pointer items-center rounded-full border-0 px-3.5 text-xs font-medium whitespace-nowrap transition-colors sm:min-h-9",
                      selected
                        ? "bg-[var(--ev-surface-lowest)] text-[var(--ev-on-bg)] shadow-[var(--ev-shadow-xs)]"
                        : "bg-transparent text-[var(--ev-muted)] hover:text-[var(--ev-on-bg)]",
                    )}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          <ul className="m-0 grid list-none grid-cols-2 gap-x-4 gap-y-3 p-0 sm:grid-cols-3 lg:grid-cols-6">
            {currentTab.entries.map((entry) => {
              const inner = (
                <>
                  <span className="block truncate text-sm font-medium text-[var(--ev-on-bg)]">
                    {entry.label}
                  </span>
                  {entry.meta ? (
                    <span className="ev-tabular block truncate text-xs text-[var(--ev-muted)]">
                      {entry.meta}
                    </span>
                  ) : null}
                </>
              );

              return (
                <li key={entry.id} className="min-w-0">
                  {entry.href ? (
                    <a
                      href={entry.href}
                      onClick={entry.onClick}
                      className="block rounded-[var(--ev-radius-xs)] p-1 no-underline transition-colors hover:bg-[var(--ev-subtle-bg)]"
                    >
                      {inner}
                    </a>
                  ) : (
                    <button
                      type="button"
                      onClick={entry.onClick}
                      className="block w-full cursor-pointer rounded-[var(--ev-radius-xs)] border-0 bg-transparent p-1 text-left transition-colors hover:bg-[var(--ev-subtle-bg)]"
                    >
                      {inner}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-12">
        <div className="space-y-2 lg:col-span-5">
          <div translate="no" className="inline-flex items-center gap-2 text-base font-bold text-[var(--ev-on-bg)]">
            {resolvedBrand}
          </div>
          {promoterCta ? (
            <p className="m-0 text-sm text-[var(--ev-muted)]">
              {promoterCta.prefix}{" "}
              {promoterCta.href ? (
                <a
                  href={promoterCta.href}
                  onClick={promoterCta.onClick}
                  className="inline-flex items-center gap-1 font-semibold text-[var(--ev-accent)] no-underline hover:underline"
                >
                  {promoterCta.label}
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </a>
              ) : (
                <button
                  type="button"
                  onClick={promoterCta.onClick}
                  className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-semibold text-[var(--ev-accent)] hover:underline"
                >
                  {promoterCta.label}
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </p>
          ) : null}
        </div>

        <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 lg:col-span-7">
          {columns.map((col) => (
            <div key={col.title} className="space-y-2">
              <p className="m-0 text-xs font-semibold text-[var(--ev-muted)]">{col.title}</p>
              <ul className="m-0 list-none space-y-1.5 p-0">
                {col.links.map((link) => (
                  <li key={link.label}>
                    {link.href ? (
                      <a
                        href={link.href}
                        target={link.external ? "_blank" : undefined}
                        rel={link.external ? "noopener noreferrer" : undefined}
                        onClick={link.onClick}
                        className="inline-flex items-center gap-1 text-sm text-[var(--ev-secondary)] no-underline transition-colors hover:text-[var(--ev-on-bg)]"
                      >
                        <span>{link.label}</span>
                        {link.external ? <ArrowUpRight className="size-3.5" aria-hidden="true" /> : null}
                      </a>
                    ) : (
                      <button
                        type="button"
                        onClick={link.onClick}
                        className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-sm text-[var(--ev-secondary)] transition-colors hover:text-[var(--ev-on-bg)]"
                      >
                        <span>{link.label}</span>
                        {link.external ? <ArrowUpRight className="size-3.5" aria-hidden="true" /> : null}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-4">
        <div className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-xs text-[var(--ev-muted)]">{copyright}</p>
          {showPoweredBy ? (
            <span
              translate="no"
              className="inline-flex items-center gap-1.5 text-[0.6875rem] font-semibold tracking-[0.12em] text-[var(--ev-muted)] uppercase"
            >
              <span>Powered by</span>
              <span className="ev-sr-only"> eventos.now</span>
              <BrandCoreLogo variant="horizontal" size="sm" decorative className="h-4 text-[var(--ev-on-bg)]" />
            </span>
          ) : null}
        </div>
        {onLocaleChange ? <LocaleSelect value={locale} onChange={onLocaleChange} /> : null}
      </div>
    </footer>
  );
}
