import { useId, type ReactNode } from "react";
import { ArrowDownRight, ArrowUpRight, Minus } from "lucide-react";
import { cn } from "../utils/cn";
import { SlotText } from "./SlotText";

export interface SparklineProps {
  data: readonly number[];
  label?: string;
  tone?: "accent" | "success" | "danger" | "primary";
  height?: number;
  className?: string;
}

const SPARK_COLOR: Record<NonNullable<SparklineProps["tone"]>, string> = {
  accent: "var(--ev-accent)",
  success: "var(--ev-success)",
  danger: "var(--ev-danger)",
  primary: "var(--ev-primary)",
};

/**
 * Mini gráfica SVG ligera (<1 KB, cero librerías — replica AdminSparkline de Stepbro).
 */
export function Sparkline({
  data,
  label = "Tendencia",
  tone = "accent",
  height = 36,
  className,
}: SparklineProps) {
  const gradId = useId();
  if (data.length < 2) return null;

  const min = Math.min(...data);
  const max = Math.max(...data);
  const span = Math.max(max - min, 1);
  const width = 120;
  const pad = 3;

  const coords = data.map((val, idx) => {
    const x = pad + (idx / (data.length - 1)) * (width - pad * 2);
    const y = height - pad - ((val - min) / span) * (height - pad * 2);
    return { x, y };
  });

  const linePoints = coords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const first = coords[0];
  const last = coords[coords.length - 1];
  const areaPath =
    first && last
      ? `M ${first.x.toFixed(1)} ${height} L ${coords
          .map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
          .join(" L ")} L ${last.x.toFixed(1)} ${height} Z`
      : "";

  const stroke = SPARK_COLOR[tone];

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className={cn("block h-9 w-full overflow-visible", className)}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.26" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      {areaPath ? <path d={areaPath} fill={`url(#${gradId})`} /> : null}
      <polyline
        fill="none"
        stroke={stroke}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={linePoints}
      />
    </svg>
  );
}

export interface StatCardProps {
  label: string;
  value: string;
  delta?: string | undefined;
  trend?: "up" | "down" | "flat";
  helper?: string | undefined;
  icon?: ReactNode;
  sparkline?: readonly number[] | undefined;
  className?: string;
}

/**
 * Tarjeta KPI para Promoter Studio y métricas en vivo (replica .fi-wi-stats-overview-stat + Stepbro AI stats).
 */
export function StatCard({
  label,
  value,
  delta,
  trend = "flat",
  helper,
  icon,
  sparkline,
  className,
}: StatCardProps) {
  const deltaClass =
    trend === "up"
      ? "bg-[var(--ev-success-bg)] text-[var(--ev-success)]"
      : trend === "down"
        ? "bg-[var(--ev-danger-bg)] text-[var(--ev-danger)]"
        : "bg-[var(--ev-surface)] text-[var(--ev-secondary)]";

  return (
    <article
      className={cn(
        "flex min-w-0 flex-col justify-between gap-3 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-4 shadow-[var(--ev-shadow-xs)]",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="truncate text-xs font-medium text-[var(--ev-muted)]">{label}</span>
        {icon ? <span className="shrink-0 text-[var(--ev-muted)]">{icon}</span> : null}
      </div>

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-2xl leading-none font-bold tracking-[-0.03em] text-[var(--ev-on-bg)]">
            <SlotText text={value} tabular durationMs={200} staggerMs={12} />
          </span>

          {delta ? (
            <span
              className={cn(
                "ev-tabular inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold",
                deltaClass,
              )}
            >
              {trend === "up" ? (
                <ArrowUpRight className="size-3" aria-hidden="true" />
              ) : trend === "down" ? (
                <ArrowDownRight className="size-3" aria-hidden="true" />
              ) : (
                <Minus className="size-3" aria-hidden="true" />
              )}
              {delta}
            </span>
          ) : null}
        </div>

        {sparkline && sparkline.length >= 2 ? (
          <Sparkline
            data={sparkline}
            label={`Tendencia de ${label}`}
            tone={trend === "down" ? "danger" : trend === "up" ? "success" : "accent"}
          />
        ) : null}

        {helper ? <p className="m-0 text-xs text-[var(--ev-muted)]">{helper}</p> : null}
      </div>
    </article>
  );
}
