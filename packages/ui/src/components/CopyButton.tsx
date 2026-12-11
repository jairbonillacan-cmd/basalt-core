import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Check, Copy, Share2 } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface CopyButtonProps {
  /** Texto exacto a copiar (CLABE SPEI, URL con ?rp=, UUID de boleto) */
  value: string;
  /** Etiqueta visible opcional; si se omite el botón es icon-only y usa ariaLabel */
  label?: string | undefined;
  /** Nombre accesible obligatorio cuando el botón es solo icono */
  ariaLabel?: string | undefined;
  copiedLabel?: string;
  failedLabel?: string;
  /** Si se pasa, intenta navigator.share() primero en dispositivos compatibles y cae a copiar */
  shareTitle?: string | undefined;
  variant?: "surface" | "ghost" | "primary" | "tonal";
  size?: "sm" | "md";
  haptic?: boolean;
  onCopySuccess?: (value: string) => void;
  className?: string;
}

// Rastrea el último mensaje anunciado para evitar que VoiceOver omita repeticiones idénticas (MWG copy-button)
let lastAnnouncedCopyStatus = "";

function legacyCopyFallback(text: string): boolean {
  if (typeof document === "undefined") return false;
  const previousFocus = document.activeElement as HTMLElement | null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  document.body.append(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

const VARIANT_STYLES = {
  primary: "bg-[var(--ev-primary)] text-[var(--ev-on-primary)]",
  surface:
    "bg-[var(--ev-surface)] text-[var(--ev-on-bg)] border-[var(--ev-outline-variant)]",
  tonal:
    "bg-[var(--ev-accent-bg)] text-[var(--ev-on-bg)] border-[var(--ev-accent-bd)]",
  ghost: "bg-transparent text-[var(--ev-on-bg)]",
} as const;

/**
 * Botón táctil de copia / compartir con swap de icono blur-masked (Emil + MWG copy-button).
 * Nunca se deshabilita durante el feedback y anuncia el estado en un role="status" hermano.
 */
export function CopyButton({
  value,
  label,
  ariaLabel,
  copiedLabel = "Copiado",
  failedLabel = "No se pudo copiar",
  shareTitle,
  variant = "surface",
  size = "sm",
  haptic = true,
  onCopySuccess,
  className,
}: CopyButtonProps) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [liveText, setLiveText] = useState("");
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const announce = useCallback(
    (next: "copied" | "failed") => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      setStatus(next);
      let msg = next === "copied" ? copiedLabel : failedLabel;
      if (msg === lastAnnouncedCopyStatus) msg += "\u00A0";
      lastAnnouncedCopyStatus = msg;
      setLiveText(msg);

      timerRef.current = window.setTimeout(() => {
        setStatus("idle");
        setLiveText("");
        timerRef.current = null;
      }, 2000);
    },
    [copiedLabel, failedLabel],
  );

  const handleClick = async () => {
    if (!value) return;
    if (haptic) triggerHaptic(12);

    if (
      shareTitle &&
      typeof navigator !== "undefined" &&
      typeof navigator.share === "function"
    ) {
      try {
        await navigator.share({ title: shareTitle, url: value });
        announce("copied");
        onCopySuccess?.(value);
        return;
      } catch (err) {
        // Si el usuario cancela el share sheet nativo, no mostrar error ni sobreescribir portapapeles
        if (err instanceof DOMException && err.name === "AbortError") return;
      }
    }

    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else if (!legacyCopyFallback(value)) {
        throw new Error("Clipboard unavailable");
      }
      announce("copied");
      onCopySuccess?.(value);
    } catch {
      if (legacyCopyFallback(value)) {
        announce("copied");
        onCopySuccess?.(value);
      } else {
        announce("failed");
      }
    }
  };

  const isIconOnly = !label;
  const idleIcon = shareTitle ? (
    <Share2 className="size-4" aria-hidden="true" />
  ) : (
    <Copy className="size-4" aria-hidden="true" />
  );

  return (
    <span className={cn("relative inline-flex items-center gap-1.5", className)}>
      <button
        type="button"
        onClick={() => void handleClick()}
        data-variant={variant}
        data-copied={status === "copied" ? "" : undefined}
        data-failed={status === "failed" ? "" : undefined}
        aria-label={isIconOnly ? (ariaLabel ?? "Copiar al portapapeles") : undefined}
        className={cn(
          "ev-btn rounded-full",
          VARIANT_STYLES[variant],
          isIconOnly
            ? size === "sm"
              ? "min-h-11 min-w-11 px-0 text-[0.8125rem] sm:min-h-9 sm:min-w-9"
              : "min-h-11 min-w-11 px-0 text-sm"
            : size === "sm"
              ? "min-h-11 px-3.5 py-1.5 text-[0.8125rem] sm:min-h-9"
              : "min-h-11 px-4 py-2 text-sm",
        )}
      >
        <span className="inline-grid place-items-center" aria-hidden="true">
          <span className="ev-copy-icon" data-visible={status === "idle" ? "true" : "false"}>
            {idleIcon}
          </span>
          <span
            className="ev-copy-icon text-[var(--ev-success)]"
            data-visible={status === "copied" ? "true" : "false"}
          >
            <Check className="size-4" />
          </span>
          <span
            className="ev-copy-icon text-[var(--ev-danger)]"
            data-visible={status === "failed" ? "true" : "false"}
          >
            <AlertCircle className="size-4" />
          </span>
        </span>
        {label ? (
          <span>
            {status === "copied" ? copiedLabel : status === "failed" ? failedLabel : label}
          </span>
        ) : null}
      </button>

      {/* Región viva hermana fuera del botón (MWG: hijos de <button> son presentacionales) */}
      <span
        role="status"
        className={cn(
          isIconOnly
            ? "pointer-events-none rounded-full bg-[var(--ev-inverted-bg)] px-2.5 py-1 text-xs font-medium text-[var(--ev-inverted-fg)] transition-opacity duration-150"
            : "ev-sr-only",
          isIconOnly && (liveText ? "opacity-100" : "opacity-0"),
        )}
      >
        {liveText}
      </span>
    </span>
  );
}
