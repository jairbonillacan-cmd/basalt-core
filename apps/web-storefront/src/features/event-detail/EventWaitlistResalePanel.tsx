/**
 * Oleada 3 / GAP-03 & GAP-04 — Panel lazy de Lista de Espera FIFO y Reventa Oficial Verificada
 * montado bajo demanda desde `/e/$slug` (0 bytes en carga inicial del Storefront).
 */

import { cents, formatMxnCents } from "@eventos/ticketing-domain/money";
import { Banner, Button, Chip, Input, Surface, Tabs, type ButtonAsyncState } from "@eventos/ui";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTurnstileWidget } from "../../utils/turnstile-loader";

export interface EventWaitlistResalePanelProps {
  readonly eventId: string;
  readonly eventSlug: string;
  readonly eventTitle: string;
  readonly soldOutPhases: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly initialTab?: "waitlist" | "resale";
  readonly onAnnounce?: (msg: string) => void;
}

interface PublicResaleListingItem {
  readonly listingId: string;
  readonly tierName: string;
  readonly seatLabel: string | null;
  readonly faceValueCents: number;
  readonly askingPriceCents: number;
  readonly status: string;
}

function resolveApiBaseUrl(): string {
  const configured: unknown = import.meta.env.VITE_API_CORE_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim().replace(/\/+$/, "");
  }
  return "";
}

function extractErrMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object") {
    const errObj: unknown = Reflect.get(payload, "error");
    if (errObj && typeof errObj === "object") {
      const msg = Reflect.get(errObj, "message");
      if (typeof msg === "string" && msg.trim().length > 0) return msg.trim();
    }
  }
  return fallback;
}

function generateIdemKey(prefix: string): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}`;
}

export default function EventWaitlistResalePanel({
  eventId,
  eventSlug,
  eventTitle,
  soldOutPhases,
  initialTab = "waitlist",
  onAnnounce,
}: EventWaitlistResalePanelProps) {
  const [section, setSection] = useState<"waitlist" | "resale">(initialTab);
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const turnstile = useTurnstileWidget({
    action: "waitlist_join",
    enabled: section === "waitlist",
    containerRef: turnstileContainerRef,
  });
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [emailErrorNonce, setEmailErrorNonce] = useState(0);
  const [fullName, setFullName] = useState("");
  const [qty, setQty] = useState("1");
  const [selectedReleaseId, setSelectedReleaseId] = useState(soldOutPhases[0]?.id ?? "");
  const [submittingWaitlist, setSubmittingWaitlist] = useState(false);
  const [waitlistAsyncState, setWaitlistAsyncState] = useState<ButtonAsyncState>("idle");
  const [waitlistFeedback, setWaitlistFeedback] = useState<{
    readonly tone: "success" | "danger" | "info";
    readonly title: string;
    readonly description: string;
  } | null>(null);

  const [resaleLoading, setResaleLoading] = useState(false);
  const [listings, setListings] = useState<readonly PublicResaleListingItem[]>([]);
  const [resaleError, setResaleError] = useState<string | null>(null);
  const [purchasingId, setPurchasingId] = useState<string | null>(null);
  const [resaleFeedback, setResaleFeedback] = useState<{
    readonly tone: "success" | "danger" | "warning";
    readonly title: string;
    readonly description: string;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setResaleLoading(true);
    setResaleError(null);
    const url = `${resolveApiBaseUrl()}/api/v1/events/${encodeURIComponent(eventId)}/resale`;
    void fetch(url, {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted) {
          await res.body?.cancel().catch(() => undefined);
          return;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          setListings([]);
          if (res.status !== 404) {
            setResaleError(
              "No pudimos consultar las entradas en reventa oficial en este momento. Intenta de nuevo.",
            );
          }
          return;
        }
        const payload: unknown = await res.json().catch(() => null);
        const rawList: unknown =
          payload && typeof payload === "object" ? Reflect.get(payload, "listings") : null;
        if (Array.isArray(rawList)) {
          const parsed: PublicResaleListingItem[] = [];
          for (const item of rawList) {
            if (!item || typeof item !== "object") continue;
            const listingId = Reflect.get(item, "listingId");
            const tierName = Reflect.get(item, "tierName");
            const seatLabel = Reflect.get(item, "seatLabel");
            const faceValueCents = Reflect.get(item, "faceValueCents");
            const askingPriceCents = Reflect.get(item, "askingPriceCents");
            if (
              typeof listingId === "string" &&
              typeof tierName === "string" &&
              typeof faceValueCents === "number" &&
              typeof askingPriceCents === "number"
            ) {
              parsed.push({
                listingId,
                tierName,
                seatLabel: typeof seatLabel === "string" ? seatLabel : null,
                faceValueCents,
                askingPriceCents,
                status: "active",
              });
            }
          }
          setListings(parsed);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResaleError("No fue posible consultar entradas de reventa oficial en este momento.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setResaleLoading(false);
      });

    return () => controller.abort();
  }, [eventId]);

  const handleWaitlistSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submittingWaitlist) return;
    setWaitlistFeedback(null);

    const trimmedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmedEmail)) {
      setEmailError("Ingresa un correo electrónico válido.");
      setEmailErrorNonce((n) => n + 1);
      setWaitlistFeedback({
        tone: "danger",
        title: "Correo electrónico inválido",
        description: "Ingresa un correo válido para notificarte si se libera inventario.",
      });
      return;
    }
    setEmailError(undefined);

    const parsedQty = Number.parseInt(qty, 10);
    if (!Number.isSafeInteger(parsedQty) || parsedQty < 1 || parsedQty > 6) {
      setWaitlistFeedback({
        tone: "danger",
        title: "Cantidad fuera de rango",
        description: "Puedes solicitar entre 1 y 6 boletos en lista de espera.",
      });
      return;
    }

    setSubmittingWaitlist(true);
    setWaitlistAsyncState("loading");
    try {
      const headers = new Headers({
        "Content-Type": "application/json",
        Accept: "application/json",
      });
      if (turnstile.token) {
        headers.set("X-Turnstile-Token", turnstile.token);
      }

      const res = await fetch(
        `${resolveApiBaseUrl()}/api/v1/events/${encodeURIComponent(eventId)}/waitlist`,
        {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify({
            email: trimmedEmail,
            qty: parsedQty,
            ...(selectedReleaseId ? { releaseId: selectedReleaseId } : {}),
            ...(fullName.trim().length > 0 ? { fullName: fullName.trim() } : {}),
          }),
        },
      );
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setWaitlistAsyncState("idle");
        setWaitlistFeedback({
          tone: "danger",
          title: "No pudimos registrarte en la lista de espera",
          description: extractErrMessage(payload, "Intenta nuevamente en unos segundos."),
        });
        return;
      }

      const posRaw: unknown =
        payload && typeof payload === "object" ? Reflect.get(payload, "position") : null;
      const posLabel = typeof posRaw === "number" ? ` · Posición #${posRaw}` : "";
      const msg = `Te avisaremos a ${trimmedEmail} en orden de llegada si se liberan boletos para ${eventTitle}${posLabel}.`;
      setWaitlistAsyncState("success");
      window.setTimeout(() => setWaitlistAsyncState("idle"), 2000);
      setWaitlistFeedback({
        tone: "success",
        title: "Registrado en lista de espera",
        description: msg,
      });
      onAnnounce?.(msg);
      setEmail("");
      setFullName("");
      turnstile.reset();
    } catch {
      setWaitlistAsyncState("idle");
      setWaitlistFeedback({
        tone: "danger",
        title: "Error de conexión",
        description: "No pudimos comunicarnos con el servidor. Intenta de nuevo.",
      });
    } finally {
      setSubmittingWaitlist(false);
    }
  };

  const handlePurchaseResale = async (listing: PublicResaleListingItem) => {
    if (purchasingId) return;
    setPurchasingId(listing.listingId);
    setResaleFeedback(null);
    try {
      const res = await fetch(
        `${resolveApiBaseUrl()}/api/v1/resale/${encodeURIComponent(listing.listingId)}/purchase`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "Idempotency-Key": generateIdemKey(`resale-${listing.listingId.slice(0, 8)}`),
          },
          body: JSON.stringify({
            buyerName: "Comprador verificado",
            expectedAskingPriceCents: listing.askingPriceCents,
            paymentMethod: "spei",
          }),
        },
      );
      const payload: unknown = await res.json().catch(() => null);
      if (res.status === 401) {
        setResaleFeedback({
          tone: "warning",
          title: "Inicia sesión para comprar en reventa oficial",
          description: "Necesitas una cuenta verificada para rotar el código QR a tu nombre.",
        });
        return;
      }
      if (!res.ok) {
        setResaleFeedback({
          tone: "danger",
          title: "No se pudo reservar esta entrada",
          description: extractErrMessage(payload, "Esta entrada ya no está disponible."),
        });
        return;
      }
      setListings((prev) => prev.filter((item) => item.listingId !== listing.listingId));
      setResaleFeedback({
        tone: "success",
        title: "Reserva de reventa oficial creada",
        description: `Apartamos "${listing.tierName}" por ${formatMxnCents(cents(listing.askingPriceCents))}. Al liquidarse el pago se rotará el código QR automáticamente.`,
      });
    } catch {
      setResaleFeedback({
        tone: "danger",
        title: "Error de conexión",
        description: "No pudimos conectar con el servicio de reventa oficial.",
      });
    } finally {
      setPurchasingId(null);
    }
  };

  return (
    <Surface
      elevation="low"
      data-testid="event-waitlist-resale-panel"
      className="ev-stage-enter min-w-0 space-y-4 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs<"waitlist" | "resale">
          label="Lista de espera o reventa oficial"
          size="sm"
          value={section}
          onChange={setSection}
          items={[
            { value: "waitlist", label: "Lista de espera", testId: "tab-waitlist-btn" },
            {
              value: "resale",
              label: "Reventa oficial",
              badge: String(listings.length),
              testId: "tab-resale-btn",
            },
          ]}
        />
        {section === "resale" ? <Chip tone="neutral">Precio nominal</Chip> : null}
      </div>

      {section === "waitlist" ? (
        <form
          onSubmit={(e) => {
            void handleWaitlistSubmit(e);
          }}
          className="space-y-3"
          noValidate
        >
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            Regístrate sin costo. Si se liberan boletos de fases agotadas te enviaremos un enlace
            exclusivo por 30 minutos respetando orden de llegada.
          </p>

          {waitlistFeedback ? (
            <Banner
              tone={waitlistFeedback.tone}
              title={waitlistFeedback.title}
              description={waitlistFeedback.description}
              onDismiss={() => setWaitlistFeedback(null)}
            />
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              id="waitlist-email-input"
              name="email"
              type="email"
              autoComplete="email"
              label="Correo electrónico"
              placeholder="tu@correo.mx"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (emailError) setEmailError(undefined);
              }}
              error={emailError}
              errorNonce={emailErrorNonce}
            />
            <Input
              id="waitlist-name-input"
              name="fullName"
              autoComplete="name"
              label="Nombre (opcional)"
              placeholder="Ana Sofía Martínez"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {soldOutPhases.length > 0 ? (
              <div className="min-w-0 space-y-1">
                <label
                  htmlFor="waitlist-release-select"
                  className="block text-xs font-medium text-[var(--ev-secondary)]"
                >
                  Fase agotada
                </label>
                <select
                  id="waitlist-release-select"
                  value={selectedReleaseId}
                  onChange={(e) => setSelectedReleaseId(e.target.value)}
                  className="min-h-11 w-full rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-3 text-sm text-[var(--ev-on-bg)]"
                >
                  {soldOutPhases.map((phase) => (
                    <option key={phase.id} value={phase.id}>
                      {phase.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <Input
              id="waitlist-qty-input"
              name="qty"
              type="number"
              min={1}
              max={6}
              label="Cantidad (1 a 6)"
              value={qty}
              onChange={(e) => setQty(e.target.value)}
            />
          </div>

          <div ref={turnstileContainerRef} className="min-h-0" />

          <Button
            type="submit"
            variant="primary"
            size="md"
            shape="pill"
            depth="bright"
            motion="spring-pop"
            ripple
            asyncState={waitlistAsyncState}
            loadingText="Registrando…"
            successText="Registrado"
            disabled={submittingWaitlist}
            data-testid="waitlist-submit-btn"
          >
            Unirme a la lista de espera
          </Button>
        </form>
      ) : (
        <div className="space-y-3" data-testid="resale-listings-section">
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            Boletos verificados de asistentes que no podrán asistir. Precio garantizado al valor
            nominal o menor, con código QR nuevo emitido al instante.
          </p>

          {resaleFeedback ? (
            <Banner
              tone={resaleFeedback.tone}
              title={resaleFeedback.title}
              description={resaleFeedback.description}
              onDismiss={() => setResaleFeedback(null)}
            />
          ) : null}

          {resaleError ? (
            <p className="m-0 text-xs text-[var(--ev-danger)]">{resaleError}</p>
          ) : resaleLoading ? (
            <p className="m-0 text-xs text-[var(--ev-muted)]">Buscando entradas verificadas…</p>
          ) : listings.length === 0 ? (
            <p className="m-0 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3 text-xs text-[var(--ev-secondary)]">
              No hay entradas en reventa oficial en este momento. Únete a la lista de espera para
              recibir aviso en cuanto alguien publique un boleto.
            </p>
          ) : (
            <ul role="list" className="m-0 list-none space-y-2.5 p-0">
              {listings.map((item) => (
                <li
                  key={item.listingId}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                      {item.tierName}
                    </p>
                    <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
                      {item.seatLabel ? `${item.seatLabel} · ` : ""}
                      Valor original {formatMxnCents(cents(item.faceValueCents))}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="ev-tabular text-sm font-bold text-[var(--ev-on-bg)]">
                      {formatMxnCents(cents(item.askingPriceCents))}
                    </span>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      shape="pill"
                      disabled={purchasingId === item.listingId}
                      data-testid={`buy-resale-${item.listingId}`}
                      onClick={() => {
                        void handlePurchaseResale(item);
                      }}
                    >
                      {purchasingId === item.listingId ? "Reservando…" : "Comprar"}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {resaleFeedback?.tone === "warning" ? (
            <a
              href={`/login?redirectTo=${encodeURIComponent(`/e/${eventSlug}`)}`}
              className="inline-flex min-h-11 items-center text-xs font-semibold text-[var(--ev-on-bg)] underline"
            >
              Ir a iniciar sesión →
            </a>
          ) : null}
        </div>
      )}
    </Surface>
  );
}
