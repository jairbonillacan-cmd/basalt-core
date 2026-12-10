/**
 * F3-001 (🔴 Tier Rojo) — Punto de entrada del módulo POS Barra Cashless Offline-First (`apps/mobile-staff/src/cashless-pos`).
 */

export {
  CASHLESS_POS_MAX_SYNC_BATCH,
  CASHLESS_POS_SQLITE_SCHEMA_SQL,
  CashlessPosEngine,
  OFFLINE_CASHLESS_MAX_CAP_CENTS,
  OFFLINE_CASHLESS_MAX_TX_COUNT,
  POS_EASE_OUT_BEZIER,
  POS_FEEDBACK_TRANSITION_MS,
  POS_REDUCED_MOTION_TRANSITION_MS,
  calculateBarMenuTotalCents,
  verifyOfflineDebitDeviceSignature,
  type CashlessOfflineOutboxRecord,
  type CashlessPosChargeInput,
  type CashlessPosChargeResult,
  type CashlessPosDeviceKeyStorage,
  type CashlessPosEngineOptions,
  type CashlessPosErrorCode,
  type CashlessPosFeedbackSpec,
  type CashlessPosFlushReport,
  type CashlessPosMenuItemInput,
  type CashlessPosOfflineDebitSyncPayload,
  type CashlessPosOfflineSyncServerOutcome,
  type CashlessPosOnlineDebitRequest,
  type CashlessPosOnlineDebitResponse,
  type CashlessPosTransport,
  type CashlessTicketOfflineQuota,
  type PersistedPosDeviceKeyMaterial,
} from "./cashless-pos-engine";
