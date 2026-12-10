import { useId, useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { cn } from "../utils/cn";
import { Checkbox } from "./Checkbox";
import { EmptyState } from "./EmptyState";
import { Skeleton } from "./Skeleton";

export interface DataTableColumn<T> {
  id: string;
  header: string;
  align?: "left" | "right";
  /** Ordenable con <button> nativo y aria-sort en <th> (MWG sortable-table) */
  sortable?: boolean;
  /** Valor crudo numérico o texto para ordenar correctamente sin depender de formato visual */
  sortValue?: (row: T) => number | string;
  render: (row: T) => ReactNode;
}

export interface DataTableProps<T> {
  caption: string;
  rows: readonly T[];
  columns: readonly DataTableColumn<T>[];
  getRowId: (row: T) => string;
  /** Habilita selección múltiple con Checkbox indeterminate en cabecera */
  selectedIds?: readonly string[] | undefined;
  onSelectionChange?: ((ids: string[]) => void) | undefined;
  loading?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  className?: string;
}

const COLLATOR = new Intl.Collator("es-MX", { numeric: true, sensitivity: "base" });

/**
 * Tabla de datos semántica, accesible y ordenable (MWG responsive-table + sortable-table).
 * Cero dependencia de @tanstack/react-table; usa <button> en <th>, aria-sort único y región viva role="status".
 */
export function DataTable<T>({
  caption,
  rows,
  columns,
  getRowId,
  selectedIds,
  onSelectionChange,
  loading = false,
  emptyTitle = "Sin registros todavía",
  emptyDescription = "Cuando existan órdenes o movimientos aparecerán aquí.",
  className,
}: DataTableProps<T>) {
  const captionId = useId();
  const [sortState, setSortState] = useState<{
    colId: string;
    dir: "ascending" | "descending";
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState("");

  const selectable = Boolean(selectedIds && onSelectionChange);

  const sortedRows = useMemo(() => {
    if (!sortState) return rows;
    const col = columns.find((c) => c.id === sortState.colId);
    if (!col?.sortValue) return rows;
    const factor = sortState.dir === "ascending" ? 1 : -1;
    const getVal = col.sortValue;
    return [...rows].sort((a, b) => {
      const va = getVal(a);
      const vb = getVal(b);
      if (typeof va === "number" && typeof vb === "number") {
        return factor * (va - vb);
      }
      return factor * COLLATOR.compare(String(va), String(vb));
    });
  }, [columns, rows, sortState]);

  const toggleSort = (col: DataTableColumn<T>) => {
    if (!col.sortable || !col.sortValue) return;
    const nextDir: "ascending" | "descending" =
      sortState?.colId === col.id && sortState.dir === "ascending" ? "descending" : "ascending";
    setSortState({ colId: col.id, dir: nextDir });
    setStatusMessage(
      `Ordenado por ${col.header}, ${nextDir === "ascending" ? "ascendente" : "descendente"}, ${rows.length} filas`,
    );
  };

  const allIds = useMemo(() => rows.map(getRowId), [getRowId, rows]);
  const allSelected =
    selectable && allIds.length > 0 && allIds.every((id) => selectedIds?.includes(id));
  const someSelected =
    selectable && !allSelected && allIds.some((id) => selectedIds?.includes(id));

  const toggleAll = () => {
    if (!onSelectionChange) return;
    onSelectionChange(allSelected ? [] : allIds);
  };

  const toggleOne = (id: string) => {
    if (!onSelectionChange || !selectedIds) return;
    onSelectionChange(
      selectedIds.includes(id) ? selectedIds.filter((item) => item !== id) : [...selectedIds, id],
    );
  };

  if (loading) {
    return (
      <div className={cn("space-y-2.5 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-4", className)}>
        <Skeleton variant="line" width="35%" />
        <Skeleton variant="rect" height="2.75rem" />
        <Skeleton variant="rect" height="2.75rem" />
        <Skeleton variant="rect" height="2.75rem" />
      </div>
    );
  }

  if (rows.length === 0) {
    return <EmptyState title={emptyTitle} description={emptyDescription} className={className} />;
  }

  return (
    <div className={cn("min-w-0", className)}>
      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className="max-w-full overflow-x-auto rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] shadow-[var(--ev-shadow-xs)]"
      >
        <table className="w-full min-w-[34rem] border-separate border-spacing-0 text-left text-sm">
          <caption id={captionId} className="ev-sr-only">
            {caption}
          </caption>

          <thead className="sticky top-0 z-10 bg-[var(--ev-surface-low)]">
            <tr>
              {selectable ? (
                <th
                  scope="col"
                  className="w-11 border-b border-[var(--ev-outline-variant)] px-3 py-1"
                >
                  <Checkbox
                    label={<span className="ev-sr-only">Seleccionar todas las filas</span>}
                    checked={allSelected}
                    indeterminate={someSelected}
                    onChange={toggleAll}
                  />
                </th>
              ) : null}

              {columns.map((col) => {
                const isSorted = sortState?.colId === col.id;
                return (
                  <th
                    key={col.id}
                    scope="col"
                    aria-sort={isSorted ? sortState.dir : undefined}
                    className={cn(
                      "border-b border-[var(--ev-outline-variant)] text-xs font-semibold tracking-wide text-[var(--ev-muted)] uppercase",
                      col.align === "right" && "text-right",
                      col.sortable && col.sortValue ? "p-0" : "px-4 py-3",
                    )}
                  >
                    {col.sortable && col.sortValue ? (
                      <button
                        type="button"
                        aria-description="Ordenable"
                        onClick={() => toggleSort(col)}
                        className={cn(
                          "inline-flex min-h-11 w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent px-4 py-2.5 text-xs font-semibold tracking-wide text-inherit uppercase transition-colors hover:text-[var(--ev-on-bg)]",
                          col.align === "right" && "justify-end",
                        )}
                      >
                        <span>{col.header}</span>
                        {isSorted ? (
                          sortState.dir === "ascending" ? (
                            <ArrowUp className="size-3.5 text-[var(--ev-accent)]" aria-hidden="true" />
                          ) : (
                            <ArrowDown className="size-3.5 text-[var(--ev-accent)]" aria-hidden="true" />
                          )
                        ) : (
                          <ArrowUpDown className="size-3.5 opacity-45" aria-hidden="true" />
                        )}
                      </button>
                    ) : (
                      col.header
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {sortedRows.map((row) => {
              const id = getRowId(row);
              const isSelected = Boolean(selectedIds?.includes(id));
              return (
                <tr
                  key={id}
                  data-selected={isSelected ? "true" : undefined}
                  className={cn(
                    "transition-colors duration-100",
                    isSelected
                      ? "bg-[var(--ev-accent-bg)]"
                      : "hover:bg-[var(--ev-surface-low)]",
                  )}
                >
                  {selectable ? (
                    <td className="border-b border-[var(--ev-outline-variant)] px-3 py-1">
                      <Checkbox
                        label={<span className="ev-sr-only">Seleccionar fila {id}</span>}
                        checked={isSelected}
                        onChange={() => toggleOne(id)}
                      />
                    </td>
                  ) : null}

                  {columns.map((col) => (
                    <td
                      key={col.id}
                      className={cn(
                        "border-b border-[var(--ev-outline-variant)] px-4 py-3 text-[var(--ev-on-bg)]",
                        col.align === "right" && "ev-tabular text-right",
                      )}
                    >
                      {col.render(row)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Región viva única para anuncios de ordenamiento (MWG sortable-table) */}
      <span role="status" className="ev-sr-only">
        {statusMessage}
      </span>
    </div>
  );
}
