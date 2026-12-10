/**
 * F2-007 (🟡 Tier Amarillo — Dominios Personalizados Tier 3: Cloudflare for SaaS)
 * API de gestión y resolución de dominios personalizados (`custom.eventos.now`) montada bajo `/api/v1`.
 *
 * Cumple RF-01, RF-08, RF-09, ADR-006, ADR-008, ADR-010 y api-contracts.md §2.5:
 * - Gate estricto Trust Tier 3: toda organización con `trustTier !== "tier_3"` recibe `403 TIER_CUSTOM_DOMAIN_LOCKED`.
 * - RBAC mínimo privilegio: mutaciones (`POST`, `verify`, `DELETE`) exigen `org:manage_domains` (`owner`) + CSRF `Origin`;
 *   lectura (`GET`) exige `org:read`; aislamiento estricto cross-tenant (`403 RBAC_FORBIDDEN` / `404` anti-oráculo).
 * - Validación anti-SSRF / anti-CRLF / anti-host-injection / anti-takeover (RFC 1123, cero IPv4/IPv6,
 *   cero `localhost`/`*.local`/`*.internal`, cero `eventos.now`/`*.eventos.now`, cero punycode/wildcards/puertos/paths).
 * - Unicidad global de hostname (anti domain/subdomain takeover -> `409 CUSTOM_DOMAIN_CONFLICT`).
 * - Verificación DNS/SSL (`_eventos-verify.<hostname>` TXT CSPRNG + CNAME `custom.eventos.now`), máquina de estados
 *   `pending_dns -> pending_ssl -> active` y adaptador Cloudflare for SaaS con `AbortSignal.timeout(8_000)`.
 * - Allowlist dinámica de Cloudflare Turnstile (`isTurnstileHostnameAllowed`): únicamente dominios canónicos
 *   de plataforma (`eventos.now`, `www.eventos.now`, `studio.eventos.now`; `localhost` solo en dev/test)
 *   + dominios personalizados con `status === "active" && sslStatus === "active"`.
 */

import { generateUuidV7, isValidUuid } from "@eventos/ticketing-domain";
import { Hono, type Context } from "hono";
import { emitSafeAuditLog, randomBase64Url } from "../../auth/crypto";
import type { AuthService } from "../../auth/service";
import { extractClientIp } from "../../auth/session";
import {
  authErrorResponse,
  parseStrictJsonObject,
  readOptionalEnvValue,
  type AuthAppEnv,
  type TrustTier,
} from "../../auth/types";
import { requireOrgPermission } from "../../middleware/rbac";

export const CUSTOM_DOMAIN_CNAME_TARGET = "custom.eventos.now";
export const CUSTOM_DOMAIN_VERIFY_TXT_PREFIX = "_eventos-verify";
export const MAX_CUSTOM_DOMAINS_PER_ORG = 5;

const CLOUDFLARE_SAAS_API_BASE = "https://api.cloudflare.com/client/v4";
const CLOUDFLARE_SAAS_TIMEOUT_MS = 8_000;
const MAX_HOSTNAME_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const TXT_TOKEN_BYTES = 24;

const RFC1123_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const STRICT_ASCII_TLD_RE = /^[a-z]{2,63}$/;
const CREATE_DOMAIN_ALLOWED_KEYS = new Set<string>(["hostname"]);

const PLATFORM_CANONICAL_TURNSTILE_HOSTS: ReadonlySet<string> = new Set([
  "eventos.now",
  "www.eventos.now",
  "studio.eventos.now",
]);

const DEV_ONLY_TURNSTILE_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
]);

const FORBIDDEN_INTERNAL_TLDS: ReadonlySet<string> = new Set([
  "local",
  "localhost",
  "internal",
  "arpa",
  "localdomain",
  "lan",
  "intranet",
  "invalid",
  "corp",
  "home",
]);

export type CustomDomainStatus = "pending_dns" | "pending_ssl" | "active" | "suspended" | "revoked";
export type CustomDomainSslStatus = "pending" | "active" | "failed";

export interface CustomDomainRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly orgSlug: string;
  readonly hostname: string;
  readonly cfCustomHostId: string | null;
  readonly cnameTarget: typeof CUSTOM_DOMAIN_CNAME_TARGET;
  readonly txtRecordName: string;
  readonly txtRecordValue: string;
  readonly status: CustomDomainStatus;
  readonly sslStatus: CustomDomainSslStatus;
  readonly verificationErrors: readonly string[];
  readonly verifiedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CustomDomainPublicDto {
  readonly id: string;
  readonly organizationId: string;
  readonly orgSlug: string;
  readonly hostname: string;
  readonly cfCustomHostId: string | null;
  readonly cnameTarget: typeof CUSTOM_DOMAIN_CNAME_TARGET;
  readonly txtRecordName: string;
  readonly txtRecordValue: string;
  readonly status: CustomDomainStatus;
  readonly sslStatus: CustomDomainSslStatus;
  readonly turnstileAllowed: boolean;
  readonly showPoweredBy: true;
  readonly verificationErrors: readonly string[];
  readonly verifiedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ActiveCustomDomainResolution {
  readonly domainId: string;
  readonly hostname: string;
  readonly organizationId: string;
  readonly orgSlug: string;
  readonly cnameTarget: typeof CUSTOM_DOMAIN_CNAME_TARGET;
  readonly status: "active";
  readonly sslStatus: "active";
  readonly showPoweredBy: true;
}

export interface DomainOrganizationInfo {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly trustTier: TrustTier;
}

export interface CustomDomainsStore {
  createDomain(record: CustomDomainRecord): CustomDomainRecord;
  getDomainById(domainId: string): CustomDomainRecord | null;
  getDomainByHostname(hostname: string): CustomDomainRecord | null;
  listDomainsByOrg(orgId: string): readonly CustomDomainRecord[];
  updateDomain(
    domainId: string,
    patch: Partial<Omit<CustomDomainRecord, "id" | "organizationId" | "hostname" | "createdAt">>,
  ): CustomDomainRecord | null;
  deleteDomain(domainId: string): CustomDomainRecord | null;
  resolveHostname(hostname: string): ActiveCustomDomainResolution | null;
  listActiveCustomHostnames(): readonly string[];
  isAllowedTurnstileHostname(hostname: string | null | undefined, environment?: string): boolean;
}

export type CloudflareHostnameStatus = "pending" | "active" | "moved" | "deleted";
export type CloudflareSslStatus =
  | "pending_validation"
  | "pending_issuance"
  | "pending_deployment"
  | "active"
  | "failed";

export interface CloudflareCustomHostnameResult {
  readonly cfCustomHostId: string;
  readonly hostnameStatus: CloudflareHostnameStatus;
  readonly sslStatus: CloudflareSslStatus;
  readonly txtName?: string | undefined;
  readonly txtValue?: string | undefined;
  readonly verificationErrors?: readonly string[] | undefined;
}

export interface CloudflareForSaasAdapter {
  createCustomHostname(input: {
    readonly hostname: string;
    readonly txtRecordName: string;
    readonly txtRecordValue: string;
  }): Promise<CloudflareCustomHostnameResult>;

  getCustomHostnameStatus(input: {
    readonly cfCustomHostId: string;
    readonly hostname: string;
    readonly expectedTxtRecordName: string;
    readonly expectedTxtRecordValue: string;
  }): Promise<CloudflareCustomHostnameResult>;

  deleteCustomHostname(input: {
    readonly cfCustomHostId: string;
    readonly hostname: string;
  }): Promise<void>;
}

export type CloudflareSaasFetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface CloudflareForSaasAdapterOptions {
  readonly zoneId: string;
  readonly apiToken: string;
  readonly fetchImpl?: CloudflareSaasFetchLike | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface DomainsRoutesOptions {
  readonly authService: AuthService;
  readonly store?: CustomDomainsStore | undefined;
  readonly resolveOrganization?: ((orgId: string) => DomainOrganizationInfo | null) | undefined;
  readonly cloudflareAdapter?: CloudflareForSaasAdapter | undefined;
  readonly onActiveHostnamesChanged?: ((hostnames: readonly string[]) => void) | undefined;
}

export type HostnameValidationResult =
  | { readonly ok: true; readonly hostname: string }
  | { readonly ok: false; readonly reason: string; readonly message: string };

function hasControlCharsOrForbiddenSymbols(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Valida y normaliza estrictamente un hostname personalizado (RFC 1123, anti-SSRF, anti-CRLF,
 * anti-host-injection, anti-punycode/homograph y anti-takeover de `*.eventos.now`).
 */
export function validateAndNormalizeCustomHostname(raw: unknown): HostnameValidationResult {
  if (typeof raw !== "string") {
    return {
      ok: false,
      reason: "not_a_string",
      message: "El dominio personalizado debe ser una cadena de texto válida.",
    };
  }

  if (raw.length === 0 || hasControlCharsOrForbiddenSymbols(raw)) {
    return {
      ok: false,
      reason: "control_or_empty",
      message: "El dominio contiene caracteres de control o está vacío.",
    };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return {
      ok: false,
      reason: "whitespace",
      message: "El dominio no puede contener espacios en blanco.",
    };
  }

  if (
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("@") ||
    trimmed.includes(":") ||
    trimmed.includes("[") ||
    trimmed.includes("]") ||
    trimmed.includes("*") ||
    trimmed.includes("_") ||
    trimmed.includes(",")
  ) {
    return {
      ok: false,
      reason: "forbidden_uri_or_port_chars",
      message:
        "Ingresa únicamente el hostname DNS sin esquema, puerto, credenciales, wildcards ni ruta.",
    };
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith(".") || lower.endsWith("..")) {
    return {
      ok: false,
      reason: "invalid_dots",
      message: "El hostname tiene puntos iniciales o múltiples puntos finales inválidos.",
    };
  }

  // Normalizar FQDN con un único punto final opcional
  const normalized = lower.endsWith(".") ? lower.slice(0, -1) : lower;
  if (normalized.length < 4 || normalized.length > MAX_HOSTNAME_LENGTH) {
    return {
      ok: false,
      reason: "invalid_length",
      message: `El hostname debe tener entre 4 y ${MAX_HOSTNAME_LENGTH} caracteres.`,
    };
  }

  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return {
      ok: false,
      reason: "forbidden_localhost",
      message: "No se permite registrar localhost ni subdominios locales.",
    };
  }

  if (normalized === "eventos.now" || normalized.endsWith(".eventos.now")) {
    return {
      ok: false,
      reason: "forbidden_platform_domain",
      message: "No se permite registrar eventos.now ni subdominios pertenecientes a la plataforma.",
    };
  }

  const labels = normalized.split(".");
  if (labels.length < 2) {
    return {
      ok: false,
      reason: "insufficient_labels",
      message: "El hostname debe ser un dominio completamente calificado (ej. boletos.tudominio.mx).",
    };
  }

  for (const label of labels) {
    if (label.length === 0 || label.length > MAX_LABEL_LENGTH) {
      return {
        ok: false,
        reason: "invalid_label_length",
        message: `Cada segmento DNS debe medir entre 1 y ${MAX_LABEL_LENGTH} caracteres.`,
      };
    }
    if (label.startsWith("xn--")) {
      return {
        ok: false,
        reason: "punycode_forbidden",
        message: "Por seguridad anti-homógrafos no se admiten etiquetas punycode (xn--).",
      };
    }
    if (!RFC1123_LABEL_RE.test(label)) {
      return {
        ok: false,
        reason: "invalid_rfc1123_chars",
        message: "El hostname solo admite letras ASCII a-z, dígitos 0-9 y guiones internos (RFC 1123).",
      };
    }
  }

  const tld = labels[labels.length - 1] ?? "";
  // Un TLD estrictamente alfabético [a-z]{2,63} bloquea simultáneamente IPv4 (127.0.0.1, 169.254.169.254, etc.)
  if (!STRICT_ASCII_TLD_RE.test(tld)) {
    return {
      ok: false,
      reason: "ip_or_invalid_tld",
      message: "No se permiten direcciones IP ni TLDs numéricos o inválidos.",
    };
  }

  if (FORBIDDEN_INTERNAL_TLDS.has(tld)) {
    return {
      ok: false,
      reason: "forbidden_internal_tld",
      message: "No se permiten dominios internos o reservados (.local, .internal, .arpa, etc.).",
    };
  }

  return { ok: true, hostname: normalized };
}

function isActiveDomainRecord(record: CustomDomainRecord | null | undefined): record is CustomDomainRecord {
  return Boolean(record && record.status === "active" && record.sslStatus === "active");
}

function toPublicCustomDomainDto(record: CustomDomainRecord): CustomDomainPublicDto {
  return {
    id: record.id,
    organizationId: record.organizationId,
    orgSlug: record.orgSlug,
    hostname: record.hostname,
    cfCustomHostId: record.cfCustomHostId,
    cnameTarget: record.cnameTarget,
    txtRecordName: record.txtRecordName,
    txtRecordValue: record.txtRecordValue,
    status: record.status,
    sslStatus: record.sslStatus,
    turnstileAllowed: isActiveDomainRecord(record),
    showPoweredBy: true,
    verificationErrors: [...record.verificationErrors],
    verifiedAt: record.verifiedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Valida dinámicamente si un hostname reportado por Cloudflare Turnstile (`siteverify`)
 * pertenece a la allowlist autorizada:
 * - Dominios canónicos de plataforma (`eventos.now`, `www.eventos.now`, `studio.eventos.now`)
 * - `localhost` / `127.0.0.1` exclusivamente en `development` o `test`
 * - Dominios personalizados Tier 3 en estado estrictamente `"active"` con `sslStatus === "active"`
 */
export function isTurnstileHostnameAllowed(
  rawHostname: string | null | undefined,
  store: Pick<CustomDomainsStore, "resolveHostname">,
  environment = "production",
): boolean {
  if (typeof rawHostname !== "string" || rawHostname.length === 0) {
    return false;
  }
  if (hasControlCharsOrForbiddenSymbols(rawHostname) || /\s/.test(rawHostname)) {
    return false;
  }
  if (
    rawHostname.includes("/") ||
    rawHostname.includes(":") ||
    rawHostname.includes("@") ||
    rawHostname.includes("*") ||
    rawHostname.includes(",")
  ) {
    return false;
  }

  const normalized = rawHostname.toLowerCase();
  if (normalized.length > MAX_HOSTNAME_LENGTH || normalized.endsWith(".")) {
    return false;
  }

  if (PLATFORM_CANONICAL_TURNSTILE_HOSTS.has(normalized)) {
    return true;
  }

  const isLocalDev = environment === "development" || environment === "test";
  if (DEV_ONLY_TURNSTILE_HOSTS.has(normalized)) {
    return isLocalDev;
  }

  const validated = validateAndNormalizeCustomHostname(normalized);
  if (!validated.ok) {
    return false;
  }

  return store.resolveHostname(validated.hostname) !== null;
}

/**
 * Construye la cadena CSV de hostnames permitidos para inyectar en el verificador Turnstile
 * combinando los dominios canónicos de plataforma y los dominios personalizados activos.
 */
export function buildTurnstileAllowedHostnamesCsv(
  store: Pick<CustomDomainsStore, "listActiveCustomHostnames">,
  environment = "production",
): string {
  const hosts = new Set<string>(PLATFORM_CANONICAL_TURNSTILE_HOSTS);
  if (environment === "development" || environment === "test") {
    for (const devHost of DEV_ONLY_TURNSTILE_HOSTS) {
      hosts.add(devHost);
    }
  }
  for (const activeHost of store.listActiveCustomHostnames()) {
    hosts.add(activeHost);
  }
  return Array.from(hosts).sort().join(",");
}

class InMemoryCustomDomainsStore implements CustomDomainsStore {
  private readonly byId = new Map<string, CustomDomainRecord>();
  private readonly idByHostname = new Map<string, string>();

  createDomain(record: CustomDomainRecord): CustomDomainRecord {
    const normalizedHost = record.hostname.toLowerCase();
    if (this.idByHostname.has(normalizedHost)) {
      throw new Error(`CUSTOM_DOMAIN_CONFLICT:${normalizedHost}`);
    }
    const stored: CustomDomainRecord = {
      ...record,
      hostname: normalizedHost,
      verificationErrors: [...record.verificationErrors],
    };
    this.byId.set(stored.id, stored);
    this.idByHostname.set(normalizedHost, stored.id);
    return stored;
  }

  getDomainById(domainId: string): CustomDomainRecord | null {
    return this.byId.get(domainId) ?? null;
  }

  getDomainByHostname(hostname: string): CustomDomainRecord | null {
    const id = this.idByHostname.get(hostname.trim().toLowerCase());
    if (!id) return null;
    return this.byId.get(id) ?? null;
  }

  listDomainsByOrg(orgId: string): readonly CustomDomainRecord[] {
    const out: CustomDomainRecord[] = [];
    for (const record of this.byId.values()) {
      if (record.organizationId === orgId) {
        out.push(record);
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  updateDomain(
    domainId: string,
    patch: Partial<Omit<CustomDomainRecord, "id" | "organizationId" | "hostname" | "createdAt">>,
  ): CustomDomainRecord | null {
    const existing = this.byId.get(domainId);
    if (!existing) return null;
    const updated: CustomDomainRecord = {
      ...existing,
      ...patch,
      verificationErrors: patch.verificationErrors
        ? [...patch.verificationErrors]
        : existing.verificationErrors,
    };
    this.byId.set(domainId, updated);
    return updated;
  }

  deleteDomain(domainId: string): CustomDomainRecord | null {
    const existing = this.byId.get(domainId);
    if (!existing) return null;
    this.byId.delete(domainId);
    this.idByHostname.delete(existing.hostname);
    return existing;
  }

  resolveHostname(hostname: string): ActiveCustomDomainResolution | null {
    const validated = validateAndNormalizeCustomHostname(hostname);
    if (!validated.ok) return null;
    const record = this.getDomainByHostname(validated.hostname);
    if (!isActiveDomainRecord(record)) {
      return null;
    }
    return {
      domainId: record.id,
      hostname: record.hostname,
      organizationId: record.organizationId,
      orgSlug: record.orgSlug,
      cnameTarget: record.cnameTarget,
      status: "active",
      sslStatus: "active",
      showPoweredBy: true,
    };
  }

  listActiveCustomHostnames(): readonly string[] {
    const active: string[] = [];
    for (const record of this.byId.values()) {
      if (isActiveDomainRecord(record)) {
        active.push(record.hostname);
      }
    }
    return active.sort();
  }

  isAllowedTurnstileHostname(
    hostname: string | null | undefined,
    environment = "production",
  ): boolean {
    return isTurnstileHostnameAllowed(hostname, this, environment);
  }
}

export function createCustomDomainsStore(): CustomDomainsStore {
  return new InMemoryCustomDomainsStore();
}

function parseCloudflareHostnameStatus(raw: unknown): CloudflareHostnameStatus {
  if (raw === "active" || raw === "moved" || raw === "deleted") {
    return raw;
  }
  return "pending";
}

function parseCloudflareSslStatus(raw: unknown): CloudflareSslStatus {
  if (
    raw === "active" ||
    raw === "pending_validation" ||
    raw === "pending_issuance" ||
    raw === "pending_deployment" ||
    raw === "failed"
  ) {
    return raw;
  }
  return "pending_validation";
}

function parseStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim().slice(0, 200));
    }
  }
  return out;
}

function parseCloudflareApiResult(
  payload: unknown,
  fallbackId?: string,
): CloudflareCustomHostnameResult | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const successVal: unknown = Reflect.get(payload, "success");
  if (successVal !== true) {
    return null;
  }
  const resultVal: unknown = Reflect.get(payload, "result");
  if (!resultVal || typeof resultVal !== "object" || Array.isArray(resultVal)) {
    return null;
  }

  const idVal: unknown = Reflect.get(resultVal, "id");
  const cfCustomHostId =
    typeof idVal === "string" && idVal.trim().length > 0 ? idVal.trim() : (fallbackId ?? "");
  if (cfCustomHostId.length === 0) {
    return null;
  }

  const statusVal: unknown = Reflect.get(resultVal, "status");
  const sslVal: unknown = Reflect.get(resultVal, "ssl");
  const sslStatusRaw: unknown =
    sslVal && typeof sslVal === "object" && !Array.isArray(sslVal)
      ? Reflect.get(sslVal, "status")
      : undefined;

  const ownershipVal: unknown = Reflect.get(resultVal, "ownership_verification");
  const txtNameVal: unknown =
    ownershipVal && typeof ownershipVal === "object" && !Array.isArray(ownershipVal)
      ? Reflect.get(ownershipVal, "name")
      : undefined;
  const txtValueVal: unknown =
    ownershipVal && typeof ownershipVal === "object" && !Array.isArray(ownershipVal)
      ? Reflect.get(ownershipVal, "value")
      : undefined;

  const verificationErrorsVal: unknown = Reflect.get(resultVal, "verification_errors");

  return {
    cfCustomHostId,
    hostnameStatus: parseCloudflareHostnameStatus(statusVal),
    sslStatus: parseCloudflareSslStatus(sslStatusRaw),
    txtName: typeof txtNameVal === "string" ? txtNameVal : undefined,
    txtValue: typeof txtValueVal === "string" ? txtValueVal : undefined,
    verificationErrors: parseStringArray(verificationErrorsVal),
  };
}

/**
 * Adaptador HTTP oficial para Cloudflare for SaaS (`POST /zones/{zoneId}/custom_hostnames`)
 * con validación TXT DV, TLS mínimo 1.2 y timeout estricto `AbortSignal.timeout(8_000)`.
 */
export function createCloudflareForSaasAdapter(
  options: CloudflareForSaasAdapterOptions,
): CloudflareForSaasAdapter {
  const zoneId = options.zoneId.trim();
  const apiToken = options.apiToken.trim();
  const fetchFn: CloudflareSaasFetchLike =
    options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? CLOUDFLARE_SAAS_TIMEOUT_MS, 50), 10_000);

  if (zoneId.length === 0 || apiToken.length === 0) {
    throw new RangeError("CF_SAAS_ZONE_ID y CF_SAAS_API_TOKEN son obligatorios.");
  }

  const baseZonePath = `${CLOUDFLARE_SAAS_API_BASE}/zones/${encodeURIComponent(zoneId)}/custom_hostnames`;
  const authHeaders = {
    Authorization: `Bearer ${apiToken}`,
    "Content-Type": "application/json",
  };

  return {
    async createCustomHostname(input) {
      const response = await fetchFn(baseZonePath, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          hostname: input.hostname,
          ssl: {
            method: "txt",
            type: "dv",
            settings: {
              min_tls_version: "1.2",
              http2: "on",
            },
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`CF_SAAS_HTTP_${response.status}`);
      }

      const json: unknown = await response.json();
      const parsed = parseCloudflareApiResult(json);
      if (!parsed) {
        throw new Error("CF_SAAS_INVALID_RESPONSE");
      }
      return parsed;
    },

    async getCustomHostnameStatus(input) {
      const response = await fetchFn(
        `${baseZonePath}/${encodeURIComponent(input.cfCustomHostId)}`,
        {
          method: "GET",
          headers: authHeaders,
          signal: AbortSignal.timeout(timeoutMs),
        },
      );

      if (!response.ok) {
        throw new Error(`CF_SAAS_HTTP_${response.status}`);
      }

      const json: unknown = await response.json();
      const parsed = parseCloudflareApiResult(json, input.cfCustomHostId);
      if (!parsed) {
        throw new Error("CF_SAAS_INVALID_RESPONSE");
      }
      return parsed;
    },

    async deleteCustomHostname(input) {
      const response = await fetchFn(
        `${baseZonePath}/${encodeURIComponent(input.cfCustomHostId)}`,
        {
          method: "DELETE",
          headers: authHeaders,
          signal: AbortSignal.timeout(timeoutMs),
        },
      );

      if (!response.ok && response.status !== 404) {
        throw new Error(`CF_SAAS_HTTP_${response.status}`);
      }
    },
  };
}

/**
 * Adaptador determinista local para entornos de desarrollo/pruebas cuando no existen credenciales
 * Cloudflare for SaaS. Mantiene fail-closed (`pending`) y nunca auto-activa dominios sin verificación.
 */
function createLocalPendingSaasAdapter(): CloudflareForSaasAdapter {
  return {
    async createCustomHostname(input) {
      return {
        cfCustomHostId: `cf_dev_${generateUuidV7()}`,
        hostnameStatus: "pending",
        sslStatus: "pending_validation",
        txtName: input.txtRecordName,
        txtValue: input.txtRecordValue,
        verificationErrors: [],
      };
    },
    async getCustomHostnameStatus(input) {
      return {
        cfCustomHostId: input.cfCustomHostId,
        hostnameStatus: "pending",
        sslStatus: "pending_validation",
        txtName: input.expectedTxtRecordName,
        txtValue: input.expectedTxtRecordValue,
        verificationErrors: ["dns_txt_record_not_verified"],
      };
    },
    async deleteCustomHostname() {
      // No-op local
    },
  };
}

function mapCloudflareVerificationTransition(
  result: CloudflareCustomHostnameResult,
): {
  readonly status: "pending_dns" | "pending_ssl" | "active";
  readonly sslStatus: CustomDomainSslStatus;
  readonly verificationErrors: readonly string[];
} {
  const errors = result.verificationErrors ?? [];

  if (result.hostnameStatus === "active" && result.sslStatus === "active") {
    return {
      status: "active",
      sslStatus: "active",
      verificationErrors: [],
    };
  }

  if (result.sslStatus === "failed") {
    return {
      status: result.hostnameStatus === "active" ? "pending_ssl" : "pending_dns",
      sslStatus: "failed",
      verificationErrors: errors.length > 0 ? errors : ["ssl_issuance_failed"],
    };
  }

  if (result.hostnameStatus === "active") {
    return {
      status: "pending_ssl",
      sslStatus: "pending",
      verificationErrors: errors,
    };
  }

  return {
    status: "pending_dns",
    sslStatus: "pending",
    verificationErrors: errors,
  };
}

function recordDomainAudit(input: {
  readonly authService: AuthService;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly action: string;
  readonly domainId: string;
  readonly diffJson: Readonly<Record<string, unknown>>;
  readonly ipAddress: string;
  readonly requestId: string;
  readonly nowMs: number;
  readonly outcome?: "allow" | "deny" | "error" | undefined;
  readonly code?: string | undefined;
}): void {
  const timestamp = new Date(input.nowMs).toISOString();
  input.authService.store.appendAuditLog({
    id: generateUuidV7(input.nowMs),
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    action: input.action,
    entityType: "custom_domain",
    entityId: input.domainId,
    diffJson: input.diffJson,
    ipAddress: input.ipAddress,
    createdAt: timestamp,
  });
  emitSafeAuditLog({
    event: input.action,
    outcome: input.outcome ?? "allow",
    code: input.code,
    requestId: input.requestId,
    userId: input.actorUserId,
    organizationId: input.organizationId,
    timestamp,
  });
}

function resolveSaasAdapterForRequest(
  c: Context<AuthAppEnv>,
  injected: CloudflareForSaasAdapter | undefined,
  environment: string,
): CloudflareForSaasAdapter | null {
  if (injected) return injected;

  const zoneId = readOptionalEnvValue(c.env, "CF_SAAS_ZONE_ID");
  const apiToken = readOptionalEnvValue(c.env, "CF_SAAS_API_TOKEN");
  if (zoneId && apiToken) {
    return createCloudflareForSaasAdapter({ zoneId, apiToken });
  }

  if (environment === "development" || environment === "test") {
    return createLocalPendingSaasAdapter();
  }

  return null;
}

/**
 * Crea el router Hono para Dominios Personalizados Tier 3 (montar bajo `/api/v1`).
 * Expone:
 * - `POST   /orgs/:orgId/domains`
 * - `GET    /orgs/:orgId/domains`
 * - `POST   /orgs/:orgId/domains/:domainId/verify`
 * - `DELETE /orgs/:orgId/domains/:domainId`
 * - `GET    /domains/resolve?host=<hostname>`
 */
export function createDomainsRoutes(options: DomainsRoutesOptions): Hono<AuthAppEnv> {
  const { authService } = options;
  const store = options.store ?? createCustomDomainsStore();
  const resolveOrg =
    options.resolveOrganization ?? ((orgId: string) => authService.store.getOrganizationById(orgId));
  const inFlightHostnames = new Set<string>();
  const inFlightCountByOrg = new Map<string, number>();
  const router = new Hono<AuthAppEnv>();

  const decrementInFlightOrg = (orgId: string): void => {
    const current = inFlightCountByOrg.get(orgId) ?? 0;
    if (current <= 1) {
      inFlightCountByOrg.delete(orgId);
    } else {
      inFlightCountByOrg.set(orgId, current - 1);
    }
  };

  const notifyAllowlistChanged = (): void => {
    options.onActiveHostnamesChanged?.(store.listActiveCustomHostnames());
  };

  // 1. POST /api/v1/orgs/:orgId/domains — Registrar dominio personalizado (solo Owner + Trust Tier 3)
  router.post(
    "/orgs/:orgId/domains",
    requireOrgPermission(authService, { permission: "org:manage_domains" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const user = c.get("authUser");
      const org = resolveOrg(orgId);
      if (!org || !user) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      const nowMs = authService.nowMs();
      const cfg = authService.resolveConfig(c.env);
      const ipAddress = extractClientIp(c.req.raw, cfg.environment);

      // Gate estricto Trust Tier 3 (fail-closed)
      if (org.trustTier !== "tier_3") {
        recordDomainAudit({
          authService,
          organizationId: org.id,
          actorUserId: user.id,
          action: "custom_domain.tier_locked",
          domainId: org.id,
          diffJson: { trustTier: org.trustTier, requiredTier: "tier_3" },
          ipAddress,
          requestId: c.get("requestId"),
          nowMs,
          outcome: "deny",
          code: "TIER_CUSTOM_DOMAIN_LOCKED",
        });
        return authErrorResponse(
          c,
          403,
          "TIER_CUSTOM_DOMAIN_LOCKED",
          "Los dominios personalizados solo están disponibles para organizaciones en Trust Tier 3.",
          false,
          {
            trust_tier: org.trustTier,
            required_tier: "tier_3",
          },
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", "Cuerpo JSON malformado.", false);
      }

      const body = parseStrictJsonObject(rawBody, CREATE_DOMAIN_ALLOWED_KEYS);
      if (!body) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "El payload contiene campos no permitidos. Solo se acepta `hostname`.",
          false,
        );
      }

      const validation = validateAndNormalizeCustomHostname(body.hostname);
      if (!validation.ok) {
        return authErrorResponse(c, 400, "VALIDATION_ERROR", validation.message, false, {
          field: "hostname",
          reason: validation.reason,
        });
      }

      const hostname = validation.hostname;

      const existingOrgDomains = store.listDomainsByOrg(org.id);
      const inFlightForOrg = inFlightCountByOrg.get(org.id) ?? 0;
      if (existingOrgDomains.length + inFlightForOrg >= MAX_CUSTOM_DOMAINS_PER_ORG) {
        return authErrorResponse(
          c,
          409,
          "CUSTOM_DOMAIN_LIMIT_REACHED",
          `Cada organización Tier 3 puede registrar máximo ${MAX_CUSTOM_DOMAINS_PER_ORG} dominios personalizados.`,
          false,
          { max_domains: MAX_CUSTOM_DOMAINS_PER_ORG },
        );
      }

      // Anti domain/subdomain takeover: unicidad global + reserva síncrona anti-TOCTOU
      if (store.getDomainByHostname(hostname) || inFlightHostnames.has(hostname)) {
        return authErrorResponse(
          c,
          409,
          "CUSTOM_DOMAIN_CONFLICT",
          "Este dominio ya está registrado por otra cuenta o solicitud activa.",
          false,
          { field: "hostname" },
        );
      }

      const saasAdapter = resolveSaasAdapterForRequest(c, options.cloudflareAdapter, cfg.environment);
      if (!saasAdapter) {
        return authErrorResponse(
          c,
          503,
          "CF_SAAS_NOT_CONFIGURED",
          "La integración Cloudflare for SaaS no está configurada en este entorno.",
          true,
        );
      }

      const txtRecordName = `${CUSTOM_DOMAIN_VERIFY_TXT_PREFIX}.${hostname}`;
      const txtRecordValue = `eventos-verify=${randomBase64Url(TXT_TOKEN_BYTES)}`;

      // Reserva atómica síncrona de hostname + cuota por organización ANTES del await externo
      inFlightHostnames.add(hostname);
      inFlightCountByOrg.set(org.id, inFlightForOrg + 1);

      let created: CustomDomainRecord;
      let commitMs: number;
      try {
        let cfResult: CloudflareCustomHostnameResult;
        try {
          cfResult = await saasAdapter.createCustomHostname({
            hostname,
            txtRecordName,
            txtRecordValue,
          });
        } catch {
          return authErrorResponse(
            c,
            502,
            "CF_SAAS_PROVISION_FAILED",
            "No fue posible registrar el Custom Hostname en Cloudflare for SaaS.",
            true,
          );
        }

        // Re-validar estado de org, cuota y colisión tras await externo (anti-TOCTOU)
        const latestOrg = resolveOrg(org.id);
        if (!latestOrg || latestOrg.trustTier !== "tier_3") {
          return authErrorResponse(
            c,
            403,
            "TIER_CUSTOM_DOMAIN_LOCKED",
            "La organización dejó de cumplir los requisitos de Trust Tier 3.",
            false,
          );
        }
        if (store.listDomainsByOrg(latestOrg.id).length >= MAX_CUSTOM_DOMAINS_PER_ORG) {
          return authErrorResponse(
            c,
            409,
            "CUSTOM_DOMAIN_LIMIT_REACHED",
            `Cada organización Tier 3 puede registrar máximo ${MAX_CUSTOM_DOMAINS_PER_ORG} dominios personalizados.`,
            false,
            { max_domains: MAX_CUSTOM_DOMAINS_PER_ORG },
          );
        }
        if (store.getDomainByHostname(hostname)) {
          return authErrorResponse(
            c,
            409,
            "CUSTOM_DOMAIN_CONFLICT",
            "Este dominio ya fue registrado concurrentemente.",
            false,
          );
        }

        commitMs = authService.nowMs();
        const nowIso = new Date(commitMs).toISOString();
        const domainId = generateUuidV7(commitMs);

        created = store.createDomain({
          id: domainId,
          organizationId: latestOrg.id,
          orgSlug: latestOrg.slug,
          hostname,
          cfCustomHostId: cfResult.cfCustomHostId,
          cnameTarget: CUSTOM_DOMAIN_CNAME_TARGET,
          txtRecordName,
          txtRecordValue,
          status: "pending_dns",
          sslStatus: "pending",
          verificationErrors: cfResult.verificationErrors ?? [],
          verifiedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      } finally {
        inFlightHostnames.delete(hostname);
        decrementInFlightOrg(org.id);
      }

      recordDomainAudit({
        authService,
        organizationId: created.organizationId,
        actorUserId: user.id,
        action: "custom_domain.created",
        domainId: created.id,
        diffJson: {
          hostname: created.hostname,
          cfCustomHostId: created.cfCustomHostId,
          cnameTarget: created.cnameTarget,
          status: created.status,
        },
        ipAddress,
        requestId: c.get("requestId"),
        nowMs: commitMs,
      });

      return c.json(
        {
          domain: toPublicCustomDomainDto(created),
          dnsInstructions: {
            cname: {
              type: "CNAME",
              name: created.hostname,
              target: CUSTOM_DOMAIN_CNAME_TARGET,
            },
            txt: {
              type: "TXT",
              name: created.txtRecordName,
              value: created.txtRecordValue,
            },
          },
        },
        201,
      );
    },
  );

  // 2. GET /api/v1/orgs/:orgId/domains — Listar dominios de la organización (RBAC estricto org:manage_domains + aislamiento cross-org)
  router.get(
    "/orgs/:orgId/domains",
    requireOrgPermission(authService, { permission: "org:manage_domains" }),
    (c) => {
      const orgId = c.req.param("orgId");
      const org = resolveOrg(orgId);
      if (!org) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      const domains = store.listDomainsByOrg(org.id).map(toPublicCustomDomainDto);
      return c.json(
        {
          organizationId: org.id,
          orgSlug: org.slug,
          trustTier: org.trustTier,
          customDomainsUnlocked: org.trustTier === "tier_3",
          cnameTarget: CUSTOM_DOMAIN_CNAME_TARGET,
          domains,
        },
        200,
      );
    },
  );

  // 3. POST /api/v1/orgs/:orgId/domains/:domainId/verify — Verificar ownership DNS y SSL (pending_dns -> pending_ssl -> active)
  router.post(
    "/orgs/:orgId/domains/:domainId/verify",
    requireOrgPermission(authService, { permission: "org:manage_domains" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const domainId = c.req.param("domainId");
      const user = c.get("authUser");

      if (!isValidUuid(domainId)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Identificador de dominio inválido.",
          false,
        );
      }

      const org = resolveOrg(orgId);
      if (!org || !user) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      if (org.trustTier !== "tier_3") {
        return authErrorResponse(
          c,
          403,
          "TIER_CUSTOM_DOMAIN_LOCKED",
          "La verificación de dominios personalizados requiere Trust Tier 3 activo.",
          false,
          { trust_tier: org.trustTier, required_tier: "tier_3" },
        );
      }

      const existing = store.getDomainById(domainId);
      // Aislamiento estricto cross-org (equivalente a RLS WHERE id = $1 AND organization_id = $2)
      if (!existing || existing.organizationId !== org.id) {
        return authErrorResponse(
          c,
          404,
          "CUSTOM_DOMAIN_NOT_FOUND",
          "Dominio personalizado no encontrado en esta organización.",
          false,
        );
      }

      if (existing.status === "suspended" || existing.status === "revoked") {
        return authErrorResponse(
          c,
          409,
          "CUSTOM_DOMAIN_NOT_VERIFIABLE",
          "Un dominio suspendido o revocado no puede reactivarse mediante verificación DNS.",
          false,
          { status: existing.status },
        );
      }

      const cfg = authService.resolveConfig(c.env);
      const saasAdapter = resolveSaasAdapterForRequest(c, options.cloudflareAdapter, cfg.environment);
      if (!saasAdapter || !existing.cfCustomHostId) {
        return authErrorResponse(
          c,
          503,
          "CF_SAAS_NOT_CONFIGURED",
          "No es posible consultar el estado del dominio en Cloudflare for SaaS.",
          true,
        );
      }

      let statusResult: CloudflareCustomHostnameResult;
      try {
        statusResult = await saasAdapter.getCustomHostnameStatus({
          cfCustomHostId: existing.cfCustomHostId,
          hostname: existing.hostname,
          expectedTxtRecordName: existing.txtRecordName,
          expectedTxtRecordValue: existing.txtRecordValue,
        });
      } catch {
        return authErrorResponse(
          c,
          502,
          "CF_SAAS_VERIFY_FAILED",
          "Error al consultar el estado DNS/SSL en Cloudflare for SaaS.",
          true,
        );
      }

      // Re-leer dominio tras await (puede haberse eliminado/suspendido concurrentemente)
      const latestDomain = store.getDomainById(domainId);
      if (!latestDomain || latestDomain.organizationId !== org.id) {
        return authErrorResponse(
          c,
          404,
          "CUSTOM_DOMAIN_NOT_FOUND",
          "Dominio personalizado no encontrado.",
          false,
        );
      }
      if (latestDomain.status === "suspended" || latestDomain.status === "revoked") {
        return authErrorResponse(
          c,
          409,
          "CUSTOM_DOMAIN_NOT_VERIFIABLE",
          "El dominio fue suspendido o revocado durante la verificación.",
          false,
          { status: latestDomain.status },
        );
      }

      const next = mapCloudflareVerificationTransition(statusResult);
      const nowMs = authService.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const wasActive = isActiveDomainRecord(latestDomain);

      const updated = store.updateDomain(latestDomain.id, {
        status: next.status,
        sslStatus: next.sslStatus,
        verificationErrors: next.verificationErrors,
        verifiedAt: next.status === "active" ? (latestDomain.verifiedAt ?? nowIso) : latestDomain.verifiedAt,
        updatedAt: nowIso,
      });

      if (!updated) {
        return authErrorResponse(
          c,
          404,
          "CUSTOM_DOMAIN_NOT_FOUND",
          "Dominio personalizado no encontrado.",
          false,
        );
      }

      const isNowActive = isActiveDomainRecord(updated);
      if (wasActive !== isNowActive) {
        notifyAllowlistChanged();
      }

      recordDomainAudit({
        authService,
        organizationId: org.id,
        actorUserId: user.id,
        action: "custom_domain.verified",
        domainId: updated.id,
        diffJson: {
          hostname: updated.hostname,
          fromStatus: latestDomain.status,
          toStatus: updated.status,
          sslStatus: updated.sslStatus,
          turnstileAllowed: isNowActive,
        },
        ipAddress: extractClientIp(c.req.raw, cfg.environment),
        requestId: c.get("requestId"),
        nowMs,
      });

      return c.json(
        {
          domain: toPublicCustomDomainDto(updated),
          activeCustomHostnamesCount: store.listActiveCustomHostnames().length,
        },
        200,
      );
    },
  );

  // 4. DELETE /api/v1/orgs/:orgId/domains/:domainId — Eliminar y revocar inmediatamente de Turnstile y routing
  router.delete(
    "/orgs/:orgId/domains/:domainId",
    requireOrgPermission(authService, { permission: "org:manage_domains" }),
    async (c) => {
      const orgId = c.req.param("orgId");
      const domainId = c.req.param("domainId");
      const user = c.get("authUser");

      if (!isValidUuid(domainId)) {
        return authErrorResponse(
          c,
          400,
          "VALIDATION_ERROR",
          "Identificador de dominio inválido.",
          false,
        );
      }

      const org = resolveOrg(orgId);
      if (!org || !user) {
        return authErrorResponse(c, 404, "ORG_NOT_FOUND", "Organización no encontrada.", false);
      }

      const existing = store.getDomainById(domainId);
      if (!existing || existing.organizationId !== org.id) {
        return authErrorResponse(
          c,
          404,
          "CUSTOM_DOMAIN_NOT_FOUND",
          "Dominio personalizado no encontrado en esta organización.",
          false,
        );
      }

      // Revocación inmediata en memoria ANTES del await externo: corta routing y Turnstile al instante
      const removed = store.deleteDomain(existing.id);
      if (!removed) {
        return authErrorResponse(
          c,
          404,
          "CUSTOM_DOMAIN_NOT_FOUND",
          "Dominio personalizado no encontrado.",
          false,
        );
      }
      notifyAllowlistChanged();

      const cfg = authService.resolveConfig(c.env);
      const saasAdapter = resolveSaasAdapterForRequest(c, options.cloudflareAdapter, cfg.environment);
      let cloudflareDeleted = false;
      if (saasAdapter && removed.cfCustomHostId) {
        try {
          await saasAdapter.deleteCustomHostname({
            cfCustomHostId: removed.cfCustomHostId,
            hostname: removed.hostname,
          });
          cloudflareDeleted = true;
        } catch {
          cloudflareDeleted = false;
        }
      }

      const nowMs = authService.nowMs();
      recordDomainAudit({
        authService,
        organizationId: org.id,
        actorUserId: user.id,
        action: "custom_domain.deleted",
        domainId: removed.id,
        diffJson: {
          hostname: removed.hostname,
          previousStatus: removed.status,
          cloudflareDeleted,
        },
        ipAddress: extractClientIp(c.req.raw, cfg.environment),
        requestId: c.get("requestId"),
        nowMs,
      });

      return c.json(
        {
          deleted: true,
          domainId: removed.id,
          hostname: removed.hostname,
          cloudflareDeleted,
          turnstileRevoked: true,
        },
        200,
      );
    },
  );

  // 5. GET /api/v1/domains/resolve?host=<hostname> — Resolución rápida Edge solo para dominios activos
  router.get("/domains/resolve", (c) => {
    const rawHost = c.req.query("host");
    const validated = validateAndNormalizeCustomHostname(rawHost);
    if (!validated.ok) {
      c.header("Cache-Control", "no-store");
      return authErrorResponse(c, 400, "VALIDATION_ERROR", validated.message, false, {
        field: "host",
        reason: validated.reason,
      });
    }

    const resolved = store.resolveHostname(validated.hostname);
    if (!resolved) {
      c.header("Cache-Control", "public, max-age=15");
      return authErrorResponse(
        c,
        404,
        "CUSTOM_DOMAIN_NOT_FOUND",
        "No existe un dominio personalizado activo para este host.",
        false,
      );
    }

    // Re-verificar fail-closed que la organización propietaria siga existiendo en Trust Tier 3 activo
    const ownerOrg = resolveOrg(resolved.organizationId);
    if (!ownerOrg || ownerOrg.trustTier !== "tier_3") {
      c.header("Cache-Control", "no-store");
      return authErrorResponse(
        c,
        404,
        "CUSTOM_DOMAIN_NOT_FOUND",
        "El dominio personalizado no está disponible actualmente.",
        false,
      );
    }

    c.header("Cache-Control", "public, max-age=30, s-maxage=60");
    return c.json(
      {
        active: true,
        hostname: resolved.hostname,
        organizationId: resolved.organizationId,
        orgSlug: resolved.orgSlug,
        cnameTarget: resolved.cnameTarget,
        status: resolved.status,
        sslStatus: resolved.sslStatus,
        showPoweredBy: true,
      },
      200,
    );
  });

  return router;
}
