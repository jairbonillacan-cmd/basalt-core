import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Banner,
  Breadcrumb,
  Button,
  Chip,
  Input,
  Select,
  Surface,
  Switch,
  Textarea,
} from "@eventos/ui";
import { useRef, useState, type FormEvent } from "react";
import {
  STUDIO_CATEGORY_OPTIONS,
  STUDIO_CITY_OPTIONS,
  STUDIO_TIER_KIND_OPTIONS,
  STUDIO_TIMEZONE_OPTIONS,
  formatMxnCents,
  parsePesosInputToCents,
  slugifyEventTitle,
  useStudioWorkspace,
  type StudioTierKind,
} from "../../features/studio/studio-data";

export const Route = createFileRoute("/events/new")({
  head: () => ({
    meta: [
      { title: "Nuevo evento | eventos.now Studio" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioNewEventPage,
});

interface DraftTierRow {
  readonly key: string;
  readonly name: string;
  readonly kind: StudioTierKind;
  readonly pricePesos: string;
  readonly capacity: string;
  readonly autoAdvance: boolean;
  readonly twoForOne: boolean;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function validateEventTitle(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 3) return "Ingresa un título de al menos 3 caracteres.";
  if (trimmed.length > 140) return "El título no puede superar 140 caracteres.";
  return undefined;
}

function validateEventSlug(raw: string): string | undefined {
  const slug = raw.trim().toLowerCase();
  if (slug.length < 3 || slug.length > 80) {
    return "El slug debe tener entre 3 y 80 caracteres (ej. solaris-cdmx-2027).";
  }
  if (!SLUG_RE.test(slug)) {
    return "Usa solo minúsculas sin acentos, números y guiones medios.";
  }
  return undefined;
}

function validateVenue(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return "Ingresa el nombre del recinto o venue.";
  if (trimmed.length > 120) return "El nombre del venue no puede superar 120 caracteres.";
  return undefined;
}

function StudioNewEventPage() {
  const navigate = useNavigate();
  const { createEvent } = useStudioWorkspace();

  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEditedManually, setSlugEditedManually] = useState(false);
  const [city, setCity] = useState("cdmx");
  const [category, setCategory] = useState("musica");
  const [venueName, setVenueName] = useState("");
  const [startsAtLocal, setStartsAtLocal] = useState("2027-01-24T20:00");
  const [timezone, setTimezone] = useState("America/Mexico_City");
  const [description, setDescription] = useState("");
  const [allowMixedCart, setAllowMixedCart] = useState(true);

  const [tiers, setTiers] = useState<readonly DraftTierRow[]>([
    {
      key: "tier-1",
      name: "Fase 1 · Early Bird",
      kind: "general",
      pricePesos: "450",
      capacity: "200",
      autoAdvance: true,
      twoForOne: false,
    },
  ]);
  const tierKeySeqRef = useRef(2);

  const [titleTouched, setTitleTouched] = useState(false);
  const [slugTouched, setSlugTouched] = useState(false);
  const [venueTouched, setVenueTouched] = useState(false);
  const [titleError, setTitleError] = useState<string | undefined>(undefined);
  const [slugError, setSlugError] = useState<string | undefined>(undefined);
  const [venueError, setVenueError] = useState<string | undefined>(undefined);
  const [tierErrors, setTierErrors] = useState<
    Record<string, { readonly name?: string; readonly price?: string; readonly capacity?: string }>
  >({});
  const [formError, setFormError] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState("");

  const titleRef = useRef<HTMLInputElement | null>(null);
  const slugRef = useRef<HTMLInputElement | null>(null);
  const venueRef = useRef<HTMLInputElement | null>(null);
  const tierNameRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const tierPriceRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const tierCapRefs = useRef<Map<string, HTMLInputElement>>(new Map());

  const handleTitleChange = (val: string) => {
    setTitle(val);
    if (!slugEditedManually) {
      const nextSlug = slugifyEventTitle(val);
      setSlug(nextSlug);
      if (slugTouched) setSlugError(validateEventSlug(nextSlug));
    }
    if (titleTouched) setTitleError(validateEventTitle(val));
  };

  const handleSlugChange = (val: string) => {
    const cleaned = val.toLowerCase().replace(/\s+/g, "-");
    setSlugEditedManually(true);
    setSlug(cleaned);
    if (slugTouched) setSlugError(validateEventSlug(cleaned));
  };

  const updateDraftTier = (key: string, patch: Partial<DraftTierRow>) => {
    setTiers((prev) => prev.map((t) => (t.key === key ? { ...t, ...patch } : t)));
    setTierErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const addDraftTier = () => {
    const idx = tiers.length + 1;
    const nextSeq = tierKeySeqRef.current;
    tierKeySeqRef.current += 1;
    setTiers((prev) => [
      ...prev,
      {
        key: `tier-${nextSeq}`,
        name: `Fase ${idx} · Regular`,
        kind: "general",
        pricePesos: "650",
        capacity: "250",
        autoAdvance: true,
        twoForOne: false,
      },
    ]);
    setLiveStatus(`Fase ${idx} agregada al evento.`);
  };

  const removeDraftTier = (key: string) => {
    if (tiers.length <= 1) return;
    setTiers((prev) => prev.filter((t) => t.key !== key));
    setLiveStatus("Fase eliminada del borrador.");
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);

    const nextTitleErr = validateEventTitle(title);
    const nextSlugErr = validateEventSlug(slug);
    const nextVenueErr = validateVenue(venueName);

    setTitleTouched(true);
    setSlugTouched(true);
    setVenueTouched(true);
    setTitleError(nextTitleErr);
    setSlugError(nextSlugErr);
    setVenueError(nextVenueErr);

    if (nextTitleErr) {
      titleRef.current?.focus();
      setLiveStatus(`Error en título: ${nextTitleErr}`);
      return;
    }
    if (nextSlugErr) {
      slugRef.current?.focus();
      setLiveStatus(`Error en slug: ${nextSlugErr}`);
      return;
    }
    if (nextVenueErr) {
      venueRef.current?.focus();
      setLiveStatus(`Error en venue: ${nextVenueErr}`);
      return;
    }

    const parsedTiers: Array<{
      readonly name: string;
      readonly kind: StudioTierKind;
      readonly priceCents: number;
      readonly capacity: number;
      readonly autoAdvance: boolean;
      readonly twoForOne: boolean;
    }> = [];

    const nextTierErrors: Record<
      string,
      { readonly name?: string; readonly price?: string; readonly capacity?: string }
    > = {};

    for (let idx = 0; idx < tiers.length; idx += 1) {
      const row = tiers[idx]!;
      if (row.name.trim().length < 2) {
        const msg = `Ingresa un nombre válido para la fase #${idx + 1}.`;
        nextTierErrors[row.key] = { name: msg };
        setTierErrors(nextTierErrors);
        setFormError(msg);
        tierNameRefs.current.get(row.key)?.focus();
        return;
      }
      const priceCents =
        row.kind === "cortesia" ? 0 : parsePesosInputToCents(row.pricePesos);
      if (priceCents === null) {
        const msg = `Precio MXN inválido en la fase #${idx + 1}. Usa enteros o hasta 2 decimales (ej. 450 o 450.50).`;
        nextTierErrors[row.key] = { price: msg };
        setTierErrors(nextTierErrors);
        setFormError(msg);
        tierPriceRefs.current.get(row.key)?.focus();
        return;
      }
      const capInt = Number.parseInt(row.capacity.trim(), 10);
      if (!/^[1-9][0-9]*$/.test(row.capacity.trim()) || !Number.isSafeInteger(capInt) || capInt < 1) {
        const msg = `Capacidad inválida en la fase #${idx + 1}. Ingresa un entero positivo.`;
        nextTierErrors[row.key] = { capacity: msg };
        setTierErrors(nextTierErrors);
        setFormError(msg);
        tierCapRefs.current.get(row.key)?.focus();
        return;
      }
      parsedTiers.push({
        name: row.name.trim(),
        kind: row.kind,
        priceCents,
        capacity: capInt,
        autoAdvance: row.autoAdvance,
        twoForOne: row.twoForOne,
      });
    }
    setTierErrors({});

    const tzOffset =
      timezone === "America/Cancun"
        ? "-05:00"
        : timezone === "America/Tijuana"
          ? "-08:00"
          : "-06:00";
    const isoStartsAt =
      startsAtLocal.trim().length > 0
        ? `${startsAtLocal.trim()}:00${tzOffset}`
        : `2027-01-24T20:00:00${tzOffset}`;

    const res = await createEvent({
      title: title.trim(),
      slug: slug.trim().toLowerCase(),
      city,
      category,
      venueName: venueName.trim(),
      startsAt: isoStartsAt,
      timezone,
      description,
      allowMixedCart,
      tiers: parsedTiers,
    });

    if (!res.ok) {
      setFormError(res.error);
      setLiveStatus(res.error);
      return;
    }

    setLiveStatus(`Evento "${res.event.title}" creado. Abriendo panel de fases.`);
    void navigate({
      to: "/events/$eventId",
      params: { eventId: res.event.id },
    });
  };

  return (
    <div className="space-y-6 pb-8">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveStatus}
      </div>

      <Breadcrumb
        items={[
          { label: "Studio", href: "/" },
          { label: "Eventos", href: "/events" },
          { label: "Nuevo evento" },
        ]}
      />

      <div className="flex flex-col items-start justify-between gap-4 sm:flex-row">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone="neutral">Borrador inicial</Chip>
            <Chip tone="success" mono>
              Cents BIGINT · 0ms
            </Chip>
          </div>
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)]"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Crear nuevo evento
          </h1>
          <p className="m-0 max-w-2xl text-sm text-[var(--ev-secondary)]">
            Configura metadatos, horario IANA de México y fases de boletos con{" "}
            <code className="font-mono text-xs text-[var(--ev-on-bg)]">auto-advance</code> y precios
            exactos en centavos MXN.
          </p>
        </div>

        <Link
          to="/events"
          className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-4 text-sm font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-10"
        >
          Volver a eventos
        </Link>
      </div>

      {formError ? (
        <Banner
          tone="danger"
          title="Revisa los datos del evento"
          description={formError}
          onDismiss={() => setFormError(null)}
        />
      ) : null}

      <form noValidate onSubmit={handleSubmit} className="space-y-6">
        <Surface elevation="low" className="space-y-5 p-5 sm:p-6">
          <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
            1. Información general del evento
          </h2>

          <div className="grid gap-5 md:grid-cols-2">
            <div className="min-w-0">
              <Input
                ref={titleRef}
                id="new-event-title"
                name="title"
                label="Título del evento"
                placeholder="Ej. Noche Sonora Condesa…"
                value={title}
                onChange={(e) => handleTitleChange(e.target.value)}
                onBlur={() => {
                  if (title.length > 0 || titleTouched) {
                    setTitleTouched(true);
                    setTitleError(validateEventTitle(title));
                  }
                }}
                required
                minLength={3}
                maxLength={140}
                autoComplete="off"
                hint="Visible en boletos QR, factura y descubrimiento local SEO (3 a 140 caracteres)."
                error={titleTouched ? titleError : undefined}
              />
            </div>

            <div className="min-w-0">
              <Input
                ref={slugRef}
                id="new-event-slug"
                name="slug"
                label="Slug público (/e/slug)"
                placeholder="noche-sonora-condesa…"
                value={slug}
                onChange={(e) => handleSlugChange(e.target.value)}
                onBlur={() => {
                  if (slug.length > 0 || slugTouched) {
                    setSlugTouched(true);
                    setSlugError(validateEventSlug(slug));
                  }
                }}
                required
                minLength={3}
                maxLength={80}
                mono
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="none"
                autoComplete="off"
                hint="URL canónica en eventos.now/e/{slug}. Solo minúsculas, números y guiones."
                error={slugTouched ? slugError : undefined}
              />
            </div>

            <div className="min-w-0">
              <Select
                id="new-event-city"
                name="city"
                label="Ciudad (plaza MX)"
                options={STUDIO_CITY_OPTIONS}
                value={city}
                onChange={(e) => setCity(e.target.value)}
                required
                hint="Clasifica el evento en la taxonomía SEO local."
              />
            </div>

            <div className="min-w-0">
              <Select
                id="new-event-category"
                name="category"
                label="Categoría"
                options={STUDIO_CATEGORY_OPTIONS}
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                required
                hint="Define los filtros de búsqueda en el Storefront."
              />
            </div>

            <div className="min-w-0">
              <Input
                ref={venueRef}
                id="new-event-venue"
                name="venueName"
                label="Recinto / Venue"
                placeholder="Ej. Foro Roma Norte, CDMX…"
                value={venueName}
                onChange={(e) => {
                  setVenueName(e.target.value);
                  if (venueTouched) setVenueError(validateVenue(e.target.value));
                }}
                onBlur={() => {
                  if (venueName.length > 0 || venueTouched) {
                    setVenueTouched(true);
                    setVenueError(validateVenue(venueName));
                  }
                }}
                required
                minLength={2}
                maxLength={120}
                autoComplete="off"
                hint="Nombre del lugar donde se validarán accesos QR."
                error={venueTouched ? venueError : undefined}
              />
            </div>

            <div className="min-w-0">
              <Input
                id="new-event-starts-at"
                name="startsAt"
                type="datetime-local"
                label="Fecha y hora de inicio"
                value={startsAtLocal}
                onChange={(e) => setStartsAtLocal(e.target.value)}
                required
                mono
                hint="Se guarda junto con la zona horaria IANA seleccionada."
              />
            </div>

            <div className="min-w-0">
              <Select
                id="new-event-timezone"
                name="timezone"
                label="Zona horaria IANA"
                options={STUDIO_TIMEZONE_OPTIONS}
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                required
              />
            </div>

            <div className="flex min-w-0 items-end">
              <Switch
                id="new-event-mixed-cart"
                label="Permitir carrito mixto (Mesa VIP + General)"
                description="Habilita combinar mesas y boletos generales en una sola orden."
                checked={allowMixedCart}
                onChange={(e) => setAllowMixedCart(e.target.checked)}
                haptic={false}
                className="w-full"
              />
            </div>

            <div className="min-w-0 md:col-span-2">
              <Textarea
                id="new-event-description"
                name="description"
                label="Descripción del evento (opcional)"
                placeholder="Lineup, horarios de puertas y código de vestimenta…"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={2000}
                showCount
                hint="Se muestra en la ficha pública del evento y en metadatos SEO."
              />
            </div>
          </div>
        </Surface>

        {/* Constructor de Fases / Tiers */}
        <Surface elevation="low" className="space-y-5 p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
                2. Fases de boletos y precios (auto-advance)
              </h2>
              <p className="m-0 text-xs text-[var(--ev-secondary)]">
                Al agotarse una fase con auto-advance activo, la siguiente se activa sin intervención manual.
              </p>
            </div>
            <Button
              type="button"
              variant="surface"
              size="sm"
              ripple={false}
              motion="none"
              onClick={addDraftTier}
            >
              + Agregar fase
            </Button>
          </div>

          <div className="space-y-4">
            {tiers.map((tier, idx) => {
              const parsedPreviewCents =
                tier.kind === "cortesia" ? 0 : parsePesosInputToCents(tier.pricePesos);
              return (
                <Surface
                  key={tier.key}
                  elevation="lowest"
                  className="space-y-4 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Chip tone="neutral" mono>
                        Fase #{idx + 1}
                      </Chip>
                      {parsedPreviewCents !== null ? (
                        <span className="ev-tabular text-xs font-semibold text-[var(--ev-secondary)]">
                          {parsedPreviewCents === 0 ? "Gratis ($0.00 MXN)" : formatMxnCents(parsedPreviewCents)}
                        </span>
                      ) : null}
                    </div>
                    {tiers.length > 1 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        ripple={false}
                        motion="none"
                        onClick={() => removeDraftTier(tier.key)}
                      >
                        Quitar fase
                      </Button>
                    ) : null}
                  </div>

                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="min-w-0 sm:col-span-2">
                      <Input
                        ref={(node) => {
                          if (node) tierNameRefs.current.set(tier.key, node);
                          else tierNameRefs.current.delete(tier.key);
                        }}
                        id={`tier-name-${tier.key}`}
                        name={`tierName-${idx}`}
                        label="Nombre de la fase"
                        placeholder="Ej. Fase 1 · Early Bird…"
                        value={tier.name}
                        onChange={(e) => updateDraftTier(tier.key, { name: e.target.value })}
                        error={tierErrors[tier.key]?.name}
                        required
                        autoComplete="off"
                      />
                    </div>

                    <div className="min-w-0">
                      <Select
                        id={`tier-kind-${tier.key}`}
                        name={`tierKind-${idx}`}
                        label="Tipo de boleto"
                        options={STUDIO_TIER_KIND_OPTIONS}
                        value={tier.kind}
                        onChange={(e) => {
                          const nextKind = e.target.value as StudioTierKind;
                          updateDraftTier(tier.key, {
                            kind: nextKind,
                            pricePesos: nextKind === "cortesia" ? "0" : tier.pricePesos,
                          });
                        }}
                      />
                    </div>

                    <div className="min-w-0">
                      <Input
                        ref={(node) => {
                          if (node) tierPriceRefs.current.set(tier.key, node);
                          else tierPriceRefs.current.delete(tier.key);
                        }}
                        id={`tier-price-${tier.key}`}
                        name={`tierPrice-${idx}`}
                        label="Precio (MXN)"
                        placeholder="450.00"
                        value={tier.kind === "cortesia" ? "0" : tier.pricePesos}
                        disabled={tier.kind === "cortesia"}
                        onChange={(e) => updateDraftTier(tier.key, { pricePesos: e.target.value })}
                        error={tierErrors[tier.key]?.price}
                        inputMode="decimal"
                        mono
                        required
                        autoComplete="off"
                      />
                    </div>

                    <div className="min-w-0">
                      <Input
                        ref={(node) => {
                          if (node) tierCapRefs.current.set(tier.key, node);
                          else tierCapRefs.current.delete(tier.key);
                        }}
                        id={`tier-capacity-${tier.key}`}
                        name={`tierCapacity-${idx}`}
                        label="Capacidad (boletos)"
                        placeholder="200"
                        value={tier.capacity}
                        onChange={(e) => updateDraftTier(tier.key, { capacity: e.target.value })}
                        error={tierErrors[tier.key]?.capacity}
                        inputMode="numeric"
                        mono
                        required
                        autoComplete="off"
                      />
                    </div>

                    <div className="min-w-0 sm:col-span-1 lg:col-span-3">
                      <div className="grid gap-3 sm:grid-cols-2">
                        <Switch
                          id={`tier-auto-${tier.key}`}
                          label="Auto-advance al agotarse"
                          description="Activa la siguiente fase al llegar a 0 disponibles."
                          checked={tier.autoAdvance}
                          onChange={(e) => updateDraftTier(tier.key, { autoAdvance: e.target.checked })}
                          haptic={false}
                        />
                        <Switch
                          id={`tier-2x1-${tier.key}`}
                          label="Promoción 2x1 activa"
                          description="Aplica emisión doble automática en checkout."
                          checked={tier.twoForOne}
                          onChange={(e) => updateDraftTier(tier.key, { twoForOne: e.target.checked })}
                          haptic={false}
                        />
                      </div>
                    </div>
                  </div>
                </Surface>
              );
            })}
          </div>
        </Surface>

        <div className="flex flex-wrap items-center justify-end gap-3">
          <Link
            to="/events"
            className="inline-flex min-h-11 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-5 text-sm font-medium text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)]"
          >
            Cancelar
          </Link>
          <Button
            type="submit"
            variant="primary"
            size="lg"
            ripple={false}
            motion="none"
          >
            Crear evento y administrar fases
          </Button>
        </div>
      </form>
    </div>
  );
}
