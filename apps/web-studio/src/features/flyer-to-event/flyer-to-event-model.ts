/**
 * F3-003 (🟡 Tier Amarillo) — Modelo puro del Copiloto IA Operativo (Flyer-to-Event + Alertas Sell-Out + Anomalías).
 * - Aritmética 100% entera en centavos `Cents` (cero `float`, cero `Math.random()`).
 * - Validación estricta de flyer en cliente: MIME allowlist (`image/jpeg | image/png | image/webp`),
 *   verificación de magic bytes reales y tope `<= 5 MiB` (rechaza SVG/HTML/JS camuflados).
 * - Sanitizador determinista cliente anti-XSS / anti-prompt-injection (defensa en profundidad).
 * - Dataset realista `worst-case` (`?data=worst` / `break-ui`) con nombres largos, 1 letra, campos
 *   opcionales nulos, diacríticos/RTL/CJK, 12 fases, cifras extremas y pluralización exacta.
 */

import { formatIntegerCount, type StudioTierKind } from "../studio/studio-data";

export const CLIENT_MAX_FLYER_BYTES = 5 * 1024 * 1024; // 5 MiB exactos
export const CLIENT_ALLOWED_FLYER_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

type ClientAllowedFlyerMime = (typeof CLIENT_ALLOWED_FLYER_MIMES)[number];

const CLIENT_ALLOWED_MIME_SET: ReadonlySet<string> = new Set(CLIENT_ALLOWED_FLYER_MIMES);
const FORBIDDEN_FILE_EXT_RE = /\.(?:svg|svgz|html?|xhtml|js|mjs|cjs|ts|xml|php|exe|sh)$/i;
const ISO_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const FREE_PRICE_RE = /^(?:gratis|free|entrada\s+libre|cortes[ií]a|sin\s+costo|0(?:\.0{1,2})?)$/i;
const MXN_PRICE_RE =
  /^(?:(?:mxn|mx|pesos?|mn)\s*)?(?:\$\s*)?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,9})(?:\.([0-9]{1,2}))?(?:\s*(?:mxn|pesos?|mn))?$/i;

interface ClientFileCandidate {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

type ClientFlyerValidationResult =
  | {
      readonly ok: true;
      readonly mimeType: ClientAllowedFlyerMime;
      readonly sizeBytes: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | "FILE_EMPTY"
        | "FILE_TOO_LARGE"
        | "UNSUPPORTED_MIME"
        | "INVALID_MAGIC_BYTES";
      readonly message: string;
    };

interface EditableFlyerTier {
  readonly id: string;
  readonly name: string;
  readonly priceCents: number;
  readonly capacity: number;
  readonly kind: StudioTierKind;
}

interface EditableFlyerEventDraft {
  readonly title: string;
  readonly subtitle: string | null;
  readonly citySlug: string;
  readonly venueName: string;
  readonly startsAtIso: string;
  readonly doorsOpenIso: string | null;
  readonly categorySlug: string;
  readonly description: string;
  readonly lineup: readonly string[];
  readonly tiers: readonly EditableFlyerTier[];
  readonly confidenceScore: number;
  readonly warnings: readonly string[];
  readonly provider: string;
  readonly latencyMs: number;
}

export interface StudioSellOutAlertItem {
  readonly tierId: string;
  readonly tierName: string;
  readonly severity: "info" | "warning" | "critical";
  readonly soldCount: number;
  readonly capacity: number;
  readonly soldPercent: number;
  readonly ticketsPerMinute: number;
  readonly etaMinutesToSellOut: number | null;
  readonly recommendedAction:
    | "OPEN_NEXT_PRICE_TIER"
    | "ACTIVATE_WAITING_ROOM"
    | "PREPARE_NEXT_PRICE_TIER"
    | "ENABLE_WAITLIST_AND_PRICE_REVIEW"
    | "BOOST_PROMO_AND_RP_CAMPAIGN";
  readonly recommendation: string;
}

export interface StudioAnomalyAlertItem {
  readonly alertId: string;
  readonly severity: "medium" | "high" | "critical";
  readonly ruleCode: "CARD_TESTING_BURST" | "BIN_ENUMERATION" | "HOLD_HOARDING_BOT";
  readonly recommendedAction: "STEP_UP_TURNSTILE" | "BLOCK_IP_TEMPORARILY" | "REQUIRE_3DS";
  readonly affectedIpHash: string;
  readonly failedAttempts: number;
  readonly totalAttempts: number;
  readonly distinctBins: number;
  readonly unconvertedHolds: number;
  readonly windowMinutes: number;
  readonly summary: string;
  readonly detectedAtIso: string;
  readonly acknowledged: boolean;
}

export interface FlyerCopilotState {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly datasetMode: "demo" | "worst";
  readonly draft: EditableFlyerEventDraft;
  readonly sellOutAlerts: readonly StudioSellOutAlertItem[];
  readonly anomalyAlerts: readonly StudioAnomalyAlertItem[];
  readonly savedDraftsCount: number;
}

interface FlyerDraftValidationErrors {
  readonly titleError?: string | undefined;
  readonly venueError?: string | undefined;
  readonly startsAtError?: string | undefined;
  readonly tiersError?: string | undefined;
  readonly tierErrorsById: Readonly<Record<string, string>>;
  readonly hasErrors: boolean;
}

export const COPILOT_ACTION_LABELS: Readonly<Record<StudioAnomalyAlertItem["recommendedAction"], string>> = {
  BLOCK_IP_TEMPORARILY: "Bloquear IP temporalmente (WAF)",
  STEP_UP_TURNSTILE: "Escalar desafío Turnstile",
  REQUIRE_3DS: "Forzar verificación 3DS",
};

export const COPILOT_SELLOUT_ACTION_LABELS: Readonly<
  Record<StudioSellOutAlertItem["recommendedAction"], string>
> = {
  OPEN_NEXT_PRICE_TIER: "Abrir siguiente fase ahora",
  ACTIVATE_WAITING_ROOM: "Activar Fila Virtual",
  PREPARE_NEXT_PRICE_TIER: "Preparar siguiente fase",
  ENABLE_WAITLIST_AND_PRICE_REVIEW: "Activar Waitlist FIFO",
  BOOST_PROMO_AND_RP_CAMPAIGN: "Impulsar CRM / RPs",
};

let localCounter = 1;

function nextLocalId(prefix: string): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  const suffix = String(localCounter).padStart(6, "0");
  localCounter += 1;
  return `${prefix}-local-${suffix}`;
}

/**
 * Detecta MIME real desde los magic bytes de un archivo en cliente (JPEG, PNG, WebP).
 */
export function detectClientImageMagicMime(bytes: Uint8Array): ClientAllowedFlyerMime | null {
  if (bytes.byteLength < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

/**
 * Valida estrictamente un flyer seleccionado/arrastrado en el navegador antes de subirlo:
 * - Tamaño `1 byte .. 5 MiB`.
 * - MIME estrictamente en `image/jpeg | image/png | image/webp` (bloquea SVG/HTML/JS).
 * - Si se proveen `magicBytes`, exige coincidencia exacta con los magic bytes reales.
 */
export function validateClientFlyerFile(
  file: ClientFileCandidate,
  magicBytes?: Uint8Array,
): ClientFlyerValidationResult {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      ok: false,
      code: "FILE_EMPTY",
      message: "El archivo seleccionado está vacío.",
    };
  }

  if (file.size > CLIENT_MAX_FLYER_BYTES) {
    return {
      ok: false,
      code: "FILE_TOO_LARGE",
      message: `El flyer (${formatBytesCompact(file.size)}) supera el límite máximo de 5 MiB.`,
    };
  }

  const normalizedMime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (FORBIDDEN_FILE_EXT_RE.test(file.name.trim()) || !CLIENT_ALLOWED_MIME_SET.has(normalizedMime)) {
    return {
      ok: false,
      code: "UNSUPPORTED_MIME",
      message: "Solo se aceptan imágenes JPEG, PNG o WebP. Los archivos SVG, HTML o scripts están bloqueados.",
    };
  }

  if (magicBytes) {
    const detected = detectClientImageMagicMime(magicBytes);
    if (!detected || detected !== normalizedMime) {
      return {
        ok: false,
        code: "INVALID_MAGIC_BYTES",
        message: "El contenido binario del archivo no coincide con una imagen JPEG, PNG o WebP auténtica.",
      };
    }
  }

  return {
    ok: true,
    mimeType: normalizedMime as ClientAllowedFlyerMime,
    sizeBytes: file.size,
  };
}

const SCRIPT_BLOCK_RE = /<\s*(script|style|iframe|svg|object|embed)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const ANY_HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;
const DANGEROUS_SCHEME_RE =
  /\b(?:javascript|vbscript)\s*:[^\s"'<>]*|data\s*:\s*(?:text\/html|image\/svg\+xml)[^\s"'<>]*/gi;
const INLINE_HANDLER_RE = /\bon[a-z]{2,20}\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const CONTROL_AND_BIDI_RE = /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
const PROMPT_INJECTION_RE =
  /\b(?:ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:the\s+|all\s+)?(?:system|previous)\s+(?:prompt|instructions?)|you\s+are\s+now\s+(?:a|an|the))\b|<\/?untrusted_flyer_image>|<\|im_(?:start|end)\|>/gi;

/**
 * Sanitizador cliente determinista anti-XSS y anti-prompt-injection (espejo de defensa en profundidad).
 */
export function sanitizeClientFlyerText(raw: string): {
  readonly text: string;
  readonly removedCount: number;
} {
  let removedCount = 0;
  let cleaned = raw;

  const strip = (re: RegExp, rep = " ") => {
    cleaned = cleaned.replace(re, () => {
      removedCount += 1;
      return rep;
    });
  };

  strip(SCRIPT_BLOCK_RE, " ");
  strip(INLINE_HANDLER_RE, " ");
  strip(DANGEROUS_SCHEME_RE, " ");
  strip(ANY_HTML_TAG_RE, " ");
  strip(CONTROL_AND_BIDI_RE, "");
  strip(PROMPT_INJECTION_RE, " ");

  cleaned = cleaned.replace(/[<>]/g, () => {
    removedCount += 1;
    return "";
  });

  return { text: cleaned.replace(/\s+/g, " ").trim(), removedCount };
}

/**
 * Parsea texto MXN (`"$850.50 MXN"`, `"$1,200"`, `"Gratis"`) a centavos enteros sin aritmética `float`.
 */
export function parseMxnPriceTextToSafeCents(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 48 || trimmed.includes("-")) return null;
  if (FREE_PRICE_RE.test(trimmed)) return 0;

  const match = MXN_PRICE_RE.exec(trimmed.replace(/\s+/g, " "));
  if (!match) return null;

  const wholeDigits = (match[1] ?? "").replace(/,/g, "");
  if (!/^[0-9]{1,9}$/.test(wholeDigits)) return null;
  const fracDigits = (match[2] ?? "").padEnd(2, "0");
  if (!/^[0-9]{2}$/.test(fracDigits)) return null;

  const total = BigInt(wholeDigits) * 100n + BigInt(fracDigits);
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(total);
}

export function formatBytesCompact(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes >= 0 ? Math.trunc(bytes) : 0;
  if (safe < 1024) return `${formatIntegerCount(safe)} B`;
  if (safe < 1024 * 1024) {
    const kb = Math.round((safe * 10) / 1024) / 10;
    return `${kb.toFixed(1)} KB`;
  }
  const mb = Math.round((safe * 100) / (1024 * 1024)) / 100;
  return `${mb.toFixed(2)} MiB`;
}

export function formatTierCount(count: number): string {
  const safe = Math.max(0, Math.trunc(count));
  return safe === 1 ? "1 fase" : `${formatIntegerCount(safe)} fases`;
}

export function formatArtistCount(count: number): string {
  const safe = Math.max(0, Math.trunc(count));
  return safe === 1 ? "1 artista" : `${formatIntegerCount(safe)} artistas`;
}

export function formatAlertCount(count: number): string {
  const safe = Math.max(0, Math.trunc(count));
  return safe === 1 ? "1 alerta" : `${formatIntegerCount(safe)} alertas`;
}

export function formatMinutesEta(eta: number | null): string {
  if (eta === null) return "Sin ETA activa";
  if (eta <= 0) return "Agotado";
  return eta === 1 ? "ETA 1 min" : `ETA ${formatIntegerCount(eta)} min`;
}

export function computeDraftPotentialGrossCents(tiers: readonly EditableFlyerTier[]): number {
  let total = 0n;
  for (const tier of tiers) {
    const safePrice = Number.isSafeInteger(tier.priceCents) && tier.priceCents >= 0 ? BigInt(tier.priceCents) : 0n;
    const safeCap = Number.isSafeInteger(tier.capacity) && tier.capacity > 0 ? BigInt(tier.capacity) : 0n;
    total += safePrice * safeCap;
  }
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(total);
}

export function computeDraftTotalCapacity(tiers: readonly EditableFlyerTier[]): number {
  let sum = 0;
  for (const tier of tiers) {
    sum += Number.isSafeInteger(tier.capacity) && tier.capacity > 0 ? tier.capacity : 0;
  }
  return sum;
}

export function validateEditableFlyerDraft(
  draft: EditableFlyerEventDraft,
): FlyerDraftValidationErrors {
  const cleanTitle = draft.title.trim();
  const cleanVenue = draft.venueName.trim();
  const cleanStarts = draft.startsAtIso.trim();

  const titleError =
    cleanTitle.length < 3 || cleanTitle.length > 120
      ? "El título debe tener entre 3 y 120 caracteres."
      : undefined;
  const venueError =
    cleanVenue.length < 2 || cleanVenue.length > 120
      ? "Indica el nombre del recinto (2 a 120 caracteres)."
      : undefined;
  const startsAtError = !ISO_OFFSET_RE.test(cleanStarts)
    ? "Usa formato ISO-8601 con zona horaria (ej. 2026-12-19T21:00:00-06:00)."
    : undefined;

  const tiersError =
    draft.tiers.length < 1 || draft.tiers.length > 12
      ? "El evento debe tener entre 1 y 12 fases de boletos."
      : undefined;

  const tierErrorsById: Record<string, string> = {};
  for (const tier of draft.tiers) {
    const cleanName = tier.name.trim();
    if (cleanName.length < 2 || cleanName.length > 80) {
      tierErrorsById[tier.id] = "Nombre de fase requerido (2 a 80 caracteres).";
      continue;
    }
    if (!Number.isSafeInteger(tier.priceCents) || tier.priceCents < 0) {
      tierErrorsById[tier.id] = "El precio debe ser un entero MXN en centavos >= 0.";
      continue;
    }
    if (tier.kind === "cortesia" && tier.priceCents > 0) {
      tierErrorsById[tier.id] = "Las fases de cortesía deben tener precio $0.00 MXN.";
      continue;
    }
    if (!Number.isSafeInteger(tier.capacity) || tier.capacity < 1 || tier.capacity > 100_000) {
      tierErrorsById[tier.id] = "La capacidad debe ser un entero entre 1 y 100,000.";
    }
  }

  const hasErrors = Boolean(
    titleError ||
      venueError ||
      startsAtError ||
      tiersError ||
      Object.keys(tierErrorsById).length > 0,
  );

  return {
    titleError,
    venueError,
    startsAtError,
    tiersError,
    tierErrorsById,
    hasErrors,
  };
}

export function simulateClientFlyerExtraction(
  file: ClientFileCandidate,
  rawHint = "",
): EditableFlyerEventDraft {
  const hintSanitized = sanitizeClientFlyerText(rawHint);
  const fileSanitized = sanitizeClientFlyerText(file.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " "));
  const combined = `${hintSanitized.text} ${fileSanitized.text}`.trim();

  const priceMatches = Array.from(
    combined.matchAll(/\$\s*[0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?(?:\s*MXN)?|\$\s*[0-9]+(?:\.[0-9]{1,2})?/gi),
  );
  const parsedFirst = priceMatches[0] ? parseMxnPriceTextToSafeCents(priceMatches[0][0]) : null;
  const parsedSecond = priceMatches[1] ? parseMxnPriceTextToSafeCents(priceMatches[1][0]) : null;

  const tier1Price = parsedFirst ?? 85_050;
  const tier2Price = parsedSecond ?? Math.max(tier1Price + 30_000, 120_000);

  const lower = combined.toLowerCase();
  const citySlug = lower.includes("queret")
    ? "queretaro"
    : lower.includes("monterrey") || lower.includes("mty")
      ? "monterrey"
      : lower.includes("guadalajara") || lower.includes("gdl")
        ? "guadalajara"
        : lower.includes("tulum")
          ? "tulum"
          : "cdmx";

  const categorySlug = lower.includes("comed") || lower.includes("stand")
    ? "comedia"
    : lower.includes("fest")
      ? "festivales"
      : lower.includes("teatr")
        ? "teatro"
        : "musica";

  const titleCandidate =
    hintSanitized.text.length >= 3
      ? hintSanitized.text.slice(0, 120)
      : fileSanitized.text.length >= 3
        ? fileSanitized.text.slice(0, 120)
        : "Noche Sonora · Edición Especial";

  const warnings: string[] = [];
  if (hintSanitized.removedCount > 0 || fileSanitized.removedCount > 0) {
    warnings.push(
      "Se sanitizaron etiquetas HTML/script o patrones sospechosos de prompt-injection antes de llenar el borrador.",
    );
  }
  warnings.push("Revisa el recinto, el horario con zona MX y los montos en centavos antes de publicar.");

  return {
    title: titleCandidate,
    subtitle: "Extracción automática desde flyer · Lista para edición operativa",
    citySlug,
    venueName:
      citySlug === "queretaro"
        ? "Vinícola El Marqués, Querétaro"
        : citySlug === "monterrey"
          ? "Nave Lewis · Parque Fundidora, Monterrey"
          : "Foro Indie Rocks!, Roma Norte CDMX",
    startsAtIso: "2026-12-19T21:00:00-06:00",
    doorsOpenIso: "2026-12-19T20:00:00-06:00",
    categorySlug,
    description:
      "Borrador operativo generado por el Copiloto IA de eventos.now con acceso QR Ed25519 y desglose PROFECO en centavos MXN.",
    lineup: ["Mendoza Live", "Soraia", "Club Analog"],
    tiers: [
      {
        id: nextLocalId("tier"),
        name: "Fase 1 · Early Bird",
        priceCents: tier1Price,
        capacity: 250,
        kind: "general",
      },
      {
        id: nextLocalId("tier"),
        name: "Fase 2 · General",
        priceCents: tier2Price,
        capacity: 400,
        kind: "general",
      },
      {
        id: nextLocalId("tier"),
        name: "Mesa VIP · 6 Personas",
        priceCents: 650_000,
        capacity: 16,
        kind: "table",
      },
    ],
    confidenceScore: 0.92,
    warnings,
    provider: "cloudflare-ai-gateway (simulación local)",
    latencyMs: 380,
  };
}

export function createInitialFlyerCopilotState(): FlyerCopilotState {
  return {
    organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
    organizationName: "Solaris Live",
    datasetMode: "demo",
    draft: {
      title: "Solaris Sessions · Vinícola El Marqués",
      subtitle: "Sesión extendida al aire libre · Funktion-One + QR Ed25519",
      citySlug: "queretaro",
      venueName: "Vinícola El Marqués, Querétaro",
      startsAtIso: "2026-12-19T16:00:00-06:00",
      doorsOpenIso: "2026-12-19T15:00:00-06:00",
      categorySlug: "musica",
      description:
        "Experiencia sonora al atardecer entre viñedos con 3 fases de admisión general, mesas VIP para 6 personas y validación offline Ed25519.",
      lineup: ["Camila Vega (Live)", "Norte Analógico", "Dúo Terracota"],
      tiers: [
        {
          id: "tier-demo-1",
          name: "Fase 1 · Early Bird",
          priceCents: 85_050,
          capacity: 200,
          kind: "general",
        },
        {
          id: "tier-demo-2",
          name: "Fase 2 · Regular",
          priceCents: 120_000,
          capacity: 350,
          kind: "general",
        },
        {
          id: "tier-demo-3",
          name: "Mesa Viñedo · 6 Personas",
          priceCents: 1_000_000,
          capacity: 24,
          kind: "table",
        },
      ],
      confidenceScore: 0.94,
      warnings: [
        "Confirma la hora de apertura de puertas (15:00 CST) antes de activar publicación pública.",
      ],
      provider: "cloudflare-ai-gateway",
      latencyMs: 1_420,
    },
    sellOutAlerts: [
      {
        tierId: "tier-demo-1",
        tierName: "Fase 1 · Early Bird",
        severity: "critical",
        soldCount: 186,
        capacity: 200,
        soldPercent: 93,
        ticketsPerMinute: 1.4,
        etaMinutesToSellOut: 10,
        recommendedAction: "OPEN_NEXT_PRICE_TIER",
        recommendation:
          'Fase "Fase 1 · Early Bird" al 93% (ETA 10 min). Abre de inmediato Fase 2 · Regular.',
      },
      {
        tierId: "tier-demo-3",
        tierName: "Mesa Viñedo · 6 Personas",
        severity: "warning",
        soldCount: 19,
        capacity: 24,
        soldPercent: 79.17,
        ticketsPerMinute: 0.12,
        etaMinutesToSellOut: 42,
        recommendedAction: "ENABLE_WAITLIST_AND_PRICE_REVIEW",
        recommendation:
          'Fase "Mesa Viñedo · 6 Personas" al 79.17% (ETA 42 min). Activa lista de espera FIFO preventiva.',
      },
    ],
    anomalyAlerts: [
      {
        alertId: "anom_cardburst_01",
        severity: "critical",
        ruleCode: "CARD_TESTING_BURST",
        recommendedAction: "BLOCK_IP_TEMPORARILY",
        affectedIpHash: "ip_7mK9pQ2xR4vL8nT1wZ5cB3",
        failedAttempts: 11,
        totalAttempts: 12,
        distinctBins: 5,
        unconvertedHolds: 0,
        windowMinutes: 5,
        summary:
          "Ráfaga de card-testing detectada: 11 fallos de 12 intentos (91.67%) en 5 min con 5 BINs distintos.",
        detectedAtIso: "2026-12-10T18:40:00.000Z",
        acknowledged: false,
      },
      {
        alertId: "anom_hoarding_02",
        severity: "high",
        ruleCode: "HOLD_HOARDING_BOT",
        recommendedAction: "STEP_UP_TURNSTILE",
        affectedIpHash: "ip_3dH6yJ8uM2qP5sV9xA4nK1",
        failedAttempts: 0,
        totalAttempts: 0,
        distinctBins: 0,
        unconvertedHolds: 9,
        windowMinutes: 5,
        summary:
          "Posible bot de acaparamiento de inventario: 9/9 holds sin conversión (36 boletos bloqueados) en 5 min.",
        detectedAtIso: "2026-12-10T18:38:00.000Z",
        acknowledged: false,
      },
    ],
    savedDraftsCount: 0,
  };
}

/**
 * Dataset realista `worst-case` (`?data=worst`, skill `break-ui`):
 * Prueba título máximo (120 chars), subtítulo nulo, 1 letra + RTL + CJK + diacríticos en lineup,
 * 12 fases con montos extremos en centavos enteros, capacidad 100,000 y conteos altos.
 */
export function createWorstCaseFlyerCopilotState(): FlyerCopilotState {
  return {
    organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
    organizationName:
      "Producciones Culturales Internacionales Wiśniewska-Kowalczyk & Asociados del Norte S.A. de C.V.",
    datasetMode: "worst",
    draft: {
      title:
        "Festival Internacional de Música Electrónica Contemporánea y Arte Sonoro Querétaro-CDMX Edición Bicentenario 2026",
      subtitle: null,
      citySlug: "playa-del-carmen",
      venueName:
        "Explanada Monumental Parque Metropolitano Bicentenario Pabellón Norte-Sur-Este-Oeste-sector-ultra-largo-001",
      startsAtIso: "2026-12-31T23:59:00-06:00",
      doorsOpenIso: null,
      categorySlug: "festivales",
      description:
        "Prueba de resistencia tipográfica y de diseño con títulos extensos, múltiples idiomas, capacidades de hasta 100,000 boletos y precios en centavos BIGINT sin desbordamiento horizontal en 320px.",
      lineup: [
        "X",
        "Aleksandra Wiśniewska-Kowalczyk B2B Bartholomew Fitzgerald-Northwind",
        "Đặng Nguyễn Hoàng Anh (Live Modular Set)",
        "نور الهدى عبد الرحمن",
        "高橋 美咲 · Tokyo Analog Collective",
      ],
      tiers: [
        {
          id: "worst-t-1",
          name: "Acceso General Super Early Bird Preventa Comunitaria Verificada Lote 01",
          priceCents: 1_234_567,
          capacity: 100_000,
          kind: "general",
        },
        {
          id: "worst-t-2",
          name: "Mesa Palco Presidencial Backstage All-Inclusive 12 Personas (Servicio Privado)",
          priceCents: 99_999_999,
          capacity: 1,
          kind: "table",
        },
        {
          id: "worst-t-3",
          name: "Cortesía Prensa & Acreditación Técnica",
          priceCents: 0,
          capacity: 500,
          kind: "cortesia",
        },
        {
          id: "worst-t-4",
          name: "A1",
          priceCents: 85_050,
          capacity: 12_450,
          kind: "seated",
        },
      ],
      confidenceScore: 0.61,
      warnings: [
        "Se sanitizaron etiquetas HTML/script o patrones sospechosos de prompt-injection del flyer.",
        "Confianza moderada (61%): la tipografía condensada del póster dificultó distinguir horarios de puertas y zonas numeradas.",
      ],
      provider: "cloudflare-ai-gateway",
      latencyMs: 4_390,
    },
    sellOutAlerts: [
      {
        tierId: "worst-t-1",
        tierName: "Acceso General Super Early Bird Preventa Comunitaria Verificada Lote 01",
        severity: "critical",
        soldCount: 99_500,
        capacity: 100_000,
        soldPercent: 99.5,
        ticketsPerMinute: 512.5,
        etaMinutesToSellOut: 1,
        recommendedAction: "ACTIVATE_WAITING_ROOM",
        recommendation:
          "Velocidad crítica (512.5 bol/min, 99.5% colocado). Activa Fila Virtual (Waiting Room) de inmediato.",
      },
    ],
    anomalyAlerts: [
      {
        alertId: "anom_worst_bin_01",
        severity: "critical",
        ruleCode: "BIN_ENUMERATION",
        recommendedAction: "BLOCK_IP_TEMPORARILY",
        affectedIpHash: "ip_9xZ4qW8eR2tY6uI0oP3aS7",
        failedAttempts: 1_284,
        totalAttempts: 1_290,
        distinctBins: 48,
        unconvertedHolds: 140,
        windowMinutes: 5,
        summary:
          "Enumeración masiva de 48 BINs distintos con 1,284/1,290 pagos fallidos (99.53%) en 5 min.",
        detectedAtIso: "2026-12-10T18:45:00.000Z",
        acknowledged: false,
      },
    ],
    savedDraftsCount: 1,
  };
}

export function addEditableDraftTier(draft: EditableFlyerEventDraft): EditableFlyerEventDraft {
  if (draft.tiers.length >= 12) return draft;
  const nextIndex = draft.tiers.length + 1;
  return {
    ...draft,
    tiers: [
      ...draft.tiers,
      {
        id: nextLocalId("tier"),
        name: `Fase ${nextIndex} · General`,
        priceCents: 95_000,
        capacity: 200,
        kind: "general",
      },
    ],
  };
}

export function removeEditableDraftTier(
  draft: EditableFlyerEventDraft,
  tierId: string,
): EditableFlyerEventDraft {
  if (draft.tiers.length <= 1) return draft;
  return {
    ...draft,
    tiers: draft.tiers.filter((tier) => tier.id !== tierId),
  };
}
