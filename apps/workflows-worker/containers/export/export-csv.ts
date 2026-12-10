/**
 * F1-011 (🔴 Tier Rojo) — Generador Streaming RFC-4180 CSV para Exportaciones Masivas (>10,000 filas).
 * Cumple RF-10, ADR-005 y ADR-009:
 * - Streaming por lotes (`ReadableStream<Uint8Array>`) sin materializar cadenas gigantes en memoria.
 * - Neutralización obligatoria anti CSV-Injection (OWASP): prefija `'` a cualquier celda que
 *   comience —incluso tras espacios, `\t`, `\r`, `\n`, `\uFEFF`, `\u00A0` o invisibles Unicode—
 *   con `=`, `+`, `-`, `@` (así como prefijos directos `\t`, `\r`, `\n`).
 * - Aritmética 100% entera en centavos `Cents` BIGINT (`formatCentsAsDecimal`), cero `float`.
 * - Cálculo de digest `SHA-256` verificable de toda la descarga (usando `crypto.DigestStream` en `workerd`).
 */

import { cents, type Cents } from "@eventos/ticketing-domain";

export const EXPORT_CONTAINER_ROW_THRESHOLD = 10_000;
export const MAX_EXPORT_ROWS = 100_000;
export const MAX_EXPORT_BYTES = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_CHUNK_ROWS = 500;
const MAX_BUFFER_CHARS_BEFORE_FLUSH = 65_536;
const CRLF = "\r\n";

export class ExportLimitExceededError extends Error {
  readonly code = "EXPORT_PAYLOAD_TOO_LARGE" as const;
  readonly limitKind: "rows" | "bytes";

  constructor(limitKind: "rows" | "bytes", message: string) {
    super(message);
    this.name = "ExportLimitExceededError";
    this.limitKind = limitKind;
  }
}

const CSV_FORMULA_TRIGGER_RE = /^[=+\-@]/;
const CSV_LEADING_CTRL_RE = /^[\t\r\n]/;
const CSV_STRIP_LEADING_RE = /^[\s\uFEFF\u00A0\u200B-\u200D\u2060\v\f]+/u;
const CSV_NEEDS_QUOTING_RE = /[",\r\n]/;
const TEXT_ENCODER = new TextEncoder();

export const ORDERS_EXPORT_CSV_HEADERS = [
  "order_id",
  "order_code",
  "event_id",
  "event_title",
  "buyer_name",
  "buyer_email_masked",
  "status",
  "payment_method",
  "tickets_count",
  "gross_mxn",
  "organizer_net_mxn",
  "platform_fee_mxn",
  "rp_code",
  "created_at",
] as const;

export interface ExportOrderCsvRow {
  readonly orderId: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerName: string;
  readonly buyerEmailMasked: string;
  readonly status: "paid" | "pending" | "refunded" | "disputed" | "cancelled";
  readonly paymentMethod: string;
  readonly ticketsCount: number;
  readonly grossCents: number | Cents;
  readonly organizerNetCents: number | Cents;
  readonly platformFeeCents: number | Cents;
  readonly rpCode: string | null;
  readonly createdAtIso: string;
}

export interface MaterializedCsvExport {
  readonly rowCount: number;
  readonly byteLength: number;
  readonly sha256Hex: string;
  readonly chunks: readonly Uint8Array[];
}

/**
 * Neutraliza fórmulas maliciosas de hojas de cálculo (Excel / Google Sheets / LibreOffice).
 * Elimina bytes NUL (`\0`) y antepone `'` cuando el primer carácter efectivo —incluso tras
 * espacios, `\t`, `\r`, `\n`, BOM `\uFEFF`, NBSP `\u00A0` o zero-width chars— es `=`, `+`, `-`, `@`
 * o cuando la celda inicia directamente con `\t`, `\r`, `\n`.
 */
export function neutralizeCsvFormulaCell(raw: string): string {
  const withoutNul = raw.includes("\0") ? raw.replace(/\0/g, "") : raw;
  if (withoutNul.length === 0) return "";

  if (CSV_FORMULA_TRIGGER_RE.test(withoutNul) || CSV_LEADING_CTRL_RE.test(withoutNul)) {
    return `'${withoutNul}`;
  }

  const strippedLeading = withoutNul.replace(CSV_STRIP_LEADING_RE, "");
  if (strippedLeading.length > 0 && CSV_FORMULA_TRIGGER_RE.test(strippedLeading)) {
    return `'${withoutNul}`;
  }

  return withoutNul;
}

/**
 * Formatea una celda RFC-4180 segura con neutralización anti CSV-Injection obligatoria.
 */
export function formatCsvField(raw: string): string {
  const neutralized = neutralizeCsvFormulaCell(raw);
  if (!CSV_NEEDS_QUOTING_RE.test(neutralized)) {
    return neutralized;
  }
  return `"${neutralized.replace(/"/g, '""')}"`;
}

/**
 * Convierte enteros `Cents` (`BIGINT` o entero seguro >= 0) a decimal exacto de 2 dígitos
 * (`"1900.00"`) usando exclusivamente `BigInt` (cero división/multiplicación `float`).
 */
export function formatCentsAsDecimal(amountCents: number | Cents): string {
  const safeCents = cents(amountCents);
  const whole = safeCents / 100n;
  const frac = (safeCents % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}`;
}

function serializeHeaderLine(): string {
  return `${ORDERS_EXPORT_CSV_HEADERS.join(",")}${CRLF}`;
}

function serializeExportOrderCsvRow(row: ExportOrderCsvRow): string {
  const safeTicketsCount =
    Number.isSafeInteger(row.ticketsCount) && row.ticketsCount >= 0 ? row.ticketsCount : 0;

  const cells: readonly string[] = [
    formatCsvField(row.orderId),
    formatCsvField(row.orderCode),
    formatCsvField(row.eventId),
    formatCsvField(row.eventTitle),
    formatCsvField(row.buyerName),
    formatCsvField(row.buyerEmailMasked),
    formatCsvField(row.status),
    formatCsvField(row.paymentMethod),
    String(safeTicketsCount),
    formatCentsAsDecimal(row.grossCents),
    formatCentsAsDecimal(row.organizerNetCents),
    formatCentsAsDecimal(row.platformFeeCents),
    formatCsvField(row.rpCode ?? ""),
    formatCsvField(row.createdAtIso),
  ];

  return `${cells.join(",")}${CRLF}`;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Crea un `ReadableStream<Uint8Array>` chunked RFC-4180 para volúmenes masivos (>10k filas)
 * que emite encabezado + bloques de `chunkSizeRows` filas con neutralización anti CSV-Injection.
 */
export function createOrdersExportCsvStream(
  rows: Iterable<ExportOrderCsvRow> | AsyncIterable<ExportOrderCsvRow>,
  options: { readonly chunkSizeRows?: number | undefined } = {},
): ReadableStream<Uint8Array> {
  const chunkSize =
    typeof options.chunkSizeRows === "number" &&
    Number.isSafeInteger(options.chunkSizeRows) &&
    options.chunkSizeRows >= 1 &&
    options.chunkSizeRows <= 5_000
      ? options.chunkSizeRows
      : DEFAULT_CHUNK_ROWS;

  let headerEmitted = false;
  let iterator: Iterator<ExportOrderCsvRow> | AsyncIterator<ExportOrderCsvRow> | null = null;

  return new ReadableStream<Uint8Array>({
    start() {
      if (Symbol.asyncIterator in rows) {
        iterator = rows[Symbol.asyncIterator]();
      } else {
        iterator = rows[Symbol.iterator]();
      }
    },
    async pull(controller) {
      if (!headerEmitted) {
        headerEmitted = true;
        controller.enqueue(TEXT_ENCODER.encode(serializeHeaderLine()));
        return;
      }

      if (!iterator) {
        controller.close();
        return;
      }

      let chunkText = "";
      let countInChunk = 0;
      while (countInChunk < chunkSize) {
        const next = await iterator.next();
        if (next.done) {
          if (chunkText.length > 0) {
            controller.enqueue(TEXT_ENCODER.encode(chunkText));
          }
          controller.close();
          return;
        }
        chunkText += serializeExportOrderCsvRow(next.value);
        countInChunk += 1;
      }

      if (chunkText.length > 0) {
        controller.enqueue(TEXT_ENCODER.encode(chunkText));
      }
    },
    async cancel() {
      if (iterator && typeof iterator.return === "function") {
        await iterator.return();
      }
      iterator = null;
    },
  });
}

interface DigestStreamLike extends WritableStream<ArrayBuffer | ArrayBufferView> {
  readonly digest: Promise<ArrayBuffer>;
}

function tryCreateSha256DigestStream(): DigestStreamLike | null {
  const ctor: unknown = Reflect.get(globalThis.crypto, "DigestStream");
  if (typeof ctor === "function") {
    const instance: unknown = Reflect.construct(ctor, ["SHA-256"]);
    if (
      instance &&
      typeof instance === "object" &&
      "getWriter" in instance &&
      "digest" in instance
    ) {
      return instance as DigestStreamLike;
    }
  }
  return null;
}

/**
 * Genera el CSV en streaming por chunks calculando longitud exacta en bytes, conteo de filas
 * y digest criptográfico `SHA-256` verificable de toda la salida.
 */
export async function generateOrdersExportCsv(
  rows: Iterable<ExportOrderCsvRow> | AsyncIterable<ExportOrderCsvRow>,
  options: {
    readonly chunkSizeRows?: number | undefined;
    readonly maxRows?: number | undefined;
    readonly maxBytes?: number | undefined;
  } = {},
): Promise<MaterializedCsvExport> {
  const chunkSize =
    typeof options.chunkSizeRows === "number" &&
    Number.isSafeInteger(options.chunkSizeRows) &&
    options.chunkSizeRows >= 1 &&
    options.chunkSizeRows <= 5_000
      ? options.chunkSizeRows
      : DEFAULT_CHUNK_ROWS;
  const maxRows =
    typeof options.maxRows === "number" &&
    Number.isSafeInteger(options.maxRows) &&
    options.maxRows >= 0
      ? options.maxRows
      : MAX_EXPORT_ROWS;
  const maxBytes =
    typeof options.maxBytes === "number" &&
    Number.isSafeInteger(options.maxBytes) &&
    options.maxBytes >= 1
      ? options.maxBytes
      : MAX_EXPORT_BYTES;

  const chunks: Uint8Array[] = [];
  let rowCount = 0;
  let byteLength = 0;

  // En workerd utilizamos crypto.DigestStream nativo para hashing incremental en streaming
  const digestStream = tryCreateSha256DigestStream();
  const digestWriter = digestStream ? digestStream.getWriter() : null;

  const abortDigestSafely = async (): Promise<void> => {
    if (digestStream) {
      // Evita unhandledrejection en workerd cuando DigestStream.digest rechaza tras abort()
      digestStream.digest.catch(() => {});
    }
    if (!digestWriter) return;
    try {
      await digestWriter.abort();
    } catch {
      // Ignorar si ya estaba cerrado/abortado
    }
  };

  const emitBytes = async (bytes: Uint8Array): Promise<void> => {
    if (byteLength + bytes.byteLength > maxBytes) {
      await abortDigestSafely();
      throw new ExportLimitExceededError(
        "bytes",
        `La exportación CSV excede el límite máximo de ${maxBytes} bytes.`,
      );
    }
    chunks.push(bytes);
    byteLength += bytes.byteLength;
    if (digestWriter) {
      await digestWriter.write(bytes);
    }
  };

  await emitBytes(TEXT_ENCODER.encode(serializeHeaderLine()));

  let buffer = "";
  let bufferedRows = 0;

  for await (const row of rows) {
    if (rowCount >= maxRows) {
      await abortDigestSafely();
      throw new ExportLimitExceededError(
        "rows",
        `La exportación CSV excede el límite máximo de ${maxRows} filas.`,
      );
    }
    buffer += serializeExportOrderCsvRow(row);
    rowCount += 1;
    bufferedRows += 1;
    if (bufferedRows >= chunkSize || buffer.length >= MAX_BUFFER_CHARS_BEFORE_FLUSH) {
      await emitBytes(TEXT_ENCODER.encode(buffer));
      buffer = "";
      bufferedRows = 0;
    }
  }

  if (buffer.length > 0) {
    await emitBytes(TEXT_ENCODER.encode(buffer));
  }

  let sha256Hex: string;
  if (digestStream && digestWriter) {
    await digestWriter.close();
    const digestBuf = await digestStream.digest;
    sha256Hex = bytesToHex(new Uint8Array(digestBuf));
  } else {
    const merged = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const digestBuf = await globalThis.crypto.subtle.digest("SHA-256", merged);
    sha256Hex = bytesToHex(new Uint8Array(digestBuf));
  }

  return {
    rowCount,
    byteLength,
    sha256Hex,
    chunks,
  };
}

/**
 * Reconstruye un `ReadableStream<Uint8Array>` desde los chunks materializados para descarga HTTP.
 */
export function chunksToReadableStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      const chunk = chunks[idx];
      idx += 1;
      if (chunk) {
        controller.enqueue(chunk);
      }
    },
  });
}

/**
 * Calcula SHA-256 hexadecimal sobre un stream o buffer descargado para verificación de integridad.
 */
export async function computeStreamSha256Hex(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const digestStream = tryCreateSha256DigestStream();

  if (digestStream) {
    const writer = digestStream.getWriter();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          await writer.write(value);
        }
      }
      await writer.close();
    } finally {
      reader.releaseLock();
    }
    return bytesToHex(new Uint8Array(await digestStream.digest));
  }

  const collected: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        collected.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of collected) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", merged);
  return bytesToHex(new Uint8Array(digest));
}
