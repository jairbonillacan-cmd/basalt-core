import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Chip,
  DataTable,
  Surface,
  TrustTierBadge,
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

function auditActionChip(action: StudioAuditLogItem["action"]) {
  if (action === "tier.price_updated" || action === "tier.updated") {
    return (
      <Chip tone="warning" mono>
        {action}
      </Chip>
    );
  }
  if (action === "courtesy.issued" || action === "courtesy.csv_batch_issued") {
    return (
      <Chip tone="accent" mono>
        {action}
      </Chip>
    );
  }
  return (
    <Chip tone="neutral" mono>
      {action}
    </Chip>
  );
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
      {/* Encabezado operativo Promoter Studio (0ms) */}
      <div className="flex flex-col items-start justify-between gap-4 sm:flex-row">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone="neutral">{organization.displayName}</Chip>
            <Chip tone="success" liveDot>
              Operación en vivo
            </Chip>
          </div>
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-3xl"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Promoter Studio
          </h1>
          <p className="m-0 max-w-2xl text-sm text-[var(--ev-secondary)]">
            Panel operativo de alta velocidad para gestionar eventos, fases de precios, cortesías
            CSV, enlaces de promotores RP y bitácora de auditoría.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <TrustTierBadge tier={organization.trustTier} variant="pill" />
        </div>
      </div>

      {/* Navegación rápida de secciones operativas */}
      <nav
        aria-label="Accesos rápidos de Promoter Studio"
        className="flex flex-wrap items-center gap-2 border-y border-[var(--ev-outline-variant)] py-3"
      >
        <Link
          to="/events/new"
          className="inline-flex min-h-11 items-center justify-center rounded-[var(--ev-radius-sm)] bg-[var(--ev-primary)] px-4 text-sm font-semibold whitespace-nowrap text-[var(--ev-on-primary)] no-underline hover:bg-[var(--ev-primary-hover)] sm:min-h-10"
        >
          Nuevo evento
        </Link>
        <Link
          to="/events"
          className="inline-flex min-h-11 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-4 text-sm font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-10"
        >
          Todos los eventos ({formatIntegerCount(kpis.totalEventsCount)})
        </Link>
        <Link
          to="/events/venue-map"
          className="inline-flex min-h-11 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-4 text-sm font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-10"
        >
          Editor de mapa de asientos
        </Link>
        <Link
          to="/onboarding"
          className="inline-flex min-h-11 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-4 text-sm font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-10"
        >
          Onboarding y Trust Tiers
        </Link>
      </nav>

      {/* KPIs agregados en enteros Cents (tabular-nums) */}
      <section aria-label="Indicadores clave de ventas" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Surface elevation="lowest" className="min-w-0 space-y-2 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Ventas brutas MXN</p>
          <p
            data-testid="kpi-gross-sales"
            className="ev-tabular m-0 text-xl font-bold tracking-tight text-[var(--ev-on-bg)]"
          >
            {formatMxnCents(kpis.grossSalesCents)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            {pluralizeEs(
              kpis.activeEventsCount,
              "evento publicado activo",
              "eventos publicados activos",
            )}
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-2 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Neto organizador</p>
          <p
            data-testid="kpi-organizer-net"
            className="ev-tabular m-0 text-xl font-bold tracking-tight text-[var(--ev-success)]"
          >
            {formatMxnCents(kpis.organizerNetCents)}
          </p>
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            Cobro directo no custodio en MXN
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-2 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Boletos emitidos</p>
          <p
            data-testid="kpi-tickets-sold"
            className="ev-tabular m-0 text-xl font-bold tracking-tight text-[var(--ev-on-bg)]"
          >
            {formatIntegerCount(kpis.ticketsSold)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            +{pluralizeEs(kpis.courtesiesIssued, "cortesía QR", "cortesías QR")}
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-2 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Atribución RP</p>
          <p
            data-testid="kpi-rp-attributed"
            className="ev-tabular m-0 text-xl font-bold tracking-tight text-[var(--ev-on-bg)]"
          >
            {formatMxnCents(kpis.rpAttributedCents)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            Comisión RP: {formatMxnCents(kpis.rpCommissionCents)} ·{" "}
            {pluralizeEs(rpLinks.length, "enlace", "enlaces")}
          </p>
        </Surface>
      </section>

      {/* Tabla operativa de eventos */}
      <section aria-labelledby="studio-events-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 id="studio-events-heading" className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
              Eventos de la organización
            </h2>
            <p className="m-0 text-xs text-[var(--ev-muted)]">
              Abre cualquier evento para editar fases, emitir cortesías CSV, crear RPs y auditar cambios.
            </p>
          </div>
          <Link
            to="/events"
            className="text-sm font-medium text-[var(--ev-accent)] underline-offset-4 hover:underline"
          >
            Gestionar catálogo completo →
          </Link>
        </div>

        <DataTable
          caption="Eventos operativos de Promoter Studio"
          rows={events}
          columns={eventColumns}
          getRowId={(row) => row.id}
          emptyTitle="Aún no hay eventos"
          emptyDescription="Crea tu primer evento con fases de precio en centavos."
        />
      </section>

      {/* Resumen de RPs / Órdenes recientes + Bitácora audit_logs */}
      <div className="grid gap-6 lg:grid-cols-2">
        <section aria-labelledby="studio-recent-orders-heading" className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2
              id="studio-recent-orders-heading"
              className="m-0 text-lg font-bold text-[var(--ev-on-bg)]"
            >
              Órdenes recientes y RPs activos
            </h2>
            <Chip tone="neutral" mono>
              {pluralizeEs(orders.length, "orden", "órdenes")}
            </Chip>
          </div>

          <DataTable
            caption="Órdenes recientes de la organización"
            rows={orders.slice(0, 5)}
            columns={orderColumns}
            getRowId={(row) => row.id}
          />

          <Surface elevation="low" className="space-y-2 p-4">
            <h3 className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
              Resumen de promotores RP (/r/code)
            </h3>
            <ul className="m-0 list-none space-y-2 p-0">
              {rpLinks.slice(0, 4).map((rp) => (
                <li
                  key={rp.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <span className="font-mono font-semibold text-[var(--ev-on-bg)]">
                      /r/{rp.code}
                    </span>
                    <span className="ml-2 text-[var(--ev-secondary)]">{rp.displayName}</span>
                  </div>
                  <div className="ev-tabular flex shrink-0 items-center gap-3 text-[var(--ev-on-bg)]">
                    <span>{formatBpsPercent(rp.commissionBps)}</span>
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
              Bitácora de auditoría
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
                <p className="m-0 text-sm font-medium text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
                  {entry.summary}
                </p>
                <p className="m-0 text-xs text-[var(--ev-muted)]">
                  Actor: <span className="text-[var(--ev-secondary)]">{entry.actorLabel}</span> ·
                  Entidad:{" "}
                  <code className="font-mono text-[var(--ev-secondary)]">
                    {entry.entityId.slice(0, 13)}
                  </code>
                </p>
              </article>
            ))}
          </Surface>
        </section>
      </div>
    </div>
  );
}
