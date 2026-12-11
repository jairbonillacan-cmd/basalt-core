import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "../utils/cn";

export interface ScrollRailProps {
  /** Título opcional del carril (ej. "Trending en México") */
  title?: string | undefined;
  /** Nivel de encabezado semántico para evitar saltos de jerarquía (default h3) */
  headingAs?: "h2" | "h3";
  subtitle?: string | undefined;
  icon?: ReactNode;
  ariaLabel: string;
  /** Muestra botones circulares táctiles < y > con contraste WCAG 1.4.11 */
  showControls?: boolean;
  /** Traduce scroll vertical de rueda sobre el carril a desplazamiento horizontal */
  wheelToHorizontal?: boolean;
  snap?: "proximity" | "mandatory" | "none";
  gapClassName?: string;
  children: ReactNode;
  className?: string;
}

/**
 * Carril horizontal con fades adaptativos (Modern Web Guidance scrollability-affordance-hints:
 * animation-timeline: scroll(self inline) + fallback IntersectionObserver) y controles táctiles Stepbro.
 */
export function ScrollRail({
  title,
  headingAs = "h3",
  subtitle,
  icon,
  ariaLabel,
  showControls = true,
  wheelToHorizontal = false,
  snap = "proximity",
  gapClassName = "gap-3",
  children,
  className,
}: ScrollRailProps) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const startSentinelRef = useRef<HTMLSpanElement | null>(null);
  const endSentinelRef = useRef<HTMLSpanElement | null>(null);

  const [canPrev, setCanPrev] = useState(false);
  const [canNext, setCanNext] = useState(false);

  const syncScrollBounds = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    setCanPrev(el.scrollLeft > 2);
    setCanNext(maxScroll > 2 && el.scrollLeft < maxScroll - 2);
  }, []);

  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    syncScrollBounds();

    const onScroll = () => syncScrollBounds();
    el.addEventListener("scroll", onScroll, { passive: true });

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(syncScrollBounds);
      ro.observe(el);
    }

    // Fallback IntersectionObserver para navegadores sin animation-timeline: scroll()
    let io: IntersectionObserver | undefined;
    if (
      typeof IntersectionObserver !== "undefined" &&
      startSentinelRef.current &&
      endSentinelRef.current
    ) {
      io = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.target === startSentinelRef.current) {
              setCanPrev(!entry.isIntersecting);
            } else if (entry.target === endSentinelRef.current) {
              setCanNext(!entry.isIntersecting);
            }
          }
        },
        { root: el, threshold: 0.9 },
      );
      io.observe(startSentinelRef.current);
      io.observe(endSentinelRef.current);
    }

    return () => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      io?.disconnect();
    };
  }, [syncScrollBounds]);

  const scrollByStep = (dir: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    const amount = Math.max(el.clientWidth * 0.72, 220);
    el.scrollBy({
      left: dir * amount,
      behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!wheelToHorizontal) return;
    const el = railRef.current;
    if (!el || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= 1) return;
    const atStart = el.scrollLeft <= 0 && event.deltaY < 0;
    const atEnd = el.scrollLeft >= maxScroll - 1 && event.deltaY > 0;
    if (atStart || atEnd) return;
    el.scrollLeft += event.deltaY;
  };

  const snapClass =
    snap === "mandatory"
      ? "snap-x snap-mandatory"
      : snap === "proximity"
        ? "snap-x snap-proximity"
        : "";

  return (
    <section aria-label={ariaLabel} className={cn("min-w-0 space-y-3", className)}>
      {title || showControls ? (
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            {icon ? <span className="shrink-0 text-[var(--ev-muted)]">{icon}</span> : null}
            {title ? (
              headingAs === "h2" ? (
                <h2 className="m-0 truncate text-[1.125rem] font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]">
                  {title}
                </h2>
              ) : (
                <h3 className="m-0 truncate text-[1.0625rem] font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]">
                  {title}
                </h3>
              )
            ) : null}
            {subtitle ? (
              <span className="hidden truncate text-[0.8125rem] text-[var(--ev-muted)] sm:inline">
                · {subtitle}
              </span>
            ) : null}
          </div>

          {showControls ? (
            <div className="hidden shrink-0 items-center gap-1.5 sm:flex">
              <button
                type="button"
                onClick={() => scrollByStep(-1)}
                disabled={!canPrev}
                aria-label={`Desplazar ${ariaLabel} hacia atrás`}
                className="ev-btn size-9 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)]"
              >
                <ChevronLeft className="size-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => scrollByStep(1)}
                disabled={!canNext}
                aria-label={`Desplazar ${ariaLabel} hacia adelante`}
                className="ev-btn size-9 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-0 text-[var(--ev-on-bg)]"
              >
                <ChevronRight className="size-4" aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div
        ref={railRef}
        onWheel={handleWheel}
        data-more-start={canPrev ? "true" : "false"}
        data-more-end={canNext ? "true" : "false"}
        className={cn("ev-scroll-rail items-stretch py-1", gapClassName, snapClass)}
      >
        <span
          ref={startSentinelRef}
          aria-hidden="true"
          className="pointer-events-none block w-px shrink-0"
        />
        {children}
        <span
          ref={endSentinelRef}
          aria-hidden="true"
          className="pointer-events-none block w-px shrink-0"
        />
      </div>
    </section>
  );
}
