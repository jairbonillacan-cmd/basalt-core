import { Button, EmptyState } from "@eventos/ui";

interface CatalogEmptyStateProps {
  onReset: () => void;
}

export default function CatalogEmptyState({ onReset }: CatalogEmptyStateProps) {
  return (
    <EmptyState
      illustration="no-results"
      title="Sin shows con esos filtros"
      description="Prueba con otra ciudad, fecha o limpia tu búsqueda para ver toda la cartelera activa."
      action={
        <Button variant="primary" shape="pill" size="sm" onClick={onReset}>
          Mostrar toda la cartelera
        </Button>
      }
    />
  );
}
