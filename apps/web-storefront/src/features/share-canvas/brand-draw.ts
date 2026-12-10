/**
 * F1-008 — Primitivos vectoriales Brand v2.2.0 (`El Timbre`) y sanitización de seguridad
 * para generadores Canvas 2D client-side (`ticketShare` 1080×1080 y `storyShare` 1080×1920).
 *
 * REGLAS DE SEGURIDAD Y MARCA (RF-06, ADR-008, ADR-012):
 * - JAMÁS incluir `qrPayload`, `qrNonce` ni firmas `Ed25519` en imágenes compartibles.
 * - Solo metadatos públicos del evento + `orderCode` parcialmente enmascarado + patrón visual decorativo.
 * - Núcleo monocromo OLED (`#000000` / `#0D0D10`), Signal Green `#00C853` racionado (`<= 5%`),
 *   ambient glow `<= 24%`, isologo `100×64` 100% hueco (cero verde interior), cero `Math.random()`.
 */

import type { TicketPassStatus } from "@eventos/ui";

export type ShareFormat = "ticket" | "story";

export interface ShareTicketInput {
  readonly orderCode: string;
  readonly eventSlug: string;
  readonly eventTitle: string;
  readonly organizerName: string;
  readonly tierLabel: string;
  readonly holderName?: string | undefined;
  readonly venue: string;
  readonly city: string;
  readonly month: string;
  readonly day: string;
  readonly dateLabel: string;
  readonly seatLabel?: string | undefined;
  readonly status: TicketPassStatus;
  readonly stampSublabel?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly rpCode?: string | undefined;
}

export interface SafeShareMetadata {
  readonly maskedOrderCode: string;
  readonly eventSlug: string;
  readonly eventTitle: string;
  readonly organizerName: string;
  readonly tierLabel: string;
  readonly venue: string;
  readonly city: string;
  readonly month: string;
  readonly day: string;
  readonly dateLabel: string;
  readonly seatLabel: string;
  readonly status: TicketPassStatus;
  readonly stampSublabel: string | undefined;
  readonly accentColor: string;
  readonly shareUrlDisplay: string;
  readonly rpCode: string | undefined;
}

export interface CanvasRenderOptions {
  readonly canvas?: CanvasTargetLike | undefined;
}

export interface GeneratedShareImage {
  readonly format: ShareFormat;
  readonly width: number;
  readonly height: number;
  readonly blob: Blob;
  readonly mimeType: "image/png";
  readonly filename: string;
  readonly renderMs: number;
  readonly renderedTexts: readonly string[];
}

export interface CanvasGradientLike {
  addColorStop(offset: number, color: string): void;
}

export interface Canvas2DContextLike {
  fillStyle: string | CanvasGradientLike | CanvasPattern;
  strokeStyle: string | CanvasGradientLike | CanvasPattern;
  lineWidth: number;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  globalAlpha: number;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  scale(x: number, y: number): void;
  rotate(angle: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean): void;
  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  fill(path?: Path2D): void;
  stroke(path?: Path2D): void;
  setLineDash(segments: number[]): void;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  measureText(text: string): { readonly width: number };
  createRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
  ): CanvasGradientLike;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradientLike;
}

export interface CanvasTargetLike {
  width: number;
  height: number;
  getContext(contextId: "2d"): Canvas2DContextLike | null;
  toBlob?: (callback: (blob: Blob | null) => void, type?: string) => void;
  convertToBlob?: (options?: { type?: string }) => Promise<Blob>;
}

/** Paleta oficial OLED v2.2.0 (`docs/brand/tokens/brand-tokens.json`) */
export const BRAND_PALETTE = {
  oledBlack: "#000000",
  obsidian: "#070708",
  cardBg: "#0D0D10",
  surfaceLow: "#141418",
  surface: "#1B1B20",
  white: "#FFFFFF",
  chalkBone: "#F2F0EA",
  secondary: "#AEB6C7",
  muted: "#8D919C",
  signalGreen: "#00C853",
  signalGreenBg: "rgba(0, 200, 83, 0.14)",
  signalGreenBorder: "rgba(0, 200, 83, 0.36)",
  warning: "#FBBF24",
  warningBg: "rgba(251, 191, 36, 0.14)",
  danger: "#FF7B72",
  dangerBg: "rgba(255, 123, 114, 0.14)",
  transferred: "#38BDF8",
  transferredBg: "rgba(56, 189, 248, 0.14)",
  borderHairline: "rgba(255, 255, 255, 0.12)",
  borderSubtle: "rgba(255, 255, 255, 0.07)",
  borderStrong: "rgba(255, 255, 255, 0.22)",
} as const;

export const FONT_STACK_DISPLAY = '"Unbounded", "DM Sans", system-ui, -apple-system, sans-serif';
export const FONT_STACK_SANS = '"DM Sans", system-ui, -apple-system, sans-serif';
export const FONT_STACK_MONO = '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

// Trazo oficial inmutable El Timbre v2.2.0 (100x64 hueco, cero cuadro verde interior)
const BRAND_MARK_PATH_D =
  "M11.2 0 L47.7 0 L47.7 16.7 L41.43 16.7 A6.73 6.73 0 0 0 34.7 23.43 L34.7 40.57 A6.73 6.73 0 0 0 41.43 47.3 L47.7 47.3 L47.7 64 L11.2 64 A11.2 11.2 0 0 1 0 52.8 L0 43.2 A11.2 11.2 0 0 0 0 20.8 L0 11.2 A11.2 11.2 0 0 1 11.2 0 Z M52.3 0 L88.8 0 A11.2 11.2 0 0 1 100 11.2 L100 20.8 A11.2 11.2 0 0 0 100 43.2 L100 52.8 A11.2 11.2 0 0 1 88.8 64 L52.3 64 L52.3 47.3 L58.57 47.3 A6.73 6.73 0 0 0 65.3 40.57 L65.3 23.43 A6.73 6.73 0 0 0 58.57 16.7 L52.3 16.7 Z";

// Wordmark oficial dual-weight (Unbounded Bold "eventos" + Unbounded Regular "now")
const WORDMARK_TEXT_D =
  "M21.9 41.5L21.9 41.5Q16.07 41.5 11.51 39.37Q6.94 37.24 4.31 33.4Q1.68 29.57 1.68 24.47L1.68 24.47Q1.68 19.49 4.2 15.71Q6.72 11.93 11.12 9.8Q15.51 7.67 21.06 7.67L21.06 7.67Q26.82 7.67 30.88 10.16Q34.94 12.66 37.16 17.19Q39.37 21.73 39.37 27.89L39.37 27.89L10.92 27.89L10.92 21L32.93 21L29.18 23.41Q28.95 20.94 27.94 19.24Q26.94 17.53 25.28 16.63Q23.63 15.74 21.34 15.74L21.34 15.74Q18.82 15.74 17.02 16.74Q15.23 17.75 14.22 19.52Q13.22 21.28 13.22 23.63L13.22 23.63Q13.22 26.66 14.59 28.76Q15.96 30.86 18.62 31.98Q21.28 33.1 25.14 33.1L25.14 33.1Q28.67 33.1 32.17 32.17Q35.67 31.25 38.53 29.57L38.53 29.57L38.53 36.85Q35.22 39.09 31 40.29Q26.77 41.5 21.9 41.5 M51.24 8.62L62.16 35.17L58.24 35.11L69.33 8.62L81.54 8.62L66.58 40.6L53.54 40.6L38.58 8.62L51.24 8.62 M101.25 41.5L101.25 41.5Q95.42 41.5 90.86 39.37Q86.3 37.24 83.66 33.4Q81.03 29.57 81.03 24.47L81.03 24.47Q81.03 19.49 83.55 15.71Q86.07 11.93 90.47 9.8Q94.86 7.67 100.41 7.67L100.41 7.67Q106.18 7.67 110.24 10.16Q114.3 12.66 116.51 17.19Q118.72 21.73 118.72 27.89L118.72 27.89L90.27 27.89L90.27 21L112.28 21L108.53 23.41Q108.3 20.94 107.3 19.24Q106.29 17.53 104.64 16.63Q102.98 15.74 100.69 15.74L100.69 15.74Q98.17 15.74 96.38 16.74Q94.58 17.75 93.58 19.52Q92.57 21.28 92.57 23.63L92.57 23.63Q92.57 26.66 93.94 28.76Q95.31 30.86 97.97 31.98Q100.63 33.1 104.5 33.1L104.5 33.1Q108.02 33.1 111.52 32.17Q115.02 31.25 117.88 29.57L117.88 29.57L117.88 36.85Q114.58 39.09 110.35 40.29Q106.12 41.5 101.25 41.5 M122.64 19.66L120.51 8.62L131.99 8.62L134.06 21.39L134.06 40.6L122.64 40.6L122.64 19.66M145.82 7.67L145.82 7.67Q150.42 7.67 153.66 9.52Q156.91 11.37 158.62 14.73Q160.33 18.09 160.33 22.68L160.33 22.68L160.33 40.6L148.9 40.6L148.9 24.36Q148.9 20.78 147.08 18.87Q145.26 16.97 141.85 16.97L141.85 16.97Q139.5 16.97 137.73 17.98Q135.97 18.98 135.02 20.83Q134.06 22.68 134.06 25.2L134.06 25.2L130.54 23.35Q131.21 18.26 133.39 14.76Q135.58 11.26 138.77 9.46Q141.96 7.67 145.82 7.67 M168.34 17.08L161.84 17.08L161.84 12.1L168.34 9.46L173.26 0L179.76 0L179.76 8.62L193.2 8.62L193.2 17.08L179.76 17.08L179.76 26.49Q179.76 29.96 181.16 31.36Q182.56 32.76 186.26 32.76L186.26 32.76Q188.61 32.76 190.43 32.34Q192.25 31.92 193.76 31.25L193.76 31.25L193.76 39.87Q192.08 40.49 189.34 40.99Q186.59 41.5 183.68 41.5L183.68 41.5Q178.36 41.5 174.97 39.87Q171.58 38.25 169.96 35.2Q168.34 32.14 168.34 28.06L168.34 28.06L168.34 17.08 M215.1 41.5L215.1 41.5Q208.94 41.5 204.34 39.4Q199.75 37.3 197.18 33.46Q194.6 29.62 194.6 24.64L194.6 24.64Q194.6 19.54 197.18 15.74Q199.75 11.93 204.34 9.8Q208.94 7.67 215.1 7.67L215.1 7.67Q221.2 7.67 225.82 9.8Q230.44 11.93 233.02 15.74Q235.59 19.54 235.59 24.64L235.59 24.64Q235.59 29.62 233.02 33.46Q230.44 37.3 225.82 39.4Q221.2 41.5 215.1 41.5M215.1 33.04L215.1 33.04Q217.9 33.04 219.88 32.03Q221.87 31.02 222.94 29.12Q224 27.22 224 24.64L224 24.64Q224 21.95 222.94 20.08Q221.87 18.2 219.88 17.19Q217.9 16.18 215.1 16.18L215.1 16.18Q212.3 16.18 210.28 17.19Q208.26 18.2 207.2 20.08Q206.14 21.95 206.14 24.58L206.14 24.58Q206.14 27.22 207.2 29.12Q208.26 31.02 210.28 32.03Q212.3 33.04 215.1 33.04 M275.46 30.18L275.46 30.18Q275.46 33.88 273.22 36.4Q270.98 38.92 266.84 40.21Q262.7 41.5 256.87 41.5L256.87 41.5Q250.88 41.5 246.37 40.04Q241.86 38.58 239.34 35.95Q236.82 33.32 236.66 29.85L236.66 29.85L248.25 29.85Q248.64 31.14 249.79 32.06Q250.94 32.98 252.84 33.46Q254.74 33.94 257.38 33.94L257.38 33.94Q260.79 33.94 262.56 33.26Q264.32 32.59 264.32 31.25L264.32 31.25Q264.32 30.18 262.98 29.65Q261.63 29.12 258.38 28.84L258.38 28.84L252.73 28.39Q247.07 28 243.74 26.68Q240.41 25.37 238.95 23.27Q237.5 21.17 237.5 18.48L237.5 18.48Q237.5 14.84 239.76 12.46Q242.03 10.08 246.09 8.88Q250.15 7.67 255.58 7.67L255.58 7.67Q260.96 7.67 265.16 9.07Q269.36 10.47 271.88 12.96Q274.4 15.46 274.79 18.82L274.79 18.82L263.2 18.82Q262.92 17.75 261.97 16.88Q261.02 16.02 259.34 15.46Q257.66 14.9 255.02 14.9L255.02 14.9Q251.94 14.9 250.35 15.57Q248.75 16.24 248.75 17.47L248.75 17.47Q248.75 18.42 249.73 18.98Q250.71 19.54 253.4 19.77L253.4 19.77L260.85 20.33Q266.39 20.66 269.58 21.92Q272.78 23.18 274.12 25.26Q275.46 27.33 275.46 30.18 M305.08 19.26L303.17 8.9L310.45 8.9L312.36 20.33L312.36 40.6L305.08 40.6L305.08 19.26M324.96 8.12L324.96 8.12Q329.44 8.12 332.57 9.91Q335.71 11.7 337.36 15.04Q339.01 18.37 339.01 23.07L339.01 23.07L339.01 40.6L331.73 40.6L331.73 24.25Q331.73 19.26 329.41 16.72Q327.08 14.17 322.6 14.17L322.6 14.17Q319.52 14.17 317.2 15.54Q314.88 16.91 313.62 19.38Q312.36 21.84 312.36 25.14L312.36 25.14L309.78 23.74Q310.28 18.82 312.36 15.34Q314.43 11.87 317.68 10Q320.92 8.12 324.96 8.12 M362.98 41.38L362.98 41.38Q357.21 41.38 352.87 39.28Q348.53 37.18 346.1 33.43Q343.66 29.68 343.66 24.75L343.66 24.75Q343.66 19.77 346.1 16.04Q348.53 12.32 352.87 10.22Q357.21 8.12 362.98 8.12L362.98 8.12Q368.75 8.12 373.09 10.22Q377.43 12.32 379.86 16.04Q382.3 19.77 382.3 24.75L382.3 24.75Q382.3 29.68 379.86 33.43Q377.43 37.18 373.09 39.28Q368.75 41.38 362.98 41.38M362.98 35.67L362.98 35.67Q366.68 35.67 369.34 34.33Q372 32.98 373.45 30.55Q374.91 28.11 374.91 24.75L374.91 24.75Q374.91 21.39 373.45 18.96Q372 16.52 369.34 15.18Q366.68 13.83 362.98 13.83L362.98 13.83Q359.34 13.83 356.65 15.18Q353.96 16.52 352.51 18.96Q351.05 21.39 351.05 24.75L351.05 24.75Q351.05 28.11 352.51 30.55Q353.96 32.98 356.65 34.33Q359.34 35.67 362.98 35.67 M417.41 8.9L428.11 36.85L425.53 36.85L436.45 8.9L443.73 8.9L430.96 40.6L423.52 40.6L412.32 12.21L415.17 12.21L403.69 40.6L396.24 40.6L383.53 8.9L390.92 8.9L401.9 36.85L399.16 36.85L410.13 8.9L417.41 8.9";

const QR_TOKEN_RE = /\bv1\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{3,}\.\d+\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{12,}\b/g;
const HEX_COLOR_RE = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/;
const RP_CODE_RE = /^[a-z0-9_-]{3,32}$/;
const SLUG_SAFE_RE = /[^a-z0-9-]+/g;

function stripControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      out += " ";
    } else {
      out += raw[i]!;
    }
  }
  return out;
}

/** Limpia caracteres de control y elimina cualquier rastro de token QR Ed25519 `v1.*`. */
function scrubPublicText(raw: string, fallback = ""): string {
  const cleaned = stripControlChars(raw.replace(QR_TOKEN_RE, "")).replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Enmascara un código de orden para que sea seguro publicarlo en redes sociales
 * (ej. `"EV-2026-8419"` -> `"EV-••••-8419"`). Nunca expone el código íntegro ni nonces.
 */
export function maskOrderCode(rawOrderCode: string): string {
  const safe = scrubPublicText(rawOrderCode, "");
  if (safe.length === 0) return "EV-••••";
  const parts = safe.split("-").filter(Boolean);
  if (parts.length >= 3) {
    const first = parts[0]!.slice(0, 4).toUpperCase();
    const last = parts[parts.length - 1]!.slice(-4).toUpperCase();
    return `${first}-••••-${last}`;
  }
  if (safe.length <= 4) return "EV-••••";
  const prefix = safe.slice(0, 2).toUpperCase();
  const suffix = safe.slice(-4).toUpperCase();
  return `${prefix}••••${suffix}`;
}

/** Valida hex de acento ambiental y rechaza el color morado prohibido por ADR-012. */
export function sanitizeBrandAccentHex(rawColor: string | undefined): string {
  if (!rawColor) return BRAND_PALETTE.signalGreen;
  const match = HEX_COLOR_RE.exec(rawColor.trim());
  if (!match) return BRAND_PALETTE.signalGreen;
  const r = Number.parseInt(match[1]!, 16);
  const g = Number.parseInt(match[2]!, 16);
  const b = Number.parseInt(match[3]!, 16);
  // Bloquear morado corporativo de competidor (131, 125, 255) por ADR-012
  if (r === 0x83 && g === 0x7d && b === 0xff) {
    return BRAND_PALETTE.signalGreen;
  }
  return `#${match[1]!.toUpperCase()}${match[2]!.toUpperCase()}${match[3]!.toUpperCase()}`;
}

export function hexToRgba(hex: string, alpha: number): string {
  const safeHex = sanitizeBrandAccentHex(hex);
  const match = HEX_COLOR_RE.exec(safeHex);
  const r = match ? Number.parseInt(match[1]!, 16) : 0;
  const g = match ? Number.parseInt(match[2]!, 16) : 200;
  const b = match ? Number.parseInt(match[3]!, 16) : 83;
  // Limitar opacidad ambiental estrictamente a <= 0.24 (DESIGN.md §1.2)
  const clamped = Math.max(0, Math.min(0.24, alpha));
  return `rgba(${r}, ${g}, ${b}, ${clamped})`;
}

export function sanitizeShareFilename(format: ShareFormat, eventSlug: string): string {
  const safeSlug = eventSlug
    .trim()
    .toLowerCase()
    .replace(SLUG_SAFE_RE, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const suffix = safeSlug.length > 0 ? safeSlug : "evento";
  return `eventos-now-${format}-${suffix}.png`;
}

/**
 * Extrae EXCLUSIVAMENTE metadatos públicos seguros para renderizar en tarjetas compartibles.
 * Jamás lee ni propaga `qrPayload`, `qrNonce`, `shortCode` ni firmas `Ed25519`.
 */
export function extractSafeShareMetadata(input: ShareTicketInput): SafeShareMetadata {
  const safeSlug =
    input.eventSlug
      .trim()
      .toLowerCase()
      .replace(SLUG_SAFE_RE, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "evento";

  const cleanRp =
    typeof input.rpCode === "string" && RP_CODE_RE.test(input.rpCode.trim().toLowerCase())
      ? input.rpCode.trim().toLowerCase()
      : undefined;

  const shareUrlDisplay = cleanRp
    ? `eventos.now/e/${safeSlug}?rp=${cleanRp}`
    : `eventos.now/e/${safeSlug}`;

  const cleanVenue = scrubPublicText(input.venue, "Recinto confirmado");
  const cleanSeat = scrubPublicText(input.seatLabel ?? "", cleanVenue);

  return {
    maskedOrderCode: maskOrderCode(input.orderCode),
    eventSlug: safeSlug,
    eventTitle: scrubPublicText(input.eventTitle, "Evento en eventos.now"),
    organizerName: scrubPublicText(input.organizerName, "Organizador verificado"),
    tierLabel: scrubPublicText(input.tierLabel, "Acceso General"),
    venue: cleanVenue,
    city: scrubPublicText(input.city, "México"),
    month: scrubPublicText(input.month, "MX").toUpperCase().slice(0, 4),
    day: scrubPublicText(input.day, "01").slice(0, 2),
    dateLabel: scrubPublicText(input.dateLabel, "Fecha confirmada"),
    seatLabel: cleanSeat,
    status: input.status,
    stampSublabel: input.stampSublabel ? scrubPublicText(input.stampSublabel) : undefined,
    accentColor: sanitizeBrandAccentHex(input.accentColor),
    shareUrlDisplay,
    rpCode: cleanRp,
  };
}

/** Hash determinista FNV-1a de 32 bits (cero `Math.random()`) para patrón visual decorativo. */
function fnv1a32(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function drawRoundedRectPath(
  ctx: Canvas2DContextLike,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

/** Traza un talón `El Timbre` con esquinas redondeadas y muescas semicirculares opuestas. */
export function drawTicketStubPath(
  ctx: Canvas2DContextLike,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  notchY: number,
  notchRadius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  const nr = Math.max(8, Math.min(notchRadius, h / 6));
  const clampedNotchY = Math.max(y + r + nr + 8, Math.min(y + h - r - nr - 8, notchY));

  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  // Borde derecho hasta muesca semicircular entrante
  ctx.lineTo(x + w, clampedNotchY - nr);
  ctx.arc(x + w, clampedNotchY, nr, -Math.PI / 2, Math.PI / 2, true);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  // Borde inferior
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  // Borde izquierdo hasta muesca semicircular entrante
  ctx.lineTo(x, clampedNotchY + nr);
  ctx.arc(x, clampedNotchY, nr, Math.PI / 2, -Math.PI / 2, true);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

/**
 * Dibuja el lockup horizontal oficial `eventos.now` v2.2.0 (`579.73 × 80`):
 * isologo `100×64` 100% hueco + wordmark dual-weight + punto `.now` `#00C853` (`rx = 22%`).
 */
export function drawBrandHorizontalLockup(
  ctx: Canvas2DContextLike,
  x: number,
  y: number,
  heightPx: number,
): number {
  const scale = heightPx / 80;
  const totalWidth = 579.73 * scale;

  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  if (typeof Path2D === "function") {
    // 1. Isologo hueco 100×64 en tinta monocroma (JAMÁS punto verde en el centro)
    ctx.save();
    ctx.translate(6, 8);
    ctx.fillStyle = BRAND_PALETTE.chalkBone;
    ctx.fill(new Path2D(BRAND_MARK_PATH_D));
    ctx.restore();

    // 2. Wordmark oficial + punto cuadrado-redondeado .now en Signal Green #00C853
    ctx.save();
    ctx.translate(130, 15.42);
    ctx.fillStyle = BRAND_PALETTE.chalkBone;
    ctx.fill(new Path2D(WORDMARK_TEXT_D));

    ctx.fillStyle = BRAND_PALETTE.signalGreen;
    drawRoundedRectPath(ctx, 281.34, 27, 13.6, 13.6, 2.99);
    ctx.fill();
    ctx.restore();
  } else {
    // Fallback geométrico puro para entornos headless sin Path2D (Node unit tests)
    ctx.save();
    ctx.translate(6, 8);
    ctx.fillStyle = BRAND_PALETTE.chalkBone;
    drawRoundedRectPath(ctx, 0, 0, 47.7, 64, 11.2);
    ctx.fill();
    drawRoundedRectPath(ctx, 52.3, 0, 47.7, 64, 11.2);
    ctx.fill();
    ctx.fillStyle = BRAND_PALETTE.oledBlack;
    drawRoundedRectPath(ctx, 34.7, 16.7, 30.6, 30.6, 6.73);
    ctx.fill();
    ctx.restore();

    ctx.fillStyle = BRAND_PALETTE.chalkBone;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = `700 44px ${FONT_STACK_DISPLAY}`;
    ctx.fillText("eventos", 130, 42);
    ctx.fillStyle = BRAND_PALETTE.signalGreen;
    drawRoundedRectPath(ctx, 411.34, 42.42, 13.6, 13.6, 2.99);
    ctx.fill();
    ctx.fillStyle = BRAND_PALETTE.chalkBone;
    ctx.font = `400 44px ${FONT_STACK_DISPLAY}`;
    ctx.fillText("now", 435, 42);
  }

  ctx.restore();
  return totalWidth;
}

/**
 * Emblema geométrico decorativo NO escaneable (`El Timbre` rhythm bars):
 * Reemplaza al QR privado en imágenes compartibles para evitar clonación en redes sociales.
 */
export function drawDecorativeAccessMatrix(
  ctx: Canvas2DContextLike,
  x: number,
  y: number,
  size: number,
  seed: string,
): void {
  let state = fnv1a32(seed || "eventos-now-safe-share");
  const nextBits = (): number => {
    // Xorshift32 determinista (cero Math.random)
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };

  ctx.save();
  // Marco sutil monocromo
  ctx.fillStyle = BRAND_PALETTE.oledBlack;
  drawRoundedRectPath(ctx, x, y, size, size, 18);
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.borderHairline;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Rejilla decorativa de barras horizontales arquitectónicas (no es matriz QR ISO 18004)
  const pad = 16;
  const inner = size - pad * 2;
  const rows = 7;
  const rowGap = 6;
  const barH = Math.floor((inner - rowGap * (rows - 1)) / rows);

  for (let row = 0; row < rows; row += 1) {
    const ry = y + pad + row * (barH + rowGap);
    const bits = nextBits();
    let cursor = x + pad;
    const endX = x + size - pad;
    let segIdx = 0;

    while (cursor < endX - 10 && segIdx < 4) {
      const segW = 14 + (((bits >>> (segIdx * 6)) & 0x1f) % 34);
      const drawW = Math.min(segW, endX - cursor);
      if (drawW >= 10) {
        const isSignal = row === 3 && segIdx === 1;
        ctx.fillStyle = isSignal
          ? BRAND_PALETTE.signalGreen
          : segIdx % 2 === 0
            ? "rgba(242, 240, 234, 0.78)"
            : "rgba(174, 182, 199, 0.34)";
        drawRoundedRectPath(ctx, cursor, ry, drawW, barH, barH / 2);
        ctx.fill();
      }
      cursor += drawW + 8;
      segIdx += 1;
    }
  }

  ctx.restore();
}

const STAMP_STYLE: Readonly<
  Record<
    Exclude<TicketPassStatus, "valid">,
    { readonly title: string; readonly defaultSub: string; readonly fg: string; readonly bg: string }
  >
> = {
  scanned: {
    title: "ESCANEADO",
    defaultSub: "VALIDADO EN PUERTA",
    fg: BRAND_PALETTE.signalGreen,
    bg: BRAND_PALETTE.signalGreenBg,
  },
  courtesy: {
    title: "CORTESÍA",
    defaultSub: "INVITADO VIP",
    fg: BRAND_PALETTE.warning,
    bg: BRAND_PALETTE.warningBg,
  },
  "vip-table": {
    title: "MESA VIP",
    defaultSub: "ACCESO RESERVADO",
    fg: BRAND_PALETTE.chalkBone,
    bg: "rgba(255, 255, 255, 0.08)",
  },
  transferred: {
    title: "TRANSFERIDO",
    defaultSub: "NUEVO TITULAR",
    fg: BRAND_PALETTE.transferred,
    bg: BRAND_PALETTE.transferredBg,
  },
  revoked: {
    title: "REVOCADO",
    defaultSub: "ACCESO ANULADO",
    fg: BRAND_PALETTE.danger,
    bg: BRAND_PALETTE.dangerBg,
  },
};

export function drawStatusStamp(
  ctx: Canvas2DContextLike,
  status: TicketPassStatus,
  sublabel: string | undefined,
  centerX: number,
  centerY: number,
  renderedTexts: string[],
): void {
  if (status === "valid") return;
  const meta = STAMP_STYLE[status];
  const resolvedSub = (sublabel ?? meta.defaultSub).toUpperCase().slice(0, 22);

  renderedTexts.push(meta.title, resolvedSub);

  ctx.save();
  ctx.translate(centerX, centerY);
  ctx.rotate((-9 * Math.PI) / 180);

  const boxW = 216;
  const boxH = 74;
  ctx.fillStyle = meta.bg;
  drawRoundedRectPath(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 14);
  ctx.fill();

  ctx.strokeStyle = meta.fg;
  ctx.lineWidth = 2.5;
  ctx.setLineDash([7, 5]);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = meta.fg;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 20px ${FONT_STACK_DISPLAY}`;
  ctx.fillText(meta.title, 0, -11, boxW - 20);
  ctx.font = `600 13px ${FONT_STACK_MONO}`;
  ctx.fillText(resolvedSub, 0, 15, boxW - 20);

  ctx.restore();
}

/** Envuelve texto respetando ancho máximo y límite de líneas con elipsis limpia (`break-ui`). */
export function wrapCanvasText(
  ctx: Canvas2DContextLike,
  text: string,
  maxWidth: number,
  maxLines: number,
): readonly string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || maxLines <= 0) return [];

  const truncateToFit = (value: string): string => {
    if (ctx.measureText(value).width <= maxWidth) return value;
    let end = value.length;
    while (end > 1 && ctx.measureText(`${value.slice(0, end)}…`).width > maxWidth) {
      end -= 1;
    }
    return `${value.slice(0, Math.max(1, end))}…`;
  };

  const lines: string[] = [];
  let current = "";

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const candidate = current.length === 0 ? word : `${current} ${word}`;

    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
      continue;
    }

    if (current.length === 0) {
      // Palabra individual más ancha que maxWidth -> corte seguro
      lines.push(truncateToFit(word));
      if (lines.length === maxLines) return lines;
    } else {
      if (lines.length + 1 === maxLines) {
        const remaining = [current, ...words.slice(i)].join(" ");
        lines.push(truncateToFit(remaining));
        return lines;
      }
      lines.push(current);
      current = word;
    }
  }

  if (current.length > 0 && lines.length < maxLines) {
    lines.push(truncateToFit(current));
  }

  return lines;
}

export function createCanvasTarget(
  width: number,
  height: number,
  provided?: CanvasTargetLike,
): { readonly canvas: CanvasTargetLike; readonly ctx: Canvas2DContextLike } {
  let canvas: CanvasTargetLike;
  if (provided) {
    canvas = provided;
  } else if (typeof document !== "undefined") {
    const el = document.createElement("canvas");
    canvas = el;
  } else if (typeof OffscreenCanvas !== "undefined") {
    canvas = new OffscreenCanvas(width, height);
  } else {
    throw new Error("Canvas 2D no disponible en este entorno.");
  }

  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("No se pudo inicializar el contexto Canvas 2D.");
  }

  return { canvas, ctx };
}

export async function exportCanvasToPngBlob(canvas: CanvasTargetLike): Promise<Blob> {
  if (typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob?.((result) => resolve(result), "image/png");
    });
    if (blob) return blob;
  }

  if (typeof canvas.convertToBlob === "function") {
    return canvas.convertToBlob({ type: "image/png" });
  }

  throw new Error("No se pudo exportar el lienzo Canvas 2D a PNG.");
}

/** Valida magic bytes PNG (`89 50 4E 47 0D 0A 1A 0A`) y lee dimensiones exactas del chunk IHDR. */
export function parsePngHeader(bytes: Uint8Array): {
  readonly isPng: boolean;
  readonly width: number;
  readonly height: number;
} {
  if (bytes.length < 24) {
    return { isPng: false, width: 0, height: 0 };
  }
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i += 1) {
    if (bytes[i] !== sig[i]) {
      return { isPng: false, width: 0, height: 0 };
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return { isPng: true, width, height };
}
