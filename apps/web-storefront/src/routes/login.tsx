import { createFileRoute } from "@tanstack/react-router";
import {
  AuthButton,
  Banner,
  BrandCoreLogo,
  Button,
  Chip,
  Divider,
  Input,
  Surface,
  type ButtonAsyncState,
} from "@eventos/ui";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  listenForWebOtp,
  runConditionalPasskeyAutofill,
  runExplicitModalPasskeySignIn,
  sanitizeClientRedirectPath,
  type AuthSessionSuccessPayload,
} from "../features/auth/webauthn-client";
import { loadTurnstileScript } from "../utils/turnstile-loader";

type LoginStep = "email" | "otp" | "authenticated";

interface FeedbackBanner {
  readonly tone: "info" | "success" | "warning" | "danger";
  readonly title: string;
  readonly description: string;
}

interface TurnstileRenderOptions {
  readonly sitekey: string;
  readonly action: string;
  readonly theme?: "auto" | "dark" | "light";
  readonly callback: (token: string) => void;
  readonly "expired-callback": () => void;
  readonly "error-callback": () => void;
}

interface TurnstileGlobalApi {
  readonly render?: (container: HTMLElement | string, options: TurnstileRenderOptions) => string;
  readonly reset?: (widgetId?: string) => void;
  readonly remove?: (widgetId?: string) => void;
}

function readWindowTurnstile(): TurnstileGlobalApi | null {
  if (typeof window === "undefined") return null;
  const raw: unknown = Reflect.get(window, "turnstile");
  if (!raw || typeof raw !== "object") return null;
  const renderFn: unknown = Reflect.get(raw, "render");
  const resetFn: unknown = Reflect.get(raw, "reset");
  const removeFn: unknown = Reflect.get(raw, "remove");
  return {
    ...(typeof renderFn === "function"
      ? {
          render: (container: HTMLElement | string, options: TurnstileRenderOptions) =>
            String(renderFn.call(raw, container, options)),
        }
      : {}),
    ...(typeof resetFn === "function"
      ? { reset: (widgetId?: string) => void resetFn.call(raw, widgetId) }
      : {}),
    ...(typeof removeFn === "function"
      ? { remove: (widgetId?: string) => void removeFn.call(raw, widgetId) }
      : {}),
  };
}

function resolveTurnstileSiteKey(): string | null {
  const raw: unknown = import.meta.env.VITE_TURNSTILE_SITE_KEY;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveAuthApiBase(): string {
  const configured = import.meta.env.VITE_API_CORE_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return `${configured.replace(/\/$/, "")}/api/v1/auth`;
  }
  return "/api/v1/auth";
}

function isAuthSessionSuccessPayload(payload: unknown): payload is AuthSessionSuccessPayload {
  if (!payload || typeof payload !== "object") return false;
  const user: unknown = Reflect.get(payload, "user");
  if (!user || typeof user !== "object") return false;
  return typeof Reflect.get(user, "fullName") === "string";
}

function extractApiErrorMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object") {
    const errObj: unknown = Reflect.get(payload, "error");
    if (errObj && typeof errObj === "object") {
      const msg: unknown = Reflect.get(errObj, "message");
      if (typeof msg === "string" && msg.trim().length > 0) {
        return msg;
      }
    }
  }
  return fallback;
}

export const Route = createFileRoute("/login")({
  head: () => ({
    meta: [
      { title: "Inicia sesión | eventos.now" },
      {
        name: "description",
        content:
          "Accede sin contraseñas a tus boletos y Promoter Studio con Passkey, Apple, Google o código único de 6 dígitos por correo.",
      },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: LoginPage,
});

function LoginPage() {
  const apiBaseUrl = resolveAuthApiBase();

  const [step, setStep] = useState<LoginStep>("email");
  const [email, setEmail] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [otpError, setOtpError] = useState<string | undefined>(undefined);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [oauthLoading, setOauthLoading] = useState<"apple" | "google" | null>(null);
  const [submitState, setSubmitState] = useState<ButtonAsyncState>("idle");
  const [banner, setBanner] = useState<FeedbackBanner | null>(null);
  const [authenticatedPayload, setAuthenticatedPayload] =
    useState<AuthSessionSuccessPayload | null>(null);

  const conditionalAbortRef = useRef<AbortController | null>(null);
  const webOtpAbortRef = useRef<AbortController | null>(null);
  const otpFormRef = useRef<HTMLFormElement | null>(null);
  const otpInputRef = useRef<HTMLInputElement | null>(null);
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const turnstileWidgetIdRef = useRef<string | undefined>(undefined);

  const stopConditionalAutofill = useCallback(() => {
    if (conditionalAbortRef.current) {
      conditionalAbortRef.current.abort();
      conditionalAbortRef.current = null;
    }
  }, []);

  const stopWebOtp = useCallback(() => {
    if (webOtpAbortRef.current) {
      webOtpAbortRef.current.abort();
      webOtpAbortRef.current = null;
    }
  }, []);

  const handleAuthSuccess = useCallback(
    (payload: AuthSessionSuccessPayload) => {
      stopConditionalAutofill();
      stopWebOtp();
      setAuthenticatedPayload(payload);
      setStep("authenticated");
      setSubmitState("success");

      const movedTickets = payload.reconciledTicketsCount ?? 0;
      setBanner({
        tone: "success",
        title: `¡Bienvenido, ${payload.user.fullName}!`,
        description:
          movedTickets > 0
            ? `Sesión iniciada y ${movedTickets} boleto(s) de compra como invitado vinculados automáticamente a tu cuenta.`
            : "Sesión verificada correctamente. Tus boletos están listos en tu billetera.",
      });
    },
    [stopConditionalAutofill, stopWebOtp],
  );

  const armConditionalAutofill = useCallback(() => {
    if (typeof window === "undefined") return;
    stopConditionalAutofill();
    const ac = new AbortController();
    conditionalAbortRef.current = ac;

    void runConditionalPasskeyAutofill({
      apiBaseUrl,
      signal: ac.signal,
    }).then((result) => {
      if (ac.signal.aborted) return;
      if (result.ok) {
        handleAuthSuccess(result.payload);
      } else if (result.reason === "unknown_credential" && result.message) {
        setBanner({
          tone: "warning",
          title: "Passkey desvinculada",
          description: result.message,
        });
      }
    });
  }, [apiBaseUrl, handleAuthSuccess, stopConditionalAutofill]);

  // Activar Passkey Conditional UI en paso de correo (autocomplete="username webauthn")
  useEffect(() => {
    if (step !== "email") {
      stopConditionalAutofill();
      return;
    }
    armConditionalAutofill();
    return () => {
      stopConditionalAutofill();
    };
  }, [step, armConditionalAutofill, stopConditionalAutofill]);

  // Montar widget Cloudflare Turnstile (`action="auth_otp"`) cargando `api.js?render=explicit` bajo demanda
  useEffect(() => {
    if (step !== "email") return;
    const sitekey = resolveTurnstileSiteKey();
    const container = turnstileContainerRef.current;
    if (!sitekey || !container) return;

    let cancelled = false;
    let mountedWidgetId: string | undefined;

    const mount = (api: TurnstileGlobalApi | null) => {
      if (cancelled || !api?.render) return;
      const widgetId = api.render(container, {
        sitekey,
        action: "auth_otp",
        theme: "auto",
        callback: (token) => setTurnstileToken(token),
        "expired-callback": () => setTurnstileToken(""),
        "error-callback": () => setTurnstileToken(""),
      });
      mountedWidgetId = widgetId;
      turnstileWidgetIdRef.current = widgetId;
    };

    const existingApi = readWindowTurnstile();
    if (existingApi?.render) {
      mount(existingApi);
    } else {
      void loadTurnstileScript().then(() => {
        mount(readWindowTurnstile());
      });
    }

    return () => {
      cancelled = true;
      if (mountedWidgetId !== undefined) {
        readWindowTurnstile()?.remove?.(mountedWidgetId);
        if (turnstileWidgetIdRef.current === mountedWidgetId) {
          turnstileWidgetIdRef.current = undefined;
        }
      }
    };
  }, [step]);

  // Activar WebOTP (`OTPCredential` + `form.requestSubmit()`) al montar paso OTP
  useEffect(() => {
    if (step !== "otp") {
      stopWebOtp();
      return;
    }
    otpInputRef.current?.focus();

    const ac = new AbortController();
    webOtpAbortRef.current = ac;
    void listenForWebOtp({
      signal: ac.signal,
      onCode: (code) => {
        setOtpCode(code);
        setOtpError(undefined);
        // `requestSubmit()` respeta handlers React y validación nativa (nunca `form.submit()`)
        window.setTimeout(() => {
          otpFormRef.current?.requestSubmit();
        }, 0);
      },
    });

    return () => {
      ac.abort();
    };
  }, [step, stopWebOtp]);

  const handlePasskeyButtonClick = async () => {
    setBanner(null);
    setPasskeyLoading(true);
    try {
      const result = await runExplicitModalPasskeySignIn({
        apiBaseUrl,
        abortConditional: stopConditionalAutofill,
      });

      if (result.ok) {
        handleAuthSuccess(result.payload);
        return;
      }

      if (result.reason === "cancelled") {
        // Rearmar sugerencias Conditional UI si el usuario cancela el diálogo explícito
        armConditionalAutofill();
        return;
      }

      if (result.message) {
        setBanner({
          tone: result.reason === "unknown_credential" ? "warning" : "danger",
          title:
            result.reason === "unknown_credential"
              ? "Passkey no reconocida"
              : "No fue posible entrar con Passkey",
          description: result.message,
        });
      }
      armConditionalAutofill();
    } finally {
      setPasskeyLoading(false);
    }
  };

  const handleOAuthStart = (provider: "apple" | "google") => {
    stopConditionalAutofill();
    setBanner(null);
    setOauthLoading(provider);

    const searchParams =
      typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
    const redirectTo = sanitizeClientRedirectPath(searchParams?.get("redirectTo"));
    const targetUrl = `${apiBaseUrl}/oauth/${provider}/start?redirectTo=${encodeURIComponent(redirectTo)}`;
    if (typeof window !== "undefined") {
      window.location.assign(targetUrl);
    }
  };

  const handleRequestOtpSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBanner(null);

    const normalized = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized)) {
      setEmailError("Ingresa un correo electrónico válido (ej. tu@correo.com).");
      return;
    }

    setEmailError(undefined);
    setSubmitState("loading");
    stopConditionalAutofill();

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (turnstileToken.trim().length > 0) {
        headers["X-Turnstile-Token"] = turnstileToken.trim();
      }

      const res = await fetch(`${apiBaseUrl}/otp/request`, {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({
          email: normalized,
          ...(turnstileToken.trim().length > 0 ? { turnstileToken: turnstileToken.trim() } : {}),
        }),
      });

      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        // Reiniciar widget Turnstile tras rechazo (ADR-010: tokens single-use)
        readWindowTurnstile()?.reset?.(turnstileWidgetIdRef.current);
        setTurnstileToken("");
        setSubmitState("idle");
        setBanner({
          tone: res.status === 429 ? "warning" : "danger",
          title:
            res.status === 429
              ? "Límite de envíos alcanzado"
              : "No pudimos enviar el código",
          description: extractApiErrorMessage(
            payload,
            "Verifica tu conexión o completa el reto de seguridad e intenta nuevamente.",
          ),
        });
        armConditionalAutofill();
        return;
      }

      setEmail(normalized);
      setOtpCode("");
      setOtpError(undefined);
      setSubmitState("idle");
      setStep("otp");
      setBanner({
        tone: "info",
        title: "Código enviado",
        description:
          "Si el correo es válido, recibirás un código de 6 dígitos con vigencia de 10 minutos.",
      });
    } catch {
      setSubmitState("idle");
      setBanner({
        tone: "danger",
        title: "Error de conexión",
        description: "No pudimos contactar al servidor de autenticación. Intenta en unos segundos.",
      });
      armConditionalAutofill();
    }
  };

  const handleVerifyOtpSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    stopWebOtp();
    setBanner(null);

    const digitsOnly = otpCode.replace(/\D/g, "").slice(0, 6);
    if (digitsOnly.length !== 6) {
      setOtpError("Ingresa los 6 dígitos numéricos del código enviado a tu correo.");
      return;
    }

    setOtpError(undefined);
    setSubmitState("loading");

    try {
      const res = await fetch(`${apiBaseUrl}/otp/verify`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          code: digitsOnly,
        }),
      });

      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setSubmitState("idle");
        setOtpError(
          extractApiErrorMessage(
            payload,
            "El código es inválido o ha expirado. Revisa el código o solicita uno nuevo.",
          ),
        );
        return;
      }

      if (!isAuthSessionSuccessPayload(payload)) {
        setSubmitState("idle");
        setBanner({
          tone: "danger",
          title: "Respuesta inesperada del servidor",
          description: "No pudimos confirmar tu sesión. Intenta verificar nuevamente.",
        });
        return;
      }

      handleAuthSuccess(payload);
    } catch {
      setSubmitState("idle");
      setBanner({
        tone: "danger",
        title: "Error de conexión",
        description: "No fue posible verificar tu código en este momento.",
      });
    }
  };

  return (
    <section
      aria-labelledby="login-heading"
      className="mx-auto flex w-full max-w-md flex-col items-center py-4 sm:py-10"
    >
      <Surface elevation="low" className="w-full min-w-0 space-y-6 p-5 sm:p-7">
        {/* Encabezado de marca OLED v2.2.0 */}
        <div className="flex flex-col items-center space-y-3 text-center">
          <BrandCoreLogo variant="stacked" size="sm" decorative />

          <Chip liveDot tone="live">
            Acceso sin contraseñas
          </Chip>

          <h1
            id="login-heading"
            className="text-2xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-[1.75rem]"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            {step === "otp"
              ? "Verifica tu código"
              : step === "authenticated"
                ? "Sesión verificada"
                : "Entra a eventos.now"}
          </h1>

          <p className="m-0 max-w-sm text-sm leading-relaxed text-[var(--ev-secondary)]">
            {step === "otp"
              ? "Ingresa el código único de 6 dígitos para abrir tu billetera y vincular compras previas."
              : "Tus boletos comprados como invitado aparecen automáticamente al verificar tu correo."}
          </p>
        </div>

        {banner ? (
          <Banner
            tone={banner.tone}
            title={banner.title}
            description={banner.description}
            onDismiss={() => setBanner(null)}
          />
        ) : null}

        {step === "email" ? (
          <div className="space-y-5">
            {/* Métodos Zero-Friction: Passkey + Apple + Google */}
            <div className="space-y-2.5" role="group" aria-label="Métodos de acceso rápido">
              <AuthButton
                provider="passkey"
                loading={passkeyLoading}
                disabled={oauthLoading !== null || submitState === "loading"}
                onClick={handlePasskeyButtonClick}
              />
              <AuthButton
                provider="apple"
                loading={oauthLoading === "apple"}
                disabled={passkeyLoading || oauthLoading !== null || submitState === "loading"}
                onClick={() => handleOAuthStart("apple")}
              />
              <AuthButton
                provider="google"
                loading={oauthLoading === "google"}
                disabled={passkeyLoading || oauthLoading !== null || submitState === "loading"}
                onClick={() => handleOAuthStart("google")}
              />
            </div>

            <Divider label="o continúa con tu correo" />

            {/* Formulario de correo con Passkey Conditional UI (`autocomplete="username webauthn"`) */}
            <form
              id="login-email-form"
              method="POST"
              onSubmit={handleRequestOtpSubmit}
              noValidate
              className="space-y-4"
            >
              <Input
                id="login-email"
                name="email"
                type="email"
                label="Correo electrónico"
                placeholder="tu@correo.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (emailError) setEmailError(undefined);
                }}
                autoComplete="username webauthn"
                autoFocus
                required
                enterKeyHint="next"
                hint="Usa tu Passkey guardada o recibe un código único de 6 dígitos."
                hintPosition="top"
                error={emailError}
                clearable
                onClear={() => {
                  setEmail("");
                  setEmailError(undefined);
                }}
              />

              {/* Ancla Turnstile (`action="auth_otp"`, fail-closed en servidor) */}
              <div
                ref={turnstileContainerRef}
                id="turnstile-auth-otp"
                data-turnstile-action="auth_otp"
                className="min-h-0"
              />

              <Button
                type="submit"
                variant="primary"
                size="lg"
                shape="pill"
                asyncState={submitState}
                loadingText="Enviando código…"
                successText="Código enviado"
                disabled={passkeyLoading || oauthLoading !== null}
                className="w-full"
              >
                Enviar código de 6 dígitos
              </Button>
            </form>
          </div>
        ) : null}

        {step === "otp" ? (
          <form
            ref={otpFormRef}
            id="login-otp-form"
            method="POST"
            onSubmit={handleVerifyOtpSubmit}
            noValidate
            className="space-y-4"
          >
            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] px-3.5 py-2.5 text-xs text-[var(--ev-secondary)]">
              <span className="block text-[var(--ev-muted)]">Correo destino</span>
              <span className="mt-0.5 block min-w-0 font-medium text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
                {email}
              </span>
            </div>

            {/* Único input semántico OTP (`type="text"`, `inputMode="numeric"`, `autocomplete="one-time-code"`) */}
            <Input
              ref={otpInputRef}
              otp
              id="login-otp"
              name="otp"
              label="Código de 6 dígitos"
              placeholder="000000"
              value={otpCode}
              onChange={(e) => {
                const numeric = e.target.value.replace(/\D/g, "").slice(0, 6);
                setOtpCode(numeric);
                if (otpError) setOtpError(undefined);
              }}
              maxLength={6}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              enterKeyHint="done"
              required
              hint="Pega o escribe los 6 dígitos recibidos. Vigencia máxima: 10 minutos."
              hintPosition="top"
              error={otpError}
            />

            <Button
              type="submit"
              variant="primary"
              size="lg"
              shape="pill"
              asyncState={submitState}
              loadingText="Verificando…"
              successText="Verificado"
              className="w-full"
            >
              Verificar e iniciar sesión
            </Button>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="md"
                onClick={() => {
                  stopWebOtp();
                  setStep("email");
                  setOtpCode("");
                  setOtpError(undefined);
                  setBanner(null);
                }}
              >
                Cambiar correo
              </Button>

              <Button
                type="button"
                variant="surface"
                size="md"
                onClick={() => {
                  stopWebOtp();
                  setStep("email");
                  setBanner({
                    tone: "info",
                    title: "Solicita un nuevo código",
                    description: "Envía el formulario nuevamente para generar un código fresco.",
                  });
                }}
              >
                Reenviar código
              </Button>
            </div>
          </form>
        ) : null}

        {step === "authenticated" && authenticatedPayload ? (
          <div className="space-y-4">
            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-4 text-sm">
              <p className="m-0 font-semibold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
                {authenticatedPayload.user.fullName}
              </p>
              {authenticatedPayload.user.email ? (
                <p className="mt-1 mb-0 text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                  {authenticatedPayload.user.email}
                </p>
              ) : null}
            </div>

            <a
              href={
                typeof window !== "undefined"
                  ? sanitizeClientRedirectPath(
                      new URLSearchParams(window.location.search).get("redirectTo"),
                    )
                  : "/tickets"
              }
              className="ev-btn min-h-12 w-full rounded-full bg-[var(--ev-primary)] px-6 py-3 text-center text-sm font-semibold text-[var(--ev-on-primary)] no-underline"
            >
              Continuar a mi destino
            </a>
          </div>
        ) : null}

        <p className="m-0 border-t border-[var(--ev-outline-variant)] pt-4 text-center text-xs leading-relaxed text-[var(--ev-muted)]">
          Al continuar aceptas el Aviso de Privacidad (LFPDPPP) y los Términos de uso de{" "}
          <span className="font-medium text-[var(--ev-secondary)]">eventos.now</span>.
        </p>
      </Surface>
    </section>
  );
}
