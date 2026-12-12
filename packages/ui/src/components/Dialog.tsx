import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";
import {
  runModalCloseAnimation,
  runModalOpenAnimation,
  type ModalAnimationVariant,
} from "../utils/motion";

export type SheetSnapPoint = "half" | "full";

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  placement?: "center" | "sheet" | "end";
  variant?: "default" | "inverted" | "danger";
  /** Física de entrada/salida devand-ui (consciente de `originEl` cuando se provee) */
  animation?: ModalAnimationVariant;
  /** Elemento origen para `radial-origin`, `flip-morph` o `liquid-goo` */
  originEl?: HTMLElement | null;
  /** Snap points opcionales para `placement="sheet"` (ej. `["half", "full"]`) */
  snapPoints?: readonly SheetSnapPoint[];
  initialSnap?: SheetSnapPoint;
  lightDismiss?: boolean;
  /** Bloquea cierre accidental por backdrop/Esc (ej. formulario con cambios sin guardar) */
  preventClose?: boolean;
  closeLabel?: string;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}

let cachedSupportsTopLayerExit: boolean | null = null;

function supportsTopLayerExit(): boolean {
  if (cachedSupportsTopLayerExit !== null) return cachedSupportsTopLayerExit;
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    !document.body ||
    !window.CSS?.supports?.("overlay", "auto") ||
    !window.CSS?.supports?.("transition-behavior", "allow-discrete")
  ) {
    cachedSupportsTopLayerExit = false;
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  void window.getComputedStyle(probe).display;
  probe.style.display = "none";
  cachedSupportsTopLayerExit = window.getComputedStyle(probe).display === "block";
  probe.remove();
  return cachedSupportsTopLayerExit;
}

export function Dialog({
  open,
  onClose,
  title,
  description,
  placement = "center",
  variant = "default",
  animation,
  originEl = null,
  snapPoints,
  initialSnap = "half",
  lightDismiss = true,
  preventClose = false,
  closeLabel = "Cerrar diálogo",
  footer,
  children,
  className,
}: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closingRef = useRef(false);
  const openCleanupRef = useRef<(() => void) | null>(null);
  const titleId = useId();
  const descId = useId();

  const hasSnaps = Boolean(placement === "sheet" && snapPoints && snapPoints.length > 1);
  const [snap, setSnap] = useState<SheetSnapPoint>(initialSnap);

  const resolvedAnim: ModalAnimationVariant =
    animation ?? (placement === "sheet" ? "sheet-slide" : originEl ? "flip-morph" : "fade-scale");
  const resolvedVariant =
    variant === "default" && resolvedAnim === "danger-pop" ? "danger" : variant;

  const dragRef = useRef<{
    pointerId: number | null;
    startAxis: number;
    startTime: number;
    delta: number;
  }>({ pointerId: null, startAxis: 0, startTime: 0, delta: 0 });

  const closeDialogSmoothly = useCallback(async () => {
    const dialog = dialogRef.current;
    if (!dialog || !dialog.open || closingRef.current) return;
    closingRef.current = true;
    openCleanupRef.current?.();
    openCleanupRef.current = null;

    try {
      const customAnim =
        resolvedAnim !== "fade-scale" &&
        resolvedAnim !== "spring-pop" &&
        resolvedAnim !== "instant-kbd";

      if (customAnim) {
        await runModalCloseAnimation(dialog, surfaceRef.current, {
          animation: resolvedAnim,
          originEl,
        });
      } else if (!supportsTopLayerExit() && resolvedAnim !== "instant-kbd") {
        dialog.setAttribute("data-closing", "");
        const anims =
          typeof dialog.getAnimations === "function" ? dialog.getAnimations({ subtree: true }) : [];
        if (anims.length > 0) {
          await Promise.race([
            Promise.allSettled(anims.map((a) => a.finished)),
            new Promise((resolve) => window.setTimeout(resolve, 420)),
          ]);
        }
        dialog.removeAttribute("data-closing");
      }
      if (dialog.open) dialog.close();
    } finally {
      closingRef.current = false;
    }
  }, [originEl, resolvedAnim]);

  const requestClose = useCallback(() => {
    if (preventClose) return;
    const dialog = dialogRef.current;
    if (!dialog) {
      onClose();
      return;
    }
    dialog.style.transform = "";
    dialog.removeAttribute("data-dragging");
    void closeDialogSmoothly().then(() => {
      onClose();
    });
  }, [closeDialogSmoothly, onClose, preventClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      closingRef.current = false;
      previousFocusRef.current =
        originEl instanceof HTMLElement && originEl.isConnected
          ? originEl
          : document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      setSnap(initialSnap);
      dialog.removeAttribute("data-closing");
      dialog.style.transform = "";
      if (!dialog.open) {
        dialog.showModal();
      }
      openCleanupRef.current?.();
      openCleanupRef.current = runModalOpenAnimation(dialog, surfaceRef.current, {
        animation: resolvedAnim,
        originEl,
      });
    } else if (dialog.open) {
      void closeDialogSmoothly();
    }

    return () => {
      openCleanupRef.current?.();
      openCleanupRef.current = null;
    };
  }, [closeDialogSmoothly, initialSnap, open, originEl, resolvedAnim]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const controller = new AbortController();
    const { signal } = controller;

    dialog.addEventListener(
      "cancel",
      (event) => {
        event.preventDefault();
        if (!preventClose) requestClose();
      },
      { signal },
    );

    dialog.addEventListener(
      "close",
      () => {
        openCleanupRef.current?.();
        openCleanupRef.current = null;
        dialog.returnValue = "";
        dialog.style.transform = "";
        dialog.removeAttribute("data-dragging");
        const restoreEl = previousFocusRef.current;
        previousFocusRef.current = null;
        if (open) onClose();
        if (restoreEl && restoreEl.isConnected) {
          window.requestAnimationFrame(() => {
            if (
              restoreEl.isConnected &&
              (document.activeElement === document.body || document.activeElement === null)
            ) {
              restoreEl.focus();
            }
          });
        }
      },
      { signal },
    );

    const needsFallback =
      lightDismiss && !preventClose && !("closedBy" in HTMLDialogElement.prototype);
    if (needsFallback) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      dialog.addEventListener("pointerdown", (e) => { pressedOutside = isOutside(e); }, { signal });
      dialog.addEventListener(
        "pointerup",
        (e) => {
          if (pressedOutside && isOutside(e)) requestClose();
          pressedOutside = false;
        },
        { signal },
      );
    }

    return () => controller.abort();
  }, [lightDismiss, onClose, open, preventClose, requestClose]);

  const isSwipeable = placement === "sheet" || placement === "end";

  const handleDragStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isSwipeable || preventClose) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if (dragRef.current.pointerId !== null) return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;

    const dialog = dialogRef.current;
    if (!dialog) return;

    dragRef.current = {
      pointerId: event.pointerId,
      startAxis: placement === "end" ? event.clientX : event.clientY,
      startTime: performance.now(),
      delta: 0,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    dialog.setAttribute("data-dragging", "true");
  };

  const handleDragMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== event.pointerId) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const currentAxis = placement === "end" ? event.clientX : event.clientY;
    const rawDelta = currentAxis - dragRef.current.startAxis;
    dragRef.current.delta = rawDelta;
    const visualOffset = rawDelta >= 0 ? rawDelta : -Math.sqrt(Math.abs(rawDelta)) * 3.5;
    dialog.style.transform =
      placement === "end"
        ? `translate3d(${visualOffset.toFixed(1)}px, 0, 0)`
        : `translate3d(0, ${visualOffset.toFixed(1)}px, 0)`;
  };

  const handleDragEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== event.pointerId) return;
    const dialog = dialogRef.current;
    const elapsed = Math.max(performance.now() - dragRef.current.startTime, 1);
    const delta = dragRef.current.delta;
    const velocity = delta / elapsed;

    dragRef.current.pointerId = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    if (!dialog) return;
    dialog.removeAttribute("data-dragging");
    dialog.style.transform = "";

    // Snap points para sheet.bottom-snap
    if (hasSnaps && placement === "sheet") {
      if (snap === "half" && (delta <= -48 || velocity <= -0.18)) {
        triggerHaptic(10);
        setSnap("full");
        return;
      }
      if (snap === "full" && delta >= 64 && delta < 160 && velocity < 0.35) {
        triggerHaptic(10);
        setSnap("half");
        return;
      }
    }

    if (delta >= 96 || (delta > 24 && velocity >= 0.11)) {
      triggerHaptic(14);
      requestClose();
    }
  };

  const closedByProp = preventClose
    ? ({ closedby: "none" } as Record<string, string>)
    : lightDismiss
      ? ({ closedby: "any" } as Record<string, string>)
      : ({ closedby: "closerequest" } as Record<string, string>);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      data-placement={placement}
      data-variant={resolvedVariant}
      data-anim={resolvedAnim}
      data-snap={hasSnaps ? snap : undefined}
      className={cn("ev-dialog", className)}
      {...closedByProp}
    >
      <div
        ref={surfaceRef}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[inherit]"
      >
        <div
          onPointerDown={handleDragStart}
          onPointerMove={handleDragMove}
          onPointerUp={handleDragEnd}
          onPointerCancel={handleDragEnd}
          className={cn(
            "shrink-0 bg-[inherit]",
            placement === "sheet" && "cursor-grab touch-pan-x active:cursor-grabbing",
            placement === "end" &&
              "cursor-grab touch-pan-y border-b border-[var(--ev-outline-variant)] active:cursor-grabbing",
          )}
        >
          {placement === "sheet" ? (
            <div className="flex justify-center pt-1.5">
              {hasSnaps ? (
                <button
                  type="button"
                  onClick={() => {
                    triggerHaptic(10);
                    setSnap((prev) => (prev === "half" ? "full" : "half"));
                  }}
                  aria-label={snap === "half" ? "Expandir panel a pantalla completa" : "Contraer panel a mitad de pantalla"}
                  className="inline-flex min-h-11 min-w-16 cursor-pointer items-center justify-center border-0 bg-transparent px-4"
                >
                  <span className="h-1.5 w-11 rounded-full bg-[var(--ev-outline-strong)]" />
                </button>
              ) : (
                <span aria-hidden="true" className="my-2 h-1.5 w-11 rounded-full bg-[var(--ev-outline-strong)]" />
              )}
            </div>
          ) : null}

          <div className={cn("flex items-start justify-between gap-4 px-5 pb-3 sm:px-6", placement === "sheet" ? "pt-1" : "pt-5")}>
            <div className="min-w-0">
              <h2
                id={titleId}
                className={cn(
                  "m-0 text-xl leading-tight font-semibold tracking-[-0.025em]",
                  resolvedVariant === "danger" && "text-[var(--ev-danger)]",
                )}
              >
                {title}
              </h2>
              {description ? (
                <p
                  id={descId}
                  className={cn(
                    "mt-1 text-sm leading-snug",
                    resolvedVariant === "inverted" ? "opacity-75" : "text-[var(--ev-muted)]",
                  )}
                >
                  {description}
                </p>
              ) : null}
            </div>

            {!preventClose ? (
              <button
                type="button"
                onClick={requestClose}
                aria-label={closeLabel}
                className={cn(
                  "ev-btn size-11 shrink-0 rounded-full p-0 sm:size-10",
                  resolvedVariant === "inverted"
                    ? "bg-[oklch(1_0_0/0.12)] text-white"
                    : "bg-[var(--ev-surface)] text-[var(--ev-on-bg)]",
                )}
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="ev-scroll-thin min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-2.5 sm:px-6">
          {children}
        </div>

        {footer ? (
          <div
            className={cn(
              "shrink-0 flex flex-wrap items-center justify-end gap-2.5 border-t bg-[inherit] px-5 py-3.5 sm:px-6",
              resolvedVariant === "inverted"
                ? "border-[oklch(1_0_0/0.12)]"
                : "border-[var(--ev-outline-variant)]",
              (placement === "sheet" || placement === "end") &&
                "pb-[max(1.25rem,env(safe-area-inset-bottom))]",
            )}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </dialog>
  );
}
