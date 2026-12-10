/**
 * F1-004 — Modelo puro y validación cliente (UX) para el flujo de Onboarding B2B en Promoter Studio.
 * Nota de seguridad: la validación aquí es exclusivamente UX; toda regla de slug reservado,
 * Trust Tiers 1-3, RBAC, Step-Up y cifrado OAuth se aplica de forma autoritativa en `apps/api-core`.
 */

import type { SelectOption, StepItem, TrustTierLevel } from "@eventos/ui";

export type OnboardingStepIndex = 0 | 1 | 2;
export type SelectedTierGoal = "tier_1" | "tier_2" | "tier_3";
export type GatewayProvider = "stripe_connect" | "mercadopago";

export interface OnboardingOrgState {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly city: string;
  readonly category: string;
  readonly trustTier: "tier_1" | "tier_2" | "tier_3" | "suspended";
  readonly kycStatus: "none" | "pending" | "verified" | "rejected";
  readonly rfcRegistered: boolean;
  readonly openSalesLimitCents: number | null;
  readonly capabilities: {
    readonly canPublishFreeEvents: boolean;
    readonly canPublishPaidEvents: boolean;
    readonly canUseCustomDomains: boolean;
    readonly maxFreeEventCapacity: number | null;
  };
}

export interface GatewayConnectionUiState {
  readonly status: "idle" | "redirecting" | "pending_kyc" | "connected";
  readonly accountId?: string | undefined;
  readonly chargesEnabled?: boolean | undefined;
  readonly payoutsEnabled?: boolean | undefined;
  readonly speiEnabled?: boolean | undefined;
  readonly authorizationUrl?: string | undefined;
}

export const ONBOARDING_STEPS: readonly StepItem[] = [
  {
    id: "organization",
    title: "Crear organización",
    description: "Nombre, enlace /o/slug, plaza MX y categoría",
  },
  {
    id: "trust-tiers",
    title: "Revisar Trust Tiers 1–3",
    description: "Gratis al instante, cobro directo o Enterprise",
  },
  {
    id: "payments",
    title: "Conectar pasarelas",
    description: "Stripe Connect Express y Mercado Pago OAuth",
  },
] as const;

export const MX_CITY_OPTIONS: readonly SelectOption[] = [
  { value: "cdmx", label: "Ciudad de México (CDMX)" },
  { value: "guadalajara", label: "Guadalajara, Jalisco" },
  { value: "monterrey", label: "Monterrey, Nuevo León" },
  { value: "queretaro", label: "Querétaro" },
  { value: "puebla", label: "Puebla" },
  { value: "tulum", label: "Tulum, Quintana Roo" },
  { value: "cancun", label: "Cancún, Quintana Roo" },
  { value: "merida", label: "Mérida, Yucatán" },
  { value: "playa-del-carmen", label: "Playa del Carmen" },
  { value: "oaxaca", label: "Oaxaca" },
  { value: "tijuana", label: "Tijuana, Baja California" },
] as const;

export const ORG_CATEGORY_OPTIONS: readonly SelectOption[] = [
  { value: "musica", label: "Música en vivo y clubes" },
  { value: "festivales", label: "Festivales y conciertos masivos" },
  { value: "comedia", label: "Comedia y stand-up" },
  { value: "teatro", label: "Teatro y artes escénicas" },
  { value: "experiencias", label: "Experiencias, arte y gastronomía" },
  { value: "networking", label: "Networking y comunidad" },
  { value: "congresos", label: "Congresos y conferencias" },
] as const;

export const SAT_TAX_REGIME_OPTIONS: readonly SelectOption[] = [
  { value: "601", label: "601 — General de Ley Personas Morales" },
  { value: "612", label: "612 — Personas Físicas con Actividades Empresariales" },
  { value: "626", label: "626 — Régimen Simplificado de Confianza (RESICO)" },
  { value: "603", label: "603 — Personas Morales con Fines no Lucrativos" },
] as const;

export interface TrustTierComparisonRow {
  readonly id: SelectedTierGoal;
  readonly level: TrustTierLevel;
  readonly title: string;
  readonly activationTime: string;
  readonly paidTickets: string;
  readonly openSalesCap: string;
  readonly requirements: string;
  readonly extras: string;
}

export const TRUST_TIER_COMPARISON: readonly TrustTierComparisonRow[] = [
  {
    id: "tier_1",
    level: 1,
    title: "Tier 1 · Activo (Gratis)",
    activationTime: "0 minutos (inmediato)",
    paidTickets: "Bloqueado (HTTP 403 TIER_PAYMENTS_LOCKED)",
    openSalesCap: "Solo eventos gratuitos hasta 500 registros",
    requirements: "Cuenta verificada + creación de organización",
    extras: "Cortesías QR Ed25519, pre-registros y perfil /o/slug",
  },
  {
    id: "tier_2",
    level: 2,
    title: "Tier 2 · Verificado (Pagos)",
    activationTime: "< 10 minutos automatizado",
    paidTickets: "Habilitado (cobro directo no custodio)",
    openSalesCap: "Hasta $150,000 MXN en ventas abiertas",
    requirements: "Stripe Connect Express y/o Mercado Pago OAuth + KYC",
    extras: "Apple Pay, Google Pay, SPEI $7 MXN, OXXO y badge en /o/slug",
  },
  {
    id: "tier_3",
    level: 3,
    title: "Tier 3 · Enterprise (Custom Domain)",
    activationTime: "Automático por historial o revisión admin",
    paidTickets: "Habilitado sin tope de ventas abiertas",
    openSalesCap: "Sin límite de ventas abiertas",
    requirements: "payouts_enabled + RFC MX válido + >= 2 eventos (>= 70% check-in, < 0.5% disputas)",
    extras: "Dominio propio (CF for SaaS), Cashless QR y Waiting Room prioritario",
  },
] as const;

const RESERVED_SLUGS_UX = new Set<string>([
  "api",
  "auth",
  "login",
  "logout",
  "signup",
  "register",
  "studio",
  "admin",
  "staff",
  "staff-app",
  "tickets",
  "fees",
  "promoters",
  "cashless",
  "presskit",
  "terms",
  "privacy",
  "refunds",
  "help",
  "past-shows",
  "search",
  "checkout",
  "orders",
  "webhooks",
  "health",
  "status",
  "sitemaps",
  "sitemap",
  "robots",
  "well-known",
  "static",
  "assets",
  "media",
  "cdn-cgi",
  "www",
  "app",
  "dashboard",
  "onboarding",
  "settings",
  "billing",
  "finance",
  "crm",
  "e",
  "o",
  "r",
  "cdmx",
  "ciudad-de-mexico",
  "guadalajara",
  "monterrey",
  "queretaro",
  "puebla",
  "tulum",
  "cancun",
  "merida",
  "playa-del-carmen",
  "oaxaca",
  "tijuana",
  "musica",
  "comedia",
  "networking",
  "teatro",
  "congresos",
  "festivales",
  "experiencias",
  "hoy",
  "esta-semana",
  "proxima-semana",
  "este-mes",
]);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MX_RFC_RE = /^[A-ZÑ&]{3,4}[0-9]{6}[A-Z0-9]{3}$/;

export function slugifyOrganizationName(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

export function validateOrgDisplayName(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) {
    return "Ingresa al menos 2 caracteres para el nombre de tu organización.";
  }
  if (trimmed.length > 100) {
    return "El nombre no puede exceder 100 caracteres.";
  }
  return undefined;
}

export function validateOrgSlug(raw: string): string | undefined {
  const slug = raw.trim().toLowerCase();
  if (slug.length < 3) {
    return "El enlace público debe tener al menos 3 caracteres (ej. solaris-mx).";
  }
  if (slug.length > 64) {
    return "El enlace público no puede exceder 64 caracteres.";
  }
  if (!SLUG_RE.test(slug)) {
    return "Usa únicamente letras minúsculas sin acentos, números y guiones medios.";
  }
  if (RESERVED_SLUGS_UX.has(slug)) {
    return `"${slug}" está reservado por el sistema de eventos.now. Elige otro enlace.`;
  }
  return undefined;
}

export function validateMexicanRfc(raw: string): string | undefined {
  const rfc = raw.trim().toUpperCase();
  if (rfc.length === 0) {
    return "Ingresa tu RFC mexicano de 12 (persona moral) o 13 caracteres (persona física).";
  }
  if (!MX_RFC_RE.test(rfc)) {
    return "Formato de RFC inválido. Ejemplo persona moral: DSO240115AB3.";
  }
  return undefined;
}

export function resolveApiCoreBaseUrl(): string {
  const configured: unknown = import.meta.env.VITE_API_CORE_URL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim().replace(/\/$/, "");
  }
  return "";
}

export function extractOnboardingApiError(
  payload: unknown,
  fallback: string,
): { readonly code: string | null; readonly message: string } {
  if (payload && typeof payload === "object") {
    const errObj: unknown = Reflect.get(payload, "error");
    if (errObj && typeof errObj === "object") {
      const codeRaw: unknown = Reflect.get(errObj, "code");
      const msgRaw: unknown = Reflect.get(errObj, "message");
      return {
        code: typeof codeRaw === "string" ? codeRaw : null,
        message: typeof msgRaw === "string" && msgRaw.trim().length > 0 ? msgRaw : fallback,
      };
    }
  }
  return { code: null, message: fallback };
}

export function trustTierToBadgeLevel(
  tier: OnboardingOrgState["trustTier"],
): TrustTierLevel {
  if (tier === "tier_3") return 3;
  if (tier === "tier_2") return 2;
  return 1;
}

export function parseOnboardingOrgFromResponse(payload: unknown): OnboardingOrgState | null {
  if (!payload || typeof payload !== "object") return null;
  const orgRaw: unknown = Reflect.get(payload, "organization");
  if (!orgRaw || typeof orgRaw !== "object") return null;

  const id: unknown = Reflect.get(orgRaw, "id");
  const slug: unknown = Reflect.get(orgRaw, "slug");
  const displayName: unknown = Reflect.get(orgRaw, "displayName");
  const city: unknown = Reflect.get(orgRaw, "city");
  const category: unknown = Reflect.get(orgRaw, "category");
  const trustTier: unknown = Reflect.get(orgRaw, "trustTier");
  const kycStatus: unknown = Reflect.get(orgRaw, "kycStatus");
  const rfcRegistered: unknown = Reflect.get(orgRaw, "rfcRegistered");
  const openSalesLimitCents: unknown = Reflect.get(orgRaw, "openSalesLimitCents");
  const capabilitiesRaw: unknown = Reflect.get(orgRaw, "capabilities");

  if (
    typeof id !== "string" ||
    typeof slug !== "string" ||
    typeof displayName !== "string" ||
    typeof city !== "string" ||
    typeof category !== "string" ||
    (trustTier !== "tier_1" &&
      trustTier !== "tier_2" &&
      trustTier !== "tier_3" &&
      trustTier !== "suspended") ||
    (kycStatus !== "none" &&
      kycStatus !== "pending" &&
      kycStatus !== "verified" &&
      kycStatus !== "rejected") ||
    !capabilitiesRaw ||
    typeof capabilitiesRaw !== "object"
  ) {
    return null;
  }

  const canPublishFreeEvents: unknown = Reflect.get(capabilitiesRaw, "canPublishFreeEvents");
  const canPublishPaidEvents: unknown = Reflect.get(capabilitiesRaw, "canPublishPaidEvents");
  const canUseCustomDomains: unknown = Reflect.get(capabilitiesRaw, "canUseCustomDomains");
  const maxFreeEventCapacity: unknown = Reflect.get(capabilitiesRaw, "maxFreeEventCapacity");

  return {
    id,
    slug,
    displayName,
    city,
    category,
    trustTier,
    kycStatus,
    rfcRegistered: rfcRegistered === true,
    openSalesLimitCents: typeof openSalesLimitCents === "number" ? openSalesLimitCents : null,
    capabilities: {
      canPublishFreeEvents: canPublishFreeEvents === true,
      canPublishPaidEvents: canPublishPaidEvents === true,
      canUseCustomDomains: canUseCustomDomains === true,
      maxFreeEventCapacity: typeof maxFreeEventCapacity === "number" ? maxFreeEventCapacity : null,
    },
  };
}
