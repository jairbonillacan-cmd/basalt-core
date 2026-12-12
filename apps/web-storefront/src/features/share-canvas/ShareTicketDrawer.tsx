/**
 * F1-008 — Drawer/Modal lazy-loaded para generar y descargar tarjetas compartibles Canvas 2D:
 * - `Tarjeta cuadrada (1080×1080)` (`ticket-share.ts`)
 * - `Story vertical (1080×1920)` (`story-share.ts`)
 *
 * Garantías:
 * - Cargado estrictamente bajo demanda con `React.lazy` desde `TicketsWalletView.tsx`
 *   (0 bytes descargados en `/tickets` hasta que el usuario pulsa "Compartir").
 * - JAMÁS recibe ni renderiza `qrPayload`, `qrNonce` ni firma `Ed25519`.
 * - Limpia cada `URL.createObjectURL` mediante `URL.revokeObjectURL` al cambiar formato o cerrar.
 * - Cumple Modern Web Guidance (`<dialog>` nativo, live region activa dentro del diálogo, WCAG 2.2 AA).
 */

import { Button, Dialog, Skeleton } from "@eventos/ui";
import { Download, Share2, ShieldCheck, Smartphone, Square } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  maskOrderCode,
  type GeneratedShareImage,
  type ShareFormat,
  type ShareTicketInput,
} from "./brand-draw";
import { STORY_SHARE_HEIGHT, STORY_SHARE_WIDTH, generateStorySharePng } from "./story-share";
import { TICKET_SHARE_HEIGHT, TICKET_SHARE_WIDTH, generateTicketSharePng } from "./ticket-share";

export interface ShareTicketDrawerProps {
  readonly open: boolean;
  readonly ticket: ShareTicketInput;
  readonly originEl?: HTMLElement | null | undefined;
  readonly onClose: () => void;
}

interface PreviewState {
  readonly image: GeneratedShareImage;
  readonly objectUrl: string;
}

const FORMAT_OPTIONS: ReadonlyArray<{
  readonly value: ShareFormat;
  readonly label: string;
  readonly dimensions: string;
  readonly testId: string;
}> = [
  {
    value: "ticket",
    label: "Tarjeta cuadrada",
    dimensions: `${TICKET_SHARE_WIDTH}×${TICKET_SHARE_HEIGHT}`,
    testId: "share-format-ticket",
  },
  {
    value: "story",
    label: "Story vertical",
    dimensions: `${STORY_SHARE_WIDTH}×${STORY_SHARE_HEIGHT}`,
    testId: "share-format-story",
  },
];

function supportsNavigatorShare(): boolean {
  if (typeof navigator === "undefined") return false;
  return typeof Reflect.get(navigator, "share") === "function";
}

export default function ShareTicketDrawer({
  open,
  ticket,
  originEl = null,
  onClose,
}: ShareTicketDrawerProps) {
  const [format, setFormat] = useState<ShareFormat>("ticket");
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [generating, setGenerating] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [canNativeShare, setCanNativeShare] = useState(false);
  const [isMobileSheet, setIsMobileSheet] = useState(false);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");

  const objectUrlRef = useRef<string | null>(null);
  const tabRefs = useRef<Map<ShareFormat, HTMLButtonElement>>(new Map());
  const baseId = useId();
  const panelId = `${baseId}-panel`;

  const revokeCurrentUrl = useCallback(() => {
    const current = objectUrlRef.current;
    objectUrlRef.current = null;
    if (current) {
      URL.revokeObjectURL(current);
    }
  }, []);

  useEffect(() => {
    setCanNativeShare(supportsNavigatorShare());
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => setIsMobileSheet(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // Limpieza definitiva de Object URL al cerrar o desmontar
  useEffect(() => {
    if (!open) {
      revokeCurrentUrl();
      setPreview(null);
    }
    return () => {
      revokeCurrentUrl();
    };
  }, [open, revokeCurrentUrl]);

  // Generar PNG en Canvas 2D al abrir o alternar entre Tarjeta (1080×1080) y Story (1080×1920)
  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    setGenerating(true);
    setErrorMessage(null);

    const run = async () => {
      try {
        const image =
          format === "ticket"
            ? await generateTicketSharePng(ticket)
            : await generateStorySharePng(ticket);

        if (cancelled) return;

        const nextUrl = URL.createObjectURL(image.blob);
        revokeCurrentUrl();
        objectUrlRef.current = nextUrl;

        setPreview({ image, objectUrl: nextUrl });
        setGenerating(false);
        setStatusAnnouncement(
          `Imagen ${image.width} por ${image.height} lista en ${Math.round(image.renderMs)} milisegundos.`,
        );
      } catch {
        if (cancelled) return;
        setGenerating(false);
        setErrorMessage("No fue posible generar la imagen PNG en este navegador.");
      }
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [format, open, revokeCurrentUrl, ticket]);

  const handleClose = useCallback(() => {
    revokeCurrentUrl();
    onClose();
  }, [onClose, revokeCurrentUrl]);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const idx = FORMAT_OPTIONS.findIndex((item) => item.value === format);
    if (idx === -1) return;

    let nextIdx: number | null = null;
    if (event.key === "ArrowRight") nextIdx = (idx + 1) % FORMAT_OPTIONS.length;
    if (event.key === "ArrowLeft") nextIdx = (idx - 1 + FORMAT_OPTIONS.length) % FORMAT_OPTIONS.length;
    if (event.key === "Home") nextIdx = 0;
    if (event.key === "End") nextIdx = FORMAT_OPTIONS.length - 1;

    if (nextIdx === null) return;
    const nextItem = FORMAT_OPTIONS[nextIdx];
    if (!nextItem) return;

    event.preventDefault();
    setFormat(nextItem.value);
    tabRefs.current.get(nextItem.value)?.focus();
  };

  const handleDownloadPng = () => {
    if (!preview) return;
    const anchor = document.createElement("a");
    anchor.href = preview.objectUrl;
    anchor.download = preview.image.filename;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setStatusAnnouncement(`Descargando ${preview.image.filename}.`);
  };

  const handleNativeShare = async () => {
    if (!preview || !supportsNavigatorShare()) return;
    const file = new File([preview.image.blob], preview.image.filename, {
      type: "image/png",
    });
    const shareUrl =
      typeof window !== "undefined"
        ? `${window.location.origin}/e/${ticket.eventSlug}`
        : `https://eventos.now/e/${ticket.eventSlug}`;

    const sharePayload: ShareData = {
      title: `${ticket.eventTitle} · eventos.now`,
      text: `Nos vemos en ${ticket.eventTitle} (${ticket.dateLabel})`,
      url: shareUrl,
    };

    try {
      const canShareFn: unknown = Reflect.get(navigator, "canShare");
      const canAttachFiles =
        typeof canShareFn === "function" &&
        Boolean((canShareFn as (data: ShareData) => boolean).call(navigator, { files: [file] }));

      if (canAttachFiles) {
        await navigator.share({ ...sharePayload, files: [file] });
      } else {
        await navigator.share(sharePayload);
      }
      setStatusAnnouncement("Compartido correctamente.");
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return;
      }
      setStatusAnnouncement("No se pudo abrir el menú nativo para compartir.");
    }
  };

  const maskedOrder = maskOrderCode(ticket.orderCode);
  const activeTabId = `${baseId}-tab-${format}`;
  const isStory = format === "story";

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      placement={isMobileSheet ? "sheet" : "end"}
      animation={isMobileSheet ? "sheet-slide" : "flow-in-blur"}
      originEl={originEl}
      {...(isMobileSheet ? { snapPoints: ["half", "full"] as const, initialSnap: "full" as const } : {})}
      title="Compartir entrada / Story"
      description={`${ticket.eventTitle} · Orden ${maskedOrder}`}
      closeLabel="Cerrar panel para compartir entrada"
      footer={
        <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2">
          <Button
            variant="surface"
            size="md"
            shape="pill"
            onClick={handleClose}
          >
            Cerrar
          </Button>

          {canNativeShare ? (
            <Button
              variant="surface"
              size="md"
              shape="pill"
              depth="cap"
              disabled={!preview || generating}
              data-testid="share-native-btn"
              leftIcon={<Share2 className="size-4" aria-hidden="true" />}
              onClick={() => {
                void handleNativeShare();
              }}
            >
              Compartir
            </Button>
          ) : null}

          <Button
            variant="primary"
            size="md"
            shape="pill"
            depth="bright"
            motion="spring-pop"
            ripple
            haptic
            disabled={!preview || generating}
            data-testid="share-download-btn"
            data-download-filename={preview?.image.filename ?? ""}
            leftIcon={<Download className="size-4" aria-hidden="true" />}
            onClick={handleDownloadPng}
          >
            Descargar PNG
          </Button>
        </div>
      }
    >
      <div data-testid="share-ticket-drawer" className="min-w-0 space-y-4">
        {/* Región viva DENTRO del <dialog> nativo para no quedar en DOM inerte (MWG accessibility §8) */}
        <span role="status" aria-live="polite" className="ev-sr-only">
          {statusAnnouncement}
        </span>

        {/* Selector de formato accesible con navegación por teclado */}
        <div
          role="tablist"
          aria-label="Formato de imagen compartible"
          onKeyDown={handleTabKeyDown}
          className="grid min-w-0 grid-cols-2 gap-1.5 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-1"
        >
          {FORMAT_OPTIONS.map((option) => {
            const selected = option.value === format;
            const tabId = `${baseId}-tab-${option.value}`;
            return (
              <button
                key={option.value}
                id={tabId}
                ref={(node) => {
                  if (node) tabRefs.current.set(option.value, node);
                  else tabRefs.current.delete(option.value);
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                data-testid={option.testId}
                onClick={() => setFormat(option.value)}
                className={
                  selected
                    ? "flex min-h-11 min-w-0 cursor-pointer flex-col items-center justify-center rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-3 py-2 text-center text-[var(--ev-on-bg)] shadow-[var(--ev-shadow-xs)] select-none"
                    : "flex min-h-11 min-w-0 cursor-pointer flex-col items-center justify-center rounded-[var(--ev-radius-md)] border border-transparent bg-transparent px-3 py-2 text-center text-[var(--ev-secondary)] select-none"
                }
              >
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                  {option.value === "ticket" ? (
                    <Square className="size-3.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <Smartphone className="size-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span>{option.label}</span>
                </span>
                <span className="ev-tabular mt-0.5 text-[0.75rem] font-medium">
                  {option.dimensions}
                </span>
              </button>
            );
          })}
        </div>

        {/* Vista previa con relación de aspecto fija (CLS = 0.00) */}
        <div
          id={panelId}
          role="tabpanel"
          aria-labelledby={activeTabId}
          className="min-w-0 space-y-3"
        >
          <figure className="m-0 flex min-w-0 flex-col items-center gap-3 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-4">
            <div
              className={
                isStory
                  ? "relative flex aspect-[9/16] h-[min(46dvh,22rem)] max-w-full items-center justify-center overflow-hidden rounded-[var(--ev-radius-md)] bg-[#000000]"
                  : "relative flex aspect-square w-full max-w-[18.5rem] items-center justify-center overflow-hidden rounded-[var(--ev-radius-md)] bg-[#000000]"
              }
            >
              {preview && !generating ? (
                <img
                  src={preview.objectUrl}
                  alt={`Vista previa ${isStory ? "Story vertical 1080 por 1920" : "Tarjeta cuadrada 1080 por 1080"} de ${ticket.eventTitle} en ${ticket.venue}, ${ticket.dateLabel}. Sin código QR privado.`}
                  width={preview.image.width}
                  height={preview.image.height}
                  data-testid="share-preview-img"
                  data-share-format={preview.image.format}
                  data-share-width={preview.image.width}
                  data-share-height={preview.image.height}
                  data-rendered-texts={preview.image.renderedTexts.join(" | ")}
                  className="block h-full w-full object-contain"
                />
              ) : (
                <div
                  aria-busy={generating}
                  role={errorMessage ? "alert" : undefined}
                  className="flex h-full w-full items-center justify-center p-4 text-center text-xs font-medium text-[#AEB6C7]"
                >
                  {errorMessage ?? (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-3">
                      <Skeleton variant="rect" className="h-full w-full bg-[#17171A]" />
                      <span className="ev-sr-only">Renderizando PNG local…</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            <figcaption className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2 text-xs text-[var(--ev-secondary)]">
              <span>Sin código QR privado</span>
              <span
                data-testid="share-render-ms"
                data-render-ms={preview ? String(preview.image.renderMs) : ""}
                className="ev-tabular font-medium text-[var(--ev-on-bg)]"
              >
                {preview
                  ? `PNG ${preview.image.width}×${preview.image.height} · ${Math.max(1, Math.round(preview.image.renderMs))} ms`
                  : "Generando PNG…"}
              </span>
            </figcaption>
          </figure>

          {/* Aviso de privacidad anti-clonación */}
          <div className="flex min-w-0 items-start gap-2.5 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3 text-xs leading-relaxed text-[var(--ev-secondary)]">
            <ShieldCheck
              className="mt-0.5 size-4 shrink-0 text-[var(--ev-success)]"
              aria-hidden="true"
            />
            <p className="m-0 min-w-0">
              <strong className="font-semibold text-[var(--ev-on-bg)]">
                Seguro para compartir:
              </strong>{" "}
              esta imagen omite tu código QR privado y solo muestra datos públicos del show y la
              orden parcial{" "}
              <span className="ev-tabular font-semibold text-[var(--ev-on-bg)]">{maskedOrder}</span>.
            </p>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
