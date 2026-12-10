/**
 * Generador y utilidades UUIDv7 (RFC 9562) 100% WebCrypto, ordenable y monotónico.
 * Cero Math.random() (ADR-003 / ADR-010).
 */

export type EventId = string & { readonly __brand: "EventId" };
export type OrganizationId = string & { readonly __brand: "OrganizationId" };
export type OrderId = string & { readonly __brand: "OrderId" };
export type TicketId = string & { readonly __brand: "TicketId" };
export type UserId = string & { readonly __brand: "UserId" };
export type InventoryUnitId = string & { readonly __brand: "InventoryUnitId" };
export type HoldToken = string & { readonly __brand: "HoldToken" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_48BIT_MS = 0xffff_ffff_ffff;
const HEX_BYTE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

let lastTimestampMs = 0;
let lastSeq12 = 0;

export function isValidUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.length !== 16) {
    throw new RangeError(`UUID requiere exactamente 16 bytes (recibidos: ${bytes.length}).`);
  }
  const h = (idx: number): string => HEX_BYTE[bytes[idx]!]!;
  return (
    `${h(0)}${h(1)}${h(2)}${h(3)}-` +
    `${h(4)}${h(5)}-` +
    `${h(6)}${h(7)}-` +
    `${h(8)}${h(9)}-` +
    `${h(10)}${h(11)}${h(12)}${h(13)}${h(14)}${h(15)}`
  );
}

export function uuidToBytes(uuid: string): Uint8Array {
  if (!isValidUuid(uuid)) {
    throw new RangeError(`UUID inválido: "${uuid}"`);
  }
  const hex = uuid.replace(/-/g, "").toLowerCase();
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Genera un UUIDv7 RFC 9562 con timestamp de 48 bits y monotonía garantizada dentro del mismo milisegundo.
 */
export function generateUuidV7(nowMs: number = Date.now()): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_48BIT_MS) {
    throw new RangeError(`Timestamp inválido para UUIDv7 (debe estar en [0..${MAX_48BIT_MS}]): ${nowMs}`);
  }

  const rand = new Uint8Array(10);
  globalThis.crypto.getRandomValues(rand);

  let ts = nowMs;
  let seq12: number;

  if (ts > lastTimestampMs) {
    // Semilla aleatoria de 12 bits dejando margen superior para ráfagas en el mismo ms
    seq12 = ((rand[0]! & 0x07) << 8) | rand[1]!;
    lastTimestampMs = ts;
    lastSeq12 = seq12;
  } else {
    ts = lastTimestampMs;
    seq12 = lastSeq12 + 1;
    if (seq12 > 0x0fff) {
      ts += 1;
      seq12 = 0;
    }
    lastTimestampMs = ts;
    lastSeq12 = seq12;
  }

  const bytes = new Uint8Array(16);
  // 48-bit big-endian Unix ms timestamp
  bytes[0] = Math.floor(ts / 0x10000000000) & 0xff;
  bytes[1] = Math.floor(ts / 0x100000000) & 0xff;
  bytes[2] = (ts >>> 24) & 0xff;
  bytes[3] = (ts >>> 16) & 0xff;
  bytes[4] = (ts >>> 8) & 0xff;
  bytes[5] = ts & 0xff;

  // Version 7 (0111) + 12-bit monotonic seq (rand_a)
  bytes[6] = 0x70 | ((seq12 >>> 8) & 0x0f);
  bytes[7] = seq12 & 0xff;

  // Variant RFC 4122/9562 (10xxxxxx) + 62 bits CSPRNG (rand_b)
  bytes[8] = 0x80 | (rand[2]! & 0x3f);
  bytes[9] = rand[3]!;
  bytes[10] = rand[4]!;
  bytes[11] = rand[5]!;
  bytes[12] = rand[6]!;
  bytes[13] = rand[7]!;
  bytes[14] = rand[8]!;
  bytes[15] = rand[9]!;

  return bytesToUuid(bytes);
}
