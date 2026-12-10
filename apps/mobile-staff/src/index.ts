/**
 * F1-012 (🔴 Tier Rojo) — Punto de entrada público de `@eventos/mobile-staff`.
 * Exporta únicamente la superficie consumida por la app Expo y las pruebas offline-first (`knip` = 0).
 */

export {
  InMemoryWalStaffStore,
  SQLITE_WAL_PRAGMAS,
  STAFF_SQLITE_SCHEMA_SQL,
  type AtomicCheckInInput,
  type AtomicCheckInResult,
  type CashlessOfflineOutboxStoreRecord,
  type CashlessOutboxSyncState,
  type CashlessWalletSnapshotRecord,
  type EventManifestMetadata,
  type LoadManifestBatchInput,
  type LoadManifestBatchResult,
  type LocalTicketKind,
  type LocalTicketRecord,
  type LocalTicketStatus,
  type ManifestTicketInput,
  type RevokedNonceInput,
  type RevokedNonceRecord,
  type ScanJournalEntry,
  type ScanSyncState,
  type ServerTicketCheckInUpdate,
  type SqliteWalDriver,
  type SyncCheckpoint,
  type SyncOutcomePatch,
} from "./db/sqlite-wal-store";

export {
  OfflineTicketVerifier,
  type OfflineScanInput,
  type OfflineVerificationResult,
} from "./crypto/offline-verifier";

export {
  StaffSyncHttpError,
  compareScanPrecedence,
  computeBoundedBackoffMs,
  createHttpStaffSyncTransport,
  pullManifestDelta,
  resolveMultiDoorScanConflict,
  syncPendingScans,
  type BackoffOptions,
  type MultiDoorConflictAlert,
  type MultiDoorConflictResolution,
  type MultiDoorScanCandidate,
  type PullManifestDeltaInput,
  type PullManifestDeltaReport,
  type RemoteManifestDeltaResponse,
  type RemoteScanSyncItemPayload,
  type RemoteScanSyncItemResult,
  type RemoteScanSyncResponse,
  type StaffSyncTransport,
  type SyncPendingScansInput,
  type SyncPendingScansReport,
} from "./sync/delta-sync";

export {
  SCANNER_EASE_OUT_BEZIER,
  SCANNER_FEEDBACK_TRANSITION_MS,
  SCANNER_REDUCED_MOTION_TRANSITION_MS,
  SCANNER_STATUS_COLORS,
  VISION_CAMERA_FRAME_BUDGET_MS,
  VISION_CAMERA_TARGET_FPS,
  VisionCameraScannerController,
  type ExpoHapticNotificationType,
  type HapticsAdapter,
  type ScannerFrameHandlingResult,
  type ScannerTransitionSpec,
  type ScannerVisualState,
  type VisionCameraFrameDetection,
  type VisionCameraScannerOptions,
  type VisionCameraScannerSnapshot,
} from "./scanner/vision-camera-scanner";

export * from "./cashless-pos/index";
export * from "./box-office/index";
