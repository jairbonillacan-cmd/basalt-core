/**
 * Oleada 1.2 (🔴 Tier Rojo) — Paso completo de Checkout tras el Hold de 10 minutos (`BUG-P0-02`).
 * - Lazy-loaded únicamente cuando `activeHold !== null` (0 bytes en preload inicial de `/e/$slug`).
 * - Conecta `POST /api/v1/checkout/sessions` con `Idempotency-Key`, `X-Hold-Token`, `X-Session-Id` y
 *   `X-Turnstile-Token` (`action="checkout_submit"`).
 * - Soporta flujos de orden gratuita `$0` (`method: "free"`), SPEI con CLABE + copia + polling,
 *   Tarjeta / Apple Pay (`clientSecret` + polling) y Mercado Pago (`mpInitPoint` validado HTTPS).
 * - Consulta estado vivo con `GET /api/v1/orders/:orderId` + `X-Order-Token` hasta confirmación y
 *   enlaza directo a `/tickets`.
 */

import { generateUuidV7 } from "@eventos/ticketing-domain/ids";
import { cents, formatMxnCents } from "@eventos/ticketing-domain/money";
import {
  Banner,
  Button,
  Chip,
  ChoiceGroup,
  CopyButton,
  Input,
  SlotText,
  type ButtonAsyncState,
  type ChoiceOption,
} from "@eventos/ui";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, ExternalLink, Lock, RefreshCw, Ticket } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTurnstileWidget } from "../../utils/turnstile-loader";
import type { StorefrontPaymentMethod } from "./event-pricing";

export type CheckoutGatewayChoice = "spei" | "card" | "mercadopago";

interface CheckoutHoldSnapshot {
  readonly holdId: string;
  readonly holdToken: string;
  readonly sessionId: string;
  readonly orderCode: string;
  readonly expiresAtMs: number;
}

interface SpeiInstructionsClient {
  readonly clabe: string;
  readonly bankName: string;
  readonly reference: string;
  readonly amountCents: number;
  readonly expiresAt: string;
  readonly hostedInstructionsUrl?: string | undefined;
}

interface CreatedCheckoutOrderState {
  readonly orderId: string;
  readonly orderCode: string;
  readonly orderAccessToken: string;
  readonly status: "pending_payment" | "pending_spei" | "paid" | "failed" | "expired" | "disputed" | "refunded";
  readonly gateway: "stripe_connect" | "mercadopago" | "free";
  readonly paymentMethod: string;
  readonly buyerTotalCents: number;
  readonly providerPaymentId?: string | undefined;
  readonly clientSecret?: string | undefined;
  readonly mpInitPoint?: string | undefined;
  readonly spei?: SpeiInstructionsClient | undefined;
  readonly freeFulfilled: boolean;
}

export interface EventCheckoutStepProps {
  readonly activeHold: CheckoutHoldSnapshot;
  readonly eventTitle: string;
  readonly initialMethod: StorefrontPaymentMethod;
  readonly isFreeOrder: boolean;
  readonly expectedTotalCents: number;
  readonly onAnnounce: (msg: string) => void;
  readonly onOrderPaid?: (orderCode: string) => void;
}

const CHECKOUT_METHOD_OPTIONS: readonly ChoiceOption<CheckoutGatewayChoice>[] = [
  { value: "spei", label: "SPEI", badge: "$7" },
  { value: "card", label: "Tarjeta / Apple Pay", badge: "3.6% + $3" },
  { value: "mercadopago", label: "Mercado Pago" },
];

function resolveApiBase(): string {
  const configured: unknown = import.meta.env.VITE_API_CORE_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim().replace(/\/+$/, "");
  }
  return "";
}

function readOptionalRpCookie(): string | undefined {
  if (typeof document === "undefined") return undefined;
  const match = /(?:^|;\s*)ev_rp=([A-Za-z0-9_-]{3,40})(?:;|$)/.exec(document.cookie);
  return match?.[1];
}

function normalizeOptionalMxPhone(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `+52${digits}`;
  if (digits.length === 12 && digits.startsWith("52")) return `+${digits}`;
  if (trimmed.startsWith("+") && digits.length >= 10 && digits.length <= 15) return `+${digits}`;
  return undefined;
}

function isSafeHttpsExternalUrl(raw: unknown, allowedHosts: readonly string[]): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return false;
    return allowedHosts.includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function extractErrorEnvelope(
  payload: unknown,
  fallback: string,
): { readonly code: string | null; readonly message: string } {
  if (payload && typeof payload === "object") {
    const errObj: unknown = Reflect.get(payload, "error");
    if (errObj && typeof errObj === "object") {
      const code: unknown = Reflect.get(errObj, "code");
      const message: unknown = Reflect.get(errObj, "message");
      return {
        code: typeof code === "string" ? code : null,
        message: typeof message === "string" && message.trim().length > 0 ? message : fallback,
      };
    }
  }
  return { code: null, message: fallback };
}

function parseSpeiInstructions(raw: unknown): SpeiInstructionsClient | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const clabe: unknown = Reflect.get(raw, "clabe");
  const bankName: unknown = Reflect.get(raw, "bankName");
  const reference: unknown = Reflect.get(raw, "reference");
  const amountCents: unknown = Reflect.get(raw, "amountCents");
  const expiresAt: unknown = Reflect.get(raw, "expiresAt");
  const hostedUrl: unknown = Reflect.get(raw, "hostedInstructionsUrl");
  if (
    typeof clabe !== "string" ||
    typeof bankName !== "string" ||
    typeof reference !== "string" ||
    typeof amountCents !== "number" ||
    typeof expiresAt !== "string"
  ) {
    return undefined;
  }
  const safeHostedUrl = isSafeHttpsExternalUrl(hostedUrl, [
    "payments.stripe.com",
    "checkout.stripe.com",
  ])
    ? hostedUrl
    : undefined;
  return {
    clabe,
    bankName,
    reference,
    amountCents,
    expiresAt,
    ...(safeHostedUrl ? { hostedInstructionsUrl: safeHostedUrl } : {}),
  };
}

function parseCreatedOrder(payload: unknown): CreatedCheckoutOrderState | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const orderId: unknown = Reflect.get(payload, "orderId");
  const orderCode: unknown = Reflect.get(payload, "orderCode");
  const orderAccessToken: unknown = Reflect.get(payload, "orderAccessToken");
  const status: unknown = Reflect.get(payload, "status");
  const gateway: unknown = Reflect.get(payload, "gateway");
  const paymentMethod: unknown = Reflect.get(payload, "paymentMethod");
  const freeFulfilled: unknown = Reflect.get(payload, "freeFulfilled");
  const breakdown: unknown = Reflect.get(payload, "breakdown");
  const buyerTotalCentsRaw: unknown =
    breakdown && typeof breakdown === "object" ? Reflect.get(breakdown, "buyerTotalCents") : 0;

  if (
    typeof orderId !== "string" ||
    typeof orderCode !== "string" ||
    typeof orderAccessToken !== "string" ||
    (status !== "pending_payment" &&
      status !== "pending_spei" &&
      status !== "paid" &&
      status !== "failed" &&
      status !== "expired" &&
      status !== "disputed" &&
      status !== "refunded") ||
    (gateway !== "stripe_connect" && gateway !== "mercadopago" && gateway !== "free") ||
    typeof paymentMethod !== "string"
  ) {
    return null;
  }

  const providerPaymentIdRaw: unknown = Reflect.get(payload, "providerPaymentId");
  const clientSecretRaw: unknown = Reflect.get(payload, "clientSecret");
  const mpInitPointRaw: unknown = Reflect.get(payload, "mpInitPoint");
  const safeMpInitPoint = isSafeHttpsExternalUrl(mpInitPointRaw, [
    "www.mercadopago.com.mx",
    "sandbox.mercadopago.com.mx",
    "www.mercadopago.com",
  ])
    ? mpInitPointRaw
    : undefined;
  const spei = parseSpeiInstructions(Reflect.get(payload, "spei"));

  return {
    orderId,
    orderCode,
    orderAccessToken,
    status,
    gateway,
    paymentMethod,
    buyerTotalCents: typeof buyerTotalCentsRaw === "number" ? buyerTotalCentsRaw : 0,
    ...(typeof providerPaymentIdRaw === "string" ? { providerPaymentId: providerPaymentIdRaw } : {}),
    ...(typeof clientSecretRaw === "string" ? { clientSecret: clientSecretRaw } : {}),
    ...(safeMpInitPoint ? { mpInitPoint: safeMpInitPoint } : {}),
    ...(spei ? { spei } : {}),
    freeFulfilled: freeFulfilled === true,
  };
}

export default function EventCheckoutStep({
  activeHold,
  eventTitle,
  initialMethod,
  isFreeOrder,
  expectedTotalCents,
  onAnnounce,
  onOrderPaid,
}: EventCheckoutStepProps) {
  const [gatewayChoice, setGatewayChoice] = useState<CheckoutGatewayChoice>(initialMethod);
  const [buyerName, setBuyerName] = useState("");
  const [buyerEmail, setBuyerEmail] = useState("");
  const [buyerPhone, setBuyerPhone] = useState("");
  const [marketingOptIn, setMarketingOptIn] = useState(false);

  const [nameTouched, setNameTouched] = useState(false);
  const [emailTouched, setEmailTouched] = useState(false);
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [phoneError, setPhoneError] = useState<string | undefined>(undefined);
  const [validationNonce, setValidationNonce] = useState(0);

  const [submitState, setSubmitState] = useState<ButtonAsyncState>("idle");
  const [errorBanner, setErrorBanner] = useState<{
    readonly tone: "warning" | "danger" | "info";
    readonly title: string;
    readonly description: string;
  } | null>(null);
  const [order, setOrder] = useState<CreatedCheckoutOrderState | null>(null);
  const [polling, setPolling] = useState(false);

  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const phoneInputRef = useRef<HTMLInputElement | null>(null);
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);
  const idempotencyKeyRef = useRef<string>(generateUuidV7());

  const turnstile = useTurnstileWidget({
    containerRef: turnstileContainerRef,
    action: "checkout_submit",
    enabled: order === null,
  });

  useEffect(() => {
    setGatewayChoice(initialMethod);
  }, [initialMethod]);

  useEffect(() => {
    idempotencyKeyRef.current = generateUuidV7();
    setOrder(null);
    setSubmitState("idle");
    setErrorBanner(null);
  }, [activeHold.holdId]);

  // Regenerar Idempotency-Key si el usuario cambia datos de checkout antes de crear orden
  const invalidateIdempotencyKey = useCallback(() => {
    idempotencyKeyRef.current = generateUuidV7();
  }, []);

  const pollOrderStatus = useCallback(
    async (target: CreatedCheckoutOrderState) => {
      setPolling(true);
      try {
        const res = await fetch(
          `${resolveApiBase()}/api/v1/orders/${encodeURIComponent(target.orderId)}`,
          {
            method: "GET",
            credentials: "include",
            headers: {
              Accept: "application/json",
              "X-Order-Token": target.orderAccessToken,
            },
          },
        );
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return;
        }
        const data: unknown = await res.json().catch(() => null);
        if (!data || typeof data !== "object") return;
        const nextStatus: unknown = Reflect.get(data, "status");
        if (
          nextStatus === "paid" ||
          nextStatus === "failed" ||
          nextStatus === "expired" ||
          nextStatus === "pending_payment" ||
          nextStatus === "pending_spei"
        ) {
          setOrder((prev) => (prev ? { ...prev, status: nextStatus } : prev));
          if (nextStatus === "paid") {
            onAnnounce(`Pago confirmado para orden ${target.orderCode}. Tus boletos están listos.`);
            onOrderPaid?.(target.orderCode);
          } else if (nextStatus === "expired" || nextStatus === "failed") {
            onAnnounce("La orden de pago expiró o no pudo completarse.");
          }
        }
      } catch {
        // Silencioso en polling periódico
      } finally {
        setPolling(false);
      }
    },
    [onAnnounce, onOrderPaid],
  );

  // Polling periódico mientras la orden esté pendiente de liquidación SPEI o pasarela
  useEffect(() => {
    if (!order) return;
    if (order.status !== "pending_spei" && order.status !== "pending_payment") return;
    const timer = window.setInterval(() => {
      void pollOrderStatus(order);
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [order, pollOrderStatus]);

  const validateName = (value: string): string | undefined => {
    const trimmed = value.trim();
    if (trimmed.length < 2) return "Ingresa tu nombre completo (mínimo 2 caracteres).";
    if (trimmed.length > 120) return "El nombre no puede exceder 120 caracteres.";
    return undefined;
  };

  const validateEmail = (value: string): string | undefined => {
    const trimmed = value.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)) {
      return "Ingresa un correo electrónico válido para recibir tus boletos.";
    }
    return undefined;
  };

  const validatePhone = (value: string): string | undefined => {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    if (!normalizeOptionalMxPhone(trimmed)) {
      return "Ingresa un número de 10 dígitos (ej. 5512345678) o déjalo vacío.";
    }
    return undefined;
  };

  const handleSubmitCheckout = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorBanner(null);

    const nextNameErr = validateName(buyerName);
    const nextEmailErr = validateEmail(buyerEmail);
    const nextPhoneErr = validatePhone(buyerPhone);

    setNameTouched(true);
    setEmailTouched(true);
    setPhoneTouched(true);
    setNameError(nextNameErr);
    setEmailError(nextEmailErr);
    setPhoneError(nextPhoneErr);

    if (nextNameErr) {
      setValidationNonce((n) => n + 1);
      nameInputRef.current?.focus();
      onAnnounce(nextNameErr);
      return;
    }
    if (nextEmailErr) {
      setValidationNonce((n) => n + 1);
      emailInputRef.current?.focus();
      onAnnounce(nextEmailErr);
      return;
    }
    if (nextPhoneErr) {
      setValidationNonce((n) => n + 1);
      phoneInputRef.current?.focus();
      onAnnounce(nextPhoneErr);
      return;
    }

    setSubmitState("loading");
    try {
      const paymentMethod = isFreeOrder ? "free" : gatewayChoice;
      const phoneE164 = normalizeOptionalMxPhone(buyerPhone);
      const rpCode = readOptionalRpCookie();

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKeyRef.current,
        "X-Hold-Token": activeHold.holdToken,
        "X-Session-Id": activeHold.sessionId,
      };
      if (turnstile.token.trim().length > 0) {
        headers["X-Turnstile-Token"] = turnstile.token.trim();
      }

      const res = await fetch(`${resolveApiBase()}/api/v1/checkout/sessions`, {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({
          holdId: activeHold.holdId,
          paymentMethod,
          buyerName: buyerName.trim(),
          buyerEmail: buyerEmail.trim().toLowerCase(),
          ...(phoneE164 ? { buyerPhoneE164: phoneE164 } : {}),
          ...(rpCode ? { rpCode } : {}),
          marketingOptIn,
          // Enviar expectedTotalCents cuando el método coincide con el calculado por el resumen
          ...(paymentMethod === initialMethod || isFreeOrder
            ? { expectedTotalCents }
            : {}),
        }),
      });

      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        turnstile.reset();
        setSubmitState("idle");
        const apiErr = extractErrorEnvelope(
          payload,
          "No fue posible iniciar tu sesión de pago. Intenta nuevamente.",
        );
        setErrorBanner({
          tone: res.status === 409 || res.status === 403 ? "warning" : "danger",
          title:
            apiErr.code === "HOLD_EXPIRED"
              ? "Tu reserva expiró"
              : apiErr.code === "TIER_PAYMENTS_LOCKED" || apiErr.code === "STRIPE_CONFIG_MISSING"
                ? "Pasarela en configuración"
                : "No pudimos completar el checkout",
          description: apiErr.message,
        });
        onAnnounce(apiErr.message);
        return;
      }

      const created = parseCreatedOrder(payload);
      if (!created) {
        turnstile.reset();
        setSubmitState("idle");
        setErrorBanner({
          tone: "danger",
          title: "Respuesta inesperada del servidor",
          description: "No pudimos confirmar tu orden. Revisa tu conexión e intenta de nuevo.",
        });
        return;
      }

      turnstile.reset();
      setOrder(created);
      setSubmitState("success");

      if (created.status === "paid") {
        onAnnounce(`Orden ${created.orderCode} confirmada. Tus boletos están disponibles.`);
        onOrderPaid?.(created.orderCode);
      } else if (created.status === "pending_spei") {
        onAnnounce(`Instrucciones SPEI generadas para la orden ${created.orderCode}.`);
      } else {
        onAnnounce(`Sesión de pago lista para la orden ${created.orderCode}.`);
      }
    } catch {
      turnstile.reset();
      setSubmitState("idle");
      setErrorBanner({
        tone: "danger",
        title: "Error de conexión",
        description: "No pudimos contactar al servicio de pagos. Intenta de nuevo en unos segundos.",
      });
    }
  };

  if (order) {
    if (order.status === "paid") {
      return (
        <div
          data-testid="checkout-order-confirmed"
          className="space-y-4 rounded-[var(--ev-radius-md)] border border-[var(--ev-success-bd)] bg-[var(--ev-surface)] p-4"
        >
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-[var(--ev-success)]" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                ¡Boletos emitidos! · Orden {order.orderCode}
              </p>
              <p className="m-0 text-xs leading-relaxed text-[var(--ev-secondary)]">
                Enviamos tu confirmación a <strong className="text-[var(--ev-on-bg)]">{buyerEmail}</strong>{" "}
                para {eventTitle}. Tu código QR ya está disponible sin conexión.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--ev-outline-variant)] pt-3">
            <span className="ev-tabular text-xs font-semibold text-[var(--ev-on-bg)]">
              <SlotText
                text={`Total: ${order.buyerTotalCents === 0 ? "Gratis" : formatMxnCents(cents(order.buyerTotalCents))}`}
                tabular
                durationMs={160}
              />
            </span>
            <Link
              to="/tickets"
              className="ev-btn inline-flex min-h-11 items-center gap-2 rounded-full bg-[var(--ev-primary)] px-4 py-2 text-xs font-semibold text-[var(--ev-on-primary)] no-underline"
            >
              <Ticket className="size-4" aria-hidden="true" />
              <span>Ver mis boletos</span>
            </Link>
          </div>
        </div>
      );
    }

    if (order.status === "failed" || order.status === "expired") {
      return (
        <Banner
          tone="warning"
          title={`Orden ${order.orderCode} no completada`}
          description="El tiempo de pago venció o el cargo no fue aprobado. Libera la reserva para intentarlo de nuevo."
        />
      );
    }

    return (
      <div
        data-testid="checkout-order-pending"
        className="space-y-4 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
            Orden {order.orderCode} · Esperando confirmación
          </p>
          <Chip liveDot tone="live">
            {order.status === "pending_spei" ? "SPEI pendiente" : "Pago pendiente"}
          </Chip>
        </div>

        {order.spei ? (
          <div className="space-y-2.5 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[var(--ev-muted)]">CLABE interbancaria</span>
              <div className="flex items-center gap-2">
                <code className="ev-tabular font-mono font-semibold text-[var(--ev-on-bg)]">
                  {order.spei.clabe}
                </code>
                <CopyButton value={order.spei.clabe} label="Copiar" copiedLabel="Copiada" />
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--ev-muted)]">Banco destino</span>
              <span className="font-medium text-[var(--ev-on-bg)]">{order.spei.bankName}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--ev-muted)]">Referencia</span>
              <code className="ev-tabular font-mono font-medium text-[var(--ev-on-bg)]">
                {order.spei.reference}
              </code>
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-[var(--ev-outline-variant)] pt-2">
              <span className="text-[var(--ev-muted)]">Monto exacto</span>
              <strong className="text-sm text-[var(--ev-on-bg)]">
                <SlotText text={formatMxnCents(cents(order.spei.amountCents))} tabular durationMs={160} />
              </strong>
            </div>
            {order.spei.hostedInstructionsUrl ? (
              <a
                href={order.spei.hostedInstructionsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="ev-btn mt-1 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full border border-[var(--ev-outline)] px-3 py-2 text-xs font-semibold text-[var(--ev-on-bg)] no-underline"
              >
                <span>Ver ficha SPEI completa</span>
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            ) : null}
          </div>
        ) : order.mpInitPoint ? (
          <div className="space-y-3 text-xs text-[var(--ev-secondary)]">
            <p className="m-0">
              Completa tu pago de{" "}
              <strong className="ev-tabular text-[var(--ev-on-bg)]">
                {formatMxnCents(cents(order.buyerTotalCents))}
              </strong>{" "}
              en el portal oficial de Mercado Pago. Detectaremos la confirmación automáticamente.
            </p>
            <a
              href={order.mpInitPoint}
              target="_blank"
              rel="noopener noreferrer"
              className="ev-btn inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-[var(--ev-primary)] px-4 py-2 text-xs font-semibold text-[var(--ev-on-primary)] no-underline"
            >
              <span>Pagar en Mercado Pago</span>
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          </div>
        ) : (
          <div className="space-y-2 text-xs text-[var(--ev-secondary)]">
            <p className="m-0">
              Pago con tarjeta listo por{" "}
              <strong className="ev-tabular text-[var(--ev-on-bg)]">
                {formatMxnCents(cents(order.buyerTotalCents))}
              </strong>
              . Al confirmarse el cobro, tus boletos aparecerán automáticamente aquí y en tu billetera.
            </p>
            {order.providerPaymentId ? (
              <p className="ev-tabular m-0 font-mono text-[11px] text-[var(--ev-muted)]">
                Referencia de cobro: {order.providerPaymentId}
              </p>
            ) : null}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--ev-outline-variant)] pt-3">
          <Button
            type="button"
            size="sm"
            variant="surface"
            shape="pill"
            loading={polling}
            loadingText="Verificando…"
            leftIcon={<RefreshCw className="size-3.5" aria-hidden="true" />}
            onClick={() => void pollOrderStatus(order)}
          >
            Verificar estado del pago
          </Button>
          <Link
            to="/tickets"
            className="inline-flex min-h-11 items-center text-xs font-semibold text-[var(--ev-on-bg)] underline-offset-4 hover:underline"
          >
            Ir a mis boletos
          </Link>
        </div>
      </div>
    );
  }

  return (
    <form
      id="event-checkout-form"
      data-testid="event-checkout-form"
      onSubmit={handleSubmitCheckout}
      noValidate
      className="ev-stage-enter space-y-4 border-t border-[var(--ev-outline-variant)] pt-4"
    >
      <div className="space-y-1">
        <h3 className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
          {isFreeOrder ? "Completa tus datos para recibir tus boletos" : "Datos del comprador y pago"}
        </h3>
        <p className="m-0 text-xs text-[var(--ev-secondary)]">
          Enviaremos tu código QR al correo registrado. Sin contraseñas obligatorias.
        </p>
      </div>

      {errorBanner ? (
        <Banner
          tone={errorBanner.tone}
          title={errorBanner.title}
          description={errorBanner.description}
          onDismiss={() => setErrorBanner(null)}
        />
      ) : null}

      <div className="space-y-3">
        <Input
          ref={nameInputRef}
          id="checkout-buyer-name"
          name="buyerName"
          label="Nombre completo"
          placeholder="Ej. Sofía Hernández"
          value={buyerName}
          onChange={(e) => {
            setBuyerName(e.target.value);
            invalidateIdempotencyKey();
            if (nameError) setNameError(validateName(e.target.value));
          }}
          onBlur={() => {
            if (buyerName.length > 0 || nameTouched) {
              setNameTouched(true);
              setNameError(validateName(buyerName));
            }
          }}
          autoComplete="name"
          enterKeyHint="next"
          required
          error={nameTouched ? nameError : undefined}
          errorNonce={validationNonce}
        />

        <Input
          ref={emailInputRef}
          id="checkout-buyer-email"
          name="buyerEmail"
          type="email"
          label="Correo electrónico"
          placeholder="tu@correo.com"
          value={buyerEmail}
          onChange={(e) => {
            setBuyerEmail(e.target.value);
            invalidateIdempotencyKey();
            if (emailError) setEmailError(validateEmail(e.target.value));
          }}
          onBlur={() => {
            if (buyerEmail.length > 0 || emailTouched) {
              setEmailTouched(true);
              setEmailError(validateEmail(buyerEmail));
            }
          }}
          autoComplete="email"
          enterKeyHint="next"
          required
          error={emailTouched ? emailError : undefined}
          errorNonce={validationNonce}
        />

        <Input
          ref={phoneInputRef}
          id="checkout-buyer-phone"
          name="buyerPhone"
          type="tel"
          label="WhatsApp (opcional)"
          placeholder="55 1234 5678"
          value={buyerPhone}
          onChange={(e) => {
            setBuyerPhone(e.target.value);
            invalidateIdempotencyKey();
            if (phoneError) setPhoneError(validatePhone(e.target.value));
          }}
          onBlur={() => {
            if (buyerPhone.length > 0 || phoneTouched) {
              setPhoneTouched(true);
              setPhoneError(validatePhone(buyerPhone));
            }
          }}
          autoComplete="tel"
          inputMode="tel"
          enterKeyHint="done"
          hint="Opcional · para recibir copia de tu boleto en WhatsApp."
          hintPosition="top"
          error={phoneTouched ? phoneError : undefined}
          errorNonce={validationNonce}
        />
      </div>

      {!isFreeOrder ? (
        <div className="space-y-2">
          <span className="block text-xs font-medium text-[var(--ev-on-bg)]">
            Confirmar método de pago
          </span>
          <ChoiceGroup<CheckoutGatewayChoice>
            label="Método de pago final"
            tone="mono"
            value={gatewayChoice}
            onChange={(next) => {
              setGatewayChoice(next);
              invalidateIdempotencyKey();
            }}
            options={CHECKOUT_METHOD_OPTIONS}
          />
        </div>
      ) : null}

      <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-xs leading-relaxed text-[var(--ev-secondary)]">
        <input
          type="checkbox"
          checked={marketingOptIn}
          onChange={(e) => {
            setMarketingOptIn(e.target.checked);
            invalidateIdempotencyKey();
          }}
          className="mt-0.5 size-4 shrink-0 accent-[var(--ev-accent)]"
        />
        <span>
          Deseo recibir avisos de próximos shows de este organizador (puedes darte de baja en
          cualquier momento).
        </span>
      </label>

      <div
        ref={turnstileContainerRef}
        id="turnstile-checkout-submit"
        data-turnstile-action="checkout_submit"
        className="min-h-0"
      />
      {turnstile.status === "error" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ev-radius-sm)] border border-[var(--ev-warning-bd)] bg-[var(--ev-warning-bg)] px-3 py-2 text-xs text-[var(--ev-on-bg)]">
          <span>No pudimos cargar la verificación de seguridad.</span>
          <button
            type="button"
            onClick={turnstile.retry}
            className="min-h-9 cursor-pointer rounded-full border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-3 py-1 text-xs font-semibold text-[var(--ev-on-bg)]"
          >
            Reintentar
          </button>
        </div>
      ) : null}

      <Button
        type="submit"
        variant="primary"
        size="lg"
        shape="pill"
        depth="bright"
        motion="spring-pop"
        ripple
        haptic
        asyncState={submitState}
        loadingText={isFreeOrder ? "Emitiendo boletos…" : "Iniciando pago seguro…"}
        successText="Orden creada"
        disabled={turnstile.status === "loading" || turnstile.status === "ready"}
        leftIcon={<Lock className="size-4" aria-hidden="true" />}
        className="w-full"
      >
        {isFreeOrder ? "Confirmar boletos gratis" : "Continuar al pago"}
      </Button>
    </form>
  );
}
