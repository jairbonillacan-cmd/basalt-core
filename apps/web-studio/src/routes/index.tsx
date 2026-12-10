import { createFileRoute } from "@tanstack/react-router";
import { Banner, StatCard, TrustTierBadge } from "@eventos/ui";

export const Route = createFileRoute("/")({
  component: StudioDashboardSkeleton,
});

function StudioDashboardSkeleton() {
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-2xl font-bold tracking-tight text-[var(--ev-on-bg)]">
          Promoter Studio
        </h1>
        <p className="text-sm text-[var(--ev-secondary)]">
          Entorno operativo aislado del Storefront público · Modo de movimiento instantáneo{" "}
          <code className="font-mono text-xs text-[var(--ev-on-bg)]">0ms</code> (
          <code className="font-mono text-xs text-[var(--ev-on-bg)]">data-motion="studio"</code>).
        </p>
      </div>

      <Banner
        tone="info"
        title="Esqueleto Sprint 0 listo para Fase 1 (Better Auth + RBAC + RLS)"
        description="Este Worker corre de forma 100 % independiente de eventos.now para que ningún kilobyte administrativo contamine al comprador."
      />

      <section aria-label="Indicadores de entorno" className="grid gap-4 sm:grid-cols-3">
        <StatCard
          label="Modo de movimiento"
          value="0 ms"
          delta="--ev-motion-scale: 0"
          trend="flat"
          helper="Sin retrasos en teclado ni tablas"
        />
        <StatCard
          label="Aislamiento RLS"
          value="29 / 29"
          delta="PostgreSQL 17"
          trend="up"
          helper="Tablas protegidas bajo app_runtime_role"
        />
        <StatCard
          label="Motor Realtime"
          value="0 % oversell"
          delta="Durable Objects"
          trend="up"
          helper="InventoryCoordinatorDO + Alarms"
        />
      </section>

      <section aria-label="Niveles de confianza" className="grid gap-4 md:grid-cols-3">
        <TrustTierBadge tier={1} variant="card" />
        <TrustTierBadge tier={2} variant="card" />
        <TrustTierBadge tier={3} variant="card" />
      </section>
    </div>
  );
}
