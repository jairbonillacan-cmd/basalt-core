/**
 * F2-003 (🟡 Tier Amarillo) — Generador y verificador Apple Wallet `.pkpass` (RF-06, ADR-009).
 *
 * 100% WebCrypto nativo y 0 dependencias npm externas:
 * - Construye `pass.json` conforme a Apple PassKit (`formatVersion: 1`, `eventTicket`,
 *   `barcode` + `barcodes` `PKBarcodeFormatQR` con `qrPayload` Ed25519 real,
 *   paleta Brand v2.2.0 `rgb(7, 7, 8)` / `rgb(255, 255, 255)` / `rgb(0, 200, 83)`,
 *   `authenticationToken` CSPRNG, `webServiceURL`, y `voided: true` cuando está revocado).
 * - Calcula hashes reales `SHA-1` y `SHA-256` (`crypto.subtle.digest`) para cada archivo del paquete
 *   en `manifest.json`.
 * - Firma criptográficamente `manifest.json` con WebCrypto `ECDSA P-256 SHA-256` emitiendo `signature`.
 * - Empaqueta archivo PKZIP binario válido (método Store 0 + CRC-32 IEEE 802.3 real) y exporta
 *   `verifySignedPkpass(bytes, publicKey)` con validación anti-tampering estricta.
 */

import { decodeBase64UrlStrict, encodeBase64Url } from "@eventos/ticketing-domain";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

export const APPLE_PKPASS_MIME_TYPE = "application/vnd.apple.pkpass";
export const APPLE_PASS_ORGANIZATION_NAME = "eventos.now";
export const APPLE_PASS_BACKGROUND_COLOR = "rgb(7, 7, 8)";
export const APPLE_PASS_FOREGROUND_COLOR = "rgb(255, 255, 255)";
export const APPLE_PASS_LABEL_COLOR = "rgb(0, 200, 83)";
export const DEFAULT_APPLE_PASS_TYPE_ID = "pass.now.eventos.ticket";
export const DEFAULT_APPLE_WEB_SERVICE_URL = "https://api.eventos.now/api/v1/wallets/apple";

const PASS_TYPE_ID_RE = /^pass\.[a-zA-Z0-9][a-zA-Z0-9.-]{2,120}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const SERIAL_RE = /^[A-Za-z0-9._:-]{4,128}$/;
const AUTH_TOKEN_MIN_LEN = 16;
const AUTH_TOKEN_MAX_LEN = 128;
const SHA1_HEX_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_ZIP_ENTRY_RE = /^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*$/;

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_METHOD_STORE = 0;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_VERSION_20 = 20;

const CRC32_TABLE = buildCrc32Table();

function buildCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

export function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i += 1) {
    const byte = data[i] ?? 0;
    const lookup = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = lookup ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function toArrayBufferCopy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function utf8Encode(value: string): Uint8Array<ArrayBuffer> {
  return toArrayBufferCopy(TEXT_ENCODER.encode(value));
}

function utf8DecodeStrict(bytes: Uint8Array): string | null {
  try {
    return TEXT_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function bytesToHexLower(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

function timingSafeEqualAscii(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function computeAdler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  const mod = 65521;
  for (let i = 0; i < data.byteLength; i += 1) {
    a = (a + (data[i] ?? 0)) % mod;
    b = (b + a) % mod;
  }
  return ((b << 16) | a) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  const typeBytes = TEXT_ENCODER.encode(type);
  chunk.set(typeBytes.subarray(0, 4), 4);
  chunk.set(data, 8);
  const crc = computeCrc32(chunk.subarray(4, 8 + data.byteLength));
  view.setUint32(8 + data.byteLength, crc, false);
  return chunk;
}

/**
 * Genera un PNG 1x1 válido con color oficial Signal Green `#00C853` (`icon.png` obligatorio en PassKit).
 */
function buildMinimalBrandIconPng(): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, 1, false); // width = 1
  ihdrView.setUint32(4, 1, false); // height = 1
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace
  const ihdr = makePngChunk("IHDR", ihdrData);

  // Scanline: filter(0) + RGB(#00C853)
  const rawScanline = new Uint8Array([0x00, 0x00, 0xc8, 0x53]);
  const adler = computeAdler32(rawScanline);
  const zlib = new Uint8Array(2 + 5 + rawScanline.byteLength + 4);
  const zlibView = new DataView(zlib.buffer);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  zlib[2] = 0x01; // final stored block
  zlibView.setUint16(3, rawScanline.byteLength, true);
  zlibView.setUint16(5, ~rawScanline.byteLength & 0xffff, true);
  zlib.set(rawScanline, 7);
  zlibView.setUint32(7 + rawScanline.byteLength, adler, false);
  const idat = makePngChunk("IDAT", zlib);
  const iend = makePngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(sig.byteLength + ihdr.byteLength + idat.byteLength + iend.byteLength);
  let offset = 0;
  out.set(sig, offset);
  offset += sig.byteLength;
  out.set(ihdr, offset);
  offset += ihdr.byteLength;
  out.set(idat, offset);
  offset += idat.byteLength;
  out.set(iend, offset);
  return out;
}

const DEFAULT_ICON_PNG_BYTES = buildMinimalBrandIconPng();

function toDosDateTime(timestampMs: number): { readonly dosTime: number; readonly dosDate: number } {
  const date = new Date(timestampMs);
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function isSafeZipEntryName(name: string): boolean {
  if (name.length === 0 || name.length > 180) return false;
  if (name.startsWith("/") || name.includes("\\") || name.includes("..") || hasControlChars(name)) {
    return false;
  }
  return SAFE_ZIP_ENTRY_RE.test(name);
}

export interface ZipEntryInput {
  readonly name: string;
  readonly data: Uint8Array;
}

export function createPkzipStore(
  entries: readonly ZipEntryInput[],
  timestampMs = Date.UTC(2026, 11, 10, 12, 0, 0),
): Uint8Array<ArrayBuffer> {
  if (entries.length === 0 || entries.length > 0xffff) {
    throw new RangeError("Cantidad de entradas ZIP fuera de rango [1..65535].");
  }
  const { dosTime, dosDate } = toDosDateTime(timestampMs);
  const seen = new Set<string>();

  const prepared: {
    readonly nameBytes: Uint8Array;
    readonly data: Uint8Array;
    readonly crc32: number;
    readonly localOffset: number;
  }[] = [];

  let localTotal = 0;
  let centralTotal = 0;

  for (const entry of entries) {
    if (!isSafeZipEntryName(entry.name)) {
      throw new RangeError(`Nombre de entrada ZIP inseguro: '${entry.name}'.`);
    }
    if (seen.has(entry.name)) {
      throw new RangeError(`Entrada ZIP duplicada: '${entry.name}'.`);
    }
    seen.add(entry.name);

    const nameBytes = utf8Encode(entry.name);
    const crc32 = computeCrc32(entry.data);
    prepared.push({
      nameBytes,
      data: entry.data,
      crc32,
      localOffset: localTotal,
    });
    localTotal += 30 + nameBytes.byteLength + entry.data.byteLength;
    centralTotal += 46 + nameBytes.byteLength;
  }

  const totalSize = localTotal + centralTotal + 22;
  const out = new Uint8Array(new ArrayBuffer(totalSize));
  const view = new DataView(out.buffer);

  let offset = 0;
  for (const item of prepared) {
    view.setUint32(offset, ZIP_LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION_20, true);
    view.setUint16(offset + 6, ZIP_UTF8_FLAG, true);
    view.setUint16(offset + 8, ZIP_METHOD_STORE, true);
    view.setUint16(offset + 10, dosTime, true);
    view.setUint16(offset + 12, dosDate, true);
    view.setUint32(offset + 14, item.crc32, true);
    view.setUint32(offset + 18, item.data.byteLength, true);
    view.setUint32(offset + 22, item.data.byteLength, true);
    view.setUint16(offset + 26, item.nameBytes.byteLength, true);
    view.setUint16(offset + 28, 0, true);
    offset += 30;

    out.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;
    out.set(item.data, offset);
    offset += item.data.byteLength;
  }

  const cdStartOffset = offset;
  for (const item of prepared) {
    view.setUint32(offset, ZIP_CENTRAL_DIR_HEADER_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION_20, true);
    view.setUint16(offset + 6, ZIP_VERSION_20, true);
    view.setUint16(offset + 8, ZIP_UTF8_FLAG, true);
    view.setUint16(offset + 10, ZIP_METHOD_STORE, true);
    view.setUint16(offset + 12, dosTime, true);
    view.setUint16(offset + 14, dosDate, true);
    view.setUint32(offset + 16, item.crc32, true);
    view.setUint32(offset + 20, item.data.byteLength, true);
    view.setUint32(offset + 24, item.data.byteLength, true);
    view.setUint16(offset + 28, item.nameBytes.byteLength, true);
    view.setUint16(offset + 30, 0, true); // extra
    view.setUint16(offset + 32, 0, true); // comment
    view.setUint16(offset + 34, 0, true); // disk start
    view.setUint16(offset + 36, 0, true); // internal attrs
    view.setUint32(offset + 38, 0, true); // external attrs
    view.setUint32(offset + 42, item.localOffset, true);
    offset += 46;

    out.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;
  }

  // End of Central Directory Record
  view.setUint32(offset, ZIP_EOCD_SIG, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, centralTotal, true);
  view.setUint32(offset + 16, cdStartOffset, true);
  view.setUint16(offset + 20, 0, true);

  return out;
}

export type ExtractZipResult =
  | {
      readonly ok: true;
      readonly files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_zip" | "crc_mismatch" | "duplicate_entry" | "unsafe_path";
      readonly detail: string;
    };

export function extractPkzipStore(bytes: Uint8Array): ExtractZipResult {
  if (bytes.byteLength < 22) {
    return { ok: false, reason: "invalid_zip", detail: "Archivo ZIP truncado (<22 bytes)." };
  }

  const copy = toArrayBufferCopy(bytes);
  const view = new DataView(copy.buffer);
  const eocdOffset = copy.byteLength - 22;

  if (view.getUint32(eocdOffset, true) !== ZIP_EOCD_SIG) {
    return {
      ok: false,
      reason: "invalid_zip",
      detail: "Firma End of Central Directory (EOCD) ausente o datos sobrantes al final.",
    };
  }

  const diskNum = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const commentLen = view.getUint16(eocdOffset + 20, true);

  if (
    diskNum !== 0 ||
    cdDisk !== 0 ||
    diskEntries !== totalEntries ||
    totalEntries === 0 ||
    commentLen !== 0 ||
    cdOffset + cdSize !== eocdOffset
  ) {
    return {
      ok: false,
      reason: "invalid_zip",
      detail: "Cabecera EOCD inconsistente con el directorio central.",
    };
  }

  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const localRanges: { readonly start: number; readonly end: number }[] = [];
  let cdCursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cdCursor + 46 > eocdOffset) {
      return { ok: false, reason: "invalid_zip", detail: "Entrada del directorio central truncada." };
    }
    if (view.getUint32(cdCursor, true) !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      return { ok: false, reason: "invalid_zip", detail: "Firma de directorio central inválida." };
    }

    const cdMethod = view.getUint16(cdCursor + 10, true);
    const cdCrc32 = view.getUint32(cdCursor + 16, true);
    const cdCompSize = view.getUint32(cdCursor + 20, true);
    const cdUncompSize = view.getUint32(cdCursor + 24, true);
    const cdNameLen = view.getUint16(cdCursor + 28, true);
    const cdExtraLen = view.getUint16(cdCursor + 30, true);
    const cdCommentLen = view.getUint16(cdCursor + 32, true);
    const localOffset = view.getUint32(cdCursor + 42, true);

    if (cdMethod !== ZIP_METHOD_STORE || cdCompSize !== cdUncompSize) {
      return {
        ok: false,
        reason: "invalid_zip",
        detail: "Solo se soporta método PKZIP Store (0) con tamaños idénticos.",
      };
    }

    const cdNameStart = cdCursor + 46;
    const cdNameEnd = cdNameStart + cdNameLen;
    const cdNext = cdNameEnd + cdExtraLen + cdCommentLen;
    if (cdNext > eocdOffset) {
      return { ok: false, reason: "invalid_zip", detail: "Metadatos de entrada exceden EOCD." };
    }

    const cdNameBytes = copy.subarray(cdNameStart, cdNameEnd);
    const entryName = utf8DecodeStrict(cdNameBytes);
    if (!entryName || !isSafeZipEntryName(entryName)) {
      return { ok: false, reason: "unsafe_path", detail: "Nombre de archivo ZIP inseguro o no UTF-8." };
    }
    if (files.has(entryName)) {
      return { ok: false, reason: "duplicate_entry", detail: `Entrada duplicada '${entryName}'.` };
    }

    // Validar Local File Header en `localOffset`
    if (localOffset + 30 > cdOffset) {
      return { ok: false, reason: "invalid_zip", detail: "Local File Header fuera de rango." };
    }
    if (view.getUint32(localOffset, true) !== ZIP_LOCAL_FILE_HEADER_SIG) {
      return { ok: false, reason: "invalid_zip", detail: "Firma Local File Header inválida." };
    }

    const lfMethod = view.getUint16(localOffset + 8, true);
    const lfCrc32 = view.getUint32(localOffset + 14, true);
    const lfCompSize = view.getUint32(localOffset + 18, true);
    const lfUncompSize = view.getUint32(localOffset + 22, true);
    const lfNameLen = view.getUint16(localOffset + 26, true);
    const lfExtraLen = view.getUint16(localOffset + 28, true);

    if (
      lfMethod !== ZIP_METHOD_STORE ||
      lfCrc32 !== cdCrc32 ||
      lfCompSize !== cdCompSize ||
      lfUncompSize !== cdUncompSize ||
      lfNameLen !== cdNameLen
    ) {
      return {
        ok: false,
        reason: "invalid_zip",
        detail: `Desajuste entre Local Header y Central Directory en '${entryName}'.`,
      };
    }

    const lfNameStart = localOffset + 30;
    const lfNameEnd = lfNameStart + lfNameLen;
    const dataStart = lfNameEnd + lfExtraLen;
    const dataEnd = dataStart + lfCompSize;
    if (dataEnd > cdOffset) {
      return { ok: false, reason: "invalid_zip", detail: `Payload de '${entryName}' truncado.` };
    }

    const lfName = utf8DecodeStrict(copy.subarray(lfNameStart, lfNameEnd));
    if (lfName !== entryName) {
      return {
        ok: false,
        reason: "invalid_zip",
        detail: "Desajuste de nombre entre Local Header y Central Directory.",
      };
    }

    const payload = toArrayBufferCopy(copy.subarray(dataStart, dataEnd));
    const computedCrc = computeCrc32(payload);
    if (computedCrc !== cdCrc32) {
      return {
        ok: false,
        reason: "crc_mismatch",
        detail: `CRC-32 inválido para '${entryName}'.`,
      };
    }

    files.set(entryName, payload);
    localRanges.push({ start: localOffset, end: dataEnd });
    cdCursor = cdNext;
  }

  if (cdCursor !== eocdOffset) {
    return {
      ok: false,
      reason: "invalid_zip",
      detail: "Bytes sin parsear dentro del directorio central.",
    };
  }

  // Verificar cobertura exacta sin huecos ni solapamientos en la región local (anti-smuggling)
  localRanges.sort((a, b) => a.start - b.start);
  let expectedStart = 0;
  for (const range of localRanges) {
    if (range.start !== expectedStart) {
      return {
        ok: false,
        reason: "invalid_zip",
        detail: "Hueco o solapamiento no autorizado entre entradas locales ZIP.",
      };
    }
    expectedStart = range.end;
  }
  if (expectedStart !== cdOffset) {
    return {
      ok: false,
      reason: "invalid_zip",
      detail: "Datos no referenciados antes del directorio central.",
    };
  }

  return { ok: true, files };
}

interface ApplePassField {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

interface ApplePassBarcode {
  readonly format: "PKBarcodeFormatQR";
  readonly message: string;
  readonly messageEncoding: "iso-8859-1";
  readonly altText: string;
}

export interface ApplePassJson {
  readonly formatVersion: 1;
  readonly passTypeIdentifier: string;
  readonly teamIdentifier: string;
  readonly serialNumber: string;
  readonly organizationName: "eventos.now";
  readonly description: string;
  readonly authenticationToken: string;
  readonly webServiceURL: string;
  readonly backgroundColor: "rgb(7, 7, 8)";
  readonly foregroundColor: "rgb(255, 255, 255)";
  readonly labelColor: "rgb(0, 200, 83)";
  readonly relevantDate?: string | undefined;
  readonly voided?: true | undefined;
  readonly barcode: ApplePassBarcode;
  readonly barcodes: readonly ApplePassBarcode[];
  readonly eventTicket: {
    readonly headerFields: readonly ApplePassField[];
    readonly primaryFields: readonly ApplePassField[];
    readonly secondaryFields: readonly ApplePassField[];
    readonly auxiliaryFields: readonly ApplePassField[];
    readonly backFields: readonly ApplePassField[];
  };
}

interface PkpassManifestEntry {
  readonly sha1: string;
  readonly sha256: string;
}

type PkpassManifest = Readonly<Record<string, PkpassManifestEntry>>;

export interface ApplePkpassInput {
  readonly serialNumber: string;
  readonly passTypeIdentifier?: string | undefined;
  readonly teamIdentifier: string;
  readonly eventTitle: string;
  readonly venueName: string;
  readonly eventDateLabel: string;
  readonly relevantDateIso?: string | undefined;
  readonly holderName: string;
  readonly tierName: string;
  readonly seatLabel?: string | null | undefined;
  readonly orderCode: string;
  readonly qrPayload: string;
  readonly authenticationToken?: string | undefined;
  readonly webServiceURL?: string | undefined;
  readonly voided?: boolean | undefined;
  readonly extraAssets?: Readonly<Record<string, Uint8Array>> | undefined;
  readonly timestampMs?: number | undefined;
}

export interface PkpassSigningKeyPair {
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly privateKeyPkcs8B64Url: string;
  readonly publicKeySpkiB64Url: string;
}

export async function generatePkpassSigningKeyPair(): Promise<PkpassSigningKeyPair> {
  const pair = (await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const pkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", pair.publicKey));
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    privateKeyPkcs8B64Url: encodeBase64Url(pkcs8),
    publicKeySpkiB64Url: encodeBase64Url(spki),
  };
}

export async function importPkpassPrivateKey(pkcs8B64Url: string): Promise<CryptoKey> {
  const bytes = decodeBase64UrlStrict(pkcs8B64Url);
  if (!bytes || bytes.byteLength < 32) {
    throw new RangeError("Llave privada ECDSA P-256 PKCS#8 Base64URL inválida.");
  }
  return globalThis.crypto.subtle.importKey(
    "pkcs8",
    toArrayBufferCopy(bytes),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
}

export async function importPkpassPublicKey(spkiB64Url: string): Promise<CryptoKey> {
  const bytes = decodeBase64UrlStrict(spkiB64Url);
  if (!bytes || bytes.byteLength < 32) {
    throw new RangeError("Llave pública ECDSA P-256 SPKI Base64URL inválida.");
  }
  return globalThis.crypto.subtle.importKey(
    "spki",
    toArrayBufferCopy(bytes),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

export function generatePassAuthenticationToken(): string {
  const bytes = new Uint8Array(new ArrayBuffer(32));
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

function validateSafeText(value: string, label: string, maxLen: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || hasControlChars(trimmed)) {
    throw new RangeError(`Campo '${label}' inválido para Apple PassKit.`);
  }
  return trimmed;
}

function validateWebServiceUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || hasControlChars(trimmed)) {
    throw new RangeError("webServiceURL inválido.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError("webServiceURL malformado.");
  }
  const isLocalHost = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalHost)) {
    throw new RangeError("webServiceURL debe utilizar HTTPS.");
  }
  return trimmed.replace(/\/+$/, "");
}

export function buildApplePassJson(input: ApplePkpassInput): ApplePassJson {
  const serialNumber = validateSafeText(input.serialNumber, "serialNumber", 128);
  if (!SERIAL_RE.test(serialNumber)) {
    throw new RangeError("serialNumber contiene caracteres no permitidos.");
  }

  const passTypeIdentifier = (input.passTypeIdentifier ?? DEFAULT_APPLE_PASS_TYPE_ID).trim();
  if (!PASS_TYPE_ID_RE.test(passTypeIdentifier)) {
    throw new RangeError("passTypeIdentifier inválido (debe iniciar con 'pass.').");
  }

  const teamIdentifier = input.teamIdentifier.trim();
  if (!TEAM_ID_RE.test(teamIdentifier)) {
    throw new RangeError("teamIdentifier inválido (se requieren 10 caracteres alfanuméricos A-Z0-9).");
  }

  const eventTitle = validateSafeText(input.eventTitle, "eventTitle", 160);
  const venueName = validateSafeText(input.venueName, "venueName", 160);
  const eventDateLabel = validateSafeText(input.eventDateLabel, "eventDateLabel", 80);
  const holderName = validateSafeText(input.holderName, "holderName", 120);
  const tierName = validateSafeText(input.tierName, "tierName", 100);
  const orderCode = validateSafeText(input.orderCode, "orderCode", 48);
  const qrPayload = validateSafeText(input.qrPayload, "qrPayload", 512);
  const webServiceURL = validateWebServiceUrl(input.webServiceURL ?? DEFAULT_APPLE_WEB_SERVICE_URL);

  const authToken = input.authenticationToken ?? generatePassAuthenticationToken();
  if (
    authToken.length < AUTH_TOKEN_MIN_LEN ||
    authToken.length > AUTH_TOKEN_MAX_LEN ||
    hasControlChars(authToken)
  ) {
    throw new RangeError("authenticationToken debe medir entre 16 y 128 caracteres sin control chars.");
  }

  const barcode: ApplePassBarcode = {
    format: "PKBarcodeFormatQR",
    message: qrPayload,
    messageEncoding: "iso-8859-1",
    altText: serialNumber,
  };

  const auxiliaryFields: ApplePassField[] = [
    { key: "holder", label: "TITULAR", value: holderName },
  ];
  const trimmedSeat = typeof input.seatLabel === "string" ? input.seatLabel.trim() : "";
  if (trimmedSeat.length > 0 && !hasControlChars(trimmedSeat)) {
    auxiliaryFields.push({ key: "seat", label: "ASIENTO / MESA", value: trimmedSeat.slice(0, 64) });
  }
  auxiliaryFields.push({
    key: "status",
    label: "ESTADO",
    value: input.voided ? "REVOCADO" : "ACTIVO",
  });

  const backFields: ApplePassField[] = [
    { key: "orderCode", label: "CÓDIGO DE ORDEN", value: orderCode },
    { key: "serial", label: "FOLIO DEL BOLETO", value: serialNumber },
    { key: "issuer", label: "EMITIDO POR", value: "eventos.now · QR Ed25519 verificable offline" },
    ...(input.voided
      ? [
          {
            key: "revocationNotice",
            label: "AVISO DE REVOCACIÓN",
            value:
              "Este boleto fue revocado por reembolso, cancelación o transferencia y ya no es válido en puerta.",
          },
        ]
      : []),
  ];

  const relevantDate =
    typeof input.relevantDateIso === "string" &&
    input.relevantDateIso.trim().length > 0 &&
    !Number.isNaN(Date.parse(input.relevantDateIso))
      ? new Date(Date.parse(input.relevantDateIso)).toISOString()
      : undefined;

  return {
    formatVersion: 1,
    passTypeIdentifier,
    teamIdentifier,
    serialNumber,
    organizationName: APPLE_PASS_ORGANIZATION_NAME,
    description: `Boleto ${eventTitle} · eventos.now`,
    authenticationToken: authToken,
    webServiceURL,
    backgroundColor: APPLE_PASS_BACKGROUND_COLOR,
    foregroundColor: APPLE_PASS_FOREGROUND_COLOR,
    labelColor: APPLE_PASS_LABEL_COLOR,
    ...(relevantDate !== undefined ? { relevantDate } : {}),
    ...(input.voided ? { voided: true as const } : {}),
    barcode,
    barcodes: [barcode],
    eventTicket: {
      headerFields: [{ key: "date", label: "FECHA", value: eventDateLabel }],
      primaryFields: [{ key: "event", label: "EVENTO", value: eventTitle }],
      secondaryFields: [
        { key: "venue", label: "RECINTO", value: venueName },
        { key: "tier", label: "LOCALIDAD", value: tierName },
      ],
      auxiliaryFields,
      backFields,
    },
  };
}

async function computeFileDigests(bytes: Uint8Array): Promise<PkpassManifestEntry> {
  const copy = toArrayBufferCopy(bytes);
  const [sha1Buf, sha256Buf] = await Promise.all([
    globalThis.crypto.subtle.digest("SHA-1", copy),
    globalThis.crypto.subtle.digest("SHA-256", copy),
  ]);
  return {
    sha1: bytesToHexLower(new Uint8Array(sha1Buf)),
    sha256: bytesToHexLower(new Uint8Array(sha256Buf)),
  };
}

export interface SignedApplePkpassBundle {
  readonly pkpassBytes: Uint8Array<ArrayBuffer>;
  readonly passJson: ApplePassJson;
  readonly manifest: PkpassManifest;
  readonly signatureBytes: Uint8Array<ArrayBuffer>;
  readonly sha256Hex: string;
}

export async function buildSignedApplePkpass(
  input: ApplePkpassInput,
  signingPrivateKey: CryptoKey,
): Promise<SignedApplePkpassBundle> {
  const passJson = buildApplePassJson(input);
  const passJsonBytes = utf8Encode(JSON.stringify(passJson));

  const contentFiles = new Map<string, Uint8Array>();
  contentFiles.set("pass.json", passJsonBytes);
  contentFiles.set("icon.png", DEFAULT_ICON_PNG_BYTES);

  if (input.extraAssets) {
    for (const [name, data] of Object.entries(input.extraAssets)) {
      if (name === "pass.json" || name === "manifest.json" || name === "signature") {
        throw new RangeError(`Asset extra no puede sobrescribir archivo reservado '${name}'.`);
      }
      if (!isSafeZipEntryName(name)) {
        throw new RangeError(`Nombre de asset extra inválido: '${name}'.`);
      }
      contentFiles.set(name, toArrayBufferCopy(data));
    }
  }

  const sortedNames = [...contentFiles.keys()].sort();
  const manifestRecord = Object.create(null) as Record<string, PkpassManifestEntry>;
  for (const name of sortedNames) {
    const fileBytes = contentFiles.get(name)!;
    const digests = await computeFileDigests(fileBytes);
    Object.defineProperty(manifestRecord, name, {
      value: digests,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }

  const manifestBytes = utf8Encode(JSON.stringify(manifestRecord));
  const rawSig = await globalThis.crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingPrivateKey,
    manifestBytes,
  );
  const signatureBytes = new Uint8Array(rawSig);

  const zipEntries: ZipEntryInput[] = [
    ...sortedNames.map((name) => ({ name, data: contentFiles.get(name)! })),
    { name: "manifest.json", data: manifestBytes },
    { name: "signature", data: signatureBytes },
  ];

  const pkpassBytes = createPkzipStore(zipEntries, input.timestampMs);
  const bundleDigest = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", pkpassBytes),
  );

  return {
    pkpassBytes,
    passJson,
    manifest: manifestRecord,
    signatureBytes,
    sha256Hex: bytesToHexLower(bundleDigest),
  };
}

export type VerifyPkpassResult =
  | {
      readonly ok: true;
      readonly passJson: ApplePassJson;
      readonly manifest: PkpassManifest;
      readonly files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
      readonly serialNumber: string;
      readonly voided: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid_zip"
        | "crc_mismatch"
        | "duplicate_entry"
        | "unsafe_path"
        | "missing_required_file"
        | "invalid_manifest"
        | "unlisted_file"
        | "missing_manifest_file"
        | "hash_mismatch"
        | "invalid_signature"
        | "invalid_pass_json";
      readonly detail: string;
    };

function isValidPassJsonObject(value: unknown): value is ApplePassJson {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const formatVersion: unknown = Reflect.get(value, "formatVersion");
  const passTypeIdentifier: unknown = Reflect.get(value, "passTypeIdentifier");
  const teamIdentifier: unknown = Reflect.get(value, "teamIdentifier");
  const serialNumber: unknown = Reflect.get(value, "serialNumber");
  const organizationName: unknown = Reflect.get(value, "organizationName");
  const authenticationToken: unknown = Reflect.get(value, "authenticationToken");
  const webServiceURL: unknown = Reflect.get(value, "webServiceURL");
  const backgroundColor: unknown = Reflect.get(value, "backgroundColor");
  const foregroundColor: unknown = Reflect.get(value, "foregroundColor");
  const labelColor: unknown = Reflect.get(value, "labelColor");
  const voided: unknown = Reflect.get(value, "voided");
  const barcodes: unknown = Reflect.get(value, "barcodes");
  const eventTicket: unknown = Reflect.get(value, "eventTicket");

  if (formatVersion !== 1) return false;
  if (typeof passTypeIdentifier !== "string" || !PASS_TYPE_ID_RE.test(passTypeIdentifier)) return false;
  if (typeof teamIdentifier !== "string" || !TEAM_ID_RE.test(teamIdentifier)) return false;
  if (typeof serialNumber !== "string" || !SERIAL_RE.test(serialNumber)) return false;
  if (organizationName !== APPLE_PASS_ORGANIZATION_NAME) return false;
  if (
    typeof authenticationToken !== "string" ||
    authenticationToken.length < AUTH_TOKEN_MIN_LEN ||
    hasControlChars(authenticationToken)
  ) {
    return false;
  }
  if (typeof webServiceURL !== "string" || webServiceURL.length === 0) return false;
  if (
    backgroundColor !== APPLE_PASS_BACKGROUND_COLOR ||
    foregroundColor !== APPLE_PASS_FOREGROUND_COLOR ||
    labelColor !== APPLE_PASS_LABEL_COLOR
  ) {
    return false;
  }
  if (voided !== undefined && voided !== true) return false;
  if (!Array.isArray(barcodes) || barcodes.length === 0) return false;
  const firstBarcode: unknown = barcodes[0];
  if (
    !firstBarcode ||
    typeof firstBarcode !== "object" ||
    Reflect.get(firstBarcode, "format") !== "PKBarcodeFormatQR" ||
    typeof Reflect.get(firstBarcode, "message") !== "string" ||
    String(Reflect.get(firstBarcode, "message")).length === 0
  ) {
    return false;
  }
  if (!eventTicket || typeof eventTicket !== "object" || Array.isArray(eventTicket)) return false;
  return true;
}

/**
 * Extrae el archivo ZIP `.pkpass`, verifica CRC-32, comprueba cobertura exacta del `manifest.json`,
 * recalcula SHA-1 + SHA-256 de todos los archivos y valida la firma WebCrypto ECDSA P-256 SHA-256.
 */
export async function verifySignedPkpass(
  bytes: Uint8Array,
  publicKey: CryptoKey,
): Promise<VerifyPkpassResult> {
  const extracted = extractPkzipStore(bytes);
  if (!extracted.ok) {
    return extracted;
  }

  const { files } = extracted;
  const passJsonBytes = files.get("pass.json");
  const manifestBytes = files.get("manifest.json");
  const signatureBytes = files.get("signature");
  const iconBytes = files.get("icon.png");

  if (!passJsonBytes || !manifestBytes || !signatureBytes || !iconBytes) {
    return {
      ok: false,
      reason: "missing_required_file",
      detail: "El paquete .pkpass requiere pass.json, icon.png, manifest.json y signature.",
    };
  }

  // 1. Verificar firma criptográfica ECDSA P-256 sobre bytes exactos de manifest.json
  let sigValid = false;
  try {
    if (signatureBytes.byteLength === 64) {
      sigValid = await globalThis.crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        publicKey,
        signatureBytes,
        manifestBytes,
      );
    }
  } catch {
    sigValid = false;
  }

  if (!sigValid) {
    return {
      ok: false,
      reason: "invalid_signature",
      detail: "Firma criptográfica ECDSA P-256 inválida para manifest.json.",
    };
  }

  // 2. Parsear y validar estructura de manifest.json
  const manifestText = utf8DecodeStrict(manifestBytes);
  if (!manifestText) {
    return { ok: false, reason: "invalid_manifest", detail: "manifest.json no es UTF-8 válido." };
  }

  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestText);
  } catch {
    return { ok: false, reason: "invalid_manifest", detail: "manifest.json contiene JSON inválido." };
  }

  if (!parsedManifest || typeof parsedManifest !== "object" || Array.isArray(parsedManifest)) {
    return { ok: false, reason: "invalid_manifest", detail: "manifest.json debe ser un objeto JSON." };
  }

  const manifestEntries = Object.entries(parsedManifest);
  if (manifestEntries.length === 0) {
    return { ok: false, reason: "invalid_manifest", detail: "manifest.json no puede estar vacío." };
  }

  const manifestMap = Object.create(null) as Record<string, PkpassManifestEntry>;
  const manifestLookup = new Map<string, PkpassManifestEntry>();
  for (const [fileName, entryValue] of manifestEntries) {
    if (fileName === "manifest.json" || fileName === "signature" || !isSafeZipEntryName(fileName)) {
      return {
        ok: false,
        reason: "invalid_manifest",
        detail: `Entrada no permitida en manifest.json: '${fileName}'.`,
      };
    }
    if (!entryValue || typeof entryValue !== "object" || Array.isArray(entryValue)) {
      return {
        ok: false,
        reason: "invalid_manifest",
        detail: `Hashes inválidos en manifest.json para '${fileName}'.`,
      };
    }
    const sha1: unknown = Reflect.get(entryValue, "sha1");
    const sha256: unknown = Reflect.get(entryValue, "sha256");
    if (
      typeof sha1 !== "string" ||
      !SHA1_HEX_RE.test(sha1) ||
      typeof sha256 !== "string" ||
      !SHA256_HEX_RE.test(sha256)
    ) {
      return {
        ok: false,
        reason: "invalid_manifest",
        detail: `Digests SHA-1/SHA-256 malformados para '${fileName}'.`,
      };
    }
    const entry: PkpassManifestEntry = { sha1, sha256 };
    manifestLookup.set(fileName, entry);
    Object.defineProperty(manifestMap, fileName, {
      value: entry,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }

  // 3. Verificar correspondencia 1-a-1 entre archivos del ZIP y manifest.json (inmune a Object.prototype)
  for (const zipFileName of files.keys()) {
    if (zipFileName === "manifest.json" || zipFileName === "signature") continue;
    if (!manifestLookup.has(zipFileName) || !Object.hasOwn(manifestMap, zipFileName)) {
      return {
        ok: false,
        reason: "unlisted_file",
        detail: `Archivo no cubierto por manifest.json: '${zipFileName}'.`,
      };
    }
  }

  for (const [fileName, expected] of manifestLookup.entries()) {
    const fileBytes = files.get(fileName);
    if (!fileBytes) {
      return {
        ok: false,
        reason: "missing_manifest_file",
        detail: `Archivo listado en manifest.json ausente en el ZIP: '${fileName}'.`,
      };
    }
    const actual = await computeFileDigests(fileBytes);
    if (
      !timingSafeEqualAscii(actual.sha1, expected.sha1) ||
      !timingSafeEqualAscii(actual.sha256, expected.sha256)
    ) {
      return {
        ok: false,
        reason: "hash_mismatch",
        detail: `Digest SHA-1/SHA-256 alterado para '${fileName}'.`,
      };
    }
  }

  // 4. Validar pass.json
  const passText = utf8DecodeStrict(passJsonBytes);
  if (!passText) {
    return { ok: false, reason: "invalid_pass_json", detail: "pass.json no es UTF-8 válido." };
  }
  let parsedPass: unknown;
  try {
    parsedPass = JSON.parse(passText);
  } catch {
    return { ok: false, reason: "invalid_pass_json", detail: "pass.json contiene JSON malformado." };
  }
  if (!isValidPassJsonObject(parsedPass)) {
    return {
      ok: false,
      reason: "invalid_pass_json",
      detail: "pass.json no cumple el esquema Apple PassKit requerido.",
    };
  }

  return {
    ok: true,
    passJson: parsedPass,
    manifest: manifestMap,
    files,
    serialNumber: parsedPass.serialNumber,
    voided: parsedPass.voided === true,
  };
}
