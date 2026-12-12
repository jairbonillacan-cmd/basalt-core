/**
 * Oleada 3 / GAP-03 & GAP-04 — Diálogo lazy para Transferir boleto (rotación QR)
 * o publicarlo en Reventa Oficial con tope al valor nominal (`POST /api/v1/tickets/:id/transfer|resale`).
 */

import { cents, formatMxnCents } from "@eventos/ticketing-domain/money";
import { Banner, Button, Dialog, Input, type ButtonAsyncState } from "@eventos/ui";
import { useState, type FormEvent } from "react";
import type { WalletTicketPass } from "./wallet-data";

export interface TicketActionsDialogProps {
  readonly open: boolean;
  readonly mode: "transfer" | "resale";
  readonly ticket: WalletTicketPass;
  readonly originEl?: HTMLElement | null | undefined;
  readonly onClose: () => void;
  readonly onCompleted: (message: string) => void;
}

function resolveApiBaseUrl(): string {
  const configured: unknown = import.meta.env.VITE_API_CORE_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim().replace(/\/+$/, "");
  }
  return "";
}

function parsePesosToCentsStrict(raw: string): number | null {
  const cleaned = raw.trim().replace(/[$,\s]/g, "");
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) return null;
  const whole = Number.parseInt(match[1]!, 10);
  const frac = Number.parseInt((match[2] ?? "").padEnd(2, "0"), 10);
  const total = whole * 100 + frac;
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

function extractApiError(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object") {
    const errObj: unknown = Reflect.get(payload, "error");
    if (errObj && typeof errObj === "object") {
      const msg = Reflect.get(errObj, "message");
      if (typeof msg === "string" && msg.trim().length > 0) return msg.trim();
    }
  }
  return fallback;
}

export default function TicketActionsDialog({
  open,
  mode,
  ticket,
  originEl = null,
  onClose,
  onCompleted,
}: TicketActionsDialogProps) {
  const faceValueCents = ticket.subtotalCents > 0 ? ticket.subtotalCents : ticket.totalPaidCents;
  const [recipientEmail, setRecipientEmail] = useState("");
  const [recipientName, setRecipientName] = useState("");
  const [askingPesos, setAskingPesos] = useState(() =>
    faceValueCents > 0 ? String(Math.floor(faceValueCents / 100)) : "",
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitState, setSubmitState] = useState<ButtonAsyncState>("idle");
  const [fieldError, setFieldError] = useState<string | undefined>(undefined);
  const [errorNonce, setErrorNonce] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);
    setFieldError(undefined);

    if (mode === "transfer") {
      const cleanEmail = recipientEmail.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
        setFieldError("Ingresa un correo electrónico válido para el destinatario.");
        setErrorNonce((n) => n + 1);
        return;
      }
      setSubmitting(true);
      setSubmitState("loading");
      try {
        const res = await fetch(
          `${resolveApiBaseUrl()}/api/v1/tickets/${encodeURIComponent(ticket.id)}/transfer`,
          {
            method: "POST",
            credentials: "include",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              recipientEmail: cleanEmail,
              ...(recipientName.trim().length > 0 ? { recipientName: recipientName.trim() } : {}),
            }),
          },
        );
        const payload: unknown = await res.json().catch(() => null);
        if (res.status === 401) {
          setSubmitState("idle");
          setErrorMsg("Inicia sesión con tu cuenta verificada para transferir este boleto.");
          return;
        }
        if (!res.ok) {
          setSubmitState("idle");
          setErrorMsg(extractApiError(payload, "No se pudo iniciar la transferencia del boleto."));
          return;
        }
        setSubmitState("success");
        onCompleted(
          `Invitación de transferencia enviada a ${cleanEmail}. El código QR rotará automáticamente cuando la acepte.`,
        );
        onClose();
      } catch {
        setSubmitState("idle");
        setErrorMsg("Sin conexión con el servidor. Intenta de nuevo en unos segundos.");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // Reventa oficial con tope face-value cap
    if (faceValueCents <= 0) {
      setErrorMsg("Los boletos gratuitos o cortesías no pueden publicarse en reventa oficial.");
      return;
    }
    const parsedAsking = parsePesosToCentsStrict(askingPesos);
    if (parsedAsking === null) {
      setFieldError("Ingresa un precio en MXN válido mayor a $0 (ej. 950 o 950.00).");
      setErrorNonce((n) => n + 1);
      return;
    }
    if (parsedAsking > faceValueCents) {
      setFieldError(
        `El precio máximo permitido es el valor nominal original (${formatMxnCents(cents(faceValueCents))}).`,
      );
      setErrorNonce((n) => n + 1);
      return;
    }

    setSubmitting(true);
    setSubmitState("loading");
    try {
      const res = await fetch(
        `${resolveApiBaseUrl()}/api/v1/tickets/${encodeURIComponent(ticket.id)}/resale`,
        {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ askingPriceCents: parsedAsking }),
        },
      );
      const payload: unknown = await res.json().catch(() => null);
      if (res.status === 401) {
        setSubmitState("idle");
        setErrorMsg("Inicia sesión con tu cuenta verificada para publicar en reventa oficial.");
        return;
      }
      if (!res.ok) {
        setSubmitState("idle");
        setErrorMsg(extractApiError(payload, "No se pudo publicar el boleto en reventa oficial."));
        return;
      }
      setSubmitState("success");
      onCompleted(
        `Boleto ${ticket.shortCode} publicado en reventa oficial por ${formatMxnCents(cents(parsedAsking))}.`,
      );
      onClose();
    } catch {
      setSubmitState("idle");
      setErrorMsg("Sin conexión con el servidor. Intenta de nuevo.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      animation="flow-in-blur"
      originEl={originEl}
      title={mode === "transfer" ? "Transferir boleto" : "Poner en reventa oficial"}
      description={
        mode === "transfer"
          ? `Envía ${ticket.eventTitle} (${ticket.shortCode}) a otra persona. Al aceptar se invalida tu QR actual y se genera uno nuevo.`
          : `Publica ${ticket.eventTitle} (${ticket.shortCode}) a precio justo (máximo ${formatMxnCents(cents(faceValueCents))}).`
      }
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            type="submit"
            form="ticket-action-form"
            variant="primary"
            size="sm"
            shape="pill"
            depth="bright"
            motion="spring-pop"
            ripple
            asyncState={submitState}
            loadingText="Enviando…"
            successText="Listo"
            disabled={submitting}
            data-testid={`ticket-action-submit-${mode}`}
          >
            {mode === "transfer" ? "Enviar transferencia" : "Publicar en reventa"}
          </Button>
        </div>
      }
    >
      <form
        id="ticket-action-form"
        onSubmit={(e) => {
          void handleSubmit(e);
        }}
        className="space-y-3"
        noValidate
      >
        {errorMsg ? (
          <Banner tone="danger" title="No se pudo completar" description={errorMsg} />
        ) : null}

        {mode === "transfer" ? (
          <>
            <div data-flow-item="">
              <Input
                id="transfer-recipient-email"
                name="recipientEmail"
                type="email"
                autoComplete="email"
                label="Correo del destinatario"
                placeholder="amigo@correo.mx"
                value={recipientEmail}
                onChange={(e) => {
                  setRecipientEmail(e.target.value);
                  if (fieldError) setFieldError(undefined);
                }}
                error={fieldError}
                errorNonce={errorNonce}
              />
            </div>
            <div data-flow-item="">
              <Input
                id="transfer-recipient-name"
                name="recipientName"
                autoComplete="name"
                label="Nombre del destinatario (opcional)"
                placeholder="Carlos Mendoza"
                value={recipientName}
                onChange={(e) => setRecipientName(e.target.value)}
              />
            </div>
          </>
        ) : (
          <>
            <div data-flow-item="">
              <Input
                id="resale-asking-price"
                name="askingPesos"
                inputMode="decimal"
                mono
                label="Precio de venta (MXN)"
                hint={`Tope anti-reventa: máximo ${formatMxnCents(cents(faceValueCents))}`}
                value={askingPesos}
                onChange={(e) => {
                  setAskingPesos(e.target.value);
                  if (fieldError) setFieldError(undefined);
                }}
                error={fieldError}
                errorNonce={errorNonce}
              />
            </div>
            <p data-flow-item="" className="m-0 text-xs text-[var(--ev-secondary)]">
              Tu boleto permanece a tu nombre hasta que otro fan complete el pago verificado; en ese
              instante tu código QR actual se revoca automáticamente.
            </p>
          </>
        )}
      </form>
    </Dialog>
  );
}
