import { createFileRoute } from "@tanstack/react-router";
import { Suspense, lazy } from "react";

const TicketsWalletView = lazy(() => import("../../features/tickets/TicketsWalletView"));

export const Route = createFileRoute("/tickets/")({
  validateSearch: (search: Record<string, unknown>): { empty?: boolean; demo?: boolean } => ({
    ...(search.empty === "1" || search.empty === 1 || search.empty === true ? { empty: true } : {}),
    ...(search.demo === "1" || search.demo === 1 || search.demo === true ? { demo: true } : {}),
  }),
  head: () => ({
    meta: [
      { title: "Mis boletos · Billetera Ed25519 | eventos.now" },
      { name: "description", content: "Tus boletos con firma criptográfica Ed25519 offline en eventos.now." },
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
          className="mx-auto min-h-[40rem] max-w-5xl space-y-6 py-2 sm:py-6"
        >
          <div className="h-[7.5rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)]" />
          <div className="h-[8.5rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)]" />
          <div className="h-11 w-64 rounded-full bg-[var(--ev-surface-low)]" />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <div className="h-[19rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)]" />
            <div className="h-[19rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)]" />
          </div>
        </section>
      }
    >
      <TicketsWalletView forceEmpty={empty} demoMode={demo} />
    </Suspense>
  );
}
