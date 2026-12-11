/**
 * F3-002 (🟡 Tier Amarillo) — Generador real de recibos térmicos ESC/POS (58mm / 80mm) para Taquilla Presencial.
 *
 * Especificación binaria ESC/POS:
 * - `0x1B 0x40` (`ESC @`): Inicialización y reset de buffer de impresora.
 * - `0x1B 0x61 n` (`ESC a`): Alineación (`0x00` izquierda, `0x01` centro, `0x02` derecha).
 * - `0x1B 0x45 n` (`ESC E`): Énfasis / negrita (`0x01` on, `0x00` off).
 * - `0x1D 0x28 0x6B ...` (`GS ( k`): Código QR nativo Model 2, corrección M (ADR-007), payload `Ed25519`.
 * - `0x1B 0x64 0x03` (`ESC d 3`): Avance de 3 líneas antes de corte.
 * - `0x1D 0x56 0x42 0x00` (`GS V B 0`): Corte parcial con margen.
 *
 * Seguridad:
 * - Todo texto de usuario (nombre del titular, evento, recinto, referencia) se sanitiza estrictamente a ASCII
 *   imprimible (`0x20..0x7E`) eliminando cualquier byte de control (`0x00..0x1F`, `0x7F..0x9F`, incluyendo
 *   `0x1B` ESC y `0x1D` GS) para impedir inyección de comandos de hardware (ej. apertura de cajón `ESC p` o corte).
 */

import { formatMxnCents, type Cents } from "@eventos/ticketing-domain/money";

export const ESC_POS_INIT = new Uint8Array([0x1b, 0x40]);
export const ESC_POS_ALIGN_LEFT = new Uint8Array([0x1b, 0x61, 0x00]);
export const ESC_POS_ALIGN_CENTER = new Uint8Array([0x1b, 0x61, 0x01]);
export const ESC_POS_BOLD_ON = new Uint8Array([0x1b, 0x45, 0x01]);
export const ESC_POS_BOLD_OFF = new Uint8Array([0x1b, 0x45, 0x00]);
export const ESC_POS_FEED_3 = new Uint8Array([0x1b, 0x64, 0x03]);
export const ESC_POS_PARTIAL_CUT = new Uint8Array([0x1d, 0x56, 0x42, 0x00]);
export const ESC_POS_QR_PREFIX = new Uint8Array([0x1d, 0x28, 0x6b]);

const TEXT_ENCODER = new TextEncoder();

export type EscPosPaperCols = 32 | 42;

interface EscPosReceiptLineItem {
  readonly tierName: string;
  readonly quantity: number;
  readonly unitPriceCents: Cents;
  readonly lineSubtotalCents: Cents;
}

interface EscPosReceiptTicket {
  readonly ticketId: string;
  readonly tierName: string;
  readonly seatOrUnitLabel: string;
  readonly qrPayload: string;
  readonly qrNonce: string;
}

export interface EscPosReceiptInput {
  readonly organizationName: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly registerLabel: string;
  readonly operatorName: string;
  readonly orderCode: string;
  readonly buyerDisplayName: string;
  readonly issuedAtIso: string;
  readonly paymentMethod: "cash" | "tap_to_pay";
  readonly totalCents: Cents;
  readonly cashTenderedCents?: Cents | undefined;
  readonly changeDueCents?: Cents | undefined;
  readonly terminalRef?: string | undefined;
  readonly cardLast4?: string | undefined;
  readonly items: readonly EscPosReceiptLineItem[];
  readonly tickets: readonly EscPosReceiptTicket[];
  readonly paperWidthCols?: EscPosPaperCols | undefined;
}

export interface EscPosReceiptArtifact {
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly previewText: string;
  readonly paperWidthCols: EscPosPaperCols;
  readonly qrCount: number;
}

const SPECIAL_ASCII_MAP: Readonly<Record<string, string>> = {
  "Đ": "D",
  "đ": "d",
  "Ł": "L",
  "ł": "l",
  "Ø": "O",
  "ø": "o",
  "ß": "ss",
  "·": "-",
  "—": "-",
  "–": "-",
  "•": "*",
  "“": '"',
  "”": '"',
  "‘": "'",
  "’": "'",
};

/**
 * Sanitiza texto arbitrario a ASCII imprimible 7-bit (`0x20..0x7E`), removiendo todo byte de control
 * (`0x00..0x1F`, `0x7F..0x9F`, incluyendo `0x1B` ESC y `0x1D` GS) para prevenir inyección ESC/POS.
 */
export function sanitizeEscPosText(raw: string, maxLength = 80): string {
  const mapped = Array.from(raw)
    .map((ch) => SPECIAL_ASCII_MAP[ch] ?? ch)
    .join("");

  // Normaliza diacríticos latinos (á -> a, ñ -> n, ü -> u, ś -> s)
  const strippedDiacritics = mapped.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

  // Conserva únicamente ASCII imprimible 0x20..0x7E; cualquier byte de control (ESC/GS/LF/CR/NUL) se elimina
  let safe = "";
  for (let i = 0; i < strippedDiacritics.length; i += 1) {
    const code = strippedDiacritics.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      safe += strippedDiacritics[i]!;
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      safe += " ";
    }
  }

  const collapsed = safe.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return collapsed.slice(0, maxLength).trimEnd();
}

function sanitizeQrAsciiPayload(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    // Base64URL + separador '.' (formato canónico v1 Ed25519)
    if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x2d ||
      code === 0x2e ||
      code === 0x5f
    ) {
      out += raw[i]!;
    }
  }
  return out;
}

function formatKeyValueLine(left: string, right: string, cols: number): string {
  const safeLeft = sanitizeEscPosText(left, cols);
  const safeRight = sanitizeEscPosText(right, cols);
  const minGap = 1;
  if (safeLeft.length + safeRight.length + minGap <= cols) {
    const spaces = " ".repeat(cols - safeLeft.length - safeRight.length);
    return `${safeLeft}${spaces}${safeRight}`;
  }
  const availableLeft = Math.max(4, cols - safeRight.length - minGap);
  const clippedLeft = safeLeft.slice(0, availableLeft);
  const spaces = " ".repeat(Math.max(1, cols - clippedLeft.length - safeRight.length));
  return `${clippedLeft}${spaces}${safeRight}`;
}

function centerLine(text: string, cols: number): string {
  const safe = sanitizeEscPosText(text, cols);
  if (safe.length >= cols) return safe;
  const pad = Math.floor((cols - safe.length) / 2);
  return `${" ".repeat(pad)}${safe}`;
}

function buildQrEscPosCommands(qrPayload: string): Uint8Array {
  const cleanPayload = sanitizeQrAsciiPayload(qrPayload);
  const dataBytes = TEXT_ENCODER.encode(cleanPayload);
  const storeLen = dataBytes.length + 3;
  const pL = storeLen & 0xff;
  const pH = (storeLen >>> 8) & 0xff;

  const chunks: readonly Uint8Array[] = [
    // Model 2 (cn=49, fn=65, n1=50, n2=0)
    new Uint8Array([0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]),
    // Module size = 6 dots (cn=49, fn=67, n=6)
    new Uint8Array([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x06]),
    // Error correction level M = 49 (0x31, ADR-007)
    new Uint8Array([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31]),
    // Store payload in QR symbol storage area (cn=49, fn=80, m=48)
    new Uint8Array([0x1d, 0x28, 0x6b, pL, pH, 0x31, 0x50, 0x30]),
    dataBytes,
    // Print stored QR symbol (cn=49, fn=81, m=48)
    new Uint8Array([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30]),
  ];

  return concatBytes(chunks);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let totalLen = 0;
  for (const chunk of chunks) {
    totalLen += chunk.length;
  }
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const RECEIPT_MX_TIME_FMT = new Intl.DateTimeFormat("es-MX", {
  timeZone: "America/Mexico_City",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatReceiptLocalTimeMx(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return sanitizeEscPosText(iso, 24);
  return sanitizeEscPosText(`${RECEIPT_MX_TIME_FMT.format(new Date(parsed))} CDMX`, 24);
}

/**
 * Construye el buffer binario ESC/POS real (`Uint8Array`) y su vista previa textual equivalente.
 */
export function buildEscPosThermalReceipt(input: EscPosReceiptInput): EscPosReceiptArtifact {
  const cols: EscPosPaperCols = input.paperWidthCols ?? 42;
  const divider = "-".repeat(cols);

  const chunks: Uint8Array[] = [];
  const previewLines: string[] = [];

  const pushRawLine = (line: string): void => {
    chunks.push(TEXT_ENCODER.encode(`${line}\n`));
    previewLines.push(line);
  };

  // 1. Inicialización de impresora + cabecera centrada
  chunks.push(ESC_POS_INIT, ESC_POS_ALIGN_CENTER, ESC_POS_BOLD_ON);
  const brandHeader = sanitizeEscPosText("EVENTOS.NOW - TAQUILLA PRESENCIAL", cols);
  chunks.push(TEXT_ENCODER.encode(`${brandHeader}\n`));
  previewLines.push(centerLine(brandHeader, cols));

  chunks.push(ESC_POS_BOLD_OFF);
  const orgLine = sanitizeEscPosText(input.organizationName, cols) || "ORGANIZADOR";
  chunks.push(TEXT_ENCODER.encode(`${orgLine}\n`));
  previewLines.push(centerLine(orgLine, cols));

  const eventLine = sanitizeEscPosText(input.eventTitle, cols) || "EVENTO";
  chunks.push(TEXT_ENCODER.encode(`${eventLine}\n`));
  previewLines.push(centerLine(eventLine, cols));

  const venueLine = sanitizeEscPosText(input.venueName, cols);
  if (venueLine.length > 0) {
    chunks.push(TEXT_ENCODER.encode(`${venueLine}\n`));
    previewLines.push(centerLine(venueLine, cols));
  }

  // 2. Cuerpo alineado a la izquierda
  chunks.push(ESC_POS_ALIGN_LEFT);
  pushRawLine(divider);
  pushRawLine(formatKeyValueLine("ORDEN", input.orderCode, cols));
  pushRawLine(formatKeyValueLine("CAJA", input.registerLabel, cols));
  pushRawLine(formatKeyValueLine("OPERADOR", input.operatorName, cols));
  pushRawLine(
    formatKeyValueLine(
      "TITULAR",
      sanitizeEscPosText(input.buyerDisplayName, cols - 9) || "Cliente Taquilla",
      cols,
    ),
  );
  pushRawLine(formatKeyValueLine("FECHA", formatReceiptLocalTimeMx(input.issuedAtIso), cols));
  pushRawLine(divider);

  // 3. Líneas de localidades
  for (const item of input.items) {
    const qtyLabel = `${item.quantity}x ${sanitizeEscPosText(item.tierName, cols - 16)}`;
    pushRawLine(formatKeyValueLine(qtyLabel, formatMxnCents(item.lineSubtotalCents), cols));
  }

  pushRawLine(divider);

  // 4. Total y desglose de pago
  chunks.push(ESC_POS_BOLD_ON);
  pushRawLine(formatKeyValueLine("TOTAL MXN", formatMxnCents(input.totalCents), cols));
  chunks.push(ESC_POS_BOLD_OFF);

  if (input.paymentMethod === "cash") {
    pushRawLine(formatKeyValueLine("METODO", "EFECTIVO", cols));
    if (input.cashTenderedCents !== undefined) {
      pushRawLine(formatKeyValueLine("RECIBIDO", formatMxnCents(input.cashTenderedCents), cols));
    }
    if (input.changeDueCents !== undefined) {
      pushRawLine(formatKeyValueLine("CAMBIO", formatMxnCents(input.changeDueCents), cols));
    }
  } else {
    pushRawLine(formatKeyValueLine("METODO", "TAP-TO-PAY NFC", cols));
    if (input.terminalRef) {
      pushRawLine(formatKeyValueLine("REF NFC", input.terminalRef, cols));
    }
    if (input.cardLast4) {
      pushRawLine(formatKeyValueLine("TARJETA", `**** ${input.cardLast4}`, cols));
    }
  }

  pushRawLine(divider);

  // 5. Boletos individuales con código QR nativo ESC/POS GS ( k
  for (let i = 0; i < input.tickets.length; i += 1) {
    const ticket = input.tickets[i]!;
    chunks.push(ESC_POS_ALIGN_CENTER, ESC_POS_BOLD_ON);
    const ticketBanner = sanitizeEscPosText(
      `BOLETO ${i + 1}/${input.tickets.length} - ${ticket.seatOrUnitLabel}`,
      cols,
    );
    chunks.push(TEXT_ENCODER.encode(`${ticketBanner}\n`));
    previewLines.push(centerLine(ticketBanner, cols));

    chunks.push(ESC_POS_BOLD_OFF);
    chunks.push(buildQrEscPosCommands(ticket.qrPayload));
    previewLines.push(centerLine("[ QR Ed25519 GS(k) VERIFICADO ]", cols));

    const serialLine = sanitizeEscPosText(
      `ID:${ticket.ticketId.slice(-12)} NONCE:${ticket.qrNonce}`,
      cols,
    );
    chunks.push(TEXT_ENCODER.encode(`${serialLine}\n`));
    previewLines.push(centerLine(serialLine, cols));

    chunks.push(ESC_POS_ALIGN_LEFT);
    if (i < input.tickets.length - 1) {
      pushRawLine(divider);
    }
  }

  pushRawLine(divider);
  chunks.push(ESC_POS_ALIGN_CENTER);
  const footer = sanitizeEscPosText("FIRMA ED25519 OFFLINE - VALIDO 1 ACCESO", cols);
  chunks.push(TEXT_ENCODER.encode(`${footer}\n`));
  previewLines.push(centerLine(footer, cols));

  // 6. Avance y corte parcial 0x1D 0x56 0x42 0x00
  chunks.push(ESC_POS_FEED_3, ESC_POS_PARTIAL_CUT);

  const bytes = concatBytes(chunks);

  return {
    bytes,
    byteLength: bytes.length,
    previewText: previewLines.join("\n"),
    paperWidthCols: cols,
    qrCount: input.tickets.length,
  };
}

/**
 * Busca una secuencia exacta de bytes ESC/POS dentro del buffer binario generado.
 */
export function containsEscPosSequence(buffer: Uint8Array, sequence: Uint8Array): boolean {
  if (sequence.length === 0 || sequence.length > buffer.length) return false;
  outer: for (let i = 0; i <= buffer.length - sequence.length; i += 1) {
    for (let j = 0; j < sequence.length; j += 1) {
      if (buffer[i + j] !== sequence[j]) continue outer;
    }
    return true;
  }
  return false;
}
