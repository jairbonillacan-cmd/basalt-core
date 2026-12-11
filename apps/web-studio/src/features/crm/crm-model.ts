/**
 * F2-006 (🟡 Tier Amarillo) — Modelo puro de CRM de Asistentes LFPDPPP para Promoter Studio (`0ms`).
 * - Aritmética 100% entera en centavos (`totalSpentCents`) y créditos (`emailCreditsBalance`, `whatsappCreditsBalance`).
 * - Cero `float`, cero `Math.random()`, cero PII cruda en entradas de auditoría.
 * - Garantía inviolable de supresión LFPDPPP: cualquier contacto con `optOutAtIso !== null` o `optIn === false`
 *   en el canal elegido queda estrictamente excluido de campañas Email Resend y WhatsApp Marketing.
 * - Incluye dataset `worst-case` realista (`break-ui`) para pruebas de resistencia tipográfica y desbordamiento.
 */

import type { SelectOption } from "@eventos/ui";
import { formatIntegerCount } from "../studio/studio-data";

export type StudioCrmChannel = "email_resend" | "whatsapp_marketing";
export type StudioCrmFilterChannel = "all" | "email" | "whatsapp";
export type StudioCrmStatusFilter = "all" | "opt_in" | "suppressed";
type StudioCrmConsentSource =
  | "checkout_opt_in"
  | "waitlist_opt_in"
  | "organizer_import_verified"
  | "arco_revoked";

export interface StudioCrmContact {
  readonly contactId: string;
  readonly organizationId: string;
  readonly fullName: string;
  readonly emailMasked: string;
  readonly phoneMasked: string | null;
  readonly marketingEmailOptIn: boolean;
  readonly marketingWhatsappOptIn: boolean;
  readonly optOutAtIso: string | null;
  readonly consentSource: StudioCrmConsentSource;
  readonly consentRecordedAtIso: string;
  readonly tags: readonly string[];
  readonly totalSpentCents: number;
  readonly ordersCount: number;
  readonly lastEventTitle: string | null;
  readonly cityLabel: string | null;
}

export interface StudioCrmCampaign {
  readonly campaignId: string;
  readonly organizationId: string;
  readonly channel: StudioCrmChannel;
  readonly subject: string;
  readonly bodyPreview: string;
  readonly segmentTag: string;
  readonly minOrders: number;
  readonly eligibleCount: number;
  readonly sentCount: number;
  readonly suppressedCount: number;
  readonly creditsCharged: number;
  readonly status: "sent" | "suppressed";
  readonly dispatchedAtIso: string;
}

export interface StudioCrmAuditEntry {
  readonly id: string;
  readonly action: "crm.contact_opt_out" | "crm.campaign_dispatched";
  readonly entityId: string;
  readonly summary: string;
  readonly occurredAtIso: string;
}

export interface StudioCrmState {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly emailCreditsBalance: number;
  readonly whatsappCreditsBalance: number;
  readonly contacts: readonly StudioCrmContact[];
  readonly campaigns: readonly StudioCrmCampaign[];
  readonly auditLogs: readonly StudioCrmAuditEntry[];
}

export interface StudioCrmSummary {
  readonly totalContacts: number;
  readonly emailOptInCount: number;
  readonly whatsappOptInCount: number;
  readonly suppressedCount: number;
  readonly emailCreditsBalance: number;
  readonly whatsappCreditsBalance: number;
}

export interface StudioCrmCampaignPreview {
  readonly eligibleContacts: readonly StudioCrmContact[];
  readonly suppressedContacts: readonly StudioCrmContact[];
  readonly eligibleCount: number;
  readonly suppressedCount: number;
  readonly creditsRequired: number;
  readonly creditsAvailable: number;
  readonly hasEnoughCredits: boolean;
}

export interface StudioCrmAudienceFilter {
  readonly channel: StudioCrmFilterChannel;
  readonly tag: string;
  readonly status: StudioCrmStatusFilter;
  readonly search: string;
}

export interface StudioCrmCampaignDraft {
  readonly channel: StudioCrmChannel;
  readonly subject: string;
  readonly body: string;
  readonly segmentTag: string;
  readonly minOrders: number;
}

export const CRM_CHANNEL_OPTIONS: readonly SelectOption[] = [
  { value: "email_resend", label: "Email marketing (Resend · 1 crédito/envío)" },
  { value: "whatsapp_marketing", label: "WhatsApp Marketing (Cloud API · 1 crédito/envío)" },
] as const;

export const CRM_FILTER_CHANNEL_OPTIONS: readonly SelectOption[] = [
  { value: "all", label: "Todos los canales" },
  { value: "email", label: "Con opt-in Email" },
  { value: "whatsapp", label: "Con opt-in WhatsApp" },
] as const;

export const CRM_FILTER_STATUS_OPTIONS: readonly SelectOption[] = [
  { value: "all", label: "Todos los estados LFPDPPP" },
  { value: "opt_in", label: "Opt-in activo" },
  { value: "suppressed", label: "Suprimido ARCO / sin opt-in" },
] as const;

const SEED_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";
const SEED_ORG_NAME = "Solaris MX";
const MAX_VISIBLE_TAGS = 3;
const CONTROL_CHAR_RE = /[\r\n\0]/;

let localSeq = 1;

function nextCrmLocalId(prefix: string): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  const suffix = String(localSeq).padStart(6, "0");
  localSeq += 1;
  return `${prefix}-local-${suffix}`;
}

export function isStudioContactSuppressed(contact: StudioCrmContact): boolean {
  return (
    contact.optOutAtIso !== null ||
    (!contact.marketingEmailOptIn && !contact.marketingWhatsappOptIn)
  );
}

export function isStudioContactEligibleForChannel(
  contact: StudioCrmContact,
  channel: StudioCrmChannel,
): boolean {
  if (contact.optOutAtIso !== null) return false;
  if (channel === "email_resend") {
    return contact.marketingEmailOptIn === true;
  }
  return contact.marketingWhatsappOptIn === true && contact.phoneMasked !== null;
}

export function computeCrmAudienceSummary(state: StudioCrmState): StudioCrmSummary {
  let emailOptInCount = 0;
  let whatsappOptInCount = 0;
  let suppressedCount = 0;

  for (const contact of state.contacts) {
    if (isStudioContactEligibleForChannel(contact, "email_resend")) {
      emailOptInCount += 1;
    }
    if (isStudioContactEligibleForChannel(contact, "whatsapp_marketing")) {
      whatsappOptInCount += 1;
    }
    if (isStudioContactSuppressed(contact)) {
      suppressedCount += 1;
    }
  }

  return {
    totalContacts: state.contacts.length,
    emailOptInCount,
    whatsappOptInCount,
    suppressedCount,
    emailCreditsBalance: state.emailCreditsBalance,
    whatsappCreditsBalance: state.whatsappCreditsBalance,
  };
}

export function collectCrmTagOptions(contacts: readonly StudioCrmContact[]): readonly SelectOption[] {
  const uniqueTags = new Set<string>();
  for (const contact of contacts) {
    for (const tag of contact.tags) {
      const clean = tag.trim().toLowerCase();
      if (clean.length > 0) uniqueTags.add(clean);
    }
  }
  const sorted = Array.from(uniqueTags).sort();
  return [
    { value: "all", label: "Todos los segmentos" },
    ...sorted.map((tag) => ({ value: tag, label: `#${tag}` })),
  ];
}

export function filterCrmContacts(
  contacts: readonly StudioCrmContact[],
  filter: StudioCrmAudienceFilter,
): readonly StudioCrmContact[] {
  const query = filter.search.trim().toLowerCase();
  const targetTag = filter.tag === "all" ? null : filter.tag.trim().toLowerCase();

  return contacts.filter((contact) => {
    if (targetTag && !contact.tags.some((t) => t.toLowerCase() === targetTag)) {
      return false;
    }

    if (filter.status === "opt_in" && isStudioContactSuppressed(contact)) {
      return false;
    }
    if (filter.status === "suppressed" && !isStudioContactSuppressed(contact)) {
      return false;
    }

    if (filter.channel === "email" && !isStudioContactEligibleForChannel(contact, "email_resend")) {
      return false;
    }
    if (
      filter.channel === "whatsapp" &&
      !isStudioContactEligibleForChannel(contact, "whatsapp_marketing")
    ) {
      return false;
    }

    if (query.length > 0) {
      const haystack = [
        contact.fullName,
        contact.emailMasked,
        contact.cityLabel ?? "",
        contact.lastEventTitle ?? "",
        ...contact.tags,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });
}

export function previewCrmCampaign(
  state: StudioCrmState,
  input: {
    readonly channel: StudioCrmChannel;
    readonly segmentTag: string;
    readonly minOrders: number;
  },
): StudioCrmCampaignPreview {
  const targetTag = input.segmentTag === "all" ? null : input.segmentTag.trim().toLowerCase();
  const minOrders = Number.isSafeInteger(input.minOrders) && input.minOrders > 0 ? input.minOrders : 0;

  const eligibleContacts: StudioCrmContact[] = [];
  const suppressedContacts: StudioCrmContact[] = [];

  for (const contact of state.contacts) {
    if (contact.organizationId !== state.organizationId) continue;
    if (contact.ordersCount < minOrders) continue;
    if (targetTag && !contact.tags.some((t) => t.toLowerCase() === targetTag)) continue;

    if (isStudioContactEligibleForChannel(contact, input.channel)) {
      eligibleContacts.push(contact);
    } else {
      suppressedContacts.push(contact);
    }
  }

  const eligibleCount = eligibleContacts.length;
  const suppressedCount = suppressedContacts.length;
  const creditsAvailable =
    input.channel === "email_resend" ? state.emailCreditsBalance : state.whatsappCreditsBalance;

  return {
    eligibleContacts,
    suppressedContacts,
    eligibleCount,
    suppressedCount,
    creditsRequired: eligibleCount,
    creditsAvailable,
    hasEnoughCredits: creditsAvailable >= eligibleCount,
  };
}

export function applyStudioOptOutInState(
  state: StudioCrmState,
  contactId: string,
  nowIso: string = new Date().toISOString(),
):
  | { readonly ok: true; readonly state: StudioCrmState; readonly contact: StudioCrmContact }
  | { readonly ok: false; readonly message: string } {
  const target = state.contacts.find((item) => item.contactId === contactId);
  if (!target) {
    return { ok: false, message: "No se encontró el contacto dentro de esta organización." };
  }

  const updatedContact: StudioCrmContact = {
    ...target,
    marketingEmailOptIn: false,
    marketingWhatsappOptIn: false,
    optOutAtIso: target.optOutAtIso ?? nowIso,
    consentSource: "arco_revoked",
  };

  const nextContacts = state.contacts.map((item) =>
    item.contactId === contactId ? updatedContact : item,
  );

  const auditEntry: StudioCrmAuditEntry = {
    id: nextCrmLocalId("aud"),
    action: "crm.contact_opt_out",
    entityId: updatedContact.contactId,
    summary: `Revocación ARCO/LFPDPPP inmediata aplicada a contacto ${updatedContact.contactId.slice(-6)} (Email + WhatsApp suprimidos).`,
    occurredAtIso: nowIso,
  };

  return {
    ok: true,
    contact: updatedContact,
    state: {
      ...state,
      contacts: nextContacts,
      auditLogs: [auditEntry, ...state.auditLogs].slice(0, 100),
    },
  };
}

export function validateCampaignDraft(draft: StudioCrmCampaignDraft): {
  readonly subjectError?: string | undefined;
  readonly bodyError?: string | undefined;
  readonly minOrdersError?: string | undefined;
} {
  const errors: {
    subjectError?: string;
    bodyError?: string;
    minOrdersError?: string;
  } = {};

  const subject = draft.subject.trim();
  if (subject.length < 3 || subject.length > 160 || CONTROL_CHAR_RE.test(subject)) {
    errors.subjectError =
      "Ingresa un asunto de 3 a 160 caracteres sin saltos de línea ni caracteres de control.";
  }

  const body = draft.body.trim();
  if (body.length < 10 || body.length > 4_000 || body.includes("\0")) {
    errors.bodyError = "Redacta un mensaje de 10 a 4,000 caracteres.";
  }

  if (!Number.isSafeInteger(draft.minOrders) || draft.minOrders < 0 || draft.minOrders > 10_000) {
    errors.minOrdersError = "Usa un entero entre 0 y 10,000 compras mínimas.";
  }

  return errors;
}

export function dispatchStudioCampaignInState(
  state: StudioCrmState,
  draft: StudioCrmCampaignDraft,
  nowIso: string = new Date().toISOString(),
):
  | {
      readonly ok: true;
      readonly state: StudioCrmState;
      readonly campaign: StudioCrmCampaign;
    }
  | {
      readonly ok: false;
      readonly code: "VALIDATION_ERROR" | "INSUFFICIENT_CRM_CREDITS";
      readonly message: string;
    } {
  const fieldErrors = validateCampaignDraft(draft);
  if (fieldErrors.subjectError || fieldErrors.bodyError || fieldErrors.minOrdersError) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message:
        fieldErrors.subjectError ??
        fieldErrors.bodyError ??
        fieldErrors.minOrdersError ??
        "Revisa los campos de la campaña.",
    };
  }

  const preview = previewCrmCampaign(state, {
    channel: draft.channel,
    segmentTag: draft.segmentTag,
    minOrders: draft.minOrders,
  });

  if (!preview.hasEnoughCredits) {
    return {
      ok: false,
      code: "INSUFFICIENT_CRM_CREDITS",
      message: `Créditos insuficientes: necesitas ${formatCreditCount(preview.creditsRequired)} y tienes ${formatCreditCount(preview.creditsAvailable)}.`,
    };
  }

  const campaignId = nextCrmLocalId("camp");
  const charged = preview.eligibleCount;
  const nextEmailCredits =
    draft.channel === "email_resend"
      ? state.emailCreditsBalance - charged
      : state.emailCreditsBalance;
  const nextWhatsappCredits =
    draft.channel === "whatsapp_marketing"
      ? state.whatsappCreditsBalance - charged
      : state.whatsappCreditsBalance;

  const campaign: StudioCrmCampaign = {
    campaignId,
    organizationId: state.organizationId,
    channel: draft.channel,
    subject: draft.subject.trim(),
    bodyPreview: draft.body.trim().slice(0, 140),
    segmentTag: draft.segmentTag,
    minOrders: draft.minOrders,
    eligibleCount: preview.eligibleCount,
    sentCount: preview.eligibleCount,
    suppressedCount: preview.suppressedCount,
    creditsCharged: charged,
    status: preview.eligibleCount > 0 ? "sent" : "suppressed",
    dispatchedAtIso: nowIso,
  };

  const channelLabel = draft.channel === "email_resend" ? "Email Resend" : "WhatsApp Marketing";
  const auditEntry: StudioCrmAuditEntry = {
    id: nextCrmLocalId("aud"),
    action: "crm.campaign_dispatched",
    entityId: campaignId,
    summary: `${channelLabel}: ${formatIntegerCount(campaign.sentCount)} ${campaign.sentCount === 1 ? "enviado" : "enviados"}, ${formatIntegerCount(campaign.suppressedCount)} ${campaign.suppressedCount === 1 ? "suprimido" : "suprimidos"} LFPDPPP, ${formatCreditCount(campaign.creditsCharged)} cobrados.`,
    occurredAtIso: nowIso,
  };

  return {
    ok: true,
    campaign,
    state: {
      ...state,
      emailCreditsBalance: nextEmailCredits,
      whatsappCreditsBalance: nextWhatsappCredits,
      campaigns: [campaign, ...state.campaigns],
      auditLogs: [auditEntry, ...state.auditLogs].slice(0, 100),
    },
  };
}

export function splitVisibleTags(tags: readonly string[]): {
  readonly visible: readonly string[];
  readonly overflowCount: number;
} {
  if (tags.length <= MAX_VISIBLE_TAGS) {
    return { visible: tags, overflowCount: 0 };
  }
  return {
    visible: tags.slice(0, MAX_VISIBLE_TAGS),
    overflowCount: tags.length - MAX_VISIBLE_TAGS,
  };
}

export function formatContactCount(count: number): string {
  return count === 1 ? "1 contacto" : `${formatIntegerCount(count)} contactos`;
}

export function formatCreditCount(count: number): string {
  return count === 1 ? "1 crédito" : `${formatIntegerCount(count)} créditos`;
}

export function formatOrderCount(count: number): string {
  return count === 1 ? "1 orden" : `${formatIntegerCount(count)} órdenes`;
}

export function parseNonNegativeIntInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return 0;
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 10_000) return null;
  return parsed;
}

export function createInitialStudioCrmState(): StudioCrmState {
  return {
    organizationId: SEED_ORG_ID,
    organizationName: SEED_ORG_NAME,
    emailCreditsBalance: 1_200,
    whatsappCreditsBalance: 350,
    contacts: [
      {
        contactId: "019b04a2-8c1e-7a21-b410-9f4a2026c101",
        organizationId: SEED_ORG_ID,
        fullName: "Camila Mendoza",
        emailMasked: "c***@correo.example.com",
        phoneMasked: "+52******0101",
        marketingEmailOptIn: true,
        marketingWhatsappOptIn: true,
        optOutAtIso: null,
        consentSource: "checkout_opt_in",
        consentRecordedAtIso: "2026-12-01T18:10:00.000Z",
        tags: ["vip", "cdmx", "comprador-recurrente"],
        totalSpentCents: 485_000,
        ordersCount: 4,
        lastEventTitle: "Solaris Sessions · Vinícola El Marqués",
        cityLabel: "CDMX",
      },
      {
        contactId: "019b04a2-8c1e-7a21-b410-9f4a2026c102",
        organizationId: SEED_ORG_ID,
        fullName: "Diego Morales",
        emailMasked: "d***@correo.example.com",
        phoneMasked: "+52******0102",
        marketingEmailOptIn: true,
        marketingWhatsappOptIn: false,
        optOutAtIso: null,
        consentSource: "checkout_opt_in",
        consentRecordedAtIso: "2026-12-03T21:40:00.000Z",
        tags: ["queretaro", "preventa"],
        totalSpentCents: 190_000,
        ordersCount: 2,
        lastEventTitle: "Solaris Sessions · Vinícola El Marqués",
        cityLabel: "Querétaro",
      },
      {
        contactId: "019b04a2-8c1e-7a21-b410-9f4a2026c103",
        organizationId: SEED_ORG_ID,
        fullName: "Valeria Ríos",
        emailMasked: "v***@correo.example.com",
        phoneMasked: "+52******0103",
        marketingEmailOptIn: false,
        marketingWhatsappOptIn: true,
        optOutAtIso: null,
        consentSource: "waitlist_opt_in",
        consentRecordedAtIso: "2026-12-05T14:22:00.000Z",
        tags: ["vip", "cdmx"],
        totalSpentCents: 310_000,
        ordersCount: 3,
        lastEventTitle: "Noche Analógica · Foro Roma",
        cityLabel: "CDMX",
      },
      {
        contactId: "019b04a2-8c1e-7a21-b410-9f4a2026c104",
        organizationId: SEED_ORG_ID,
        fullName: "Mateo Castañeda",
        emailMasked: "m***@correo.example.com",
        phoneMasked: "+52******0104",
        marketingEmailOptIn: false,
        marketingWhatsappOptIn: false,
        optOutAtIso: "2026-12-06T09:15:00.000Z",
        consentSource: "arco_revoked",
        consentRecordedAtIso: "2026-12-06T09:15:00.000Z",
        tags: ["vip", "cdmx", "comprador-recurrente"],
        totalSpentCents: 640_000,
        ordersCount: 5,
        lastEventTitle: "Solaris Sessions · Vinícola El Marqués",
        cityLabel: "CDMX",
      },
    ],
    campaigns: [
      {
        campaignId: "019b04a2-8c1e-7a21-b410-9f4a2026ca01",
        organizationId: SEED_ORG_ID,
        channel: "email_resend",
        subject: "Preventa exclusiva VIP · Solaris Sessions Fase 2",
        bodyPreview:
          "Acceso prioritario de 24 horas para nuestra audiencia verificada con consentimiento activo.",
        segmentTag: "vip",
        minOrders: 1,
        eligibleCount: 1,
        sentCount: 1,
        suppressedCount: 2,
        creditsCharged: 1,
        status: "sent",
        dispatchedAtIso: "2026-12-08T19:00:00.000Z",
      },
    ],
    auditLogs: [
      {
        id: "019b04a2-8c1e-7a21-b410-9f4a2026ad01",
        action: "crm.contact_opt_out",
        entityId: "019b04a2-8c1e-7a21-b410-9f4a2026c104",
        summary:
          "Revocación ARCO/LFPDPPP aplicada a contacto 26c104 vía enlace firmado HMAC (Email + WhatsApp suprimidos).",
        occurredAtIso: "2026-12-06T09:15:00.000Z",
      },
    ],
  };
}

/**
 * Dataset realista worst-case (`break-ui`) para verificar truncado, nombres largos/diacríticos/RTL/CJK,
 * correos irrompibles, 12 etiquetas en un contacto, gasto extremo y 1 contacto/0 créditos.
 */
export function createWorstCaseStudioCrmState(): StudioCrmState {
  return {
    organizationId: SEED_ORG_ID,
    organizationName: "Colectivo Internacional de Producción Musical & Experiencias Audiovisuales",
    emailCreditsBalance: 1,
    whatsappCreditsBalance: 0,
    contacts: [
      {
        contactId: "019b04a2-8c1e-7a21-b410-9f4a2026w001",
        organizationId: SEED_ORG_ID,
        fullName: "Aleksandra Wiśniewska-Kowalczyk",
        emailMasked: "b***@northwind-industries-holdings-international.example.com",
        phoneMasked: "+52******9999",
        marketingEmailOptIn: true,
        marketingWhatsappOptIn: true,
        optOutAtIso: null,
        consentSource: "checkout_opt_in",
        consentRecordedAtIso: "2026-12-01T10:00:00.000Z",
        tags: [
          "vip",
          "cdmx",
          "comprador-recurrente",
          "customer-feedback-from-enterprise-onboarding",
          "mesa-vip",
          "preventa-fase-1",
          "backstage",
          "newsletter",
          "queretaro",
          "monterrey",
          "guadalajara",
          "tulum",
        ],
        totalSpentCents: 1_234_567_890,
        ordersCount: 1_284,
        lastEventTitle:
          "Festival Internacional de Música Electrónica & Arte Generativo (Edición Especial Extendida)",
        cityLabel: "Ciudad de México",
      },
      {
        contactId: "019b04a2-8c1e-7a21-b410-9f4a2026w002",
        organizationId: SEED_ORG_ID,
        fullName: "Đặng Thị Ngọc Hân",
        emailMasked: "a***@b.test",
        phoneMasked: null,
        marketingEmailOptIn: true,
        marketingWhatsappOptIn: false,
        optOutAtIso: null,
        consentSource: "waitlist_opt_in",
        consentRecordedAtIso: "2026-12-02T11:30:00.000Z",
        tags: ["vip"],
        totalSpentCents: 0,
        ordersCount: 1,
        lastEventTitle: null,
        cityLabel: null,
      },
      {
        contactId: "019b04a2-8c1e-7a21-b410-9f4a2026w003",
        organizationId: SEED_ORG_ID,
        fullName: "نور الهدى عبد الرحمن",
        emailMasked: "n***@sub.department.region.example.test",
        phoneMasked: "+52******1001",
        marketingEmailOptIn: false,
        marketingWhatsappOptIn: false,
        optOutAtIso: "2026-12-04T08:00:00.000Z",
        consentSource: "arco_revoked",
        consentRecordedAtIso: "2026-12-04T08:00:00.000Z",
        tags: ["vip", "cdmx"],
        totalSpentCents: 95_000,
        ordersCount: 1,
        lastEventTitle: "Sesión Privada",
        cityLabel: "CDMX",
      },
      {
        contactId: "019b04a2-8c1e-7a21-b410-9f4a2026w004",
        organizationId: SEED_ORG_ID,
        fullName: "J",
        emailMasked: "j***@example.org",
        phoneMasked: "+52******0001",
        marketingEmailOptIn: false,
        marketingWhatsappOptIn: true,
        optOutAtIso: null,
        consentSource: "organizer_import_verified",
        consentRecordedAtIso: "2026-12-05T12:00:00.000Z",
        tags: ["王秀英"],
        totalSpentCents: 50_000,
        ordersCount: 1,
        lastEventTitle: "Showcase",
        cityLabel: "MTY",
      },
    ],
    campaigns: [],
    auditLogs: [],
  };
}
