/**
 * F3-002 (🟡 Tier Amarillo) — Punto de entrada del módulo Taquilla Presencial (Box Office) en `@eventos/mobile-staff`.
 */

export {
  MOBILE_ESC_POS_ALIGN_CENTER,
  MOBILE_ESC_POS_ALIGN_LEFT,
  MOBILE_ESC_POS_BOLD_OFF,
  MOBILE_ESC_POS_BOLD_ON,
  MOBILE_ESC_POS_FEED_3,
  MOBILE_ESC_POS_INIT,
  MOBILE_ESC_POS_PARTIAL_CUT,
  MOBILE_ESC_POS_QR_PREFIX,
  buildMobileEscPosReceipt,
  containsMobileEscPosSequence,
  sanitizeMobileEscPosText,
  type MobileEscPosPaperCols,
  type MobileEscPosReceiptArtifact,
  type MobileEscPosReceiptInput,
} from "./escpos-receipt";

export {
  MOBILE_BOX_OFFICE_EASE_OUT_BEZIER,
  MOBILE_BOX_OFFICE_PRESS_DURATION_MS,
  MOBILE_BOX_OFFICE_REDUCED_DURATION_MS,
  MobileBoxOfficeController,
  buildMobileBoxOfficeMotionSpec,
  buildMobileShiftReconciliationReport,
  closeMobileBoxOfficeShift,
  createMobileBoxOfficeSigningKeyPair,
  generateMobileBoxOfficeOrderCode,
  issueMobileBoxOfficeOrder,
  openMobileBoxOfficeShift,
  voidMobileBoxOfficeOrder,
  type CloseMobileBoxOfficeShiftResult,
  type IssueMobileBoxOfficeOrderInput,
  type IssueMobileBoxOfficeOrderResult,
  type MobileBoxOfficeCloseOutcome,
  type MobileBoxOfficeControllerOptions,
  type MobileBoxOfficeIssueOutcome,
  type MobileBoxOfficeMotionSpec,
  type MobileBoxOfficeOrder,
  type MobileBoxOfficeShift,
  type MobileBoxOfficeVoidOutcome,
  type MobileShiftReconciliationReport,
  type OpenMobileBoxOfficeShiftInput,
  type ThermalPrinterTransport,
  type VoidMobileBoxOfficeOrderResult,
} from "./mobile-box-office";
