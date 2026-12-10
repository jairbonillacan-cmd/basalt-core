/**
 * F1-012 (🔴 Tier Rojo) — Motor de Sync Delta Bidireccional Multi-Puerta y Resolución Determinista de Conflictos.
 *
 * Cumple RF-12 y ADR-007:
 * - Resolución determinista con orden total estricto sobre la tupla `(scannedAtMs, deviceId, scanId)`:
 *   el ganador único es SIEMPRE idéntico sin importar el orden en que reconecten Puerta A y Puerta B.
 * - Backoff acotado con jitter CSPRNG (`crypto.getRandomValues`, cero `Math.random()`).
 * - Deduplicación por `scanId` y conciliación retroactiva de alertas para el supervisor cuando
 *   otra puerta tuvo un escaneo offline legítimamente anterior.
 */

import type {
  ManifestTicketInput,
  RevokedNonceInput,
  ServerTicketCheckInUpdate,
  SqliteWalDriver,
} from "../db/sqlite-wal-store";
import type { OfflineTicketVerifier } from "../crypto/offline-verifier";

export interface MultiDoorScanCandidate {
  readonly scanId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly deviceId: string;
  readonly gateName: string;
  readonly scannedAtMs: number;
}

export interface MultiDoorConflictAlert {
  readonly scanId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly deviceId: string;
  readonly gateName: string;
  readonly scannedAtMs: number;
  readonly scannedAtIso: string;
  readonly status: "DUPLICATE_CONFLICT";
  readonly winnerScanId: string;
  readonly winnerDeviceId: string;
  readonly winnerGateName: string;
  readonly winnerScannedAtMs: number;
  readonly winnerScannedAtIso: string;
}

export interface MultiDoorConflictResolution {
  readonly qrNonce: string;
  readonly ticketId: string;
  readonly winner: MultiDoorScanCandidate & {
    readonly status: "ACCEPTED";
    readonly scannedAtIso: string;
  };
  readonly conflicts: readonly MultiDoorConflictAlert[];
}

/**
 * Comparador de orden total determinista sobre `(scannedAtMs, deviceId, scanId)`.
 * Usa comparación lexicográfica por código UTF-16 (independiente de locale ICU).
 */
export function compareScanPrecedence(
  a: Pick<MultiDoorScanCandidate, "scannedAtMs" | "deviceId" | "scanId">,
  b: Pick<MultiDoorScanCandidate, "scannedAtMs" | "deviceId" | "scanId">,
): number {
  if (a.scannedAtMs !== b.scannedAtMs) {
    return a.scannedAtMs < b.scannedAtMs ? -1 : 1;
  }
  if (a.deviceId !== b.deviceId) {
    return a.deviceId < b.deviceId ? -1 : 1;
  }
  if (a.scanId !== b.scanId) {
    return a.scanId < b.scanId ? -1 : 1;
  }
  return 0;
}

/**
 * Resuelve de manera 100% determinista un conjunto de escaneos concurrentes offline del mismo `qrNonce`.
 * - Ganador único: mínimo `(scannedAtMs, deviceId, scanId)` -> `ACCEPTED`.
 * - Resto de puertas: `DUPLICATE_CONFLICT` con metadata completa del ganador para alerta al supervisor.
 */
export function resolveMultiDoorScanConflict(
  candidates: readonly MultiDoorScanCandidate[],
): MultiDoorConflictResolution {
  if (candidates.length === 0) {
    throw new RangeError("resolveMultiDoorScanConflict requiere al menos 1 escaneo candidato.");
  }

  const first = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    const item = candidates[i]!;
    if (item.qrNonce !== first.qrNonce) {
      throw new RangeError("Todos los candidatos de conflicto deben compartir el mismo qrNonce.");
    }
  }

  // Deduplicar por scanId antes de ordenar
  const uniqueByScanId = new Map<string, MultiDoorScanCandidate>();
  for (const candidate of candidates) {
    if (!uniqueByScanId.has(candidate.scanId)) {
      uniqueByScanId.set(candidate.scanId, candidate);
    }
  }

  const sorted = Array.from(uniqueByScanId.values()).sort(compareScanPrecedence);
  const winnerRaw = sorted[0]!;
  const winnerScannedAtIso = new Date(winnerRaw.scannedAtMs).toISOString();

  const conflicts: MultiDoorConflictAlert[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const loser = sorted[i]!;
    conflicts.push({
      scanId: loser.scanId,
      ticketId: loser.ticketId,
      qrNonce: loser.qrNonce,
      deviceId: loser.deviceId,
      gateName: loser.gateName,
      scannedAtMs: loser.scannedAtMs,
      scannedAtIso: new Date(loser.scannedAtMs).toISOString(),
      status: "DUPLICATE_CONFLICT",
      winnerScanId: winnerRaw.scanId,
      winnerDeviceId: winnerRaw.deviceId,
      winnerGateName: winnerRaw.gateName,
      winnerScannedAtMs: winnerRaw.scannedAtMs,
      winnerScannedAtIso,
    });
  }

  return {
    qrNonce: winnerRaw.qrNonce,
    ticketId: winnerRaw.ticketId,
    winner: {
      ...winnerRaw,
      status: "ACCEPTED",
      scannedAtIso: winnerScannedAtIso,
    },
    conflicts,
  };
}

export interface BackoffOptions {
  readonly baseDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
}

/**
 * Backoff exponencial acotado con full-jitter CSPRNG (cero `Math.random()`).
 */
export function computeBoundedBackoffMs(attempt: number, options: BackoffOptions = {}): number {
  const safeAttempt = Math.max(0, Math.min(Math.floor(attempt), 16));
  const baseDelayMs = Math.max(50, options.baseDelayMs ?? 250);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 15_000);
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** safeAttempt);

  const randBuf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(randBuf);
  const fraction = (randBuf[0] ?? 0) / 0x1_0000_0000;
  return Math.max(baseDelayMs, Math.min(maxDelayMs, Math.floor(baseDelayMs + (cap - baseDelayMs) * fraction)));
}

export interface RemoteScanSyncItemPayload {
  readonly scanId: string;
  readonly ticketId: string;
  readonly qrNonce: string;
  readonly qrPayload: string;
  readonly scannedAtMs: number;
  readonly gateName: string;
  readonly offlineMode: boolean;
}

export type RemoteScanSyncItemResult =
  | {
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly status: "ACCEPTED";
    }
  | {
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly status: "DUPLICATE_CONFLICT";
      readonly winnerScanId: string;
      readonly winnerDeviceId: string;
      readonly winnerGateName: string;
      readonly winnerScannedAtMs: number;
      readonly winnerScannedAtIso: string;
    }
  | {
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly status: "REVOKED_TICKET";
      readonly revokedAtMs: number;
      readonly revokeReason: string;
    }
  | {
      readonly scanId: string;
      readonly ticketId: string;
      readonly qrNonce: string;
      readonly status: "UNKNOWN_TICKET";
    };

export interface RemoteScanSyncResponse {
  readonly eventId: string;
  readonly results: readonly RemoteScanSyncItemResult[];
  readonly serverUpdates: readonly ServerTicketCheckInUpdate[];
  readonly revokedNonces: readonly RevokedNonceInput[];
  readonly nextCursor: string;
  readonly hasMore?: boolean | undefined;
  readonly serverTimeMs: number;
}

export interface RemoteManifestDeltaResponse {
  readonly eventId: string;
  readonly eventTitle: string;
  readonly keyVersion: number;
  readonly publicKeySpkiB64Url: string;
  readonly publicKeysByVersion: Readonly<Record<number, string>>;
  readonly cursor: string;
  readonly nextCursor: string;
  readonly hasMore: boolean;
  readonly serverTimeMs: number;
  readonly tickets: readonly ManifestTicketInput[];
  readonly revokedNonces: readonly RevokedNonceInput[];
}

export interface StaffSyncTransport {
  pushScanBatch(input: {
    readonly eventId: string;
    readonly deviceId: string;
    readonly token: string;
    readonly cursor: string;
    readonly scans: readonly RemoteScanSyncItemPayload[];
    readonly signal?: AbortSignal | undefined;
  }): Promise<RemoteScanSyncResponse>;

  fetchManifestDelta(input: {
    readonly eventId: string;
    readonly deviceId: string;
    readonly token: string;
    readonly cursor: string;
    readonly limit?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<RemoteManifestDeltaResponse>;
}

export class StaffSyncHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number, message: string, retryable: boolean) {
    super(message);
    this.name = "StaffSyncHttpError";
    this.status = status;
    this.retryable = retryable;
  }
}

export function createHttpStaffSyncTransport(options: {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly timeoutMs?: number | undefined;
}): StaffSyncTransport {
  const normalizedBase = options.baseUrl.replace(/\/+$/, "");
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;

  return {
    async pushScanBatch(input): Promise<RemoteScanSyncResponse> {
      const response = await fetchFn(
        `${normalizedBase}/api/v1/staff/events/${encodeURIComponent(input.eventId)}/scans/sync`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${input.token}`,
            "X-Staff-Device-Id": input.deviceId,
          },
          body: JSON.stringify({
            cursor: input.cursor,
            scans: input.scans,
          }),
          signal: input.signal
            ? AbortSignal.any([AbortSignal.timeout(timeoutMs), input.signal])
            : AbortSignal.timeout(timeoutMs),
        },
      );
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        throw new StaffSyncHttpError(
          response.status,
          `Staff scan sync failed with HTTP ${response.status}`,
          retryable,
        );
      }
      return (await response.json()) as RemoteScanSyncResponse;
    },

    async fetchManifestDelta(input): Promise<RemoteManifestDeltaResponse> {
      const params = new URLSearchParams({ cursor: input.cursor });
      if (input.limit !== undefined) {
        params.set("limit", String(input.limit));
      }
      const response = await fetchFn(
        `${normalizedBase}/api/v1/staff/events/${encodeURIComponent(input.eventId)}/manifest?${params.toString()}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${input.token}`,
            "X-Staff-Device-Id": input.deviceId,
          },
          signal: input.signal
            ? AbortSignal.any([AbortSignal.timeout(timeoutMs), input.signal])
            : AbortSignal.timeout(timeoutMs),
        },
      );
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        throw new StaffSyncHttpError(
          response.status,
          `Staff manifest delta failed with HTTP ${response.status}`,
          retryable,
        );
      }
      return (await response.json()) as RemoteManifestDeltaResponse;
    },
  };
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error("Sync operation aborted");
  err.name = "AbortError";
  return err;
}

function isRetryableTransportError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return false;
  }
  if (err instanceof StaffSyncHttpError) {
    return err.retryable;
  }
  if (err instanceof SyntaxError || err instanceof RangeError) {
    return false;
  }
  if (err instanceof Error && err.name === "AbortError") {
    return false;
  }
  return true;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timerId);
      reject(createAbortError(signal!));
    };
    const timerId = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runWithBoundedRetry<T>(
  operation: () => Promise<T>,
  options: {
    readonly maxRetries: number;
    readonly baseDelayMs?: number | undefined;
    readonly maxDelayMs?: number | undefined;
    readonly sleep?: ((ms: number) => Promise<void>) | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<{ readonly value: T; readonly attempts: number }> {
  const sleepFn = options.sleep ?? ((ms: number) => sleepAbortable(ms, options.signal));

  let attempt = 0;
  for (;;) {
    if (options.signal?.aborted) {
      throw createAbortError(options.signal);
    }
    attempt += 1;
    try {
      const value = await operation();
      return { value, attempts: attempt };
    } catch (err) {
      if (attempt > options.maxRetries || !isRetryableTransportError(err, options.signal)) {
        throw err;
      }
      const delayMs = computeBoundedBackoffMs(attempt - 1, {
        baseDelayMs: options.baseDelayMs,
        maxDelayMs: options.maxDelayMs,
      });
      await sleepFn(delayMs);
    }
  }
}

export interface SyncPendingScansInput {
  readonly store: SqliteWalDriver;
  readonly transport: StaffSyncTransport;
  readonly eventId: string;
  readonly deviceId: string;
  readonly token: string;
  readonly verifier?: OfflineTicketVerifier | undefined;
  readonly batchSize?: number | undefined;
  readonly maxDrainPages?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly baseDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SyncPendingScansReport {
  readonly eventId: string;
  readonly sentCount: number;
  readonly acceptedCount: number;
  readonly conflictCount: number;
  readonly revokedCount: number;
  readonly unknownCount: number;
  readonly supervisorAlerts: readonly MultiDoorConflictAlert[];
  readonly cursor: string;
  readonly attempts: number;
}

/**
 * Envía en lote los escaneos pendientes del diario WAL (`pending_sync`) con deduplicación por `scanId`,
 * backoff acotado y conciliación de deltas multi-puerta recibidos del servidor.
 */
export async function syncPendingScans(
  input: SyncPendingScansInput,
): Promise<SyncPendingScansReport> {
  const batchSize = Math.max(1, Math.min(input.batchSize ?? 500, 500));
  const pending = input.store.getPendingScans(input.eventId, batchSize);
  const currentCursor = input.store.getSyncCheckpoint(input.eventId)?.cursor ?? "0";

  // Deduplicar estrictamente por scanId antes de emitir la solicitud
  const dedupedScans: RemoteScanSyncItemPayload[] = [];
  const seenIds = new Set<string>();
  const pendingByScanId = new Map<string, { gateName: string; scannedAtMs: number }>();

  for (const row of pending) {
    if (seenIds.has(row.scanId)) continue;
    seenIds.add(row.scanId);
    pendingByScanId.set(row.scanId, { gateName: row.gateName, scannedAtMs: row.scannedAtMs });
    dedupedScans.push({
      scanId: row.scanId,
      ticketId: row.ticketId,
      qrNonce: row.qrNonce,
      qrPayload: row.qrPayload,
      scannedAtMs: row.scannedAtMs,
      gateName: row.gateName,
      offlineMode: row.offlineMode,
    });
  }

  const { value: response, attempts } = await runWithBoundedRetry(
    () =>
      input.transport.pushScanBatch({
        eventId: input.eventId,
        deviceId: input.deviceId,
        token: input.token,
        cursor: currentCursor,
        scans: dedupedScans,
        signal: input.signal,
      }),
    {
      maxRetries: input.maxRetries ?? 3,
      baseDelayMs: input.baseDelayMs,
      maxDelayMs: input.maxDelayMs,
      sleep: input.sleep,
      signal: input.signal,
    },
  );

  if (response.eventId !== input.eventId) {
    throw new StaffSyncHttpError(
      502,
      `SYNC_EVENT_MISMATCH: expected eventId ${input.eventId}, received ${response.eventId}`,
      false,
    );
  }

  let acceptedCount = 0;
  let conflictCount = 0;
  let revokedCount = 0;
  let unknownCount = 0;
  const supervisorAlerts: MultiDoorConflictAlert[] = [];
  const alertedScanIds = new Set<string>();

  for (const item of response.results) {
    if (item.status === "ACCEPTED") {
      acceptedCount += 1;
      input.store.applyServerSyncOutcome(input.eventId, {
        scanId: item.scanId,
        syncState: "synced_accepted",
      });
      continue;
    }

    if (item.status === "DUPLICATE_CONFLICT") {
      conflictCount += 1;
      input.store.applyServerSyncOutcome(input.eventId, {
        scanId: item.scanId,
        syncState: "synced_conflict",
        conflictWinner: {
          scanId: item.winnerScanId,
          deviceId: item.winnerDeviceId,
          gateName: item.winnerGateName,
          scannedAtMs: item.winnerScannedAtMs,
        },
      });
      const localMeta = pendingByScanId.get(item.scanId);
      const localScannedAtMs = localMeta?.scannedAtMs ?? response.serverTimeMs;
      alertedScanIds.add(item.scanId);
      supervisorAlerts.push({
        scanId: item.scanId,
        ticketId: item.ticketId,
        qrNonce: item.qrNonce,
        deviceId: input.deviceId,
        gateName: localMeta?.gateName ?? "Puerta local",
        scannedAtMs: localScannedAtMs,
        scannedAtIso: new Date(localScannedAtMs).toISOString(),
        status: "DUPLICATE_CONFLICT",
        winnerScanId: item.winnerScanId,
        winnerDeviceId: item.winnerDeviceId,
        winnerGateName: item.winnerGateName,
        winnerScannedAtMs: item.winnerScannedAtMs,
        winnerScannedAtIso: item.winnerScannedAtIso,
      });
      continue;
    }

    if (item.status === "REVOKED_TICKET") {
      revokedCount += 1;
      input.store.applyServerSyncOutcome(input.eventId, {
        scanId: item.scanId,
        syncState: "synced_revoked",
      });
      continue;
    }

    unknownCount += 1;
    input.store.applyServerSyncOutcome(input.eventId, {
      scanId: item.scanId,
      syncState: "synced_rejected",
    });
  }

  // Aplicar actualizaciones de otras puertas + revocaciones y actualizar checkpoint
  const newlyDisplaced = input.store.applyServerTicketUpdates(
    input.eventId,
    response.serverUpdates,
    response.revokedNonces,
    response.nextCursor,
    response.serverTimeMs,
  );

  // Emitir alerta al supervisor únicamente por conflictos recién desplazados retroactivamente
  for (const journalRow of newlyDisplaced) {
    if (
      journalRow.deviceId === input.deviceId &&
      journalRow.conflictWinnerDeviceId !== null &&
      journalRow.conflictWinnerScannedAtMs !== null &&
      !alertedScanIds.has(journalRow.scanId)
    ) {
      alertedScanIds.add(journalRow.scanId);
      supervisorAlerts.push({
        scanId: journalRow.scanId,
        ticketId: journalRow.ticketId,
        qrNonce: journalRow.qrNonce,
        deviceId: journalRow.deviceId,
        gateName: journalRow.gateName,
        scannedAtMs: journalRow.scannedAtMs,
        scannedAtIso: new Date(journalRow.scannedAtMs).toISOString(),
        status: "DUPLICATE_CONFLICT",
        winnerScanId: journalRow.conflictWinnerScanId ?? "",
        winnerDeviceId: journalRow.conflictWinnerDeviceId,
        winnerGateName: journalRow.conflictWinnerGateName ?? "Puerta ganadora",
        winnerScannedAtMs: journalRow.conflictWinnerScannedAtMs,
        winnerScannedAtIso: new Date(journalRow.conflictWinnerScannedAtMs).toISOString(),
      });
    }
  }

  // AUD2-06: Si el servidor indicó hasMore === true (>2,000 actualizaciones/revocaciones pendientes),
  // drenar automáticamente el resto de páginas vía pullManifestDelta para no perder ninguna revocación.
  let finalCursor = response.nextCursor;
  if (response.hasMore === true) {
    const drainMaxPages = Math.max(1, Math.min(input.maxDrainPages ?? 25, 100));
    let drainRemaining = true;
    let totalDrainedPages = 0;
    while (drainRemaining && totalDrainedPages < drainMaxPages) {
      const prevCursor = finalCursor;
      const drain = await pullManifestDelta({
        store: input.store,
        transport: input.transport,
        eventId: input.eventId,
        deviceId: input.deviceId,
        token: input.token,
        verifier: input.verifier,
        maxPages: drainMaxPages - totalDrainedPages,
        maxRetries: input.maxRetries,
        baseDelayMs: input.baseDelayMs,
        maxDelayMs: input.maxDelayMs,
        sleep: input.sleep,
        signal: input.signal,
      });
      totalDrainedPages += drain.pagesFetched;
      finalCursor = drain.cursor;
      drainRemaining = drain.hasMore && drain.cursor !== prevCursor;
    }
  }

  return {
    eventId: input.eventId,
    sentCount: dedupedScans.length,
    acceptedCount,
    conflictCount,
    revokedCount,
    unknownCount,
    supervisorAlerts,
    cursor: finalCursor,
    attempts,
  };
}

export interface PullManifestDeltaInput {
  readonly store: SqliteWalDriver;
  readonly transport: StaffSyncTransport;
  readonly eventId: string;
  readonly deviceId: string;
  readonly token: string;
  readonly verifier?: OfflineTicketVerifier | undefined;
  readonly pageSize?: number | undefined;
  readonly maxPages?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly baseDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PullManifestDeltaReport {
  readonly eventId: string;
  readonly pagesFetched: number;
  readonly ticketsLoaded: number;
  readonly revokedLoaded: number;
  readonly cursor: string;
  readonly hasMore: boolean;
}

/**
 * Descarga incremental (delta por cursor) del manifiesto de boletos, llaves públicas SPKI y
 * nonces revocados, persistiendo cada página atómicamente en el store WAL.
 */
export async function pullManifestDelta(
  input: PullManifestDeltaInput,
): Promise<PullManifestDeltaReport> {
  const maxPages = Math.max(1, Math.min(input.maxPages ?? 25, 100));
  let cursor = input.store.getSyncCheckpoint(input.eventId)?.cursor ?? "0";
  let pagesFetched = 0;
  let ticketsLoaded = 0;
  let revokedLoaded = 0;
  let hasMore = false;

  while (pagesFetched < maxPages) {
    if (input.signal?.aborted) {
      throw createAbortError(input.signal);
    }
    const requestCursor = cursor;
    const { value: page } = await runWithBoundedRetry(
      () =>
        input.transport.fetchManifestDelta({
          eventId: input.eventId,
          deviceId: input.deviceId,
          token: input.token,
          cursor: requestCursor,
          limit: input.pageSize,
          signal: input.signal,
        }),
      {
        maxRetries: input.maxRetries ?? 3,
        baseDelayMs: input.baseDelayMs,
        maxDelayMs: input.maxDelayMs,
        sleep: input.sleep,
        signal: input.signal,
      },
    );

    if (page.eventId !== input.eventId) {
      throw new StaffSyncHttpError(
        502,
        `MANIFEST_EVENT_MISMATCH: expected eventId ${input.eventId}, received ${page.eventId}`,
        false,
      );
    }

    const batchRes = input.store.loadManifestBatch({
      eventId: input.eventId,
      eventTitle: page.eventTitle,
      activeKeyVersion: page.keyVersion,
      publicKeysByVersion: page.publicKeysByVersion,
      cursor: page.nextCursor,
      tickets: page.tickets,
      revokedNonces: page.revokedNonces,
      updatedAtMs: page.serverTimeMs,
    });

    pagesFetched += 1;
    ticketsLoaded += batchRes.ticketsUpserted;
    revokedLoaded += batchRes.revokedUpserted;
    hasMore = page.hasMore;

    // Protección anti-bucle infinito si el servidor no avanza cursor cuando reporta hasMore
    if (page.nextCursor === cursor) {
      break;
    }
    cursor = page.nextCursor;
    if (!hasMore) {
      break;
    }
  }

  if (input.verifier) {
    await input.verifier.primeEventPublicKeys(input.eventId);
  }

  return {
    eventId: input.eventId,
    pagesFetched,
    ticketsLoaded,
    revokedLoaded,
    cursor,
    hasMore,
  };
}
