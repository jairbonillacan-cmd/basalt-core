import { Link } from "@tanstack/react-router";
import { Button, EmptyState } from "@eventos/ui";

export default function NotFoundState() {
  return (
    <EmptyState
      illustration="404"
      title="No encontramos esta ruta"
      description="La ciudad, categoría o página que buscas no existe en la cartelera de eventos.now."
      action={
        <Link to="/" className="no-underline">
          <Button variant="primary" shape="pill" size="sm">
            Volver a la cartelera
          </Button>
        </Link>
      }
    />
  );
}
