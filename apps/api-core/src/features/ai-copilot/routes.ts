/**
 * F3-003 (🟡 Tier Amarillo) — Rutas Hono Promoter Studio para Copiloto IA Operativo
 * (montables bajo `/api/v1/studio`):
 * - `POST /orgs/:orgId/copilot/flyer-to-event` (`events:write` + CSRF Origin + cross-org 403)
 * - `POST /orgs/:orgId/copilot/sellout-alerts` (`events:read` + CSRF Origin + cross-org 403)
 * - `POST /orgs/:orgId/copilot/anomalies/analyze` (`orders:read` + CSRF Origin + cross-org 403)
 */

import {
  generateUuidV7,
  nonNegativeIntCentsSchema,
  uuidSchema,
  z,
} from "@eventos/ticketing-domain";
import { Hono } from "hono";
import { emitSafeAuditLog } from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import {
  authErrorResponse,
  parseStrictJsonObject,
  type AuthAppEnv,
} from "../../auth/types";
import { requireOrgPermission } from "../../middleware/rbac";
import {
  FLYER_EXTRACTION_TIMEOUT_MS,
  MAX_FLYER_IMAGE_BYTES,
  decodeFlyerBase64Input,
  extractEventFromFlyer,
  fetchExternalFlyerImageSafe,
  type FlyerVisionProvider,
} from "./flyer-extractor";
import {
  detectPaymentAnomalies,
  evaluateSellOutVelocity,
} from "./velocity-anomaly";

const MAX_REQUEST_BODY_BYTES = Math.ceil((MAX_FLYER_IMAGE_BYTES * 4) / 3) + 512 * 1024; // ~7.2 MiB para multipart/base64

const FLYER_JSON_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "imageBase64",
  "imageUrl",
  "mimeType",
  "filename",
  "hintText",
]);

const sellOutTierSnapshotSchema = z
  .object({
    tierId: z.string().trim().min(1).max(120),
    tierName: z.string().trim().min(1).max(120),
    capacity: z.number().int().min(1).max(10_000_000),
    soldCount: z.number().int().min(0).max(10_000_000),
    heldCount: z.number().int().min(0).max(10_000_000).optional(),
    recentSalesCount: z.number().int().min(0).max(10_000_000),
    windowMinutes: z.number().int().min(1).max(1_440),
    hasNextScheduledTier: z.boolean().optional(),
    waitingRoomEnabled: z.boolean().optional(),
    baselineTicketsPerMinute: z.number().finite().min(0).max(100_000).optional(),
  })
  .strict();

const sellOutVelocityRequestSchema = z
  .object({
    eventId: uuidSchema,
    eventTitle: z.string().trim().min(2).max(160),
    nowIso: z.string().datetime({ offset: true }).optional(),
    tiers: z.array(sellOutTierSnapshotSchema).min(1).max(50),
  })
  .strict();

const paymentAttemptTelemetrySchema = z
  .object({
    attemptId: z.string().trim().min(1).max(128).optional(),
    occurredAtIso: z.string().datetime({ offset: true }),
    status: z.enum(["succeeded", "declined", "requires_payment_method", "failed", "disputed"]),
    amountCents: nonNegativeIntCentsSchema,
    ipAddress: z.string().trim().min(1).max(64).optional(),
    ipHash: z.string().trim().min(1).max(128).optional(),
    subnetPrefix: z.string().trim().min(1).max(64).optional(),
    fingerprintHash: z.string().trim().min(1).max(128).optional(),
    cardBin: z.string().trim().min(4).max(32).optional(),
    cardFingerprint: z.string().trim().min(1).max(128).optional(),
    buyerEmail: z.string().trim().min(3).max(254).optional(),
    emailHash: z.string().trim().min(1).max(128).optional(),
    declineCode: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

const holdTelemetrySchema = z
  .object({
    holdId: z.string().trim().min(1).max(128).optional(),
    occurredAtIso: z.string().datetime({ offset: true }),
    ipAddress: z.string().trim().min(1).max(64).optional(),
    ipHash: z.string().trim().min(1).max(128).optional(),
    fingerprintHash: z.string().trim().min(1).max(128).optional(),
    qty: z.number().int().min(1).max(500),
    convertedToPaid: z.boolean(),
  })
  .strict();

const anomalyAnalyzeRequestSchema = z
  .object({
    eventId: uuidSchema.optional(),
    nowIso: z.string().datetime({ offset: true }).optional(),
    windowMinutes: z.number().int().min(1).max(60).optional(),
    paymentAttempts: z.array(paymentAttemptTelemetrySchema).max(2_000),
    holdAttempts: z.array(holdTelemetrySchema).max(2_000).optional(),
  })
  .strict();

interface AiCopilotRoutesOptions {
  readonly authService: AuthService;
  readonly visionProvider?: FlyerVisionProvider | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly environmentOverride?: string | undefined;
  readonly extractionTimeoutMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

function isFileLike(value: unknown): value is File {
  return (
    typeof value === "object" &&
    value !== null &&
    "arrayBuffer" in value &&
    typeof Reflect.get(value, "arrayBuffer") === "function" &&
    "size" in value &&
    typeof Reflect.get(value, "size") === "number"
  );
}

export function createAiCopilotRoutes(options: AiCopilotRoutesOptions): Hono<AuthAppEnv> {
  const router = new Hono<AuthAppEnv>();
  const clock = options.nowMs ?? (() => options.authService.nowMs());

  // 1. POST /orgs/:orgId/copilot/flyer-to-event (events:write + CSRF + cross-org 403)
  router.post(
    "/orgs/:orgId/copilot/flyer-to-event",
    requireOrgPermission(options.authService, { permission: "events:write" }),
    async (c) => {
      const orgId = c.req.param("orgId")!;
      const actor = c.get("authUser")!;
      const requestId = c.get("requestId");
      const nowTimestampIso = new Date(clock()).toISOString();

      const contentLengthHeader = c.req.header("Content-Length");
      if (contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim())) {
        const len = Number.parseInt(contentLengthHeader.trim(), 10);
        if (len > MAX_REQUEST_BODY_BYTES) {
          return authErrorResponse(
            c,
            413,
            "PAYLOAD_TOO_LARGE",
            "El cuerpo de la solicitud supera el límite máximo permitido para un flyer de 5 MiB.",
            false,
          );
        }
      }

      const contentType = (c.req.header("Content-Type") ?? "").toLowerCase();
      let imageBytes: Uint8Array;
      let declaredMime: string | undefined;
      let filename = "flyer";
      let hintText: string | undefined;

      if (contentType.startsWith("multipart/form-data")) {
        let formData: FormData;
        try {
          formData = await c.req.formData();
        } catch {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "Cuerpo multipart/form-data malformado.",
            false,
          );
        }

        const fileEntry = formData.get("file");
        if (!isFileLike(fileEntry)) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "Adjunta un archivo de imagen en el campo `file`.",
            false,
          );
        }
        if (fileEntry.size > MAX_FLYER_IMAGE_BYTES) {
          return authErrorResponse(
            c,
            413,
            "PAYLOAD_TOO_LARGE",
            "El archivo del flyer supera el límite máximo de 5 MiB.",
            false,
          );
        }

        imageBytes = new Uint8Array(await fileEntry.arrayBuffer());
        declaredMime = fileEntry.type || undefined;
        filename = fileEntry.name || "flyer";
        const hintEntry = formData.get("hintText");
        if (typeof hintEntry === "string" && hintEntry.trim().length > 0) {
          hintText = hintEntry.slice(0, 1_000);
        }
      } else if (contentType.startsWith("application/json")) {
        let rawJson: unknown;
        try {
          rawJson = await c.req.json();
        } catch {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "Cuerpo JSON malformado.",
            false,
          );
        }

        const parsedObj = parseStrictJsonObject(rawJson, FLYER_JSON_ALLOWED_KEYS);
        if (!parsedObj) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "Payload JSON inválido o contiene campos no permitidos.",
            false,
          );
        }

        const hasBase64 = typeof parsedObj.imageBase64 === "string";
        const hasUrl = typeof parsedObj.imageUrl === "string";
        if (hasBase64 === hasUrl) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "Envía exactamente uno de `imageBase64` o `imageUrl`.",
            false,
          );
        }

        if (typeof parsedObj.filename === "string" && parsedObj.filename.trim().length > 0) {
          filename = parsedObj.filename.slice(0, 120);
        }
        if (typeof parsedObj.hintText === "string" && parsedObj.hintText.trim().length > 0) {
          hintText = parsedObj.hintText.slice(0, 1_000);
        }

        if (hasBase64) {
          const decoded = decodeFlyerBase64Input(
            parsedObj.imageBase64 as string,
            typeof parsedObj.mimeType === "string" ? parsedObj.mimeType : undefined,
          );
          if (!decoded.ok) {
            return authErrorResponse(c, decoded.status, decoded.code, decoded.message, false);
          }
          imageBytes = decoded.bytes;
          declaredMime = decoded.declaredMime;
        } else {
          const downloaded = await fetchExternalFlyerImageSafe(parsedObj.imageUrl as string, {
            fetchImpl: options.fetchImpl,
            signal: AbortSignal.timeout(
              Math.min(
                FLYER_EXTRACTION_TIMEOUT_MS,
                options.extractionTimeoutMs ?? FLYER_EXTRACTION_TIMEOUT_MS,
              ),
            ),
          });
          if (!downloaded.ok) {
            return authErrorResponse(
              c,
              downloaded.status,
              downloaded.code,
              downloaded.message,
              downloaded.retryable,
            );
          }
          imageBytes = downloaded.bytes;
          declaredMime = downloaded.mimeType;
        }
      } else {
        return authErrorResponse(
          c,
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Usa `multipart/form-data` o `application/json` para enviar el flyer.",
          false,
        );
      }

      const result = await extractEventFromFlyer(
        {
          imageBytes,
          declaredMime,
          filename,
          hintText,
        },
        {
          env: c.env,
          environmentOverride: options.environmentOverride,
          provider: options.visionProvider,
          fetchImpl: options.fetchImpl,
          timeoutMs: options.extractionTimeoutMs,
          nowMs: clock,
        },
      );

      if (!result.ok) {
        emitSafeAuditLog({
          event: "ai_copilot.flyer_extraction_failed",
          outcome: result.status >= 500 ? "error" : "deny",
          code: result.code,
          requestId,
          userId: actor.id,
          organizationId: orgId,
          timestamp: nowTimestampIso,
        });
        return authErrorResponse(
          c,
          result.status,
          result.code,
          result.message,
          result.retryable,
          result.details,
        );
      }

      const auditLogId = generateUuidV7(clock());
      emitSafeAuditLog({
        event: "ai_copilot.flyer_extracted",
        outcome: "allow",
        requestId,
        userId: actor.id,
        organizationId: orgId,
        provider: result.meta.provider,
        timestamp: nowTimestampIso,
      });

      return c.json(
        {
          organizationId: orgId,
          extraction: result.data,
          meta: result.meta,
          auditLogId,
        },
        200,
      );
    },
  );

  // 2. POST /orgs/:orgId/copilot/sellout-alerts (events:read + CSRF + cross-org 403)
  router.post(
    "/orgs/:orgId/copilot/sellout-alerts",
    requireOrgPermission(options.authService, { permission: "events:read" }),
    async (c) => {
      const orgId = c.req.param("orgId")!;
      const actor = c.get("authUser")!;
      const requestId = c.get("requestId");

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const parsed = sellOutVelocityRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Payload inválido para análisis de velocidad sell-out.",
          false,
          {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          },
        );
      }

      const report = evaluateSellOutVelocity({
        eventId: parsed.data.eventId,
        eventTitle: parsed.data.eventTitle,
        nowIso: parsed.data.nowIso ?? new Date(clock()).toISOString(),
        tiers: parsed.data.tiers,
      });

      const auditLogId = generateUuidV7(clock());
      emitSafeAuditLog({
        event: "ai_copilot.sellout_evaluated",
        outcome: "allow",
        requestId,
        userId: actor.id,
        organizationId: orgId,
        timestamp: new Date(clock()).toISOString(),
      });

      return c.json(
        {
          organizationId: orgId,
          report,
          auditLogId,
        },
        200,
      );
    },
  );

  // 3. POST /orgs/:orgId/copilot/anomalies/analyze (orders:read + CSRF + cross-org 403)
  router.post(
    "/orgs/:orgId/copilot/anomalies/analyze",
    requireOrgPermission(options.authService, { permission: "orders:read" }),
    async (c) => {
      const orgId = c.req.param("orgId")!;
      const actor = c.get("authUser")!;
      const requestId = c.get("requestId");

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const parsed = anomalyAnalyzeRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Payload inválido para detector de anomalías de pago.",
          false,
          {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join("."),
              message: issue.message,
            })),
          },
        );
      }

      const report = await detectPaymentAnomalies({
        organizationId: orgId,
        eventId: parsed.data.eventId,
        nowIso: parsed.data.nowIso ?? new Date(clock()).toISOString(),
        windowMinutes: parsed.data.windowMinutes,
        paymentAttempts: parsed.data.paymentAttempts,
        holdAttempts: parsed.data.holdAttempts,
      });

      const auditLogId = generateUuidV7(clock());
      // Log estructurado 100% libre de PII, IP en claro, correos, BINs o PANs
      emitSafeAuditLog({
        event: "ai_copilot.anomalies_analyzed",
        outcome: "allow",
        code: report.riskLevel.toUpperCase(),
        requestId,
        userId: actor.id,
        organizationId: orgId,
        timestamp: new Date(clock()).toISOString(),
      });

      return c.json(
        {
          organizationId: orgId,
          report,
          auditLogId,
        },
        200,
      );
    },
  );

  return router;
}
