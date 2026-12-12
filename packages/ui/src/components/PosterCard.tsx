import { useEffect, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { cn } from "../utils/cn";
import { useTiltGlare } from "../utils/tilt";
import { BrandCoreLogo } from "./BrandMark";
import { AmbientBackground } from "./FlowIn";

export interface PosterCardProps {
  title: string;
  dateLabel: string;
  venue: string;
  city: string;
  /** Precio visible en tipografía tabular (ej. "Desde $950 MXN" o "Entrada libre") */
  priceLabel?: string | undefined;
  /** Resalta "Entrada libre" con Signal Green discreto */
  isFree?: boolean | undefined;
  imageSrc?: string | undefined;
  imageAlt?: string | undefined;
  /** Relación de aspecto: 16:9 (Trending) o 4:5 (Esta semana) sin CLS */
  aspect?: "video" | "portrait";
  /** "overlay" coloca metadata sobre scrim oscuro (16:9); "below" la coloca limpia debajo (4:5 móvil/desktop) */
  captionPlacement?: "overlay" | "below";
  /** Badge superior derecho (ej. "Hype", "Últimos 12") */
  topRightBadge?: ReactNode;
  /** Acorde al póster: prioriza LCP si es héroe above-the-fold */
  priority?: boolean;
  /** Activa inclinación 3D sutil + reflejo táctil (`anim.hover-tilt-glare`) en tarjetas destacadas */
  featured?: boolean;
  /** Color de acento del flyer para fallback/borde */
  accentColor?: string | undefined;
  /** Nombre único opcional para CSS View Transitions (ej. `ev-poster-${slug}`) */
  viewTransitionName?: string | undefined;
  href?: string | undefined;
  onClick?: ((event: ReactMouseEvent<HTMLElement>) => void) | undefined;
  className?: string;
}

/**
 * Show Card 16:9 / 4:5 de shows.link reimaginada en geometría orgánica Stepbro Tasks:
 * squircle suave (--ev-radius-lg), scrim multicapa para contraste garantizado,
 * micro-zoom gated en hover fino y fallback graceful cuando falla o falta el flyer.
 */
export function PosterCard({
  title,
  dateLabel,
  venue,
  city,
  priceLabel,
  isFree = false,
  imageSrc,
  imageAlt,
  aspect = "video",
  captionPlacement = "overlay",
  topRightBadge,
  priority = false,
  featured = false,
  accentColor,
  viewTransitionName,
  href,
  onClick,
  className,
}: PosterCardProps) {
  const [imgError, setImgError] = useState(false);
  useEffect(() => {
    setImgError(false);
  }, [imageSrc]);
  const { ref: tiltRef, tiltProps } = useTiltGlare<HTMLDivElement>(featured, 3.6);
  const showImage = Boolean(imageSrc) && !imgError;

  const isOverlay = captionPlacement === "overlay";
  const imgW = aspect === "video" ? 640 : 480;
  const imgH = aspect === "video" ? 360 : 600;

  const content = (
    <div className="flex w-full min-w-0 flex-col gap-2 text-left">
      <div
        ref={tiltRef}
        {...tiltProps}
        className={cn(
          "ev-poster-card ev-card-interactive relative w-full overflow-hidden rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)]",
          featured && "ev-tilt-card",
          aspect === "video" ? "aspect-video" : "aspect-[4/5]",
        )}
        style={
          accentColor || viewTransitionName
            ? ({
                ...(accentColor ? { "--ev-accent": accentColor } : {}),
                ...(viewTransitionName ? { viewTransitionName } : {}),
              } as CSSProperties)
            : undefined
        }
      >
        {showImage ? (
          <img
            src={imageSrc}
            alt={imageAlt ?? title}
            width={imgW}
            height={imgH}
            loading={priority ? "eager" : "lazy"}
            decoding={priority ? "sync" : "async"}
            fetchPriority={priority ? "high" : undefined}
            onError={() => setImgError(true)}
            className="ev-poster-media size-full object-cover object-center"
          />
        ) : (
          <div className="relative size-full bg-[var(--ev-surface-low)]">
            <AmbientBackground intensity={0.22} />
            <div className="absolute inset-0 flex items-center justify-center">
              <span className="inline-flex h-12 items-center justify-center rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-glass-bg)] px-3 text-[var(--ev-on-bg)] backdrop-blur-xl">
                <BrandCoreLogo variant="mark" size="sm" decorative />
              </span>
            </div>
          </div>
        )}

        {/* Scrim multicapa cuando el texto va sobre el flyer */}
        {isOverlay ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{
              background:
                "linear-gradient(to top, oklch(0 0 0 / 0.94) 0%, oklch(0 0 0 / 0.62) 48%, oklch(0 0 0 / 0.14) 100%)",
            }}
          />
        ) : null}

        {/* Etiqueta sobria de ciudad (sentence case, sin gritar en uppercase) */}
        <div className="pointer-events-none absolute inset-x-2.5 top-2.5 flex items-start justify-between gap-2 sm:inset-x-3 sm:top-3">
          <span
            className={cn(
              "truncate rounded-full border border-[oklch(1_0_0/0.14)] bg-[oklch(0.09_0_0/0.76)] px-2.5 py-1 text-[0.75rem] leading-none font-medium text-[#f4f3f7] backdrop-blur-md",
              isOverlay ? "max-w-[64%]" : "max-w-[88%]",
            )}
          >
            {city}
          </span>
          {isOverlay && topRightBadge ? <span className="shrink-0">{topRightBadge}</span> : null}
        </div>

        {/* Badge en esquina inferior derecha para tarjetas 4:5 (paridad con "Esta semana" de shows.link) */}
        {!isOverlay && topRightBadge ? (
          <div className="pointer-events-none absolute right-2.5 bottom-2.5">{topRightBadge}</div>
        ) : null}

        {/* Metadata anclada sobre scrim */}
        {isOverlay ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-1 p-3.5 sm:p-4">
            <span className="truncate text-xs font-medium text-[#d8d7e0]">{dateLabel}</span>
            <span className="line-clamp-2 text-base leading-snug font-semibold tracking-[-0.02em] text-[#ffffff] sm:text-lg">
              {title}
            </span>
            <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
              <span className="min-w-0 truncate text-[#c4c3ce]">{venue}</span>
              {priceLabel ? (
                <span
                  className={cn(
                    "ev-tabular shrink-0 font-semibold whitespace-nowrap",
                    isFree ? "text-[#00c853]" : "text-[#f8f7fa]",
                  )}
                >
                  {priceLabel}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* Metadata limpia debajo del póster (óptimo para grilla 2-col móvil / 5-col desktop) */}
      {!isOverlay ? (
        <div className="flex min-w-0 flex-col gap-0.5 px-0.5 pt-0.5">
          <span className="truncate text-xs text-[var(--ev-muted)]">{dateLabel}</span>
          <span className="line-clamp-2 text-sm leading-snug font-semibold tracking-[-0.015em] text-[var(--ev-on-bg)]">
            {title}
          </span>
          <span className="truncate text-xs text-[var(--ev-secondary)]">{venue}</span>
          {priceLabel ? (
            <span
              className={cn(
                "ev-tabular pt-0.5 text-xs font-medium",
                isFree ? "text-[var(--ev-success)]" : "text-[var(--ev-on-bg)]",
              )}
            >
              {priceLabel}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  if (href) {
    return (
      <a
        href={href}
        onClick={onClick}
        className={cn("block w-full min-w-0 rounded-[var(--ev-radius-lg)] no-underline", className)}
      >
        {content}
      </a>
    );
  }

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={cn("block w-full min-w-0 cursor-pointer border-0 bg-transparent p-0 text-left", className)}
      >
        {content}
      </button>
    );
  }

  return <article className={cn("w-full min-w-0", className)}>{content}</article>;
}
