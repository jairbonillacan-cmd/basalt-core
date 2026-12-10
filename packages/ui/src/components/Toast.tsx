import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { AlertCircle, CheckCircle2, Info, TriangleAlert, X } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export type ToastTone = "neutral" | "success" | "warning" | "danger";

export interface ToastInput {
  title: string;
  description?: string | undefined;
  tone?: ToastTone;
  durationMs?: number;
  action?: {
    label: string;
    onClick: () => void;
  };
}

interface ToastRecord extends ToastInput {
  id: number;
  tone: ToastTone;
  durationMs: number;
  leaving: boolean;
}

type ToastListener = (toasts: ReadonlyArray<ToastRecord>) => void;

type AriaNotifyDoc = Document & {
  ariaNotify?: (message: string, options?: { priority?: "normal" | "high" }) => void;
};

let nextToastId = 0;
let toastStore: ToastRecord[] = [];
const queuedWhileModal: ToastInput[] = [];
const listeners = new Set<ToastListener>();

function hasOpenModalDialog(): boolean {
  if (typeof document === "undefined") return false;
  try {
    return Boolean(document.querySelector("dialog:modal"));
  } catch {
    return false;
  }
}

function emit(): void {
  const snapshot = [...toastStore];
  for (const listener of listeners) {
    listener(snapshot);
  }
}

export function dismissToast(id: number): void {
  const exists = toastStore.some((item) => item.id === id && !item.leaving);
  if (!exists) return;

  toastStore = toastStore.map((item) => (item.id === id ? { ...item, leaving: true } : item));
  emit();

  window.setTimeout(() => {
    toastStore = toastStore.filter((item) => item.id !== id);
    emit();
  }, 200);
}

export function clearToasts(): void {
  toastStore = [];
  queuedWhileModal.length = 0;
  emit();
}

/**
 * API imperativa inspirada en Sonner + devand-ui (`comp.toast-host`):
 * encola toasts si hay un `<dialog>` modal abierto (MWG persistent-toast-notifications)
 * y los drena automáticamente al cerrar el modal.
 */
export function toast(input: ToastInput): number {
  if (hasOpenModalDialog()) {
    queuedWhileModal.push(input);
    return 0;
  }
  nextToastId += 1;
  const id = nextToastId;
  const record: ToastRecord = {
    ...input,
    id,
    tone: input.tone ?? "neutral",
    durationMs: input.durationMs ?? 4500,
    leaving: false,
  };

  toastStore = [record, ...toastStore].slice(0, 4);
  emit();
  triggerHaptic(12);

  // Usa ariaNotify() nativo (Baseline 2026) cuando existe; si no, la live region en <Toaster /> anuncia
  if (typeof document !== "undefined") {
    const doc = document as AriaNotifyDoc;
    if (typeof doc.ariaNotify === "function") {
      const text = [
        record.title,
        record.description,
        record.action ? "Acción disponible." : null,
      ]
        .filter(Boolean)
        .join(". ");
      doc.ariaNotify(text, { priority: record.tone === "danger" ? "high" : "normal" });
    }
  }

  return id;
}

const TONE_ICON = {
  neutral: Info,
  success: CheckCircle2,
  warning: TriangleAlert,
  danger: AlertCircle,
} as const;

const TONE_COLOR: Record<ToastTone, string> = {
  neutral: "text-[var(--ev-accent)]",
  success: "text-[var(--ev-success)]",
  warning: "text-[var(--ev-warning)]",
  danger: "text-[var(--ev-danger)]",
};

interface ToastCardProps {
  item: ToastRecord;
  paused: boolean;
  onDismiss: (id: number) => void;
}

function ToastCard({ item, paused, onDismiss }: ToastCardProps) {
  const Icon = TONE_ICON[item.tone];
  const cardRef = useRef<HTMLDivElement | null>(null);
  const remainingRef = useRef(item.durationMs);
  const startedAtRef = useRef(0);
  const dragRef = useRef<{ pointerId: number | null; startX: number; startTime: number; dx: number }>({
    pointerId: null,
    startX: 0,
    startTime: 0,
    dx: 0,
  });

  useEffect(() => {
    if (item.leaving || item.durationMs <= 0 || paused) return;
    startedAtRef.current = performance.now();
    const timer = window.setTimeout(() => {
      onDismiss(item.id);
    }, Math.max(remainingRef.current, 120));

    return () => {
      window.clearTimeout(timer);
      const elapsed = performance.now() - startedAtRef.current;
      remainingRef.current = Math.max(remainingRef.current - elapsed, 400);
    };
  }, [item.durationMs, item.id, item.leaving, onDismiss, paused]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement | null)?.closest("button")) return;
    if (dragRef.current.pointerId !== null) return;
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startTime: performance.now(), dx: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== e.pointerId || !cardRef.current) return;
    const raw = e.clientX - dragRef.current.startX;
    // Rubber-band táctil hacia la izquierda, deslizamiento libre hacia la derecha (devand-ui)
    const dx = raw < 0 ? -Math.sqrt(-raw) * 2.4 : raw;
    dragRef.current.dx = dx;
    cardRef.current.style.transform = `translate3d(${dx.toFixed(1)}px, 0, 0)`;
    cardRef.current.style.opacity = String(Math.max(0.25, 1 - Math.max(0, dx) / 200));
  };

  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== e.pointerId || !cardRef.current) return;
    const elapsed = Math.max(performance.now() - dragRef.current.startTime, 1);
    const dx = dragRef.current.dx;
    const velocity = dx > 0 ? dx / elapsed : 0;
    dragRef.current.pointerId = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (dx >= 88 || (dx > 16 && velocity >= 0.11)) {
      onDismiss(item.id);
    } else {
      cardRef.current.style.transform = "";
      cardRef.current.style.opacity = "";
    }
  };

  return (
    <div
      ref={cardRef}
      data-leaving={item.leaving ? "true" : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      className="ev-toast-item touch-pan-y"
    >
      <Icon className={cn("mt-0.5 size-4.5 shrink-0", TONE_COLOR[item.tone])} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="m-0 text-sm leading-snug font-semibold text-[var(--ev-on-bg)]">
          {item.title}
        </p>
        {item.description ? (
          <p className="mt-0.5 mb-0 text-[0.8125rem] leading-snug text-[var(--ev-muted)]">
            {item.description}
          </p>
        ) : null}
        {item.action ? (
          <button
            type="button"
            onClick={() => {
              item.action?.onClick();
              onDismiss(item.id);
            }}
            className="ev-btn mt-2 min-h-8 rounded-full bg-[var(--ev-surface)] px-3 py-1 text-xs font-semibold text-[var(--ev-on-bg)]"
          >
            {item.action.label}
          </button>
        ) : null}
      </div>
      <button
        type="button"
        aria-label="Cerrar notificación"
        onClick={() => onDismiss(item.id)}
        className="ev-btn size-8 min-h-8 shrink-0 rounded-full bg-transparent p-0 text-[var(--ev-muted)] hover:bg-[var(--ev-surface)] hover:text-[var(--ev-on-bg)]"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * Contenedor Top-Layer (`popover="manual"`) que pausa temporizadores al hacer hover, foco o cambiar de pestaña.
 */
export function Toaster({ label = "Notificaciones" }: { label?: string }) {
  const [items, setItems] = useState<ReadonlyArray<ToastRecord>>(() => [...toastStore]);
  const [hoveredOrFocused, setHoveredOrFocused] = useState(false);
  const [tabHidden, setTabHidden] = useState(false);
  const [supportsAriaNotify, setSupportsAriaNotify] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSupportsAriaNotify("ariaNotify" in document);
  }, []);

  useEffect(() => {
    const listener: ToastListener = (next) => setItems(next);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    document.addEventListener(
      "visibilitychange",
      () => setTabHidden(document.visibilityState === "hidden"),
      { signal },
    );
    // Drena toasts encolados al cerrar cualquier <dialog> modal (MWG)
    document.addEventListener(
      "close",
      (event) => {
        if (event.target instanceof HTMLDialogElement && queuedWhileModal.length > 0 && !hasOpenModalDialog()) {
          const pending = queuedWhileModal.splice(0, queuedWhileModal.length);
          for (const item of pending) toast(item);
        }
      },
      { capture: true, signal },
    );
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const el = popoverRef.current;
    if (!el || typeof el.showPopover !== "function") return;
    try {
      if (items.length > 0 && !el.matches(":popover-open")) {
        el.showPopover();
      } else if (items.length === 0 && el.matches(":popover-open")) {
        el.hidePopover();
      }
    } catch {
      // Ignore in environments without native Popover API (e.g. jsdom)
    }
  }, [items.length]);

  const handleDismiss = useCallback((id: number) => dismissToast(id), []);
  const latest = items[0];
  const paused = hoveredOrFocused || tabHidden;

  return (
    <>
      {/* Fallback live region persistente solo para navegadores sin ariaNotify() */}
      {!supportsAriaNotify ? (
        <div className="ev-sr-only" aria-live="polite" aria-atomic="true">
          {latest && !latest.leaving
            ? [latest.title, latest.description].filter(Boolean).join(". ")
            : ""}
        </div>
      ) : null}

      <div
        ref={popoverRef}
        popover="manual"
        role="region"
        aria-label={label}
        onMouseEnter={() => setHoveredOrFocused(true)}
        onMouseLeave={() => setHoveredOrFocused(false)}
        onFocusCapture={() => setHoveredOrFocused(true)}
        onBlurCapture={() => setHoveredOrFocused(false)}
        className="ev-toaster"
      >
        <div className="flex flex-col gap-2.5">
          {items.map((item) => (
            <ToastCard key={item.id} item={item} paused={paused} onDismiss={handleDismiss} />
          ))}
        </div>
      </div>
    </>
  );
}
