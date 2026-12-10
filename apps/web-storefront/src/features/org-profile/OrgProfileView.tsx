/**
 * F1-009 (🟡 Tier Amarillo) — Perfil Público Link-in-Bio de Organizador `/o/{slug}`.
 * Compuesto con primitivos oficiales `@eventos/ui` Brand v2.2.0 (OLED `#000000` + Alabastro + Signal Green <=5%):
 * `Avatar`, `Breadcrumb`, `Button`, `Chip`, `PosterCard`, `SocialLinkPill`, `Surface`, `TrustTierBadge`.
 *
 * - Cero layout shift (CLS = 0.00): pósteres `4:5` con `width`/`height` fijos, `priority` en el primer card LCP,
 *   `<Button asyncState>` con grilla superpuesta para "Compartir perfil".
 * - Resiliencia worst-case (`break-ui`): `min-w-0`, `shrink-0` en avatares/badges, `[overflow-wrap:anywhere]`,
 *   pluralización exacta y enlaces sociales estrictamente `https://`.
 */

import { cents, formatMxnCents } from "@eventos/ticketing-domain/money";
import {
  Avatar,
  Breadcrumb,
  Button,
  Chip,
  PosterCard,
  SocialLinkPill,
  Surface,
  TrustTierBadge,
} from "@eventos/ui";
import { Calendar, MapPin, Share2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { sanitizeHttpsUrl, type PublicOrganizerProfile } from "./org-data";

interface OrgProfileViewProps {
  readonly org: PublicOrganizerProfile;
  readonly origin: string;
}

function formatFromPrice(minPriceCents: number): string {
  return `Desde ${formatMxnCents(cents(minPriceCents)).replace(".00", "")}`;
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
  const featuredEvent = org.upcomingEvents[0] ?? null;

  const validatedSocials = org.socials.filter((item) => sanitizeHttpsUrl(item.url) !== null);

  const handleCopyProfileLink = async () => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(canonicalProfileUrl);
      }
    } catch {
      // Silencioso en entornos sin permisos de portapapeles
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
    <div className="min-w-0 space-y-8 pb-8">
      <Breadcrumb
        items={[
          { label: "Cartelera", href: "/" },
          { label: org.city, href: `/${org.citySlug}` },
          { label: org.name },
        ]}
      />

      {/* Cabecera Link-in-Bio estilo OLED v2.2.0 */}
      <Surface elevation="lowest" className="min-w-0 p-5 sm:p-7">
        <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,0.65fr)]">
          <div className="min-w-0 space-y-4">
            <div className="flex min-w-0 items-start gap-4">
              <Avatar
                name={org.name}
                size="xl"
                shape="squircle"
                className="shrink-0"
              />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span data-testid="org-trust-tier-badge" className="inline-flex shrink-0">
                    <TrustTierBadge tier={org.trustTier} variant="pill" />
                  </span>
                  <Chip
                    tone="neutral"
                    icon={<MapPin className="size-3" aria-hidden="true" />}
                  >
                    {org.city}
                  </Chip>
                  {upcomingCount > 0 ? (
                    <Chip liveDot tone="live">
                      {upcomingCount === 1
                        ? "1 show próximo"
                        : `${upcomingCount} shows próximos`}
                    </Chip>
                  ) : null}
                </div>

                <h1 className="m-0 min-w-0 [overflow-wrap:anywhere] text-2xl leading-tight font-bold tracking-[-0.03em] text-[var(--ev-on-bg)] sm:text-3xl">
                  {org.name}
                </h1>

                <p className="ev-tabular m-0 truncate text-xs text-[var(--ev-muted)]">
                  eventos.now/o/{org.slug}
                </p>
              </div>
            </div>

            <p
              className="m-0 max-w-2xl [overflow-wrap:anywhere] text-sm leading-relaxed text-[var(--ev-secondary)] sm:text-[0.9375rem]"
              style={{ textWrap: "pretty" }}
            >
              {org.bio}
            </p>

            {/* Enlaces sociales estrictamente https:// y acciones primarias */}
            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              {featuredEvent ? (
                <a
                  href={`/e/${featuredEvent.slug}`}
                  className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full bg-[var(--ev-primary)] px-5 py-2.5 text-sm font-semibold text-[var(--ev-on-primary)] no-underline shadow-[var(--ev-shadow-xs)]"
                >
                  Ver próximo show
                </a>
              ) : null}

              <Button
                variant="surface"
                size="md"
                shape="pill"
                asyncState={copyState}
                successText="Enlace copiado"
                leftIcon={<Share2 className="size-3.5" aria-hidden="true" />}
                onClick={() => {
                  void handleCopyProfileLink();
                }}
              >
                Compartir perfil
              </Button>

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
                      className="min-h-9"
                    />
                  ))}
                </nav>
              ) : null}
            </div>
          </div>

          {/* Bloque derecho: Trust Tier oficial + métricas tabulares */}
          <div className="min-w-0 space-y-3">
            <TrustTierBadge tier={org.trustTier} variant="card" />

            <dl className="m-0 grid grid-cols-3 gap-2 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3.5">
              <div className="min-w-0">
                <dt className="truncate text-[0.6875rem] font-medium text-[var(--ev-secondary)]">
                  Próximos
                </dt>
                <dd className="ev-tabular m-0 mt-0.5 text-base font-bold text-[var(--ev-on-bg)]">
                  {upcomingCount}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="truncate text-[0.6875rem] font-medium text-[var(--ev-secondary)]">
                  Pasados
                </dt>
                <dd className="ev-tabular m-0 mt-0.5 text-base font-bold text-[var(--ev-on-bg)]">
                  {org.pastEventsCount}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="truncate text-[0.6875rem] font-medium text-[var(--ev-secondary)]">
                  Plaza
                </dt>
                <dd className="m-0 mt-0.5 truncate text-sm font-semibold text-[var(--ev-on-bg)]">
                  {org.city}
                </dd>
              </div>
            </dl>
          </div>
        </div>
      </Surface>

      {/* Próximos shows con acceso directo a cada /e/{slug} */}
      <section aria-labelledby="org-upcoming-heading" className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <Calendar className="size-4 shrink-0 text-[var(--ev-accent)]" aria-hidden="true" />
            <h2
              id="org-upcoming-heading"
              className="m-0 text-lg font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)] sm:text-xl"
            >
              Próximos shows
            </h2>
            <span className="ev-tabular shrink-0 text-xs text-[var(--ev-muted)]">
              {upcomingCount} {upcomingCount === 1 ? "evento" : "eventos"}
            </span>
          </div>
        </div>

        {upcomingCount === 0 ? (
          <Surface elevation="low" className="p-6 text-center">
            <p className="m-0 text-sm text-[var(--ev-secondary)]">
              {org.name} aún no tiene fechas próximas publicadas.
            </p>
          </Surface>
        ) : (
          <div className="grid min-w-0 grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {org.upcomingEvents.map((ev, index) => (
              <div key={ev.id} className="min-w-0 space-y-1.5">
                <PosterCard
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
                <p className="ev-tabular m-0 px-0.5 text-xs font-medium text-[var(--ev-muted)]">
                  {formatFromPrice(ev.minPriceCents)}
                </p>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Ediciones anteriores (crawlable SEO sin ocultar contenido) */}
      {org.pastEvents.length > 0 ? (
        <section aria-labelledby="org-past-heading" className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              id="org-past-heading"
              className="m-0 text-base font-semibold tracking-[-0.02em] text-[var(--ev-on-bg)] sm:text-lg"
            >
              Ediciones anteriores
            </h2>
            <span className="ev-tabular text-xs text-[var(--ev-muted)]">
              {org.pastEvents.length}{" "}
              {org.pastEvents.length === 1 ? "edición" : "ediciones"}
            </span>
          </div>

          <div className="grid min-w-0 grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {org.pastEvents.map((ev) => (
              <div key={ev.id} className="min-w-0">
                <PosterCard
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
                  topRightBadge={<Chip tone="neutral">Finalizado</Chip>}
                />
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
