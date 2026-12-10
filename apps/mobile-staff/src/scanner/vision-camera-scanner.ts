/**
 * F1-012 (🔴 Tier Rojo) — Máquina de Estados del Escáner `VisionCamera` 60fps (`16.6ms` budget).
 *
 * Decisiones de movimiento (`animate-expo` skill):
 * - Compuerta de frecuencia: uso intensivo en puerta (cientos de escaneos/hora) -> transición
 *   near-imperceptible `< 120ms` (`110ms` estándar, `60ms` con `reduceMotion`).
 * - Propósito: `feedback` + `state indication` instantánea en entornos con poca luz.
 * - Herramienta/Hilo: transición discreta en UI thread (Reanimated CSS transition / `transform` + `opacity`,
 *   jamás layout props, jamás `scale(0)` -> inicia en `scale(0.96)`, jamás `ease-in`).
 * - Curva canónica: `ease-out` `cubic-bezier(0.23, 1, 0.32, 1)`.
 * - Hápticos: 1 disparo exacto en el mismo frame del commit visual (`Success`/`Warning`/`Error`),
 *   jamás por frame de cámara y nunca como única retroalimentación.
 * - `reduceMotion`: mantiene cambio de color y opacidad (`60ms`), elimina escala (`scale: 1`).
 */

import type { OfflineTicketVerifier, OfflineVerificationResult } from "../crypto/offline-verifier";

export const VISION_CAMERA_TARGET_FPS = 60;
export const VISION_CAMERA_FRAME_BUDGET_MS = 16.6;
export const SCANNER_FEEDBACK_TRANSITION_MS = 110;
export const SCANNER_REDUCED_MOTION_TRANSITION_MS = 60;
export const SCANNER_EASE_OUT_BEZIER = [0.23, 1, 0.32, 1] as const;

export const SCANNER_STATUS_COLORS = {
  idle: "#09090B",
  valid_green: "#00C853",
  duplicate_amber: "#F59E0B",
  invalid_red: "#EF4444",
} as const;

export type ScannerVisualState = keyof typeof SCANNER_STATUS_COLORS;
export type ExpoHapticNotificationType = "Success" | "Warning" | "Error";

export interface HapticsAdapter {
  notificationAsync(type: ExpoHapticNotificationType): Promise<void> | void;
}

export interface ScannerTransitionSpec {
  readonly state: ScannerVisualState;
  readonly colorHex: string;
  readonly durationMs: number;
  readonly easingBezier: readonly [number, number, number, number];
  readonly animatedProperties: readonly ("opacity" | "transform")[];
  readonly initialScale: number;
  readonly targetScale: number;
  readonly initialOpacity: number;
  readonly targetOpacity: number;
  readonly uiThreadOnly: true;
  readonly reduceMotionApplied: boolean;
  readonly headline: string;
  readonly detail: string;
}

export interface VisionCameraScannerSnapshot {
  readonly state: ScannerVisualState;
  readonly visual: ScannerTransitionSpec;
  readonly lastVerification: OfflineVerificationResult | null;
  readonly lastTransitionAtMs: number | null;
  readonly reduceMotion: boolean;
  readonly totalFramesEvaluated: number;
  readonly totalScansCommitted: number;
}

export interface VisionCameraFrameDetection {
  readonly rawQrValue: string;
  readonly frameTimestampMs?: number | undefined;
  readonly scanId?: string | undefined;
  readonly offlineMode?: boolean | undefined;
}

export type ScannerFrameHandlingResult =
  | {
      readonly handled: false;
      readonly reason:
        | "empty_payload"
        | "verification_in_flight"
        | "cooldown_same_payload"
        | "disposed";
      readonly state: ScannerVisualState;
      readonly frameProcessingMs: number;
    }
  | {
      readonly handled: true;
      readonly state: Exclude<ScannerVisualState, "idle">;
      readonly visual: ScannerTransitionSpec;
      readonly verification: OfflineVerificationResult;
      readonly hapticFired: ExpoHapticNotificationType;
      readonly frameProcessingMs: number;
    };

export interface VisionCameraScannerOptions {
  readonly verifier: OfflineTicketVerifier;
  readonly eventId: string;
  readonly deviceId: string;
  readonly gateName: string;
  readonly samePayloadCooldownMs?: number | undefined;
  readonly autoResetAfterMs?: number | undefined;
  readonly reduceMotion?: boolean | undefined;
  readonly haptics?: HapticsAdapter | undefined;
  readonly onStateChange?: ((snapshot: VisionCameraScannerSnapshot) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

function buildVisualSpec(
  state: ScannerVisualState,
  reduceMotion: boolean,
  headline: string,
  detail: string,
): ScannerTransitionSpec {
  const isIdle = state === "idle";
  return {
    state,
    colorHex: SCANNER_STATUS_COLORS[state],
    durationMs: reduceMotion ? SCANNER_REDUCED_MOTION_TRANSITION_MS : SCANNER_FEEDBACK_TRANSITION_MS,
    easingBezier: SCANNER_EASE_OUT_BEZIER,
    animatedProperties: reduceMotion ? ["opacity"] : ["opacity", "transform"],
    initialScale: reduceMotion || isIdle ? 1 : 0.96,
    targetScale: 1,
    initialOpacity: isIdle ? 1 : 0.85,
    targetOpacity: 1,
    uiThreadOnly: true,
    reduceMotionApplied: reduceMotion,
    headline,
    detail,
  };
}

function mapVerificationToFeedback(result: OfflineVerificationResult): {
  readonly state: Exclude<ScannerVisualState, "idle">;
  readonly haptic: ExpoHapticNotificationType;
  readonly headline: string;
  readonly detail: string;
} {
  if (result.ok) {
    const seatSuffix = result.seatLabel ? ` · ${result.seatLabel}` : "";
    return {
      state: "valid_green",
      haptic: "Success",
      headline: "ACCESO VÁLIDO",
      detail: `${result.holderName}${seatSuffix}`,
    };
  }

  if (result.status === "DUPLICATE_LOCAL_SCAN") {
    return {
      state: "duplicate_amber",
      haptic: "Warning",
      headline: "BOLETO YA ESCANEADO",
      detail: `${result.firstGateName} · ${result.firstScannedAt}`,
    };
  }

  if (result.status === "REVOKED_TICKET") {
    return {
      state: "invalid_red",
      haptic: "Error",
      headline: "BOLETO REVOCADO",
      detail: `Motivo: ${result.revokeReason}`,
    };
  }

  if (result.status === "EVENT_MISMATCH") {
    return {
      state: "invalid_red",
      haptic: "Error",
      headline: "EVENTO INCORRECTO",
      detail: "Este boleto pertenece a otro evento.",
    };
  }

  if (result.status === "UNKNOWN_KEY_VERSION") {
    return {
      state: "invalid_red",
      haptic: "Error",
      headline: "LLAVE DESCONOCIDA",
      detail: "Sincroniza el manifiesto para actualizar llaves públicas.",
    };
  }

  return {
    state: "invalid_red",
    haptic: "Error",
    headline: "QR INVÁLIDO",
    detail: "Firma Ed25519 inválida o código alterado.",
  };
}

/**
 * Controlador de estado 60fps para `react-native-vision-camera`.
 * Aísla la lógica de debounce anti doble-lectura, presupuesto de frame (`16.6ms`),
 * disparo háptico emparejado y transiciones `< 120ms` respetando `reduceMotion`.
 */
export class VisionCameraScannerController {
  private readonly verifier: OfflineTicketVerifier;
  private readonly eventId: string;
  private readonly deviceId: string;
  private readonly gateName: string;
  private readonly samePayloadCooldownMs: number;
  private readonly autoResetAfterMs: number;
  private readonly haptics: HapticsAdapter | undefined;
  private readonly onStateChange: ((snapshot: VisionCameraScannerSnapshot) => void) | undefined;
  private readonly nowFn: () => number;

  private reduceMotion: boolean;
  private state: ScannerVisualState = "idle";
  private visual: ScannerTransitionSpec;
  private lastVerification: OfflineVerificationResult | null = null;
  private lastTransitionAtMs: number | null = null;
  private lastHandledPayload: string | null = null;
  private lastHandledAtMs = -Infinity;
  private verificationInFlight = false;
  private disposed = false;
  private totalFramesEvaluated = 0;
  private totalScansCommitted = 0;

  constructor(options: VisionCameraScannerOptions) {
    this.verifier = options.verifier;
    this.eventId = options.eventId;
    this.deviceId = options.deviceId;
    this.gateName = options.gateName;
    this.samePayloadCooldownMs = Math.max(200, options.samePayloadCooldownMs ?? 1_500);
    this.autoResetAfterMs = Math.max(400, options.autoResetAfterMs ?? 1_400);
    this.reduceMotion = options.reduceMotion ?? false;
    this.haptics = options.haptics;
    this.onStateChange = options.onStateChange;
    this.nowFn = options.now ?? (() => Date.now());
    this.visual = buildVisualSpec(
      "idle",
      this.reduceMotion,
      "LISTO PARA ESCANEAR",
      this.gateName,
    );
  }

  getSnapshot(): VisionCameraScannerSnapshot {
    return {
      state: this.state,
      visual: this.visual,
      lastVerification: this.lastVerification,
      lastTransitionAtMs: this.lastTransitionAtMs,
      reduceMotion: this.reduceMotion,
      totalFramesEvaluated: this.totalFramesEvaluated,
      totalScansCommitted: this.totalScansCommitted,
    };
  }

  setReduceMotion(enabled: boolean): void {
    this.reduceMotion = enabled;
    this.visual = buildVisualSpec(
      this.state,
      this.reduceMotion,
      this.visual.headline,
      this.visual.detail,
    );
    if (!this.disposed) {
      this.onStateChange?.(this.getSnapshot());
    }
  }

  dispose(): void {
    this.disposed = true;
  }

  resetToIdle(): VisionCameraScannerSnapshot {
    this.state = "idle";
    this.visual = buildVisualSpec(
      "idle",
      this.reduceMotion,
      "LISTO PARA ESCANEAR",
      this.gateName,
    );
    const snap = this.getSnapshot();
    if (!this.disposed) {
      this.onStateChange?.(snap);
    }
    return snap;
  }

  tickAutoReset(nowMs: number = this.nowFn()): VisionCameraScannerSnapshot {
    if (
      this.state !== "idle" &&
      this.lastTransitionAtMs !== null &&
      nowMs - this.lastTransitionAtMs >= this.autoResetAfterMs
    ) {
      return this.resetToIdle();
    }
    return this.getSnapshot();
  }

  /**
   * Procesa una detección de código QR proveniente del frame processor de VisionCamera (60fps).
   * - Descarta cuadros vacíos, superpuestos o repetidos dentro del cooldown en microsegundos.
   * - Interrumpe inmediatamente si entra un boleto distinto para mantener flujo fluido en fila.
   */
  async onFrameBarcodeDetected(
    frame: VisionCameraFrameDetection,
  ): Promise<ScannerFrameHandlingResult> {
    const startPerfMs = performance.now();
    if (this.disposed) {
      return {
        handled: false,
        reason: "disposed",
        state: this.state,
        frameProcessingMs: performance.now() - startPerfMs,
      };
    }
    this.totalFramesEvaluated += 1;

    const payload = frame.rawQrValue.trim();
    if (payload.length === 0) {
      return {
        handled: false,
        reason: "empty_payload",
        state: this.state,
        frameProcessingMs: performance.now() - startPerfMs,
      };
    }

    if (this.verificationInFlight) {
      return {
        handled: false,
        reason: "verification_in_flight",
        state: this.state,
        frameProcessingMs: performance.now() - startPerfMs,
      };
    }

    const rawFrameTs = frame.frameTimestampMs;
    const nowMs =
      typeof rawFrameTs === "number" &&
      Number.isSafeInteger(rawFrameTs) &&
      rawFrameTs >= 0 &&
      rawFrameTs <= 8_640_000_000_000_000
        ? rawFrameTs
        : this.nowFn();
    const elapsedSinceLastMs = nowMs - this.lastHandledAtMs;
    if (
      this.lastHandledPayload === payload &&
      elapsedSinceLastMs >= 0 &&
      elapsedSinceLastMs < this.samePayloadCooldownMs
    ) {
      return {
        handled: false,
        reason: "cooldown_same_payload",
        state: this.state,
        frameProcessingMs: performance.now() - startPerfMs,
      };
    }

    this.verificationInFlight = true;
    try {
      const verification = await this.verifier.verifyAndCheckInOffline({
        qrPayload: payload,
        eventId: this.eventId,
        deviceId: this.deviceId,
        gateName: this.gateName,
        scannedAtMs: nowMs,
        scanId: frame.scanId,
        offlineMode: frame.offlineMode ?? true,
      });

      if (this.disposed) {
        return {
          handled: false,
          reason: "disposed",
          state: this.state,
          frameProcessingMs: performance.now() - startPerfMs,
        };
      }

      const feedback = mapVerificationToFeedback(verification);
      this.state = feedback.state;
      this.visual = buildVisualSpec(
        feedback.state,
        this.reduceMotion,
        feedback.headline,
        feedback.detail,
      );
      this.lastVerification = verification;
      this.lastTransitionAtMs = nowMs;
      this.lastHandledPayload = payload;
      this.lastHandledAtMs = nowMs;
      this.totalScansCommitted += 1;

      // Commit visual primero (garantiza respuesta en pantalla incluso si el motor háptico falla)
      this.onStateChange?.(this.getSnapshot());
      if (this.haptics) {
        try {
          await this.haptics.notificationAsync(feedback.haptic);
        } catch {
          // Degradación segura: un fallo de hardware háptico jamás bloquea la puerta
        }
      }

      return {
        handled: true,
        state: feedback.state,
        visual: this.visual,
        verification,
        hapticFired: feedback.haptic,
        frameProcessingMs: performance.now() - startPerfMs,
      };
    } finally {
      this.verificationInFlight = false;
    }
  }
}
