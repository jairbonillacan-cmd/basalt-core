import { useId, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface CalendarProps {
  /** Fecha seleccionada en formato ISO local YYYY-MM-DD (agnóstica a zona horaria) */
  value: string | null;
  onChange: (isoDate: string) => void;
  minDate?: string | undefined;
  maxDate?: string | undefined;
  locale?: string;
  label?: string;
  className?: string;
}

const WEEKDAYS_ES = ["L", "M", "M", "J", "V", "S", "D"] as const;

function parseIsoDate(iso: string | null): { year: number; month: number; day: number } {
  if (iso) {
    const [y, m, d] = iso.split("-").map(Number);
    if (y && m && d) return { year: y, month: m - 1, day: d };
  }
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth(), day: now.getDate() };
}

function toIsoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Calendario mensual táctil estilo Stepbro PrettyCalendar (cero librerías de fechas).
 * Usa fechas ISO YYYY-MM-DD agnósticas de zona horaria (MWG capture-location-agnostic-data).
 */
export function Calendar({
  value,
  onChange,
  minDate,
  maxDate,
  locale = "es-MX",
  label = "Selector de fecha",
  className,
}: CalendarProps) {
  const initial = parseIsoDate(value);
  const [viewYear, setViewYear] = useState(initial.year);
  const [viewMonth, setViewMonth] = useState(initial.month);

  const todayIso = useMemo(() => {
    const now = new Date();
    return toIsoDate(now.getFullYear(), now.getMonth(), now.getDate());
  }, []);

  const monthHeading = useMemo(() => {
    const d = new Date(viewYear, viewMonth, 1);
    const formatted = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(d);
    return formatted.charAt(0).toUpperCase() + formatted.slice(1);
  }, [locale, viewMonth, viewYear]);

  const weeks = useMemo(() => {
    const firstDayOfWeek = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7; // Lunes = 0
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const list: Array<{ iso: string; day: number } | null> = [];
    for (let i = 0; i < firstDayOfWeek; i += 1) list.push(null);
    for (let d = 1; d <= daysInMonth; d += 1) {
      list.push({ iso: toIsoDate(viewYear, viewMonth, d), day: d });
    }
    while (list.length % 7 !== 0) list.push(null);
    const rows: Array<Array<{ iso: string; day: number } | null>> = [];
    for (let i = 0; i < list.length; i += 7) {
      rows.push(list.slice(i, i + 7));
    }
    return rows;
  }, [viewMonth, viewYear]);

  const shiftMonth = (delta: -1 | 1) => {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  };

  const isDisabled = (iso: string) =>
    Boolean((minDate && iso < minDate) || (maxDate && iso > maxDate));

  const handleGridKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const offsets: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: -7,
      ArrowDown: 7,
    };
    const step = offsets[event.key];
    if (!step) return;
    const base = parseIsoDate(value ?? toIsoDate(viewYear, viewMonth, 1));
    const nextDate = new Date(base.year, base.month, base.day + step);
    const nextIso = toIsoDate(nextDate.getFullYear(), nextDate.getMonth(), nextDate.getDate());
    if (isDisabled(nextIso)) return;
    event.preventDefault();
    setViewYear(nextDate.getFullYear());
    setViewMonth(nextDate.getMonth());
    onChange(nextIso);
  };

  return (
    <div
      className={cn(
        "w-full max-w-[20rem] rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-4 shadow-[var(--ev-shadow-xs)]",
        className,
      )}
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => shiftMonth(-1)}
          aria-label="Mes anterior"
          className="ev-btn size-9 rounded-full bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)]"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>

        <span className="text-sm font-semibold text-[var(--ev-on-bg)]" aria-live="polite">
          {monthHeading}
        </span>

        <button
          type="button"
          onClick={() => shiftMonth(1)}
          aria-label="Mes siguiente"
          className="ev-btn size-9 rounded-full bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)]"
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div
        role="grid"
        aria-label={label}
        onKeyDown={handleGridKeyDown}
        className="space-y-1"
      >
        <div
          role="row"
          className="mb-1.5 grid grid-cols-7 text-center text-[0.6875rem] font-semibold text-[var(--ev-muted)]"
        >
          {WEEKDAYS_ES.map((wd, i) => (
            <span key={i} role="columnheader" className="py-1">
              {wd}
            </span>
          ))}
        </div>

        {weeks.map((week, weekIdx) => (
          <div key={`week-${weekIdx}`} role="row" className="grid grid-cols-7 gap-1">
            {week.map((cell, dayIdx) => {
              if (!cell) {
                return <span key={`empty-${weekIdx}-${dayIdx}`} role="gridcell" aria-disabled="true" />;
              }
              const selected = cell.iso === value;
              const isToday = cell.iso === todayIso;
              const disabled = isDisabled(cell.iso);

              return (
                <span key={cell.iso} role="gridcell" className="block">
                  <button
                    type="button"
                    disabled={disabled}
                    aria-pressed={selected}
                    aria-label={cell.iso}
                    onClick={() => {
                      triggerHaptic(10);
                      onChange(cell.iso);
                    }}
                    className={cn(
                      "ev-btn ev-tabular min-h-9 w-full p-0 text-[0.8125rem]",
                      selected
                        ? "rounded-[var(--ev-radius-sm)] bg-[var(--ev-primary)] font-semibold text-[var(--ev-on-primary)]"
                        : isToday
                          ? "rounded-full border border-[var(--ev-accent)] bg-transparent font-semibold text-[var(--ev-on-bg)]"
                          : "rounded-full bg-transparent font-normal text-[var(--ev-on-bg)] hover:bg-[var(--ev-surface)]",
                    )}
                  >
                    {cell.day}
                  </button>
                </span>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

export interface TimeFieldProps {
  label: string;
  value: string;
  onChange: (hhmm: string) => void;
  presets?: readonly string[];
  hint?: string | undefined;
  className?: string;
}

/**
 * Selector de hora nativo (<input type="time">) con presets táctiles (estilo PrettyTime Stepbro).
 */
export function TimeField({
  label,
  value,
  onChange,
  presets = ["19:00", "20:30", "21:30", "22:00", "23:00"],
  hint,
  className,
}: TimeFieldProps) {
  const id = useId();

  return (
    <div className={cn("ev-field-wrap space-y-2", className)}>
      {hint ? <p className="m-0 px-1 text-xs text-[var(--ev-muted)]">{hint}</p> : null}

      <div className="ev-field-box items-center">
        <label
          htmlFor={id}
          className="pointer-events-none absolute top-2 left-4 text-xs font-medium text-[var(--ev-muted)]"
        >
          {label}
        </label>
        <input
          id={id}
          type="time"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="ev-tabular w-full border-0 bg-transparent px-4 pt-6 pb-2 text-base text-[var(--ev-on-bg)] focus:outline-none"
        />
        <Clock className="pointer-events-none mr-4 size-4 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
      </div>

      {presets.length > 0 ? (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={`Horarios rápidos para ${label}`}>
          {presets.map((preset) => {
            const active = value === preset;
            return (
              <button
                key={preset}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  triggerHaptic(8);
                  onChange(preset);
                }}
                className={cn(
                  "ev-btn ev-tabular min-h-8 rounded-full px-3 text-xs",
                  active
                    ? "bg-[var(--ev-primary)] text-[var(--ev-on-primary)]"
                    : "border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] text-[var(--ev-secondary)]",
                )}
              >
                {preset}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
