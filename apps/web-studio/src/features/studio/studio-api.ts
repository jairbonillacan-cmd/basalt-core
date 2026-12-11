/**
 * Oleada 3 / BUG-P0-05 & BUG-P0-06 (🔴 Tier Rojo) — Cliente HTTP tipado de Promoter Studio
 * hacia `apps/api-core` vía proxy same-origin (`/api/v1/*`, `credentials: "include"`).
 *
 * Reglas estrictas:
 * - Jamás silencia errores `403 STEP_UP_REQUIRED`, `403 RBAC_FORBIDDEN`, `409`, `422` o `400`.
 * - Distingue explícitamente `"unauthenticated"` (`401`) y `"offline"` (`503 API_CORE_UNAVAILABLE` / red)
 *   para que el modo demostración local únicamente aplique cuando no existe sesión/servidor activo.
 * - Drena siempre cuerpos de respuesta descartados para evitar conexiones abiertas.
 */

export type StudioApiFailureKind =
  | "unauthenticated"
  | "step_up_required"
  | "offline"
  | "api_error";

export type StudioApiResult<T> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | {
      readonly ok: false;
      readonly kind: StudioApiFailureKind;
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

export interface MeSummaryMembershipDto {
  readonly organizationId: string;
  readonly slug: string;
  readonly displayName: string;
  readonly role: string;
  readonly trustTier: "tier_1" | "tier_2" | "tier_3" | "suspended";
}

export interface MeSummaryApiDto {
  readonly authenticated: boolean;
  readonly user?: {
    readonly id: string;
    readonly fullName: string;
    readonly email: string | null;
  };
  readonly memberships?: readonly MeSummaryMembershipDto[];
}

export interface ApiStudioTierDto {
  readonly id: string;
  readonly eventId: string;
  readonly name: string;
  readonly kind: "general" | "seated" | "table" | "cortesia" | "addon";
  readonly priceCents: number;
  readonly capacity: number;
  readonly soldCount: number;
  readonly courtesiesCount: number;
  readonly autoAdvance: boolean;
  readonly twoForOne: boolean;
  readonly status: "active" | "paused" | "sold_out" | "scheduled";
}

export interface ApiStudioEventDto {
  readonly id: string;
  readonly organizationId: string;
  readonly title: string;
  readonly slug: string;
  readonly city: string;
  readonly category: string;
  readonly venueName: string;
  readonly startsAt: string;
  readonly timezone: string;
  readonly status: "draft" | "published" | "paused" | "ended";
  readonly description: string;
  readonly allowMixedCart: boolean;
  readonly tiers: readonly ApiStudioTierDto[];
}

export interface ApiStudioOrderDto {
  readonly id: string;
  readonly orderCode: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly buyerDisplayName: string;
  readonly buyerEmailMasked: string;
  readonly status: "paid" | "pending" | "refunded" | "cancelled";
  readonly method: string;
  readonly ticketsCount: number;
  readonly grossCents: number;
  readonly organizerNetCents: number;
  readonly rpCode: string | null;
  readonly rpCommissionCents: number;
  readonly createdAt: string;
}

export interface ApiStudioAuditLogDto {
  readonly id: string;
  readonly orgId: string;
  readonly actorUserId: string;
  readonly action: string;
  readonly entityType: "event" | "tier" | "courtesy" | "rp" | "order" | "export";
  readonly entityId: string;
  readonly before: Readonly<Record<string, unknown>> | null;
  readonly after: Readonly<Record<string, unknown>> | null;
  readonly occurredAt: string;
}

export interface ApiStudioRpDto {
  readonly id: string;
  readonly eventId: string | null;
  readonly code: string;
  readonly displayName: string;
  readonly commissionBps: number;
  readonly courtesyQuota: number;
  readonly clicksCount?: number;
  readonly attributedOrdersCount?: number;
  readonly attributedRevenueCents?: number;
  readonly isActive: boolean;
}

export interface ApiRefundResponseDto {
  readonly refundId: string;
  readonly workflowId: string;
  readonly orderId: string;
  readonly status: "refunded" | "disputed";
  readonly revokedNoncesCount: number;
  readonly revokedAtIso: string;
  readonly auditLogId: string;
}

export interface ApiCancelEventResponseDto {
  readonly eventId: string;
  readonly status: "cancelled";
  readonly cancelledAtIso: string;
  readonly refundedOrdersCount: number;
  readonly revokedTicketsCount: number;
  readonly totalRefundedCents: number;
  readonly auditLogId: string;
}

export interface ApiExportJobDto {
  readonly jobId: string;
  readonly organizationId: string;
  readonly eventId: string | null;
  readonly status: "completed";
  readonly engine: "export_container_do" | "worker_stream";
  readonly rowCount: number;
  readonly byteLength: number;
  readonly sha256Hex: string;
  readonly downloadUrl: string;
  readonly expiresAtIso: string;
  readonly completedAtIso: string;
}

export interface ApiCustomDomainDto {
  readonly id: string;
  readonly organizationId: string;
  readonly orgSlug: string;
  readonly hostname: string;
  readonly cfCustomHostId: string | null;
  readonly cnameTarget: string;
  readonly txtRecordName: string;
  readonly txtRecordValue: string;
  readonly status: "pending_dns" | "pending_ssl" | "active" | "suspended" | "revoked";
  readonly sslStatus: "pending" | "active" | "failed";
  readonly turnstileAllowed: boolean;
  readonly showPoweredBy: true;
  readonly verificationErrors: readonly string[];
  readonly verifiedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ApiCustomDomainsListDto {
  readonly organizationId: string;
  readonly orgSlug: string;
  readonly trustTier: "tier_1" | "tier_2" | "tier_3" | "suspended";
  readonly customDomainsUnlocked: boolean;
  readonly cnameTarget: string;
  readonly domains: readonly ApiCustomDomainDto[];
}

export interface ApiCrmContactDto {
  readonly contactId: string;
  readonly organizationId: string;
  readonly fullName: string;
  readonly emailMasked: string;
  readonly phoneMasked: string | null;
  readonly marketingEmailOptIn: boolean;
  readonly marketingWhatsappOptIn: boolean;
  readonly optOutAtIso: string | null;
  readonly isSuppressed: boolean;
  readonly consentSource:
    | "checkout_opt_in"
    | "waitlist_opt_in"
    | "organizer_import_verified"
    | "arco_revoked";
  readonly consentRecordedAtIso: string;
  readonly tags: readonly string[];
  readonly totalSpentCents: number;
  readonly ordersCount: number;
  readonly lastEventTitle: string | null;
  readonly citySlug: string | null;
}

export interface ApiCrmAudienceListDto {
  readonly organizationId: string;
  readonly summary: {
    readonly totalContacts: number;
    readonly emailOptInCount: number;
    readonly whatsappOptInCount: number;
    readonly suppressedCount: number;
    readonly emailCreditsBalance: number;
    readonly whatsappCreditsBalance: number;
  };
  readonly contacts: readonly ApiCrmContactDto[];
}

export interface ApiCrmCampaignDto {
  readonly campaignId: string;
  readonly channel: "email_resend" | "whatsapp_marketing";
  readonly subject: string;
  readonly segment: {
    readonly tags: readonly string[];
    readonly minOrders: number;
  };
  readonly eligibleCount: number;
  readonly sentCount: number;
  readonly failedCount: number;
  readonly suppressedCount: number;
  readonly creditsCharged: number;
  readonly status: "sent" | "partial_failure" | "suppressed" | "failed";
  readonly createdAtIso: string;
  readonly completedAtIso: string;
  readonly creditsRemaining?: number;
}

export interface ApiBoxOfficeTicketDto {
  readonly ticketId: string;
  readonly eventId: string;
  readonly tierId: string;
  readonly tierName: string;
  readonly kind: string;
  readonly seatOrUnitLabel: string;
  readonly holderName: string;
  readonly qrPayload: string;
  readonly qrNonce: string;
  readonly eventShortId: string;
  readonly keyVersion: number;
  readonly status: "valid" | "revoked";
}

export interface ApiBoxOfficeOrderResponseDto {
  readonly orderId: string;
  readonly orderCode: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly shiftId: string;
  readonly buyerDisplayName: string;
  readonly status: "issued" | "voided";
  readonly payment: {
    readonly method: "cash" | "tap_to_pay";
    readonly totalCents: number;
    readonly cashTenderedCents: number;
    readonly changeDueCents: number;
    readonly terminalProvider?: "stripe_tap_to_pay" | "mercadopago_point";
    readonly terminalRef?: string;
    readonly cardLast4?: string;
  };
  readonly items: ReadonlyArray<{
    readonly tierId: string;
    readonly tierName: string;
    readonly kind: string;
    readonly quantity: number;
    readonly unitPriceCents: number;
    readonly lineSubtotalCents: number;
  }>;
  readonly tickets: readonly ApiBoxOfficeTicketDto[];
  readonly keyVersion: number;
  readonly publicKeySpkiB64Url: string;
  readonly issuedAtIso: string;
  readonly voidedAtIso: string | null;
  readonly voidReason: string | null;
  readonly auditLogId: string;
  readonly idempotentReplay: boolean;
}

export interface ApiBoxOfficeShiftCloseResponseDto {
  readonly shiftId: string;
  readonly status: "closed";
  readonly closedAtIso: string;
  readonly auditLogId: string;
  readonly reconciliation: {
    readonly openingFloatCents: number;
    readonly cashGrossCents: number;
    readonly cashRefundsCents: number;
    readonly cashNetCents: number;
    readonly expectedCashInDrawerCents: number;
    readonly tapToPayGrossCents: number;
    readonly tapToPayRefundsCents: number;
    readonly tapToPayNetCents: number;
    readonly totalGrossSalesCents: number;
    readonly totalRefundsCents: number;
    readonly totalNetSalesCents: number;
    readonly ordersCount: number;
    readonly activeOrdersCount: number;
    readonly voidedOrdersCount: number;
    readonly ticketsIssuedCount: number;
    readonly ticketsRevokedCount: number;
    readonly ticketsActiveCount: number;
    readonly countedCashCents: number;
    readonly discrepancyCents: number;
    readonly discrepancyAbsCents: number;
    readonly reconciliationStatus: "balanced" | "over" | "short";
    readonly generatedAtIso: string;
  };
}

function extractApiError(payload: unknown): { readonly code: string; readonly message: string } {
  if (payload && typeof payload === "object") {
    const errObj: unknown = Reflect.get(payload, "error");
    if (errObj && typeof errObj === "object") {
      const code = Reflect.get(errObj, "code");
      const message = Reflect.get(errObj, "message");
      if (typeof code === "string" && typeof message === "string") {
        return { code, message };
      }
    }
    const directCode = Reflect.get(payload, "code");
    const directMessage = Reflect.get(payload, "message");
    if (typeof directCode === "string" && typeof directMessage === "string") {
      return { code: directCode, message: directMessage };
    }
  }
  return { code: "UNKNOWN_ERROR", message: "No se pudo completar la operación en el servidor." };
}

export function generateClientIdempotencyKey(prefix: string): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${hex || "00000000"}`;
}

export async function studioApiFetch<T>(
  path: string,
  init: {
    readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | undefined;
    readonly body?: unknown;
    readonly formData?: FormData | undefined;
    readonly idempotencyKey?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<StudioApiResult<T>> {
  const headers = new Headers({ Accept: "application/json" });
  if (init.idempotencyKey) {
    headers.set("Idempotency-Key", init.idempotencyKey);
  }
  let requestBody: BodyInit | undefined;
  if (init.formData) {
    requestBody = init.formData;
  } else if (init.body !== undefined) {
    headers.set("Content-Type", "application/json");
    requestBody = JSON.stringify(init.body);
  }

  try {
    const res = await fetch(path, {
      method: init.method ?? "GET",
      credentials: "include",
      headers,
      ...(requestBody !== undefined ? { body: requestBody } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });

    const contentType = res.headers.get("Content-Type")?.toLowerCase() ?? "";
    const parsed: unknown = contentType.includes("application/json")
      ? await res.json().catch(() => null)
      : (await res.body?.cancel().catch(() => undefined), null);

    if (res.ok) {
      return { ok: true, status: res.status, data: parsed as T };
    }

    const err = extractApiError(parsed);
    if (res.status === 401 || err.code === "AUTH_REQUIRED") {
      return {
        ok: false,
        kind: "unauthenticated",
        status: res.status,
        code: err.code === "UNKNOWN_ERROR" ? "AUTH_REQUIRED" : err.code,
        message: "Inicia sesión para guardar cambios en tu organización.",
      };
    }
    if (res.status === 403 && err.code === "STEP_UP_REQUIRED") {
      return {
        ok: false,
        kind: "step_up_required",
        status: res.status,
        code: err.code,
        message:
          err.message ||
          "Esta operación financiera requiere verificación reciente con Passkey o código OTP (<= 10 min).",
      };
    }
    if (res.status === 503 && err.code === "API_CORE_UNAVAILABLE") {
      return {
        ok: false,
        kind: "offline",
        status: res.status,
        code: err.code,
        message: err.message,
      };
    }
    return {
      ok: false,
      kind: "api_error",
      status: res.status,
      code: err.code,
      message: err.message,
    };
  } catch {
    return {
      ok: false,
      kind: "offline",
      status: 0,
      code: "NETWORK_UNAVAILABLE",
      message: "Sin conexión con el servidor api-core.",
    };
  }
}

export function fetchMeSummary(signal?: AbortSignal): Promise<StudioApiResult<MeSummaryApiDto>> {
  return studioApiFetch<MeSummaryApiDto>("/api/v1/me/summary", { method: "GET", signal });
}

export function fetchStudioEvents(
  orgId: string,
  signal?: AbortSignal,
): Promise<StudioApiResult<{ readonly events: readonly ApiStudioEventDto[]; readonly total: number }>> {
  return studioApiFetch(`/api/v1/studio/orgs/${encodeURIComponent(orgId)}/events`, {
    method: "GET",
    signal,
  });
}

export function fetchStudioOrders(
  orgId: string,
  signal?: AbortSignal,
): Promise<StudioApiResult<{ readonly orders: readonly ApiStudioOrderDto[]; readonly total: number }>> {
  return studioApiFetch(`/api/v1/studio/orgs/${encodeURIComponent(orgId)}/orders`, {
    method: "GET",
    signal,
  });
}

export function fetchStudioAuditLogs(
  orgId: string,
  signal?: AbortSignal,
): Promise<
  StudioApiResult<{ readonly auditLogs: readonly ApiStudioAuditLogDto[]; readonly total: number }>
> {
  return studioApiFetch(`/api/v1/studio/orgs/${encodeURIComponent(orgId)}/audit-logs?limit=50`, {
    method: "GET",
    signal,
  });
}

export function fetchStudioRps(
  orgId: string,
  signal?: AbortSignal,
): Promise<StudioApiResult<{ readonly rps: readonly ApiStudioRpDto[] }>> {
  return studioApiFetch(`/api/v1/orgs/${encodeURIComponent(orgId)}/rps`, {
    method: "GET",
    signal,
  });
}

export function apiCreateStudioEvent(
  orgId: string,
  payload: Record<string, unknown>,
): Promise<StudioApiResult<{ readonly event: ApiStudioEventDto }>> {
  return studioApiFetch(`/api/v1/studio/orgs/${encodeURIComponent(orgId)}/events`, {
    method: "POST",
    body: payload,
  });
}

export function apiUpdateStudioTier(
  orgId: string,
  eventId: string,
  tierId: string,
  payload: Record<string, unknown>,
): Promise<StudioApiResult<{ readonly tier: ApiStudioTierDto; readonly auditLog?: ApiStudioAuditLogDto }>> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/events/${encodeURIComponent(eventId)}/tiers/${encodeURIComponent(tierId)}`,
    { method: "PATCH", body: payload },
  );
}

export function apiIssueCourtesy(
  orgId: string,
  eventId: string,
  payload: Record<string, unknown>,
): Promise<StudioApiResult<Record<string, unknown>>> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/events/${encodeURIComponent(eventId)}/courtesies`,
    { method: "POST", body: payload },
  );
}

export function apiCreateRpLink(
  orgId: string,
  payload: Record<string, unknown>,
): Promise<StudioApiResult<{ readonly rp: ApiStudioRpDto }>> {
  return studioApiFetch(`/api/v1/orgs/${encodeURIComponent(orgId)}/rps`, {
    method: "POST",
    body: payload,
  });
}

export function apiRefundOrder(
  orgId: string,
  orderId: string,
  idempotencyKey: string,
  reason: "refund" | "event_cancelled" = "refund",
): Promise<StudioApiResult<ApiRefundResponseDto>> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/orders/${encodeURIComponent(orderId)}/refund`,
    {
      method: "POST",
      idempotencyKey,
      body: { reason, refundApplicationFee: false },
    },
  );
}

export function apiCancelEvent(
  orgId: string,
  eventId: string,
  idempotencyKey: string,
  reason = "Cancelación confirmada en Promoter Studio",
): Promise<StudioApiResult<ApiCancelEventResponseDto>> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/events/${encodeURIComponent(eventId)}/cancel`,
    {
      method: "POST",
      idempotencyKey,
      body: { reason, refundApplicationFee: false },
    },
  );
}

export function apiCreateExport(
  orgId: string,
  payload: { readonly kind: "orders_csv" | "attendees_csv" | "fiscal_summary"; readonly eventId?: string; readonly statusFilter?: string },
): Promise<StudioApiResult<{ readonly job: ApiExportJobDto }>> {
  return studioApiFetch(`/api/v1/studio/orgs/${encodeURIComponent(orgId)}/exports`, {
    method: "POST",
    body: payload,
  });
}

export function apiSaveVenueMap(
  orgId: string,
  eventId: string,
  payload: unknown,
): Promise<StudioApiResult<{ readonly eventId: string; readonly seq: number; readonly seatsCount: number }>> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/events/${encodeURIComponent(eventId)}/venue-map`,
    {
      method: "PUT",
      body: payload,
    },
  );
}

export function apiExtractFlyerToEvent(
  orgId: string,
  file: File,
  hintText?: string,
): Promise<StudioApiResult<Record<string, unknown>>> {
  const formData = new FormData();
  formData.append("file", file);
  if (hintText && hintText.trim().length > 0) {
    formData.append("hintText", hintText.trim());
  }
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/copilot/flyer-to-event`,
    { method: "POST", formData },
  );
}

export function apiEvaluateSellOutAlerts(
  orgId: string,
  payload: Record<string, unknown>,
): Promise<StudioApiResult<{ readonly report: Record<string, unknown> }>> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/copilot/sellout-alerts`,
    { method: "POST", body: payload },
  );
}

export function apiAnalyzeAnomalies(
  orgId: string,
  payload: Record<string, unknown>,
): Promise<StudioApiResult<{ readonly report: Record<string, unknown> }>> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/copilot/anomalies/analyze`,
    { method: "POST", body: payload },
  );
}

export function apiFetchCrmAudiences(
  orgId: string,
  signal?: AbortSignal,
): Promise<StudioApiResult<ApiCrmAudienceListDto>> {
  return studioApiFetch(`/api/v1/studio/orgs/${encodeURIComponent(orgId)}/crm/audiences?pageSize=100`, {
    method: "GET",
    signal,
  });
}

export function apiOptOutCrmContact(
  orgId: string,
  contactId: string,
  reason = "Solicitud ARCO en Promoter Studio",
): Promise<StudioApiResult<{ readonly contactId: string; readonly optOutAtIso: string }>> {
  return studioApiFetch(`/api/v1/studio/orgs/${encodeURIComponent(orgId)}/crm/contacts/opt-out`, {
    method: "POST",
    body: { contactId, reason },
  });
}

export function apiFetchCrmCampaigns(
  orgId: string,
  signal?: AbortSignal,
): Promise<StudioApiResult<{ readonly campaigns: readonly ApiCrmCampaignDto[] }>> {
  return studioApiFetch(`/api/v1/studio/orgs/${encodeURIComponent(orgId)}/crm/campaigns`, {
    method: "GET",
    signal,
  });
}

export function apiDispatchCrmCampaign(
  orgId: string,
  idempotencyKey: string,
  payload: Record<string, unknown>,
): Promise<StudioApiResult<ApiCrmCampaignDto>> {
  return studioApiFetch(`/api/v1/studio/orgs/${encodeURIComponent(orgId)}/crm/campaigns`, {
    method: "POST",
    idempotencyKey,
    body: payload,
  });
}

export function apiListCustomDomains(
  orgId: string,
  signal?: AbortSignal,
): Promise<StudioApiResult<ApiCustomDomainsListDto>> {
  return studioApiFetch(`/api/v1/orgs/${encodeURIComponent(orgId)}/domains`, {
    method: "GET",
    signal,
  });
}

export function apiCreateCustomDomain(
  orgId: string,
  hostname: string,
): Promise<StudioApiResult<{ readonly domain: ApiCustomDomainDto }>> {
  return studioApiFetch(`/api/v1/orgs/${encodeURIComponent(orgId)}/domains`, {
    method: "POST",
    body: { hostname },
  });
}

export function apiVerifyCustomDomain(
  orgId: string,
  domainId: string,
): Promise<StudioApiResult<{ readonly domain: ApiCustomDomainDto }>> {
  return studioApiFetch(
    `/api/v1/orgs/${encodeURIComponent(orgId)}/domains/${encodeURIComponent(domainId)}/verify`,
    { method: "POST" },
  );
}

export function apiDeleteCustomDomain(
  orgId: string,
  domainId: string,
): Promise<StudioApiResult<{ readonly deleted: boolean }>> {
  return studioApiFetch(
    `/api/v1/orgs/${encodeURIComponent(orgId)}/domains/${encodeURIComponent(domainId)}`,
    { method: "DELETE" },
  );
}

export function apiIssueBoxOfficeOrder(
  orgId: string,
  idempotencyKey: string,
  payload: Record<string, unknown>,
): Promise<StudioApiResult<ApiBoxOfficeOrderResponseDto>> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/box-office/orders`,
    { method: "POST", idempotencyKey, body: payload },
  );
}

export function apiVoidBoxOfficeOrder(
  orgId: string,
  orderId: string,
  reason: string,
): Promise<
  StudioApiResult<{
    readonly orderId: string;
    readonly orderCode: string;
    readonly status: "voided";
    readonly revokedNoncesCount: number;
    readonly revokedNonces: readonly string[];
    readonly voidedAtIso: string;
    readonly auditLogId: string;
  }>
> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/box-office/orders/${encodeURIComponent(orderId)}/void`,
    { method: "POST", body: { reason } },
  );
}

export function apiCloseBoxOfficeShift(
  orgId: string,
  payload: Record<string, unknown>,
): Promise<StudioApiResult<ApiBoxOfficeShiftCloseResponseDto>> {
  return studioApiFetch(
    `/api/v1/studio/orgs/${encodeURIComponent(orgId)}/box-office/shifts/close`,
    { method: "POST", body: payload },
  );
}
