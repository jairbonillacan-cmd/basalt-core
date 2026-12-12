import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface TabItem<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  badge?: string;
  testId?: string | undefined;
}

export interface TabsProps<T extends string> {
  label: string;
  items: ReadonlyArray<TabItem<T>>;
  value: T;
  onChange: (value: T) => void;
  orientation?: "horizontal" | "vertical";
  size?: "sm" | "md" | "lg";
  className?: string;
}

interface IndicatorRect {
  x: number;
  y: number;
  width: number;
  height: number;
  ready: boolean;
}

const SIZE_CLASSES = {
  sm: "min-h-11 px-3 text-[0.8125rem] sm:min-h-9",
  md: "min-h-11 px-4 text-sm sm:min-h-10",
  lg: "min-h-11 px-5 text-[0.9375rem]",
} as const;

export function Tabs<T extends string>({
  label,
  items,
  value,
  onChange,
  orientation = "horizontal",
  size = "md",
  className,
}: TabsProps<T>) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef<Map<T, HTMLButtonElement>>(new Map());
  const [instant, setInstant] = useState(false);
  const [overflowCue, setOverflowCue] = useState<{ start: boolean; end: boolean }>({
    start: false,
    end: false,
  });
  const [indicator, setIndicator] = useState<IndicatorRect>({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    ready: false,
  });

  const syncOverflowCue = useCallback(() => {
    const container = listRef.current;
    if (!container || orientation !== "horizontal") {
      setOverflowCue({ start: false, end: false });
      return;
    }
    const maxScroll = container.scrollWidth - container.clientWidth;
    const start = container.scrollLeft > 4;
    const end = maxScroll > 4 && container.scrollLeft < maxScroll - 4;
    setOverflowCue((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, [orientation]);

  const measure = useCallback(() => {
    const container = listRef.current;
    const activeButton = buttonRefs.current.get(value);
    syncOverflowCue();
    if (!container || !activeButton) return;
    setIndicator({
      x: activeButton.offsetLeft,
      y: activeButton.offsetTop,
      width: activeButton.offsetWidth,
      height: activeButton.offsetHeight,
      ready: true,
    });
  }, [syncOverflowCue, value]);

  useLayoutEffect(() => {
    measure();
  }, [measure, items, orientation, size]);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(container);
    container.addEventListener("scroll", syncOverflowCue, { passive: true });

    let active = true;
    if (typeof document !== "undefined" && "fonts" in document) {
      void document.fonts.ready.then(() => {
        if (active) measure();
      });
    }

    return () => {
      active = false;
      observer.disconnect();
      container.removeEventListener("scroll", syncOverflowCue);
    };
  }, [measure, syncOverflowCue]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = items.findIndex((item) => item.value === value);
    if (currentIndex === -1) return;

    const nextKey = orientation === "horizontal" ? "ArrowRight" : "ArrowDown";
    const prevKey = orientation === "horizontal" ? "ArrowLeft" : "ArrowUp";

    let targetIndex: number | null = null;
    if (event.key === nextKey) targetIndex = (currentIndex + 1) % items.length;
    if (event.key === prevKey) targetIndex = (currentIndex - 1 + items.length) % items.length;
    if (event.key === "Home") targetIndex = 0;
    if (event.key === "End") targetIndex = items.length - 1;

    if (targetIndex === null) return;
    const targetItem = items[targetIndex];
    if (!targetItem) return;

    event.preventDefault();
    // Regla Emil Kowalski: acciones de teclado son instantáneas (sin retraso de animación)
    setInstant(true);
    onChange(targetItem.value);
    buttonRefs.current.get(targetItem.value)?.focus();
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={label}
      aria-orientation={orientation}
      data-more-start={overflowCue.start ? "true" : undefined}
      data-more-end={overflowCue.end ? "true" : undefined}
      onKeyDown={handleKeyDown}
      style={
        orientation === "horizontal"
          ? ({ "--ev-fade-size": "2rem" } as CSSProperties)
          : undefined
      }
      className={cn(
        "relative inline-flex max-w-full gap-1 border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-1",
        orientation === "vertical"
          ? "flex-col overflow-x-visible rounded-[var(--ev-radius-lg)]"
          : "ev-scroll-rail overflow-x-auto rounded-full",
        className,
      )}
    >
      <span
        aria-hidden="true"
        data-instant={instant ? "true" : undefined}
        className={cn(
          "ev-tabs-indicator",
          orientation === "vertical" && "!rounded-[var(--ev-radius-md)]",
        )}
        style={{
          width: `${indicator.width}px`,
          height: `${indicator.height}px`,
          transform: `translate3d(${indicator.x}px, ${indicator.y}px, 0)`,
          opacity: indicator.ready ? 1 : 0,
        }}
      />
      {items.map((item) => {
        const selected = item.value === value;
        return (
          <button
            key={item.value}
            ref={(node) => {
              if (node) buttonRefs.current.set(item.value, node);
              else buttonRefs.current.delete(item.value);
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            data-testid={item.testId}
            onClick={() => {
              if (selected) return;
              setInstant(false);
              triggerHaptic(12);
              onChange(item.value);
            }}
            className={cn(
              "relative z-1 inline-flex shrink-0 cursor-pointer items-center gap-2 font-medium transition-colors duration-150",
              orientation === "vertical"
                ? "justify-start rounded-[var(--ev-radius-md)]"
                : "justify-center rounded-full",
              SIZE_CLASSES[size],
              selected ? "text-[var(--ev-on-bg)]" : "text-[var(--ev-muted)]",
            )}
          >
            {item.icon ? <span className="inline-flex shrink-0">{item.icon}</span> : null}
            <span>{item.label}</span>
            {item.badge ? (
              <span className="ev-tabular rounded-full bg-[var(--ev-subtle-bg)] px-1.5 py-0.5 text-xs leading-none">
                {item.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
