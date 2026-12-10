/**
 * F2-005 (🔴 Tier Rojo) — Consumidor Queue FIFO de Notificaciones Waitlist (`waitlist-queue` / `eventos-waitlist`).
 * Cumple RF-07 y ADR-009:
 * - Ordena estrictamente cada lote en orden FIFO por `(eventId, releaseId, fifoPosition, joinedAtMs, claimId)`.
 * - Valida expiración `claimExpiresAtIso`: si ya venció, descarta con `ack()` sin enviar correo.
 * - Deduplica por `claimId` con caché LRU acotada (evita correos duplicados en retries).
 * - Envía enlace de reclamo 30m vía Cloudflare Email Service primario con failover automático a Resend
 *   (`AbortSignal.timeout(8_000)` + `Idempotency-Key: waitlist-claim-${claimId}`).
 * - En 5xx / 429 / 408 / timeout / error de red -> libera dedup y ejecuta `msg.retry({ delaySeconds: 15 })`.
 * - En 4xx permanente o payload inválido / phishing -> `msg.ack()` + log JSON estructurado sin PII ni tokens.
 */

import { isValidUuid } from "@eventos/ticketing-domain";
import {
  escapeHtml,
  type CloudflareEmailSendPayload,
  type CloudflareEmailSender,
  type FulfillmentFetchLike,
} from "../workflows/order-fulfillment";

const DEFAULT_FROM_EMAIL = "tickets@eventos.now";
const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const DEFAULT_HTTP_TIMEOUT_MS = 8_000;
const DEFAULT_RETRY_DELAY_SECONDS = 15;
const DEFAULT_MAX_DEDUP_ENTRIES = 10_000;
const WAITLIST_MIN_QTY = 1;
const WAITLIST_MAX_QTY = 6;

const STRICT_EMAIL_RE = /^[^\s@<>",;\\]+@[^\s@<>",;\\]+\.[^\s@<>",;\\]{2,}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const ISO_DATETIME_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const CLAIM_PATH_RE = /^\/(?:e\/[a-z0-9-]+|events\/[0-9a-f-]+)\/waitlist\/claim$/i;
const ALLOWED_CLAIM_ORIGINS = new Set<string>(["https://eventos.now", "https://www.eventos.now"]);

export interface WaitlistQueueMessage {
  readonly claimId: string;
  readonly entryId: string;
  readonly eventId: string;
  readonly releaseId?: string | null | undefined;
  readonly eventTitle?: string | undefined;
  readonly email: string;
  readonly fullName?: string | null | undefined;
  readonly qty: number;
  readonly fifoPosition: number;
  readonly joinedAtMs?: number | undefined;
  readonly claimUrl: string;
  readonly claimExpiresAtIso: string;
}

/** Subconjunto tipado de bindings (jamás declara `interface Env` manual, ADR-010). */
export interface WaitlistConsumerEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly EMAIL_SEND?: CloudflareEmailSender | undefined;
  readonly EMAIL?: CloudflareEmailSender | undefined;
  readonly EMAIL_FROM?: string | undefined;
  readonly EMAIL_FROM_TRANSACTIONAL?: string | undefined;
  readonly RESEND_API_KEY?: string | undefined;
}

export interface WaitlistDeduplicationStore {
  tryAcquire(claimId: string): boolean;
  release(claimId: string): void;
  has(claimId: string): boolean;
}

export interface WaitlistConsumerDeps {
  readonly deduplicationStore?: WaitlistDeduplicationStore | undefined;
  readonly cfEmailSender?: CloudflareEmailSender | undefined;
  readonly fetchImpl?: FulfillmentFetchLike | undefined;
  readonly now?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly retryDelaySeconds?: number | undefined;
}

export interface WaitlistDispatchedRecord {
  readonly claimId: string;
  readonly entryId: string;
  readonly eventId: string;
  readonly releaseId: string | null;
  readonly fifoPosition: number;
  readonly providerUsed: "cloudflare_email" | "resend_fallback";
  readonly messageId: string;
  readonly failoverReason: string | null;
}

export interface WaitlistBatchResult {
  readonly dispatched: readonly WaitlistDispatchedRecord[];
  readonly deduplicatedCount: number;
  readonly expiredCount: number;
  readonly invalidCount: number;
  readonly permanentFailureCount: number;
  readonly retriedCount: number;
}

export function createWaitlistDeduplicationStore(
  maxEntries: number = DEFAULT_MAX_DEDUP_ENTRIES,
): WaitlistDeduplicationStore {
  const safeMax = Number.isFinite(maxEntries) ? maxEntries : DEFAULT_MAX_DEDUP_ENTRIES;
  const limit = Math.max(16, Math.min(100_000, Math.trunc(safeMax)));
  const lru = new Map<string, true>();

  return {
    tryAcquire(claimId: string): boolean {
      if (lru.has(claimId)) {
        // Refrescar recencia LRU
        lru.delete(claimId);
        lru.set(claimId, true);
        return false;
      }
      if (lru.size >= limit) {
        const oldest = lru.keys().next().value;
        if (oldest !== undefined) {
          lru.delete(oldest);
        }
      }
      lru.set(claimId, true);
      return true;
    },
    release(claimId: string): void {
      lru.delete(claimId);
    },
    has(claimId: string): boolean {
      return lru.has(claimId);
    },
  };
}

const DEFAULT_WAITLIST_DEDUP_STORE = createWaitlistDeduplicationStore();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCleanString(
  obj: Record<string, unknown>,
  key: string,
  maxLen: number,
): string | undefined {
  const raw: unknown = Reflect.get(obj, key);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function readEnvString(
  env: WaitlistConsumerEnv | Env,
  key: keyof WaitlistConsumerEnv,
): string | undefined {
  const raw: unknown = Reflect.get(env, key);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readEnvEmailSender(env: WaitlistConsumerEnv | Env): CloudflareEmailSender | undefined {
  for (const key of ["EMAIL_SEND", "EMAIL"] as const) {
    const candidate: unknown = Reflect.get(env, key);
    if (candidate && typeof candidate === "object") {
      const sendFn: unknown = Reflect.get(candidate, "send");
      if (typeof sendFn === "function") {
        return {
          send: async (payload: CloudflareEmailSendPayload) => {
            const result: unknown = await (
              sendFn as (input: CloudflareEmailSendPayload) => Promise<unknown>
            ).call(candidate, payload);
            if (result && typeof result === "object") {
              const messageId: unknown = Reflect.get(result, "messageId");
              const id: unknown = Reflect.get(result, "id");
              if (typeof messageId === "string" && messageId.length > 0) {
                return { messageId };
              }
              if (typeof id === "string" && id.length > 0) {
                return { messageId: id };
              }
            }
            return undefined;
          },
        };
      }
    }
  }
  return undefined;
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_HTTP_TIMEOUT_MS;
  }
  return Math.max(50, Math.min(30_000, Math.trunc(timeoutMs)));
}

async function withAbortableTimeout<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const workPromise = work();
  // Evita unhandledrejection si work() rechaza tras expirar el temporizador
  workPromise.catch(() => {});
  try {
    return await Promise.race([
      workPromise,
      new Promise<never>((_resolve, reject) => {
        timerId = setTimeout(() => {
          const timeoutErr = new Error(`Waitlist email timed out after ${timeoutMs}ms`);
          timeoutErr.name = "TimeoutError";
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

function isSafeClaimUrl(rawUrl: string): boolean {
  if (rawUrl.length < 20 || rawUrl.length > 1024 || CONTROL_CHAR_RE.test(rawUrl)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (!ALLOWED_CLAIM_ORIGINS.has(parsed.origin)) return false;
  return CLAIM_PATH_RE.test(parsed.pathname);
}

interface NormalizedWaitlistMessage {
  readonly claimId: string;
  readonly entryId: string;
  readonly eventId: string;
  readonly releaseId: string | null;
  readonly eventTitle: string;
  readonly email: string;
  readonly fullName: string;
  readonly qty: number;
  readonly fifoPosition: number;
  readonly joinedAtMs: number;
  readonly claimUrl: string;
  readonly claimExpiresAtIso: string;
  readonly claimExpiresAtMs: number;
}

type ParseWaitlistResult =
  | { readonly ok: true; readonly message: NormalizedWaitlistMessage }
  | { readonly ok: false; readonly reason: string };

function parseWaitlistMessage(raw: unknown): ParseWaitlistResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: "body_not_object" };
  }

  const claimId = readCleanString(raw, "claimId", 64);
  if (!claimId || !isValidUuid(claimId)) {
    return { ok: false, reason: "invalid_claim_id" };
  }

  const entryId = readCleanString(raw, "entryId", 64);
  if (!entryId || !isValidUuid(entryId)) {
    return { ok: false, reason: "invalid_entry_id" };
  }

  const eventId = readCleanString(raw, "eventId", 64);
  if (!eventId || !isValidUuid(eventId)) {
    return { ok: false, reason: "invalid_event_id" };
  }

  let releaseId: string | null = null;
  const rawReleaseId: unknown = Reflect.get(raw, "releaseId");
  if (rawReleaseId !== undefined && rawReleaseId !== null) {
    const cleanRel = readCleanString(raw, "releaseId", 64);
    if (!cleanRel || !isValidUuid(cleanRel)) {
      return { ok: false, reason: "invalid_release_id" };
    }
    releaseId = cleanRel;
  }

  const rawEmail = readCleanString(raw, "email", 254)?.toLowerCase();
  if (!rawEmail || !STRICT_EMAIL_RE.test(rawEmail)) {
    return { ok: false, reason: "invalid_email" };
  }

  const rawQty: unknown = Reflect.get(raw, "qty");
  if (
    typeof rawQty !== "number" ||
    !Number.isSafeInteger(rawQty) ||
    rawQty < WAITLIST_MIN_QTY ||
    rawQty > WAITLIST_MAX_QTY
  ) {
    return { ok: false, reason: "invalid_qty" };
  }

  const rawPos: unknown = Reflect.get(raw, "fifoPosition");
  if (typeof rawPos !== "number" || !Number.isSafeInteger(rawPos) || rawPos < 1) {
    return { ok: false, reason: "invalid_fifo_position" };
  }

  let joinedAtMs = 0;
  const rawJoinedAt: unknown = Reflect.get(raw, "joinedAtMs");
  if (rawJoinedAt !== undefined) {
    if (typeof rawJoinedAt !== "number" || !Number.isSafeInteger(rawJoinedAt) || rawJoinedAt < 0) {
      return { ok: false, reason: "invalid_joined_at_ms" };
    }
    joinedAtMs = rawJoinedAt;
  }

  const claimUrl = readCleanString(raw, "claimUrl", 1024);
  if (!claimUrl || !isSafeClaimUrl(claimUrl)) {
    return { ok: false, reason: "invalid_claim_url" };
  }

  const claimExpiresAtIso = readCleanString(raw, "claimExpiresAtIso", 64);
  const claimExpiresAtMs =
    claimExpiresAtIso && ISO_DATETIME_WITH_TZ_RE.test(claimExpiresAtIso)
      ? Date.parse(claimExpiresAtIso)
      : Number.NaN;
  if (!claimExpiresAtIso || !Number.isFinite(claimExpiresAtMs)) {
    return { ok: false, reason: "invalid_claim_expires_at" };
  }

  const rawEventTitle: unknown = Reflect.get(raw, "eventTitle");
  let eventTitle = "Evento en eventos.now";
  if (rawEventTitle !== undefined && rawEventTitle !== null) {
    const cleanTitle = readCleanString(raw, "eventTitle", 160);
    if (!cleanTitle) {
      return { ok: false, reason: "invalid_event_title" };
    }
    eventTitle = cleanTitle;
  }

  const rawFullName: unknown = Reflect.get(raw, "fullName");
  let fullName = "Asistente";
  if (rawFullName !== undefined && rawFullName !== null && rawFullName !== "") {
    const cleanName = readCleanString(raw, "fullName", 120);
    if (!cleanName) {
      return { ok: false, reason: "invalid_full_name" };
    }
    fullName = cleanName;
  }

  return {
    ok: true,
    message: {
      claimId,
      entryId,
      eventId,
      releaseId,
      eventTitle,
      email: rawEmail,
      fullName,
      qty: rawQty,
      fifoPosition: rawPos,
      joinedAtMs,
      claimUrl,
      claimExpiresAtIso,
      claimExpiresAtMs,
    },
  };
}

function compareFifoItems(
  a: { readonly parsed: NormalizedWaitlistMessage },
  b: { readonly parsed: NormalizedWaitlistMessage },
): number {
  if (a.parsed.eventId !== b.parsed.eventId) {
    return a.parsed.eventId < b.parsed.eventId ? -1 : 1;
  }
  const relA = a.parsed.releaseId ?? "";
  const relB = b.parsed.releaseId ?? "";
  if (relA !== relB) {
    return relA < relB ? -1 : 1;
  }
  if (a.parsed.fifoPosition !== b.parsed.fifoPosition) {
    return a.parsed.fifoPosition - b.parsed.fifoPosition;
  }
  if (a.parsed.joinedAtMs !== b.parsed.joinedAtMs) {
    return a.parsed.joinedAtMs - b.parsed.joinedAtMs;
  }
  if (a.parsed.claimId !== b.parsed.claimId) {
    return a.parsed.claimId < b.parsed.claimId ? -1 : 1;
  }
  return 0;
}

function emitWaitlistConsumerLog(
  level: "info" | "warn",
  payload: {
    readonly event: string;
    readonly messageId: string;
    readonly claimId?: string | undefined;
    readonly entryId?: string | undefined;
    readonly eventId?: string | undefined;
    readonly releaseId?: string | null | undefined;
    readonly fifoPosition?: number | undefined;
    readonly providerUsed?: string | undefined;
    readonly failoverReason?: string | null | undefined;
    readonly httpStatus?: number | undefined;
    readonly reason?: string | undefined;
  },
): void {
  // Jamás loggear email, nombre, claimUrl, claimToken, secretos ni payload crudo (ADR-010)
  const serialized = JSON.stringify({
    service: "eventos-workflows-worker",
    domain: "consumers.waitlist",
    ...payload,
  });
  if (level === "warn") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}

function renderWaitlistClaimEmail(msg: NormalizedWaitlistMessage): {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
} {
  const ticketNoun = msg.qty === 1 ? "boleto" : "boletos";
  const subject = `Tu lugar en lista de espera está listo · ${msg.eventTitle}`;
  const safeHref = escapeHtml(msg.claimUrl);

  const html = `<!doctype html>
<html lang="es-MX">
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background:#000000;color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#09090b;border:1px solid #27272a;border-radius:16px;padding:24px;">
    <p style="margin:0 0 8px;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#00c853;font-weight:700;">eventos.now · Acceso Prioritario Lista de Espera</p>
    <h1 style="margin:0 0 12px;font-size:22px;line-height:1.25;color:#ffffff;">Hola, ${escapeHtml(msg.fullName)}</h1>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.5;color:#a1a1aa;">Se liberaron lugares para <strong style="color:#ffffff;">${escapeHtml(msg.eventTitle)}</strong>. Tienes acceso prioritario para reclamar hasta <strong>${msg.qty} ${ticketNoun}</strong> durante los próximos 30 minutos.</p>
    <a href="${safeHref}" style="display:inline-block;background:#00c853;color:#000000;text-decoration:none;font-weight:700;font-size:14px;padding:12px 20px;border-radius:999px;">Reclamar mis ${ticketNoun} ahora</a>
    <p style="margin:18px 0 0;font-size:12px;color:#71717a;">Enlace personal de un solo uso. Expira el ${escapeHtml(msg.claimExpiresAtIso)}.</p>
  </div>
</body>
</html>`;

  const text = [
    `eventos.now — Acceso prioritario para ${msg.eventTitle}`,
    `Hola, ${msg.fullName}.`,
    `Se liberó tu turno (posición FIFO #${msg.fifoPosition}) para ${msg.qty} ${ticketNoun}.`,
    `Reclama tu acceso único (vigencia 30 min, expira ${msg.claimExpiresAtIso}):`,
    msg.claimUrl,
  ].join("\n");

  return { subject, html, text };
}

function classifyProviderError(err: unknown): {
  readonly status: number | null;
  readonly reason: string;
  readonly permanent4xx: boolean;
} {
  if (err && typeof err === "object") {
    const rawStatus: unknown = Reflect.get(err, "status");
    if (typeof rawStatus === "number" && Number.isSafeInteger(rawStatus)) {
      const permanent4xx =
        rawStatus >= 400 && rawStatus < 500 && rawStatus !== 408 && rawStatus !== 429;
      return {
        status: rawStatus,
        reason: `cf_email_http_${rawStatus}`,
        permanent4xx,
      };
    }
  }
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return { status: null, reason: "cf_email_timeout", permanent4xx: false };
    }
    const statusMatch = /\bHTTP\s+(\d{3})\b/i.exec(err.message);
    if (statusMatch?.[1]) {
      const code = Number.parseInt(statusMatch[1], 10);
      const permanent4xx = code >= 400 && code < 500 && code !== 408 && code !== 429;
      return { status: code, reason: `cf_email_http_${code}`, permanent4xx };
    }
    if (/E_DAILY_LIMIT_EXCEEDED|429/i.test(err.message)) {
      return { status: 429, reason: "cf_email_rate_limited", permanent4xx: false };
    }
    return { status: null, reason: "cf_email_rejected", permanent4xx: false };
  }
  return { status: null, reason: "cf_email_unknown_error", permanent4xx: false };
}

type EmailDispatchOutcome =
  | {
      readonly ok: true;
      readonly providerUsed: "cloudflare_email" | "resend_fallback";
      readonly messageId: string;
      readonly failoverReason: string | null;
    }
  | {
      readonly ok: false;
      readonly retryable: boolean;
      readonly reason: string;
      readonly httpStatus?: number | undefined;
    };

async function dispatchWaitlistClaimEmail(input: {
  readonly message: NormalizedWaitlistMessage;
  readonly env: WaitlistConsumerEnv | Env;
  readonly cfEmailSender?: CloudflareEmailSender | undefined;
  readonly fetchImpl?: FulfillmentFetchLike | undefined;
  readonly timeoutMs: number;
  readonly messageId: string;
}): Promise<EmailDispatchOutcome> {
  const { message, env, timeoutMs } = input;
  const from =
    readEnvString(env, "EMAIL_FROM") ??
    readEnvString(env, "EMAIL_FROM_TRANSACTIONAL") ??
    DEFAULT_FROM_EMAIL;
  const idempotencyKey = `waitlist-claim-${message.claimId}`;
  const rendered = renderWaitlistClaimEmail(message);

  const cfSender = input.cfEmailSender ?? readEnvEmailSender(env);
  const resendApiKey = readEnvString(env, "RESEND_API_KEY");
  let failoverReason: string;

  if (cfSender) {
    try {
      const result = await withAbortableTimeout(
        () =>
          cfSender.send({
            from,
            to: message.email,
            subject: rendered.subject,
            html: rendered.html,
            text: rendered.text,
            headers: {
              "Idempotency-Key": idempotencyKey,
              "X-Waitlist-Claim-Id": message.claimId,
            },
          }),
        timeoutMs,
      );
      const providerMessageId =
        result && typeof result.messageId === "string" && result.messageId.length > 0
          ? result.messageId
          : `cf-${idempotencyKey}`;
      return {
        ok: true,
        providerUsed: "cloudflare_email",
        messageId: providerMessageId,
        failoverReason: null,
      };
    } catch (err) {
      const classified = classifyProviderError(err);
      failoverReason = classified.reason;
      if (classified.permanent4xx && !resendApiKey) {
        return {
          ok: false,
          retryable: false,
          reason: classified.reason,
          ...(classified.status !== null ? { httpStatus: classified.status } : {}),
        };
      }
      emitWaitlistConsumerLog("warn", {
        event: "waitlist.email.failover_triggered",
        messageId: input.messageId,
        claimId: message.claimId,
        entryId: message.entryId,
        eventId: message.eventId,
        releaseId: message.releaseId,
        fifoPosition: message.fifoPosition,
        providerUsed: "resend_fallback",
        failoverReason,
      });
    }
  } else {
    failoverReason = "cf_email_binding_unconfigured";
  }

  if (!resendApiKey) {
    return {
      ok: false,
      retryable: true,
      reason: failoverReason,
    };
  }

  const fetchImpl = input.fetchImpl ?? ((req, init) => fetch(req, init));
  let response: Response;
  try {
    response = await fetchImpl(RESEND_EMAILS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        from,
        to: [message.email],
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      retryable: true,
      reason: isTimeout ? "resend_timeout" : "resend_network_error",
    };
  }

  if (!response.ok) {
    const isRetryable =
      response.status >= 500 || response.status === 429 || response.status === 408;
    return {
      ok: false,
      retryable: isRetryable,
      reason: `resend_http_${response.status}`,
      httpStatus: response.status,
    };
  }

  let providerMessageId = `resend-${idempotencyKey}`;
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object") {
      const idVal: unknown = Reflect.get(parsed, "id");
      if (typeof idVal === "string" && idVal.trim().length > 0) {
        providerMessageId = idVal.trim();
      }
    }
  } catch {
    // Respuesta 2xx sin JSON: conservar ID determinista
  }

  return {
    ok: true,
    providerUsed: "resend_fallback",
    messageId: providerMessageId,
    failoverReason,
  };
}

/**
 * Consumidor FIFO idempotente para `waitlist-queue` / `eventos-waitlist`.
 * Puede invocarse directamente desde `WorkflowsWorkerEntrypoint.queue(batch)`.
 */
export async function handleWaitlistQueueBatch(
  batch: MessageBatch<unknown>,
  env: WaitlistConsumerEnv | Env,
  deps: WaitlistConsumerDeps = {},
): Promise<WaitlistBatchResult> {
  const dedup = deps.deduplicationStore ?? DEFAULT_WAITLIST_DEDUP_STORE;
  const nowFn = deps.now ?? (() => Date.now());
  const timeoutMs = clampTimeoutMs(deps.timeoutMs);
  const retryDelaySeconds =
    typeof deps.retryDelaySeconds === "number" &&
    Number.isSafeInteger(deps.retryDelaySeconds) &&
    deps.retryDelaySeconds >= 1
      ? deps.retryDelaySeconds
      : DEFAULT_RETRY_DELAY_SECONDS;

  const dispatched: WaitlistDispatchedRecord[] = [];
  let deduplicatedCount = 0;
  let expiredCount = 0;
  let invalidCount = 0;
  let permanentFailureCount = 0;
  let retriedCount = 0;

  // 1. Validar todos los mensajes; ack inmediato a payloads malformados sin PII en logs
  const validItems: Array<{
    readonly msg: Message<unknown>;
    readonly parsed: NormalizedWaitlistMessage;
  }> = [];

  for (const msg of batch.messages) {
    const parsedResult = parseWaitlistMessage(msg.body);
    if (!parsedResult.ok) {
      invalidCount += 1;
      emitWaitlistConsumerLog("warn", {
        event: "waitlist.message.malformed_dlq",
        messageId: msg.id,
        reason: parsedResult.reason,
      });
      msg.ack();
      continue;
    }
    validItems.push({ msg, parsed: parsedResult.message });
  }

  // 2. Orden estricto FIFO por (eventId, releaseId, fifoPosition, joinedAtMs, claimId)
  validItems.sort(compareFifoItems);

  // 3. Procesar secuencialmente en orden FIFO estricto
  for (const { msg, parsed } of validItems) {
    const nowMs = nowFn();
    if (parsed.claimExpiresAtMs <= nowMs) {
      expiredCount += 1;
      emitWaitlistConsumerLog("info", {
        event: "waitlist.claim.expired_skipped",
        messageId: msg.id,
        claimId: parsed.claimId,
        entryId: parsed.entryId,
        eventId: parsed.eventId,
        releaseId: parsed.releaseId,
        fifoPosition: parsed.fifoPosition,
      });
      msg.ack();
      continue;
    }

    if (!dedup.tryAcquire(parsed.claimId)) {
      deduplicatedCount += 1;
      emitWaitlistConsumerLog("info", {
        event: "waitlist.claim.deduplicated",
        messageId: msg.id,
        claimId: parsed.claimId,
        entryId: parsed.entryId,
        eventId: parsed.eventId,
        releaseId: parsed.releaseId,
        fifoPosition: parsed.fifoPosition,
      });
      msg.ack();
      continue;
    }

    const outcome = await dispatchWaitlistClaimEmail({
      message: parsed,
      env,
      cfEmailSender: deps.cfEmailSender,
      fetchImpl: deps.fetchImpl,
      timeoutMs,
      messageId: msg.id,
    });

    if (outcome.ok) {
      dispatched.push({
        claimId: parsed.claimId,
        entryId: parsed.entryId,
        eventId: parsed.eventId,
        releaseId: parsed.releaseId,
        fifoPosition: parsed.fifoPosition,
        providerUsed: outcome.providerUsed,
        messageId: outcome.messageId,
        failoverReason: outcome.failoverReason,
      });
      emitWaitlistConsumerLog("info", {
        event: "waitlist.claim.notified",
        messageId: msg.id,
        claimId: parsed.claimId,
        entryId: parsed.entryId,
        eventId: parsed.eventId,
        releaseId: parsed.releaseId,
        fifoPosition: parsed.fifoPosition,
        providerUsed: outcome.providerUsed,
        failoverReason: outcome.failoverReason,
      });
      msg.ack();
      continue;
    }

    if (outcome.retryable) {
      // Liberar dedup para permitir reentrega limpia tras retry
      dedup.release(parsed.claimId);
      retriedCount += 1;
      emitWaitlistConsumerLog("warn", {
        event: "waitlist.claim.retry_scheduled",
        messageId: msg.id,
        claimId: parsed.claimId,
        entryId: parsed.entryId,
        eventId: parsed.eventId,
        releaseId: parsed.releaseId,
        fifoPosition: parsed.fifoPosition,
        httpStatus: outcome.httpStatus,
        reason: outcome.reason,
      });
      msg.retry({ delaySeconds: retryDelaySeconds });
      continue;
    }

    permanentFailureCount += 1;
    emitWaitlistConsumerLog("warn", {
      event: "waitlist.claim.permanent_error_acked",
      messageId: msg.id,
      claimId: parsed.claimId,
      entryId: parsed.entryId,
      eventId: parsed.eventId,
      releaseId: parsed.releaseId,
      fifoPosition: parsed.fifoPosition,
      httpStatus: outcome.httpStatus,
      reason: outcome.reason,
    });
    msg.ack();
  }

  return {
    dispatched,
    deduplicatedCount,
    expiredCount,
    invalidCount,
    permanentFailureCount,
    retriedCount,
  };
}
