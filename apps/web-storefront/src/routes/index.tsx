import { createFileRoute } from "@tanstack/react-router";
import { cents, formatMxnCents } from "@eventos/ticketing-domain/money";
import {
  Chip,
  FilterPanel,
  PosterCard,
  ScrollRail,
  SearchBar,
  Tabs,
  type SearchOption,
} from "@eventos/ui";
import { Calendar, ChevronRight, Ticket, TrendingUp } from "lucide-react";
import { Suspense, lazy, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  ACTIVE_STOREFRONT_EVENTS,
  FILTER_PANEL_GROUPS,
  QUICK_FILTER_PILLS,
  STOREFRONT_EVENTS,
  buildSeoDirectoryTabs,
  type StorefrontEvent,
} from "../data/catalog";
import { getMxCitySynonyms, getMxEventKeywords } from "../features/search/client";
import { useInstantSearch } from "../features/search/useInstantSearch";
import { buildHomeJsonLd } from "./taxonomy/-jsonld";

const EventQuickPreview = lazy(() => import("../components/EventQuickPreview"));
const CatalogEmptyState = lazy(() => import("../components/CatalogEmptyState"));

const SITE_ORIGIN = "https://eventos.now";

interface EventSearchOption extends SearchOption {
  readonly event?: StorefrontEvent;
  readonly filterId?: string;
}

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "eventos.now — Shows, conciertos y boletos en vivo en México" },
      {
        name: "description",
        content:
          "Descubre conciertos, clubes, festivales y comedia en México. Compra en segundos con precios transparentes MXN, ahorro SPEI y boletos QR verificados.",
      },
    ],
    links: [{ rel: "canonical", href: `${SITE_ORIGIN}/` }],
  }),
  component: StorefrontHomePage,
});

function formatStartingPrice(minPriceCents: number): string {
  return `Desde ${formatMxnCents(cents(minPriceCents)).replace(".00", "")}`;
}

function StorefrontHomePage() {
  const [query, setQuery] = useState("");
  const [activeFilter, setActiveFilter] = useState("all");
  const [showPast, setShowPast] = useState(false);
  const [directoryTab, setDirectoryTab] = useState("ciudades");
  const [selectedEvent, setSelectedEvent] = useState<StorefrontEvent | null>(null);
  const [originEl, setOriginEl] = useState<HTMLElement | null>(null);

  const openPreview = (event: StorefrontEvent, e?: ReactMouseEvent<HTMLElement>) => {
    setOriginEl(e?.currentTarget ?? null);
    setSelectedEvent(event);
  };

  const upcomingEvents = ACTIVE_STOREFRONT_EVENTS;

  const pastEvents = useMemo(
    () => STOREFRONT_EVENTS.filter((ev) => ev.window === "pasado"),
    [],
  );

  const searchOptions = useMemo<readonly EventSearchOption[]>(() => {
    const showOpts: EventSearchOption[] = upcomingEvents.map((ev) => ({
      id: ev.id,
      title: ev.title,
      subtitle: `${ev.dateLabel} · ${ev.venue.name} · ${ev.city}`,
      group: "Próximos shows",
      keywords: getMxEventKeywords(ev),
      trailing: (
        <span className="ev-tabular text-xs text-[var(--ev-muted)]">
          {formatStartingPrice(ev.minPriceCents)}
        </span>
      ),
      event: ev,
    }));
    const cityOpts: EventSearchOption[] = QUICK_FILTER_PILLS.filter((p) =>
      p.id.startsWith("city:"),
    ).map((pill) => ({
      id: pill.id,
      title: pill.label,
      subtitle: `${pill.count ?? 0} ${pill.count === 1 ? "show próximo" : "shows próximos"}`,
      group: "Ciudades",
      keywords: [pill.label, ...getMxCitySynonyms(pill.id.slice(5))],
      filterId: pill.id,
    }));
    return [...showOpts, ...cityOpts];
  }, [upcomingEvents]);

  const isFiltered = activeFilter !== "all" || query.trim().length > 0;

  const {
    events: filteredEvents,
    filterGroups,
    engine: searchEngine,
  } = useInstantSearch({
    events: STOREFRONT_EVENTS,
    query,
    activeFilter,
  });

  const trendingEvents = useMemo(
    () => upcomingEvents.filter((ev) => ev.trending),
    [upcomingEvents],
  );

  const thisWeekEvents = useMemo(
    () => upcomingEvents.filter((ev) => ev.window === "esta-semana"),
    [upcomingEvents],
  );

  const moreUpcomingEvents = useMemo(
    () => upcomingEvents.filter((ev) => ev.window !== "esta-semana"),
    [upcomingEvents],
  );

  const activeFilterLabel = useMemo(() => {
    let filterName: string | null = null;
    if (activeFilter !== "all") {
      for (const group of FILTER_PANEL_GROUPS) {
        const found = group.options.find((o) => o.id === activeFilter);
        if (found) {
          filterName = found.label;
          break;
        }
      }
    }
    const trimmed = query.trim();
    if (trimmed && filterName) return `Resultados para "${trimmed}" · ${filterName}`;
    if (trimmed) return `Resultados para "${trimmed}"`;
    if (filterName) return filterName;
    return "Cartelera";
  }, [activeFilter, query]);

  const liveSearchAnnouncement = useMemo(() => {
    if (!isFiltered) return "";
    if (filteredEvents.length === 0) return `Sin resultados para ${activeFilterLabel}.`;
    return `${filteredEvents.length} ${filteredEvents.length === 1 ? "show encontrado" : "shows encontrados"} en ${activeFilterLabel}.`;
  }, [activeFilterLabel, filteredEvents.length, isFiltered]);

  const directoryTabs = useMemo(() => buildSeoDirectoryTabs(), []);
  const currentDirectory =
    directoryTabs.find((tab) => tab.id === directoryTab) ?? directoryTabs[0];

  const homeJsonLd = useMemo(
    () => buildHomeJsonLd(SITE_ORIGIN, upcomingEvents),
    [upcomingEvents],
  );

  const resetFilters = () => {
    setActiveFilter("all");
    setQuery("");
  };

  return (
    <div className="space-y-8 pb-4">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(homeJsonLd) }}
      />

      <h1 className="ev-sr-only">Cartelera de eventos y boletos en México — eventos.now</h1>

      {/* Barra utilitaria de descubrimiento (SearchBar '/' + FilterPanel + Chips rápidos) */}
      <section aria-label="Buscar y filtrar cartelera" className="space-y-3.5 border-b border-[var(--ev-outline-variant)] pt-1 pb-6">
        <div className="mx-auto w-full max-w-2xl">
          <SearchBar
            value={query}
            onChange={setQuery}
            options={searchOptions}
            globalShortcut
            placeholder="Buscar show, lugar, ciudad o artista…"
            label="Buscar eventos en México"
            emptyMessage="No encontramos shows con esa búsqueda."
            onSelect={(opt) => {
              if (opt.event) {
                openPreview(opt.event);
              } else if (opt.filterId) {
                setActiveFilter(opt.filterId);
                setQuery("");
              }
            }}
            trailingAction={
              <FilterPanel
                groups={filterGroups}
                selectedId={activeFilter}
                onSelect={setActiveFilter}
                onReset={resetFilters}
                triggerLabel="Abrir filtros de cartelera"
                title="Filtrar cartelera"
              />
            }
          />
          <p role="status" aria-live="polite" aria-atomic="true" className="ev-sr-only">
            {liveSearchAnnouncement}
          </p>
        </div>

        {/* Riel horizontal de accesos rápidos (monocromo invertido activo, cero morado) */}
        <div
          role="region"
          tabIndex={0}
          aria-label="Filtros rápidos por fecha y ciudad"
          className="ev-scroll-rail justify-start gap-2 py-0.5 sm:justify-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-ring)]"
        >
          {QUICK_FILTER_PILLS.map((pill) => {
            const active = activeFilter === pill.id && !query.trim();
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setActiveFilter(pill.id);
                  setQuery("");
                }}
                className={`ev-btn min-h-9 shrink-0 rounded-full border px-3.5 py-1.5 text-[0.8125rem] font-medium whitespace-nowrap ${
                  active
                    ? "border-transparent bg-[var(--ev-primary)] font-semibold text-[var(--ev-on-primary)]"
                    : "border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-secondary)] hover:border-[var(--ev-outline)] hover:text-[var(--ev-on-bg)]"
                }`}
              >
                <span>{pill.label}</span>
                {pill.count !== undefined ? (
                  <span
                    className={`ev-tabular ml-1 text-xs ${
                      active ? "opacity-75" : "text-[var(--ev-muted)]"
                    }`}
                  >
                    {pill.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </section>

      {/* Vista filtrada en vivo */}
      {isFiltered ? (
        <section
          aria-labelledby="filtered-heading"
          data-search-engine={searchEngine}
          className="min-w-0 space-y-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 max-w-full items-baseline gap-2.5">
              <h2
                id="filtered-heading"
                className="m-0 min-w-0 [overflow-wrap:anywhere] text-lg font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]"
              >
                {activeFilterLabel}
              </h2>
              <span className="ev-tabular shrink-0 text-xs text-[var(--ev-muted)]">
                {filteredEvents.length} {filteredEvents.length === 1 ? "show" : "shows"}
              </span>
            </div>

            <button
              type="button"
              onClick={resetFilters}
              className="ev-btn min-h-9 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)]"
            >
              Ver toda la cartelera
            </button>
          </div>

          {filteredEvents.length === 0 ? (
            <Suspense fallback={null}>
              <CatalogEmptyState onReset={resetFilters} />
            </Suspense>
          ) : (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 sm:gap-5 lg:grid-cols-5">
              {filteredEvents.map((ev) => (
                <div key={ev.id} className="min-w-0 space-y-1">
                  <PosterCard
                    title={ev.title}
                    dateLabel={ev.dateLabel}
                    venue={ev.venue.name}
                    city={ev.city}
                    imageSrc={ev.imageSrc}
                    imageAlt={ev.imageAlt}
                    aspect="portrait"
                    captionPlacement="below"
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
                  <p className="ev-tabular m-0 px-0.5 text-xs text-[var(--ev-muted)]">
                    {formatStartingPrice(ev.minPriceCents)}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : (
        <>
          {/* Sección 1: Trending en México — Carrusel horizontal 16:9 con hover-tilt-glare */}
          <ScrollRail
            title="Trending en México"
            headingAs="h2"
            icon={<TrendingUp className="size-4" aria-hidden="true" />}
            ariaLabel="Trending en México"
            gapClassName="gap-4"
            snap="proximity"
          >
            {trendingEvents.map((ev, index) => (
              <div
                key={ev.id}
                className="w-[84vw] max-w-[26.5rem] flex-none snap-start sm:w-[25rem] lg:w-[26.5rem]"
              >
                <PosterCard
                  title={ev.title}
                  dateLabel={ev.dateLabel}
                  venue={`${ev.venue.name} · ${formatStartingPrice(ev.minPriceCents)}`}
                  city={ev.city}
                  imageSrc={ev.imageSrc}
                  imageAlt={ev.imageAlt}
                  aspect="video"
                  captionPlacement="overlay"
                  featured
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
              </div>
            ))}
          </ScrollRail>

          <hr className="m-0 border-0 border-t border-[var(--ev-outline-variant)]" />

          {/* Sección 2: Esta semana en México — Grilla editorial 4:5 (5 cols desktop / 2 cols móvil) */}
          <section aria-labelledby="this-week-heading" className="min-w-0 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <Calendar className="size-4 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
                <h2
                  id="this-week-heading"
                  className="m-0 truncate text-[1.125rem] font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]"
                >
                  Esta semana en México
                </h2>
                <span className="hidden text-[0.8125rem] text-[var(--ev-muted)] sm:inline">
                  · 10–16 Dic
                </span>
              </div>
              <a
                href="/esta-semana"
                className="text-xs font-medium text-[var(--ev-secondary)] no-underline transition-colors hover:text-[var(--ev-on-bg)]"
              >
                Ver todos →
              </a>
            </div>

            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 sm:gap-5 lg:grid-cols-5">
              {thisWeekEvents.map((ev) => (
                <div key={ev.id} className="min-w-0 space-y-1">
                  <PosterCard
                    title={ev.title}
                    dateLabel={ev.dateLabel}
                    venue={ev.venue.name}
                    city={ev.city}
                    imageSrc={ev.imageSrc}
                    imageAlt={ev.imageAlt}
                    aspect="portrait"
                    captionPlacement="below"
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
                  <p className="ev-tabular m-0 px-0.5 text-xs text-[var(--ev-muted)]">
                    {formatStartingPrice(ev.minPriceCents)}
                  </p>
                </div>
              ))}
            </div>
          </section>

          <hr className="m-0 border-0 border-t border-[var(--ev-outline-variant)]" />

          {/* Sección 3: Próximos en México + toggle Shows pasados */}
          <section aria-labelledby="upcoming-heading" className="min-w-0 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <Ticket className="size-4 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
                <h2
                  id="upcoming-heading"
                  className="m-0 truncate text-[1.125rem] font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]"
                >
                  Próximos shows
                </h2>
                <span className="hidden text-[0.8125rem] text-[var(--ev-muted)] sm:inline">
                  · Dic 2026 – Ene 2027
                </span>
              </div>

              <button
                type="button"
                aria-expanded={showPast}
                onClick={() => setShowPast((prev) => !prev)}
                className="ev-btn inline-flex min-h-9 items-center gap-1 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium text-[var(--ev-on-bg)]"
              >
                <span>{showPast ? "Ocultar shows pasados" : "Shows pasados"}</span>
                <ChevronRight
                  className={`size-3.5 transition-transform duration-150 ${showPast ? "rotate-90" : ""}`}
                  aria-hidden="true"
                />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 sm:gap-5 lg:grid-cols-5">
              {moreUpcomingEvents.map((ev) => (
                <div key={ev.id} className="min-w-0 space-y-1">
                  <PosterCard
                    title={ev.title}
                    dateLabel={ev.dateLabel}
                    venue={ev.venue.name}
                    city={ev.city}
                    imageSrc={ev.imageSrc}
                    imageAlt={ev.imageAlt}
                    aspect="portrait"
                    captionPlacement="below"
                    accentColor={ev.accentColor}
                    onClick={(e) => openPreview(ev, e)}
                  />
                  <p className="ev-tabular m-0 px-0.5 text-xs text-[var(--ev-muted)]">
                    {formatStartingPrice(ev.minPriceCents)}
                  </p>
                </div>
              ))}
            </div>

            {showPast ? (
              <div className="space-y-3 pt-4">
                <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">
                  Archivo reciente · Eventos finalizados
                </p>
                <div className="grid grid-cols-2 gap-4 opacity-75 sm:grid-cols-3 sm:gap-5 lg:grid-cols-5">
                  {pastEvents.map((ev) => (
                    <PosterCard
                      key={ev.id}
                      title={ev.title}
                      dateLabel={ev.dateLabel}
                      venue={ev.venue.name}
                      city={ev.city}
                      imageSrc={ev.imageSrc}
                      imageAlt={ev.imageAlt}
                      aspect="portrait"
                      captionPlacement="below"
                      accentColor={ev.accentColor}
                      onClick={(e) => openPreview(ev, e)}
                    />
                  ))}
                </div>
              </div>
            ) : null}
          </section>
        </>
      )}

      {/* Directorio SEO multi-tab con enlaces crawlables canónicos (paridad shows.link + RF-01) */}
      {currentDirectory ? (
        <section
          aria-label="Directorio por ciudad, fecha, categoría y organizador"
          className="space-y-4 border-t border-[var(--ev-outline-variant)] pt-7"
        >
          <div className="overflow-x-auto pb-1">
            <Tabs
              label="Explorar directorio de cartelera"
              size="sm"
              value={currentDirectory.id}
              onChange={setDirectoryTab}
              items={directoryTabs.map((t) => ({ value: t.id, label: t.label }))}
            />
          </div>

          <ul className="m-0 grid list-none grid-cols-2 gap-x-4 gap-y-2.5 p-0 sm:grid-cols-3 lg:grid-cols-6">
            {currentDirectory.entries.map((entry) => (
              <li key={entry.id} className="min-w-0">
                <a
                  href={entry.href ?? "/"}
                  className="block w-full rounded-[var(--ev-radius-xs)] p-1.5 text-left no-underline transition-colors hover:bg-[var(--ev-subtle-bg)]"
                >
                  <span className="block truncate text-sm font-medium text-[var(--ev-on-bg)]">
                    {entry.label}
                  </span>
                  {entry.meta ? (
                    <span className="ev-tabular block truncate text-xs text-[var(--ev-muted)]">
                      {entry.meta}
                    </span>
                  ) : null}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* Quick Preview táctil con físicas devand-ui (carga diferida bajo demanda al tocar un póster) */}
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
