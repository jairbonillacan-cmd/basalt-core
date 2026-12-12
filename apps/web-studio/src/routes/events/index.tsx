import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Breadcrumb,
  Chip,
  DataTable,
  Input,
  Select,
  Surface,
  type DataTableColumn,
  type SelectOption,
} from "@eventos/ui";
import { useMemo, useState } from "react";
import {
  formatIntegerCount,
  formatMxnCents,
  formatStudioDateTime,
  useStudioWorkspace,
  type StudioEventItem,
} from "../../features/studio/studio-data";

export const Route = createFileRoute("/events/")({
  head: () => ({
    meta: [
      { title: "Eventos | eventos.now Studio" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioEventsListPage,
});

const STATUS_FILTER_OPTIONS: readonly SelectOption[] = [
  { value: "all", label: "Todos los estados" },
  { value: "published", label: "Publicados" },
  { value: "draft", label: "Borradores" },
  { value: "paused", label: "Pausados" },
  { value: "ended", label: "Finalizados" },
];

function StudioEventsListPage() {
  const { workspace } = useStudioWorkspace();
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");

  const filteredEvents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return workspace.events.filter((ev) => {
      if (statusFilter !== "all" && ev.status !== statusFilter) return false;
      if (q.length === 0) return true;
      return (
        ev.title.toLowerCase().includes(q) ||
        ev.slug.toLowerCase().includes(q) ||
        ev.venueName.toLowerCase().includes(q) ||
        ev.cityLabel.toLowerCase().includes(q)
      );
    });
  }, [searchQuery, statusFilter, workspace.events]);

  const columns: readonly DataTableColumn<StudioEventItem>[] = [
    {
      id: "title",
      header: "Evento y Slug",
      sortable: true,
      sortValue: (row) => row.title,
      render: (row) => (
        <div className="min-w-0 space-y-0.5">
          <Link
            to="/events/$eventId"
            params={{ eventId: row.id }}
            className="block font-semibold text-[var(--ev-on-bg)] underline-offset-4 hover:underline [overflow-wrap:anywhere]"
          >
            {row.title}
          </Link>
          <p className="m-0 font-mono text-xs text-[var(--ev-muted)] [overflow-wrap:anywhere]">
            /e/{row.slug} · {row.venueName}
          </p>
        </div>
      ),
    },
    {
      id: "status",
      header: "Estado",
      render: (row) => (
        <Chip tone={row.status === "published" ? "success" : row.status === "paused" ? "warning" : "neutral"}>
          {row.status === "published"
            ? "Publicado"
            : row.status === "paused"
              ? "Pausado"
              : row.status === "ended"
                ? "Finalizado"
                : "Borrador"}
        </Chip>
      ),
    },
    {
      id: "startsAt",
      header: "Inicio",
      sortable: true,
      sortValue: (row) => row.startsAt,
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap text-xs text-[var(--ev-secondary)]">
          {formatStudioDateTime(row.startsAt)}
        </span>
      ),
    },
    {
      id: "price",
      header: "Precio base",
      align: "right",
      sortable: true,
      sortValue: (row) =>
        row.tiers.length > 0 ? Math.min(...row.tiers.map((t) => t.priceCents)) : 0,
      render: (row) => {
        const minCents =
          row.tiers.length > 0 ? Math.min(...row.tiers.map((t) => t.priceCents)) : 0;
        return (
          <span className="ev-tabular whitespace-nowrap font-medium">
            {minCents === 0 ? "Gratis" : formatMxnCents(minCents)}
          </span>
        );
      },
    },
    {
      id: "capacity",
      header: "Emitidos / Aforo",
      align: "right",
      sortable: true,
      sortValue: (row) => row.tiers.reduce((acc, t) => acc + t.soldCount + t.courtesiesCount, 0),
      render: (row) => {
        const issued = row.tiers.reduce((acc, t) => acc + t.soldCount + t.courtesiesCount, 0);
        const cap = row.tiers.reduce((acc, t) => acc + t.capacity, 0);
        return (
          <span className="ev-tabular whitespace-nowrap">
            {formatIntegerCount(issued)} / {formatIntegerCount(cap)}
          </span>
        );
      },
    },
    {
      id: "manage",
      header: "Acción",
      align: "right",
      render: (row) => (
        <Link
          to="/events/$eventId"
          params={{ eventId: row.id }}
          className="inline-flex min-h-11 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-3 text-xs font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-9"
        >
          Abrir panel
        </Link>
      ),
    },
  ];

  return (
    <div className="space-y-6 pb-8">
      <Breadcrumb
        items={[
          { label: "Studio", href: "/" },
          { label: "Eventos" },
        ]}
      />

      <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1 space-y-1">
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)]"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Eventos
          </h1>
          <p className="m-0 text-sm text-[var(--ev-secondary)]">
            {workspace.organization.displayName} · {formatIntegerCount(workspace.events.length)}{" "}
            {workspace.events.length === 1 ? "evento" : "eventos"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/events/venue-map"
            data-testid="studio-events-venue-map-link"
            className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-4 text-sm font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]"
          >
            Mapa de asientos
          </Link>
          <Link
            to="/events/new"
            className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)] bg-[var(--ev-primary)] px-5 text-sm font-semibold whitespace-nowrap text-[var(--ev-on-primary)] no-underline hover:bg-[var(--ev-primary-hover)]"
          >
            Nuevo evento
          </Link>
        </div>
      </div>

      <Surface elevation="low" className="grid gap-4 p-4 sm:grid-cols-3">
        <div className="min-w-0 sm:col-span-2">
          <Input
            id="studio-events-search"
            type="search"
            name="searchEvents"
            label="Buscar evento por título, slug o venue"
            placeholder="Ej. Solaris, Roma Norte, solaris-sessions…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            clearable
            onClear={() => setSearchQuery("")}
            autoComplete="off"
          />
        </div>
        <div className="min-w-0">
          <Select
            id="studio-events-status-filter"
            name="statusFilter"
            label="Filtrar por estado"
            options={STATUS_FILTER_OPTIONS}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          />
        </div>
      </Surface>

      {filteredEvents.length === 0 ? (
        <Surface elevation="lowest" className="space-y-1 p-6 text-center md:hidden">
          <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">Sin eventos que coincidan</p>
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            Ajusta tus filtros o crea un evento nuevo para comenzar.
          </p>
        </Surface>
      ) : (
        <ul
          role="list"
          data-testid="studio-events-list-mobile-cards"
          className="m-0 list-none space-y-2.5 p-0 md:hidden"
        >
          {filteredEvents.map((row) => {
            const minCents =
              row.tiers.length > 0 ? Math.min(...row.tiers.map((t) => t.priceCents)) : 0;
            const issued = row.tiers.reduce((acc, t) => acc + t.soldCount + t.courtesiesCount, 0);
            const cap = row.tiers.reduce((acc, t) => acc + t.capacity, 0);
            const statusLabel =
              row.status === "published"
                ? "Publicado"
                : row.status === "paused"
                  ? "Pausado"
                  : row.status === "ended"
                    ? "Finalizado"
                    : "Borrador";
            return (
              <li key={row.id}>
                <Surface elevation="lowest" className="space-y-2.5 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <Link
                      to="/events/$eventId"
                      params={{ eventId: row.id }}
                      className="min-w-0 flex-1 text-sm leading-snug font-semibold text-[var(--ev-on-bg)] no-underline hover:underline [overflow-wrap:break-word]"
                    >
                      {row.title}
                    </Link>
                    <Chip
                      tone={
                        row.status === "published"
                          ? "success"
                          : row.status === "paused"
                            ? "warning"
                            : "neutral"
                      }
                    >
                      {statusLabel}
                    </Chip>
                  </div>
                  <p className="m-0 text-xs text-[var(--ev-muted)]">
                    {row.cityLabel} · {row.venueName}
                  </p>
                  <div className="flex items-center justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-2.5 text-xs">
                    <div className="ev-tabular space-y-0.5 text-[var(--ev-secondary)]">
                      <span className="block">{formatStudioDateTime(row.startsAt)}</span>
                      <span className="block font-medium text-[var(--ev-on-bg)]">
                        {minCents === 0 ? "Gratis" : formatMxnCents(minCents)} ·{" "}
                        {formatIntegerCount(issued)} / {formatIntegerCount(cap)}
                      </span>
                    </div>
                    <Link
                      to="/events/$eventId"
                      params={{ eventId: row.id }}
                      className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]"
                    >
                      Abrir panel
                    </Link>
                  </div>
                </Surface>
              </li>
            );
          })}
        </ul>
      )}

      <div className="hidden md:block">
        <DataTable
          caption="Listado de eventos de Promoter Studio"
          rows={filteredEvents}
          columns={columns}
          getRowId={(row) => row.id}
          emptyTitle="Sin eventos que coincidan"
          emptyDescription="Ajusta tus filtros o crea un evento nuevo para comenzar."
        />
      </div>
    </div>
  );
}
