/**
 * F1-009 (🟡 Tier Amarillo) — Perfil Público de Organizadores (`/api/v1/orgs/:slug/public`),
 * Enlaces Cortos RP (`/api/v1/rps/:code`), Gestión RBAC (`/api/v1/orgs/:orgId/rps`)
 * y Helper Puro de Atribución 30d (`resolveRpOrderAttribution`).
 *
 * Cumple RF-08, RF-11, ADR-005, ADR-006, ADR-008 y api-contracts.md §2.5:
 * - Los compradores NUNCA tienen perfil público (`GET /api/v1/orgs/jairbonilla/public` -> 404 ORG_NOT_FOUND).
 * - Todo cálculo de comisión RP usa enteros `Cents` BIGINT + `basisPoints` (`roundBps`), cero `float`.
 * - Aislamiento estricto cross-tenant en RBAC (`requireOrgPermission` `"rps:manage"`) y en atribución de órdenes.
 * - Enlaces sociales validados estrictamente a `https://` (cero `javascript:` / `data:` / `http:`).
 */

import {
  MoneyDomainError,
  RESERVED_SLUGS,
  SLUG_REGEX,
  ZERO_CENTS,
  addCents,
  basisPoints,
  cents,
  generateUuidV7,
  isValidUuid,
  roundBps,
  toSafeNumber,
  type Cents,
} from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import { emitSafeAuditLog } from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import { extractClientIp } from "../../auth/session";
import { authErrorResponse, parseStrictJsonObject, type AuthAppEnv } from "../../auth/types";
import { requireOrgPermission } from "../../middleware/rbac";
import { queryCatalog } from "./catalog";

export const RP_COOKIE_NAME = "ev_rp";
export const RP_ATTRIBUTION_MAX_AGE_SECONDS = 2_592_000; // 30 días = 30 * 24 * 60 * 60
export const MAX_RP_COMMISSION_BPS = 3_000; // 30.00% máx en basis points enteros
const MAX_COURTESY_QUOTA = 500;
const PUBLIC_ORG_CACHE_CONTROL = "public, max-age=60, s-maxage=300";

const RP_CODE_REGEX = /^[a-z0-9_-]{3,32}$/;
const ORG_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

type PublicTrustTierLevel = 1 | 2 | 3;

interface PublicOrgSocialLink {
  readonly id: string;
  readonly network: "instagram" | "website" | "tiktok" | "x" | "spotify";
  readonly label: string;
  readonly url: string;
}

interface PublicOrgUpcomingEventDto {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly startsAt: string;
  readonly dateLabel: string;
  readonly venueName: string;
  readonly city: string;
  readonly imageSrc: string;
  readonly imageAlt: string;
  readonly minPriceCents: number;
  readonly statusTag?: "live" | "last" | undefined;
  readonly statusLabel?: string | undefined;
}

export interface PublicOrganizationProfileDto {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly city: string;
  readonly citySlug: string;
  readonly bio: string;
  readonly trustTier: PublicTrustTierLevel;
  readonly verifiedBadge: boolean;
  readonly socials: readonly PublicOrgSocialLink[];
  readonly upcomingEvents: readonly PublicOrgUpcomingEventDto[];
  readonly pastEventsCount: number;
}

interface RpLinkRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly orgSlug: string;
  readonly eventId: string | null;
  readonly eventSlug: string | null;
  readonly code: string;
  readonly displayName: string;
  readonly redirectPath: string;
  readonly commissionBps: number;
  readonly courtesyQuota: number;
  readonly isActive: boolean;
  readonly clicks: number;
  readonly attributedOrders: number;
  readonly attributedRevenueCents: Cents;
  readonly attributedCommissionCents: Cents;
  readonly createdAt: string;
}

export interface RpLinkDto {
  readonly id: string;
  readonly organizationId: string;
  readonly orgSlug: string;
  readonly eventId: string | null;
  readonly eventSlug: string | null;
  readonly code: string;
  readonly displayName: string;
  readonly redirectPath: string;
  readonly commissionBps: number;
  readonly courtesyQuota: number;
  readonly isActive: boolean;
  readonly clicks: number;
  readonly attributedOrders: number;
  readonly attributedRevenueCents: number;
  readonly attributedCommissionCents: number;
  readonly createdAt: string;
}

export interface RpPublicResolutionDto {
  readonly code: string;
  readonly orgSlug: string;
  readonly eventSlug: string | null;
  readonly redirectPath: string;
  readonly cookieName: typeof RP_COOKIE_NAME;
  readonly maxAgeSeconds: typeof RP_ATTRIBUTION_MAX_AGE_SECONDS;
}

export interface RpsStore {
  getPublicOrgBySlug(slug: string): PublicOrganizationProfileDto | null;
  getPublicOrgById(orgId: string): PublicOrganizationProfileDto | null;
  upsertPublicOrg(org: PublicOrganizationProfileDto): PublicOrganizationProfileDto;
  getRpByCode(code: string): RpLinkRecord | null;
  listRpsByOrg(orgId: string): readonly RpLinkRecord[];
  createRp(record: RpLinkRecord): RpLinkRecord;
  recordClick(code: string): RpLinkRecord | null;
  recordAttributedOrder(
    code: string,
    netTicketCents: Cents,
    commissionCents: Cents,
  ): RpLinkRecord | null;
}

interface ResolveRpOrderAttributionInput {
  readonly orgId: string;
  readonly rpCode: string | null | undefined;
  readonly netTicketCents: Cents | bigint | number;
  readonly eventId?: string | null | undefined;
}

type ResolveRpOrderAttributionResult =
  | {
      readonly attributed: true;
      readonly rpLinkId: string;
      readonly rpCode: string;
      readonly organizationId: string;
      readonly commissionBps: number;
      readonly netTicketCents: Cents;
      readonly commissionCents: Cents;
      readonly commissionCentsNumber: number;
    }
  | {
      readonly attributed: false;
      readonly reason:
        | "INVALID_CODE"
        | "INVALID_AMOUNT"
        | "RP_NOT_FOUND"
        | "RP_INACTIVE"
        | "CROSS_ORG_MISMATCH"
        | "EVENT_MISMATCH";
      readonly commissionCents: Cents;
    };

interface RpsEventOwnershipMatch {
  readonly id: string;
  readonly slug: string;
  readonly organizationId: string;
}

interface RpsRoutesOptions {
  readonly authService: AuthService;
  readonly store?: RpsStore | undefined;
  readonly resolveEventOwner?:
    | ((ref: { readonly eventId: string | null; readonly eventSlug: string | null }) => RpsEventOwnershipMatch | null)
    | undefined;
  readonly onRpCreated?:
    | ((rp: RpLinkRecord, ctx: { readonly actorUserId: string; readonly env?: Env | undefined }) => void | Promise<void>)
    | undefined;
  readonly isPersistenceActive?: ((env?: Env) => boolean) | undefined;
  readonly resolvePublicRpFromPersistence?:
    | ((code: string, env?: Env) => Promise<RpPublicResolutionDto | null>)
    | undefined;
  readonly resolvePublicOrgFromPersistence?:
    | ((slug: string, env?: Env) => Promise<PublicOrganizationProfileDto | null>)
    | undefined;
}

const CREATE_RP_ALLOWED_KEYS = new Set<string>([
  "code",
  "displayName",
  "eventId",
  "eventSlug",
  "commissionBps",
  "courtesyQuota",
  "isActive",
]);

interface ParsedCreateRpPayload {
  readonly code: string;
  readonly displayName: string;
  readonly eventId: string | null;
  readonly eventSlug: string | null;
  readonly commissionBps: number;
  readonly courtesyQuota: number;
  readonly isActive: boolean;
}

function parseCreateRpPayload(
  rawBody: unknown,
):
  | { readonly ok: true; readonly data: ParsedCreateRpPayload }
  | { readonly ok: false; readonly issues: ReadonlyArray<{ readonly path: string; readonly message: string }> } {
  const obj = parseStrictJsonObject(rawBody, CREATE_RP_ALLOWED_KEYS);
  if (!obj) {
    return {
      ok: false,
      issues: [{ path: "", message: "Objeto JSON inválido o con campos no permitidos." }],
    };
  }

  const issues: Array<{ path: string; message: string }> = [];

  const rawCode = typeof obj.code === "string" ? obj.code.trim().toLowerCase() : "";
  if (!RP_CODE_REGEX.test(rawCode)) {
    issues.push({ path: "code", message: "El código RP debe cumplir ^[a-z0-9_-]{3,32}$." });
  }

  const rawDisplayName = typeof obj.displayName === "string" ? obj.displayName.trim() : "";
  if (rawDisplayName.length < 2 || rawDisplayName.length > 80) {
    issues.push({ path: "displayName", message: "displayName debe tener entre 2 y 80 caracteres." });
  }

  let eventId: string | null = null;
  if (obj.eventId !== undefined && obj.eventId !== null) {
    if (typeof obj.eventId !== "string" || !isValidUuid(obj.eventId)) {
      issues.push({ path: "eventId", message: "eventId debe ser un UUID válido." });
    } else {
      eventId = obj.eventId;
    }
  }

  let eventSlug: string | null = null;
  if (obj.eventSlug !== undefined && obj.eventSlug !== null) {
    if (typeof obj.eventSlug !== "string") {
      issues.push({ path: "eventSlug", message: "eventSlug debe ser una cadena válida." });
    } else {
      const cleanSlug = obj.eventSlug.trim().toLowerCase();
      if (cleanSlug.length < 3 || cleanSlug.length > 96 || !SLUG_REGEX.test(cleanSlug)) {
        issues.push({ path: "eventSlug", message: "eventSlug no cumple el formato de slug." });
      } else {
        eventSlug = cleanSlug;
      }
    }
  }

  const rawCommission = obj.commissionBps;
  if (
    typeof rawCommission !== "number" ||
    !Number.isSafeInteger(rawCommission) ||
    rawCommission < 0 ||
    rawCommission > MAX_RP_COMMISSION_BPS
  ) {
    issues.push({
      path: "commissionBps",
      message: `commissionBps debe ser un entero entre 0 y ${MAX_RP_COMMISSION_BPS} (cero float).`,
    });
  }

  let courtesyQuota = 0;
  if (obj.courtesyQuota !== undefined) {
    if (
      typeof obj.courtesyQuota !== "number" ||
      !Number.isSafeInteger(obj.courtesyQuota) ||
      obj.courtesyQuota < 0 ||
      obj.courtesyQuota > MAX_COURTESY_QUOTA
    ) {
      issues.push({
        path: "courtesyQuota",
        message: `courtesyQuota debe ser un entero entre 0 y ${MAX_COURTESY_QUOTA}.`,
      });
    } else {
      courtesyQuota = obj.courtesyQuota;
    }
  }

  let isActive = true;
  if (obj.isActive !== undefined) {
    if (typeof obj.isActive !== "boolean") {
      issues.push({ path: "isActive", message: "isActive debe ser booleano." });
    } else {
      isActive = obj.isActive;
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    data: {
      code: rawCode,
      displayName: rawDisplayName,
      eventId,
      eventSlug,
      commissionBps: rawCommission as number,
      courtesyQuota,
      isActive,
    },
  };
}

function sanitizeHttpsSocialUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (!parsed.hostname || !parsed.hostname.includes(".")) return null;
  return parsed.toString();
}

function sanitizeSocialLinks(links: readonly PublicOrgSocialLink[]): readonly PublicOrgSocialLink[] {
  const safe: PublicOrgSocialLink[] = [];
  for (const link of links) {
    const cleanUrl = sanitizeHttpsSocialUrl(link.url);
    if (!cleanUrl) continue;
    safe.push({
      id: link.id,
      network: link.network,
      label: link.label,
      url: cleanUrl,
    });
  }
  return safe;
}

interface OrgSeedMetadata {
  readonly bio: string;
  readonly socials: readonly PublicOrgSocialLink[];
}

const SEED_ORG_METADATA: Readonly<Record<string, OrgSeedMetadata>> = {
  "solaris-mx": {
    bio: "Productora curada de sesiones de organic house y música electrónica al aire libre entre viñedos y arquitectura en Querétaro y Bajío.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@solaris.mx",
        url: "https://instagram.com/solaris.mx",
      },
      {
        id: "web",
        network: "website",
        label: "solarismx.com",
        url: "https://solarismx.com",
      },
    ],
  },
  "distrito-vivo": {
    bio: "Festivales de gran formato y curaduría independiente en Ciudad de México con producción sonora de clase mundial y boletería directa.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@distritovivo.cdmx",
        url: "https://instagram.com/distritovivo.cdmx",
      },
      {
        id: "web",
        network: "website",
        label: "distritovivo.mx",
        url: "https://distritovivo.mx",
      },
    ],
  },
  "boveda-puebla": {
    bio: "Club industrial y colectivo de techno en San Andrés Cholula, Puebla. Sesiones all-night-long en formatos de aforo controlado.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@bovedapuebla",
        url: "https://instagram.com/bovedapuebla",
      },
    ],
  },
  "roma-sound-system": {
    bio: "Bar de escucha Hi-Fi y sesiones de vinilo en la colonia Roma Norte, Ciudad de México. House, jazz y selección analógica semanal.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@romasoundsystem",
        url: "https://instagram.com/romasoundsystem",
      },
      {
        id: "spotify",
        network: "spotify",
        label: "Sesiones Hi-Fi",
        url: "https://open.spotify.com/user/romasoundsystem",
      },
    ],
  },
  "comedia-norte": {
    bio: "Casa de stand-up y giras de comedia en vivo en Barrio Antiguo, Monterrey y el norte de México.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@comedianorte",
        url: "https://instagram.com/comedianorte",
      },
      {
        id: "web",
        network: "website",
        label: "comedianorte.mx",
        url: "https://comedianorte.mx",
      },
    ],
  },
  "colonia-club": {
    bio: "Atardeceres de afro-house y terrazas arquitectónicas en la Colonia Americana de Guadalajara.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@coloniaclub.gdl",
        url: "https://instagram.com/coloniaclub.gdl",
      },
    ],
  },
  "casa-agave": {
    bio: "Experiencias culturales, música acústica en patios coloniales y catas con maestros mezcaleros de Oaxaca.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@casaagave.oax",
        url: "https://instagram.com/casaagave.oax",
      },
    ],
  },
  "selva-sonora": {
    bio: "Santuarios sonoros y sesiones sunrise en la Riviera Maya y Cancún con operación sostenible y acceso QR offline.",
    socials: [
      {
        id: "ig",
        network: "instagram",
        label: "@selvasonora.mx",
        url: "https://instagram.com/selvasonora.mx",
      },
      {
        id: "web",
        network: "website",
        label: "selvasonora.mx",
        url: "https://selvasonora.mx",
      },
    ],
  },
  "foro-creativo": {
    bio: "Encuentros de networking, industria musical y tecnología para promotores y creadores independientes en CDMX.",
    socials: [
      {
        id: "web",
        network: "website",
        label: "forocreativo.mx",
        url: "https://forocreativo.mx",
      },
    ],
  },
};

const SEED_RP_LINKS: readonly RpLinkRecord[] = [
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20268001",
    organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260014",
    orgSlug: "roma-sound-system",
    eventId: "019b04a2-8c1e-7a21-b410-9f4a20260104",
    eventSlug: "noche-de-vinilo-club-tokio",
    code: "diego-cdmx",
    displayName: "Diego Morales · RP CDMX",
    redirectPath: "/e/noche-de-vinilo-club-tokio",
    commissionBps: 800,
    courtesyQuota: 10,
    isActive: true,
    clicks: 42,
    attributedOrders: 7,
    attributedRevenueCents: cents(245_000),
    attributedCommissionCents: cents(19_600),
    createdAt: "2026-12-01T18:00:00.000Z",
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20268002",
    organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
    orgSlug: "solaris-mx",
    eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
    eventSlug: "solaris-sessions-vinicola-el-marques",
    code: "valeria-qro",
    displayName: "Valeria Ríos · Embajadora QRO",
    redirectPath: "/e/solaris-sessions-vinicola-el-marques",
    commissionBps: 1_000,
    courtesyQuota: 12,
    isActive: true,
    clicks: 68,
    attributedOrders: 11,
    attributedRevenueCents: cents(1_045_000),
    attributedCommissionCents: cents(104_500),
    createdAt: "2026-12-01T19:00:00.000Z",
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20268003",
    organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260015",
    orgSlug: "comedia-norte",
    eventId: null,
    eventSlug: null,
    code: "sofia-mty",
    displayName: "Sofía Garza · RP Monterrey",
    redirectPath: "/o/comedia-norte",
    commissionBps: 500,
    courtesyQuota: 6,
    isActive: true,
    clicks: 29,
    attributedOrders: 5,
    attributedRevenueCents: cents(192_000),
    attributedCommissionCents: cents(9_600),
    createdAt: "2026-12-02T17:00:00.000Z",
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20268004",
    organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260012",
    orgSlug: "distrito-vivo",
    eventId: "019b04a2-8c1e-7a21-b410-9f4a20260102",
    eventSlug: "nocturna-fest-parque-bicentenario",
    code: "mateo-fest",
    displayName: "Mateo Silva · RP Festivales",
    redirectPath: "/e/nocturna-fest-parque-bicentenario",
    commissionBps: 750,
    courtesyQuota: 15,
    isActive: true,
    clicks: 115,
    attributedOrders: 14,
    attributedRevenueCents: cents(2_030_000),
    attributedCommissionCents: cents(152_250),
    createdAt: "2026-12-03T16:00:00.000Z",
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20268005",
    organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
    orgSlug: "solaris-mx",
    eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
    eventSlug: "solaris-sessions-vinicola-el-marques",
    code: "inactivo-rp",
    displayName: "RP Pausado · Histórico",
    redirectPath: "/e/solaris-sessions-vinicola-el-marques",
    commissionBps: 500,
    courtesyQuota: 0,
    isActive: false,
    clicks: 4,
    attributedOrders: 0,
    attributedRevenueCents: ZERO_CENTS,
    attributedCommissionCents: ZERO_CENTS,
    createdAt: "2026-11-20T12:00:00.000Z",
  },
];

function buildSeedPublicOrgs(): readonly PublicOrganizationProfileDto[] {
  const catalog = queryCatalog({ includePast: true });
  const allEvents = [...catalog.events, ...catalog.pastEvents];
  const bySlug = new Map<
    string,
    {
      id: string;
      slug: string;
      name: string;
      city: string;
      citySlug: string;
      trustTier: PublicTrustTierLevel;
      upcomingEvents: PublicOrgUpcomingEventDto[];
      pastEventsCount: number;
    }
  >();

  for (const ev of allEvents) {
    let entry = bySlug.get(ev.organizer.slug);
    if (!entry) {
      entry = {
        id: ev.organizer.id,
        slug: ev.organizer.slug,
        name: ev.organizer.name,
        city: ev.cityLabel,
        citySlug: ev.citySlug,
        trustTier: ev.organizer.trustTier,
        upcomingEvents: [],
        pastEventsCount: 0,
      };
      bySlug.set(ev.organizer.slug, entry);
    }

    if (ev.status === "past") {
      entry.pastEventsCount += 1;
    } else {
      entry.upcomingEvents.push({
        id: ev.id,
        slug: ev.slug,
        title: ev.title,
        startsAt: ev.startsAt,
        dateLabel: ev.dateLabel,
        venueName: ev.venue.name,
        city: ev.cityLabel,
        imageSrc: ev.imageSrc,
        imageAlt: ev.imageAlt,
        minPriceCents: ev.minPriceCents,
        statusTag: ev.statusTag,
        statusLabel: ev.statusLabel,
      });
    }
  }

  const out: PublicOrganizationProfileDto[] = [];
  for (const entry of bySlug.values()) {
    const meta = SEED_ORG_METADATA[entry.slug];
    out.push({
      id: entry.id,
      slug: entry.slug,
      name: entry.name,
      city: entry.city,
      citySlug: entry.citySlug,
      bio:
        meta?.bio ??
        `Organizador verificado en eventos.now con cobro directo sin custodia en ${entry.city}.`,
      trustTier: entry.trustTier,
      verifiedBadge: entry.trustTier >= 2,
      socials: sanitizeSocialLinks(meta?.socials ?? []),
      upcomingEvents: entry.upcomingEvents,
      pastEventsCount: entry.pastEventsCount,
    });
  }
  return out;
}

class InMemoryRpsStore implements RpsStore {
  private readonly orgsBySlug = new Map<string, PublicOrganizationProfileDto>();
  private readonly orgSlugById = new Map<string, string>();
  private readonly rpsByCode = new Map<string, RpLinkRecord>();

  constructor(options: { readonly seedDemoData?: boolean | undefined } = {}) {
    if (options.seedDemoData !== false) {
      for (const org of buildSeedPublicOrgs()) {
        this.upsertPublicOrg(org);
      }
      for (const rp of SEED_RP_LINKS) {
        this.rpsByCode.set(rp.code.toLowerCase(), rp);
      }
    }
  }

  getPublicOrgBySlug(slug: string): PublicOrganizationProfileDto | null {
    return this.orgsBySlug.get(slug.trim().toLowerCase()) ?? null;
  }

  getPublicOrgById(orgId: string): PublicOrganizationProfileDto | null {
    const slug = this.orgSlugById.get(orgId);
    if (!slug) return null;
    return this.orgsBySlug.get(slug) ?? null;
  }

  upsertPublicOrg(org: PublicOrganizationProfileDto): PublicOrganizationProfileDto {
    const normalizedSlug = org.slug.trim().toLowerCase();
    const sanitized: PublicOrganizationProfileDto = {
      ...org,
      slug: normalizedSlug,
      verifiedBadge: org.trustTier >= 2,
      socials: sanitizeSocialLinks(org.socials),
    };
    this.orgsBySlug.set(normalizedSlug, sanitized);
    this.orgSlugById.set(sanitized.id, normalizedSlug);
    return sanitized;
  }

  getRpByCode(code: string): RpLinkRecord | null {
    return this.rpsByCode.get(code.trim().toLowerCase()) ?? null;
  }

  listRpsByOrg(orgId: string): readonly RpLinkRecord[] {
    const items: RpLinkRecord[] = [];
    for (const rp of this.rpsByCode.values()) {
      if (rp.organizationId === orgId) {
        items.push(rp);
      }
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  createRp(record: RpLinkRecord): RpLinkRecord {
    const normalizedCode = record.code.trim().toLowerCase();
    const saved: RpLinkRecord = {
      ...record,
      code: normalizedCode,
    };
    this.rpsByCode.set(normalizedCode, saved);
    return saved;
  }

  recordClick(code: string): RpLinkRecord | null {
    const normalizedCode = code.trim().toLowerCase();
    const existing = this.rpsByCode.get(normalizedCode);
    if (!existing) return null;
    const updated: RpLinkRecord = {
      ...existing,
      clicks: existing.clicks + 1,
    };
    this.rpsByCode.set(normalizedCode, updated);
    return updated;
  }

  recordAttributedOrder(
    code: string,
    netTicketCents: Cents,
    commissionCents: Cents,
  ): RpLinkRecord | null {
    const normalizedCode = code.trim().toLowerCase();
    const existing = this.rpsByCode.get(normalizedCode);
    if (!existing) return null;
    const updated: RpLinkRecord = {
      ...existing,
      attributedOrders: existing.attributedOrders + 1,
      attributedRevenueCents: addCents(existing.attributedRevenueCents, netTicketCents),
      attributedCommissionCents: addCents(existing.attributedCommissionCents, commissionCents),
    };
    this.rpsByCode.set(normalizedCode, updated);
    return updated;
  }
}

export function createRpsStore(options: { readonly seedDemoData?: boolean | undefined } = {}): RpsStore {
  return new InMemoryRpsStore(options);
}

function toRpLinkDto(record: RpLinkRecord): RpLinkDto {
  return {
    id: record.id,
    organizationId: record.organizationId,
    orgSlug: record.orgSlug,
    eventId: record.eventId,
    eventSlug: record.eventSlug,
    code: record.code,
    displayName: record.displayName,
    redirectPath: record.redirectPath,
    commissionBps: record.commissionBps,
    courtesyQuota: record.courtesyQuota,
    isActive: record.isActive,
    clicks: record.clicks,
    attributedOrders: record.attributedOrders,
    attributedRevenueCents: toSafeNumber(record.attributedRevenueCents),
    attributedCommissionCents: toSafeNumber(record.attributedCommissionCents),
    createdAt: record.createdAt,
  };
}

function normalizeRpCodeInput(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (!RP_CODE_REGEX.test(normalized)) return null;
  return normalized;
}

/**
 * Helper puro de atribución de orden a un promotor RP (RF-11 / ADR-005).
 * - No muta el store.
 * - Valida que el código exista, esté activo y pertenezca exactamente al mismo `orgId` (aislamiento cross-tenant).
 * - Calcula la comisión en centavos `BIGINT` (`Cents`) usando `basisPoints` y `roundBps` (redondeo entero half-up, cero float).
 */
export function resolveRpOrderAttribution(
  store: Pick<RpsStore, "getRpByCode">,
  input: ResolveRpOrderAttributionInput,
): ResolveRpOrderAttributionResult {
  if (!isValidUuid(input.orgId)) {
    return { attributed: false, reason: "CROSS_ORG_MISMATCH", commissionCents: ZERO_CENTS };
  }

  let safeNetTicketCents: Cents;
  try {
    safeNetTicketCents = cents(input.netTicketCents);
  } catch (err) {
    if (err instanceof MoneyDomainError) {
      return { attributed: false, reason: "INVALID_AMOUNT", commissionCents: ZERO_CENTS };
    }
    throw err;
  }

  const normalizedCode = normalizeRpCodeInput(input.rpCode);
  if (!normalizedCode) {
    return { attributed: false, reason: "INVALID_CODE", commissionCents: ZERO_CENTS };
  }

  const rp = store.getRpByCode(normalizedCode);
  if (!rp) {
    return { attributed: false, reason: "RP_NOT_FOUND", commissionCents: ZERO_CENTS };
  }

  if (!rp.isActive) {
    return { attributed: false, reason: "RP_INACTIVE", commissionCents: ZERO_CENTS };
  }

  if (rp.organizationId !== input.orgId) {
    return { attributed: false, reason: "CROSS_ORG_MISMATCH", commissionCents: ZERO_CENTS };
  }

  if (input.eventId && rp.eventId && rp.eventId !== input.eventId) {
    return { attributed: false, reason: "EVENT_MISMATCH", commissionCents: ZERO_CENTS };
  }

  const bps = basisPoints(rp.commissionBps);
  const commissionCents = roundBps(safeNetTicketCents, bps);

  return {
    attributed: true,
    rpLinkId: rp.id,
    rpCode: rp.code,
    organizationId: rp.organizationId,
    commissionBps: rp.commissionBps,
    netTicketCents: safeNetTicketCents,
    commissionCents,
    commissionCentsNumber: toSafeNumber(commissionCents),
  };
}

function ensureRequestId(c: Context<AuthAppEnv>): string {
  const existing = c.get("requestId");
  if (existing) return existing;
  const fresh = generateUuidV7();
  c.set("requestId", fresh);
  return fresh;
}

export function createRpsRoutes(options: RpsRoutesOptions): Hono<AuthAppEnv> {
  const { authService } = options;
  const store = options.store ?? createRpsStore();
  const router = new Hono<AuthAppEnv>();

  /**
   * 1. GET /api/v1/orgs/:slug/public — Perfil público de organizador (RF-08 / ADR-008).
   * Los compradores normales (ej. `jairbonilla`) jamás tienen perfil público -> 404 ORG_NOT_FOUND.
   */
  router.get("/orgs/:slug/public", async (c) => {
    ensureRequestId(c);
    const rawSlug = c.req.param("slug").trim().toLowerCase();

    if (
      rawSlug.length < 3 ||
      rawSlug.length > 64 ||
      !ORG_SLUG_REGEX.test(rawSlug) ||
      RESERVED_SLUGS.has(rawSlug)
    ) {
      c.header("Cache-Control", "public, max-age=30");
      return authErrorResponse(
        c,
        404,
        "ORG_NOT_FOUND",
        "Organización pública no encontrada.",
        false,
      );
    }

    // LOW-2: When PG17 persistence is active, PG17 is the sole authoritative source (never serve stale warm RAM)
    if (options.isPersistenceActive?.(c.env)) {
      const fromPg = await options.resolvePublicOrgFromPersistence?.(rawSlug, c.env);
      if (fromPg) {
        c.header("Cache-Control", PUBLIC_ORG_CACHE_CONTROL);
        c.header("Cache-Tag", `org:${fromPg.slug}`);
        return c.json(fromPg, 200);
      }
      c.header("Cache-Control", "public, max-age=30");
      return authErrorResponse(
        c,
        404,
        "ORG_NOT_FOUND",
        "Organización pública no encontrada.",
        false,
      );
    }

    const fromRpsStore = store.getPublicOrgBySlug(rawSlug);
    if (fromRpsStore) {
      c.header("Cache-Control", PUBLIC_ORG_CACHE_CONTROL);
      c.header("Cache-Tag", `org:${fromRpsStore.slug}`);
      return c.json(fromRpsStore, 200);
    }

    const fromPg = await options.resolvePublicOrgFromPersistence?.(rawSlug, c.env);
    if (fromPg) {
      c.header("Cache-Control", PUBLIC_ORG_CACHE_CONTROL);
      c.header("Cache-Tag", `org:${fromPg.slug}`);
      return c.json(fromPg, 200);
    }

    c.header("Cache-Control", "public, max-age=30");
    return authErrorResponse(
      c,
      404,
      "ORG_NOT_FOUND",
      "Organización pública no encontrada.",
      false,
    );
  });

  /**
   * 2. GET /api/v1/rps/:code — Resolución pública de enlace corto de promotor RP (RF-11).
   * Códigos inválidos, inactivos o inexistentes -> 404 RP_NOT_FOUND.
   */
  router.get("/rps/:code", async (c) => {
    ensureRequestId(c);
    c.header("Cache-Control", "private, no-store");

    const normalizedCode = normalizeRpCodeInput(c.req.param("code"));
    if (!normalizedCode) {
      return authErrorResponse(
        c,
        404,
        "RP_NOT_FOUND",
        "Enlace de promotor RP no encontrado.",
        false,
      );
    }

    // LOW-2: When PG17 persistence is active, PG17 is the sole authoritative source (enforces active & non-suspended org)
    if (options.isPersistenceActive?.(c.env)) {
      const fromPg = await options.resolvePublicRpFromPersistence?.(normalizedCode, c.env);
      if (fromPg) {
        return c.json(fromPg, 200);
      }
      return authErrorResponse(
        c,
        404,
        "RP_NOT_FOUND",
        "Enlace de promotor RP no encontrado o inactivo.",
        false,
      );
    }

    const record = store.getRpByCode(normalizedCode);
    if (record && record.isActive) {
      store.recordClick(record.code);
      const payload: RpPublicResolutionDto = {
        code: record.code,
        orgSlug: record.orgSlug,
        eventSlug: record.eventSlug,
        redirectPath: record.redirectPath,
        cookieName: RP_COOKIE_NAME,
        maxAgeSeconds: RP_ATTRIBUTION_MAX_AGE_SECONDS,
      };
      return c.json(payload, 200);
    }

    const fromPg = await options.resolvePublicRpFromPersistence?.(normalizedCode, c.env);
    if (fromPg) {
      return c.json(fromPg, 200);
    }

    return authErrorResponse(
      c,
      404,
      "RP_NOT_FOUND",
      "Enlace de promotor RP no encontrado o inactivo.",
      false,
    );
  });

  /**
   * 3. GET /api/v1/orgs/:orgId/rps — Listado de códigos RP y métricas agregadas (RBAC `"rps:manage"`).
   */
  router.get(
    "/orgs/:orgId/rps",
    requireOrgPermission(authService, { permission: "rps:manage" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const rps = store.listRpsByOrg(orgId);
      const items = rps.map(toRpLinkDto);

      let totalClicks = 0;
      let totalAttributedOrders = 0;
      let totalRevenue = ZERO_CENTS;
      let totalCommission = ZERO_CENTS;
      let activeLinks = 0;

      for (const rp of rps) {
        if (rp.isActive) activeLinks += 1;
        totalClicks += rp.clicks;
        totalAttributedOrders += rp.attributedOrders;
        totalRevenue = addCents(totalRevenue, rp.attributedRevenueCents);
        totalCommission = addCents(totalCommission, rp.attributedCommissionCents);
      }

      return c.json(
        {
          organizationId: orgId,
          items,
          summary: {
            totalLinks: items.length,
            activeLinks,
            clicks: totalClicks,
            attributedOrders: totalAttributedOrders,
            attributedRevenueCents: toSafeNumber(totalRevenue),
            attributedCommissionCents: toSafeNumber(totalCommission),
          },
        },
        200,
      );
    },
  );

  /**
   * 4. POST /api/v1/orgs/:orgId/rps — Creación de código corto RP (RBAC `"rps:manage"`).
   * Roles permitidos por matriz F1-003: `owner`, `admin`, `promoter_manager`, `promoter`.
   */
  router.post(
    "/orgs/:orgId/rps",
    requireOrgPermission(authService, { permission: "rps:manage" }),
    async (c) => {
      const requestId = ensureRequestId(c);
      const orgId = c.req.param("orgId");
      const actor = c.get("authUser");

      const orgProfile = store.getPublicOrgById(orgId);
      const authOrg = authService.store.getOrganizationById(orgId);
      const orgSlug = orgProfile?.slug ?? authOrg?.slug ?? null;

      if (!orgSlug || !actor) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const parsed = parseCreateRpPayload(rawBody);
      if (!parsed.ok) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Payload inválido para creación de enlace RP.",
          false,
          { issues: parsed.issues },
        );
      }

      const data = parsed.data;

      // Prevención anti-hijacking cross-org: si se especifica eventId o eventSlug, debe pertenecer a orgId
      let resolvedEventId = data.eventId;
      let resolvedEventSlug = data.eventSlug;
      if (data.eventId !== null || data.eventSlug !== null) {
        const defaultLookup = (): RpsEventOwnershipMatch | null => {
          const catalog = queryCatalog({ includePast: true }).events;
          const byId = data.eventId ? catalog.find((e) => e.id === data.eventId) : undefined;
          const bySlug = data.eventSlug ? catalog.find((e) => e.slug === data.eventSlug) : undefined;
          if (byId && bySlug && byId.id !== bySlug.id) return null;
          const match = byId ?? bySlug;
          return match
            ? { id: match.id, slug: match.slug, organizationId: match.organizer.id }
            : null;
        };

        const customMatch = options.resolveEventOwner?.({
          eventId: data.eventId,
          eventSlug: data.eventSlug,
        });
        const match = customMatch ?? defaultLookup();
        if (!match) {
          return authErrorResponse(
            c,
            404,
            "EVENT_NOT_FOUND",
            "El evento indicado no existe o no coincide entre eventId y eventSlug.",
            false,
          );
        }
        if (match.organizationId !== orgId) {
          return authErrorResponse(
            c,
            403,
            "RBAC_FORBIDDEN",
            "No tienes permiso para crear enlaces RP apuntando a un evento de otra organización.",
            false,
          );
        }
        if (
          (data.eventId !== null && match.id !== data.eventId) ||
          (data.eventSlug !== null && match.slug !== data.eventSlug)
        ) {
          return authErrorResponse(
            c,
            400,
            "VALIDATION_ERROR",
            "eventId y eventSlug no corresponden al mismo evento.",
            false,
          );
        }
        resolvedEventId = match.id;
        resolvedEventSlug = match.slug;
      }

      if (store.getRpByCode(data.code)) {
        return authErrorResponse(
          c,
          409,
          "RP_CODE_TAKEN",
          "Este código RP ya está registrado en eventos.now.",
          false,
          { field: "code" },
        );
      }

      const nowMs = authService.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const redirectPath = resolvedEventSlug ? `/e/${resolvedEventSlug}` : `/o/${orgSlug}`;

      const created = store.createRp({
        id: generateUuidV7(nowMs),
        organizationId: orgId,
        orgSlug,
        eventId: resolvedEventId,
        eventSlug: resolvedEventSlug,
        code: data.code,
        displayName: data.displayName,
        redirectPath,
        commissionBps: data.commissionBps,
        courtesyQuota: data.courtesyQuota,
        isActive: data.isActive,
        clicks: 0,
        attributedOrders: 0,
        attributedRevenueCents: ZERO_CENTS,
        attributedCommissionCents: ZERO_CENTS,
        createdAt: nowIso,
      });
      await options.onRpCreated?.(created, { actorUserId: actor.id, env: c.env });

      const cfg = authService.resolveConfig(c.env);
      const ipAddress = extractClientIp(c.req.raw, cfg.environment);
      authService.store.appendAuditLog({
        id: generateUuidV7(nowMs),
        organizationId: orgId,
        actorUserId: actor.id,
        action: "rp_link.created",
        entityType: "rp_link",
        entityId: created.id,
        diffJson: {
          code: created.code,
          commissionBps: created.commissionBps,
          courtesyQuota: created.courtesyQuota,
          isActive: created.isActive,
          redirectPath: created.redirectPath,
        },
        ipAddress,
        createdAt: nowIso,
      });
      emitSafeAuditLog({
        event: "rp_link.created",
        outcome: "allow",
        userId: actor.id,
        organizationId: orgId,
        requestId,
        timestamp: nowIso,
      });

      return c.json({ rp: toRpLinkDto(created) }, 201);
    },
  );

  return router;
}
