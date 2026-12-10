/**
 * F1-010 — Pruebas unitarias de lógica pura de Promoter Studio:
 * - Formateo/parseo entero de centavos MXN y basis points (cero aritmética flotante)
 * - Parser CSV de cortesías + rechazo estricto anti CSV-Injection (`=`, `+`, `-`, `@`, `\t`, `\r`) + tope 500 filas
 * - Transiciones de estado (crear evento/fases, editar precio, cortesías individuales/CSV, RPs) y escritura en `audit_logs` sin PII cruda
 */

import { describe, expect, it } from "vitest";
import {
  MAX_STUDIO_CSV_ROWS,
  hasCsvFormulaInjectionPrefix,
  parseStudioCourtesiesCsv,
} from "./csv-courtesies";
import { validateOrgSlug } from "../onboarding/onboarding-model";
import {
  computeDashboardKpis,
  createInitialStudioWorkspace,
  createRpLinkInState,
  createStudioEventInState,
  formatBpsPercent,
  formatCentsForPesosInput,
  formatIntegerCount,
  formatMxnCents,
  issueCsvCourtesiesInState,
  issueSingleCourtesyInState,
  parsePercentInputToBps,
  parsePesosInputToCents,
  recordStudioExportInState,
  refundStudioOrderInState,
  slugifyEventTitle,
  updateStudioTierInState,
} from "./studio-data";

describe("F1-010 Studio pure money, CSV anti-injection, and audit_logs state", () => {
  it("formats and parses MXN cents and basis points using exact integer math", () => {
    expect(formatMxnCents(0)).toBe("$0.00 MXN");
    expect(formatMxnCents(95_000)).toBe("$950.00 MXN");
    expect(formatMxnCents(1_090_005)).toBe("$10,900.05 MXN");
    expect(formatIntegerCount(1284)).toBe("1,284");

    // Evita deriva clásica de float (19.99 * 100 === 1998.9999999999998)
    expect(parsePesosInputToCents("19.99")).toBe(1999);
    expect(parsePesosInputToCents("$1,250.5")).toBe(125_050);
    expect(parsePesosInputToCents("0")).toBe(0);
    expect(parsePesosInputToCents("-10")).toBeNull();
    expect(parsePesosInputToCents("12.345")).toBeNull();

    expect(formatCentsForPesosInput(95_000)).toBe("950");
    expect(formatCentsForPesosInput(95_050)).toBe("950.50");

    expect(formatBpsPercent(800)).toBe("8.00%");
    expect(formatBpsPercent(750)).toBe("7.50%");
    expect(parsePercentInputToBps("8.5")).toBe(850);
    expect(parsePercentInputToBps("30")).toBe(3000);
    expect(parsePercentInputToBps("31")).toBeNull();

    expect(slugifyEventTitle("Noche de Música & Vinilo #CDMX!")).toBe("noche-de-musica-vinilo-cdmx");
  });

  it("blocks CSV formula injection prefixes and enforces max 500 rows", () => {
    const validTierId = "019b04a2-8c1e-7a21-b410-9f4a20261101";

    for (const prefix of [
      "=CMD|'/C calc'!A0",
      "+2+2",
      "-1+1",
      "@SUM(1,2)",
      "\tAna",
      "\rAna",
      " =1+1",
      "\n=CMD|'/C calc'!A0",
      "\uFEFF=1+1",
      "\u00A0+2+3",
    ]) {
      expect(hasCsvFormulaInjectionPrefix(prefix)).toBe(true);
      const parsed = parseStudioCourtesiesCsv(
        `recipientName,recipientEmail,tierId,quantity\n"${prefix}",test@example.mx,${validTierId},1`,
        [validTierId],
      );
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.code).toBe("CSV_INJECTION");
      }
    }

    const okCsv = parseStudioCourtesiesCsv(
      [
        "recipientName,recipientEmail,tierId,quantity",
        `"García, Elena",elena@prensa.mx,${validTierId},2`,
        `Luis Morales,luis@disquera.mx,,1`,
      ].join("\r\n"),
      [validTierId],
      validTierId,
    );
    expect(okCsv.ok).toBe(true);
    if (okCsv.ok) {
      expect(okCsv.rows).toHaveLength(2);
      expect(okCsv.totalTickets).toBe(3);
    }

    const tooManyRows = Array.from(
      { length: MAX_STUDIO_CSV_ROWS + 1 },
      (_, idx) => `Invitado ${idx + 1},u${idx + 1}@example.mx,${validTierId},1`,
    ).join("\n");
    const limitRes = parseStudioCourtesiesCsv(tooManyRows, [validTierId]);
    expect(limitRes.ok).toBe(false);
    if (!limitRes.ok) {
      expect(limitRes.code).toBe("ROW_LIMIT");
    }
  });

  it("records audit_logs on event creation, tier price mutation, single/CSV courtesies (without raw emails), and RP links", () => {
    const initial = createInitialStudioWorkspace();
    const initialKpis = computeDashboardKpis(initial);
    expect(initialKpis.grossSalesCents).toBe(1_295_000);
    expect(initialKpis.ticketsSold).toBe(6);
    expect(initialKpis.activeEventsCount).toBe(2);
    expect(initialKpis.rpAttributedCents).toBe(295_000);

    // 1. Crear evento con fase auto-advance
    const created = createStudioEventInState(initial, {
      title: "Terraza Electrónica Puebla",
      slug: "terraza-electronica-puebla",
      city: "puebla",
      category: "musica",
      venueName: "Terraza Cholula",
      startsAt: "2027-01-15T20:00:00-06:00",
      timezone: "America/Mexico_City",
      description: "Sesión de house melódico al atardecer.",
      allowMixedCart: true,
      tiers: [
        {
          name: "Fase 1 · Preventa",
          kind: "general",
          priceCents: 45_000,
          capacity: 150,
          autoAdvance: true,
          twoForOne: false,
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const newEvent = created.event;
    const newTier = newEvent.tiers[0]!;
    expect(created.state.auditLogs[0]?.action).toBe("event.created");

    // 2. Actualizar precio -> escribe tier.price_updated en audit_logs
    const priced = updateStudioTierInState(created.state, {
      eventId: newEvent.id,
      tierId: newTier.id,
      priceCents: 60_000,
      capacity: 180,
      autoAdvance: true,
      twoForOne: true,
    });
    expect(priced.ok).toBe(true);
    if (!priced.ok) return;
    expect(priced.auditLog.action).toBe("tier.price_updated");
    expect(priced.auditLog.before?.priceCents).toBe(45_000);
    expect(priced.auditLog.after?.priceCents).toBe(60_000);

    // 3. Emitir cortesía individual -> escribe courtesy.issued sin filtrar correo crudo
    const single = issueSingleCourtesyInState(priced.state, {
      eventId: newEvent.id,
      tierId: newTier.id,
      recipientName: "Andrea Salinas",
      recipientEmail: "andrea.salinas@privado.mx",
      quantity: 2,
      note: "Invitada VIP",
    });
    expect(single.ok).toBe(true);
    if (!single.ok) return;
    expect(single.auditLog.action).toBe("courtesy.issued");
    expect(JSON.stringify(single.auditLog)).not.toContain("andrea.salinas@privado.mx");

    // 4. Importar CSV de cortesías -> escribe courtesy.csv_batch_issued sin correos crudos
    const batch = issueCsvCourtesiesInState(single.state, {
      eventId: newEvent.id,
      rawCsv: `recipientName,recipientEmail,tierId,quantity\nCarlos Vega,carlos.vega@secret.mx,${newTier.id},3`,
    });
    expect(batch.ok).toBe(true);
    if (!batch.ok) return;
    expect(batch.issuedCount).toBe(3);
    expect(batch.auditLog.action).toBe("courtesy.csv_batch_issued");
    expect(JSON.stringify(batch.auditLog)).not.toContain("carlos.vega@secret.mx");

    // 5. Crear enlace RP -> escribe rp.created
    const rp = createRpLinkInState(batch.state, {
      eventId: newEvent.id,
      code: "puebla-vip",
      displayName: "Fernanda Cruz · RP Puebla",
      commissionBps: 900,
      courtesyQuota: 8,
    });
    expect(rp.ok).toBe(true);
    if (!rp.ok) return;
    expect(rp.rpLink.code).toBe("puebla-vip");
    expect(rp.state.auditLogs[0]?.action).toBe("rp.created");

    // 6. Reembolsar orden en estado persistido -> actualiza KPIs y escribe order.refunded_and_revoked
    const paidOrder = rp.state.orders.find((o) => o.status === "paid");
    expect(paidOrder).toBeDefined();
    const kpisBeforeRefund = computeDashboardKpis(rp.state);
    const refunded = refundStudioOrderInState(rp.state, {
      orderId: paidOrder!.id,
      revocationRef: "REV-AABBCCDD",
    });
    expect(refunded.ok).toBe(true);
    if (!refunded.ok) return;
    expect(refunded.order.status).toBe("refunded");
    expect(refunded.order.revocationRef).toBe("REV-AABBCCDD");
    expect(refunded.order.rpCommissionCents).toBe(0);
    expect(refunded.auditLog.action).toBe("order.refunded_and_revoked");
    const kpisAfterRefund = computeDashboardKpis(refunded.state);
    expect(kpisAfterRefund.grossSalesCents).toBe(
      kpisBeforeRefund.grossSalesCents - paidOrder!.grossCents,
    );
    expect(kpisAfterRefund.ticketsSold).toBe(
      kpisBeforeRefund.ticketsSold - paidOrder!.ticketsCount,
    );

    // 7. Registrar exportación CSV masiva en auditLogs persistidos
    const exported = recordStudioExportInState(refunded.state, {
      eventId: newEvent.id,
      jobId: "exp-123456",
      rowCount: 10_050,
      byteLength: 524_288,
      sha256Hex: "a".repeat(64),
      engine: "export_container_do",
    });
    expect(exported.auditLog.action).toBe("report.export_generated");
    expect(exported.state.auditLogs[0]?.id).toBe(exported.auditLog.id);

    // 8. Onboarding comparte RESERVED_SLUGS canónico desde @eventos/ticketing-domain
    expect(validateOrgSlug("api")).toContain("reservado");
    expect(validateOrgSlug("cdmx")).toContain("reservado");
    expect(validateOrgSlug("studio")).toContain("reservado");
    expect(validateOrgSlug("solaris-bajio-2026")).toBeUndefined();
  });
});
