import { Link } from "@tanstack/react-router";
import { cents, formatMxnCents } from "@eventos/ticketing-domain/money";
import { Breadcrumb, Chip, PosterCard } from "@eventos/ui";
import { Suspense, lazy, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  CANONICAL_CATEGORIES,
  CANONICAL_CITIES,
  CANONICAL_WINDOWS,
  type StorefrontEvent,
} from "../../data/catalog";
import { buildTaxonomyJsonLd } from "./-jsonld";
import type { ResolvedTaxonomy } from "./-resolver";
import { serializeJsonLdSafe } from "../../utils/jsonld-safe";

const EventQuickPreview = lazy(() => import("../../components/EventQuickPreview"));
const CatalogEmptyState = lazy(() => import("../../components/CatalogEmptyState"));

function formatStartingPrice(minPriceCents: number): string {
  if (minPriceCents <= 0) return "Entrada libre";
  return `Desde ${formatMxnCents(cents(minPriceCents)).replace(".00", "")}`;
}

export function TaxonomyPage({
  resolved,
  origin,
}: {
  resolved: ResolvedTaxonomy;
  origin: string;
}) {
  const [selectedEvent, setSelectedEvent] = useState<StorefrontEvent | null>(null);
  const [originEl, setOriginEl] = useState<HTMLElement | null>(null);

  const openPreview = (ev: StorefrontEvent, e: ReactMouseEvent<HTMLElement>) => {
    setOriginEl(e.currentTarget);
    setSelectedEvent(ev);
  };

  const jsonLd = buildTaxonomyJsonLd(origin, resolved);

  // Enlaces internos SEO hermanos (ciudades / categorías / ventanas)
  const siblingLinks: Array<{ label: string; to: string; active: boolean }> = [
    ...CANONICAL_CITIES.map((c) => {
      const parts: string[] = [c.slug];
      if (resolved.category) parts.push(resolved.category.slug);
      if (resolved.window) parts.push(resolved.window.slug);
      return {
        label: c.label,
        to: `/${parts.join("/")}`,
        active: resolved.city?.slug === c.slug,
      };
    }),
    ...CANONICAL_CATEGORIES.map((cat) => {
      const parts: string[] = [];
      if (resolved.city) parts.push(resolved.city.slug);
      parts.push(cat.slug);
      if (resolved.window) parts.push(resolved.window.slug);
      return {
        label: cat.label,
        to: `/${parts.join("/")}`,
        active: resolved.category?.slug === cat.slug,
      };
    }),
    ...CANONICAL_WINDOWS.map((win) => {
      const parts: string[] = [];
      if (resolved.city) parts.push(resolved.city.slug);
      if (resolved.category) parts.push(resolved.category.slug);
      parts.push(win.slug);
      return {
        label: win.label,
        to: `/${parts.join("/")}`,
        active: resolved.window?.slug === win.slug,
      };
    }),
  ];

  return (
    <div className="space-y-7 pb-4">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLdSafe(jsonLd) }}
      />

      <header className="space-y-4 border-b border-[var(--ev-outline-variant)] pb-5">
        <Breadcrumb items={resolved.breadcrumbs} />

        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h1
            className="m-0 text-2xl font-semibold tracking-[-0.025em] text-[var(--ev-on-bg)] sm:text-3xl"
            style={{ textWrap: "balance" }}
          >
            {resolved.h1}
          </h1>
          <span className="ev-tabular text-xs text-[var(--ev-muted)]">
            {resolved.events.length} {resolved.events.length === 1 ? "show" : "shows"}
          </span>
        </div>

        {/* Navegación interna SEO */}
        <nav
          aria-label="Refinar por ciudad, categoría o fecha"
          className="ev-scroll-rail gap-2 py-0.5"
        >
          <Link
            to="/"
            className="ev-btn min-h-11 shrink-0 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] px-3.5 py-1.5 text-[0.8125rem] font-medium whitespace-nowrap text-[var(--ev-secondary)] no-underline hover:text-[var(--ev-on-bg)] sm:min-h-9"
          >
            Todo México
          </Link>
          {siblingLinks.map((item) => (
            <a
              key={`${item.to}-${item.label}`}
              href={item.to}
              aria-current={item.active ? "page" : undefined}
              className={`ev-btn min-h-11 shrink-0 rounded-full border px-3.5 py-1.5 text-[0.8125rem] font-medium whitespace-nowrap no-underline sm:min-h-9 ${
                item.active
                  ? "ev-pill-active border-transparent bg-[var(--ev-primary)] font-semibold text-[var(--ev-on-primary)]"
                  : "border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] text-[var(--ev-secondary)] hover:text-[var(--ev-on-bg)]"
              }`}
            >
              {item.label}
            </a>
          ))}
        </nav>
      </header>

      {resolved.events.length === 0 ? (
        <Suspense fallback={null}>
          <CatalogEmptyState
            onReset={() => {
              if (typeof window !== "undefined") window.location.href = "/";
            }}
          />
        </Suspense>
      ) : (
        <section aria-label="Cartelera filtrada" className="min-w-0">
          <div className="ev-stagger-grid grid grid-cols-2 gap-3.5 sm:grid-cols-3 sm:gap-5 lg:grid-cols-5">
            {resolved.events.map((ev, index) => (
              <PosterCard
                key={ev.id}
                title={ev.title}
                dateLabel={ev.dateLabel}
                venue={ev.venue.name}
                city={ev.city}
                priceLabel={formatStartingPrice(ev.minPriceCents)}
                isFree={ev.minPriceCents <= 0}
                imageSrc={ev.imageSrc}
                imageAlt={ev.imageAlt}
                aspect="portrait"
                captionPlacement="below"
                priority={index < 2}
                accentColor={ev.accentColor}
                topRightBadge={
                  ev.statusLabel ? (
                    <Chip
                      liveDot={ev.statusTag === "live"}
                      tone={ev.statusTag === "live" ? "live" : "neutral"}
                    >
                      {ev.statusLabel}
                    </Chip>
                  ) : undefined
                }
                onClick={(e) => openPreview(ev, e)}
              />
            ))}
          </div>
        </section>
      )}

      {selectedEvent ? (
        <Suspense fallback={null}>
          <EventQuickPreview
            event={selectedEvent}
            originEl={originEl}
            onClose={() => setSelectedEvent(null)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
