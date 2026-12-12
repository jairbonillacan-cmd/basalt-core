import { Link } from "@tanstack/react-router";
import { EmptyState } from "@eventos/ui";

export default function NotFoundState() {
  return (
    <EmptyState
      illustration="404"
      title="No encontramos esta ruta"
      description="El evento, ciudad o página que buscas ya no está disponible."
      action={
        <Link
          to="/"
          className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full bg-[var(--ev-primary)] px-5 py-2 text-xs font-semibold text-[var(--ev-on-primary)] no-underline hover:bg-[var(--ev-primary-hover)] sm:min-h-10"
        >
          Volver a la cartelera
        </Link>
      }
    />
  );
}
