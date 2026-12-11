/**
 * F1-011 (🔴 Tier Rojo) — API Financiera de Promoter Studio (`/api/v1/studio/orgs/:orgId/...`).
 * Cumple RF-05, RF-10, ADR-005, ADR-006, ADR-009 y ADR-010:
 * - `POST /orgs/:orgId/orders/:orderId/refund`:
 *   - Protegido con `requireOrgPermission(authService, { permission: "orders:refund" })`:
 *     exige `owner`/`finance` + Step-Up Authentication (<=10 min) + CSRF `Origin` + aislamiento cross-tenant (`403`).
 *   - Deduplicación atómica anti-TOCTOU por `Idempotency-Key` + candado por `orderId` (resiste ráfagas `Promise.all`).
 *   - Revocación INMEDIATA de todos los `qrNonce` de la orden (`revokedNonces` consultable) ANTES del refund en pasarela.
 *   - Rechaza `409 ORDER_ALREADY_REFUNDED` si ya fue reembolsada/disputada y `422 INVALID_REFUND_AMOUNT` si excede el monto pagado (`Cents` BIGINT).
 *   - Escribe entrada inmutable en `audit_logs` sin PII/secretos.
 * - `POST /orgs/:orgId/events/:eventId/cancel`:
 *   - Cancelación masiva de evento con Step-Up (`orders:refund`), revocación inmediata de todos los boletos activos
 *     y despacho de reembolsos por cada orden pagada + `audit_logs`.
 * - `POST /orgs/:orgId/exports` y `GET /orgs/:orgId/exports/:jobId`:
 *   - Exportación CSV RFC-4180 (anti CSV-Injection + SHA-256 + URL efímera <=15 min; `>10k` filas delegadas a `ExportContainerDO`),
 *     con aislamiento cross-org (`403`) y anti-IDOR estricto.
 */

import {
  ZERO_CENTS,
  addCents,
  cents,
  decodeBase64UrlStrict,
  generateUuidV7,
  isValidUuid,
  toSafeNumber,
  type Cents,
} from "@eventos/ticketing-domain";
import { Hono } from "hono";
import {
  emitSafeAuditLog,
  hmacSha256Base64Url,
  randomBase64Url,
  sha256Base64Url,
  sha256Bytes,
  timingSafeEqualString,
} from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import {
  authErrorResponse,
  parseStrictJsonObject,
  readOptionalEnvValue,
  type AuthAppEnv,
} from "../../auth/types";
import { requireOrgPermission } from "../../middleware/rbac";

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const CSV_FORMULA_TRIGGER_RE = /^[=+\-@]/;
const CSV_LEADING_CTRL_RE = /^[\t\r\n]/;
const CSV_STRIP_LEADING_RE = /^[\s\uFEFF\u00A0\u200B-\u200D\u2060\v\f]+/u;
const CSV_NEEDS_QUOTING_RE = /[",\r\n]/;
const EXPORT_CONTAINER_THRESHOLD_ROWS = 10_000;
const EXPORT_URL_TTL_MS = 15 * 60 * 1_000;
const MIN_EXPORT_SIGNING_SECRET_BYTES = 32;
const MAX_STORED_EXPORT_JOBS = 64;
const MAX_TOTAL_EXPORT_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_NOTE_LEN = 280;
const TEXT_ENCODER = new TextEncoder();

type FinanceRefundReason = "refund" | "event_cancelled" | "chargeback_dispute";
type FinanceOrderStatus = "paid" | "pending" | "refunded" | "disputed" | "cancelled";
type FinancePaymentProvider = "stripe_connect" | "mercadopago" | "free";
type FinanceExportKind = "orders_csv" | "attendees_csv" | "fiscal_summary";
type FinanceAuditAction =
  | "order.refunded_and_revoked"
  | "order.disputed_and_revoked"
  | "event.cancelled_and_revoked"
  | "report.export_generated";

const VALID_REFUND_REASONS = new Set<FinanceRefundReason>([
  "refund",
  "event_cancelled",
  "chargeback_dispute",
]);

const VALID_EXPORT_KINDS = new Set<FinanceExportKind>([
  "orders_csv",
  "attendees_csv",
  "fiscal_summary",
]);

const VALID_STATUS_FILTERS = new Set<string>([
  "all",
  "paid",
  "pending",
  "refunded",
  "disputed",
  "cancelled",
]);

const REFUND_BODY_KEYS = new Set<string>([
  "amountCents",
  "reason",
  "refundApplicationFee",
  "note",
]);

const CANCEL_EVENT_BODY_KEYS = new Set<string>(["reason", "refundApplicationFee"]);

const CREATE_EXPORT_BODY_KEYS = new Set<string>(["kind", "eventId", "statusFilter"]);

export interface FinanceTicketRecord {
  readonly ticketId: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly qrNonceB64Url: string;
  status: "valid" | "checked_in" | "revoked";
}

interface FinanceEventRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly title: string;
  status: "draft" | "published" | "cancelled" | "ended";
  cancelledAtIso: string | null;
}

interface FinanceOrderRecord {
  readonly id: string;
  readonly orderCode: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerDisplayName: string;
  readonly buyerEmailMasked: string;
  readonly provider: FinancePaymentProvider;
  readonly externalPaymentId: string;
  readonly stripeAccountId: string | null;
  readonly paymentMethod: string;
  status: FinanceOrderStatus;
  readonly paidAmountCents: Cents;
  readonly organizerNetCents: Cents;
  readonly platformFeeCents: Cents;
  readonly rpCode: string | null;
  readonly createdAtIso: string;
  refundedAmountCents: Cents;
  refundedAtIso: string | null;
}

interface FinanceRevokedNonceRecord {
  readonly qrNonceB64Url: string;
  readonly ticketId: string;
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly revokedAtIso: string;
  readonly reason: FinanceRefundReason;
  readonly actorUserId: string;
}

interface FinanceAuditLogRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly eventId: string | null;
  readonly entityType: "order" | "event" | "export";
  readonly entityId: string;
  readonly actorUserId: string;
  readonly action: FinanceAuditAction;
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly occurredAtIso: string;
}

export interface FinanceExportRow {
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerName: string;
  readonly buyerEmailMasked: string;
  readonly status: FinanceOrderStatus;
  readonly paymentMethod: string;
  readonly ticketsCount: number;
  readonly grossCents: Cents;
  readonly organizerNetCents: Cents;
  readonly platformFeeCents: Cents;
  readonly rpCode: string | null;
  readonly createdAtIso: string;
}

export interface StudioExportJobDto {
  readonly jobId: string;
  readonly organizationId: string;
  readonly eventId: string | null;
  readonly actorUserId: string;
  readonly kind: FinanceExportKind;
  readonly status: "completed";
  readonly engine: "export_container_do" | "worker_stream";
  readonly rowCount: number;
  readonly byteLength: number;
  readonly sha256Hex: string;
  readonly downloadUrl: string;
  readonly expiresAtIso: string;
  readonly createdAtIso: string;
  readonly completedAtIso: string;
}

export interface RefundOrderResponseDto {
  readonly refundId: string;
  readonly workflowId: string;
  readonly orderId: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly status: "refunded" | "disputed";
  readonly reason: FinanceRefundReason;
  readonly amountCents: number;
  readonly currency: "MXN";
  readonly revokedNoncesCount: number;
  readonly revokedAtIso: string;
  readonly auditLogId: string;
  readonly idempotentReplay: boolean;
}

export interface CancelEventResponseDto {
  readonly eventId: string;
  readonly organizationId: string;
  readonly status: "cancelled";
  readonly cancelledAtIso: string;
  readonly refundedOrdersCount: number;
  readonly revokedTicketsCount: number;
  readonly totalRefundedCents: number;
  readonly workflowIds: readonly string[];
  readonly auditLogId: string;
  readonly idempotentReplay: boolean;
}

export interface RefundWorkflowDispatchInput {
  readonly orderId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly reason: FinanceRefundReason;
  readonly provider: FinancePaymentProvider;
  readonly externalPaymentId: string;
  readonly stripeAccountId: string | null;
  readonly refundApplicationFee: boolean;
  readonly amountCents: number;
  readonly originalAmountCents: number;
  readonly idempotencyKey: string;
  readonly revokedNonces: readonly FinanceRevokedNonceRecord[];
}

interface RefundWorkflowDispatcher {
  triggerRefundAndRevoke(
    input: RefundWorkflowDispatchInput,
    env?: Env,
  ): Promise<{ readonly workflowId: string }>;
}

interface ExportContainerDispatchInput {
  readonly orgId: string;
  readonly actorUserId: string;
  readonly eventId: string | null;
  readonly kind: FinanceExportKind;
  readonly rows: readonly FinanceExportRow[];
}

export interface ExportContainerDispatcher {
  runMassiveExport(input: ExportContainerDispatchInput, env?: Env): Promise<StudioExportJobDto>;
}

interface StoredExportJobEntry {
  readonly job: StudioExportJobDto;
  readonly expiresAtMs: number;
  readonly csvBytes: Uint8Array<ArrayBuffer> | null;
}

export interface StudioFinanceStore {
  seedEvent(event: FinanceEventRecord): FinanceEventRecord;
  seedOrder(order: FinanceOrderRecord, tickets: readonly FinanceTicketRecord[]): void;
  addTicketToOrder(orderId: string, ticket: FinanceTicketRecord): boolean;
  seedExtraExportRows(orgId: string, rows: readonly FinanceExportRow[]): void;
  getEventForOrg(orgId: string, eventId: string): FinanceEventRecord | null;
  getOrderForOrg(orgId: string, orderId: string): FinanceOrderRecord | null;
  listOrdersByEventForOrg(orgId: string, eventId: string): readonly FinanceOrderRecord[];
  listTicketsByOrder(orderId: string): readonly FinanceTicketRecord[];
  listTicketsByEvent(orgId: string, eventId: string): readonly FinanceTicketRecord[];
  revokeOrderNonces(input: {
    readonly orgId: string;
    readonly orderId: string;
    readonly reason: FinanceRefundReason;
    readonly actorUserId: string;
    readonly revokedAtIso: string;
  }): readonly FinanceRevokedNonceRecord[];
  revokeEventNonces(input: {
    readonly orgId: string;
    readonly eventId: string;
    readonly reason: FinanceRefundReason;
    readonly actorUserId: string;
    readonly revokedAtIso: string;
  }): readonly FinanceRevokedNonceRecord[];
  isNonceRevoked(eventId: string, qrNonceB64Url: string): boolean;
  listRevokedNonces(orgId: string, eventId?: string): readonly FinanceRevokedNonceRecord[];
  markOrderStatus(input: {
    readonly orgId: string;
    readonly orderId: string;
    readonly status: "refunded" | "disputed";
    readonly refundedAmountCents: Cents;
    readonly refundedAtIso: string;
  }): void;
  markEventCancelled(orgId: string, eventId: string, cancelledAtIso: string): void;
  listExportRowsForOrg(
    orgId: string,
    filters?: {
      readonly eventId?: string | null | undefined;
      readonly statusFilter?: string | undefined;
    },
  ): readonly FinanceExportRow[];
  saveExportJob(
    job: StudioExportJobDto,
    options?: {
      readonly expiresAtMs?: number | undefined;
      readonly csvBytes?: Uint8Array<ArrayBuffer> | null | undefined;
    },
  ): StudioExportJobDto;
  getExportJobForOrg(orgId: string, jobId: string): StudioExportJobDto | null;
  getExportJobEntryForOrg(orgId: string, jobId: string): StoredExportJobEntry | null;
  appendAuditLog(entry: FinanceAuditLogRecord): FinanceAuditLogRecord;
  listAuditLogsForOrg(orgId: string): readonly FinanceAuditLogRecord[];
}

export interface StudioFinanceRoutesOptions {
  readonly authService: AuthService;
  readonly store?: StudioFinanceStore | undefined;
  readonly workflowDispatcher?: RefundWorkflowDispatcher | undefined;
  readonly exportDispatcher?: ExportContainerDispatcher | undefined;
  readonly signingSecretOverride?: string | undefined;
  readonly onNoncesRevoked?: ((records: readonly FinanceRevokedNonceRecord[]) => void) | undefined;
  readonly onOrderStatusChanged?:
    | ((event: {
        readonly orgId: string;
        readonly orderId: string;
        readonly eventId: string;
        readonly actorUserId?: string | undefined;
        readonly status: "refunded" | "disputed";
        readonly refundedAtIso: string;
      }) => void | Promise<void>)
    | undefined;
  readonly onEventCancelled?:
    | ((event: {
        readonly orgId: string;
        readonly eventId: string;
        readonly cancelledAtIso: string;
      }) => void)
    | undefined;
  readonly now?: (() => number) | undefined;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

function neutralizeCsvCell(raw: string): string {
  const withoutNul = raw.includes("\0") ? raw.replace(/\0/g, "") : raw;
  if (withoutNul.length === 0) return "";
  if (CSV_FORMULA_TRIGGER_RE.test(withoutNul) || CSV_LEADING_CTRL_RE.test(withoutNul)) {
    return `'${withoutNul}`;
  }
  const stripped = withoutNul.replace(CSV_STRIP_LEADING_RE, "");
  if (stripped.length > 0 && CSV_FORMULA_TRIGGER_RE.test(stripped)) {
    return `'${withoutNul}`;
  }
  return withoutNul;
}

function formatCsvCell(raw: string): string {
  const safe = neutralizeCsvCell(raw);
  if (!CSV_NEEDS_QUOTING_RE.test(safe)) return safe;
  return `"${safe.replace(/"/g, '""')}"`;
}

function formatCentsDecimal(amount: Cents): string {
  const whole = amount / 100n;
  const frac = (amount % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}`;
}

async function buildSafeExportCsvMetrics(rows: readonly FinanceExportRow[]): Promise<{
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly byteLength: number;
  readonly sha256Hex: string;
}> {
  const lines: string[] = [
    "order_id,order_code,event_id,event_title,buyer_name,buyer_email_masked,status,payment_method,tickets_count,gross_mxn,organizer_net_mxn,platform_fee_mxn,rp_code,created_at\r\n",
  ];
  for (const row of rows) {
    lines.push(
      `${[
        formatCsvCell(row.orderId),
        formatCsvCell(row.orderCode),
        formatCsvCell(row.eventId),
        formatCsvCell(row.eventTitle),
        formatCsvCell(row.buyerName),
        formatCsvCell(row.buyerEmailMasked),
        formatCsvCell(row.status),
        formatCsvCell(row.paymentMethod),
        String(row.ticketsCount),
        formatCentsDecimal(row.grossCents),
        formatCentsDecimal(row.organizerNetCents),
        formatCentsDecimal(row.platformFeeCents),
        formatCsvCell(row.rpCode ?? ""),
        formatCsvCell(row.createdAtIso),
      ].join(",")}\r\n`,
    );
  }
  const encoded = TEXT_ENCODER.encode(lines.join(""));
  const bytes = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  bytes.set(encoded);
  const digest = await sha256Bytes(bytes);
  return {
    bytes,
    byteLength: bytes.byteLength,
    sha256Hex: bytesToHex(digest),
  };
}

const SEED_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";
const SEED_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";

export function createStudioFinanceStore(options?: {
  readonly seedDemoData?: boolean | undefined;
}): StudioFinanceStore {
  const events = new Map<string, FinanceEventRecord>();
  const orders = new Map<string, FinanceOrderRecord>();
  const ticketsByOrder = new Map<string, FinanceTicketRecord[]>();
  const revokedByKey = new Map<string, FinanceRevokedNonceRecord>();
  const extraExportRowsByOrg = new Map<string, FinanceExportRow[]>();
  const exportJobs = new Map<string, StoredExportJobEntry>();
  let totalExportCacheBytes = 0;
  const auditLogs: FinanceAuditLogRecord[] = [];

  const nonceKey = (eventId: string, qrNonceB64Url: string) => `${eventId}:${qrNonceB64Url}`;

  const store: StudioFinanceStore = {
    seedEvent(event) {
      events.set(event.id, { ...event });
      return events.get(event.id)!;
    },
    seedOrder(order, tickets) {
      orders.set(order.id, { ...order });
      ticketsByOrder.set(
        order.id,
        tickets.map((t) => ({ ...t })),
      );
    },
    addTicketToOrder(orderId, ticket) {
      if (!orders.has(orderId)) return false;
      const existing = ticketsByOrder.get(orderId) ?? [];
      if (existing.some((t) => t.ticketId === ticket.ticketId)) {
        return true;
      }
      existing.push({ ...ticket, orderId });
      ticketsByOrder.set(orderId, existing);
      return true;
    },
    seedExtraExportRows(orgId, rows) {
      const existing = extraExportRowsByOrg.get(orgId) ?? [];
      extraExportRowsByOrg.set(orgId, [...existing, ...rows]);
    },
    getEventForOrg(orgId, eventId) {
      const ev = events.get(eventId);
      if (!ev || ev.organizationId !== orgId) return null;
      return ev;
    },
    getOrderForOrg(orgId, orderId) {
      const order = orders.get(orderId);
      if (!order || order.organizationId !== orgId) return null;
      return order;
    },
    listOrdersByEventForOrg(orgId, eventId) {
      const out: FinanceOrderRecord[] = [];
      for (const order of orders.values()) {
        if (order.organizationId === orgId && order.eventId === eventId) {
          out.push(order);
        }
      }
      return out;
    },
    listTicketsByOrder(orderId) {
      return ticketsByOrder.get(orderId) ?? [];
    },
    listTicketsByEvent(orgId, eventId) {
      const out: FinanceTicketRecord[] = [];
      for (const list of ticketsByOrder.values()) {
        for (const ticket of list) {
          if (ticket.organizationId === orgId && ticket.eventId === eventId) {
            out.push(ticket);
          }
        }
      }
      return out;
    },
    revokeOrderNonces(input) {
      const orderTickets = ticketsByOrder.get(input.orderId) ?? [];
      const revoked: FinanceRevokedNonceRecord[] = [];
      for (const ticket of orderTickets) {
        if (ticket.organizationId !== input.orgId) continue;
        ticket.status = "revoked";
        const key = nonceKey(ticket.eventId, ticket.qrNonceB64Url);
        const existing = revokedByKey.get(key);
        if (existing) {
          revoked.push(existing);
        } else {
          const rec: FinanceRevokedNonceRecord = {
            qrNonceB64Url: ticket.qrNonceB64Url,
            ticketId: ticket.ticketId,
            orderId: ticket.orderId,
            eventId: ticket.eventId,
            organizationId: ticket.organizationId,
            revokedAtIso: input.revokedAtIso,
            reason: input.reason,
            actorUserId: input.actorUserId,
          };
          revokedByKey.set(key, rec);
          revoked.push(rec);
        }
      }
      return revoked;
    },
    revokeEventNonces(input) {
      const revoked: FinanceRevokedNonceRecord[] = [];
      for (const list of ticketsByOrder.values()) {
        for (const ticket of list) {
          if (ticket.organizationId !== input.orgId || ticket.eventId !== input.eventId) continue;
          ticket.status = "revoked";
          const key = nonceKey(ticket.eventId, ticket.qrNonceB64Url);
          const existing = revokedByKey.get(key);
          if (existing) {
            revoked.push(existing);
          } else {
            const rec: FinanceRevokedNonceRecord = {
              qrNonceB64Url: ticket.qrNonceB64Url,
              ticketId: ticket.ticketId,
              orderId: ticket.orderId,
              eventId: ticket.eventId,
              organizationId: ticket.organizationId,
              revokedAtIso: input.revokedAtIso,
              reason: input.reason,
              actorUserId: input.actorUserId,
            };
            revokedByKey.set(key, rec);
            revoked.push(rec);
          }
        }
      }
      return revoked;
    },
    isNonceRevoked(eventId, qrNonceB64Url) {
      return revokedByKey.has(nonceKey(eventId, qrNonceB64Url));
    },
    listRevokedNonces(orgId, eventId) {
      const out: FinanceRevokedNonceRecord[] = [];
      for (const rec of revokedByKey.values()) {
        if (rec.organizationId !== orgId) continue;
        if (eventId && rec.eventId !== eventId) continue;
        out.push(rec);
      }
      return out;
    },
    markOrderStatus(input) {
      const order = orders.get(input.orderId);
      if (!order || order.organizationId !== input.orgId) return;
      order.status = input.status;
      order.refundedAmountCents = input.refundedAmountCents;
      order.refundedAtIso = input.refundedAtIso;
    },
    markEventCancelled(orgId, eventId, cancelledAtIso) {
      const ev = events.get(eventId);
      if (!ev || ev.organizationId !== orgId) return;
      ev.status = "cancelled";
      ev.cancelledAtIso = cancelledAtIso;
    },
    listExportRowsForOrg(orgId, filters) {
      const out: FinanceExportRow[] = [];
      for (const order of orders.values()) {
        if (order.organizationId !== orgId) continue;
        if (filters?.eventId && order.eventId !== filters.eventId) continue;
        if (
          filters?.statusFilter &&
          filters.statusFilter !== "all" &&
          order.status !== filters.statusFilter
        ) {
          continue;
        }
        const ticketList = ticketsByOrder.get(order.id) ?? [];
        out.push({
          orderId: order.id,
          orderCode: order.orderCode,
          eventId: order.eventId,
          eventTitle: order.eventTitle,
          buyerName: order.buyerDisplayName,
          buyerEmailMasked: order.buyerEmailMasked,
          status: order.status,
          paymentMethod: order.paymentMethod,
          ticketsCount: ticketList.length,
          grossCents: order.paidAmountCents,
          organizerNetCents: order.organizerNetCents,
          platformFeeCents: order.platformFeeCents,
          rpCode: order.rpCode,
          createdAtIso: order.createdAtIso,
        });
      }

      const extras = extraExportRowsByOrg.get(orgId) ?? [];
      for (const row of extras) {
        if (filters?.eventId && row.eventId !== filters.eventId) continue;
        if (
          filters?.statusFilter &&
          filters.statusFilter !== "all" &&
          row.status !== filters.statusFilter
        ) {
          continue;
        }
        out.push(row);
      }

      return out;
    },
    saveExportJob(job, jobOptions) {
      const existing = exportJobs.get(job.jobId);
      if (existing?.csvBytes) {
        totalExportCacheBytes -= existing.csvBytes.byteLength;
        exportJobs.delete(job.jobId);
      }

      const rawBytes = jobOptions?.csvBytes ?? null;
      const csvBytes =
        rawBytes && rawBytes.byteLength <= MAX_TOTAL_EXPORT_CACHE_BYTES ? rawBytes : null;
      const expiresAtMs = jobOptions?.expiresAtMs ?? Date.parse(job.expiresAtIso);

      // LRU estricto por cantidad de jobs y memoria total para evitar crecimiento sin límite
      while (
        exportJobs.size >= MAX_STORED_EXPORT_JOBS ||
        (csvBytes !== null &&
          totalExportCacheBytes + csvBytes.byteLength > MAX_TOTAL_EXPORT_CACHE_BYTES &&
          exportJobs.size > 0)
      ) {
        const oldestKey = exportJobs.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = exportJobs.get(oldestKey);
        if (evicted?.csvBytes) {
          totalExportCacheBytes -= evicted.csvBytes.byteLength;
        }
        exportJobs.delete(oldestKey);
      }

      if (csvBytes) {
        totalExportCacheBytes += csvBytes.byteLength;
      }

      exportJobs.set(job.jobId, { job, expiresAtMs, csvBytes });
      return job;
    },
    getExportJobForOrg(orgId, jobId) {
      const entry = exportJobs.get(jobId);
      if (!entry || entry.job.organizationId !== orgId) return null;
      // Refrescar orden LRU
      exportJobs.delete(jobId);
      exportJobs.set(jobId, entry);
      return entry.job;
    },
    getExportJobEntryForOrg(orgId, jobId) {
      const entry = exportJobs.get(jobId);
      if (!entry || entry.job.organizationId !== orgId) return null;
      exportJobs.delete(jobId);
      exportJobs.set(jobId, entry);
      return entry;
    },
    appendAuditLog(entry) {
      auditLogs.unshift(entry);
      if (auditLogs.length > 10_000) {
        auditLogs.length = 10_000;
      }
      return entry;
    },
    listAuditLogsForOrg(orgId) {
      return auditLogs.filter((entry) => entry.organizationId === orgId);
    },
  };

  if (options?.seedDemoData !== false) {
    store.seedEvent({
      id: SEED_EVENT_ID,
      organizationId: SEED_ORG_ID,
      title: "Solaris Sessions · Vinícola El Marqués",
      status: "published",
      cancelledAtIso: null,
    });
    store.seedOrder(
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a20267001",
        orderCode: "EV-2026-9012",
        organizationId: SEED_ORG_ID,
        eventId: SEED_EVENT_ID,
        eventTitle: "Solaris Sessions · Vinícola El Marqués",
        buyerDisplayName: "Camila Mendoza",
        buyerEmailMasked: "c***@correo.mx",
        provider: "stripe_connect",
        externalPaymentId: "pi_3SeedSolaris9012",
        stripeAccountId: "acct_1SeedSolarisMx",
        paymentMethod: "spei",
        status: "paid",
        paidAmountCents: cents(190_000),
        organizerNetCents: cents(190_000),
        platformFeeCents: cents(10_500),
        rpCode: "valeria-qro",
        createdAtIso: "2026-12-09T20:15:00.000Z",
        refundedAmountCents: ZERO_CENTS,
        refundedAtIso: null,
      },
      [
        {
          ticketId: "019b04a2-8c1e-7a21-b410-9f4a20267101",
          orderId: "019b04a2-8c1e-7a21-b410-9f4a20267001",
          eventId: SEED_EVENT_ID,
          organizationId: SEED_ORG_ID,
          qrNonceB64Url: "AQIDBAUGBwg",
          status: "valid",
        },
        {
          ticketId: "019b04a2-8c1e-7a21-b410-9f4a20267102",
          orderId: "019b04a2-8c1e-7a21-b410-9f4a20267001",
          eventId: SEED_EVENT_ID,
          organizationId: SEED_ORG_ID,
          qrNonceB64Url: "CAkKCwwNDg8",
          status: "valid",
        },
      ],
    );
  }

  return store;
}

interface CompletedIdempotencyEntry<T> {
  readonly fingerprint: string;
  readonly response: T;
}

interface InFlightIdempotencyEntry<T> {
  readonly fingerprint: string;
  readonly promise: Promise<T>;
}

/**
 * Crea las rutas financieras de Promoter Studio montables bajo `/api/v1/studio`.
 */
export function createStudioFinanceRoutes(options: StudioFinanceRoutesOptions): Hono<AuthAppEnv> {
  const router = new Hono<AuthAppEnv>();
  const store = options.store ?? createStudioFinanceStore({ seedDemoData: true });
  const nowFn = options.now ?? (() => Date.now());

  // AUD2-08: Fail-closed fuera de development/test si no existe workflowDispatcher ni WORKFLOWS_SVC.triggerRefundAndRevoke
  const resolveRefundWorkflowDispatcher = (env: Env | undefined): RefundWorkflowDispatcher | null => {
    if (options.workflowDispatcher) return options.workflowDispatcher;
    if (env) {
      const workflowsSvc: unknown = Reflect.get(env, "WORKFLOWS_SVC");
      if (workflowsSvc && typeof workflowsSvc === "object") {
        const triggerFn: unknown = Reflect.get(workflowsSvc, "triggerRefundAndRevoke");
        if (typeof triggerFn === "function") {
          return {
            triggerRefundAndRevoke: async (input) => {
              const workflowPayload = {
                orderId: input.orderId,
                eventId: input.eventId,
                organizationId: input.organizationId,
                actorUserId: input.actorUserId,
                reason: input.reason,
                provider: input.provider,
                externalPaymentId: input.externalPaymentId,
                ...(input.stripeAccountId ? { stripeAccountId: input.stripeAccountId } : {}),
                refundApplicationFee: input.refundApplicationFee,
                amountCents: input.amountCents,
                originalAmountCents: input.originalAmountCents,
                idempotencyKey: input.idempotencyKey,
                tickets: input.revokedNonces.map((rec) => ({
                  ticketId: rec.ticketId,
                  qrNonceB64Url: rec.qrNonceB64Url,
                })),
              };
              return await (
                triggerFn as (
                  payload: typeof workflowPayload,
                ) => Promise<{ readonly workflowId: string }>
              ).call(workflowsSvc, workflowPayload);
            },
          };
        }
      }
    }
    const environment = readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
    if (environment === "development" || environment === "test") {
      return {
        async triggerRefundAndRevoke(input) {
          return { workflowId: `refund-${input.orderId}` };
        },
      };
    }
    return null;
  };

  let ephemeralSigningSecret: string | null = null;
  const resolveExportSigningSecret = (env: Env | undefined): string | null => {
    const override = options.signingSecretOverride?.trim();
    if (override !== undefined && override.length > 0) {
      return TEXT_ENCODER.encode(override).byteLength >= MIN_EXPORT_SIGNING_SECRET_BYTES
        ? override
        : null;
    }
    const envSecret = readOptionalEnvValue(env, "EXPORT_SIGNING_SECRET");
    if (envSecret !== undefined) {
      return TEXT_ENCODER.encode(envSecret).byteLength >= MIN_EXPORT_SIGNING_SECRET_BYTES
        ? envSecret
        : null;
    }
    // Fail-closed por defecto: si falta ENVIRONMENT o es "production"/"staging"/"preview", jamás acuñar secreto efímero
    const environment = readOptionalEnvValue(env, "ENVIRONMENT") ?? "production";
    if (environment !== "development" && environment !== "test") {
      return null;
    }
    if (!ephemeralSigningSecret) {
      ephemeralSigningSecret = randomBase64Url(32);
    }
    return ephemeralSigningSecret;
  };

  const MAX_COMPLETED_REFUNDS = 10_000;
  const MAX_COMPLETED_CANCELS = 5_000;

  // Registros atómicos anti-TOCTOU para reembolsos y cancelaciones concurrentes
  const completedRefunds = new Map<string, CompletedIdempotencyEntry<RefundOrderResponseDto>>();
  const inFlightRefunds = new Map<string, InFlightIdempotencyEntry<RefundOrderResponseDto>>();
  const inFlightOrderIds = new Set<string>();

  const completedCancels = new Map<string, CompletedIdempotencyEntry<CancelEventResponseDto>>();
  const inFlightCancels = new Map<string, InFlightIdempotencyEntry<CancelEventResponseDto>>();
  const inFlightEventIds = new Set<string>();
  const cancelPartialProgress = new Map<
    string,
    {
      readonly workflowIds: string[];
      readonly refundedOrderIds: Set<string>;
      totalRefundedCents: Cents;
      revokedTicketsCount: number;
    }
  >();

  const setBoundedEntry = <T>(map: Map<string, T>, max: number, key: string, value: T): void => {
    while (map.size >= max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    map.set(key, value);
  };

  // 1. POST /orgs/:orgId/orders/:orderId/refund (owner/finance + Step-Up + CSRF + Idempotency-Key anti-TOCTOU)
  router.post(
    "/orgs/:orgId/orders/:orderId/refund",
    requireOrgPermission(options.authService, { permission: "orders:refund" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const orderId = c.req.param("orderId");
      const user = c.get("authUser");
      const requestId = c.get("requestId");

      if (!user) {
        return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(orderId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "orderId UUID inválido.", false);
      }

      const idempotencyKey = c.req.header("Idempotency-Key")?.trim() ?? "";
      if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Cabecera Idempotency-Key obligatoria (8–128 caracteres alfanuméricos/_.:-).",
          false,
        );
      }

      let rawJson: unknown = {};
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        try {
          rawJson = JSON.parse(rawText);
        } catch {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
        }
      }
      const body = parseStrictJsonObject(rawJson, REFUND_BODY_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "El cuerpo contiene campos no permitidos para reembolso.",
          false,
        );
      }

      const rawReason = body["reason"] ?? "refund";
      if (
        typeof rawReason !== "string" ||
        !VALID_REFUND_REASONS.has(rawReason as FinanceRefundReason)
      ) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Motivo de reembolso inválido (permitidos: refund, event_cancelled, chargeback_dispute).",
          false,
        );
      }
      const reason = rawReason as FinanceRefundReason;

      const rawRefundAppFee = body["refundApplicationFee"];
      if (rawRefundAppFee !== undefined && typeof rawRefundAppFee !== "boolean") {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "refundApplicationFee debe ser booleano.",
          false,
        );
      }
      const refundApplicationFee = rawRefundAppFee ?? false;

      const rawNote = body["note"];
      if (rawNote !== undefined) {
        if (typeof rawNote !== "string" || rawNote.length > MAX_NOTE_LEN || CONTROL_CHAR_RE.test(rawNote)) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "Nota inválida (máx. 280 caracteres sin saltos de línea).",
            false,
          );
        }
      }

      const order = store.getOrderForOrg(orgId, orderId);
      if (!order) {
        return authErrorResponse(
          c,
          404,
          "ORDER_NOT_FOUND",
          "Orden no encontrada en esta organización.",
          false,
        );
      }

      // Validar monto en centavos BIGINT antes de adquirir candados
      let requestedAmountCents: Cents;
      const rawAmount = body["amountCents"];
      if (rawAmount === undefined) {
        requestedAmountCents = order.paidAmountCents;
      } else {
        if (typeof rawAmount !== "number" || !Number.isSafeInteger(rawAmount) || rawAmount < 0) {
          return authErrorResponse(
            c,
            422,
            "INVALID_REFUND_AMOUNT",
            "amountCents debe ser un entero en centavos >= 0.",
            false,
          );
        }
        requestedAmountCents = cents(rawAmount);
      }

      if (requestedAmountCents > order.paidAmountCents) {
        return authErrorResponse(
          c,
          422,
          "INVALID_REFUND_AMOUNT",
          "El monto solicitado excede el monto total pagado de la orden.",
          false,
          {
            requested_cents: toSafeNumber(requestedAmountCents),
            paid_cents: toSafeNumber(order.paidAmountCents),
          },
        );
      }

      if (order.paidAmountCents > 0n && reason !== "chargeback_dispute" && requestedAmountCents <= 0n) {
        return authErrorResponse(
          c,
          422,
          "INVALID_REFUND_AMOUNT",
          "El monto a reembolsar para una orden pagada debe ser mayor a 0 centavos.",
          false,
        );
      }

      const normalizedNote = typeof rawNote === "string" ? rawNote.trim() : "";
      const idemScopeKey = `refund:${orgId}:${orderId}:${idempotencyKey}`;
      const fingerprint = await sha256Base64Url(
        `${orgId}|${orderId}|${requestedAmountCents.toString()}|${reason}|${String(refundApplicationFee)}|${normalizedNote}`,
      );

      // 1) Replay completado con la misma Idempotency-Key
      const completed = completedRefunds.get(idemScopeKey);
      if (completed) {
        if (completed.fingerprint !== fingerprint) {
          return authErrorResponse(
            c,
            409,
            "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD",
            "La Idempotency-Key ya fue usada con parámetros de reembolso distintos.",
            false,
          );
        }
        return c.json({ ...completed.response, idempotentReplay: true }, 200);
      }

      // 2) Ráfaga concurrente con la misma Idempotency-Key -> esperar única ejecución en curso
      const inFlight = inFlightRefunds.get(idemScopeKey);
      if (inFlight) {
        if (inFlight.fingerprint !== fingerprint) {
          return authErrorResponse(
            c,
            409,
            "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD",
            "La Idempotency-Key ya está en curso con parámetros distintos.",
            false,
          );
        }
        try {
          const sharedResult = await inFlight.promise;
          return c.json({ ...sharedResult, idempotentReplay: true }, 200);
        } catch {
          return authErrorResponse(
            c,
            503,
            "GATEWAY_UNAVAILABLE",
            "El reembolso concurrente falló temporalmente; reintenta con la misma Idempotency-Key.",
            true,
          );
        }
      }

      // 3) Rechazar si la orden ya fue reembolsada/disputada (409 ORDER_ALREADY_REFUNDED)
      if (order.status === "refunded" || order.status === "disputed") {
        return authErrorResponse(
          c,
          409,
          "ORDER_ALREADY_REFUNDED",
          "Esta orden ya fue reembolsada o marcada en disputa y sus QR están revocados.",
          false,
        );
      }
      if (order.status !== "paid") {
        return authErrorResponse(
          c,
          409,
          "ORDER_NOT_REFUNDABLE",
          "Solo se pueden reembolsar órdenes en estado pagado.",
          false,
        );
      }

      // 4) AUD2-08: Verificar disponibilidad de RefundAndRevokeWorkflow ANTES de revocar o mutar orden
      const activeWorkflowDispatcher = resolveRefundWorkflowDispatcher(c.env);
      if (!activeWorkflowDispatcher) {
        return authErrorResponse(
          c,
          503,
          "REFUND_WORKFLOW_UNAVAILABLE",
          "El servicio RefundAndRevokeWorkflow (WORKFLOWS_SVC) no está disponible en este entorno.",
          true,
        );
      }

      // 5) Candados síncronos anti-TOCTOU: bloquear carreras con cancelación masiva del evento O con otro refund de la orden
      if (inFlightEventIds.has(order.eventId)) {
        return authErrorResponse(
          c,
          409,
          "EVENT_CANCELLATION_IN_PROGRESS",
          "El evento de esta orden se encuentra en proceso de cancelación masiva.",
          true,
        );
      }
      if (inFlightOrderIds.has(orderId)) {
        return authErrorResponse(
          c,
          409,
          "REFUND_IN_PROGRESS",
          "Ya existe un reembolso en proceso para esta orden.",
          true,
        );
      }

      // Adquisición síncrona del candado ANTES de cualquier await
      inFlightOrderIds.add(orderId);

      const executionPromise = (async (): Promise<RefundOrderResponseDto> => {
        const nowMs = nowFn();
        const revokedAtIso = new Date(nowMs).toISOString();

        // Verificar que todos los nonces revocados sean canónicos ANTES de emitir revocación externa
        const orderTicketsBeforeRevoke = store.listTicketsByOrder(orderId);
        for (const ticket of orderTicketsBeforeRevoke) {
          const decoded = decodeBase64UrlStrict(ticket.qrNonceB64Url);
          if (!decoded || decoded.byteLength !== 8) {
            throw new Error("INVALID_STORED_QR_NONCE");
          }
        }

        // PASO CRÍTICO: Revocación INMEDIATA de todos los qrNonce de la orden ANTES de despachar pasarela
        const revokedNonces = store.revokeOrderNonces({
          orgId,
          orderId,
          reason,
          actorUserId: user.id,
          revokedAtIso,
        });
        if (revokedNonces.length > 0) {
          options.onNoncesRevoked?.(revokedNonces);
        }

        // AUD2-08: Clave de idempotencia determinista por orden (`refund-${orderId}`) al despachar Workflow
        const dispatched = await activeWorkflowDispatcher.triggerRefundAndRevoke(
          {
            orderId,
            eventId: order.eventId,
            organizationId: orgId,
            actorUserId: user.id,
            reason,
            provider: order.provider,
            externalPaymentId: order.externalPaymentId,
            stripeAccountId: order.stripeAccountId,
            refundApplicationFee,
            amountCents: toSafeNumber(requestedAmountCents),
            originalAmountCents: toSafeNumber(order.paidAmountCents),
            idempotencyKey: `refund-${orderId}`,
            revokedNonces,
          },
          c.env,
        );

        const finalStatus: "refunded" | "disputed" =
          reason === "chargeback_dispute" ? "disputed" : "refunded";
        store.markOrderStatus({
          orgId,
          orderId,
          status: finalStatus,
          refundedAmountCents: requestedAmountCents,
          refundedAtIso: revokedAtIso,
        });
        await options.onOrderStatusChanged?.({
          orgId,
          orderId,
          eventId: order.eventId,
          actorUserId: user.id,
          status: finalStatus,
          refundedAtIso: revokedAtIso,
        });

        const auditAction: FinanceAuditAction =
          finalStatus === "disputed" ? "order.disputed_and_revoked" : "order.refunded_and_revoked";
        const auditEntry = store.appendAuditLog({
          id: generateUuidV7(nowMs),
          organizationId: orgId,
          eventId: order.eventId,
          entityType: "order",
          entityId: orderId,
          actorUserId: user.id,
          action: auditAction,
          summary:
            finalStatus === "disputed"
              ? `Disputa registrada en ${order.orderCode}; ${revokedNonces.length} QR revocado(s) permanentemente`
              : `Reembolso ${order.orderCode} por ${toSafeNumber(requestedAmountCents)} centavos; ${revokedNonces.length} QR revocado(s) al instante`,
          metadata: {
            orderCode: order.orderCode,
            reason,
            amountCents: toSafeNumber(requestedAmountCents),
            revokedNoncesCount: revokedNonces.length,
            workflowId: dispatched.workflowId,
            idempotencyKey,
            ...(normalizedNote.length > 0 ? { hasNote: true, noteLength: normalizedNote.length } : {}),
          },
          occurredAtIso: revokedAtIso,
        });

        emitSafeAuditLog({
          event: auditAction,
          outcome: "allow",
          requestId,
          userId: user.id,
          organizationId: orgId,
          provider: order.provider,
          timestamp: revokedAtIso,
        });

        const response: RefundOrderResponseDto = {
          refundId: generateUuidV7(nowMs),
          workflowId: dispatched.workflowId,
          orderId,
          organizationId: orgId,
          eventId: order.eventId,
          status: finalStatus,
          reason,
          amountCents: toSafeNumber(requestedAmountCents),
          currency: "MXN",
          revokedNoncesCount: revokedNonces.length,
          revokedAtIso,
          auditLogId: auditEntry.id,
          idempotentReplay: false,
        };

        setBoundedEntry(completedRefunds, MAX_COMPLETED_REFUNDS, idemScopeKey, {
          fingerprint,
          response,
        });
        return response;
      })();

      inFlightRefunds.set(idemScopeKey, { fingerprint, promise: executionPromise });

      try {
        const result = await executionPromise;
        return c.json(result, 200);
      } catch (err) {
        if (err instanceof Error && err.message === "INVALID_STORED_QR_NONCE") {
          return authErrorResponse(
            c,
            500,
            "INVALID_STORED_QR_NONCE",
            "Integridad inválida en nonce QR almacenado para la orden.",
            false,
          );
        }
        return authErrorResponse(
          c,
          503,
          "GATEWAY_UNAVAILABLE",
          "Error al despachar RefundAndRevokeWorkflow; los QR permanecen revocados y puedes reintentar con la misma Idempotency-Key.",
          true,
        );
      } finally {
        inFlightRefunds.delete(idemScopeKey);
        inFlightOrderIds.delete(orderId);
      }
    },
  );

  // 2. POST /orgs/:orgId/events/:eventId/cancel (cancelación masiva + revocación inmediata + Step-Up)
  router.post(
    "/orgs/:orgId/events/:eventId/cancel",
    requireOrgPermission(options.authService, { permission: "orders:refund" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const eventId = c.req.param("eventId");
      const user = c.get("authUser");
      const requestId = c.get("requestId");

      if (!user) {
        return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }
      if (!isValidUuid(eventId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "eventId UUID inválido.", false);
      }

      const idempotencyKey = c.req.header("Idempotency-Key")?.trim() ?? "";
      if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Cabecera Idempotency-Key obligatoria para cancelación de evento.",
          false,
        );
      }

      let rawJson: unknown = {};
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        try {
          rawJson = JSON.parse(rawText);
        } catch {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
        }
      }
      const body = parseStrictJsonObject(rawJson, CANCEL_EVENT_BODY_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Campos no permitidos en solicitud de cancelación.",
          false,
        );
      }

      const rawReason = body["reason"] ?? "Cancelación oficial del organizador";
      if (
        typeof rawReason !== "string" ||
        rawReason.trim().length < 3 ||
        rawReason.trim().length > MAX_NOTE_LEN ||
        CONTROL_CHAR_RE.test(rawReason)
      ) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Motivo de cancelación inválido (3 a 280 caracteres).",
          false,
        );
      }
      const rawCancelRefundAppFee = body["refundApplicationFee"];
      if (rawCancelRefundAppFee !== undefined && typeof rawCancelRefundAppFee !== "boolean") {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "refundApplicationFee debe ser booleano.",
          false,
        );
      }
      const refundApplicationFee = rawCancelRefundAppFee ?? false;

      const eventRecord = store.getEventForOrg(orgId, eventId);
      if (!eventRecord) {
        return authErrorResponse(
          c,
          404,
          "EVENT_NOT_FOUND",
          "Evento no encontrado en esta organización.",
          false,
        );
      }

      const idemScopeKey = `cancel:${orgId}:${eventId}:${idempotencyKey}`;
      const fingerprint = await sha256Base64Url(
        `${orgId}|${eventId}|${rawReason.trim()}|${String(refundApplicationFee)}`,
      );

      const completed = completedCancels.get(idemScopeKey);
      if (completed) {
        if (completed.fingerprint !== fingerprint) {
          return authErrorResponse(
            c,
            409,
            "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD",
            "La Idempotency-Key de cancelación ya fue usada con parámetros distintos.",
            false,
          );
        }
        return c.json({ ...completed.response, idempotentReplay: true }, 200);
      }

      const inFlight = inFlightCancels.get(idemScopeKey);
      if (inFlight) {
        if (inFlight.fingerprint !== fingerprint) {
          return authErrorResponse(
            c,
            409,
            "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD",
            "La Idempotency-Key de cancelación ya está en curso con parámetros distintos.",
            false,
          );
        }
        try {
          const shared = await inFlight.promise;
          return c.json({ ...shared, idempotentReplay: true }, 200);
        } catch {
          return authErrorResponse(
            c,
            503,
            "GATEWAY_UNAVAILABLE",
            "Error al despachar cancelación masiva concurrente; los boletos permanecen revocados.",
            true,
          );
        }
      }

      if (eventRecord.status === "cancelled") {
        return authErrorResponse(
          c,
          409,
          "EVENT_ALREADY_CANCELLED",
          "El evento ya fue cancelado y todos sus boletos están revocados.",
          false,
        );
      }
      if (inFlightEventIds.has(eventId)) {
        return authErrorResponse(
          c,
          409,
          "EVENT_CANCELLATION_IN_PROGRESS",
          "La cancelación masiva de este evento ya está en curso.",
          true,
        );
      }

      // Verificación y adquisición síncrona cross-endpoint contra carreras TOCTOU con POST /orders/:orderId/refund
      const eventOrdersSnapshot = store.listOrdersByEventForOrg(orgId, eventId);
      const hasPaidOrdersToRefund = eventOrdersSnapshot.some((o) => o.status === "paid");
      const activeWorkflowDispatcher = resolveRefundWorkflowDispatcher(c.env);
      if (hasPaidOrdersToRefund && !activeWorkflowDispatcher) {
        return authErrorResponse(
          c,
          503,
          "REFUND_WORKFLOW_UNAVAILABLE",
          "El servicio RefundAndRevokeWorkflow (WORKFLOWS_SVC) no está disponible para reembolsar el evento cancelado.",
          true,
        );
      }
      for (const order of eventOrdersSnapshot) {
        if (inFlightOrderIds.has(order.id)) {
          return authErrorResponse(
            c,
            409,
            "REFUND_IN_PROGRESS",
            "Una o más órdenes del evento tienen un reembolso en curso; reintenta en unos segundos.",
            true,
          );
        }
      }

      const lockedOrderIds: string[] = [];
      inFlightEventIds.add(eventId);
      for (const order of eventOrdersSnapshot) {
        inFlightOrderIds.add(order.id);
        lockedOrderIds.push(order.id);
      }

      const executionPromise = (async (): Promise<CancelEventResponseDto> => {
        const nowMs = nowFn();
        const cancelledAtIso = new Date(nowMs).toISOString();

        // PASO 1: Revocar INMEDIATAMENTE todos los boletos activos del evento antes de despachar reembolsos
        const newlyRevokedTickets = store.revokeEventNonces({
          orgId,
          eventId,
          reason: "event_cancelled",
          actorUserId: user.id,
          revokedAtIso: cancelledAtIso,
        });
        if (newlyRevokedTickets.length > 0) {
          options.onNoncesRevoked?.(newlyRevokedTickets);
        }

        // Acumular progreso parcial en caso de reintento tras error transitorio en alguna orden
        const progress = cancelPartialProgress.get(eventId) ?? {
          workflowIds: [],
          refundedOrderIds: new Set<string>(),
          totalRefundedCents: ZERO_CENTS,
          revokedTicketsCount: 0,
        };
        progress.revokedTicketsCount += newlyRevokedTickets.length;
        cancelPartialProgress.set(eventId, progress);

        for (const order of eventOrdersSnapshot) {
          if (order.status !== "paid" || progress.refundedOrderIds.has(order.id)) continue;
          const orderRevoked = store
            .listRevokedNonces(orgId, eventId)
            .filter((rec) => rec.orderId === order.id);
          const dispatched = await activeWorkflowDispatcher!.triggerRefundAndRevoke(
            {
              orderId: order.id,
              eventId,
              organizationId: orgId,
              actorUserId: user.id,
              reason: "event_cancelled",
              provider: order.provider,
              externalPaymentId: order.externalPaymentId,
              stripeAccountId: order.stripeAccountId,
              refundApplicationFee,
              amountCents: toSafeNumber(order.paidAmountCents),
              originalAmountCents: toSafeNumber(order.paidAmountCents),
              idempotencyKey: `refund-${order.id}`,
              revokedNonces: orderRevoked,
            },
            c.env,
          );
          progress.workflowIds.push(dispatched.workflowId);
          progress.refundedOrderIds.add(order.id);
          store.markOrderStatus({
            orgId,
            orderId: order.id,
            status: "refunded",
            refundedAmountCents: order.paidAmountCents,
            refundedAtIso: cancelledAtIso,
          });
          options.onOrderStatusChanged?.({
            orgId,
            orderId: order.id,
            eventId,
            status: "refunded",
            refundedAtIso: cancelledAtIso,
          });
          progress.totalRefundedCents = addCents(progress.totalRefundedCents, order.paidAmountCents);
        }

        store.markEventCancelled(orgId, eventId, cancelledAtIso);
        options.onEventCancelled?.({ orgId, eventId, cancelledAtIso });
        cancelPartialProgress.delete(eventId);

        const refundedOrdersCount = progress.refundedOrderIds.size;
        const revokedTicketsCount = progress.revokedTicketsCount;
        const totalRefundedCents = progress.totalRefundedCents;
        const workflowIds = [...progress.workflowIds];

        const auditEntry = store.appendAuditLog({
          id: generateUuidV7(nowMs),
          organizationId: orgId,
          eventId,
          entityType: "event",
          entityId: eventId,
          actorUserId: user.id,
          action: "event.cancelled_and_revoked",
          summary: `Cancelación masiva "${eventRecord.title}": ${refundedOrdersCount} orden(es) reembolsada(s), ${revokedTicketsCount} QR revocado(s)`,
          metadata: {
            refundedOrdersCount,
            revokedTicketsCount,
            totalRefundedCents: toSafeNumber(totalRefundedCents),
            workflowIdsCount: workflowIds.length,
            idempotencyKey,
          },
          occurredAtIso: cancelledAtIso,
        });

        emitSafeAuditLog({
          event: "event.cancelled_and_revoked",
          outcome: "allow",
          requestId,
          userId: user.id,
          organizationId: orgId,
          timestamp: cancelledAtIso,
        });

        const response: CancelEventResponseDto = {
          eventId,
          organizationId: orgId,
          status: "cancelled",
          cancelledAtIso,
          refundedOrdersCount,
          revokedTicketsCount,
          totalRefundedCents: toSafeNumber(totalRefundedCents),
          workflowIds,
          auditLogId: auditEntry.id,
          idempotentReplay: false,
        };

        setBoundedEntry(completedCancels, MAX_COMPLETED_CANCELS, idemScopeKey, {
          fingerprint,
          response,
        });
        return response;
      })();

      inFlightCancels.set(idemScopeKey, { fingerprint, promise: executionPromise });

      try {
        const result = await executionPromise;
        return c.json(result, 200);
      } catch {
        return authErrorResponse(
          c,
          503,
          "GATEWAY_UNAVAILABLE",
          "Error al despachar cancelación masiva; los boletos del evento ya fueron revocados.",
          true,
        );
      } finally {
        inFlightCancels.delete(idemScopeKey);
        inFlightEventIds.delete(eventId);
        for (const lockedOrderId of lockedOrderIds) {
          inFlightOrderIds.delete(lockedOrderId);
        }
      }
    },
  );

  // 3. POST /orgs/:orgId/exports (owner / admin / finance — >10k filas -> ExportContainerDO)
  router.post(
    "/orgs/:orgId/exports",
    requireOrgPermission(options.authService, { permission: "reports:export" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const user = c.get("authUser");
      const requestId = c.get("requestId");

      if (!user) {
        return authErrorResponse(c, 401, "AUTH_REQUIRED", "Sesión autenticada requerida.", false);
      }

      let rawJson: unknown = {};
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        try {
          rawJson = JSON.parse(rawText);
        } catch {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
        }
      }
      const body = parseStrictJsonObject(rawJson, CREATE_EXPORT_BODY_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Campos no permitidos en solicitud de exportación.",
          false,
        );
      }

      const rawKind = body["kind"] ?? "orders_csv";
      if (typeof rawKind !== "string" || !VALID_EXPORT_KINDS.has(rawKind as FinanceExportKind)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Tipo de exportación inválido.", false);
      }
      const kind = rawKind as FinanceExportKind;

      let eventId: string | null = null;
      const rawEventId = body["eventId"];
      if (rawEventId !== undefined && rawEventId !== null && rawEventId !== "") {
        if (typeof rawEventId !== "string" || !isValidUuid(rawEventId)) {
          return authErrorResponse(c, 400, "VALIDATION_ERROR", "eventId UUID inválido.", false);
        }
        // Anti-IDOR: verificar que el evento pertenece a la organización autenticada
        if (!store.getEventForOrg(orgId, rawEventId)) {
          return authErrorResponse(
            c,
            404,
            "EVENT_NOT_FOUND",
            "Evento no encontrado en esta organización.",
            false,
          );
        }
        eventId = rawEventId;
      }

      const rawStatusFilter = body["statusFilter"] ?? "all";
      if (typeof rawStatusFilter !== "string" || !VALID_STATUS_FILTERS.has(rawStatusFilter)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "statusFilter inválido.", false);
      }

      const rows = store.listExportRowsForOrg(orgId, {
        eventId,
        statusFilter: rawStatusFilter,
      });

      const createdAtMs = nowFn();
      let job: StudioExportJobDto;
      let storedCsvBytes: Uint8Array<ArrayBuffer> | null = null;
      let storedExpiresAtMs: number | undefined;

      if (rows.length > EXPORT_CONTAINER_THRESHOLD_ROWS && options.exportDispatcher) {
        try {
          job = await options.exportDispatcher.runMassiveExport(
            {
              orgId,
              actorUserId: user.id,
              eventId,
              kind,
              rows,
            },
            c.env,
          );
        } catch {
          return authErrorResponse(
            c,
            503,
            "EXPORT_CONTAINER_UNAVAILABLE",
            "El contenedor de exportaciones masivas no respondió. Intenta nuevamente.",
            true,
          );
        }
        storedExpiresAtMs = Date.parse(job.expiresAtIso);
      } else {
        const secret = resolveExportSigningSecret(c.env);
        if (!secret) {
          return authErrorResponse(
            c,
            500,
            "EXPORT_CONFIG_MISSING",
            "EXPORT_SIGNING_SECRET (>= 32 bytes) es obligatoria fuera de development/test.",
            false,
          );
        }
        const envName = readOptionalEnvValue(c.env, "ENVIRONMENT") ?? "production";
        const isLocalDev = envName === "development" || envName === "test";
        if (rows.length > EXPORT_CONTAINER_THRESHOLD_ROWS && !isLocalDev) {
          return authErrorResponse(
            c,
            503,
            "EXPORT_CONTAINER_UNAVAILABLE",
            "Exportaciones >10,000 filas requieren ExportContainerDO habilitado en este entorno.",
            true,
          );
        }
        const jobId = generateUuidV7(createdAtMs);
        const metrics = await buildSafeExportCsvMetrics(rows);
        if (metrics.byteLength > MAX_TOTAL_EXPORT_CACHE_BYTES) {
          return authErrorResponse(
            c,
            413,
            "EXPORT_PAYLOAD_TOO_LARGE",
            "La exportación excede el tamaño máximo permitido en memoria.",
            false,
          );
        }
        const completedAtMs = nowFn();
        const expiresAtMs = completedAtMs + EXPORT_URL_TTL_MS;
        const sig = await hmacSha256Base64Url(
          secret,
          `${orgId}:${jobId}:${expiresAtMs}:${metrics.sha256Hex}`,
        );
        const engine =
          rows.length > EXPORT_CONTAINER_THRESHOLD_ROWS ? "export_container_do" : "worker_stream";

        job = {
          jobId,
          organizationId: orgId,
          eventId,
          actorUserId: user.id,
          kind,
          status: "completed",
          engine,
          rowCount: rows.length,
          byteLength: metrics.byteLength,
          sha256Hex: metrics.sha256Hex,
          downloadUrl: `/api/v1/studio/orgs/${orgId}/exports/${jobId}/download?exp=${expiresAtMs}&sig=${encodeURIComponent(sig)}`,
          expiresAtIso: new Date(expiresAtMs).toISOString(),
          createdAtIso: new Date(createdAtMs).toISOString(),
          completedAtIso: new Date(completedAtMs).toISOString(),
        };
        storedCsvBytes = metrics.bytes;
        storedExpiresAtMs = expiresAtMs;
      }

      store.saveExportJob(job, {
        expiresAtMs: storedExpiresAtMs,
        csvBytes: storedCsvBytes,
      });

      store.appendAuditLog({
        id: generateUuidV7(nowFn()),
        organizationId: orgId,
        eventId,
        entityType: "export",
        entityId: job.jobId,
        actorUserId: user.id,
        action: "report.export_generated",
        summary: `Exportación CSV (${job.kind}): ${job.rowCount} filas vía ${job.engine}`,
        metadata: {
          jobId: job.jobId,
          engine: job.engine,
          rowCount: job.rowCount,
          byteLength: job.byteLength,
          sha256Hex: job.sha256Hex,
        },
        occurredAtIso: job.completedAtIso,
      });

      emitSafeAuditLog({
        event: "report.export_generated",
        outcome: "allow",
        requestId,
        userId: user.id,
        organizationId: orgId,
        timestamp: job.completedAtIso,
      });

      return c.json(job, 201);
    },
  );

  // 4. GET /orgs/:orgId/exports/:jobId (aislamiento cross-org + anti-IDOR)
  router.get(
    "/orgs/:orgId/exports/:jobId",
    requireOrgPermission(options.authService, { permission: "reports:export" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const jobId = c.req.param("jobId");

      if (!isValidUuid(jobId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "jobId UUID inválido.", false);
      }

      const job = store.getExportJobForOrg(orgId, jobId);
      if (!job) {
        return authErrorResponse(
          c,
          404,
          "EXPORT_JOB_NOT_FOUND",
          "Exportación no encontrada en esta organización.",
          false,
        );
      }

      return c.json(job, 200);
    },
  );

  // 4b. GET /orgs/:orgId/exports/:jobId/download (descarga CSV efímera verificada HMAC <= 15m)
  router.get(
    "/orgs/:orgId/exports/:jobId/download",
    requireOrgPermission(options.authService, { permission: "reports:export" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const jobId = c.req.param("jobId");

      if (!isValidUuid(jobId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "jobId UUID inválido.", false);
      }

      const entry = store.getExportJobEntryForOrg(orgId, jobId);
      if (!entry) {
        return authErrorResponse(
          c,
          404,
          "EXPORT_JOB_NOT_FOUND",
          "Exportación no encontrada en esta organización.",
          false,
        );
      }

      const secret = resolveExportSigningSecret(c.env);
      if (!secret) {
        return authErrorResponse(
          c,
          500,
          "EXPORT_CONFIG_MISSING",
          "EXPORT_SIGNING_SECRET (>= 32 bytes) es obligatoria fuera de development/test.",
          false,
        );
      }

      const expParam = c.req.query("exp") ?? "";
      const sigParam = c.req.query("sig") ?? "";
      if (!/^[0-9]+$/.test(expParam) || sigParam.length === 0) {
        return authErrorResponse(
          c,
          403,
          "EXPORT_SIGNATURE_INVALID",
          "Parámetros de firma de descarga efímera ausentes o inválidos.",
          false,
        );
      }
      const expMs = Number.parseInt(expParam, 10);
      if (!Number.isSafeInteger(expMs)) {
        return authErrorResponse(
          c,
          403,
          "EXPORT_SIGNATURE_INVALID",
          "Firma HMAC de descarga inválida.",
          false,
        );
      }

      const expectedSig = await hmacSha256Base64Url(
        secret,
        `${entry.job.organizationId}:${entry.job.jobId}:${expMs}:${entry.job.sha256Hex}`,
      );
      const sigOk = await timingSafeEqualString(sigParam, expectedSig);
      if (!sigOk) {
        return authErrorResponse(
          c,
          403,
          "EXPORT_SIGNATURE_INVALID",
          "Firma HMAC de descarga inválida.",
          false,
        );
      }

      if (expMs !== entry.expiresAtMs || nowFn() > entry.expiresAtMs) {
        return authErrorResponse(
          c,
          410,
          "EXPORT_URL_EXPIRED",
          "El enlace efímero de descarga (<=15 min) ha expirado.",
          false,
        );
      }

      if (!entry.csvBytes) {
        return authErrorResponse(
          c,
          410,
          "EXPORT_PAYLOAD_EVICTED",
          "El archivo CSV temporal fue purgado del caché; solicita una nueva exportación.",
          true,
        );
      }

      return new Response(entry.csvBytes, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="eventos-export-${entry.job.jobId}.csv"`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
          "X-Export-Sha256": entry.job.sha256Hex,
          "X-Export-Rows": String(entry.job.rowCount),
          ETag: `"sha256-${entry.job.sha256Hex}"`,
        },
      });
    },
  );

  // 5. GET /orgs/:orgId/revoked-nonces (consulta de revocaciones inmediatas para auditoría/sync)
  router.get(
    "/orgs/:orgId/revoked-nonces",
    requireOrgPermission(options.authService, { permission: "orders:read" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const eventId = c.req.query("eventId")?.trim();
      if (eventId && !isValidUuid(eventId)) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "eventId UUID inválido.", false);
      }
      const revokedNonces = store.listRevokedNonces(orgId, eventId);
      return c.json(
        {
          organizationId: orgId,
          eventId: eventId ?? null,
          count: revokedNonces.length,
          revokedNonces,
        },
        200,
      );
    },
  );

  // 6. GET /orgs/:orgId/finance/audit-logs (bitácora inmutable financiera)
  router.get(
    "/orgs/:orgId/finance/audit-logs",
    requireOrgPermission(options.authService, { permission: "audit_logs:read" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const logs = store.listAuditLogsForOrg(orgId);
      return c.json({ organizationId: orgId, count: logs.length, auditLogs: logs }, 200);
    },
  );

  return router;
}
