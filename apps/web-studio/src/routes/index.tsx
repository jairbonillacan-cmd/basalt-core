import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Chip,
  DataTable,
  Surface,
  type DataTableColumn,
} from "@eventos/ui";
import {
  formatBpsPercent,
  formatIntegerCount,
  formatMxnCents,
  formatStudioDateTime,
  useStudioWorkspace,
  type StudioAuditLogItem,
  type StudioEventItem,
  type StudioOrderItem,
} from "../features/studio/studio-data";

const ES_PLURAL_RULES = new Intl.PluralRules("es-MX");

function pluralizeEs(count: number, singular: string, plural: string): string {
  return `${formatIntegerCount(count)} ${ES_PLURAL_RULES.select(count) === "one" ? singular : plural}`;
}

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Promoter Studio — Dashboard Operativo | eventos.now" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioDashboardPage,
});

function eventStatusChip(status: StudioEventItem["status"]) {
  if (status === "published") return <Chip tone="success">Publicado</Chip>;
  if (status === "paused") return <Chip tone="warning">Pausado</Chip>;
  if (status === "ended") return <Chip tone="neutral">Finalizado</Chip>;
  return <Chip tone="neutral">Borrador</Chip>;
}

function orderStatusChip(status: StudioOrderItem["status"]) {
  if (status === "paid") return <Chip tone="success">Pagada</Chip>;
  if (status === "pending") return <Chip tone="warning">Pendiente</Chip>;
  if (status === "refunded") return <Chip tone="danger">Reembolsada</Chip>;
  return <Chip tone="neutral">Cancelada</Chip>;
}

const AUDIT_ACTION_LABELS: Readonly<Record<StudioAuditLogItem["action"], string>> = {
  "event.created": "Evento creado",
  "event.published": "Evento publicado",
  "event.cancelled_and_revoked": "Evento cancelado",
  "tier.updated": "Fase actualizada",
  "tier.price_updated": "Precio actualizado",
  "courtesy.issued": "Cortesía emitida",
  "courtesy.csv_batch_issued": "Cortesías por CSV",
  "rp.created": "Enlace RP creado",
  "order.refunded_and_revoked": "Orden reembolsada",
  "report.export_generated": "Exportación CSV",
};

function auditActionChip(action: StudioAuditLogItem["action"]) {
  const label = AUDIT_ACTION_LABELS[action];
  if (action === "tier.price_updated" || action === "tier.updated") {
    return <Chip tone="warning">{label}</Chip>;
  }
  if (action === "order.refunded_and_revoked" || action === "event.cancelled_and_revoked") {
    return <Chip tone="danger">{label}</Chip>;
  }
  return <Chip tone="neutral">{label}</Chip>;
}

function StudioDashboardPage() {
  const { workspace, kpis } = useStudioWorkspace();
  const { organization, events, orders, rpLinks, auditLogs } = workspace;

  const eventColumns: readonly DataTableColumn<StudioEventItem>[] = [
    {
      id: "event",
      header: "Evento",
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
          <p className="m-0 text-xs text-[var(--ev-muted)] [overflow-wrap:anywhere]">
            {row.cityLabel} · {row.venueName}
          </p>
        </div>
      ),
    },
    {
      id: "status",
      header: "Estado",
      render: (row) => eventStatusChip(row.status),
    },
    {
      id: "startsAt",
      header: "Fecha",
      sortable: true,
      sortValue: (row) => row.startsAt,
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap text-xs text-[var(--ev-secondary)]">
          {formatStudioDateTime(row.startsAt)}
        </span>
      ),
    },
    {
      id: "occupancy",
      header: "Emitidos / Aforo",
      align: "right",
      sortable: true,
      sortValue: (row) => row.tiers.reduce((acc, t) => acc + t.soldCount + t.courtesiesCount, 0),
      render: (row) => {
        const issued = row.tiers.reduce((acc, t) => acc + t.soldCount + t.courtesiesCount, 0);
        const cap = row.tiers.reduce((acc, t) => acc + t.capacity, 0);
        return (
          <span className="ev-tabular whitespace-nowrap font-medium">
            {formatIntegerCount(issued)} / {formatIntegerCount(cap)}
          </span>
        );
      },
    },
    {
      id: "actions",
      header: "Operación",
      align: "right",
      render: (row) => (
        <Link
          to="/events/$eventId"
          params={{ eventId: row.id }}
          className="inline-flex min-h-11 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-3 text-xs font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-9"
        >
          Administrar
        </Link>
      ),
    },
  ];

  const orderColumns: readonly DataTableColumn<StudioOrderItem>[] = [
    {
      id: "code",
      header: "Orden",
      render: (row) => (
        <div className="min-w-0 space-y-0.5">
          <span className="ev-tabular block whitespace-nowrap font-mono text-xs font-semibold text-[var(--ev-on-bg)]">
            {row.orderCode}
          </span>
          <span className="block text-xs text-[var(--ev-muted)] [overflow-wrap:anywhere]">
            {row.buyerDisplayName}
          </span>
        </div>
      ),
    },
    {
      id: "rp",
      header: "Canal / RP",
      render: (row) =>
        row.rpCode ? (
          <Chip tone="accent" mono>
            /r/{row.rpCode}
          </Chip>
        ) : (
          <span className="text-xs text-[var(--ev-muted)]">Directo</span>
        ),
    },
    {
      id: "status",
      header: "Estado",
      render: (row) => orderStatusChip(row.status),
    },
    {
      id: "gross",
      header: "Bruto MXN",
      align: "right",
      sortable: true,
      sortValue: (row) => row.grossCents,
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap font-semibold">
          {formatMxnCents(row.grossCents)}
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-6 pb-8">
      {/* Encabezado limpio y directo (0ms) */}
      <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">
            {organization.displayName}
          </p>
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-3xl"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Promoter Studio
          </h1>
        </div>

        <div className="flex w-full items-center gap-2 sm:w-auto">
          <Link
            to="/events/venue-map"
            className="inline-flex min-h-11 flex-1 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-3.5 text-sm font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-10 sm:flex-none"
          >
            Mapa de asientos
          </Link>
          <Link
            to="/events/new"
            className="inline-flex min-h-11 flex-1 items-center justify-center rounded-[var(--ev-radius-sm)] bg-[var(--ev-primary)] px-4 text-sm font-semibold whitespace-nowrap text-[var(--ev-on-primary)] no-underline hover:bg-[var(--ev-primary-hover)] sm:min-h-10 sm:flex-none"
          >
            Nuevo evento
          </Link>
        </div>
      </div>

      {/* KPIs agregados en enteros Cents: 2×2 compacto en móvil, 4 cols en desktop */}
      <section aria-label="Indicadores clave de ventas" className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
        <Surface elevation="lowest" className="min-w-0 space-y-1 p-3 sm:p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Ventas brutas</p>
          <p
            data-testid="kpi-gross-sales"
            className="ev-tabular m-0 text-base font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-xl"
          >
            {formatMxnCents(kpis.grossSalesCents)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            {pluralizeEs(
              kpis.activeEventsCount,
              "activo",
              "activos",
            )}
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1 p-3 sm:p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Neto organizador</p>
          <p
            data-testid="kpi-organizer-net"
            className="ev-tabular m-0 text-base font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-xl"
          >
            {formatMxnCents(kpis.organizerNetCents)}
          </p>
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            A tu cuenta
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1 p-3 sm:p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Boletos</p>
          <p
            data-testid="kpi-tickets-sold"
            className="ev-tabular m-0 text-base font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-xl"
          >
            {formatIntegerCount(kpis.ticketsSold)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            +{pluralizeEs(kpis.courtesiesIssued, "cortesía", "cortesías")}
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1 p-3 sm:p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Ventas por RP</p>
          <p
            data-testid="kpi-rp-attributed"
            className="ev-tabular m-0 text-base font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-xl"
          >
            {formatMxnCents(kpis.rpAttributedCents)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            {pluralizeEs(rpLinks.length, "promotor", "promotores")}
          </p>
        </Surface>
      </section>

      {/* Eventos: tarjetas táctiles en móvil (< md), tabla en escritorio (>= md) */}
      <section aria-labelledby="studio-events-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="studio-events-heading" className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
            Eventos
          </h2>
          <Link
            to="/events"
            className="text-sm font-medium text-[var(--ev-secondary)] underline-offset-4 hover:text-[var(--ev-on-bg)] hover:underline"
          >
            Ver todos ({formatIntegerCount(kpis.totalEventsCount)}) →
          </Link>
        </div>

        <ul
          role="list"
          data-testid="studio-events-mobile-cards"
          className="m-0 list-none space-y-2.5 p-0 md:hidden"
        >
          {events.map((row) => {
            const issued = row.tiers.reduce((acc, t) => acc + t.soldCount + t.courtesiesCount, 0);
            const cap = row.tiers.reduce((acc, t) => acc + t.capacity, 0);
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
                    <span className="shrink-0">{eventStatusChip(row.status)}</span>
                  </div>
                  <p className="m-0 text-xs text-[var(--ev-muted)]">
                    {row.cityLabel} · {row.venueName}
                  </p>
                  <div className="flex items-center justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-2.5 text-xs">
                    <div className="ev-tabular space-y-0.5 text-[var(--ev-secondary)]">
                      <span className="block">{formatStudioDateTime(row.startsAt)}</span>
                      <span className="block font-medium text-[var(--ev-on-bg)]">
                        {formatIntegerCount(issued)} / {formatIntegerCount(cap)} boletos
                      </span>
                    </div>
                    <Link
                      to="/events/$eventId"
                      params={{ eventId: row.id }}
                      className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-3.5 text-xs font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]"
                    >
                      Administrar
                    </Link>
                  </div>
                </Surface>
              </li>
            );
          })}
        </ul>

        <div className="hidden md:block">
          <DataTable
            caption="Eventos operativos de Promoter Studio"
            rows={events}
            columns={eventColumns}
            getRowId={(row) => row.id}
            emptyTitle="Aún no hay eventos"
            emptyDescription="Crea tu primer evento para comenzar a vender."
          />
        </div>
      </section>

      {/* Órdenes recientes + Actividad reciente */}
      <div className="grid gap-6 lg:grid-cols-2">
        <section aria-labelledby="studio-recent-orders-heading" className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2
              id="studio-recent-orders-heading"
              className="m-0 text-lg font-bold text-[var(--ev-on-bg)]"
            >
              Órdenes recientes
            </h2>
            <Chip tone="neutral" mono>
              {pluralizeEs(orders.length, "orden", "órdenes")}
            </Chip>
          </div>

          <ul
            role="list"
            data-testid="studio-orders-mobile-cards"
            className="m-0 list-none space-y-2.5 p-0 md:hidden"
          >
            {orders.slice(0, 5).map((row) => (
              <li key={row.id}>
                <Surface elevation="lowest" className="space-y-2 p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ev-tabular font-mono text-xs font-semibold text-[var(--ev-on-bg)]">
                      {row.orderCode}
                    </span>
                    <span className="shrink-0">{orderStatusChip(row.status)}</span>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <div className="min-w-0">
                      <p className="m-0 text-sm font-medium text-[var(--ev-on-bg)] [overflow-wrap:break-word]">
                        {row.buyerDisplayName}
                      </p>
                      <p className="mt-0.5 mb-0 text-xs text-[var(--ev-muted)]">
                        {row.rpCode ? `RP: ${row.rpCode}` : "Venta directa"}
                      </p>
                    </div>
                    <span className="ev-tabular shrink-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                      {formatMxnCents(row.grossCents)}
                    </span>
                  </div>
                </Surface>
              </li>
            ))}
          </ul>

          <div className="hidden md:block">
            <DataTable
              caption="Órdenes recientes de la organización"
              rows={orders.slice(0, 5)}
              columns={orderColumns}
              getRowId={(row) => row.id}
            />
          </div>

          <Surface elevation="low" className="space-y-2 p-4">
            <h3 className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
              Promotores
            </h3>
            <ul className="m-0 list-none space-y-2 p-0">
              {rpLinks.slice(0, 4).map((rp) => (
                <li
                  key={rp.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <span className="block font-semibold text-[var(--ev-on-bg)]">
                      {rp.displayName}
                    </span>
                    <span className="font-mono text-[var(--ev-muted)]">/r/{rp.code}</span>
                  </div>
                  <div className="ev-tabular flex shrink-0 items-center gap-3 text-[var(--ev-on-bg)]">
                    <span className="text-[var(--ev-muted)]">{formatBpsPercent(rp.commissionBps)}</span>
                    <span className="font-semibold">{formatMxnCents(rp.attributedRevenueCents)}</span>
                  </div>
                </li>
              ))}
            </ul>
          </Surface>
        </section>

        <section
          aria-labelledby="studio-audit-logs-heading"
          data-testid="dashboard-audit-logs"
          className="min-w-0 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2
              id="studio-audit-logs-heading"
              className="m-0 text-lg font-bold text-[var(--ev-on-bg)]"
            >
              Actividad reciente
            </h2>
            <Chip tone="neutral" mono>
              {pluralizeEs(auditLogs.length, "registro", "registros")}
            </Chip>
          </div>

          <Surface elevation="lowest" className="divide-y divide-[var(--ev-outline-variant)] p-0">
            {auditLogs.slice(0, 8).map((entry) => (
              <article key={entry.id} className="space-y-1.5 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {auditActionChip(entry.action)}
                  <time
                    dateTime={entry.occurredAt}
                    className="ev-tabular text-xs text-[var(--ev-muted)]"
                  >
                    {formatStudioDateTime(entry.occurredAt)}
                  </time>
                </div>
                <p className="m-0 text-sm font-medium text-[var(--ev-on-bg)] [overflow-wrap:break-word]">
                  {entry.summary}
                </p>
                <p className="m-0 text-xs text-[var(--ev-muted)]">
                  {entry.actorLabel}
                </p>
              </article>
            ))}
          </Surface>
        </section>
      </div>
    </div>
  );
}
