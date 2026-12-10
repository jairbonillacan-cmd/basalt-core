import { FilterPanel, type FilterGroup } from "@eventos/ui";

export interface HomeFilterPanelProps {
  readonly groups: readonly FilterGroup[];
  readonly selectedId: string;
  readonly onSelect: (id: string) => void;
  readonly onReset: () => void;
}

export default function HomeFilterPanel({
  groups,
  selectedId,
  onSelect,
  onReset,
}: HomeFilterPanelProps) {
  return (
    <FilterPanel
      groups={groups}
      selectedId={selectedId}
      onSelect={onSelect}
      onReset={onReset}
      triggerLabel="Abrir filtros de cartelera"
      title="Filtrar cartelera"
    />
  );
}
