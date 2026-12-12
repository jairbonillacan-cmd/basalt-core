import { useEffect, useState, type CSSProperties } from "react";
import { Maximize2 } from "lucide-react";
import { cn } from "../utils/cn";
import { BrandCoreLogo } from "./BrandMark";
import { AmbientBackground } from "./FlowIn";

export interface HeroFlyerProps {
  src?: string | undefined;
  alt: string;
  /** "cover" para flyers 16:9; "contain" para pósters cuadrados/verticales sobre halo difuminado */
  fit?: "cover" | "contain";
  accentColor?: string | undefined;
  /** Nombre único opcional para CSS View Transitions (debe coincidir con `PosterCard`) */
  viewTransitionName?: string | undefined;
  onExpand?: ((originEl: HTMLElement) => void) | undefined;
  expandLabel?: string;
  className?: string;
}

/**
 * Marco de Flyer Héroe 16:9 con soporte cover/contain-blurred (paridad con shows.link
 * para flyers horizontales, logotipos 1:1 y pósters 4:5) y disparo táctil al Lightbox.
 */
export function HeroFlyer({
  src,
  alt,
  fit = "cover",
  accentColor,
  viewTransitionName,
  onExpand,
  expandLabel = "Ver flyer en pantalla completa",
  className,
}: HeroFlyerProps) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [src]);
  const hasImg = Boolean(src) && !failed;

  const body = (
    <div
      className={cn(
        "ev-poster-card relative aspect-video w-full overflow-hidden rounded-[var(--ev-radius-xl)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] shadow-[var(--ev-shadow-md)]",
        className,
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
      {hasImg ? (
        fit === "contain" ? (
          <>
            <img
              src={src}
              alt=""
              aria-hidden="true"
              width={640}
              height={360}
              className="pointer-events-none absolute inset-0 size-full scale-110 object-cover opacity-35 blur-2xl saturate-150"
            />
            <img
              src={src}
              alt={alt}
              width={640}
              height={360}
              fetchPriority="high"
              onError={() => setFailed(true)}
              className="relative z-1 mx-auto size-full object-contain p-3"
            />
          </>
        ) : (
          <img
            src={src}
            alt={alt}
            width={640}
            height={360}
            fetchPriority="high"
            onError={() => setFailed(true)}
            className="ev-poster-media size-full object-cover object-center"
          />
        )
      ) : (
        <div className="relative size-full">
          <AmbientBackground intensity={0.22} />
          <div className="absolute inset-0 flex items-center justify-center">
            <BrandCoreLogo variant="mark" size="lg" decorative className="opacity-70" />
          </div>
        </div>
      )}

      {onExpand ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-3 bottom-3 z-2 inline-flex size-9 items-center justify-center rounded-full border border-[oklch(1_0_0/0.16)] bg-[var(--ev-inverted-bg)] text-[var(--ev-inverted-fg)] backdrop-blur-md"
        >
          <Maximize2 className="size-4" />
        </span>
      ) : null}
    </div>
  );

  if (onExpand) {
    return (
      <button
        type="button"
        onClick={(e) => onExpand(e.currentTarget)}
        aria-label={expandLabel}
        className="block w-full cursor-pointer border-0 bg-transparent p-0 text-left"
      >
        {body}
      </button>
    );
  }

  return body;
}
