import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { cn } from "../utils/cn";

export interface SlotTextProps {
  text: string;
  direction?: "up" | "down";
  /** Base animation duration per character in ms (default 220ms) */
  durationMs?: number;
  /** Base stagger between changed characters in ms (default 22ms) */
  staggerMs?: number;
  /** Subtle organic tilt in degrees, clamped <= 4deg */
  maxTiltDeg?: number;
  /** Applies Geist Mono tabular-nums for zero-jitter prices & counters */
  tabular?: boolean;
  className?: string;
}

function splitGraphemes(input: string): string[] {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const segmenter = new Intl.Segmenter("es", { granularity: "grapheme" });
    return Array.from(segmenter.segment(input), (seg) => seg.segment);
  }
  return Array.from(input);
}

/** Deterministic sine hash per index so neighboring glyphs feel organic, not robotic */
function charVariance(index: number, seed: number): number {
  const x = Math.sin((index + 1) * 12.9898 + seed * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

interface SlotCellState {
  index: number;
  current: string;
  previous: string | null;
  revision: number;
}

export function SlotText({
  text,
  direction = "up",
  durationMs = 220,
  staggerMs = 22,
  maxTiltDeg = 3.5,
  tabular = false,
  className,
}: SlotTextProps) {
  const nextChars = useMemo(() => splitGraphemes(text), [text]);
  const prevTextRef = useRef<string>(text);
  const revisionRef = useRef<number>(0);

  const [cells, setCells] = useState<SlotCellState[]>(() =>
    nextChars.map((ch, index) => ({ index, current: ch, previous: null, revision: 0 })),
  );

  useEffect(() => {
    if (prevTextRef.current === text) return;
    const prevChars = splitGraphemes(prevTextRef.current);
    prevTextRef.current = text;
    revisionRef.current += 1;
    const nextRev = revisionRef.current;

    const maxLen = Math.max(prevChars.length, nextChars.length);
    const updated: SlotCellState[] = [];
    for (let i = 0; i < maxLen; i += 1) {
      const nextCh = nextChars[i] ?? "";
      const prevCh = prevChars[i] ?? "";
      if (nextCh === "" && prevCh === "") continue;
      if (nextCh === prevCh) {
        updated.push({ index: i, current: nextCh, previous: null, revision: 0 });
      } else {
        updated.push({ index: i, current: nextCh, previous: prevCh, revision: nextRev });
      }
    }
    setCells(updated);

    const cleanupTimer = window.setTimeout(() => {
      setCells(nextChars.map((ch, index) => ({ index, current: ch, previous: null, revision: 0 })));
    }, durationMs + staggerMs * Math.min(maxLen, 14) + 120);

    return () => window.clearTimeout(cleanupTimer);
  }, [durationMs, nextChars, staggerMs, text]);

  // Agrupa celdas por palabras para permitir wrap natural solo en espacios (nunca cortar palabras)
  const groups = useMemo(() => {
    const result: Array<{ isSpace: boolean; items: SlotCellState[] }> = [];
    let currentWord: SlotCellState[] = [];

    for (const cell of cells) {
      if (cell.current === " " && (cell.previous === null || cell.previous === " ")) {
        if (currentWord.length > 0) {
          result.push({ isSpace: false, items: currentWord });
          currentWord = [];
        }
        result.push({ isSpace: true, items: [cell] });
      } else {
        currentWord.push(cell);
      }
    }
    if (currentWord.length > 0) {
      result.push({ isSpace: false, items: currentWord });
    }
    return result;
  }, [cells]);

  const clampedTilt = Math.min(Math.max(maxTiltDeg, 0), 4);

  const renderCell = (cell: SlotCellState) => {
    const isChanged = cell.previous !== null;
    const variance = charVariance(cell.index, cell.revision);
    const charDur = Math.round(durationMs * (0.88 + variance * 0.28));
    const charDelay = Math.min(cell.index, 14) * staggerMs + Math.round(variance * 18);
    const tilt = ((variance - 0.5) * 2 * clampedTilt).toFixed(2);

    const cellStyle = {
      "--ev-slot-dur": `${charDur}ms`,
      "--ev-slot-delay": `${charDelay}ms`,
      "--ev-slot-tilt": `${tilt}deg`,
    } as CSSProperties;

    return (
      <span key={cell.index} className="ev-slot-cell" style={cellStyle}>
        <span className="ev-slot-sizer">{cell.current || "\u00A0"}</span>
        {isChanged && cell.previous ? (
          <span
            key={`exit-${cell.revision}-${cell.index}`}
            className={cn(
              "ev-slot-face",
              direction === "up" ? "ev-slot-exit-up" : "ev-slot-exit-down",
            )}
          >
            {cell.previous}
          </span>
        ) : null}
        <span
          key={`enter-${cell.revision}-${cell.index}`}
          className={cn(
            "ev-slot-face",
            isChanged && (direction === "up" ? "ev-slot-enter-up" : "ev-slot-enter-down"),
          )}
        >
          {cell.current}
        </span>
      </span>
    );
  };

  return (
    <span className={cn("ev-slot-root", tabular && "ev-tabular", className)}>
      <span className="ev-sr-only">{text}</span>
      {groups.map((group, groupIndex) =>
        group.isSpace ? (
          <span key={`sp-${groupIndex}`} aria-hidden="true">
            {group.items.map(renderCell)}
          </span>
        ) : (
          <span key={`w-${groupIndex}`} aria-hidden="true" className="ev-slot-word">
            {group.items.map(renderCell)}
          </span>
        ),
      )}
    </span>
  );
}
