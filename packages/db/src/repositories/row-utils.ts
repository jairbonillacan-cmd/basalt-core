/**
 * Helpers tipados para normalizar filas de `tx.execute(sql`...`)` entre
 * `drizzle-orm/postgres-js` (array directo) y `drizzle-orm/pglite` (`{ rows: [...] }`),
 * sin `any` ni `as unknown as`.
 */

export type PgRowRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractExecuteRows(result: unknown): readonly PgRowRecord[] {
  if (Array.isArray(result)) {
    return result.filter(isRecord);
  }
  if (isRecord(result) && Array.isArray(result["rows"])) {
    return result["rows"].filter(isRecord);
  }
  return [];
}

export function readStringField(row: PgRowRecord, key: string): string {
  const val = row[key];
  if (typeof val === "string") return val;
  throw new TypeError(`Expected string column "${key}" in PostgreSQL row.`);
}

export function readNullableStringField(row: PgRowRecord, key: string): string | null {
  const val = row[key];
  if (val === null || val === undefined) return null;
  if (typeof val === "string") return val;
  throw new TypeError(`Expected nullable string column "${key}" in PostgreSQL row.`);
}

export function readBooleanField(row: PgRowRecord, key: string): boolean {
  const val = row[key];
  if (typeof val === "boolean") return val;
  throw new TypeError(`Expected boolean column "${key}" in PostgreSQL row.`);
}

export function readIntField(row: PgRowRecord, key: string): number {
  const val = row[key];
  if (typeof val === "number" && Number.isFinite(val)) return Math.trunc(val);
  if (typeof val === "string" && /^-?\d+$/.test(val)) return Number.parseInt(val, 10);
  if (typeof val === "bigint") return Number(val);
  throw new TypeError(`Expected integer column "${key}" in PostgreSQL row.`);
}

export function readBigIntField(row: PgRowRecord, key: string): bigint {
  const val = row[key];
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isSafeInteger(val)) return BigInt(val);
  if (typeof val === "string" && /^-?\d+$/.test(val)) return BigInt(val);
  throw new TypeError(`Expected bigint column "${key}" in PostgreSQL row.`);
}

export function readIsoDateField(row: PgRowRecord, key: string): string {
  const val = row[key];
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "string") return new Date(val).toISOString();
  throw new TypeError(`Expected timestamp column "${key}" in PostgreSQL row.`);
}

export function readBytesField(row: PgRowRecord, key: string): Uint8Array {
  const val = row[key];
  if (val instanceof Uint8Array) return val;
  if (typeof val === "string" && val.startsWith("\\x")) {
    const hex = val.slice(2);
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) {
      out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  throw new TypeError(`Expected bytea column "${key}" in PostgreSQL row.`);
}

export function readNullableStringArrayField(row: PgRowRecord, key: string): readonly string[] | null {
  const val = row[key];
  if (val === null || val === undefined) return null;
  if (Array.isArray(val) && val.every((item): item is string => typeof item === "string")) {
    return val;
  }
  if (typeof val === "string" && val.startsWith("{") && val.endsWith("}")) {
    const inner = val.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return inner.split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
  }
  throw new TypeError(`Expected nullable string[] column "${key}" in PostgreSQL row.`);
}
