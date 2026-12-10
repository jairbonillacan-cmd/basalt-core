import { EmptyState } from "@eventos/ui";
import { Link } from "@tanstack/react-router";

interface TicketsEmptyStateProps {
  readonly scope: "upcoming" | "past";
}

export default function TicketsEmptyState({ scope }: TicketsEmptyStateProps) {
  const isUpcoming = scope === "upcoming";
  return (
    <EmptyState
      illustration="no-tickets"
      title={isUpcoming ? "Aún no tienes boletos próximos" : "Sin historial de eventos pasados"}
      description={
        isUpcoming
          ? "Cuando compres tus boletos o aceptes una cortesía en eventos.now, aparecerán aquí listos con QR Ed25519 offline."
          : "Los boletos escaneados de shows anteriores se archivarán aquí con su registro de acceso."
      }
      action={
        <Link
          to="/"
          className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full bg-[var(--ev-primary)] px-5 py-2.5 text-sm font-semibold text-[var(--ev-on-primary)] no-underline shadow-[var(--ev-shadow-xs)]"
        >
          Explorar cartelera
        </Link>
      }
    />
  );
}
