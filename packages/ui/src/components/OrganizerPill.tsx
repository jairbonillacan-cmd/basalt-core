import { type ReactNode } from "react";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { cn } from "../utils/cn";
import { Avatar, AvatarGroup, type AvatarGroupItem } from "./Avatar";

export interface OrganizerPillProps {
  organizers: readonly AvatarGroupItem[];
  prefix?: string;
  href?: string | undefined;
  onClick?: (() => void) | undefined;
  className?: string;
}

/**
 * Cápsula "Presentado por Vivo Sessions y Afrodise ›" (página de evento desktop y móvil).
 */
export function OrganizerPill({
  organizers,
  prefix = "Presentado por",
  href,
  onClick,
  className,
}: OrganizerPillProps) {
  const first = organizers[0]?.name ?? "Organizador";
  const second = organizers[1]?.name;
  const extraCount = organizers.length - 2;

  const sharedClass = cn(
    "ev-btn inline-flex min-w-0 max-w-full items-center gap-2.5 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] py-1.5 pr-3 pl-2 text-left text-xs text-[var(--ev-secondary)] shadow-[var(--ev-shadow-xs)]",
    className,
  );

  const inner = (
    <>
      <AvatarGroup items={organizers} max={3} size="xs" />
      <span className="min-w-0 truncate">
        {prefix}{" "}
        <strong className="font-semibold text-[var(--ev-on-bg)]">{first}</strong>
        {organizers.length === 2 && second ? (
          <>
            {" "}y <strong className="font-semibold text-[var(--ev-on-bg)]">{second}</strong>
          </>
        ) : extraCount > 0 ? (
          ` y ${organizers.length - 1} más`
        ) : null}
      </span>
      <ChevronRight className="size-3.5 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
    </>
  );

  if (href) {
    return (
      <a href={href} onClick={onClick} className={cn(sharedClass, "no-underline")}>
        {inner}
      </a>
    );
  }

  return (
    <button type="button" onClick={onClick} className={sharedClass}>
      {inner}
    </button>
  );
}

export interface SocialLinkItem {
  id: string;
  label: string;
  href?: string | undefined;
  icon?: ReactNode;
  onClick?: (() => void) | undefined;
}

/**
 * Píldoras sociales táctiles para perfiles de organizador (/o/{slug}, ej. Tempo Club) y lineup.
 */
export function SocialLinkPill({
  label,
  href,
  icon,
  onClick,
  className,
}: Omit<SocialLinkItem, "id"> & { className?: string }) {
  const cls = cn(
    "ev-btn rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--ev-on-bg)] no-underline",
    className,
  );

  const body = (
    <>
      {icon ? <span className="inline-flex shrink-0 text-[var(--ev-secondary)]">{icon}</span> : null}
      <span className="truncate">{label}</span>
      {href ? <ArrowUpRight className="size-3 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" /> : null}
    </>
  );

  if (href) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" onClick={onClick} className={cls}>
        {body}
      </a>
    );
  }
  return (
    <button type="button" onClick={onClick} className={cls}>
      {body}
    </button>
  );
}

export interface ProfileHeaderCardProps {
  name: string;
  avatarSrc?: string | undefined;
  bio?: string | undefined;
  stats?: ReadonlyArray<{ value: string; label: string }> | undefined;
  links?: readonly SocialLinkItem[] | undefined;
  className?: string;
}

/**
 * Cabecera Link-in-Bio del organizador (/o/{slug} estilo Tempo Club en lenguaje Stepbro).
 */
export function ProfileHeaderCard({
  name,
  avatarSrc,
  bio,
  stats,
  links,
  className,
}: ProfileHeaderCardProps) {
  return (
    <section
      aria-label={`Perfil de ${name}`}
      className={cn(
        "space-y-4 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-5",
        className,
      )}
    >
      <div className="flex items-center gap-4">
        <Avatar name={name} src={avatarSrc} size="xl" shape="squircle" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <h3 className="m-0 line-clamp-2 text-xl leading-tight font-bold tracking-[-0.025em] text-[var(--ev-on-bg)]">
            {name}
          </h3>
          {stats && stats.length > 0 ? (
            <dl className="m-0 flex flex-wrap gap-x-5 gap-y-1">
              {stats.map((stat) => (
                <div key={stat.label} className="flex flex-col">
                  <dd className="ev-tabular m-0 text-sm font-bold text-[var(--ev-on-bg)]">
                    {stat.value}
                  </dd>
                  <dt className="text-xs text-[var(--ev-muted)]">{stat.label}</dt>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      </div>

      {links && links.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {links.map((item) => (
            <SocialLinkPill
              key={item.id}
              label={item.label}
              href={item.href}
              icon={item.icon}
              onClick={item.onClick}
            />
          ))}
        </div>
      ) : null}

      {bio ? (
        <p className="m-0 text-sm leading-relaxed whitespace-pre-line text-[var(--ev-secondary)]">
          {bio}
        </p>
      ) : null}
    </section>
  );
}
