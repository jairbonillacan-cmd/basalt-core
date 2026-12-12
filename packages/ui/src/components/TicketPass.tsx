import { type ReactNode } from "react";
import { QrCode, ShieldCheck } from "lucide-react";
import { cn } from "../utils/cn";
import { useTiltGlare } from "../utils/tilt";
import { BrandCoreLogo } from "./BrandMark";
import { Chip } from "./Chip";
import { DateBadge } from "./DateBadge";
import { Divider } from "./Divider";
import { AmbientBackground } from "./FlowIn";

export type TicketPassStatus =
  | "valid"
  | "scanned"
  | "courtesy"
  | "vip-table"
  | "transferred"
  | "revoked";

export interface TicketPassProps {
  eventTitle: string;
  tierLabel: string;
  holderName: string;
  venue: string;
  month: string;
  day: string | number;
  seatLabel?: string | undefined;
  code: string;
  status?: TicketPassStatus;
  /** Subtítulo opcional del sello oficial (ej. "VALIDADO 22:41", "ZONA A · 6 PAX") */
  stampSublabel?: string | undefined;
  /** Habilita `anim.hover-tilt-glare` (3D sutil + reflejo solo en hover fino) */
  interactive?: boolean;
  /** Slot para renderizar el QR real Ed25519 */
  qrSlot?: ReactNode;
  /** Acción opcional al tocar el código QR (ej. abrir modo brillo en puerta) */
  onQrClick?: ((originEl: HTMLElement) => void) | undefined;
  qrActionLabel?: string | undefined;
  actions?: ReactNode;
  className?: string;
}

const STATUS_META: Record<
  TicketPassStatus,
  {
    chipLabel: string;
    tone: "live" | "neutral" | "warning" | "danger" | "accent";
    stamp?: string;
    defaultSub?: string;
    stampClass?: string;
    dimQr?: boolean;
  }
> = {
  valid: { chipLabel: "Activo", tone: "live" },
  scanned: {
    chipLabel: "Escaneado",
    tone: "live",
    stamp: "ESCANEADO",
    defaultSub: "VALIDADO 22:41",
    stampClass: "border-[var(--ev-success)] bg-[var(--ev-success-bg)] text-[var(--ev-success)]",
    dimQr: true,
  },
  courtesy: {
    chipLabel: "Cortesía",
    tone: "warning",
    stamp: "CORTESÍA",
    defaultSub: "INVITADO VIP",
    stampClass: "border-[var(--ev-warning)] bg-[var(--ev-warning-bg)] text-[var(--ev-warning)]",
  },
  "vip-table": {
    chipLabel: "Mesa VIP",
    tone: "neutral",
    stamp: "MESA VIP",
    defaultSub: "ZONA A · 6 PAX",
    stampClass: "border-[var(--ev-on-bg)] bg-[var(--ev-surface)] text-[var(--ev-on-bg)]",
  },
  transferred: {
    chipLabel: "Transferido",
    tone: "accent",
    stamp: "TRANSFERIDO",
    defaultSub: "NUEVO QR ACTIVO",
    stampClass: "border-[#38bdf8] bg-[light-dark(#e0f2fe,#0a1e2b)] text-[light-dark(#0369a1,#38bdf8)]",
    dimQr: true,
  },
  revoked: {
    chipLabel: "Revocado",
    tone: "danger",
    stamp: "REVOCADO",
    defaultSub: "ACCESO ANULADO",
    stampClass: "border-[var(--ev-danger)] bg-[var(--ev-danger-bg)] text-[var(--ev-danger)]",
    dimQr: true,
  },
};

/**
 * Pase Digital Ticket Stub oficial de eventos.now:
 * muescas semicirculares, 5 sellos dinámicos de `ticket-stamps-set.svg`,
 * `anim.hover-tilt-glare` (solo hover fino) y firma offline Ed25519.
 */
export function TicketPass({
  eventTitle,
  tierLabel,
  holderName,
  venue,
  month,
  day,
  seatLabel,
  code,
  status = "valid",
  stampSublabel,
  interactive = true,
  qrSlot,
  onQrClick,
  qrActionLabel,
  actions,
  className,
}: TicketPassProps) {
  const meta = STATUS_META[status];
  const { ref, tiltProps } = useTiltGlare<HTMLElement>(interactive, 3.8);

  return (
    <article
      ref={ref}
      {...tiltProps}
      className={cn(
        "ev-ticket-notch relative flex h-full flex-col overflow-hidden rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-5 shadow-[var(--ev-shadow-md)]",
        interactive && "ev-tilt-card",
        className,
      )}
    >
      <AmbientBackground intensity={status === "valid" ? 0.2 : 0.08} />

      <div className="relative z-1 flex flex-1 flex-col gap-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <DateBadge month={month} day={day} size="sm" tone="surface" />
            <div className="min-w-0">
              <p className="m-0 text-xs font-medium text-[var(--ev-secondary)] [overflow-wrap:break-word]">
                {tierLabel}
              </p>
              <h3 className="m-0 line-clamp-2 text-base leading-snug font-bold tracking-[-0.02em] text-[var(--ev-on-bg)]">
                {eventTitle}
              </h3>
              <p className="m-0 text-xs leading-snug text-[var(--ev-muted)] [overflow-wrap:break-word]">
                {venue}
              </p>
            </div>
          </div>

          <Chip tone={meta.tone} liveDot={status === "valid"}>
            {meta.chipLabel}
          </Chip>
        </div>

        <Divider variant="perforated" />

        <div className="relative flex flex-wrap items-center justify-between gap-4">
          <dl className="m-0 min-w-0 flex-1 space-y-2 text-[0.8125rem]">
            <div className="min-w-0">
              <dt className="text-[0.6875rem] font-medium text-[var(--ev-muted)]">Titular</dt>
              <dd className="m-0 leading-snug font-semibold text-[var(--ev-on-bg)] [overflow-wrap:break-word]">
                {holderName}
              </dd>
            </div>
            {seatLabel ? (
              <div className="min-w-0">
                <dt className="text-[0.6875rem] font-medium text-[var(--ev-muted)]">Acceso</dt>
                <dd className="ev-tabular m-0 leading-snug font-medium text-[var(--ev-on-bg)] [overflow-wrap:break-word]">
                  {seatLabel}
                </dd>
              </div>
            ) : null}
            <div className="min-w-0">
              <dt className="text-[0.6875rem] font-medium text-[var(--ev-muted)]">Folio</dt>
              <dd className="ev-tabular m-0 inline-flex items-center gap-1 text-xs text-[var(--ev-secondary)]">
                <ShieldCheck className="size-3.5 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
                <span>{code}</span>
              </dd>
            </div>
            {meta.stamp && !meta.dimQr ? (
              <div className="pt-0.5">
                <dt className="sr-only">Sello del pase</dt>
                <dd className="m-0">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-[0.5rem] border border-dashed px-2 py-0.5 text-[0.625rem] font-bold tracking-wider uppercase",
                      meta.stampClass,
                    )}
                  >
                    <span className="ev-display">{meta.stamp}</span>
                    <span className="ev-tabular font-medium opacity-85">
                      · {stampSublabel ?? meta.defaultSub}
                    </span>
                  </span>
                </dd>
              </div>
            ) : null}
          </dl>

          {onQrClick && !meta.dimQr ? (
            <button
              type="button"
              onClick={(event) => onQrClick(event.currentTarget)}
              aria-label={qrActionLabel ?? `Ampliar código QR de ${eventTitle}`}
              className="ev-btn relative flex size-24 shrink-0 cursor-pointer items-center justify-center rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-white p-2 text-black"
            >
              {qrSlot ?? <QrCode className="size-16" aria-label={`Código QR ${code}`} />}
            </button>
          ) : (
            <div
              className={cn(
                "relative flex size-24 shrink-0 items-center justify-center rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-white p-2 text-black",
                meta.dimQr && "opacity-35 grayscale",
              )}
            >
              {qrSlot ?? <QrCode className="size-16" aria-label={`Código QR ${code}`} />}

              {meta.stamp && meta.dimQr ? (
                <span
                  className={cn(
                    "pointer-events-none absolute -rotate-10 rounded-[0.625rem] border-2 border-dashed px-2 py-1 text-center shadow-[var(--ev-shadow-xs)]",
                    meta.stampClass,
                  )}
                >
                  <span className="ev-display block text-[0.5625rem] leading-tight font-bold tracking-wider uppercase">
                    {meta.stamp}
                  </span>
                  <span className="ev-tabular mt-0.5 block text-[0.5rem] leading-none opacity-85">
                    {stampSublabel ?? meta.defaultSub}
                  </span>
                </span>
              ) : null}
            </div>
          )}
        </div>

        <div className="mt-auto flex flex-nowrap items-center justify-between gap-2 border-t border-[var(--ev-outline-variant)] pt-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">{actions}</div>
          <BrandCoreLogo variant="mark" size="sm" decorative className="h-3.5 shrink-0 opacity-45" />
        </div>
      </div>
    </article>
  );
}
