/**
 * F1-008 (🟡 Tier Amarillo) — OG Cards Dinámicas `1200×630` en Edge (`apps/api-core`).
 * Rutas:
 * - `GET /api/v1/og/event/:slug`
 * - `GET /api/v1/og/org/:slug`
 *
 * Garantías (RF-06, ADR-008, ADR-012):
 * - Cero dependencias nativas pesadas: genera SVG vectorial puro `1200×630` en `< 1ms`.
 * - Estética oficial Brand v2.2.0 `El Timbre` (OLED `#000000` / `#0D0D10`, isologo `100×64` hueco,
 *   punto `.now` `#00C853`, brillo ambiental `<= 24%`, ZERO morado prohibido, ZERO `.corner-cut`).
 * - Escape XML estricto (`&`, `<`, `>`, `"`, `'`, stripping de control chars) en TODOS los campos.
 * - Cabeceras CDN + seguridad: `Content-Type: image/svg+xml; charset=utf-8`, `Cache-Control`,
 *   `Cache-Tag: og:event:{slug}` / `og:org:{slug}`, `X-Content-Type-Options: nosniff`,
 *   `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`,
 *   `Cross-Origin-Resource-Policy: cross-origin`.
 * - Slugs inexistentes o perfiles de comprador devuelven `404 OG_NOT_FOUND` (nunca tarjetas basura).
 */

import {
  RESERVED_SLUGS,
  cents,
  formatMxnCents,
  generateUuidV7,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import { queryCatalog } from "./catalog";
import { createRpsStore, type RpsStore } from "./rps";

export const OG_CARD_WIDTH = 1200;
export const OG_CARD_HEIGHT = 630;
export const OG_CACHE_CONTROL =
  "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800";
export const OG_CSP_HEADER =
  "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const OG_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX_COLOR_RE = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/;

// Trazo oficial inmutable El Timbre v2.2.0 (100x64 hueco, cero punto verde interno)
const BRAND_MARK_PATH_D =
  "M11.2 0 L47.7 0 L47.7 16.7 L41.43 16.7 A6.73 6.73 0 0 0 34.7 23.43 L34.7 40.57 A6.73 6.73 0 0 0 41.43 47.3 L47.7 47.3 L47.7 64 L11.2 64 A11.2 11.2 0 0 1 0 52.8 L0 43.2 A11.2 11.2 0 0 0 0 20.8 L0 11.2 A11.2 11.2 0 0 1 11.2 0 Z M52.3 0 L88.8 0 A11.2 11.2 0 0 1 100 11.2 L100 20.8 A11.2 11.2 0 0 0 100 43.2 L100 52.8 A11.2 11.2 0 0 1 88.8 64 L52.3 64 L52.3 47.3 L58.57 47.3 A6.73 6.73 0 0 0 65.3 40.57 L65.3 23.43 A6.73 6.73 0 0 0 58.57 16.7 L52.3 16.7 Z";

// Wordmark oficial dual-weight (Unbounded Bold "eventos" + Unbounded Regular "now")
const WORDMARK_TEXT_D =
  "M21.9 41.5L21.9 41.5Q16.07 41.5 11.51 39.37Q6.94 37.24 4.31 33.4Q1.68 29.57 1.68 24.47L1.68 24.47Q1.68 19.49 4.2 15.71Q6.72 11.93 11.12 9.8Q15.51 7.67 21.06 7.67L21.06 7.67Q26.82 7.67 30.88 10.16Q34.94 12.66 37.16 17.19Q39.37 21.73 39.37 27.89L39.37 27.89L10.92 27.89L10.92 21L32.93 21L29.18 23.41Q28.95 20.94 27.94 19.24Q26.94 17.53 25.28 16.63Q23.63 15.74 21.34 15.74L21.34 15.74Q18.82 15.74 17.02 16.74Q15.23 17.75 14.22 19.52Q13.22 21.28 13.22 23.63L13.22 23.63Q13.22 26.66 14.59 28.76Q15.96 30.86 18.62 31.98Q21.28 33.1 25.14 33.1L25.14 33.1Q28.67 33.1 32.17 32.17Q35.67 31.25 38.53 29.57L38.53 29.57L38.53 36.85Q35.22 39.09 31 40.29Q26.77 41.5 21.9 41.5 M51.24 8.62L62.16 35.17L58.24 35.11L69.33 8.62L81.54 8.62L66.58 40.6L53.54 40.6L38.58 8.62L51.24 8.62 M101.25 41.5L101.25 41.5Q95.42 41.5 90.86 39.37Q86.3 37.24 83.66 33.4Q81.03 29.57 81.03 24.47L81.03 24.47Q81.03 19.49 83.55 15.71Q86.07 11.93 90.47 9.8Q94.86 7.67 100.41 7.67L100.41 7.67Q106.18 7.67 110.24 10.16Q114.3 12.66 116.51 17.19Q118.72 21.73 118.72 27.89L118.72 27.89L90.27 27.89L90.27 21L112.28 21L108.53 23.41Q108.3 20.94 107.3 19.24Q106.29 17.53 104.64 16.63Q102.98 15.74 100.69 15.74L100.69 15.74Q98.17 15.74 96.38 16.74Q94.58 17.75 93.58 19.52Q92.57 21.28 92.57 23.63L92.57 23.63Q92.57 26.66 93.94 28.76Q95.31 30.86 97.97 31.98Q100.63 33.1 104.5 33.1L104.5 33.1Q108.02 33.1 111.52 32.17Q115.02 31.25 117.88 29.57L117.88 29.57L117.88 36.85Q114.58 39.09 110.35 40.29Q106.12 41.5 101.25 41.5 M122.64 19.66L120.51 8.62L131.99 8.62L134.06 21.39L134.06 40.6L122.64 40.6L122.64 19.66M145.82 7.67L145.82 7.67Q150.42 7.67 153.66 9.52Q156.91 11.37 158.62 14.73Q160.33 18.09 160.33 22.68L160.33 22.68L160.33 40.6L148.9 40.6L148.9 24.36Q148.9 20.78 147.08 18.87Q145.26 16.97 141.85 16.97L141.85 16.97Q139.5 16.97 137.73 17.98Q135.97 18.98 135.02 20.83Q134.06 22.68 134.06 25.2L134.06 25.2L130.54 23.35Q131.21 18.26 133.39 14.76Q135.58 11.26 138.77 9.46Q141.96 7.67 145.82 7.67 M168.34 17.08L161.84 17.08L161.84 12.1L168.34 9.46L173.26 0L179.76 0L179.76 8.62L193.2 8.62L193.2 17.08L179.76 17.08L179.76 26.49Q179.76 29.96 181.16 31.36Q182.56 32.76 186.26 32.76L186.26 32.76Q188.61 32.76 190.43 32.34Q192.25 31.92 193.76 31.25L193.76 31.25L193.76 39.87Q192.08 40.49 189.34 40.99Q186.59 41.5 183.68 41.5L183.68 41.5Q178.36 41.5 174.97 39.87Q171.58 38.25 169.96 35.2Q168.34 32.14 168.34 28.06L168.34 28.06L168.34 17.08 M215.1 41.5L215.1 41.5Q208.94 41.5 204.34 39.4Q199.75 37.3 197.18 33.46Q194.6 29.62 194.6 24.64L194.6 24.64Q194.6 19.54 197.18 15.74Q199.75 11.93 204.34 9.8Q208.94 7.67 215.1 7.67L215.1 7.67Q221.2 7.67 225.82 9.8Q230.44 11.93 233.02 15.74Q235.59 19.54 235.59 24.64L235.59 24.64Q235.59 29.62 233.02 33.46Q230.44 37.3 225.82 39.4Q221.2 41.5 215.1 41.5M215.1 33.04L215.1 33.04Q217.9 33.04 219.88 32.03Q221.87 31.02 222.94 29.12Q224 27.22 224 24.64L224 24.64Q224 21.95 222.94 20.08Q221.87 18.2 219.88 17.19Q217.9 16.18 215.1 16.18L215.1 16.18Q212.3 16.18 210.28 17.19Q208.26 18.2 207.2 20.08Q206.14 21.95 206.14 24.58L206.14 24.58Q206.14 27.22 207.2 29.12Q208.26 31.02 210.28 32.03Q212.3 33.04 215.1 33.04 M275.46 30.18L275.46 30.18Q275.46 33.88 273.22 36.4Q270.98 38.92 266.84 40.21Q262.7 41.5 256.87 41.5L256.87 41.5Q250.88 41.5 246.37 40.04Q241.86 38.58 239.34 35.95Q236.82 33.32 236.66 29.85L236.66 29.85L248.25 29.85Q248.64 31.14 249.79 32.06Q250.94 32.98 252.84 33.46Q254.74 33.94 257.38 33.94L257.38 33.94Q260.79 33.94 262.56 33.26Q264.32 32.59 264.32 31.25L264.32 31.25Q264.32 30.18 262.98 29.65Q261.63 29.12 258.38 28.84L258.38 28.84L252.73 28.39Q247.07 28 243.74 26.68Q240.41 25.37 238.95 23.27Q237.5 21.17 237.5 18.48L237.5 18.48Q237.5 14.84 239.76 12.46Q242.03 10.08 246.09 8.88Q250.15 7.67 255.58 7.67L255.58 7.67Q260.96 7.67 265.16 9.07Q269.36 10.47 271.88 12.96Q274.4 15.46 274.79 18.82L274.79 18.82L263.2 18.82Q262.92 17.75 261.97 16.88Q261.02 16.02 259.34 15.46Q257.66 14.9 255.02 14.9L255.02 14.9Q251.94 14.9 250.35 15.57Q248.75 16.24 248.75 17.47L248.75 17.47Q248.75 18.42 249.73 18.98Q250.71 19.54 253.4 19.77L253.4 19.77L260.85 20.33Q266.39 20.66 269.58 21.92Q272.78 23.18 274.12 25.26Q275.46 27.33 275.46 30.18 M305.08 19.26L303.17 8.9L310.45 8.9L312.36 20.33L312.36 40.6L305.08 40.6L305.08 19.26M324.96 8.12L324.96 8.12Q329.44 8.12 332.57 9.91Q335.71 11.7 337.36 15.04Q339.01 18.37 339.01 23.07L339.01 23.07L339.01 40.6L331.73 40.6L331.73 24.25Q331.73 19.26 329.41 16.72Q327.08 14.17 322.6 14.17L322.6 14.17Q319.52 14.17 317.2 15.54Q314.88 16.91 313.62 19.38Q312.36 21.84 312.36 25.14L312.36 25.14L309.78 23.74Q310.28 18.82 312.36 15.34Q314.43 11.87 317.68 10Q320.92 8.12 324.96 8.12 M362.98 41.38L362.98 41.38Q357.21 41.38 352.87 39.28Q348.53 37.18 346.1 33.43Q343.66 29.68 343.66 24.75L343.66 24.75Q343.66 19.77 346.1 16.04Q348.53 12.32 352.87 10.22Q357.21 8.12 362.98 8.12L362.98 8.12Q368.75 8.12 373.09 10.22Q377.43 12.32 379.86 16.04Q382.3 19.77 382.3 24.75L382.3 24.75Q382.3 29.68 379.86 33.43Q377.43 37.18 373.09 39.28Q368.75 41.38 362.98 41.38M362.98 35.67L362.98 35.67Q366.68 35.67 369.34 34.33Q372 32.98 373.45 30.55Q374.91 28.11 374.91 24.75L374.91 24.75Q374.91 21.39 373.45 18.96Q372 16.52 369.34 15.18Q366.68 13.83 362.98 13.83L362.98 13.83Q359.34 13.83 356.65 15.18Q353.96 16.52 352.51 18.96Q351.05 21.39 351.05 24.75L351.05 24.75Q351.05 28.11 352.51 30.55Q353.96 32.98 356.65 34.33Q359.34 35.67 362.98 35.67 M417.41 8.9L428.11 36.85L425.53 36.85L436.45 8.9L443.73 8.9L430.96 40.6L423.52 40.6L412.32 12.21L415.17 12.21L403.69 40.6L396.24 40.6L383.53 8.9L390.92 8.9L401.9 36.85L399.16 36.85L410.13 8.9L417.41 8.9";

const SHORT_MONTHS_ES: Readonly<Record<string, string>> = {
  "01": "ENE",
  "02": "FEB",
  "03": "MAR",
  "04": "ABR",
  "05": "MAY",
  "06": "JUN",
  "07": "JUL",
  "08": "AGO",
  "09": "SEP",
  "10": "OCT",
  "11": "NOV",
  "12": "DIC",
};

export interface OgEventRecord {
  readonly slug: string;
  readonly title: string;
  readonly startsAt: string;
  readonly dateLabel: string;
  readonly venueName: string;
  readonly cityLabel: string;
  readonly categoryLabel: string;
  readonly organizerName: string;
  readonly organizerTrustTier: 1 | 2 | 3;
  readonly minPriceCents: number;
  readonly status: "published" | "sold_out" | "past";
  readonly statusLabel?: string | undefined;
  readonly accentColor?: string | undefined;
}

export interface OgOrgRecord {
  readonly slug: string;
  readonly name: string;
  readonly city: string;
  readonly bio: string;
  readonly trustTier: 1 | 2 | 3;
  readonly upcomingEventsCount: number;
  readonly pastEventsCount: number;
}

export interface OgDataProvider {
  getEventBySlug(slug: string): OgEventRecord | null;
  getOrgBySlug(slug: string): OgOrgRecord | null;
}

interface OgRoutesOptions {
  readonly dataProvider?: OgDataProvider | undefined;
  readonly rpsStore?: RpsStore | undefined;
}

type OgAppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

/**
 * Escape XML estricto anti-XSS para contenido de texto y atributos SVG.
 * Elimina caracteres de control ASCII (< 0x20 y 0x7F) y escapa `& < > " '`.
 */
export function escapeXmlStrict(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      out += " ";
      continue;
    }
    const ch = raw[i]!;
    switch (ch) {
      case "&":
        out += "&amp;";
        break;
      case "<":
        out += "&lt;";
        break;
      case ">":
        out += "&gt;";
        break;
      case '"':
        out += "&quot;";
        break;
      case "'":
        out += "&#39;";
        break;
      default:
        out += ch;
        break;
    }
  }
  return out;
}

function normalizeAndValidateSlug(rawSlug: string): string | null {
  const normalized = rawSlug.trim().toLowerCase();
  if (normalized.length < 2 || normalized.length > 96 || !OG_SLUG_RE.test(normalized)) {
    return null;
  }
  return normalized;
}

function sanitizeAccentHex(rawColor: string | undefined): string {
  if (!rawColor) return "#00C853";
  const match = HEX_COLOR_RE.exec(rawColor.trim());
  if (!match) return "#00C853";
  const r = Number.parseInt(match[1]!, 16);
  const g = Number.parseInt(match[2]!, 16);
  const b = Number.parseInt(match[3]!, 16);
  // Rechazar color morado prohibido de competidor (131, 125, 255) por ADR-012
  if (r === 0x83 && g === 0x7d && b === 0xff) {
    return "#00C853";
  }
  return `#${match[1]!.toUpperCase()}${match[2]!.toUpperCase()}${match[3]!.toUpperCase()}`;
}

function wrapTextByChars(raw: string, maxCharsPerLine: number, maxLines: number): readonly string[] {
  const words = raw.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || maxLines <= 0) return [];

  const truncate = (value: string): string =>
    value.length <= maxCharsPerLine ? value : `${value.slice(0, Math.max(1, maxCharsPerLine - 1))}…`;

  const lines: string[] = [];
  let current = "";

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const candidate = current.length === 0 ? word : `${current} ${word}`;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
      continue;
    }
    if (current.length === 0) {
      lines.push(truncate(word));
      if (lines.length === maxLines) return lines;
    } else {
      if (lines.length + 1 === maxLines) {
        lines.push(truncate([current, ...words.slice(i)].join(" ")));
        return lines;
      }
      lines.push(current);
      current = word;
    }
  }

  if (current.length > 0 && lines.length < maxLines) {
    lines.push(truncate(current));
  }
  return lines;
}

function extractMonthDay(isoDate: string): { readonly month: string; readonly day: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!match) return { month: "MX", day: "01" };
  return {
    month: SHORT_MONTHS_ES[match[2]!] ?? "MX",
    day: String(Number.parseInt(match[3]!, 10)).padStart(2, "0"),
  };
}

function buildBrandLockupSvg(x: number, y: number, scale: number): string {
  return [
    `<g transform="translate(${x} ${y}) scale(${scale})">`,
    `<g transform="translate(6 8)"><path d="${BRAND_MARK_PATH_D}" fill="#F2F0EA"/></g>`,
    `<g transform="translate(130 15.42)">`,
    `<path d="${WORDMARK_TEXT_D}" fill="#F2F0EA"/>`,
    `<rect x="281.34" y="27" width="13.6" height="13.6" rx="2.99" fill="#00C853"/>`,
    `</g>`,
    `</g>`,
  ].join("");
}

export function renderEventOgSvg(event: OgEventRecord): string {
  const accent = sanitizeAccentHex(event.accentColor);
  const { month, day } = extractMonthDay(event.startsAt);
  const safePrice = Number.isFinite(event.minPriceCents)
    ? Math.max(0, Math.trunc(event.minPriceCents))
    : 0;
  const priceLabel = formatMxnCents(cents(safePrice));
  const isPast = event.status === "past";
  const pillLabel = isPast
    ? "EVENTO FINALIZADO"
    : (event.statusLabel ?? "BOLETOS DISPONIBLES").toUpperCase().slice(0, 22);

  const titleLines = wrapTextByChars(event.title, 24, 3);
  const venueLine = wrapTextByChars(`${event.venueName} · ${event.cityLabel}`, 44, 1)[0] ?? "";
  const orgLine = wrapTextByChars(`Presentado por ${event.organizerName}`, 44, 1)[0] ?? "";
  const dateShort = wrapTextByChars(event.dateLabel, 24, 1)[0] ?? event.dateLabel;
  const catBadge = event.categoryLabel.toUpperCase().slice(0, 18);

  const titleMarkup = titleLines
    .map(
      (line, idx) =>
        `<text x="92" y="${238 + idx * 60}" fill="#FFFFFF" font-family="Unbounded, DM Sans, system-ui, sans-serif" font-size="48" font-weight="700" letter-spacing="-1">${escapeXmlStrict(line)}</text>`,
    )
    .join("");

  const ariaLabel = `${event.title} — ${event.dateLabel} en ${event.venueName}, ${event.cityLabel}. Desde ${priceLabel} en eventos.now`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_CARD_WIDTH}" height="${OG_CARD_HEIGHT}" viewBox="0 0 ${OG_CARD_WIDTH} ${OG_CARD_HEIGHT}" role="img" aria-label="${escapeXmlStrict(ariaLabel)}">`,
    `<title>${escapeXmlStrict(event.title)} | eventos.now</title>`,
    `<desc>${escapeXmlStrict(ariaLabel)}</desc>`,
    `<defs>`,
    `<radialGradient id="ev-ambient" cx="18%" cy="16%" r="68%">`,
    `<stop offset="0%" stop-color="${accent}" stop-opacity="0.20"/>`,
    `<stop offset="55%" stop-color="${accent}" stop-opacity="0.06"/>`,
    `<stop offset="100%" stop-color="#000000" stop-opacity="0"/>`,
    `</radialGradient>`,
    `</defs>`,
    `<rect width="1200" height="630" fill="#000000"/>`,
    `<rect width="1200" height="630" fill="url(#ev-ambient)"/>`,
    // Tarjeta principal OLED El Timbre
    `<rect x="44" y="40" width="1112" height="550" rx="32" fill="#0D0D10" stroke="rgba(255,255,255,0.12)" stroke-width="1.5"/>`,
    // Lockup oficial eventos.now v2.2.0
    buildBrandLockupSvg(88, 76, 0.56),
    // Píldoras de estado y categoría
    `<rect x="774" y="78" width="142" height="38" rx="19" fill="#17171A" stroke="rgba(255,255,255,0.14)" stroke-width="1"/>`,
    `<text x="845" y="102" text-anchor="middle" fill="#AEB6C7" font-family="Geist Mono, ui-monospace, monospace" font-size="13" font-weight="600">${escapeXmlStrict(catBadge)}</text>`,
    `<rect x="928" y="78" width="184" height="38" rx="19" fill="#141418" stroke="${isPast ? "rgba(255,255,255,0.16)" : "rgba(0,200,83,0.40)"}" stroke-width="1.2"/>`,
    `<rect x="944" y="92" width="10" height="10" rx="2.2" fill="${isPast ? "#8D919C" : "#00C853"}"/>`,
    `<text x="964" y="102" fill="#F2F0EA" font-family="Geist Mono, ui-monospace, monospace" font-size="12" font-weight="700">${escapeXmlStrict(pillLabel)}</text>`,
    // Separador sutil superior
    `<line x1="92" y1="146" x2="1108" y2="146" stroke="rgba(255,255,255,0.09)" stroke-width="1"/>`,
    // Titular + Venue + Organizador (columna izquierda)
    titleMarkup,
    `<text x="92" y="438" fill="#F2F0EA" font-family="DM Sans, system-ui, sans-serif" font-size="24" font-weight="600">${escapeXmlStrict(venueLine)}</text>`,
    `<text x="92" y="476" fill="#AEB6C7" font-family="DM Sans, system-ui, sans-serif" font-size="20" font-weight="500">${escapeXmlStrict(orgLine)}</text>`,
    // Talón derecho: Fecha + Precio MXN transparente
    `<path d="M846 176 H1084 A24 24 0 0 1 1108 200 V316 A16 16 0 0 0 1108 348 V464 A24 24 0 0 1 1084 488 H846 A24 24 0 0 1 822 464 V348 A16 16 0 0 0 822 316 V200 A24 24 0 0 1 846 176 Z" fill="#141418" stroke="rgba(255,255,255,0.14)" stroke-width="1.5"/>`,
    `<text x="965" y="220" text-anchor="middle" fill="#00C853" font-family="Geist Mono, ui-monospace, monospace" font-size="18" font-weight="700">${escapeXmlStrict(month)}</text>`,
    `<text x="965" y="274" text-anchor="middle" fill="#FFFFFF" font-family="Unbounded, DM Sans, system-ui, sans-serif" font-size="52" font-weight="700">${escapeXmlStrict(day)}</text>`,
    `<text x="965" y="306" text-anchor="middle" fill="#AEB6C7" font-family="DM Sans, system-ui, sans-serif" font-size="15" font-weight="500">${escapeXmlStrict(dateShort)}</text>`,
    `<line x1="846" y1="332" x2="1084" y2="332" stroke="rgba(255,255,255,0.18)" stroke-width="1.5" stroke-dasharray="7 7"/>`,
    `<text x="965" y="370" text-anchor="middle" fill="#8D919C" font-family="Geist Mono, ui-monospace, monospace" font-size="13" font-weight="600">DESDE</text>`,
    `<text x="965" y="414" text-anchor="middle" fill="#FFFFFF" font-family="Geist Mono, ui-monospace, monospace" font-size="26" font-weight="700">${escapeXmlStrict(priceLabel)}</text>`,
    `<text x="965" y="454" text-anchor="middle" fill="#00C853" font-family="Geist Mono, ui-monospace, monospace" font-size="13" font-weight="600">IVA 16% explícito · SPEI</text>`,
    // Pie de página
    `<line x1="92" y1="522" x2="1108" y2="522" stroke="rgba(255,255,255,0.09)" stroke-width="1"/>`,
    `<text x="92" y="560" fill="#AEB6C7" font-family="Geist Mono, ui-monospace, monospace" font-size="17" font-weight="500">${escapeXmlStrict(`eventos.now/e/${event.slug}`)}</text>`,
    `<text x="1108" y="560" text-anchor="end" fill="#8D919C" font-family="DM Sans, system-ui, sans-serif" font-size="16" font-weight="500">Cobro directo · QR Ed25519 offline</text>`,
    `</svg>`,
  ].join("");
}

export function renderOrgOgSvg(org: OgOrgRecord): string {
  const verified = org.trustTier >= 2;
  const tierBadge = `TIER ${org.trustTier} · ${verified ? "VERIFICADO" : "ACTIVO"}`;
  const nameLines = wrapTextByChars(org.name, 22, 2);
  const bioLines = wrapTextByChars(org.bio, 52, 3);
  const showsLabel =
    org.upcomingEventsCount === 1
      ? "1 show próximo"
      : `${org.upcomingEventsCount} shows próximos`;
  const pastLabel =
    org.pastEventsCount === 1 ? "1 edición anterior" : `${org.pastEventsCount} ediciones anteriores`;

  const nameMarkup = nameLines
    .map(
      (line, idx) =>
        `<text x="92" y="${246 + idx * 64}" fill="#FFFFFF" font-family="Unbounded, DM Sans, system-ui, sans-serif" font-size="52" font-weight="700" letter-spacing="-1">${escapeXmlStrict(line)}</text>`,
    )
    .join("");

  const bioStartY = nameLines.length > 1 ? 364 : 316;
  const bioMarkup = bioLines
    .map(
      (line, idx) =>
        `<text x="92" y="${bioStartY + idx * 34}" fill="#AEB6C7" font-family="DM Sans, system-ui, sans-serif" font-size="22" font-weight="400">${escapeXmlStrict(line)}</text>`,
    )
    .join("");

  const ariaLabel = `${org.name} (${org.city}) — Organizador ${tierBadge} en eventos.now con ${showsLabel}`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_CARD_WIDTH}" height="${OG_CARD_HEIGHT}" viewBox="0 0 ${OG_CARD_WIDTH} ${OG_CARD_HEIGHT}" role="img" aria-label="${escapeXmlStrict(ariaLabel)}">`,
    `<title>${escapeXmlStrict(org.name)} | eventos.now</title>`,
    `<desc>${escapeXmlStrict(ariaLabel)}</desc>`,
    `<defs>`,
    `<radialGradient id="ev-org-ambient" cx="84%" cy="18%" r="65%">`,
    `<stop offset="0%" stop-color="#00C853" stop-opacity="0.14"/>`,
    `<stop offset="60%" stop-color="#00C853" stop-opacity="0.03"/>`,
    `<stop offset="100%" stop-color="#000000" stop-opacity="0"/>`,
    `</radialGradient>`,
    `</defs>`,
    `<rect width="1200" height="630" fill="#000000"/>`,
    `<rect width="1200" height="630" fill="url(#ev-org-ambient)"/>`,
    `<rect x="44" y="40" width="1112" height="550" rx="32" fill="#0D0D10" stroke="rgba(255,255,255,0.12)" stroke-width="1.5"/>`,
    buildBrandLockupSvg(88, 76, 0.56),
    // TrustTierBadge oficial
    `<rect x="866" y="78" width="246" height="38" rx="19" fill="#141418" stroke="${verified ? "rgba(0,200,83,0.42)" : "rgba(255,255,255,0.16)"}" stroke-width="1.2"/>`,
    `<rect x="884" y="92" width="10" height="10" rx="2.2" fill="${verified ? "#00C853" : "#AEB6C7"}"/>`,
    `<text x="904" y="102" fill="#F2F0EA" font-family="Geist Mono, ui-monospace, monospace" font-size="13" font-weight="700">${escapeXmlStrict(tierBadge)}</text>`,
    `<line x1="92" y1="146" x2="1108" y2="146" stroke="rgba(255,255,255,0.09)" stroke-width="1"/>`,
    `<text x="92" y="186" fill="#00C853" font-family="Geist Mono, ui-monospace, monospace" font-size="15" font-weight="700">${escapeXmlStrict(`ORGANIZADOR OFICIAL · ${org.city.toUpperCase()}`)}</text>`,
    nameMarkup,
    bioMarkup,
    // Panel lateral de métricas públicas
    `<rect x="822" y="186" width="286" height="296" rx="24" fill="#141418" stroke="rgba(255,255,255,0.14)" stroke-width="1.5"/>`,
    `<text x="965" y="238" text-anchor="middle" fill="#8D919C" font-family="Geist Mono, ui-monospace, monospace" font-size="13" font-weight="600">CARTELERA ACTIVA</text>`,
    `<text x="965" y="302" text-anchor="middle" fill="#FFFFFF" font-family="Unbounded, DM Sans, system-ui, sans-serif" font-size="56" font-weight="700">${escapeXmlStrict(String(org.upcomingEventsCount))}</text>`,
    `<text x="965" y="338" text-anchor="middle" fill="#F2F0EA" font-family="DM Sans, system-ui, sans-serif" font-size="18" font-weight="600">${escapeXmlStrict(showsLabel)}</text>`,
    `<line x1="854" y1="370" x2="1076" y2="370" stroke="rgba(255,255,255,0.14)" stroke-width="1"/>`,
    `<text x="965" y="408" text-anchor="middle" fill="#AEB6C7" font-family="DM Sans, system-ui, sans-serif" font-size="15" font-weight="500">${escapeXmlStrict(pastLabel)}</text>`,
    `<text x="965" y="446" text-anchor="middle" fill="#00C853" font-family="Geist Mono, ui-monospace, monospace" font-size="13" font-weight="600">Boletería directa sin custodia</text>`,
    // Pie de página
    `<line x1="92" y1="522" x2="1108" y2="522" stroke="rgba(255,255,255,0.09)" stroke-width="1"/>`,
    `<text x="92" y="560" fill="#AEB6C7" font-family="Geist Mono, ui-monospace, monospace" font-size="17" font-weight="500">${escapeXmlStrict(`eventos.now/o/${org.slug}`)}</text>`,
    `<text x="1108" y="560" text-anchor="end" fill="#8D919C" font-family="DM Sans, system-ui, sans-serif" font-size="16" font-weight="500">Vendes hoy, cobras hoy.</text>`,
    `</svg>`,
  ].join("");
}

function createDefaultOgDataProvider(sharedRpsStore?: RpsStore): OgDataProvider {
  const rpsStore = sharedRpsStore ?? createRpsStore();

  return {
    getEventBySlug(slug: string): OgEventRecord | null {
      const catalog = queryCatalog({ includePast: true });
      const all = [...catalog.events, ...catalog.pastEvents];
      const ev = all.find((item) => item.slug === slug);
      if (!ev) return null;
      return {
        slug: ev.slug,
        title: ev.title,
        startsAt: ev.startsAt,
        dateLabel: ev.dateLabel,
        venueName: ev.venue.name,
        cityLabel: ev.cityLabel,
        categoryLabel: ev.categoryLabel,
        organizerName: ev.organizer.name,
        organizerTrustTier: ev.organizer.trustTier,
        minPriceCents: ev.minPriceCents,
        status: ev.status,
        statusLabel: ev.statusLabel,
        accentColor: ev.accentColor,
      };
    },
    getOrgBySlug(slug: string): OgOrgRecord | null {
      if (RESERVED_SLUGS.has(slug)) return null;
      const org = rpsStore.getPublicOrgBySlug(slug);
      if (!org) return null;
      return {
        slug: org.slug,
        name: org.name,
        city: org.city,
        bio: org.bio,
        trustTier: org.trustTier,
        upcomingEventsCount: org.upcomingEvents.length,
        pastEventsCount: org.pastEventsCount,
      };
    },
  };
}

function ogNotFoundResponse(c: Context<OgAppEnv>, message: string): Response {
  const requestId = c.get("requestId") || generateUuidV7();
  return new Response(
    JSON.stringify({
      error: {
        code: "OG_NOT_FOUND",
        message,
        retryable: false,
        request_id: requestId,
      },
    }),
    {
      status: 404,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Request-Id": requestId,
      },
    },
  );
}

function ogSvgResponse(svg: string, cacheTag: string, requestId: string): Response {
  return new Response(svg, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": OG_CACHE_CONTROL,
      "Cache-Tag": cacheTag,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": OG_CSP_HEADER,
      "Cross-Origin-Resource-Policy": "cross-origin",
      "X-Request-Id": requestId,
    },
  });
}

export function createOgRoutes(options: OgRoutesOptions = {}): Hono<OgAppEnv> {
  const provider = options.dataProvider ?? createDefaultOgDataProvider(options.rpsStore);
  const router = new Hono<OgAppEnv>();

  router.get("/event/:slug", (c) => {
    const slug = normalizeAndValidateSlug(c.req.param("slug"));
    if (!slug) {
      return ogNotFoundResponse(c, "Evento no encontrado para generar tarjeta OG.");
    }

    const event = provider.getEventBySlug(slug);
    if (!event) {
      return ogNotFoundResponse(c, `No existe un evento publicado con slug "${slug}".`);
    }

    const svg = renderEventOgSvg(event);
    const requestId = c.get("requestId") || generateUuidV7();
    return ogSvgResponse(svg, `og:event:${slug}`, requestId);
  });

  router.get("/org/:slug", (c) => {
    const slug = normalizeAndValidateSlug(c.req.param("slug"));
    if (!slug || RESERVED_SLUGS.has(slug)) {
      return ogNotFoundResponse(c, "Organizador no encontrado para generar tarjeta OG.");
    }

    const org = provider.getOrgBySlug(slug);
    if (!org) {
      return ogNotFoundResponse(c, `No existe un organizador público con slug "${slug}".`);
    }

    const svg = renderOrgOgSvg(org);
    const requestId = c.get("requestId") || generateUuidV7();
    return ogSvgResponse(svg, `og:org:${slug}`, requestId);
  });

  return router;
}
