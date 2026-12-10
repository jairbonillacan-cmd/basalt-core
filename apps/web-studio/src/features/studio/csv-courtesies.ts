/**
 * F1-010 — Parser y validador CSV estricto de cortesías para Promoter Studio (`apps/web-studio`).
 * Defensa anti CSV-Injection (rechaza prefijos `=`, `+`, `-`, `@`, `\t`, `\r`), tope de 500 filas
 * y redacción segura de correos para `audit_logs` (cero PII cruda).
 */

export const MAX_STUDIO_CSV_ROWS = 500;
const MAX_STUDIO_CSV_COURTESY_QTY = 20;

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const LEADING_WS_AND_BOM_RE = /^[\s\uFEFF\u00A0\u200B-\u200D\u2060]+/u;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

interface StudioCsvCourtesyRow {
  readonly lineNumber: number;
  readonly recipientName: string;
  readonly recipientEmail: string;
  readonly tierId: string;
  readonly quantity: number;
}

export type StudioCsvParseResult =
  | {
      readonly ok: true;
      readonly rows: readonly StudioCsvCourtesyRow[];
      readonly totalTickets: number;
    }
  | {
      readonly ok: false;
      readonly code: "EMPTY" | "ROW_LIMIT" | "CSV_INJECTION" | "INVALID_ROW";
      readonly message: string;
      readonly lineNumber?: number | undefined;
    };

export function hasCsvFormulaInjectionPrefix(raw: string): boolean {
  if (raw.length === 0) return false;
  if (CSV_FORMULA_PREFIX_RE.test(raw)) return true;
  const withoutLeadingWs = raw.replace(LEADING_WS_AND_BOM_RE, "");
  return withoutLeadingWs.length > 0 && CSV_FORMULA_PREFIX_RE.test(withoutLeadingWs);
}

export function hasDisallowedCourtesyControlChars(raw: string): boolean {
  return CONTROL_CHAR_RE.test(raw) || raw.includes("\uFEFF");
}

export function isValidCourtesyEmail(raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  return normalized.length >= 5 && normalized.length <= 254 && SIMPLE_EMAIL_RE.test(normalized);
}

export function maskRecipientEmail(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  const atIdx = normalized.indexOf("@");
  if (atIdx <= 0) return "***";
  const local = normalized.slice(0, atIdx);
  const domain = normalized.slice(atIdx + 1);
  return `${local[0] ?? "*"}***@${domain}`;
}

/**
 * Huella corta determinista (FNV-1a 32-bit hex) para correlacionar destinatarios en `audit_logs`
 * sin guardar ni mostrar jamás el correo electrónico crudo.
 */
export function buildRecipientAuditTag(email: string): string {
  const normalized = email.trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `rcpt_${hash.toString(16).padStart(8, "0")}`;
}

function splitCsvRecords(rawCsv: string):
  | { readonly ok: true; readonly lines: ReadonlyArray<{ readonly lineNumber: number; readonly fields: readonly string[] }> }
  | { readonly ok: false; readonly lineNumber: number; readonly message: string } {
  const records: Array<{ lineNumber: number; fields: string[] }> = [];
  let fields: string[] = [];
  let current = "";
  let inQuotes = false;
  let fieldStart = true;
  let lineNumber = 1;
  let recordStartLine = 1;

  const pushRecord = () => {
    fields.push(current);
    const isBlank = fields.length === 1 && (fields[0] ?? "").trim() === "";
    if (!isBlank) {
      records.push({ lineNumber: recordStartLine, fields });
    }
    fields = [];
    current = "";
    fieldStart = true;
  };

  for (let i = 0; i < rawCsv.length; i += 1) {
    const ch = rawCsv[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (rawCsv[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") lineNumber += 1;
        current += ch;
      }
      continue;
    }

    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      continue;
    }

    if (ch === ",") {
      fields.push(current);
      current = "";
      fieldStart = true;
      continue;
    }

    if (ch === "\r" && rawCsv[i + 1] === "\n") {
      pushRecord();
      lineNumber += 1;
      recordStartLine = lineNumber;
      i += 1;
      continue;
    }

    if (ch === "\n") {
      pushRecord();
      lineNumber += 1;
      recordStartLine = lineNumber;
      continue;
    }

    fieldStart = false;
    current += ch;
  }

  if (inQuotes) {
    return {
      ok: false,
      lineNumber: recordStartLine,
      message: `Comillas sin cerrar en la fila ${recordStartLine}.`,
    };
  }

  if (current.length > 0 || fields.length > 0) {
    pushRecord();
  }

  return { ok: true, lines: records };
}

export function parseStudioCourtesiesCsv(
  rawCsv: string,
  validTierIds: readonly string[],
  defaultTierId?: string,
): StudioCsvParseResult {
  if (rawCsv.trim().length === 0) {
    return {
      ok: false,
      code: "EMPTY",
      message: "Pega o carga al menos una fila CSV con formato recipientName,recipientEmail,tierId,quantity.",
    };
  }

  const split = splitCsvRecords(rawCsv);
  if (!split.ok) {
    return {
      ok: false,
      code: "INVALID_ROW",
      message: split.message,
      lineNumber: split.lineNumber,
    };
  }

  if (split.lines.length === 0) {
    return {
      ok: false,
      code: "EMPTY",
      message: "No se encontraron destinatarios válidos en el CSV.",
    };
  }

  let dataLines = split.lines;
  const headerProbe = split.lines[0]!.fields.map((c) => c.trim().toLowerCase());
  if (
    headerProbe.length === 4 &&
    (headerProbe[0] === "recipientname" || headerProbe[0] === "nombre") &&
    (headerProbe[1] === "recipientemail" || headerProbe[1] === "email")
  ) {
    dataLines = split.lines.slice(1);
  }

  if (dataLines.length === 0) {
    return {
      ok: false,
      code: "EMPTY",
      message: "El CSV solo tiene encabezados. Agrega al menos una fila de destinatario.",
    };
  }

  if (dataLines.length > MAX_STUDIO_CSV_ROWS) {
    return {
      ok: false,
      code: "ROW_LIMIT",
      message: `El lote excede el máximo de ${MAX_STUDIO_CSV_ROWS} filas por importación (${dataLines.length} recibidas).`,
    };
  }

  const allowedTiers = new Set(validTierIds);
  const rows: StudioCsvCourtesyRow[] = [];
  let totalTickets = 0;

  for (const record of dataLines) {
    if (record.fields.length !== 4) {
      return {
        ok: false,
        code: "INVALID_ROW",
        lineNumber: record.lineNumber,
        message: `Fila ${record.lineNumber}: se esperan exactamente 4 columnas (recipientName,recipientEmail,tierId,quantity).`,
      };
    }

    const rawName = record.fields[0] ?? "";
    const rawEmail = record.fields[1] ?? "";
    const rawTierId = record.fields[2] ?? "";
    const rawQty = record.fields[3] ?? "";

    if (hasCsvFormulaInjectionPrefix(rawName) || hasCsvFormulaInjectionPrefix(rawEmail)) {
      return {
        ok: false,
        code: "CSV_INJECTION",
        lineNumber: record.lineNumber,
        message: `Bloqueado por seguridad (anti CSV-Injection) en la fila ${record.lineNumber}: no se permiten valores que inicien con =, +, -, @, tab o retorno de carro.`,
      };
    }

    if (hasDisallowedCourtesyControlChars(rawName)) {
      return {
        ok: false,
        code: "INVALID_ROW",
        lineNumber: record.lineNumber,
        message: `Fila ${record.lineNumber}: el nombre no puede contener saltos de línea ni caracteres de control.`,
      };
    }

    const cleanName = rawName.trim();
    if (cleanName.length < 2 || cleanName.length > 120) {
      return {
        ok: false,
        code: "INVALID_ROW",
        lineNumber: record.lineNumber,
        message: `Fila ${record.lineNumber}: el nombre debe tener entre 2 y 120 caracteres válidos.`,
      };
    }

    if (hasDisallowedCourtesyControlChars(rawEmail)) {
      return {
        ok: false,
        code: "INVALID_ROW",
        lineNumber: record.lineNumber,
        message: `Fila ${record.lineNumber}: el correo no puede contener caracteres de control.`,
      };
    }

    const cleanEmail = rawEmail.trim().toLowerCase();
    if (!isValidCourtesyEmail(cleanEmail)) {
      return {
        ok: false,
        code: "INVALID_ROW",
        lineNumber: record.lineNumber,
        message: `Fila ${record.lineNumber}: el correo "${rawEmail.trim()}" no es válido.`,
      };
    }

    const resolvedTierId = rawTierId.trim().length > 0 ? rawTierId.trim() : (defaultTierId ?? "");
    if (!allowedTiers.has(resolvedTierId)) {
      return {
        ok: false,
        code: "INVALID_ROW",
        lineNumber: record.lineNumber,
        message: `Fila ${record.lineNumber}: la fase "${resolvedTierId || "(vacía)"}" no pertenece a este evento.`,
      };
    }

    const qtyText = rawQty.trim();
    if (!/^[1-9][0-9]*$/.test(qtyText)) {
      return {
        ok: false,
        code: "INVALID_ROW",
        lineNumber: record.lineNumber,
        message: `Fila ${record.lineNumber}: la cantidad debe ser un entero entre 1 y ${MAX_STUDIO_CSV_COURTESY_QTY}.`,
      };
    }
    const quantity = Number.parseInt(qtyText, 10);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_STUDIO_CSV_COURTESY_QTY) {
      return {
        ok: false,
        code: "INVALID_ROW",
        lineNumber: record.lineNumber,
        message: `Fila ${record.lineNumber}: la cantidad debe estar entre 1 y ${MAX_STUDIO_CSV_COURTESY_QTY}.`,
      };
    }

    totalTickets += quantity;
    rows.push({
      lineNumber: record.lineNumber,
      recipientName: cleanName,
      recipientEmail: cleanEmail,
      tierId: resolvedTierId,
      quantity,
    });
  }

  return { ok: true, rows, totalTickets };
}
