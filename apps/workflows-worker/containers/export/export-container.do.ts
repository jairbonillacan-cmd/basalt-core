/**
 * F1-011 (🔴 Tier Rojo) — ExportContainerDO (Cloudflare Containers / Durable Object `workerd`).
 * Cumple RF-10 y ADR-009 §3.1:
 * - Instancia scale-to-zero dedicada para exportaciones masivas (`> 10,000` filas CSV RFC-4180).
 * - Valida estrictamente `orgId` (tenant scope UUID) y `actorUserId` (UUID) antes de generar o leer jobs.
 * - Rechaza cualquier acceso cross-tenant (`403 TENANT_FORBIDDEN`) sin filtrar metadatos ni digests.
 * - Firma URLs efímeras HMAC-SHA256 con vigencia estricta `<= 15 minutos` (`expiresAtIso`).
 * - Cero conexiones Postgres/Hyperdrive directas, cero `Math.random()`, cero PII/secretos en logs.
 */

import { DurableObject } from "cloudflare:workers";
import { encodeBase64Url, generateUuidV7, isValidUuid } from "@eventos/ticketing-domain";
import {
  EXPORT_CONTAINER_ROW_THRESHOLD,
  ExportLimitExceededError,
  MAX_EXPORT_BYTES,
  MAX_EXPORT_ROWS,
  chunksToReadableStream,
  generateOrdersExportCsv,
  type ExportOrderCsvRow,
} from "./export-csv";

export const MAX_EXPORT_URL_TTL_MS = 15 * 60 * 1_000; // 15 minutos máximo (ADR-009)
const MIN_EXPORT_URL_TTL_MS = 30 * 1_000;
const MIN_EXPORT_SIGNING_SECRET_BYTES = 32;
const MAX_STORED_JOBS = 128;
const MAX_TOTAL_EXPORT_CACHE_BYTES = MAX_EXPORT_BYTES; // 32 MiB byte-budget anti-OOM en DO
const MAX_EXPORT_REQUEST_BODY_BYTES = 32 * 1024 * 1024; // 32 MiB límite duro JSON HTTP
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

type ExportJobKind = "orders_csv" | "attendees_csv" | "fiscal_summary";
type ExportExecutionEngine = "export_container_do" | "worker_stream";

const VALID_EXPORT_KINDS = new Set<ExportJobKind>([
  "orders_csv",
  "attendees_csv",
  "fiscal_summary",
]);

export interface ExportContainerEnv {
  readonly ENVIRONMENT?: string | undefined;
  readonly EXPORT_SIGNING_SECRET?: string | undefined;
  readonly EXPORT_BASE_URL?: string | undefined;
}

export interface RunExportJobInput {
  readonly orgId: string;
  readonly actorUserId: string;
  readonly eventId?: string | null | undefined;
  readonly kind?: ExportJobKind | undefined;
  readonly rows: Iterable<ExportOrderCsvRow> | AsyncIterable<ExportOrderCsvRow>;
  readonly ttlMs?: number | undefined;
  readonly baseUrl?: string | undefined;
}

export interface ExportJobMetadata {
  readonly jobId: string;
  readonly orgId: string;
  readonly eventId: string | null;
  readonly actorUserId: string;
  readonly kind: ExportJobKind;
  readonly status: "completed";
  readonly engine: ExportExecutionEngine;
  readonly rowCount: number;
  readonly byteLength: number;
  readonly sha256Hex: string;
  readonly downloadUrl: string;
  readonly expiresAtIso: string;
  readonly createdAtIso: string;
  readonly completedAtIso: string;
}

interface StoredExportJobRecord {
  readonly metadata: ExportJobMetadata;
  readonly expiresAtMs: number;
  readonly chunks: readonly Uint8Array[];
}

export class ExportContainerError extends Error {
  readonly code:
    | "VALIDATION_ERROR"
    | "TENANT_FORBIDDEN"
    | "EXPORT_JOB_NOT_FOUND"
    | "EXPORT_URL_EXPIRED"
    | "EXPORT_SIGNATURE_INVALID"
    | "EXPORT_PAYLOAD_TOO_LARGE"
    | "EXPORT_SECRET_MISSING";
  readonly status: 400 | 403 | 404 | 410 | 413 | 500;

  constructor(
    code: ExportContainerError["code"],
    message: string,
    status: ExportContainerError["status"],
  ) {
    super(message);
    this.name = "ExportContainerError";
    this.code = code;
    this.status = status;
  }
}

export interface ExportContainerEngineOptions {
  readonly env?: ExportContainerEnv | Env | undefined;
  readonly signingSecretOverride?: string | undefined;
  readonly now?: (() => number) | undefined;
  readonly maxExportRows?: number | undefined;
  readonly maxTotalCacheBytes?: number | undefined;
  readonly maxRequestBodyBytes?: number | undefined;
}

function utf8Copy(input: string): Uint8Array<ArrayBuffer> {
  const encoded = TEXT_ENCODER.encode(input);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function computeHmacB64Url(secret: string, message: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    utf8Copy(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, utf8Copy(message));
  return encodeBase64Url(new Uint8Array(sig));
}

function generateEphemeralSecret(): string {
  const buf = new Uint8Array(32);
  globalThis.crypto.getRandomValues(buf);
  return encodeBase64Url(buf);
}

function readOptionalEnvString(
  env: ExportContainerEnv | Env | undefined,
  key: keyof ExportContainerEnv,
): string | undefined {
  if (!env) return undefined;
  const val: unknown = Reflect.get(env, key);
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampTtlMs(ttlMs?: number): number {
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs)) {
    return MAX_EXPORT_URL_TTL_MS;
  }
  return Math.max(MIN_EXPORT_URL_TTL_MS, Math.min(MAX_EXPORT_URL_TTL_MS, Math.trunc(ttlMs)));
}

function emitExportLog(
  level: "info" | "warn",
  payload: {
    readonly event: string;
    readonly orgId?: string | undefined;
    readonly jobId?: string | undefined;
    readonly actorUserId?: string | undefined;
    readonly rowCount?: number | undefined;
    readonly byteLength?: number | undefined;
    readonly engine?: ExportExecutionEngine | undefined;
    readonly code?: string | undefined;
  },
): void {
  const serialized = JSON.stringify({
    service: "eventos-workflows-worker",
    domain: "containers.export",
    ...payload,
  });
  if (level === "warn") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readBoundedJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const rawContentLength = request.headers.get("Content-Length");
  if (rawContentLength !== null) {
    const parsedLength = Number.parseInt(rawContentLength.trim(), 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new ExportContainerError(
        "EXPORT_PAYLOAD_TOO_LARGE",
        `El cuerpo JSON excede el límite máximo permitido (${maxBytes} bytes).`,
        413,
      );
    }
  }

  if (!request.body) {
    throw new ExportContainerError("VALIDATION_ERROR", "Cuerpo JSON malformado.", 400);
  }

  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("payload_too_large");
        throw new ExportContainerError(
          "EXPORT_PAYLOAD_TOO_LARGE",
          `El cuerpo JSON excede el límite máximo permitido (${maxBytes} bytes).`,
          413,
        );
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }

  try {
    return JSON.parse(TEXT_DECODER.decode(merged)) as unknown;
  } catch {
    throw new ExportContainerError("VALIDATION_ERROR", "Cuerpo JSON malformado.", 400);
  }
}

function parseRowFromHttpPayload(raw: unknown): ExportOrderCsvRow | null {
  if (!isPlainRecord(raw)) return null;
  const orderId = raw["orderId"];
  const orderCode = raw["orderCode"];
  const eventId = raw["eventId"];
  const eventTitle = raw["eventTitle"];
  const buyerName = raw["buyerName"];
  const buyerEmailMasked = raw["buyerEmailMasked"];
  const status = raw["status"];
  const paymentMethod = raw["paymentMethod"];
  const ticketsCount = raw["ticketsCount"];
  const grossCents = raw["grossCents"];
  const organizerNetCents = raw["organizerNetCents"];
  const platformFeeCents = raw["platformFeeCents"];
  const rpCode = raw["rpCode"];
  const createdAtIso = raw["createdAtIso"];

  if (
    typeof orderId !== "string" ||
    typeof orderCode !== "string" ||
    typeof eventId !== "string" ||
    typeof eventTitle !== "string" ||
    typeof buyerName !== "string" ||
    typeof buyerEmailMasked !== "string" ||
    typeof paymentMethod !== "string" ||
    typeof createdAtIso !== "string"
  ) {
    return null;
  }
  if (
    status !== "paid" &&
    status !== "pending" &&
    status !== "refunded" &&
    status !== "disputed" &&
    status !== "cancelled"
  ) {
    return null;
  }
  if (
    typeof ticketsCount !== "number" ||
    !Number.isSafeInteger(ticketsCount) ||
    ticketsCount < 0 ||
    typeof grossCents !== "number" ||
    !Number.isSafeInteger(grossCents) ||
    grossCents < 0 ||
    typeof organizerNetCents !== "number" ||
    !Number.isSafeInteger(organizerNetCents) ||
    organizerNetCents < 0 ||
    typeof platformFeeCents !== "number" ||
    !Number.isSafeInteger(platformFeeCents) ||
    platformFeeCents < 0
  ) {
    return null;
  }
  if (rpCode !== null && rpCode !== undefined && typeof rpCode !== "string") {
    return null;
  }

  return {
    orderId,
    orderCode,
    eventId,
    eventTitle,
    buyerName,
    buyerEmailMasked,
    status,
    paymentMethod,
    ticketsCount,
    grossCents,
    organizerNetCents,
    platformFeeCents,
    rpCode: rpCode ?? null,
    createdAtIso,
  };
}

/**
 * Controlador de exportación masiva (reutilizable dentro de `ExportContainerDO` y tests `workerd`).
 */
export class ExportContainerEngine {
  private readonly env: ExportContainerEnv | Env | undefined;
  private readonly signingSecretOverride: string | undefined;
  private readonly nowFn: () => number;
  private readonly maxExportRows: number;
  private readonly maxTotalCacheBytes: number;
  private readonly maxRequestBodyBytes: number;
  private readonly jobs = new Map<string, StoredExportJobRecord>();
  private totalCachedBytes = 0;
  private ephemeralDevSecret: string | null = null;

  constructor(options: ExportContainerEngineOptions = {}) {
    this.env = options.env;
    this.signingSecretOverride = options.signingSecretOverride;
    this.nowFn = options.now ?? (() => Date.now());
    this.maxExportRows =
      typeof options.maxExportRows === "number" &&
      Number.isSafeInteger(options.maxExportRows) &&
      options.maxExportRows >= 1
        ? options.maxExportRows
        : MAX_EXPORT_ROWS;
    this.maxTotalCacheBytes =
      typeof options.maxTotalCacheBytes === "number" &&
      Number.isSafeInteger(options.maxTotalCacheBytes) &&
      options.maxTotalCacheBytes >= 1
        ? options.maxTotalCacheBytes
        : MAX_TOTAL_EXPORT_CACHE_BYTES;
    this.maxRequestBodyBytes =
      typeof options.maxRequestBodyBytes === "number" &&
      Number.isSafeInteger(options.maxRequestBodyBytes) &&
      options.maxRequestBodyBytes >= 1
        ? options.maxRequestBodyBytes
        : MAX_EXPORT_REQUEST_BODY_BYTES;
  }

  private evictExpiredAndOverBudget(nowMs: number, incomingBytes: number): void {
    for (const [key, record] of this.jobs.entries()) {
      if (record.expiresAtMs <= nowMs) {
        this.jobs.delete(key);
        this.totalCachedBytes = Math.max(0, this.totalCachedBytes - record.metadata.byteLength);
      }
    }
    while (
      this.jobs.size >= MAX_STORED_JOBS ||
      (this.jobs.size > 0 && this.totalCachedBytes + incomingBytes > this.maxTotalCacheBytes)
    ) {
      const oldestKey = this.jobs.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.jobs.get(oldestKey);
      this.jobs.delete(oldestKey);
      if (oldest) {
        this.totalCachedBytes = Math.max(0, this.totalCachedBytes - oldest.metadata.byteLength);
      }
    }
  }

  private resolveSigningSecret(): string {
    const override = this.signingSecretOverride?.trim();
    if (override !== undefined && override.length > 0) {
      if (TEXT_ENCODER.encode(override).byteLength < MIN_EXPORT_SIGNING_SECRET_BYTES) {
        throw new ExportContainerError(
          "EXPORT_SECRET_MISSING",
          "EXPORT_SIGNING_SECRET debe tener al menos 32 bytes para HMAC-SHA256.",
          500,
        );
      }
      return override;
    }
    const envSecret = readOptionalEnvString(this.env, "EXPORT_SIGNING_SECRET");
    if (envSecret !== undefined) {
      if (TEXT_ENCODER.encode(envSecret).byteLength < MIN_EXPORT_SIGNING_SECRET_BYTES) {
        throw new ExportContainerError(
          "EXPORT_SECRET_MISSING",
          "EXPORT_SIGNING_SECRET debe tener al menos 32 bytes para HMAC-SHA256.",
          500,
        );
      }
      return envSecret;
    }
    // Fail-closed por defecto: si falta ENVIRONMENT o es "production"/"staging"/"preview", jamás acuñar secreto efímero
    const environment = readOptionalEnvString(this.env, "ENVIRONMENT") ?? "production";
    if (environment !== "development" && environment !== "test") {
      throw new ExportContainerError(
        "EXPORT_SECRET_MISSING",
        "EXPORT_SIGNING_SECRET (>= 32 bytes) es obligatoria fuera de development/test.",
        500,
      );
    }
    if (!this.ephemeralDevSecret) {
      this.ephemeralDevSecret = generateEphemeralSecret();
    }
    return this.ephemeralDevSecret;
  }

  private async signDownloadParams(input: {
    readonly orgId: string;
    readonly jobId: string;
    readonly expiresAtMs: number;
    readonly sha256Hex: string;
  }): Promise<string> {
    const secret = this.resolveSigningSecret();
    const message = `${input.orgId}:${input.jobId}:${input.expiresAtMs}:${input.sha256Hex}`;
    return computeHmacB64Url(secret, message);
  }

  async runExportJob(input: RunExportJobInput): Promise<ExportJobMetadata> {
    if (typeof input.orgId !== "string" || !isValidUuid(input.orgId)) {
      throw new ExportContainerError(
        "VALIDATION_ERROR",
        "orgId debe ser un UUID válido para iniciar exportación.",
        400,
      );
    }
    if (typeof input.actorUserId !== "string" || !isValidUuid(input.actorUserId)) {
      throw new ExportContainerError(
        "VALIDATION_ERROR",
        "actorUserId debe ser un UUID válido para auditoría.",
        400,
      );
    }
    const eventId = input.eventId ?? null;
    if (eventId !== null && !isValidUuid(eventId)) {
      throw new ExportContainerError("VALIDATION_ERROR", "eventId inválido.", 400);
    }
    const kind = input.kind ?? "orders_csv";
    if (!VALID_EXPORT_KINDS.has(kind)) {
      throw new ExportContainerError("VALIDATION_ERROR", "Tipo de exportación no soportado.", 400);
    }

    const createdAtMs = this.nowFn();
    const jobId = generateUuidV7(createdAtMs);
    let materialized: Awaited<ReturnType<typeof generateOrdersExportCsv>>;
    try {
      materialized = await generateOrdersExportCsv(input.rows, {
        maxRows: this.maxExportRows,
        maxBytes: this.maxTotalCacheBytes,
      });
    } catch (err) {
      if (err instanceof ExportLimitExceededError) {
        throw new ExportContainerError("EXPORT_PAYLOAD_TOO_LARGE", err.message, 413);
      }
      throw err;
    }

    // AUD2-10: Verificar límite de bytes ANTES de expulsar cualquier trabajo en caché de otros tenants
    if (materialized.byteLength > this.maxTotalCacheBytes) {
      throw new ExportContainerError(
        "EXPORT_PAYLOAD_TOO_LARGE",
        `La exportación (${materialized.byteLength} bytes) excede el presupuesto máximo de caché (${this.maxTotalCacheBytes} bytes).`,
        413,
      );
    }

    const completedAtMs = this.nowFn();

    const ttlMs = clampTtlMs(input.ttlMs);
    const expiresAtMs = completedAtMs + ttlMs;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const signature = await this.signDownloadParams({
      orgId: input.orgId,
      jobId,
      expiresAtMs,
      sha256Hex: materialized.sha256Hex,
    });

    const baseUrl = (
      input.baseUrl ??
      readOptionalEnvString(this.env, "EXPORT_BASE_URL") ??
      "https://exports.eventos.now"
    ).replace(/\/+$/, "");

    const downloadUrl =
      `${baseUrl}/internal/exports/${encodeURIComponent(jobId)}/download` +
      `?exp=${expiresAtMs}&sig=${encodeURIComponent(signature)}`;

    const engine: ExportExecutionEngine =
      materialized.rowCount > EXPORT_CONTAINER_ROW_THRESHOLD
        ? "export_container_do"
        : "worker_stream";

    const metadata: ExportJobMetadata = {
      jobId,
      orgId: input.orgId,
      eventId,
      actorUserId: input.actorUserId,
      kind,
      status: "completed",
      engine,
      rowCount: materialized.rowCount,
      byteLength: materialized.byteLength,
      sha256Hex: materialized.sha256Hex,
      downloadUrl,
      expiresAtIso,
      createdAtIso: new Date(createdAtMs).toISOString(),
      completedAtIso: new Date(completedAtMs).toISOString(),
    };

    this.evictExpiredAndOverBudget(completedAtMs, materialized.byteLength);
    this.jobs.set(jobId, {
      metadata,
      expiresAtMs,
      chunks: materialized.chunks,
    });
    this.totalCachedBytes += materialized.byteLength;

    emitExportLog("info", {
      event: "export_container.job_completed",
      orgId: input.orgId,
      jobId,
      actorUserId: input.actorUserId,
      rowCount: materialized.rowCount,
      byteLength: materialized.byteLength,
      engine,
    });

    return metadata;
  }

  getExportJob(orgId: string, jobId: string): ExportJobMetadata {
    if (!isValidUuid(orgId) || !isValidUuid(jobId)) {
      throw new ExportContainerError(
        "VALIDATION_ERROR",
        "orgId y jobId deben ser UUIDs válidos.",
        400,
      );
    }
    const stored = this.jobs.get(jobId);
    if (!stored) {
      throw new ExportContainerError(
        "EXPORT_JOB_NOT_FOUND",
        "Trabajo de exportación no encontrado.",
        404,
      );
    }
    if (stored.metadata.orgId !== orgId) {
      emitExportLog("warn", {
        event: "export_container.cross_tenant_denied",
        orgId,
        jobId,
        code: "TENANT_FORBIDDEN",
      });
      throw new ExportContainerError(
        "TENANT_FORBIDDEN",
        "No tienes permisos para acceder a una exportación de otra organización.",
        403,
      );
    }
    return stored.metadata;
  }

  async openVerifiedDownloadStream(input: {
    readonly orgId: string;
    readonly jobId: string;
    readonly expMs: number;
    readonly sig: string;
  }): Promise<{ readonly metadata: ExportJobMetadata; readonly stream: ReadableStream<Uint8Array> }> {
    const metadata = this.getExportJob(input.orgId, input.jobId);
    const stored = this.jobs.get(input.jobId);
    if (!stored) {
      throw new ExportContainerError(
        "EXPORT_JOB_NOT_FOUND",
        "Trabajo de exportación no encontrado.",
        404,
      );
    }

    if (!Number.isSafeInteger(input.expMs) || input.sig.length === 0) {
      throw new ExportContainerError(
        "EXPORT_SIGNATURE_INVALID",
        "Parámetros de firma de descarga efímera inválidos.",
        403,
      );
    }

    const expectedSig = await this.signDownloadParams({
      orgId: stored.metadata.orgId,
      jobId: stored.metadata.jobId,
      expiresAtMs: input.expMs,
      sha256Hex: stored.metadata.sha256Hex,
    });

    if (!timingSafeEqualBytes(utf8Copy(input.sig), utf8Copy(expectedSig))) {
      emitExportLog("warn", {
        event: "export_container.invalid_signature",
        orgId: input.orgId,
        jobId: input.jobId,
        code: "EXPORT_SIGNATURE_INVALID",
      });
      throw new ExportContainerError(
        "EXPORT_SIGNATURE_INVALID",
        "Firma de descarga efímera inválida.",
        403,
      );
    }

    const nowMs = this.nowFn();
    if (input.expMs !== stored.expiresAtMs || nowMs > stored.expiresAtMs) {
      throw new ExportContainerError(
        "EXPORT_URL_EXPIRED",
        "El enlace efímero de descarga (<=15 min) ha expirado.",
        410,
      );
    }

    return {
      metadata,
      stream: chunksToReadableStream(stored.chunks),
    };
  }

  async handleFetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const orgIdHeader = request.headers.get("X-Org-Id")?.trim() ?? "";

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          service: "eventos-export-container-do",
          thresholdRows: EXPORT_CONTAINER_ROW_THRESHOLD,
        });
      }

      if (request.method === "POST" && url.pathname === "/internal/exports") {
        const actorUserIdHeader = request.headers.get("X-Actor-User-Id")?.trim() ?? "";
        const rawBody = await readBoundedJsonBody(request, this.maxRequestBodyBytes);
        if (!isPlainRecord(rawBody)) {
          throw new ExportContainerError("VALIDATION_ERROR", "Se esperaba un objeto JSON.", 400);
        }

        const rawRows = rawBody["rows"];
        if (!Array.isArray(rawRows)) {
          throw new ExportContainerError("VALIDATION_ERROR", "El campo rows debe ser un arreglo.", 400);
        }
        if (rawRows.length > this.maxExportRows) {
          throw new ExportContainerError(
            "EXPORT_PAYLOAD_TOO_LARGE",
            `El lote de exportación (${rawRows.length} filas) excede el máximo permitido (${this.maxExportRows}).`,
            413,
          );
        }

        const parsedRows: ExportOrderCsvRow[] = [];
        for (const item of rawRows) {
          const parsed = parseRowFromHttpPayload(item);
          if (!parsed) {
            throw new ExportContainerError(
              "VALIDATION_ERROR",
              "Una o más filas del lote de exportación son inválidas.",
              400,
            );
          }
          parsedRows.push(parsed);
        }

        const kindRaw = rawBody["kind"];
        const eventIdRaw = rawBody["eventId"];
        const ttlRaw = rawBody["ttlMs"];

        const bodyOrgId = typeof rawBody["orgId"] === "string" ? rawBody["orgId"].trim() : "";
        if (orgIdHeader.length > 0 && bodyOrgId.length > 0 && orgIdHeader !== bodyOrgId) {
          emitExportLog("warn", {
            event: "export_container.org_header_body_mismatch",
            orgId: orgIdHeader,
            code: "TENANT_FORBIDDEN",
          });
          throw new ExportContainerError(
            "TENANT_FORBIDDEN",
            "X-Org-Id no coincide con el orgId del cuerpo de la solicitud.",
            403,
          );
        }
        const bodyActorId =
          typeof rawBody["actorUserId"] === "string" ? rawBody["actorUserId"].trim() : "";
        if (
          actorUserIdHeader.length > 0 &&
          bodyActorId.length > 0 &&
          actorUserIdHeader !== bodyActorId
        ) {
          throw new ExportContainerError(
            "TENANT_FORBIDDEN",
            "X-Actor-User-Id no coincide con el actorUserId del cuerpo de la solicitud.",
            403,
          );
        }

        if (eventIdRaw !== undefined && eventIdRaw !== null && typeof eventIdRaw !== "string") {
          throw new ExportContainerError(
            "VALIDATION_ERROR",
            "eventId debe ser una cadena UUID o null.",
            400,
          );
        }
        if (
          kindRaw !== undefined &&
          (typeof kindRaw !== "string" || !VALID_EXPORT_KINDS.has(kindRaw as ExportJobKind))
        ) {
          throw new ExportContainerError("VALIDATION_ERROR", "Tipo de exportación no soportado.", 400);
        }
        if (ttlRaw !== undefined && (typeof ttlRaw !== "number" || !Number.isFinite(ttlRaw))) {
          throw new ExportContainerError("VALIDATION_ERROR", "ttlMs debe ser un número finito.", 400);
        }

        const job = await this.runExportJob({
          orgId: orgIdHeader || bodyOrgId,
          actorUserId: actorUserIdHeader || bodyActorId,
          eventId: typeof eventIdRaw === "string" ? eventIdRaw : null,
          kind: kindRaw !== undefined ? (kindRaw as ExportJobKind) : "orders_csv",
          rows: parsedRows,
          ttlMs: typeof ttlRaw === "number" ? ttlRaw : undefined,
          baseUrl: url.origin,
        });

        return Response.json(job, {
          status: 201,
          headers: { "Cache-Control": "private, no-store" },
        });
      }

      const decodePathSegment = (rawSegment: string): string => {
        try {
          return decodeURIComponent(rawSegment);
        } catch {
          throw new ExportContainerError(
            "VALIDATION_ERROR",
            "Identificador de exportación malformado en URL.",
            400,
          );
        }
      };

      const downloadMatch = /^\/internal\/exports\/([^/]+)\/download$/.exec(url.pathname);
      if (request.method === "GET" && downloadMatch?.[1]) {
        const jobId = decodePathSegment(downloadMatch[1]);
        const expParam = url.searchParams.get("exp") ?? "";
        const sigParam = url.searchParams.get("sig") ?? "";
        const expMs = /^[0-9]+$/.test(expParam) ? Number.parseInt(expParam, 10) : Number.NaN;

        const { metadata, stream } = await this.openVerifiedDownloadStream({
          orgId: orgIdHeader,
          jobId,
          expMs,
          sig: sigParam,
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="eventos-export-${metadata.jobId}.csv"`,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
            "X-Export-Sha256": metadata.sha256Hex,
            "X-Export-Rows": String(metadata.rowCount),
            ETag: `"sha256-${metadata.sha256Hex}"`,
          },
        });
      }

      const jobMatch = /^\/internal\/exports\/([^/]+)$/.exec(url.pathname);
      if (request.method === "GET" && jobMatch?.[1]) {
        const jobId = decodePathSegment(jobMatch[1]);
        const metadata = this.getExportJob(orgIdHeader, jobId);
        return Response.json(metadata, {
          status: 200,
          headers: { "Cache-Control": "private, no-store" },
        });
      }

      return Response.json(
        { error: { code: "NOT_FOUND", message: "Ruta no encontrada en ExportContainerDO." } },
        { status: 404 },
      );
    } catch (err) {
      if (err instanceof ExportContainerError) {
        return Response.json(
          { error: { code: err.code, message: err.message } },
          { status: err.status, headers: { "Cache-Control": "private, no-store" } },
        );
      }
      throw err;
    }
  }
}

/**
 * Durable Object compatible con Cloudflare Containers (`workerd` + scale-to-zero).
 */
export class ExportContainerDO extends DurableObject<Env> {
  static readonly defaultPort = 8080;
  static readonly sleepAfter = "5m";

  private readonly engine: ExportContainerEngine;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.engine = new ExportContainerEngine({ env });
  }

  override fetch(request: Request): Promise<Response> {
    return this.engine.handleFetch(request);
  }

  async runExportJob(input: RunExportJobInput): Promise<ExportJobMetadata> {
    return this.engine.runExportJob(input);
  }

  async getExportJob(orgId: string, jobId: string): Promise<ExportJobMetadata> {
    return this.engine.getExportJob(orgId, jobId);
  }
}
