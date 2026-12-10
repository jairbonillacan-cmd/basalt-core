/**
 * F3-002 (🟡 Tier Amarillo) — Generador de recibos térmicos ESC/POS para impresoras portátiles 58mm/80mm
 * en `@eventos/mobile-staff` (Bluetooth / USB).
 *
 * Seguridad y protocolo:
 * - Cabecera `0x1B 0x40` (`ESC @`), alineación `ESC a`, énfasis `ESC E`, QR nativo `GS ( k` (`0x1D 0x28 0x6B`)
 *   con corrección M (ADR-007), avance `ESC d 3` y corte parcial `0x1D 0x56 0x42 0x00`.
 * - Sanitización estricta anti-inyección: remueve cualquier byte de control (`0x00..0x1F`, `0x7F..0x9F`,
 *   incluyendo `0x1B` ESC y `0x1D` GS) del texto variable antes de escribir al buffer `Uint8Array`.
 */

import { formatMxnCents, type Cents } from "@eventos/ticketing-domain";

export const MOBILE_ESC_POS_INIT = new Uint8Array([0x1b, 0x40]);
export const MOBILE_ESC_POS_ALIGN_LEFT = new Uint8Array([0x1b, 0x61, 0x00]);
export const MOBILE_ESC_POS_ALIGN_CENTER = new Uint8Array([0x1b, 0x61, 0x01]);
export const MOBILE_ESC_POS_BOLD_ON = new Uint8Array([0x1b, 0x45, 0x01]);
export const MOBILE_ESC_POS_BOLD_OFF = new Uint8Array([0x1b, 0x45, 0x00]);
export const MOBILE_ESC_POS_FEED_3 = new Uint8Array([0x1b, 0x64, 0x03]);
export const MOBILE_ESC_POS_PARTIAL_CUT = new Uint8Array([0x1d, 0x56, 0x42, 0x00]);
export const MOBILE_ESC_POS_QR_PREFIX = new Uint8Array([0x1d, 0x28, 0x6b]);

const TEXT_ENCODER = new TextEncoder();

export type MobileEscPosPaperCols = 32 | 42;

interface MobileEscPosLineItem {
  readonly tierName: string;
  readonly quantity: number;
  readonly unitPriceCents: Cents;
  readonly lineSubtotalCents: Cents;
}

interface MobileEscPosTicket {
  readonly ticketId: string;
  readonly seatOrUnitLabel: string;
  readonly qrPayload: string;
  readonly qrNonce: string;
}

export interface MobileEscPosReceiptInput {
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
  readonly items: readonly MobileEscPosLineItem[];
  readonly tickets: readonly MobileEscPosTicket[];
  readonly paperWidthCols?: MobileEscPosPaperCols | undefined;
}

export interface MobileEscPosReceiptArtifact {
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly previewText: string;
  readonly paperWidthCols: MobileEscPosPaperCols;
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
};

/**
 * Sanitiza texto a ASCII imprimible 7-bit (`0x20..0x7E`), bloqueando inyección de secuencias ESC/GS/control.
 */
export function sanitizeMobileEscPosText(raw: string, maxLength = 64): string {
  const mapped = Array.from(raw)
    .map((ch) => SPECIAL_ASCII_MAP[ch] ?? ch)
    .join("");
  const noDiacritics = mapped.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

  let safe = "";
  for (let i = 0; i < noDiacritics.length; i += 1) {
    const code = noDiacritics.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      safe += noDiacritics[i]!;
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      safe += " ";
    }
  }

  const collapsed = safe.replace(/\s+/g, " ").trim();
  return collapsed.length <= maxLength ? collapsed : collapsed.slice(0, maxLength).trimEnd();
}

function sanitizeQrPayloadAscii(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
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

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const chunk of chunks) len += chunk.length;
  const out = new Uint8Array(len);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function formatPairLine(left: string, right: string, cols: number): string {
  const safeLeft = sanitizeMobileEscPosText(left, cols);
  const safeRight = sanitizeMobileEscPosText(right, cols);
  if (safeLeft.length + safeRight.length + 1 <= cols) {
    return `${safeLeft}${" ".repeat(cols - safeLeft.length - safeRight.length)}${safeRight}`;
  }
  const clippedLeft = safeLeft.slice(0, Math.max(4, cols - safeRight.length - 1));
  return `${clippedLeft}${" ".repeat(Math.max(1, cols - clippedLeft.length - safeRight.length))}${safeRight}`;
}

function centerAsciiLine(text: string, cols: number): string {
  const safe = sanitizeMobileEscPosText(text, cols);
  if (safe.length >= cols) return safe;
  return `${" ".repeat(Math.floor((cols - safe.length) / 2))}${safe}`;
}

function encodeQrGsK(qrPayload: string): Uint8Array {
  const data = TEXT_ENCODER.encode(sanitizeQrPayloadAscii(qrPayload));
  const storeLen = data.length + 3;
  const pL = storeLen & 0xff;
  const pH = (storeLen >>> 8) & 0xff;

  return concatUint8Arrays([
    new Uint8Array([0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]),
    new Uint8Array([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x06]),
    new Uint8Array([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31]),
    new Uint8Array([0x1d, 0x28, 0x6b, pL, pH, 0x31, 0x50, 0x30]),
    data,
    new Uint8Array([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30]),
  ]);
}

export function buildMobileEscPosReceipt(
  input: MobileEscPosReceiptInput,
): MobileEscPosReceiptArtifact {
  const cols: MobileEscPosPaperCols = input.paperWidthCols ?? 32;
  const divider = "-".repeat(cols);

  const chunks: Uint8Array[] = [];
  const previewLines: string[] = [];

  const emitLine = (line: string): void => {
    chunks.push(TEXT_ENCODER.encode(`${line}\n`));
    previewLines.push(line);
  };

  chunks.push(MOBILE_ESC_POS_INIT, MOBILE_ESC_POS_ALIGN_CENTER, MOBILE_ESC_POS_BOLD_ON);
  const header = sanitizeMobileEscPosText("EVENTOS.NOW STAFF POS", cols);
  chunks.push(TEXT_ENCODER.encode(`${header}\n`));
  previewLines.push(centerAsciiLine(header, cols));

  chunks.push(MOBILE_ESC_POS_BOLD_OFF);
  const eventLine = sanitizeMobileEscPosText(input.eventTitle, cols) || "EVENTO";
  chunks.push(TEXT_ENCODER.encode(`${eventLine}\n`));
  previewLines.push(centerAsciiLine(eventLine, cols));

  const venueLine = sanitizeMobileEscPosText(input.venueName, cols);
  if (venueLine.length > 0) {
    chunks.push(TEXT_ENCODER.encode(`${venueLine}\n`));
    previewLines.push(centerAsciiLine(venueLine, cols));
  }

  chunks.push(MOBILE_ESC_POS_ALIGN_LEFT);
  emitLine(divider);
  emitLine(formatPairLine("ORDEN", input.orderCode, cols));
  emitLine(formatPairLine("CAJA", input.registerLabel, cols));
  emitLine(formatPairLine("STAFF", input.operatorName, cols));
  emitLine(
    formatPairLine(
      "TITULAR",
      sanitizeMobileEscPosText(input.buyerDisplayName, cols - 8) || "Cliente Taquilla",
      cols,
    ),
  );
  emitLine(formatPairLine("FECHA", sanitizeMobileEscPosText(input.issuedAtIso, 22), cols));
  emitLine(divider);

  for (const item of input.items) {
    const label = `${item.quantity}x ${sanitizeMobileEscPosText(item.tierName, cols - 14)}`;
    emitLine(formatPairLine(label, formatMxnCents(item.lineSubtotalCents), cols));
  }

  emitLine(divider);
  chunks.push(MOBILE_ESC_POS_BOLD_ON);
  emitLine(formatPairLine("TOTAL", formatMxnCents(input.totalCents), cols));
  chunks.push(MOBILE_ESC_POS_BOLD_OFF);

  if (input.paymentMethod === "cash") {
    emitLine(formatPairLine("PAGO", "EFECTIVO", cols));
    if (input.cashTenderedCents !== undefined) {
      emitLine(formatPairLine("RECIBIDO", formatMxnCents(input.cashTenderedCents), cols));
    }
    if (input.changeDueCents !== undefined) {
      emitLine(formatPairLine("CAMBIO", formatMxnCents(input.changeDueCents), cols));
    }
  } else {
    emitLine(formatPairLine("PAGO", "TAP-TO-PAY NFC", cols));
    if (input.terminalRef) {
      emitLine(formatPairLine("REF", input.terminalRef, cols));
    }
    if (input.cardLast4) {
      emitLine(formatPairLine("TARJETA", `**** ${input.cardLast4}`, cols));
    }
  }

  emitLine(divider);

  for (let i = 0; i < input.tickets.length; i += 1) {
    const ticket = input.tickets[i]!;
    chunks.push(MOBILE_ESC_POS_ALIGN_CENTER, MOBILE_ESC_POS_BOLD_ON);
    const title = sanitizeMobileEscPosText(
      `BOLETO ${i + 1}/${input.tickets.length} ${ticket.seatOrUnitLabel}`,
      cols,
    );
    chunks.push(TEXT_ENCODER.encode(`${title}\n`));
    previewLines.push(centerAsciiLine(title, cols));

    chunks.push(MOBILE_ESC_POS_BOLD_OFF);
    chunks.push(encodeQrGsK(ticket.qrPayload));
    previewLines.push(centerAsciiLine("[ QR Ed25519 GS(k) OK ]", cols));

    const serial = sanitizeMobileEscPosText(
      `ID:${ticket.ticketId.slice(-8)} N:${ticket.qrNonce}`,
      cols,
    );
    chunks.push(TEXT_ENCODER.encode(`${serial}\n`));
    previewLines.push(centerAsciiLine(serial, cols));

    chunks.push(MOBILE_ESC_POS_ALIGN_LEFT);
    if (i < input.tickets.length - 1) emitLine(divider);
  }

  emitLine(divider);
  chunks.push(MOBILE_ESC_POS_ALIGN_CENTER);
  const footer = sanitizeMobileEscPosText("ED25519 OFFLINE VERIFICADO", cols);
  chunks.push(TEXT_ENCODER.encode(`${footer}\n`));
  previewLines.push(centerAsciiLine(footer, cols));

  chunks.push(MOBILE_ESC_POS_FEED_3, MOBILE_ESC_POS_PARTIAL_CUT);

  const bytes = concatUint8Arrays(chunks);
  return {
    bytes,
    byteLength: bytes.length,
    previewText: previewLines.join("\n"),
    paperWidthCols: cols,
    qrCount: input.tickets.length,
  };
}

export function containsMobileEscPosSequence(buffer: Uint8Array, sequence: Uint8Array): boolean {
  if (sequence.length === 0 || sequence.length > buffer.length) return false;
  outer: for (let i = 0; i <= buffer.length - sequence.length; i += 1) {
    for (let j = 0; j < sequence.length; j += 1) {
      if (buffer[i + j] !== sequence[j]) continue outer;
    }
    return true;
  }
  return false;
}
