import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Search, X } from "lucide-react";
import { cn } from "../utils/cn";
import { Kbd } from "./Kbd";

export interface SearchOption {
  id: string;
  title: string;
  subtitle?: string | undefined;
  group?: string | undefined;
  keywords?: readonly string[] | undefined;
  leading?: ReactNode;
  trailing?: ReactNode;
}

export interface SearchBarProps<T extends SearchOption = SearchOption> {
  value: string;
  onChange: (next: string) => void;
  options: readonly T[];
  onSelect: (option: T) => void;
  placeholder?: string;
  label?: string;
  emptyMessage?: string;
  /** Habilita atajo global "/" estilo shows.link (ignorado en campos editables) */
  globalShortcut?: boolean;
  /** Máximo de resultados visibles */
  maxResults?: number;
  /** Botón de acción derecha opcional (ej. botón de filtros) */
  trailingAction?: ReactNode;
  className?: string;
}

export function normalizeSearchText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

/** Distancia Levenshtein <= 1 para tokens de >= 4 caracteres (paridad exacta con searchShows) */
function isOneEditAway(a: string, b: string): boolean {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < lenA && j < lenB) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else {
      edits += 1;
      if (edits > 1) return false;
      if (lenA > lenB) i += 1;
      else if (lenB > lenA) j += 1;
      else {
        i += 1;
        j += 1;
      }
    }
  }
  if (i < lenA || j < lenB) edits += 1;
  return edits <= 1;
}

export function matchSearchQuery(query: string, fields: readonly (string | undefined)[]): boolean {
  const q = normalizeSearchText(query);
  if (!q) return true;
  const haystack = normalizeSearchText(fields.filter(Boolean).join(" "));
  if (haystack.includes(q)) return true;

  const queryTokens = q.split(/\s+/).filter(Boolean);
  const haystackWords = haystack.split(/\s+/).filter(Boolean);

  return queryTokens.every((token) => {
    if (haystack.includes(token)) return true;
    if (token.length < 4) return false;
    return haystackWords.some(
      (word) => word.startsWith(token) || isOneEditAway(token, word.slice(0, token.length + 1)) || isOneEditAway(token, word),
    );
  });
}

function renderHighlightedTitle(title: string, query: string): ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return title;
  const normTitle = normalizeSearchText(title);
  const normQuery = normalizeSearchText(trimmed);
  const index = normTitle.indexOf(normQuery);
  if (index === -1 || normQuery.length === 0) return title;

  // Mapeo seguro por índice sobre el texto original cuando coincide longitud
  if (normTitle.length === title.length) {
    const before = title.slice(0, index);
    const match = title.slice(index, index + normQuery.length);
    const after = title.slice(index + normQuery.length);
    return (
      <>
        {before}
        <mark className="rounded-[0.25rem] bg-[var(--ev-accent-bg)] px-0.5 text-[var(--ev-on-bg)]">
          {match}
        </mark>
        {after}
      </>
    );
  }
  return title;
}

/**
 * Buscador instantáneo + Combobox al estilo Stepbro Tasks (replica searchShows de shows.link).
 * Sin animación de apertura/cierre al enfocar/teclear (acción de alta frecuencia, Emil Kowalski).
 */
export function SearchBar<T extends SearchOption = SearchOption>({
  value,
  onChange,
  options,
  onSelect,
  placeholder = "Buscar evento, venue, ciudad o artista…",
  label = "Buscar eventos",
  emptyMessage = "Sin resultados para esa búsqueda.",
  globalShortcut = true,
  maxResults = 8,
  trailingAction,
  className,
}: SearchBarProps<T>) {
  const inputId = useId();
  const listboxId = `${inputId}-listbox`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const filtered = useMemo(() => {
    const matched = options.filter((item) =>
      matchSearchQuery(value, [item.title, item.subtitle, item.group, ...(item.keywords ?? [])]),
    );
    return matched.slice(0, maxResults);
  }, [maxResults, options, value]);

  // Agrupación visual conservando índice plano para navegación con flechas
  const grouped = useMemo(() => {
    const groups: Array<{ name: string | undefined; entries: Array<{ item: T; flatIndex: number }> }> = [];
    const byName = new Map<string, number>();

    filtered.forEach((item, flatIndex) => {
      const key = item.group ?? "";
      const existing = byName.get(key);
      if (existing !== undefined) {
        groups[existing]?.entries.push({ item, flatIndex });
      } else {
        byName.set(key, groups.length);
        groups.push({ name: item.group, entries: [{ item, flatIndex }] });
      }
    });
    return groups;
  }, [filtered]);

  useEffect(() => {
    setActiveIndex(0);
  }, [value]);

  // Atajo global "/" estilo shows.link (ignorado en controles editables o con modificadores)
  useEffect(() => {
    if (!globalShortcut) return;
    const handleGlobalKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      inputRef.current?.focus();
      setOpen(true);
    };
    window.addEventListener("keydown", handleGlobalKey);
    return () => window.removeEventListener("keydown", handleGlobalKey);
  }, [globalShortcut]);

  // Cierra el listbox al hacer clic fuera o al abrirse otro overlay (FilterPanel / TopNavbar)
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleOverlayOpen = () => {
      setOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("ev:overlay-open", handleOverlayOpen);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("ev:overlay-open", handleOverlayOpen);
    };
  }, [open]);

  const commitOption = useCallback(
    (option: T) => {
      onSelect(option);
      setOpen(false);
    },
    [onSelect],
  );

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      setOpen(true);
      return;
    }
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        setOpen(false);
      } else if (value) {
        event.preventDefault();
        onChange("");
      }
      return;
    }
    if (!open || filtered.length === 0) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % filtered.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
    } else if (event.key === "Enter") {
      const selected = filtered[activeIndex];
      if (selected) {
        event.preventDefault();
        commitOption(selected);
      }
    }
  };

  const activeOption = filtered[activeIndex];
  const activeDescendantId = open && activeOption ? `${inputId}-opt-${activeOption.id}` : undefined;

  return (
    <div ref={containerRef} role="search" className={cn("relative w-full min-w-0", className)}>
      <div className="flex items-center gap-2">
        <div
          className={cn(
            "ev-search-shell relative flex min-h-12 flex-1 items-center gap-2.5 rounded-full border bg-[var(--ev-surface-lowest)] px-4 shadow-[var(--ev-shadow-xs)] transition-colors duration-150",
            open
              ? "border-[var(--ev-primary)] shadow-[var(--ev-shadow-xs)]"
              : "border-[var(--ev-outline-variant)]",
          )}
        >
          <Search className="size-4 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
          <label htmlFor={inputId} className="ev-sr-only">
            {label}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={open ? listboxId : undefined}
            aria-activedescendant={activeDescendantId}
            autoComplete="off"
            spellCheck={false}
            value={value}
            placeholder={placeholder}
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              onChange(e.target.value);
              setOpen(true);
            }}
            onKeyDown={handleKeyDown}
            className="ev-search-input min-w-0 flex-1 border-0 bg-transparent py-2.5 text-base text-[var(--ev-on-bg)] placeholder:text-[var(--ev-muted)] focus:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {value ? (
            <button
              type="button"
              onClick={() => {
                onChange("");
                inputRef.current?.focus();
              }}
              aria-label="Limpiar búsqueda"
              className="ev-btn size-8 shrink-0 rounded-full bg-[var(--ev-surface)] p-0 text-[var(--ev-muted)]"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          ) : globalShortcut ? (
            <Kbd aria-hidden="true" className="hidden sm:inline-flex">
              /
            </Kbd>
          ) : null}
        </div>
        {trailingAction ? (
          <div className="shrink-0" onPointerDown={() => setOpen(false)}>
            {trailingAction}
          </div>
        ) : null}
      </div>

      {/* Dropdown instantáneo sin animación de apertura (alta frecuencia) */}
      {open ? (
        <div
          id={listboxId}
          role="listbox"
          aria-label={label}
          className="absolute inset-x-0 top-full z-30 mt-2 max-h-[24rem] overflow-y-auto overscroll-contain rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-1.5 shadow-[var(--ev-shadow-lg)]"
        >
          {filtered.length === 0 ? (
            <p className="m-0 px-3 py-6 text-center text-sm text-[var(--ev-muted)]">
              {emptyMessage}
            </p>
          ) : (
            grouped.map((group) => (
              <div key={group.name ?? "__ungrouped"} className="py-1 first:pt-0 last:pb-0">
                {group.name ? (
                  <p className="m-0 px-3 py-1 text-[0.6875rem] font-semibold tracking-wider text-[var(--ev-muted)] uppercase">
                    {group.name}
                  </p>
                ) : null}
                {group.entries.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === activeIndex;
                  return (
                    <div
                      key={item.id}
                      id={`${inputId}-opt-${item.id}`}
                      role="option"
                      aria-selected={isActive}
                      aria-label={item.subtitle ? `${item.title} — ${item.subtitle}` : item.title}
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onMouseDown={(event) => {
                        event.preventDefault();
                      }}
                      onClick={() => {
                        commitOption(item);
                      }}
                      className={cn(
                        "flex min-h-[var(--ev-target-min)] cursor-pointer items-center gap-3 rounded-[var(--ev-radius-sm)] px-3 py-2 text-left transition-colors duration-100",
                        isActive ? "bg-[var(--ev-surface)]" : "bg-transparent",
                      )}
                    >
                      {item.leading ? <span className="shrink-0">{item.leading}</span> : null}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-[var(--ev-on-bg)]">
                          {renderHighlightedTitle(item.title, value)}
                        </span>
                        {item.subtitle ? (
                          <span className="block truncate text-xs text-[var(--ev-muted)]">
                            {item.subtitle}
                          </span>
                        ) : null}
                      </span>
                      {item.trailing ? <span className="shrink-0">{item.trailing}</span> : null}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
