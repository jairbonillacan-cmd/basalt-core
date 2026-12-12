import { useCallback, useEffect, useRef, useState } from "react";
import { X, ZoomIn, ZoomOut } from "lucide-react";
import { cn } from "../utils/cn";
import { runModalCloseAnimation, runModalOpenAnimation } from "../utils/motion";

export interface LightboxProps {
  open: boolean;
  onClose: () => void;
  src: string;
  alt: string;
  caption?: string | undefined;
  /** Elemento origen (p. ej. HeroFlyer) para morph FLIP fluido */
  originEl?: HTMLElement | null;
  closeLabel?: string;
}

/**
 * Lightbox fullscreen nativo (<dialog> Top Layer) con morph FLIP desde `originEl`,
 * zoom 1×/1.5×, light-dismiss `closedby="any"` y limpieza estricta en `useEffect`.
 */
export function Lightbox({
  open,
  onClose,
  src,
  alt,
  caption,
  originEl = null,
  closeLabel = "Cerrar imagen ampliada",
}: LightboxProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const closingRef = useRef(false);
  const [zoomed, setZoomed] = useState(false);

  const requestClose = useCallback(() => {
    const dialog = dialogRef.current;
    if (!dialog || !dialog.open || closingRef.current) {
      onClose();
      return;
    }
    closingRef.current = true;
    void runModalCloseAnimation(dialog, frameRef.current, {
      animation: originEl ? "flip-morph" : "fade-scale",
      originEl,
    })
      .finally(() => {
        if (dialog.open) dialog.close();
        closingRef.current = false;
        onClose();
        if (originEl && originEl.isConnected) {
          window.requestAnimationFrame(() => {
            if (originEl.isConnected && (document.activeElement === document.body || document.activeElement === null)) {
              originEl.focus();
            }
          });
        }
      });
  }, [onClose, originEl]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    let cleanupAnim: (() => void) | undefined;

    if (open) {
      closingRef.current = false;
      setZoomed(false);
      if (!dialog.open) dialog.showModal();
      cleanupAnim = runModalOpenAnimation(dialog, frameRef.current, {
        animation: originEl ? "flip-morph" : "fade-scale",
        originEl,
      });
    } else if (dialog.open && !closingRef.current) {
      dialog.close();
    }

    return () => cleanupAnim?.();
  }, [open, originEl]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const controller = new AbortController();
    const { signal } = controller;

    dialog.addEventListener(
      "cancel",
      (event) => {
        event.preventDefault();
        requestClose();
      },
      { signal },
    );
    dialog.addEventListener("close", () => { if (open && !closingRef.current) onClose(); }, { signal });
    dialog.addEventListener(
      "click",
      (event) => {
        if (event.target === dialog) requestClose();
      },
      { signal },
    );

    return () => controller.abort();
  }, [onClose, open, requestClose]);

  const closedByProp = { closedby: "any" } as Record<string, string>;

  return (
    <dialog
      ref={dialogRef}
      data-placement="lightbox"
      aria-label={alt}
      className="ev-dialog"
      {...closedByProp}
    >
      <div ref={frameRef} className="relative flex flex-col items-center gap-3">
        <div className="flex w-full items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => setZoomed((z) => !z)}
            aria-pressed={zoomed}
            aria-label={zoomed ? "Alejar imagen" : "Acercar imagen"}
            className="ev-btn size-11 rounded-full bg-[var(--ev-inverted-bg)] p-0 text-[var(--ev-inverted-fg)] backdrop-blur-xl"
          >
            {zoomed ? <ZoomOut className="size-4" aria-hidden="true" /> : <ZoomIn className="size-4" aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={requestClose}
            aria-label={closeLabel}
            className="ev-btn size-11 rounded-full bg-[var(--ev-inverted-bg)] p-0 text-[var(--ev-inverted-fg)] backdrop-blur-xl"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        <div className="ev-scroll-thin max-h-[78svh] w-[min(92vw,52rem)] overflow-auto rounded-[var(--ev-radius-lg)] border border-[oklch(1_0_0/0.14)] bg-black shadow-[var(--ev-shadow-lg)]">
          <img
            src={src}
            alt={alt}
            onClick={() => setZoomed((z) => !z)}
            className={cn(
              "block max-h-[78svh] w-full cursor-zoom-in rounded-[var(--ev-radius-lg)] object-contain transition-transform duration-200",
              zoomed && "origin-center scale-150 cursor-zoom-out",
            )}
          />
        </div>

        {caption ? (
          <p className="m-0 rounded-full bg-[var(--ev-inverted-bg)] px-4 py-1.5 text-[0.8125rem] text-[var(--ev-inverted-fg)] backdrop-blur-xl">
            {caption}
          </p>
        ) : null}
      </div>
    </dialog>
  );
}
