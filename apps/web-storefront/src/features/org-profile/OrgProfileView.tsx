/**
 * Perfil Público de Organizador `/o/{slug}` — diseño limpio estilo shows.link bajo Brand v2.2.0.
 */

import {
  Avatar,
  Button,
  Chip,
  PosterCard,
  SocialLinkPill,
  TrustTierBadge,
} from "@eventos/ui";
import { Calendar, Share2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { sanitizeHttpsUrl, type PublicOrganizerProfile } from "./org-data";

interface OrgProfileViewProps {
  readonly org: PublicOrganizerProfile;
  readonly origin: string;
}

export function OrgProfileView({ org, origin }: OrgProfileViewProps) {
  const [copyState, setCopyState] = useState<"idle" | "success">("idle");
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const canonicalProfileUrl = `${origin}/o/${org.slug}`;
  const upcomingCount = org.upcomingEvents.length;
  const totalShows = upcomingCount + org.pastEventsCount;
  const validatedSocials = org.socials.filter((item) => sanitizeHttpsUrl(item.url) !== null);

  const handleCopyProfileLink = async () => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(canonicalProfileUrl);
      }
    } catch {
      // Silencioso si no hay permisos
    }
    setCopyState("success");
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopyState("idle");
    }, 1800);
  };

  return (
    <div className="mx-auto w-full max-w-3xl min-w-0 space-y-8 pb-8">
      {/* Cabecera minimalista centrada */}
      <header className="space-y-5 border-b border-[var(--ev-outline-variant)] pb-6">
        <div className="flex min-w-0 items-start gap-4">
          <Avatar name={org.name} size="xl" shape="squircle" className="shrink-0" />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="m-0 min-w-0 [overflow-wrap:anywhere] text-2xl leading-tight font-bold tracking-[-0.03em] text-[var(--ev-on-bg)] sm:text-3xl">
                {org.name}
              </h1>
              <div data-testid="org-trust-tier-badge" className="inline-flex">
                <div className="inline-flex rounded-full bg-[var(--ev-surface-high)]">
                  <TrustTierBadge tier={org.trustTier} variant="pill" className="!bg-[var(--ev-surface-high)] !text-[var(--ev-on-bg)] !border-[var(--ev-outline-variant)]" />
                </div>
              </div>
            </div>

            <div className="ev-tabular flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-[var(--ev-secondary)]">
              <span>
                <strong className="font-semibold text-[var(--ev-on-bg)]">{totalShows}</strong> shows
              </span>
              <span>{org.city}</span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {validatedSocials.length > 0 ? (
            <nav
              aria-label={`Enlaces oficiales de ${org.name}`}
              className="flex min-w-0 flex-wrap items-center gap-2"
            >
              {validatedSocials.map((social) => (
                <SocialLinkPill
                  key={social.id}
                  label={social.label}
                  href={social.url}
                  className="min-h-10 sm:min-h-9"
                />
              ))}
            </nav>
          ) : null}

          <Button
            variant="surface"
            size="sm"
            shape="pill"
            asyncState={copyState}
            successText="Copiado"
            leftIcon={<Share2 className="size-3.5" aria-hidden="true" />}
            onClick={() => {
              void handleCopyProfileLink();
            }}
          >
            Compartir
          </Button>
        </div>

        {org.bio ? (
          <p
            className="m-0 max-w-xl [overflow-wrap:anywhere] text-sm leading-relaxed text-[var(--ev-secondary)]"
            style={{ textWrap: "pretty" }}
          >
            {org.bio}
          </p>
        ) : null}
      </header>

      {/* Próximos shows */}
      <section aria-labelledby="org-upcoming-heading" className="min-w-0 space-y-4">
        <div className="flex items-center gap-2">
          <Calendar className="size-4 shrink-0 text-[var(--ev-muted)]" aria-hidden="true" />
          <h2
            id="org-upcoming-heading"
            className="m-0 text-lg font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)]"
          >
            Próximos shows
          </h2>
        </div>

        {upcomingCount === 0 ? (
          <div className="rounded-[var(--ev-radius-lg)] border border-dashed border-[var(--ev-outline-variant)] p-8 text-center">
            <p className="m-0 text-sm text-[var(--ev-muted)]">
              No hay shows programados por el momento.
            </p>
          </div>
        ) : (
          <div className="ev-stagger-grid grid min-w-0 grid-cols-2 gap-3.5 sm:grid-cols-3 sm:gap-5">
            {org.upcomingEvents.map((ev, index) => (
              <PosterCard
                key={ev.id}
                title={ev.title}
                dateLabel={ev.dateLabel}
                venue={ev.venue.name}
                city={ev.city}
                imageSrc={ev.imageSrc}
                imageAlt={ev.imageAlt}
                aspect="portrait"
                captionPlacement="below"
                accentColor={ev.accentColor}
                priority={index === 0}
                href={`/e/${ev.slug}`}
                topRightBadge={
                  ev.statusLabel ? (
                    <Chip
                      liveDot={ev.statusTag === "live"}
                      tone={ev.statusTag === "live" ? "live" : "neutral"}
                    >
                      {ev.statusLabel}
                    </Chip>
                  ) : undefined
                }
              />
            ))}
          </div>
        )}
      </section>

      {/* Shows pasados */}
      {org.pastEvents.length > 0 ? (
        <section aria-labelledby="org-past-heading" className="min-w-0 space-y-4">
          <h2
            id="org-past-heading"
            className="m-0 text-base font-semibold tracking-[-0.02em] text-[var(--ev-muted)]"
          >
            Shows pasados
          </h2>

          <div className="grid min-w-0 grid-cols-2 gap-3.5 sm:grid-cols-3 sm:gap-5">
            {org.pastEvents.map((ev) => (
              <PosterCard
                key={ev.id}
                title={ev.title}
                dateLabel={ev.dateLabel}
                venue={ev.venue.name}
                city={ev.city}
                imageSrc={ev.imageSrc}
                imageAlt={ev.imageAlt}
                aspect="portrait"
                captionPlacement="below"
                accentColor={ev.accentColor}
                href={`/e/${ev.slug}`}
              />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
