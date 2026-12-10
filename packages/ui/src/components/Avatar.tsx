import { useState, type ReactNode } from "react";
import { User } from "lucide-react";
import { cn } from "../utils/cn";

export type AvatarSize = "xs" | "sm" | "md" | "lg" | "xl";

export interface AvatarProps {
  name: string;
  src?: string | undefined;
  alt?: string | undefined;
  size?: AvatarSize;
  shape?: "circle" | "squircle";
  /** Borde de recorte cuando se apila en AvatarGroup o sobre flyers */
  ring?: boolean;
  badge?: ReactNode;
  className?: string;
}

const SIZE_CLASSES: Record<AvatarSize, string> = {
  xs: "size-6 text-[0.6875rem]",
  sm: "size-8 text-xs",
  md: "size-10 text-sm",
  lg: "size-14 text-lg",
  xl: "size-20 text-2xl",
};

const SQUIRCLE_RADIUS: Record<AvatarSize, string> = {
  xs: "rounded-[0.4375rem]",
  sm: "rounded-[0.5625rem]",
  md: "rounded-[0.75rem]",
  lg: "rounded-[1rem]",
  xl: "rounded-[1.375rem]",
};

const SUFFIXES = new Set(["jr", "jr.", "sr", "sr.", "ii", "iii", "iv", "v"]);

const AVATAR_TINTS = [
  "oklch(0.62 0.16 292)",
  "oklch(0.62 0.14 235)",
  "oklch(0.62 0.15 162)",
  "oklch(0.66 0.15 62)",
  "oklch(0.62 0.17 14)",
  "oklch(0.62 0.16 335)",
] as const;

function firstGrapheme(word: string): string {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const seg = new Intl.Segmenter("es", { granularity: "grapheme" });
    for (const part of seg.segment(word)) {
      return part.segment;
    }
  }
  return Array.from(word)[0] ?? "";
}

/**
 * Extrae iniciales seguras por grafema (Intl.Segmenter), ignorando sufijos (Jr/III)
 * y evitando romper emojis o caracteres compuestos (break-ui).
 */
export function extractInitials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0 && !SUFFIXES.has(w.toLowerCase()));
  if (words.length === 0) return "";
  const first = firstGrapheme(words[0] ?? "");
  if (words.length === 1) return first.toUpperCase();
  const last = firstGrapheme(words[words.length - 1] ?? "");
  return `${first}${last}`.toUpperCase();
}

function hashTint(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  return AVATAR_TINTS[Math.abs(hash) % AVATAR_TINTS.length] ?? AVATAR_TINTS[0];
}

export function Avatar({
  name,
  src,
  alt,
  size = "md",
  shape = "circle",
  ring = false,
  badge,
  className,
}: AvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const initials = extractInitials(name);
  const tint = hashTint(name);
  const showImage = Boolean(src) && !imgFailed;

  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden border border-[var(--ev-outline-variant)] font-semibold select-none",
        SIZE_CLASSES[size],
        shape === "circle" ? "rounded-full" : SQUIRCLE_RADIUS[size],
        ring && "ring-2 ring-[var(--ev-bg)]",
        className,
      )}
      style={
        showImage
          ? undefined
          : {
              backgroundColor: `color-mix(in oklab, ${tint} 20%, var(--ev-surface))`,
              color: "var(--ev-on-bg)",
            }
      }
      aria-label={showImage ? undefined : alt ?? name}
      role={showImage ? undefined : "img"}
    >
      {showImage ? (
        <img
          src={src}
          alt={alt ?? name}
          loading="lazy"
          decoding="async"
          onError={() => setImgFailed(true)}
          className="size-full object-cover"
        />
      ) : initials ? (
        <span aria-hidden="true" className="leading-none tracking-[-0.02em]">
          {initials}
        </span>
      ) : (
        <User className="size-[52%] text-[var(--ev-muted)]" aria-hidden="true" />
      )}
      {badge ? <span className="absolute -right-0.5 -bottom-0.5">{badge}</span> : null}
    </span>
  );
}

export interface AvatarGroupItem {
  id: string;
  name: string;
  src?: string | undefined;
}

export interface AvatarGroupProps {
  items: readonly AvatarGroupItem[];
  max?: number;
  size?: Extract<AvatarSize, "xs" | "sm" | "md">;
  shape?: "circle" | "squircle";
  className?: string;
}

export function AvatarGroup({
  items,
  max = 4,
  size = "sm",
  shape = "circle",
  className,
}: AvatarGroupProps) {
  const visible = items.slice(0, max);
  const overflow = Math.max(0, items.length - visible.length);

  return (
    <div
      className={cn(
        "ev-avatar-stack inline-flex shrink-0 items-center",
        size === "xs" ? "-space-x-1.5" : "-space-x-2",
        className,
      )}
      role="group"
      aria-label={`${items.length} ${items.length === 1 ? "participante" : "participantes"}`}
    >
      {visible.map((item) => (
        <Avatar
          key={item.id}
          name={item.name}
          src={item.src}
          size={size}
          shape={shape}
          ring
        />
      ))}
      {overflow > 0 ? (
        <span
          className={cn(
            "ev-tabular inline-flex shrink-0 items-center justify-center border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-high)] font-semibold text-[var(--ev-on-bg)] ring-2 ring-[var(--ev-bg)]",
            SIZE_CLASSES[size],
            shape === "circle" ? "rounded-full" : SQUIRCLE_RADIUS[size],
          )}
          aria-label={`y ${overflow} más`}
        >
          +{overflow > 99 ? 99 : overflow}
        </span>
      ) : null}
    </div>
  );
}
