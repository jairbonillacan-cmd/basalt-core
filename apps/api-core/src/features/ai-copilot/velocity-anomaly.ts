/**
 * F3-003 (🟡 Tier Amarillo) — Motor de Alertas de Velocidad Sell-Out y Detector de Anomalías Card-Testing.
 * Cumple RF-14, ADR-001, ADR-010 y Threat Model T6 (`docs/architecture/security-and-compliance.md`):
 * - Cero `Math.random()`, cero PII cruda (emails, IPs, PANs o BINs sin hashear jamás salen en respuestas ni logs).
 * - Hashing criptográfico irreversible vía WebCrypto SHA-256 (`sha256Base64Url`).
 * - Detección en ventana deslizante configurable (default 5 min) de ráfagas de card-testing,
 *   enumeración de BINs, pruebas con correos desechables y bots de acaparamiento de holds.
 * - Cálculo determinista de tasa de venta (`ticketsPerMinute`), porcentaje vendido y ETA de sell-out.
 */

import { sha256Base64Url } from "../../auth/crypto";

type SellOutSeverity = "info" | "warning" | "critical";
type SellOutRecommendedAction =
  | "OPEN_NEXT_PRICE_TIER"
  | "ACTIVATE_WAITING_ROOM"
  | "PREPARE_NEXT_PRICE_TIER"
  | "ENABLE_WAITLIST_AND_PRICE_REVIEW"
  | "BOOST_PROMO_AND_RP_CAMPAIGN";

interface SellOutTierSnapshot {
  readonly tierId: string;
  readonly tierName: string;
  readonly capacity: number;
  readonly soldCount: number;
  readonly heldCount?: number | undefined;
  readonly recentSalesCount: number;
  readonly windowMinutes: number;
  readonly hasNextScheduledTier?: boolean | undefined;
  readonly waitingRoomEnabled?: boolean | undefined;
  readonly baselineTicketsPerMinute?: number | undefined;
}

interface SellOutVelocityInput {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly nowIso?: string | undefined;
  readonly tiers: readonly SellOutTierSnapshot[];
}

interface TierVelocityMetric {
  readonly tierId: string;
  readonly tierName: string;
  readonly capacity: number;
  readonly soldCount: number;
  readonly heldCount: number;
  readonly remainingCapacity: number;
  readonly soldPercent: number;
  readonly ticketsPerMinute: number;
  readonly etaMinutesToSellOut: number | null;
  readonly severity: SellOutSeverity | "healthy";
}

interface SellOutAlert {
  readonly tierId: string;
  readonly tierName: string;
  readonly severity: SellOutSeverity;
  readonly alertCode:
    | "TIER_SELLOUT_IMMINENT"
    | "TIER_SELLOUT_ACCELERATING"
    | "TIER_VELOCITY_SLOWDOWN";
  readonly soldPercent: number;
  readonly ticketsPerMinute: number;
  readonly etaMinutesToSellOut: number | null;
  readonly recommendedAction: SellOutRecommendedAction;
  readonly recommendation: string;
}

export interface SellOutVelocityReport {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly evaluatedAtIso: string;
  readonly overallStatus: "healthy" | "warning" | "critical";
  readonly totalCapacity: number;
  readonly totalSold: number;
  readonly totalHeld: number;
  readonly totalRemaining: number;
  readonly overallSoldPercent: number;
  readonly aggregateTicketsPerMinute: number;
  readonly tiers: readonly TierVelocityMetric[];
  readonly alerts: readonly SellOutAlert[];
}

type AnomalySeverity = "medium" | "high" | "critical";
type AnomalyRuleCode =
  | "CARD_TESTING_BURST"
  | "BIN_ENUMERATION"
  | "HOLD_HOARDING_BOT";
type AnomalyRecommendedAction =
  | "STEP_UP_TURNSTILE"
  | "BLOCK_IP_TEMPORARILY"
  | "REQUIRE_3DS";

type PaymentAttemptStatus =
  | "succeeded"
  | "declined"
  | "requires_payment_method"
  | "failed"
  | "disputed";

interface PaymentAttemptTelemetry {
  readonly attemptId?: string | undefined;
  readonly occurredAtIso: string;
  readonly status: PaymentAttemptStatus;
  /** Monto en centavos enteros (Cents BIGINT-safe, nunca float). */
  readonly amountCents: number;
  readonly ipAddress?: string | undefined;
  readonly ipHash?: string | undefined;
  readonly subnetPrefix?: string | undefined;
  readonly fingerprintHash?: string | undefined;
  /** Primeros 6-8 dígitos (BIN); se hashea inmediatamente y jamás se expone en salidas/logs. */
  readonly cardBin?: string | undefined;
  readonly cardFingerprint?: string | undefined;
  readonly buyerEmail?: string | undefined;
  readonly emailHash?: string | undefined;
  readonly declineCode?: string | undefined;
}

interface HoldTelemetry {
  readonly holdId?: string | undefined;
  readonly occurredAtIso: string;
  readonly ipAddress?: string | undefined;
  readonly ipHash?: string | undefined;
  readonly fingerprintHash?: string | undefined;
  readonly qty: number;
  readonly convertedToPaid: boolean;
}

interface AnomalyDetectionInput {
  readonly organizationId: string;
  readonly eventId?: string | undefined;
  readonly nowIso?: string | undefined;
  readonly windowMinutes?: number | undefined;
  readonly paymentAttempts: readonly PaymentAttemptTelemetry[];
  readonly holdAttempts?: readonly HoldTelemetry[] | undefined;
}

interface AnomalyEvidenceCounts {
  readonly totalAttempts: number;
  readonly failedAttempts: number;
  readonly succeededAttempts: number;
  readonly failureRatePercent: number;
  readonly distinctBins: number;
  readonly distinctCards: number;
  readonly distinctEmails: number;
  readonly disposableEmailAttempts: number;
  readonly microAmountAttempts: number;
  readonly holdsCreated: number;
  readonly unconvertedHolds: number;
  readonly totalHeldQty: number;
  readonly windowMinutes: number;
}

interface PaymentAnomalyAlert {
  readonly alertId: string;
  readonly severity: AnomalySeverity;
  readonly ruleCode: AnomalyRuleCode;
  readonly recommendedAction: AnomalyRecommendedAction;
  readonly affectedIpHash: string;
  readonly evidenceCounts: AnomalyEvidenceCounts;
  readonly summary: string;
  readonly detectedAtIso: string;
}

export interface AnomalyDetectionReport {
  readonly organizationId: string;
  readonly eventId: string | null;
  readonly evaluatedAtIso: string;
  readonly windowMinutes: number;
  readonly inspectedPaymentAttempts: number;
  readonly inspectedHoldAttempts: number;
  readonly riskLevel: "low" | "medium" | "high" | "critical";
  readonly alerts: readonly PaymentAnomalyAlert[];
}

const DEFAULT_ANOMALY_WINDOW_MINUTES = 5;
const MIN_ANOMALY_WINDOW_MINUTES = 1;
const MAX_ANOMALY_WINDOW_MINUTES = 60;
const MICRO_AMOUNT_THRESHOLD_CENTS = 5_000; // <= $50.00 MXN típicos de sondeo de tarjetas robadas
const SAFE_HASH_TOKEN_RE = /^ip_[A-Za-z0-9_-]{12,48}$/;

const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "mailinator.com",
  "guerrillamail.com",
  "tempmail.com",
  "temp-mail.org",
  "10minutemail.com",
  "yopmail.com",
  "trashmail.com",
  "sharklasers.com",
  "dispostable.com",
  "throwawaymail.com",
  "getnada.com",
  "mohmal.com",
  "maildrop.cc",
  "fakeinbox.com",
]);

const SEVERITY_RANK: Readonly<Record<AnomalySeverity, number>> = {
  critical: 3,
  high: 2,
  medium: 1,
};

const SELLOUT_SEVERITY_RANK: Readonly<Record<SellOutSeverity, number>> = {
  critical: 3,
  warning: 2,
  info: 1,
};

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const truncated = Math.trunc(value);
  if (truncated < min) return min;
  if (truncated > max) return max;
  return truncated;
}

function roundTwoDecimals(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 100) / 100;
}

function resolveIsoTimestamp(rawIso: string | undefined, fallbackMs: number): {
  readonly iso: string;
  readonly ms: number;
} {
  if (rawIso) {
    const parsed = Date.parse(rawIso);
    if (!Number.isNaN(parsed)) {
      return { iso: new Date(parsed).toISOString(), ms: parsed };
    }
  }
  return { iso: new Date(fallbackMs).toISOString(), ms: fallbackMs };
}

/**
 * Evalúa velocidad de venta por fase, ETA de sell-out y emite alertas graduadas
 * (`warning` >= 75% o ETA <= 60m, `critical` >= 90% o ETA <= 20m) con acción recomendada.
 */
export function evaluateSellOutVelocity(input: SellOutVelocityInput): SellOutVelocityReport {
  const { iso: evaluatedAtIso } = resolveIsoTimestamp(input.nowIso, Date.now());

  const tiers: TierVelocityMetric[] = [];
  const alerts: SellOutAlert[] = [];

  let totalCapacity = 0;
  let totalSold = 0;
  let totalHeld = 0;
  let aggregateTpmRaw = 0;

  for (const tier of input.tiers) {
    const capacity = clampInt(tier.capacity, 1, 10_000_000);
    const soldCount = clampInt(tier.soldCount, 0, capacity);
    const maxHeld = Math.max(0, capacity - soldCount);
    const heldCount = clampInt(tier.heldCount ?? 0, 0, maxHeld);
    const remainingCapacity = Math.max(0, capacity - soldCount - heldCount);
    const windowMinutes = clampInt(tier.windowMinutes, 1, 1_440);
    const recentSalesCount = clampInt(tier.recentSalesCount, 0, 10_000_000);

    const soldPercent = roundTwoDecimals(((soldCount + heldCount) * 100) / capacity);
    const ticketsPerMinute = roundTwoDecimals(recentSalesCount / windowMinutes);
    const etaMinutesToSellOut =
      remainingCapacity === 0
        ? 0
        : recentSalesCount > 0
          ? Math.ceil((remainingCapacity * windowMinutes) / recentSalesCount)
          : null;

    totalCapacity += capacity;
    totalSold += soldCount;
    totalHeld += heldCount;
    aggregateTpmRaw += ticketsPerMinute;

    const isCritical =
      soldPercent >= 90 || (etaMinutesToSellOut !== null && etaMinutesToSellOut <= 20);
    const isWarning =
      !isCritical &&
      (soldPercent >= 75 || (etaMinutesToSellOut !== null && etaMinutesToSellOut <= 60));

    let severity: SellOutSeverity | "healthy" = "healthy";

    if (isCritical) {
      severity = "critical";
      const waitingRoomNeeded = !tier.waitingRoomEnabled && ticketsPerMinute >= 5;
      const recommendedAction: SellOutRecommendedAction = waitingRoomNeeded
        ? "ACTIVATE_WAITING_ROOM"
        : tier.hasNextScheduledTier
          ? "OPEN_NEXT_PRICE_TIER"
          : "ENABLE_WAITLIST_AND_PRICE_REVIEW";
      const recommendation = waitingRoomNeeded
        ? `Velocidad crítica (${ticketsPerMinute} bol/min, ${soldPercent}% colocado). Activa Waiting Room y prepara transición inmediata de fase.`
        : tier.hasNextScheduledTier
          ? `Fase "${tier.tierName}" al ${soldPercent}% (ETA ${etaMinutesToSellOut ?? 0} min). Abre de inmediato la siguiente fase de precio.`
          : `Fase "${tier.tierName}" al ${soldPercent}% (ETA ${etaMinutesToSellOut ?? 0} min). Habilita lista de espera FIFO y evalúa liberar cupo adicional.`;

      alerts.push({
        tierId: tier.tierId,
        tierName: tier.tierName,
        severity: "critical",
        alertCode: "TIER_SELLOUT_IMMINENT",
        soldPercent,
        ticketsPerMinute,
        etaMinutesToSellOut,
        recommendedAction,
        recommendation,
      });
    } else if (isWarning) {
      severity = "warning";
      const recommendedAction: SellOutRecommendedAction = tier.hasNextScheduledTier
        ? "PREPARE_NEXT_PRICE_TIER"
        : "ENABLE_WAITLIST_AND_PRICE_REVIEW";
      const etaLabel =
        etaMinutesToSellOut !== null ? `ETA ${etaMinutesToSellOut} min` : "ritmo estable";
      const recommendation = tier.hasNextScheduledTier
        ? `Fase "${tier.tierName}" al ${soldPercent}% (${etaLabel}). Verifica precios y reglas auto-advance de la siguiente fase.`
        : `Fase "${tier.tierName}" al ${soldPercent}% (${etaLabel}). Activa lista de espera FIFO preventiva.`;

      alerts.push({
        tierId: tier.tierId,
        tierName: tier.tierName,
        severity: "warning",
        alertCode: "TIER_SELLOUT_ACCELERATING",
        soldPercent,
        ticketsPerMinute,
        etaMinutesToSellOut,
        recommendedAction,
        recommendation,
      });
    } else if (
      tier.baselineTicketsPerMinute !== undefined &&
      Number.isFinite(tier.baselineTicketsPerMinute) &&
      tier.baselineTicketsPerMinute > 0 &&
      soldPercent < 60 &&
      ticketsPerMinute < tier.baselineTicketsPerMinute * 0.45
    ) {
      severity = "info";
      alerts.push({
        tierId: tier.tierId,
        tierName: tier.tierName,
        severity: "info",
        alertCode: "TIER_VELOCITY_SLOWDOWN",
        soldPercent,
        ticketsPerMinute,
        etaMinutesToSellOut,
        recommendedAction: "BOOST_PROMO_AND_RP_CAMPAIGN",
        recommendation: `Velocidad (${ticketsPerMinute} bol/min) por debajo del histórico (${roundTwoDecimals(tier.baselineTicketsPerMinute)} bol/min). Considera activar campaña CRM o metas RP.`,
      });
    }

    tiers.push({
      tierId: tier.tierId,
      tierName: tier.tierName,
      capacity,
      soldCount,
      heldCount,
      remainingCapacity,
      soldPercent,
      ticketsPerMinute,
      etaMinutesToSellOut,
      severity,
    });
  }

  alerts.sort((a, b) => {
    const rankDiff = SELLOUT_SEVERITY_RANK[b.severity] - SELLOUT_SEVERITY_RANK[a.severity];
    if (rankDiff !== 0) return rankDiff;
    return b.soldPercent - a.soldPercent;
  });

  const totalRemaining = Math.max(0, totalCapacity - totalSold - totalHeld);
  const overallSoldPercent =
    totalCapacity > 0 ? roundTwoDecimals(((totalSold + totalHeld) * 100) / totalCapacity) : 0;

  let overallStatus: "healthy" | "warning" | "critical" = "healthy";
  if (alerts.some((a) => a.severity === "critical")) {
    overallStatus = "critical";
  } else if (alerts.some((a) => a.severity === "warning")) {
    overallStatus = "warning";
  }

  return {
    eventId: input.eventId,
    eventTitle: input.eventTitle,
    evaluatedAtIso,
    overallStatus,
    totalCapacity,
    totalSold,
    totalHeld,
    totalRemaining,
    overallSoldPercent,
    aggregateTicketsPerMinute: roundTwoDecimals(aggregateTpmRaw),
    tiers,
    alerts,
  };
}

function isFailedPaymentStatus(status: PaymentAttemptStatus): boolean {
  return status === "declined" || status === "requires_payment_method" || status === "failed";
}

function isDisposableEmailDomain(rawEmail: string | undefined): boolean {
  if (!rawEmail) return false;
  const trimmed = rawEmail.trim().toLowerCase();
  const atIdx = trimmed.lastIndexOf("@");
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return false;
  const domain = trimmed.slice(atIdx + 1);
  return DISPOSABLE_EMAIL_DOMAINS.has(domain);
}

/**
 * Normaliza e irreversiblemente hashea una IP, subnet o fingerprint para que
 * jamás aparezca una dirección IP cruda en respuestas, alertas ni telemetría.
 */
async function resolveSafeActorIpHash(input: {
  readonly ipAddress?: string | undefined;
  readonly ipHash?: string | undefined;
  readonly subnetPrefix?: string | undefined;
  readonly fingerprintHash?: string | undefined;
  readonly saltScope: string;
}): Promise<string> {
  const existingHash = input.ipHash?.trim();
  if (existingHash && SAFE_HASH_TOKEN_RE.test(existingHash)) {
    return existingHash;
  }

  const rawSource =
    input.ipAddress?.trim() ||
    existingHash ||
    input.subnetPrefix?.trim() ||
    input.fingerprintHash?.trim() ||
    "anonymous_actor";
  const digest = await sha256Base64Url(`eventos-copilot-ip:${input.saltScope}:${rawSource}`);
  return `ip_${digest.slice(0, 22)}`;
}

async function hashOptionalToken(prefix: string, scope: string, raw: string | undefined): Promise<string | null> {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  const digest = await sha256Base64Url(`${prefix}:${scope}:${trimmed}`);
  return digest.slice(0, 22);
}

/**
 * Extrae y hashea únicamente los primeros 6 dígitos del BIN sin conservar jamás
 * ningún fragmento de PAN o BIN en claro.
 */
async function hashSafeBin(scope: string, rawBin: string | undefined): Promise<string | null> {
  if (!rawBin) return null;
  const digits = rawBin.replace(/\D/g, "");
  if (digits.length < 6) return null;
  const binPrefix = digits.slice(0, 6);
  const digest = await sha256Base64Url(`eventos-copilot-bin:${scope}:${binPrefix}`);
  return `bin_${digest.slice(0, 18)}`;
}

interface ActorPaymentBucket {
  readonly affectedIpHash: string;
  totalAttempts: number;
  failedAttempts: number;
  succeededAttempts: number;
  disposableEmailAttempts: number;
  microAmountAttempts: number;
  readonly distinctBins: Set<string>;
  readonly distinctCards: Set<string>;
  readonly distinctEmails: Set<string>;
}

interface ActorHoldBucket {
  readonly affectedIpHash: string;
  holdsCreated: number;
  convertedHolds: number;
  unconvertedHolds: number;
  totalHeldQty: number;
}

/**
 * Detector de anomalías de pagos (Card-Testing, BIN Enumeration y Hold Hoarding Bots)
 * sobre ventana deslizante configurable (default 5 minutos).
 *
 * Garantía estricta de privacidad y PCI-DSS:
 * - Ninguna IP en claro, correo electrónico, PAN ni BIN aparece en las alertas ni resúmenes.
 */
export async function detectPaymentAnomalies(
  input: AnomalyDetectionInput,
): Promise<AnomalyDetectionReport> {
  const windowMinutes = clampInt(
    input.windowMinutes ?? DEFAULT_ANOMALY_WINDOW_MINUTES,
    MIN_ANOMALY_WINDOW_MINUTES,
    MAX_ANOMALY_WINDOW_MINUTES,
  );
  const windowMs = windowMinutes * 60_000;

  // Determinar referencia temporal determinista: `nowIso` si existe, o el último evento válido
  let latestEventMs = 0;
  for (const attempt of input.paymentAttempts) {
    const t = Date.parse(attempt.occurredAtIso);
    if (!Number.isNaN(t) && t > latestEventMs) latestEventMs = t;
  }
  for (const hold of input.holdAttempts ?? []) {
    const t = Date.parse(hold.occurredAtIso);
    if (!Number.isNaN(t) && t > latestEventMs) latestEventMs = t;
  }

  const fallbackNowMs = latestEventMs > 0 ? latestEventMs : Date.now();
  const { iso: evaluatedAtIso, ms: nowMs } = resolveIsoTimestamp(input.nowIso, fallbackNowMs);
  const windowStartMs = nowMs - windowMs;
  const saltScope = `${input.organizationId}:${input.eventId ?? "org"}`;

  const paymentBuckets = new Map<string, ActorPaymentBucket>();
  let inspectedPaymentAttempts = 0;
  let globalFailed = 0;
  let globalSucceeded = 0;
  const globalDistinctBins = new Set<string>();
  const globalDistinctCards = new Set<string>();
  const globalDistinctEmails = new Set<string>();
  let globalDisposable = 0;
  let globalMicro = 0;

  for (const attempt of input.paymentAttempts) {
    const occurredMs = Date.parse(attempt.occurredAtIso);
    if (Number.isNaN(occurredMs) || occurredMs < windowStartMs || occurredMs > nowMs + 60_000) {
      continue;
    }
    inspectedPaymentAttempts += 1;

    const affectedIpHash = await resolveSafeActorIpHash({
      ipAddress: attempt.ipAddress,
      ipHash: attempt.ipHash,
      subnetPrefix: attempt.subnetPrefix,
      fingerprintHash: attempt.fingerprintHash,
      saltScope,
    });

    let bucket = paymentBuckets.get(affectedIpHash);
    if (!bucket) {
      bucket = {
        affectedIpHash,
        totalAttempts: 0,
        failedAttempts: 0,
        succeededAttempts: 0,
        disposableEmailAttempts: 0,
        microAmountAttempts: 0,
        distinctBins: new Set<string>(),
        distinctCards: new Set<string>(),
        distinctEmails: new Set<string>(),
      };
      paymentBuckets.set(affectedIpHash, bucket);
    }

    bucket.totalAttempts += 1;
    const isFailed = isFailedPaymentStatus(attempt.status);
    if (isFailed) {
      bucket.failedAttempts += 1;
      globalFailed += 1;
    } else if (attempt.status === "succeeded") {
      bucket.succeededAttempts += 1;
      globalSucceeded += 1;
    }

    if (
      Number.isSafeInteger(attempt.amountCents) &&
      attempt.amountCents > 0 &&
      attempt.amountCents <= MICRO_AMOUNT_THRESHOLD_CENTS
    ) {
      bucket.microAmountAttempts += 1;
      globalMicro += 1;
    }

    const binKey = await hashSafeBin(saltScope, attempt.cardBin);
    if (binKey) {
      bucket.distinctBins.add(binKey);
      globalDistinctBins.add(binKey);
    }

    const cardKey = await hashOptionalToken(
      "card",
      saltScope,
      attempt.cardFingerprint ?? (binKey ? `${binKey}:${attempt.attemptId ?? bucket.totalAttempts}` : undefined),
    );
    if (cardKey) {
      bucket.distinctCards.add(cardKey);
      globalDistinctCards.add(cardKey);
    }

    const emailKey = await hashOptionalToken(
      "email",
      saltScope,
      attempt.emailHash ?? attempt.buyerEmail,
    );
    if (emailKey) {
      bucket.distinctEmails.add(emailKey);
      globalDistinctEmails.add(emailKey);
    }

    if (isDisposableEmailDomain(attempt.buyerEmail)) {
      bucket.disposableEmailAttempts += 1;
      globalDisposable += 1;
    }
  }

  const holdBuckets = new Map<string, ActorHoldBucket>();
  let inspectedHoldAttempts = 0;

  for (const hold of input.holdAttempts ?? []) {
    const occurredMs = Date.parse(hold.occurredAtIso);
    if (Number.isNaN(occurredMs) || occurredMs < windowStartMs || occurredMs > nowMs + 60_000) {
      continue;
    }
    inspectedHoldAttempts += 1;

    const affectedIpHash = await resolveSafeActorIpHash({
      ipAddress: hold.ipAddress,
      ipHash: hold.ipHash,
      fingerprintHash: hold.fingerprintHash,
      saltScope,
    });

    let bucket = holdBuckets.get(affectedIpHash);
    if (!bucket) {
      bucket = {
        affectedIpHash,
        holdsCreated: 0,
        convertedHolds: 0,
        unconvertedHolds: 0,
        totalHeldQty: 0,
      };
      holdBuckets.set(affectedIpHash, bucket);
    }

    const safeQty = clampInt(hold.qty, 1, 500);
    bucket.holdsCreated += 1;
    bucket.totalHeldQty += safeQty;
    if (hold.convertedToPaid) {
      bucket.convertedHolds += 1;
    } else {
      bucket.unconvertedHolds += 1;
    }
  }

  const alerts: PaymentAnomalyAlert[] = [];

  for (const bucket of paymentBuckets.values()) {
    const failureRatePercent =
      bucket.totalAttempts > 0
        ? roundTwoDecimals((bucket.failedAttempts * 100) / bucket.totalAttempts)
        : 0;
    const holdStats = holdBuckets.get(bucket.affectedIpHash);

    const evidenceCounts: AnomalyEvidenceCounts = {
      totalAttempts: bucket.totalAttempts,
      failedAttempts: bucket.failedAttempts,
      succeededAttempts: bucket.succeededAttempts,
      failureRatePercent,
      distinctBins: bucket.distinctBins.size,
      distinctCards: bucket.distinctCards.size,
      distinctEmails: bucket.distinctEmails.size,
      disposableEmailAttempts: bucket.disposableEmailAttempts,
      microAmountAttempts: bucket.microAmountAttempts,
      holdsCreated: holdStats?.holdsCreated ?? 0,
      unconvertedHolds: holdStats?.unconvertedHolds ?? 0,
      totalHeldQty: holdStats?.totalHeldQty ?? 0,
      windowMinutes,
    };

    // Regla 1: BIN_ENUMERATION (múltiples BINs probados en ráfaga desde la misma IP/fingerprint)
    const isBinEnumeration =
      bucket.failedAttempts >= 4 &&
      bucket.distinctBins.size >= 3 &&
      failureRatePercent >= 75;

    if (isBinEnumeration) {
      const severity: AnomalySeverity =
        bucket.distinctBins.size >= 4 || bucket.failedAttempts >= 6 ? "critical" : "high";
      const recommendedAction: AnomalyRecommendedAction =
        severity === "critical" ? "BLOCK_IP_TEMPORARILY" : "REQUIRE_3DS";
      const alertDigest = await sha256Base64Url(
        `bin-enum:${saltScope}:${bucket.affectedIpHash}:${evaluatedAtIso}`,
      );

      alerts.push({
        alertId: `anom_${alertDigest.slice(0, 16)}`,
        severity,
        ruleCode: "BIN_ENUMERATION",
        recommendedAction,
        affectedIpHash: bucket.affectedIpHash,
        evidenceCounts,
        summary: `Enumeración de ${bucket.distinctBins.size} BINs distintos con ${bucket.failedAttempts}/${bucket.totalAttempts} pagos fallidos (${failureRatePercent}%) en ${windowMinutes} min.`,
        detectedAtIso: evaluatedAtIso,
      });
    }

    // Regla 2: CARD_TESTING_BURST (ráfaga de fallos, múltiples tarjetas o correos desechables)
    const isBurstByFailures =
      bucket.failedAttempts >= 5 &&
      (failureRatePercent >= 80 ||
        bucket.distinctCards.size >= 3 ||
        bucket.distinctBins.size >= 3);
    const isBurstByDisposableMicro =
      bucket.failedAttempts >= 4 &&
      bucket.distinctEmails.size >= 3 &&
      (bucket.disposableEmailAttempts >= 3 || bucket.microAmountAttempts >= 4);

    if (isBurstByFailures || isBurstByDisposableMicro) {
      const severity: AnomalySeverity =
        bucket.failedAttempts >= 8 ||
        (bucket.failedAttempts >= 5 && bucket.distinctCards.size >= 4) ||
        (bucket.failedAttempts >= 5 && failureRatePercent >= 90) ||
        (bucket.disposableEmailAttempts >= 4 && bucket.failedAttempts >= 5)
          ? "critical"
          : "high";
      const recommendedAction: AnomalyRecommendedAction =
        severity === "critical"
          ? "BLOCK_IP_TEMPORARILY"
          : bucket.disposableEmailAttempts >= 3
            ? "STEP_UP_TURNSTILE"
            : "REQUIRE_3DS";
      const alertDigest = await sha256Base64Url(
        `card-burst:${saltScope}:${bucket.affectedIpHash}:${evaluatedAtIso}`,
      );

      alerts.push({
        alertId: `anom_${alertDigest.slice(0, 16)}`,
        severity,
        ruleCode: "CARD_TESTING_BURST",
        recommendedAction,
        affectedIpHash: bucket.affectedIpHash,
        evidenceCounts,
        summary: `Ráfaga de card-testing detectada: ${bucket.failedAttempts} fallos de ${bucket.totalAttempts} intentos (${failureRatePercent}%) en ${windowMinutes} min (${bucket.distinctCards.size} tarjetas, ${bucket.distinctEmails.size} correos).`,
        detectedAtIso: evaluatedAtIso,
      });
    }
  }

  // Regla 3: HOLD_HOARDING_BOT (acaparamiento de inventario sin conversión a pago)
  for (const holdBucket of holdBuckets.values()) {
    const conversionRate =
      holdBucket.holdsCreated > 0 ? holdBucket.convertedHolds / holdBucket.holdsCreated : 1;
    const isHoarding =
      (holdBucket.unconvertedHolds >= 6 && conversionRate <= 0.1) ||
      (holdBucket.totalHeldQty >= 24 && holdBucket.convertedHolds === 0);

    if (!isHoarding) continue;

    const paymentStats = paymentBuckets.get(holdBucket.affectedIpHash);
    const totalAttempts = paymentStats?.totalAttempts ?? 0;
    const failedAttempts = paymentStats?.failedAttempts ?? 0;
    const failureRatePercent =
      totalAttempts > 0 ? roundTwoDecimals((failedAttempts * 100) / totalAttempts) : 0;

    const severity: AnomalySeverity =
      holdBucket.unconvertedHolds >= 12 || holdBucket.totalHeldQty >= 40
        ? "critical"
        : holdBucket.unconvertedHolds >= 8
          ? "high"
          : "medium";
    const recommendedAction: AnomalyRecommendedAction =
      severity === "critical" ? "BLOCK_IP_TEMPORARILY" : "STEP_UP_TURNSTILE";
    const alertDigest = await sha256Base64Url(
      `hold-hoard:${saltScope}:${holdBucket.affectedIpHash}:${evaluatedAtIso}`,
    );

    alerts.push({
      alertId: `anom_${alertDigest.slice(0, 16)}`,
      severity,
      ruleCode: "HOLD_HOARDING_BOT",
      recommendedAction,
      affectedIpHash: holdBucket.affectedIpHash,
      evidenceCounts: {
        totalAttempts,
        failedAttempts,
        succeededAttempts: paymentStats?.succeededAttempts ?? 0,
        failureRatePercent,
        distinctBins: paymentStats?.distinctBins.size ?? 0,
        distinctCards: paymentStats?.distinctCards.size ?? 0,
        distinctEmails: paymentStats?.distinctEmails.size ?? 0,
        disposableEmailAttempts: paymentStats?.disposableEmailAttempts ?? 0,
        microAmountAttempts: paymentStats?.microAmountAttempts ?? 0,
        holdsCreated: holdBucket.holdsCreated,
        unconvertedHolds: holdBucket.unconvertedHolds,
        totalHeldQty: holdBucket.totalHeldQty,
        windowMinutes,
      },
      summary: `Posible bot de acaparamiento de inventario: ${holdBucket.unconvertedHolds}/${holdBucket.holdsCreated} holds sin conversión (${holdBucket.totalHeldQty} boletos bloqueados) en ${windowMinutes} min.`,
      detectedAtIso: evaluatedAtIso,
    });
  }

  // Regla 4 (Threat Model T6): Card-testing distribuido a nivel evento (>25% fallos en >=10 intentos sin alerta individual)
  const hasPerIpPaymentAlert = alerts.some(
    (a) => a.ruleCode === "CARD_TESTING_BURST" || a.ruleCode === "BIN_ENUMERATION",
  );
  if (!hasPerIpPaymentAlert && inspectedPaymentAttempts >= 10) {
    const globalFailureRate = roundTwoDecimals((globalFailed * 100) / inspectedPaymentAttempts);
    if (globalFailureRate > 25 && globalFailed >= 6) {
      const severity: AnomalySeverity = globalFailureRate >= 60 ? "critical" : "high";
      const cohortDigest = await sha256Base64Url(
        `distributed-cohort:${saltScope}:${evaluatedAtIso}`,
      );
      const alertDigest = await sha256Base64Url(
        `distributed-burst:${saltScope}:${evaluatedAtIso}`,
      );

      alerts.push({
        alertId: `anom_${alertDigest.slice(0, 16)}`,
        severity,
        ruleCode: "CARD_TESTING_BURST",
        recommendedAction: "STEP_UP_TURNSTILE",
        affectedIpHash: `ip_cohort_${cohortDigest.slice(0, 16)}`,
        evidenceCounts: {
          totalAttempts: inspectedPaymentAttempts,
          failedAttempts: globalFailed,
          succeededAttempts: globalSucceeded,
          failureRatePercent: globalFailureRate,
          distinctBins: globalDistinctBins.size,
          distinctCards: globalDistinctCards.size,
          distinctEmails: globalDistinctEmails.size,
          disposableEmailAttempts: globalDisposable,
          microAmountAttempts: globalMicro,
          holdsCreated: inspectedHoldAttempts,
          unconvertedHolds: 0,
          totalHeldQty: 0,
          windowMinutes,
        },
        summary: `Anomalía distribuida T6: ${globalFailed}/${inspectedPaymentAttempts} pagos fallidos (${globalFailureRate}%) en ${windowMinutes} min. Escalar desafío Turnstile.`,
        detectedAtIso: evaluatedAtIso,
      });
    }
  }

  alerts.sort((a, b) => {
    const rankDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (rankDiff !== 0) return rankDiff;
    return b.evidenceCounts.failedAttempts - a.evidenceCounts.failedAttempts;
  });

  let riskLevel: "low" | "medium" | "high" | "critical" = "low";
  if (alerts.some((a) => a.severity === "critical")) {
    riskLevel = "critical";
  } else if (alerts.some((a) => a.severity === "high")) {
    riskLevel = "high";
  } else if (alerts.length > 0) {
    riskLevel = "medium";
  }

  return {
    organizationId: input.organizationId,
    eventId: input.eventId ?? null,
    evaluatedAtIso,
    windowMinutes,
    inspectedPaymentAttempts,
    inspectedHoldAttempts,
    riskLevel,
    alerts,
  };
}
