import { createFileRoute } from "@tanstack/react-router";
import { Skeleton } from "@eventos/ui";
import { Suspense, lazy } from "react";

const TicketsWalletView = lazy(() => import("../../features/tickets/TicketsWalletView"));

export const Route = createFileRoute("/tickets/")({
  validateSearch: (search: Record<string, unknown>): { empty?: boolean; demo?: boolean } => ({
    ...(search.empty === "1" || search.empty === 1 || search.empty === true ? { empty: true } : {}),
    ...(search.demo === "1" || search.demo === 1 || search.demo === true ? { demo: true } : {}),
  }),
  head: () => ({
    meta: [
      { title: "Mis boletos | eventos.now" },
      { name: "description", content: "Tus boletos digitales listos para escanear en eventos.now." },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: TicketsWalletRoute,
});

function TicketsWalletRoute() {
  const { empty, demo } = Route.useSearch();

  return (
    <Suspense
      fallback={
        <section
          aria-busy="true"
          aria-label="Cargando billetera de boletos"
          className="mx-auto min-h-[46rem] max-w-5xl space-y-6 py-2 sm:py-6"
        >
          <span className="ev-sr-only" role="status">Cargando tus boletos…</span>
          <div className="min-h-[4.25rem] space-y-2">
            <Skeleton variant="line" className="h-7 w-44" />
            <Skeleton variant="line" className="h-4 w-64" />
          </div>
          <Skeleton variant="pill" className="h-11 w-60" />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Skeleton variant="rect" className="h-[19rem] border border-[var(--ev-outline-variant)]" />
            <Skeleton variant="rect" className="h-[19rem] border border-[var(--ev-outline-variant)]" />
          </div>
        </section>
      }
    >
      <TicketsWalletView forceEmpty={empty} demoMode={demo} />
    </Suspense>
  );
}
