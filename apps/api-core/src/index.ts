/**
 * Golden Path GP-2 — `apps/api-core` (Hono + `@eventos/ticketing-domain` + Service Binding RPC).
 * Cumple ADR-001, ADR-005, ADR-010 y api-contracts.md.
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import {
  MoneyDomainError,
  basisPoints,
  calculateOrderBreakdown,
  cents,
  feeSimulateRequestSchema,
  formatMxnCents,
  generateUuidV7,
  toSafeNumber,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  createAuthRoutes,
  createAuthService,
  createMeSummaryHandler,
  createWellKnownWebAuthnHandler,
} from "./auth";
import {
  buildTaxonomyManifest,
  createCatalogRoutes,
  purgeCatalogCacheTags,
  queryCatalog,
  type CatalogResponseDto,
  type TaxonomyManifestDto,
} from "./routes/v1/catalog";
import {
  createSearchRoutes,
  searchCatalogEvents,
  type SearchQueryInput,
  type SearchResponseDto,
} from "./routes/v1/search";
import { createOnboardingStore, createOrgsOnboardingRoutes } from "./routes/v1/orgs-onboarding";
import { createHoldsRoutes } from "./routes/v1/holds";
import { createRpsRoutes } from "./routes/v1/rps";
import { createCheckoutRoutes, createCheckoutStore } from "./routes/v1/checkout";
import { createStudioEventsRoutes } from "./routes/v1/studio-events";
import { createStudioFinanceRoutes } from "./routes/v1/studio-finance";
import { createOgRoutes } from "./routes/v1/og";
import { createStaffRoutes } from "./routes/v1/staff";
import { createWebhookRoutes } from "./routes/webhooks";

type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

export interface FeeBreakdownDto {
  readonly subtotalCents: number;
  readonly discountCents: number;
  readonly netTicketCents: number;
  readonly platformFeeCents: number;
  readonly platformVatCents: number;
  readonly gatewayFeeCents: number;
  readonly gatewayVatCents: number;
  readonly totalFeesCents: number;
  readonly buyerTotalCents: number;
  readonly organizerNetCents: number;
  readonly applicationFeeCents: number;
  readonly speiSavingsCents: number;
  readonly formatted: {
    readonly subtotal: string;
    readonly buyerTotal: string;
    readonly organizerNet: string;
    readonly speiSavings: string;
  };
}

function errorResponse(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, unknown>,
): Response {
  return c.json(
    {
      error: {
        code,
        message,
        retryable,
        request_id: c.get("requestId"),
        ...(details ? { details } : {}),
      },
    },
    status,
  );
}

const ALLOWED_DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const ALLOWED_PROD_ORIGINS = new Set(["https://eventos.now", "https://studio.eventos.now"]);

function resolveCorsOrigin(origin: string | undefined, envName: string): string | null {
  if (!origin) return null;
  if (ALLOWED_PROD_ORIGINS.has(origin)) return origin;
  if (envName !== "production" && ALLOWED_DEV_ORIGIN_RE.test(origin)) return origin;
  return null;
}

export function simulateFeesFromPayload(rawInput: unknown):
  | { readonly ok: true; readonly breakdown: FeeBreakdownDto }
  | { readonly ok: false; readonly status: 400 | 422; readonly code: string; readonly message: string; readonly details?: Record<string, unknown> } {
  const parsed = feeSimulateRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "Payload inválido para simulación de tarifas.",
      details: {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
    };
  }

  try {
    const data = parsed.data;
    const result = calculateOrderBreakdown({
      items: data.items.map((item) => ({
        kind: item.kind,
        unitPriceCents: cents(item.unitPriceCents),
        quantity: item.qty,
      })),
      method: data.method,
      feeBearer: data.feeBearer,
      ...(data.splitBuyerBps !== undefined ? { splitBuyerBps: basisPoints(data.splitBuyerBps) } : {}),
      discountCents: cents(data.discountCents),
    });

    return {
      ok: true,
      breakdown: {
        subtotalCents: toSafeNumber(result.ticketSubtotalCents),
        discountCents: toSafeNumber(result.discountCents),
        netTicketCents: toSafeNumber(result.netTicketCents),
        platformFeeCents: toSafeNumber(result.platformFeeCents),
        platformVatCents: toSafeNumber(result.platformVatCents),
        gatewayFeeCents: toSafeNumber(result.gatewayFeeCents),
        gatewayVatCents: toSafeNumber(result.gatewayVatCents),
        totalFeesCents: toSafeNumber(result.totalFeesCents),
        buyerTotalCents: toSafeNumber(result.buyerTotalCents),
        organizerNetCents: toSafeNumber(result.organizerNetCents),
        applicationFeeCents: toSafeNumber(result.applicationFeeCents),
        speiSavingsCents: toSafeNumber(result.speiSavingsCents),
        formatted: {
          subtotal: formatMxnCents(result.ticketSubtotalCents),
          buyerTotal: formatMxnCents(result.buyerTotalCents),
          organizerNet: formatMxnCents(result.organizerNetCents),
          speiSavings: formatMxnCents(result.speiSavingsCents),
        },
      },
    };
  } catch (err) {
    if (err instanceof MoneyDomainError) {
      return {
        ok: false,
        status: 422,
        code: err.code,
        message: err.message,
      };
    }
    throw err;
  }
}

export const app = new Hono<AppEnv>();
const authService = createAuthService();
const onboardingStore = createOnboardingStore();
const checkoutStore = createCheckoutStore();

app.use("*", async (c, next) => {
  const incomingId = c.req.header("X-Request-Id");
  const requestId = incomingId && /^[0-9a-f-]{36}$/i.test(incomingId) ? incomingId : generateUuidV7();
  c.set("requestId", requestId);

  const origin = c.req.header("Origin");
  const allowedOrigin = resolveCorsOrigin(origin, c.env.ENVIRONMENT);

  if (c.req.method === "OPTIONS") {
    const res = new Response(null, { status: 204 });
    res.headers.set("X-Request-Id", requestId);
    if (allowedOrigin) {
      res.headers.set("Access-Control-Allow-Origin", allowedOrigin);
      res.headers.set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      res.headers.set(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Idempotency-Key, X-Turnstile-Token, X-Queue-Pass, X-Request-Id, X-Staff-Device-Id, X-Hold-Token, X-Session-Id, X-Order-Token",
      );
      res.headers.set("Access-Control-Allow-Credentials", "true");
      res.headers.set("Vary", "Origin");
    }
    return res;
  }

  await next();

  c.header("X-Request-Id", requestId);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  if (allowedOrigin) {
    c.header("Access-Control-Allow-Origin", allowedOrigin);
    c.header("Access-Control-Allow-Credentials", "true");
    c.header("Vary", "Origin");
  }
});

app.get("/health", (c) =>
  c.json({
    ok: true,
    service: "eventos-api-core",
    environment: c.env.ENVIRONMENT,
    request_id: c.get("requestId"),
  }),
);

app.get("/api/v1/me/summary", createMeSummaryHandler(authService));
app.get("/.well-known/webauthn", createWellKnownWebAuthnHandler(authService));
app.route("/api/v1/auth", createAuthRoutes(authService));
app.route("/api/v1", createRpsRoutes({ authService }));
app.route("/api/v1/orgs", createOrgsOnboardingRoutes({ authService, store: onboardingStore }));
app.route("/api/v1", createHoldsRoutes());
app.route("/api/v1", createCheckoutRoutes({ store: checkoutStore, onboardingStore }));
app.route("/api/v1/studio", createStudioEventsRoutes({ authService, onboardingStore }));
app.route("/api/v1/studio", createStudioFinanceRoutes({ authService }));
app.route("/api/v1/staff", createStaffRoutes());
app.route("/api/webhooks", createWebhookRoutes({ store: checkoutStore }));

app.route("/api/v1/catalog", createCatalogRoutes());
app.route("/api/v1/search", createSearchRoutes());
app.route("/api/v1/og", createOgRoutes());

app.post("/api/v1/fees/simulate", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return errorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
  }

  const res = simulateFeesFromPayload(body);
  if (!res.ok) {
    return errorResponse(c, res.status, res.code, res.message, false, res.details);
  }
  return c.json(res.breakdown, 200);
});

app.notFound((c) => errorResponse(c, 404, "NOT_FOUND", "Endpoint no encontrado en api-core.", false));

app.onError((_err, c) =>
  errorResponse(c, 500, "INTERNAL_ERROR", "Error interno al procesar la solicitud.", true),
);

export default class ApiCoreEntrypoint extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Response | Promise<Response> {
    return app.fetch(request, this.env, this.ctx);
  }

  async simulateFees(rawInput: unknown): Promise<FeeBreakdownDto> {
    const res = simulateFeesFromPayload(rawInput);
    if (!res.ok) {
      throw new Error(`${res.code}: ${res.message}`);
    }
    return res.breakdown;
  }

  async getCatalog(params: {
    city?: string;
    category?: string;
    window?: string;
    includePast?: boolean;
  } = {}): Promise<CatalogResponseDto> {
    return queryCatalog(params);
  }

  async getTaxonomyManifest(): Promise<TaxonomyManifestDto> {
    return buildTaxonomyManifest();
  }

  async purgeCacheTags(tags: readonly string[]): Promise<{
    readonly purgedTags: readonly string[];
    readonly purgedUrls: number;
    readonly durationMs: number;
  }> {
    return purgeCatalogCacheTags(tags);
  }

  async searchEvents(params: SearchQueryInput = {}): Promise<SearchResponseDto> {
    return searchCatalogEvents(params, { env: this.env });
  }
}
