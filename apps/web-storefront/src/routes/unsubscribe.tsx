import { Banner, Button, Surface } from "@eventos/ui";
import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";

export const Route = createFileRoute("/unsubscribe")({
  head: () => ({
    meta: [
      { title: "Cancelar suscripción de avisos | eventos.now" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: UnsubscribePage,
});

function resolveApiBaseUrl(): string {
  const configured: unknown = import.meta.env.VITE_API_CORE_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim().replace(/\/+$/, "");
  }
  return "";
}

function UnsubscribePage() {
  const [token, setToken] = useState<string>("");
  const [status, setStatus] = useState<"idle" | "submitting" | "done" | "error">("idle");
  const [message, setMessage] = useState<string>("");
  const [optedOutAt, setOptedOutAt] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const extracted = params.get("token")?.trim() ?? "";
    setToken(extracted);
    if (extracted.length > 0 && window.location.search.length > 0) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, []);

  const handleConfirmUnsubscribe = async () => {
    if (!token || status === "submitting") return;
    setStatus("submitting");
    setMessage("");

    try {
      const res = await fetch(`${resolveApiBaseUrl()}/api/v1/crm/unsubscribe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ token }),
      });
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        let errText = "El enlace de cancelación no es válido o ya expiró.";
        if (payload && typeof payload === "object") {
          const errObj: unknown = Reflect.get(payload, "error");
          if (errObj && typeof errObj === "object") {
            const msg = Reflect.get(errObj, "message");
            if (typeof msg === "string" && msg.trim().length > 0) errText = msg.trim();
          }
        }
        setStatus("error");
        setMessage(errText);
        return;
      }

      const iso: unknown =
        payload && typeof payload === "object" ? Reflect.get(payload, "optOutAtIso") : null;
      setOptedOutAt(typeof iso === "string" ? iso : new Date().toISOString());
      setStatus("done");
      setMessage(
        "Listo. Revocamos tu consentimiento de comunicaciones promocionales por correo y WhatsApp conforme a la LFPDPPP.",
      );
    } catch {
      setStatus("error");
      setMessage("No pudimos procesar tu solicitud en este momento. Intenta de nuevo.");
    }
  };

  return (
    <section
      aria-labelledby="unsubscribe-heading"
      className="mx-auto max-w-xl space-y-6 py-6 sm:py-10"
    >
      <div className="space-y-2">
        <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Derechos ARCO · LFPDPPP</p>
        <h1
          id="unsubscribe-heading"
          className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-3xl"
          style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
        >
          Cancelar suscripción de avisos
        </h1>
        <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
          Al confirmar dejarás de recibir campañas promocionales de este organizador. Tus correos
          transaccionales de boletos y accesos adquiridos no se verán afectados.
        </p>
      </div>

      <Surface elevation="low" className="min-w-0 space-y-4 p-5 sm:p-6">
        {status === "done" ? (
          <Banner
            tone="success"
            title="Suscripción cancelada"
            description={
              optedOutAt
                ? `${message} Registro confirmado (${optedOutAt}).`
                : message
            }
          />
        ) : status === "error" ? (
          <Banner
            tone="danger"
            title="No se pudo completar la baja"
            description={message}
          />
        ) : null}

        {!token ? (
          <div className="space-y-3" data-testid="unsubscribe-missing-token">
            <p className="m-0 text-sm text-[var(--ev-secondary)]">
              Este enlace no incluye un código de baja válido. Abre el enlace completo desde tu
              correo o mensaje de WhatsApp para cancelar tu suscripción con un clic.
            </p>
            <Link
              to="/"
              className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-5 text-sm font-medium text-[var(--ev-on-bg)] no-underline"
            >
              Volver a la cartelera
            </Link>
          </div>
        ) : status !== "done" ? (
          <div className="space-y-4" data-testid="unsubscribe-confirm-box">
            <p className="m-0 text-sm text-[var(--ev-secondary)]">
              Pulsa el botón para registrar tu baja definitiva en correo y WhatsApp de marketing.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                variant="primary"
                size="md"
                shape="pill"
                disabled={status === "submitting"}
                data-testid="unsubscribe-confirm-btn"
                onClick={() => {
                  void handleConfirmUnsubscribe();
                }}
              >
                {status === "submitting" ? "Registrando baja…" : "Confirmar baja de avisos"}
              </Button>
              <Link
                to="/"
                className="inline-flex min-h-11 items-center px-3 text-sm font-medium text-[var(--ev-secondary)] underline"
              >
                Volver sin cambios
              </Link>
            </div>
          </div>
        ) : (
          <Link
            to="/"
            className="ev-btn inline-flex min-h-11 items-center justify-center rounded-full bg-[var(--ev-primary)] px-5 text-sm font-semibold text-[var(--ev-on-primary)] no-underline"
          >
            Explorar eventos
          </Link>
        )}
      </Surface>
    </section>
  );
}
