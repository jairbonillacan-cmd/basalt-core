/**
 * Production Fail-Closed OTP Email Delivery Adapter (`OtpDeliveryAdapter`).
 * Priority:
 *  1. Cloudflare Email Service native binding (`env.EMAIL_SEND`)
 *  2. Resend HTTP API failover (`RESEND_API_KEY`)
 *  3. Fail-closed (`null`) outside `development` / `test` when neither is configured.
 *
 * Security invariants (ADR-010):
 *  - NEVER logs recipient email addresses, OTP codes, or API keys.
 *  - Enforces strict 8s AbortController timeout on outbound HTTP.
 */

import { emitSafeAuditLog } from "../auth/crypto";
import type { OtpDeliveryAdapter, OtpDeliveryPayload } from "../auth/otp";
import { readOptionalEnvValue } from "../auth/types";

const RESEND_API_URL = "https://api.resend.com/emails";
const EMAIL_HTTP_TIMEOUT_MS = 8_000;
const HEADER_INJECTION_RE = /[\r\n]/;

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function buildOtpPlainText(code: string, ttlMinutes: number, originBoundLine: string): string {
  return [
    `Tu código de acceso para eventos.now es: ${code}`,
    "",
    `Este código expira en ${ttlMinutes} minutos y es de un solo uso.`,
    "Si no solicitaste este acceso, ignora este mensaje.",
    "",
    originBoundLine,
  ].join("\n");
}

function buildOtpHtml(code: string, ttlMinutes: number): string {
  const safeCode = code.replace(/[^0-9A-Za-z-]/g, "");
  return `<!doctype html><html lang="es"><body style="margin:0;padding:24px;background:#070708;color:#fbf9fc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif"><div style="max-width:440px;margin:0 auto;padding:28px;border:1px solid #242428;border-radius:16px;background:#0e0e11"><p style="margin:0 0 12px;font-size:14px;color:#a1a1aa">eventos<span style="color:#00c853">.</span>now</p><h1 style="margin:0 0 12px;font-size:20px;color:#ffffff">Tu código de verificación</h1><p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#d4d4d8">Usa este código de un solo uso para iniciar sesión. Expira en ${ttlMinutes} minutos.</p><div style="padding:16px 20px;border-radius:12px;background:#000000;border:1px solid #27272a;text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;font-weight:700;letter-spacing:0.25em;color:#ffffff">${safeCode}</div><p style="margin:20px 0 0;font-size:12px;color:#71717a">Si no solicitaste este código, puedes ignorar este correo.</p></div></body></html>`;
}

function buildRfc5322Message(input: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}): string {
  const safeFrom = sanitizeHeaderValue(input.from);
  const safeTo = sanitizeHeaderValue(input.to);
  const safeSubject = sanitizeHeaderValue(input.subject);
  return [
    `From: eventos.now <${safeFrom}>`,
    `To: <${safeTo}>`,
    `Subject: ${safeSubject}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    input.text,
  ].join("\r\n");
}

interface CfEmailBindingLike {
  send(message: unknown): Promise<void>;
}

function getCfEmailBinding(env: Env | undefined): CfEmailBindingLike | null {
  if (!env) return null;
  const candidate: unknown = Reflect.get(env, "EMAIL_SEND");
  if (candidate && typeof candidate === "object") {
    const sendFn: unknown = Reflect.get(candidate, "send");
    if (typeof sendFn === "function") {
      return candidate as CfEmailBindingLike;
    }
  }
  return null;
}

export interface ProductionOtpDeliveryOptions {
  readonly fetchImpl?: typeof fetch | undefined;
}

export function createProductionOtpDelivery(
  env: Env | undefined,
  options: ProductionOtpDeliveryOptions = {},
): OtpDeliveryAdapter | null {
  const cfEmail = getCfEmailBinding(env);
  const resendApiKey = readOptionalEnvValue(env, "RESEND_API_KEY");
  const fromAddress =
    readOptionalEnvValue(env, "EMAIL_FROM_TRANSACTIONAL") ?? "tickets@eventos.now";

  if (!cfEmail && !resendApiKey) {
    return null;
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  return {
    async sendEmailOtp(input: OtpDeliveryPayload): Promise<void> {
      const recipient = input.email.trim().toLowerCase();
      if (!recipient || HEADER_INJECTION_RE.test(recipient)) {
        throw new Error("OTP_INVALID_RECIPIENT");
      }
      const ttlMinutes = Math.max(1, Math.ceil(input.expiresInSeconds / 60));
      const subject = "Tu código de acceso — eventos.now";
      const text = buildOtpPlainText(input.code, ttlMinutes, input.originBoundLine);
      const html = buildOtpHtml(input.code, ttlMinutes);

      // 1. Primary: Cloudflare Email Service native binding
      if (cfEmail) {
        try {
          const rawMime = buildRfc5322Message({
            from: fromAddress,
            to: recipient,
            subject,
            text,
          });
          await cfEmail.send({
            from: fromAddress,
            to: recipient,
            raw: rawMime,
          });
          emitSafeAuditLog({
            event: "otp.delivery.cloudflare_email_sent",
            outcome: "allow",
            timestamp: new Date().toISOString(),
          });
          return;
        } catch {
          if (!resendApiKey) {
            emitSafeAuditLog({
              event: "otp.delivery.cloudflare_email_failed",
              outcome: "error",
              timestamp: new Date().toISOString(),
            });
            throw new Error("OTP_DELIVERY_FAILED");
          }
          // Fall through cleanly to Resend failover
        }
      }

      // 2. Failover: Resend HTTP API
      if (!resendApiKey) {
        throw new Error("OTP_DELIVERY_UNAVAILABLE");
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), EMAIL_HTTP_TIMEOUT_MS);
      try {
        const res = await fetchFn(RESEND_API_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${resendApiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            from: `eventos.now <${sanitizeHeaderValue(fromAddress)}>`,
            to: [recipient],
            subject,
            text,
            html,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          emitSafeAuditLog({
            event: "otp.delivery.resend_http_error",
            outcome: "error",
            code: `HTTP_${res.status}`,
            provider: "resend",
            timestamp: new Date().toISOString(),
          });
          throw new Error(`OTP_RESEND_HTTP_${res.status}`);
        }
        emitSafeAuditLog({
          event: "otp.delivery.resend_sent",
          outcome: "allow",
          timestamp: new Date().toISOString(),
        });
      } finally {
        clearTimeout(timeoutId);
      }
    },
  };
}
