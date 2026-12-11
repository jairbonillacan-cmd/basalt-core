import { createFileRoute } from "@tanstack/react-router";
import {
  Banner,
  Button,
  Chip,
  ChoiceGroup,
  CopyButton,
  Divider,
  Input,
  PhoneInput,
  Select,
  StepIndicator,
  Surface,
  TrustTierBadge,
  type ButtonAsyncState,
  type ChoiceOption,
} from "@eventos/ui";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  MX_CITY_OPTIONS,
  ONBOARDING_STEPS,
  ORG_CATEGORY_OPTIONS,
  SAT_TAX_REGIME_OPTIONS,
  TRUST_TIER_COMPARISON,
  extractOnboardingApiError,
  parseOnboardingOrgFromResponse,
  resolveApiCoreBaseUrl,
  slugifyOrganizationName,
  trustTierToBadgeLevel,
  validateMexicanRfc,
  validateOrgDisplayName,
  validateOrgSlug,
  type GatewayConnectionUiState,
  type GatewayProvider,
  type OnboardingOrgState,
  type OnboardingStepIndex,
  type SelectedTierGoal,
} from "../features/onboarding/onboarding-model";

import { resolveStorefrontBaseUrl } from "../utils/external-urls";

interface FeedbackBannerState {
  readonly tone: "info" | "success" | "warning" | "danger";
  readonly title: string;
  readonly description: string;
  readonly requiresLogin?: boolean | undefined;
}

const TIER_GOAL_CHOICES: readonly ChoiceOption<SelectedTierGoal>[] = [
  { value: "tier_1", label: "Tier 1 · Solo gratis", badge: "0 min" },
  { value: "tier_2", label: "Tier 2 · Cobro directo", badge: "Recomendado" },
  { value: "tier_3", label: "Tier 3 · Enterprise", badge: "Dominio propio" },
];

function isTrustedGatewayAuthorizeUrl(raw: unknown, provider: GatewayProvider): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return false;
    if (provider === "stripe_connect") {
      return parsed.hostname === "connect.stripe.com";
    }
    return parsed.hostname === "auth.mercadopago.com.mx" || parsed.hostname === "auth.mercadopago.com";
  } catch {
    return false;
  }
}

function ShieldIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

export const Route = createFileRoute("/onboarding")({
  head: () => ({
    meta: [
      { title: "Onboarding B2B y Trust Tiers | eventos.now Studio" },
      {
        name: "description",
        content:
          "Activa tu organización en eventos.now Studio en 3 pasos: creación en Tier 1 gratis, revisión de Trust Tiers 1–3 y conexión no custodia de Stripe Connect Express o Mercado Pago OAuth.",
      },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioOnboardingPage,
});

function StudioOnboardingPage() {
  const apiBase = resolveApiCoreBaseUrl();

  const [step, setStep] = useState<OnboardingStepIndex>(0);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const [banner, setBanner] = useState<FeedbackBannerState | null>(null);

  // Paso 1: Crear Organización (Tier 1)
  const [displayName, setDisplayName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);
  const [city, setCity] = useState("cdmx");
  const [category, setCategory] = useState("musica");
  const [supportWhatsapp, setSupportWhatsapp] = useState("");

  const [nameTouched, setNameTouched] = useState(false);
  const [slugTouched, setSlugTouched] = useState(false);
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [slugError, setSlugError] = useState<string | undefined>(undefined);
  const [createSubmitState, setCreateSubmitState] = useState<ButtonAsyncState>("idle");

  // Estado persistido de organización creada
  const [organization, setOrganization] = useState<OnboardingOrgState | null>(null);

  // Paso 2: Selector de Trust Tiers 1-3
  const [selectedTierGoal, setSelectedTierGoal] = useState<SelectedTierGoal>("tier_2");

  // Paso 3: Pasarelas Stripe Connect Express + Mercado Pago OAuth + KYC Fiscal MX
  const [gateways, setGateways] = useState<Record<GatewayProvider, GatewayConnectionUiState>>({
    stripe_connect: { status: "idle" },
    mercadopago: { status: "idle" },
  });
  const [connectingProvider, setConnectingProvider] = useState<GatewayProvider | null>(null);

  const [legalName, setLegalName] = useState("");
  const [rfc, setRfc] = useState("");
  const [taxRegimeCode, setTaxRegimeCode] = useState("601");
  const [rfcTouched, setRfcTouched] = useState(false);
  const [legalNameTouched, setLegalNameTouched] = useState(false);
  const [rfcError, setRfcError] = useState<string | undefined>(undefined);
  const [legalNameError, setLegalNameError] = useState<string | undefined>(undefined);
  const [kycSubmitState, setKycSubmitState] = useState<ButtonAsyncState>("idle");

  const stepHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const slugInputRef = useRef<HTMLInputElement | null>(null);
  const legalNameInputRef = useRef<HTMLInputElement | null>(null);
  const rfcInputRef = useRef<HTMLInputElement | null>(null);
  const hasNavigatedRef = useRef(false);

  // Mover foco al encabezado del paso al cambiar de paso dinámicamente (Modern Web Guidance §11)
  useEffect(() => {
    if (!hasNavigatedRef.current) {
      hasNavigatedRef.current = true;
      return;
    }
    stepHeadingRef.current?.focus();
    const activeMeta = ONBOARDING_STEPS[step];
    if (activeMeta) {
      setLiveAnnouncement(`Paso ${step + 1} de 3: ${activeMeta.title}`);
    }
  }, [step]);

  const goToStep = (nextStep: OnboardingStepIndex) => {
    setBanner(null);
    setStep(nextStep);
  };

  const handleDisplayNameChange = (nextValue: string) => {
    setDisplayName(nextValue);
    if (!slugManuallyEdited) {
      const suggested = slugifyOrganizationName(nextValue);
      setSlug(suggested);
      if (slugError) {
        setSlugError(validateOrgSlug(suggested));
      }
    }
    if (nameError) {
      setNameError(validateOrgDisplayName(nextValue));
    }
  };

  const handleSlugChange = (nextValue: string) => {
    const cleaned = nextValue.toLowerCase().replace(/\s+/g, "-");
    setSlugManuallyEdited(true);
    setSlug(cleaned);
    if (slugError) {
      setSlugError(validateOrgSlug(cleaned));
    }
  };

  const handleCreateOrgSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBanner(null);

    const nextNameError = validateOrgDisplayName(displayName);
    const nextSlugError = validateOrgSlug(slug);
    setNameTouched(true);
    setSlugTouched(true);
    setNameError(nextNameError);
    setSlugError(nextSlugError);

    if (nextNameError) {
      nameInputRef.current?.focus();
      setLiveAnnouncement(`Error en nombre de organización: ${nextNameError}`);
      return;
    }
    if (nextSlugError) {
      slugInputRef.current?.focus();
      setLiveAnnouncement(`Error en enlace público: ${nextSlugError}`);
      return;
    }

    setCreateSubmitState("loading");
    try {
      const res = await fetch(`${apiBase}/api/v1/orgs`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          displayName: displayName.trim(),
          slug: slug.trim().toLowerCase(),
          city,
          category,
          ...(supportWhatsapp.trim().length > 0 ? { supportWhatsapp: supportWhatsapp.trim() } : {}),
        }),
      });

      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setCreateSubmitState("idle");
        const apiErr = extractOnboardingApiError(
          payload,
          "No fue posible crear tu organización. Verifica tu sesión e intenta nuevamente.",
        );
        if (apiErr.code === "ORG_SLUG_TAKEN") {
          setSlugError(apiErr.message);
          slugInputRef.current?.focus();
          return;
        }
        setBanner({
          tone: res.status === 401 || res.status === 403 ? "warning" : "danger",
          title:
            res.status === 401
              ? "Inicia sesión para continuar"
              : res.status === 403
                ? "Verificación de cuenta requerida"
                : "No pudimos crear tu organización",
          description: apiErr.message,
          ...(res.status === 401 ? { requiresLogin: true } : {}),
        });
        return;
      }

      const parsedOrg = parseOnboardingOrgFromResponse(payload);
      if (!parsedOrg) {
        setCreateSubmitState("idle");
        setBanner({
          tone: "danger",
          title: "Respuesta inesperada del servidor",
          description: "Intenta crear tu organización nuevamente en unos segundos.",
        });
        return;
      }

      setOrganization(parsedOrg);
      setCreateSubmitState("success");
      setStep(1);
      setBanner({
        tone: "success",
        title: `Organización "${parsedOrg.displayName}" activa en Tier 1`,
        description:
          "Ya puedes publicar eventos gratuitos de inmediato. Revisa los Trust Tiers para habilitar cobros directos.",
      });
    } catch {
      setCreateSubmitState("idle");
      setBanner({
        tone: "danger",
        title: "Error de conexión",
        description:
          "No pudimos contactar a api.eventos.now. Verifica tu conexión e intenta de nuevo.",
      });
    }
  };

  const handleConnectGateway = async (provider: GatewayProvider) => {
    setBanner(null);
    if (!organization) {
      setBanner({
        tone: "warning",
        title: "Primero crea tu organización",
        description:
          "Completa el Paso 1 para asignar el rol owner antes de vincular una pasarela no custodia.",
      });
      return;
    }

    setConnectingProvider(provider);
    try {
      const res = await fetch(`${apiBase}/api/v1/orgs/${organization.id}/payments/connect`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider,
          returnPath: "/onboarding",
        }),
      });

      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const apiErr = extractOnboardingApiError(
          payload,
          "No fue posible iniciar la conexión con la pasarela.",
        );
        if (apiErr.code === "STEP_UP_REQUIRED") {
          setBanner({
            tone: "warning",
            title: "Reautenticación reciente requerida (Step-Up)",
            description:
              "Por seguridad financiera (ADR-006), confirma tu identidad con Passkey o código OTP (< 10 min) antes de conectar Stripe Connect o Mercado Pago.",
          });
        } else {
          setBanner({
            tone: "danger",
            title: "Conexión de pasarela denegada",
            description: apiErr.message,
          });
        }
        return;
      }

      const authUrlRaw: unknown =
        payload && typeof payload === "object" ? Reflect.get(payload, "authorizationUrl") : null;
      const safeAuthorizeUrl = isTrustedGatewayAuthorizeUrl(authUrlRaw, provider)
        ? authUrlRaw
        : undefined;
      const providerLabel =
        provider === "stripe_connect" ? "Stripe Connect Express" : "Mercado Pago OAuth";

      if (!safeAuthorizeUrl) {
        setBanner({
          tone: "danger",
          title: `Enlace OAuth no confiable para ${providerLabel}`,
          description:
            "El servidor devolvió una URL de autorización inválida o fuera de los dominios oficiales permitidos.",
        });
        setLiveAnnouncement(`Se bloqueó un enlace de autorización inválido para ${providerLabel}.`);
        return;
      }

      setGateways((prev) => ({
        ...prev,
        [provider]: {
          status: "redirecting",
          authorizationUrl: safeAuthorizeUrl,
        },
      }));

      setBanner({
        tone: "success",
        title: `Handshake seguro listo para ${providerLabel}`,
        description:
          "Generamos un estado OAuth firmado HMAC-SHA256 con cookie HttpOnly (vigencia 10 minutos). Continúa en el portal oficial para autorizar tu cuenta.",
      });
      setLiveAnnouncement(`Autorización OAuth armada para ${providerLabel}.`);
    } catch {
      setBanner({
        tone: "danger",
        title: "Error de red al conectar pasarela",
        description: "No pudimos iniciar el flujo OAuth. Intenta de nuevo en unos instantes.",
      });
    } finally {
      setConnectingProvider(null);
    }
  };

  const handleSubmitKyc = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBanner(null);

    const trimmedLegal = legalName.trim();
    const nextLegalErr =
      trimmedLegal.length < 2 || trimmedLegal.length > 150
        ? "Ingresa tu razón social o nombre fiscal completo (2 a 150 caracteres)."
        : undefined;
    const nextRfcErr = validateMexicanRfc(rfc);

    setLegalNameTouched(true);
    setRfcTouched(true);
    setLegalNameError(nextLegalErr);
    setRfcError(nextRfcErr);

    if (nextLegalErr) {
      legalNameInputRef.current?.focus();
      return;
    }
    if (nextRfcErr) {
      rfcInputRef.current?.focus();
      return;
    }

    if (!organization) {
      setBanner({
        tone: "warning",
        title: "Primero crea tu organización",
        description: "Regresa al Paso 1 para registrar tu organización antes de enviar RFC y KYC.",
      });
      return;
    }

    setKycSubmitState("loading");
    try {
      const res = await fetch(`${apiBase}/api/v1/orgs/${organization.id}/kyc`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          legalName: trimmedLegal,
          rfc: rfc.trim().toUpperCase(),
          taxRegimeCode,
          identityVerificationToken: `studio_kyc_session_${organization.id.slice(0, 8)}`,
        }),
      });
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setKycSubmitState("idle");
        const apiErr = extractOnboardingApiError(
          payload,
          "No fue posible registrar tus datos fiscales y KYC.",
        );
        setBanner({
          tone: apiErr.code === "STEP_UP_REQUIRED" ? "warning" : "danger",
          title:
            apiErr.code === "STEP_UP_REQUIRED"
              ? "Reautenticación requerida (Step-Up)"
              : "Verificación fiscal rechazada",
          description: apiErr.message,
        });
        return;
      }

      const updatedOrg = parseOnboardingOrgFromResponse(payload);
      if (updatedOrg) {
        setOrganization(updatedOrg);
      }
      setKycSubmitState("success");
      setBanner({
        tone: "success",
        title: "Datos fiscales MX y KYC enviados",
        description:
          updatedOrg?.trustTier === "tier_2"
            ? "¡Listo! Tu organización promovió a Trust Tier 2 y ya puede publicar eventos de pago."
            : "RFC registrado de forma cifrada. Conecta Stripe Connect Express o Mercado Pago para desbloquear Tier 2.",
      });
    } catch {
      setKycSubmitState("idle");
      setBanner({
        tone: "danger",
        title: "Error de conexión",
        description: "No pudimos enviar tus datos fiscales en este momento.",
      });
    }
  };

  const activeTierLevel = organization ? trustTierToBadgeLevel(organization.trustTier) : 1;
  const activeTierSpec =
    TRUST_TIER_COMPARISON.find((item) => item.id === selectedTierGoal) ?? TRUST_TIER_COMPARISON[1]!;
  const previewSlug = slug.trim().length > 0 ? slug.trim().toLowerCase() : "tu-productora";

  return (
    <div className="space-y-6 pb-8">
      {/* Región aria-live única para transiciones de pasos y confirmaciones */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      {/* Encabezado operativo Promoter Studio (0ms motion) */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone="neutral">Onboarding Self-Serve B2B</Chip>
            <Chip tone="live" liveDot>
              Studio 0ms
            </Chip>
          </div>
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-3xl"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Activa tu organización y cobros no custodios
          </h1>
          <p className="m-0 max-w-2xl text-sm leading-relaxed text-[var(--ev-secondary)]">
            Empieza publicando eventos gratuitos en{" "}
            <strong className="font-semibold text-[var(--ev-on-bg)]">Tier 1</strong> al instante y
            desbloquea boletos de pago en{" "}
            <strong className="font-semibold text-[var(--ev-on-bg)]">Tier 2</strong> conectando
            Stripe Connect Express o Mercado Pago OAuth directo a tu cuenta.
          </p>
        </div>

        <div className="flex min-w-0 max-w-full flex-col items-start gap-2 sm:max-w-xs sm:items-end">
          <TrustTierBadge tier={activeTierLevel} variant="pill" />
          {organization ? (
            <p className="m-0 max-w-full text-xs text-[var(--ev-muted)] [overflow-wrap:anywhere] sm:text-right">
              Org activa:{" "}
              <span className="font-semibold text-[var(--ev-on-bg)]">{organization.displayName}</span>
            </p>
          ) : (
            <p className="ev-tabular m-0 text-xs text-[var(--ev-muted)]">
              Sin espera manual · 0 ms
            </p>
          )}
        </div>
      </div>

      {/* Indicador accesible de 3 pasos */}
      <Surface elevation="low" className="p-4 sm:p-5">
        <StepIndicator
          steps={ONBOARDING_STEPS}
          currentIndex={step}
          label="Pasos de activación B2B"
        />
        <div
          role="group"
          aria-label="Navegación directa entre pasos de onboarding"
          className="mt-4 flex flex-wrap gap-2 border-t border-[var(--ev-outline-variant)] pt-4"
        >
          {ONBOARDING_STEPS.map((item, idx) => {
            const stepIdx = idx as OnboardingStepIndex;
            const isActive = step === stepIdx;
            return (
              <Button
                key={item.id}
                type="button"
                size="sm"
                variant={isActive ? "primary" : "surface"}
                ripple={false}
                motion="none"
                aria-pressed={isActive}
                onClick={() => goToStep(stepIdx)}
              >
                {`${idx + 1}. ${item.title}`}
              </Button>
            );
          })}
        </div>
      </Surface>

      {banner ? (
        <Banner
          tone={banner.tone}
          title={banner.title}
          description={banner.description}
          action={
            banner.requiresLogin ? (
              <a
                href={`${resolveStorefrontBaseUrl()}/login?returnTo=${encodeURIComponent(
                  typeof window !== "undefined" ? window.location.href : "",
                )}`}
                data-testid="onboarding-login-cta"
                className="ev-btn inline-flex min-h-11 items-center rounded-full bg-[var(--ev-primary)] px-4 py-2 text-xs font-semibold text-[var(--ev-on-primary)] no-underline"
              >
                Iniciar sesión en eventos.now
              </a>
            ) : undefined
          }
          onDismiss={() => setBanner(null)}
        />
      ) : null}

      {/* PASO 1 — Crear Organización (Tier 1 inmediato) */}
      {step === 0 ? (
        <Surface elevation="low" className="p-5 sm:p-7">
          <form
            id="onboarding-create-org-form"
            method="POST"
            aria-labelledby="step-1-heading"
            noValidate
            onSubmit={handleCreateOrgSubmit}
            className="space-y-6"
          >
            <div className="space-y-1">
              <h2
                id="step-1-heading"
                ref={stepHeadingRef}
                tabIndex={-1}
                className="m-0 text-xl font-bold tracking-tight text-[var(--ev-on-bg)] outline-none"
              >
                Paso 1 · Crea tu organización (Tier 1 inmediato)
              </h2>
              <p className="m-0 text-sm text-[var(--ev-secondary)]">
                Tu usuario verificado recibirá el rol <code className="font-mono text-xs text-[var(--ev-on-bg)]">owner</code>{" "}
                y tu perfil público quedará reservado en{" "}
                <code className="font-mono text-xs text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
                  eventos.now/o/{previewSlug}
                </code>
                .
              </p>
            </div>

            <div className="grid gap-5 md:grid-cols-2">
              <div className="min-w-0">
                <Input
                  ref={nameInputRef}
                  id="org-display-name"
                  name="displayName"
                  label="Nombre de tu productora, club o festival"
                  placeholder="Ej. Solaris Producciones MX"
                  value={displayName}
                  onChange={(e) => handleDisplayNameChange(e.target.value)}
                  onBlur={() => {
                    if (displayName.length > 0 || nameTouched) {
                      setNameTouched(true);
                      setNameError(validateOrgDisplayName(displayName));
                    }
                  }}
                  required
                  minLength={2}
                  maxLength={100}
                  autoComplete="organization"
                  enterKeyHint="next"
                  hint="Entre 2 y 100 caracteres. Visible para compradores en boletos y tu perfil /o/slug."
                  hintPosition="top"
                  error={nameTouched ? nameError : undefined}
                />
              </div>

              <div className="min-w-0 space-y-2">
                <Input
                  ref={slugInputRef}
                  id="org-slug"
                  name="slug"
                  label="Enlace público (/o/slug)"
                  placeholder="solaris-mx"
                  value={slug}
                  onChange={(e) => handleSlugChange(e.target.value)}
                  onBlur={() => {
                    if (slug.length > 0 || slugTouched) {
                      setSlugTouched(true);
                      setSlugError(validateOrgSlug(slug));
                    }
                  }}
                  required
                  minLength={3}
                  maxLength={64}
                  pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="next"
                  mono
                  hint="3 a 64 caracteres: minúsculas, números y guiones. Rutas del sistema están reservadas."
                  hintPosition="top"
                  error={slugTouched ? slugError : undefined}
                />

                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3 py-2 text-xs">
                  <span className="min-w-0 font-mono text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                    https://eventos.now/o/
                    <strong className="font-semibold text-[var(--ev-on-bg)]">{previewSlug}</strong>
                  </span>
                  <CopyButton
                    value={`https://eventos.now/o/${previewSlug}`}
                    label="Copiar"
                    copiedLabel="Copiado"
                  />
                </div>
              </div>

              <div className="min-w-0">
                <Select
                  id="org-city"
                  name="city"
                  label="Ciudad principal en México"
                  options={MX_CITY_OPTIONS}
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
                  required
                  hint="Determina tu plaza inicial en el catálogo local de descubrimiento SEO."
                />
              </div>

              <div className="min-w-0">
                <Select
                  id="org-category"
                  name="category"
                  label="Categoría principal de eventos"
                  options={ORG_CATEGORY_OPTIONS}
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  required
                  hint="Puedes publicar eventos de cualquier categoría más adelante."
                />
              </div>

              <div className="min-w-0 md:col-span-2">
                <PhoneInput
                  label="WhatsApp de soporte al asistente (opcional)"
                  value={supportWhatsapp}
                  onChange={setSupportWhatsapp}
                  defaultCountry="MX"
                  hint="Formato E.164 México (+52). Nunca se expone en logs ni en auditoría."
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-5">
              <p className="m-0 text-xs text-[var(--ev-muted)]">
                Arrancas en <strong className="text-[var(--ev-on-bg)]">Tier 1</strong> (eventos
                gratuitos hasta <span className="ev-tabular">500</span> registros sin espera).
              </p>

              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="surface"
                  size="md"
                  ripple={false}
                  motion="none"
                  onClick={() => goToStep(1)}
                >
                  Ver comparativa Trust Tiers
                </Button>

                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  ripple={false}
                  motion="none"
                  asyncState={createSubmitState}
                  loadingText="Creando organización…"
                  successText="Organización creada"
                >
                  Crear organización y continuar
                </Button>
              </div>
            </div>
          </form>
        </Surface>
      ) : null}

      {/* PASO 2 — Comparativa y selección de Trust Tiers 1–3 */}
      {step === 1 ? (
        <Surface elevation="low" className="space-y-6 p-5 sm:p-7">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1 space-y-1">
              <h2
                id="step-2-heading"
                ref={stepHeadingRef}
                tabIndex={-1}
                className="m-0 text-xl font-bold tracking-tight text-[var(--ev-on-bg)] outline-none"
              >
                Paso 2 · Revisa tus Trust Tiers 1–3
              </h2>
              <p className="m-0 text-sm text-[var(--ev-secondary)]">
                Modelo progresivo antifraude: publicas gratis en cero minutos y habilitas cobros
                directos no custodios al verificar KYC y pasarela.
              </p>
            </div>
            {organization ? (
              <TrustTierBadge tier={trustTierToBadgeLevel(organization.trustTier)} variant="pill" />
            ) : null}
          </div>

          {/* Tarjetas oficiales TrustTierBadge v2.2.0 */}
          <div className="grid gap-4 md:grid-cols-3">
            <TrustTierBadge tier={1} variant="card" />
            <TrustTierBadge tier={2} variant="card" />
            <TrustTierBadge tier={3} variant="card" />
          </div>

          {/* Selector interactivo accesible (radiogroup) */}
          <div className="space-y-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                Selecciona el nivel con el que quieres operar hoy
              </h3>
              <ChoiceGroup<SelectedTierGoal>
                label="Seleccionar objetivo de Trust Tier"
                options={TIER_GOAL_CHOICES}
                value={selectedTierGoal}
                onChange={setSelectedTierGoal}
                haptic={false}
              />
            </div>

            <div className="grid gap-3 border-t border-[var(--ev-outline-variant)] pt-3 text-sm sm:grid-cols-2">
              <div className="min-w-0 space-y-1">
                <p className="m-0 text-xs font-semibold uppercase tracking-wider text-[var(--ev-muted)]">
                  Regla de cobro
                </p>
                <p className="m-0 font-medium text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
                  {activeTierSpec.paidTickets}
                </p>
              </div>
              <div className="min-w-0 space-y-1">
                <p className="m-0 text-xs font-semibold uppercase tracking-wider text-[var(--ev-muted)]">
                  Requisitos y beneficios
                </p>
                <p className="m-0 text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                  {activeTierSpec.requirements} · {activeTierSpec.extras}
                </p>
              </div>
            </div>
          </div>

          {/* Tabla comparativa semántica accesible con scroll seguro */}
          <div
            tabIndex={0}
            role="region"
            aria-label="Comparativa detallada de Trust Tiers 1 a 3"
            className="overflow-x-auto rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)]"
          >
            <table className="w-full min-w-[36rem] border-collapse text-left text-sm">
              <caption className="sr-only">
                Comparativa detallada de límites, tiempos y requisitos entre Trust Tier 1, Tier 2 y
                Tier 3 en eventos.now
              </caption>
              <thead>
                <tr className="border-b border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-xs font-semibold uppercase tracking-wide text-[var(--ev-muted)]">
                  <th scope="col" className="px-4 py-3">
                    Nivel
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Activación
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Boletos de pago
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Límite operativo
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--ev-outline-variant)]">
                {TRUST_TIER_COMPARISON.map((row) => (
                  <tr
                    key={row.id}
                    className={
                      selectedTierGoal === row.id
                        ? "bg-[var(--ev-surface-high)] text-[var(--ev-on-bg)]"
                        : "bg-transparent text-[var(--ev-secondary)]"
                    }
                  >
                    <th scope="row" className="px-4 py-3 font-semibold text-[var(--ev-on-bg)]">
                      {row.title}
                    </th>
                    <td className="ev-tabular px-4 py-3">{row.activationTime}</td>
                    <td className="px-4 py-3">{row.paidTickets}</td>
                    <td className="ev-tabular px-4 py-3">{row.openSalesCap}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {selectedTierGoal === "tier_1" ? (
            <Banner
              tone="info"
              title="Protección activa en Tier 1"
              description="Puedes publicar eventos gratuitos de inmediato. Si intentas publicar un boleto con precio > $0 MXN antes de activar Tier 2, el API responderá HTTP 403 TIER_PAYMENTS_LOCKED."
            />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-5">
            <Button
              type="button"
              variant="surface"
              size="md"
              ripple={false}
              motion="none"
              onClick={() => goToStep(0)}
            >
              Volver a organización
            </Button>

            <div className="flex flex-wrap items-center gap-3">
              {selectedTierGoal === "tier_1" ? (
                <a
                  href="/"
                  className="ev-btn min-h-11 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-strong)] bg-transparent px-4.5 py-2.5 text-sm font-medium text-[var(--ev-on-bg)] no-underline"
                >
                  Continuar al Dashboard (Tier 1)
                </a>
              ) : null}

              <Button
                type="button"
                variant="primary"
                size="lg"
                ripple={false}
                motion="none"
                onClick={() => goToStep(2)}
              >
                {selectedTierGoal === "tier_3"
                  ? "Conectar pasarela y registrar RFC"
                  : "Continuar a conectar pasarelas"}
              </Button>
            </div>
          </div>
        </Surface>
      ) : null}

      {/* PASO 3 — Conectar Stripe Connect Express / Mercado Pago OAuth + KYC Fiscal MX */}
      {step === 2 ? (
        <div className="space-y-6">
          <Surface elevation="low" className="space-y-6 p-5 sm:p-7">
            <div className="space-y-1">
              <h2
                id="step-3-heading"
                ref={stepHeadingRef}
                tabIndex={-1}
                className="m-0 text-xl font-bold tracking-tight text-[var(--ev-on-bg)] outline-none"
              >
                Paso 3 · Conecta tus pasarelas no custodias
              </h2>
              <p className="m-0 text-sm text-[var(--ev-secondary)]">
                Los fondos de tus boletos fluyen directo a tu cuenta Stripe Connect o Mercado Pago.
                Todas las credenciales OAuth se cifran en servidor con{" "}
                <code className="font-mono text-xs text-[var(--ev-on-bg)]">AES-256-GCM</code> y AAD
                por organización.
              </p>
            </div>

            <Banner
              tone="info"
              title="Control financiero estricto (RBAC + Step-Up)"
              description="Solo el rol owner con reautenticación reciente (Passkey o código OTP <= 10 min) puede vincular o desconectar pasarelas. Cada acción queda registrada en audit_logs."
            />

            {!organization ? (
              <Banner
                tone="warning"
                title="Aún no has creado tu organización"
                description="Completa primero el Paso 1 para habilitar la conexión de Stripe Connect Express o Mercado Pago OAuth."
                action={
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    ripple={false}
                    motion="none"
                    onClick={() => goToStep(0)}
                  >
                    Ir al Paso 1
                  </Button>
                }
              />
            ) : null}

            {/* Tarjetas de pasarela: Stripe Connect Express y Mercado Pago OAuth */}
            <div className="grid gap-4 lg:grid-cols-2">
              {/* Stripe Connect Express */}
              <div className="flex min-w-0 flex-col justify-between gap-4 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-5">
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="m-0 flex items-center gap-2 text-base font-bold text-[var(--ev-on-bg)]">
                      <ShieldIcon />
                      <span>Stripe Connect Express</span>
                    </h3>
                    <Chip
                      tone={
                        gateways.stripe_connect.status === "connected" ||
                        gateways.stripe_connect.status === "redirecting"
                          ? "live"
                          : "neutral"
                      }
                      liveDot={gateways.stripe_connect.status === "connected"}
                    >
                      {gateways.stripe_connect.status === "connected"
                        ? "Conectado"
                        : gateways.stripe_connect.status === "redirecting"
                          ? "OAuth listo (10m)"
                          : "No conectado"}
                    </Chip>
                  </div>

                  <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
                    Direct Charges con{" "}
                    <strong className="font-semibold text-[var(--ev-on-bg)]">
                      Apple Pay, Google Pay, tarjetas globales y SPEI tarifa fija ($7 MXN + IVA)
                    </strong>
                    . Incluye verificación KYC integrada para desbloquear Tier 2 al confirmar{" "}
                    <code className="font-mono text-xs text-[var(--ev-on-bg)]">charges_enabled</code>{" "}
                    y{" "}
                    <code className="font-mono text-xs text-[var(--ev-on-bg)]">payouts_enabled</code>.
                  </p>
                </div>

                <div className="space-y-2 border-t border-[var(--ev-outline-variant)] pt-4">
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    ripple={false}
                    motion="none"
                    disabled={!organization}
                    loading={connectingProvider === "stripe_connect"}
                    loadingText="Firmando estado OAuth…"
                    onClick={() => void handleConnectGateway("stripe_connect")}
                    className="w-full"
                  >
                    Conectar Stripe Connect Express
                  </Button>

                  {gateways.stripe_connect.authorizationUrl ? (
                    <a
                      href={gateways.stripe_connect.authorizationUrl}
                      rel="noopener noreferrer"
                      className="ev-btn min-h-11 w-full rounded-[var(--ev-radius-sm)] border border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] px-4 py-2 text-center text-sm font-semibold text-[var(--ev-success)] no-underline"
                    >
                      Abrir onboarding en Stripe Connect
                    </a>
                  ) : null}
                </div>
              </div>

              {/* Mercado Pago OAuth */}
              <div className="flex min-w-0 flex-col justify-between gap-4 rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-5">
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="m-0 flex items-center gap-2 text-base font-bold text-[var(--ev-on-bg)]">
                      <LockIcon />
                      <span>Mercado Pago OAuth</span>
                    </h3>
                    <Chip
                      tone={
                        gateways.mercadopago.status === "connected" ||
                        gateways.mercadopago.status === "redirecting"
                          ? "live"
                          : "neutral"
                      }
                      liveDot={gateways.mercadopago.status === "connected"}
                    >
                      {gateways.mercadopago.status === "connected"
                        ? "Conectado"
                        : gateways.mercadopago.status === "redirecting"
                          ? "OAuth listo (10m)"
                          : "No conectado"}
                    </Chip>
                  </div>

                  <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
                    Split no custodio para{" "}
                    <strong className="font-semibold text-[var(--ev-on-bg)]">
                      Saldo Mercado Pago, Meses Sin Intereses (MSI), tarjetas MX y OXXO
                    </strong>
                    . Tus tokens OAuth se cifran con{" "}
                    <code className="font-mono text-xs text-[var(--ev-on-bg)]">AES-256-GCM</code>{" "}
                    (IV 96-bit + HKDF) y jamás se exponen en API ni logs.
                  </p>
                </div>

                <div className="space-y-2 border-t border-[var(--ev-outline-variant)] pt-4">
                  <Button
                    type="button"
                    variant="outline"
                    size="md"
                    ripple={false}
                    motion="none"
                    disabled={!organization}
                    loading={connectingProvider === "mercadopago"}
                    loadingText="Firmando estado OAuth…"
                    onClick={() => void handleConnectGateway("mercadopago")}
                    className="w-full"
                  >
                    Conectar Mercado Pago OAuth
                  </Button>

                  {gateways.mercadopago.authorizationUrl ? (
                    <a
                      href={gateways.mercadopago.authorizationUrl}
                      rel="noopener noreferrer"
                      className="ev-btn min-h-11 w-full rounded-[var(--ev-radius-sm)] border border-[var(--ev-success-bd)] bg-[var(--ev-success-bg)] px-4 py-2 text-center text-sm font-semibold text-[var(--ev-success)] no-underline"
                    >
                      Autorizar en Mercado Pago México
                    </a>
                  ) : null}
                </div>
              </div>
            </div>

            <Divider label="Verificación fiscal México (RFC para Tier 2 y Tier 3)" />

            {/* Formulario fiscal MX (RFC + Razón Social + Régimen SAT) */}
            <form
              id="onboarding-kyc-form"
              method="POST"
              aria-labelledby="kyc-section-heading"
              noValidate
              onSubmit={handleSubmitKyc}
              className="space-y-5"
            >
              <div className="space-y-1">
                <h3
                  id="kyc-section-heading"
                  className="m-0 text-base font-bold text-[var(--ev-on-bg)]"
                >
                  Identidad fiscal SAT (obligatoria para Tier 2 con Mercado Pago y Tier 3)
                </h3>
                <p className="m-0 text-xs text-[var(--ev-secondary)]">
                  Necesaria para emitir tu CFDI 4.0 mensual de comisiones tecnológicas (IVA{" "}
                  <span className="ev-tabular">16%</span>) y habilitar dominios personalizados en
                  Tier 3.
                </p>
              </div>

              <div className="grid gap-4 md:grid-cols-3">
                <div className="min-w-0">
                  <Input
                    ref={legalNameInputRef}
                    id="org-legal-name"
                    name="legalName"
                    label="Razón social o nombre fiscal"
                    placeholder="Solaris Producciones S.A. de C.V."
                    value={legalName}
                    onChange={(e) => {
                      setLegalName(e.target.value);
                      if (legalNameError) {
                        const trimmed = e.target.value.trim();
                        setLegalNameError(
                          trimmed.length >= 2 && trimmed.length <= 150
                            ? undefined
                            : "Ingresa tu razón social o nombre fiscal completo (2 a 150 caracteres).",
                        );
                      }
                    }}
                    onBlur={() => {
                      if (legalName.length > 0 || legalNameTouched) {
                        setLegalNameTouched(true);
                        const trimmed = legalName.trim();
                        setLegalNameError(
                          trimmed.length >= 2 && trimmed.length <= 150
                            ? undefined
                            : "Ingresa tu razón social o nombre fiscal completo (2 a 150 caracteres).",
                        );
                      }
                    }}
                    required
                    maxLength={150}
                    autoComplete="organization"
                    enterKeyHint="next"
                    hint="Tal como aparece en tu Constancia de Situación Fiscal."
                    hintPosition="top"
                    error={legalNameTouched ? legalNameError : undefined}
                  />
                </div>

                <div className="min-w-0">
                  <Input
                    ref={rfcInputRef}
                    id="org-rfc"
                    name="rfc"
                    label="RFC (México)"
                    placeholder="DSO240115AB3"
                    value={rfc}
                    onChange={(e) => {
                      const upper = e.target.value.toUpperCase().replace(/[^A-ZÑ&0-9]/g, "").slice(0, 13);
                      setRfc(upper);
                      if (rfcError) {
                        setRfcError(validateMexicanRfc(upper));
                      }
                    }}
                    onBlur={() => {
                      if (rfc.length > 0 || rfcTouched) {
                        setRfcTouched(true);
                        setRfcError(validateMexicanRfc(rfc));
                      }
                    }}
                    required
                    minLength={12}
                    maxLength={13}
                    autoCorrect="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    enterKeyHint="done"
                    mono
                    hint="12 caracteres (Persona Moral) o 13 caracteres (Persona Física)."
                    hintPosition="top"
                    error={rfcTouched ? rfcError : undefined}
                  />
                </div>

                <div className="min-w-0">
                  <Select
                    id="org-tax-regime"
                    name="taxRegimeCode"
                    label="Régimen fiscal SAT"
                    options={SAT_TAX_REGIME_OPTIONS}
                    value={taxRegimeCode}
                    onChange={(e) => setTaxRegimeCode(e.target.value)}
                    required
                    hint="Clave oficial SAT de 3 dígitos."
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-4">
                <Button
                  type="button"
                  variant="surface"
                  size="md"
                  ripple={false}
                  motion="none"
                  onClick={() => goToStep(1)}
                >
                  Volver a Trust Tiers
                </Button>

                <div className="flex flex-wrap items-center gap-3">
                  <a
                    href="/"
                    className="ev-btn min-h-11 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-transparent px-4 py-2.5 text-sm font-medium text-[var(--ev-on-bg)] no-underline"
                  >
                    Ir al Dashboard
                  </a>

                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    ripple={false}
                    motion="none"
                    disabled={!organization}
                    asyncState={kycSubmitState}
                    loadingText="Verificando KYC…"
                    successText="KYC registrado"
                  >
                    Guardar RFC y verificar KYC
                  </Button>
                </div>
              </div>
            </form>
          </Surface>
        </div>
      ) : null}
    </div>
  );
}
