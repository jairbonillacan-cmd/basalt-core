/**
 * F2-006 (🟡 Tier Amarillo) — Pruebas unitarias del modelo CRM LFPDPPP de Promoter Studio:
 * - Supresión Opt-Out ARCO inmediata y exclusión en Email Resend y WhatsApp Marketing
 * - Cálculo exacto en enteros de créditos y bloqueo por saldo insuficiente (`INSUFFICIENT_CRM_CREDITS`)
 * - Validación de compositor y pluralización
 * - Datos extremos `break-ui` (`createWorstCaseStudioCrmState`)
 */

import { describe, expect, it } from "vitest";
import { formatMxnCents } from "../studio/studio-data";
import {
  applyStudioOptOutInState,
  collectCrmTagOptions,
  computeCrmAudienceSummary,
  createInitialStudioCrmState,
  createWorstCaseStudioCrmState,
  dispatchStudioCampaignInState,
  filterCrmContacts,
  formatContactCount,
  formatCreditCount,
  formatOrderCount,
  isStudioContactEligibleForChannel,
  isStudioContactSuppressed,
  parseNonNegativeIntInput,
  previewCrmCampaign,
  splitVisibleTags,
  validateCampaignDraft,
} from "./crm-model";

describe("F2-006 Studio CRM model - LFPDPPP suppression, integer credits & worst-case break-ui", () => {
  it("enforces strict LFPDPPP opt-out suppression across Email and WhatsApp previews and dispatches", () => {
    const initial = createInitialStudioCrmState();
    const initialSummary = computeCrmAudienceSummary(initial);
    expect(initialSummary).toEqual({
      totalContacts: 4,
      emailOptInCount: 2,
      whatsappOptInCount: 2,
      suppressedCount: 1,
      emailCreditsBalance: 1_200,
      whatsappCreditsBalance: 350,
    });

    // Vista previa inicial en segmento #vip para Email: solo Camila es elegible (Valeria no tiene email opt-in; Mateo está revocado)
    const vipEmailBefore = previewCrmCampaign(initial, {
      channel: "email_resend",
      segmentTag: "vip",
      minOrders: 0,
    });
    expect(vipEmailBefore.eligibleCount).toBe(1);
    expect(vipEmailBefore.suppressedCount).toBe(2);
    expect(vipEmailBefore.creditsRequired).toBe(1);
    expect(vipEmailBefore.hasEnoughCredits).toBe(true);

    // Revocación ARCO inmediata sobre Camila Mendoza
    const camilaId = "019b04a2-8c1e-7a21-b410-9f4a2026c101";
    const optOut = applyStudioOptOutInState(initial, camilaId, "2026-12-10T20:00:00.000Z");
    expect(optOut.ok).toBe(true);
    if (!optOut.ok) return;

    expect(isStudioContactSuppressed(optOut.contact)).toBe(true);
    expect(isStudioContactEligibleForChannel(optOut.contact, "email_resend")).toBe(false);
    expect(isStudioContactEligibleForChannel(optOut.contact, "whatsapp_marketing")).toBe(false);
    expect(optOut.state.auditLogs[0]?.action).toBe("crm.contact_opt_out");

    // Resumen actualizado: Email opt-in baja de 2 -> 1, WhatsApp 2 -> 1, Suprimidos sube de 1 -> 2
    const afterSummary = computeCrmAudienceSummary(optOut.state);
    expect(afterSummary.emailOptInCount).toBe(1);
    expect(afterSummary.whatsappOptInCount).toBe(1);
    expect(afterSummary.suppressedCount).toBe(2);

    // En segmento #vip para Email ahora hay 0 elegibles y 3 suprimidos
    const vipEmailAfter = previewCrmCampaign(optOut.state, {
      channel: "email_resend",
      segmentTag: "vip",
      minOrders: 0,
    });
    expect(vipEmailAfter.eligibleCount).toBe(0);
    expect(vipEmailAfter.suppressedCount).toBe(3);

    // En toda la audiencia para Email solo queda Diego (1 enviado, 3 suprimidos, 1 crédito cobrado)
    const dispatchRes = dispatchStudioCampaignInState(
      optOut.state,
      {
        channel: "email_resend",
        subject: "Preventa Fase 2 · Solaris Sessions",
        body: "Acceso preferencial para nuestra comunidad con consentimiento activo.",
        segmentTag: "all",
        minOrders: 0,
      },
      "2026-12-10T20:05:00.000Z",
    );
    expect(dispatchRes.ok).toBe(true);
    if (!dispatchRes.ok) return;

    expect(dispatchRes.campaign.eligibleCount).toBe(1);
    expect(dispatchRes.campaign.sentCount).toBe(1);
    expect(dispatchRes.campaign.suppressedCount).toBe(3);
    expect(dispatchRes.campaign.creditsCharged).toBe(1);
    expect(dispatchRes.state.emailCreditsBalance).toBe(1_199);
    expect(dispatchRes.state.whatsappCreditsBalance).toBe(350);
    expect(dispatchRes.state.auditLogs[0]?.action).toBe("crm.campaign_dispatched");
  });

  it("blocks campaign dispatch when integer credits are insufficient without deducting anything", () => {
    const state = {
      ...createInitialStudioCrmState(),
      emailCreditsBalance: 1,
      whatsappCreditsBalance: 0,
    };

    // 2 contactos elegibles en Email, solo 1 crédito -> INSUFFICIENT_CRM_CREDITS
    const emailBlocked = dispatchStudioCampaignInState(state, {
      channel: "email_resend",
      subject: "Aviso de última hora",
      body: "Quedan pocos boletos disponibles para el show del sábado en Querétaro.",
      segmentTag: "all",
      minOrders: 0,
    });
    expect(emailBlocked.ok).toBe(false);
    if (!emailBlocked.ok) {
      expect(emailBlocked.code).toBe("INSUFFICIENT_CRM_CREDITS");
    }

    // 2 contactos elegibles en WhatsApp, 0 créditos -> INSUFFICIENT_CRM_CREDITS
    const waPreview = previewCrmCampaign(state, {
      channel: "whatsapp_marketing",
      segmentTag: "all",
      minOrders: 0,
    });
    expect(waPreview.eligibleCount).toBe(2);
    expect(waPreview.creditsRequired).toBe(2);
    expect(waPreview.creditsAvailable).toBe(0);
    expect(waPreview.hasEnoughCredits).toBe(false);
  });

  it("validates composer inputs strictly and rejects floats, negatives, and header injection newlines", () => {
    expect(parseNonNegativeIntInput("")).toBe(0);
    expect(parseNonNegativeIntInput("0")).toBe(0);
    expect(parseNonNegativeIntInput("12")).toBe(12);
    expect(parseNonNegativeIntInput("1.5")).toBeNull();
    expect(parseNonNegativeIntInput("-3")).toBeNull();
    expect(parseNonNegativeIntInput("abc")).toBeNull();

    const invalid = validateCampaignDraft({
      channel: "email_resend",
      subject: "Ok\r\nBcc: evil@example.com",
      body: "corto",
      segmentTag: "all",
      minOrders: -1,
    });
    expect(invalid.subjectError).toBeDefined();
    expect(invalid.bodyError).toBeDefined();
    expect(invalid.minOrdersError).toBeDefined();

    const valid = validateCampaignDraft({
      channel: "whatsapp_marketing",
      subject: "Preventa oficial CDMX",
      body: "Tu acceso exclusivo abre hoy a las 18:00 horas tiempo del centro.",
      segmentTag: "cdmx",
      minOrders: 2,
    });
    expect(valid.subjectError).toBeUndefined();
    expect(valid.bodyError).toBeUndefined();
    expect(valid.minOrdersError).toBeUndefined();
  });

  it("handles break-ui worst-case dataset cleanly (12 tags overflow, pluralization, RTL/CJK/diacritics, extreme cents, filters)", () => {
    const worst = createWorstCaseStudioCrmState();
    const summary = computeCrmAudienceSummary(worst);
    expect(summary.totalContacts).toBe(4);
    expect(summary.emailOptInCount).toBe(2);
    expect(summary.whatsappOptInCount).toBe(2);
    expect(summary.suppressedCount).toBe(1);

    // 12 etiquetas en el primer contacto -> 3 visibles + 9 en overflow
    const first = worst.contacts[0]!;
    const tagSplit = splitVisibleTags(first.tags);
    expect(tagSplit.visible).toHaveLength(3);
    expect(tagSplit.overflowCount).toBe(9);
    expect(formatMxnCents(first.totalSpentCents)).toBe("$12,345,678.90 MXN");

    // Pluralización exacta para 0, 1 y >1
    expect(formatContactCount(0)).toBe("0 contactos");
    expect(formatContactCount(1)).toBe("1 contacto");
    expect(formatContactCount(1_284)).toBe("1,284 contactos");
    expect(formatCreditCount(0)).toBe("0 créditos");
    expect(formatCreditCount(1)).toBe("1 crédito");
    expect(formatCreditCount(1_200)).toBe("1,200 créditos");
    expect(formatOrderCount(1)).toBe("1 orden");
    expect(formatOrderCount(2)).toBe("2 órdenes");

    // Filtros combinados por canal, segmento, estado y búsqueda con diacríticos/RTL/CJK
    const tagOptions = collectCrmTagOptions(worst.contacts);
    expect(tagOptions[0]?.value).toBe("all");
    expect(tagOptions.some((t) => t.value === "customer-feedback-from-enterprise-onboarding")).toBe(
      true,
    );

    const onlySuppressed = filterCrmContacts(worst.contacts, {
      channel: "all",
      tag: "all",
      status: "suppressed",
      search: "",
    });
    expect(onlySuppressed).toHaveLength(1);
    expect(onlySuppressed[0]?.fullName).toBe("نور الهدى عبد الرحمن");

    const vietnameseSearch = filterCrmContacts(worst.contacts, {
      channel: "email",
      tag: "vip",
      status: "opt_in",
      search: "Đặng",
    });
    expect(vietnameseSearch).toHaveLength(1);
    expect(vietnameseSearch[0]?.contactId).toBe("019b04a2-8c1e-7a21-b410-9f4a2026w002");

    // Worst-case tiene 1 crédito Email y 2 contactos elegibles -> vista previa marca hasEnoughCredits=false
    const previewWorst = previewCrmCampaign(worst, {
      channel: "email_resend",
      segmentTag: "all",
      minOrders: 0,
    });
    expect(previewWorst.eligibleCount).toBe(2);
    expect(previewWorst.hasEnoughCredits).toBe(false);
  });
});
