/**
 * F1-007 — Datos verificados y resumen contable en centavos (BIGINT) para la Billetera `/tickets`.
 * Solo contiene la llave PÚBLICA SPKI Ed25519 de demostración (jamás llaves privadas en cliente).
 * Todos los payloads `v1.<ticketId>.<eventShort>.<keyVer>.<nonce>.<sig>` son firmas Ed25519 reales
 * verificables offline en `< 3ms` con `verifyTicketQr` de `@eventos/ticketing-domain`.
 */

import { ZERO_CENTS, addCents, cents, formatMxnCents, type Cents } from "@eventos/ticketing-domain/money";
import type { TicketPassStatus } from "@eventos/ui";

export type WalletTabScope = "upcoming" | "past";

/** Llave pública Ed25519 (SPKI Base64URL) de la billetera demo (sin material privado). */
export const DEMO_WALLET_PUBLIC_KEY_SPKI_B64URL =
  "MCowBQYDK2VwAyEAe3jdMXhiAXa_8y1Xx5cRi8ofbIOhRiKRDsV0HAn98Lc";

export interface WalletTicketPass {
  readonly id: string;
  readonly orderCode: string;
  readonly eventId: string;
  readonly eventSlug: string;
  readonly eventTitle: string;
  readonly organizerName: string;
  readonly tierLabel: string;
  readonly holderName: string;
  readonly venue: string;
  readonly city: string;
  readonly month: string;
  readonly day: string;
  readonly dateLabel: string;
  readonly seatLabel?: string | undefined;
  readonly shortCode: string;
  readonly status: TicketPassStatus;
  readonly stampSublabel?: string | undefined;
  readonly scope: WalletTabScope;
  readonly qrPayload: string;
  readonly keyVersion: number;
  readonly subtotalCents: number;
  readonly serviceFeeCents: number;
  readonly vatCents: number;
  readonly totalPaidCents: number;
  readonly paymentMethodLabel: string;
}

export interface WalletOrderSummary {
  readonly ticketCount: number;
  readonly upcomingCount: number;
  readonly pastCount: number;
  readonly subtotalFormatted: string;
  readonly feesAndVatFormatted: string;
  readonly totalPaidFormatted: string;
}

export const DEMO_WALLET_TICKETS: readonly WalletTicketPass[] = [
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20269001",
    orderCode: "EV-2026-8419",
    eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
    eventSlug: "solaris-sessions-vinicola-el-marques",
    eventTitle: "Solaris Sessions · Vinícola El Marqués",
    organizerName: "Solaris MX",
    tierLabel: "Acceso General · Fase 2",
    holderName: "Ana Sofía Martínez",
    venue: "Vinícola El Marqués · Querétaro",
    city: "Querétaro",
    month: "DIC",
    day: "19",
    dateLabel: "Sáb 19 Dic · 4:00 PM",
    seatLabel: "Acceso General · Puerta Norte",
    shortCode: "EV-9001-QRO",
    status: "valid",
    scope: "upcoming",
    qrPayload:
      "v1.AZsEooweeiG0EJ9KICaQAQ.AZsEooweeiE.1.obLD1OX2Bxg.4cHhbvIg8E-9fd9Z4ZzAv0x_f65GbuQbfB9JjMiYUs5xre4FWtF1G1R3-AAjALZSic68mo1PJOgG1bIPSA5kCw",
    keyVersion: 1,
    subtotalCents: 95_000,
    serviceFeeCents: 5_950,
    vatCents: 952,
    totalPaidCents: 101_902,
    paymentMethodLabel: "SPEI · Cobro directo",
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20269002",
    orderCode: "EV-2027-1042",
    eventId: "019b04a2-8c1e-7a21-b410-9f4a20260102",
    eventSlug: "nocturna-fest-parque-bicentenario",
    eventTitle: "Nocturna Fest 2027 · Parque Bicentenario",
    organizerName: "Distrito Vivo",
    tierLabel: "Palco Escenario (Mesa VIP)",
    holderName: "Ana Sofía Martínez",
    venue: "Parque Bicentenario · CDMX",
    city: "CDMX",
    month: "ENE",
    day: "23",
    dateLabel: "Sáb 23 Ene · 3:00 PM",
    seatLabel: "Zona A · Mesa 14 · 8 PAX",
    shortCode: "EV-9002-CDMX",
    status: "vip-table",
    stampSublabel: "ZONA A · 8 PAX",
    scope: "upcoming",
    qrPayload:
      "v1.AZsEooweeiG0EJ9KICaQAg.AZsEooweeiE.1.KTpLXG1-j5A.rTCdAAsdPKYeqwrsAs9oj5Qwn3rhjOcG6EXx8l9asOGgANHCPu0WbGUuVdaFfut48trLY1ByWIuqUnsZSvSBBw",
    keyVersion: 1,
    subtotalCents: 1_850_000,
    serviceFeeCents: 56_700,
    vatCents: 9_072,
    totalPaidCents: 1_915_772,
    paymentMethodLabel: "SPEI · Ahorro $763 MXN",
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20269003",
    orderCode: "EV-2026-C014",
    eventId: "019b04a2-8c1e-7a21-b410-9f4a20260104",
    eventSlug: "noche-de-vinilo-club-tokio",
    eventTitle: "Noche de Vinilo · Club Tokio",
    organizerName: "Roma Sound System",
    tierLabel: "Cortesía Anfitrión",
    holderName: "Ana Sofía Martínez",
    venue: "Departamento Studio · Roma Norte",
    city: "CDMX",
    month: "DIC",
    day: "10",
    dateLabel: "Jue 10 Dic · 9:30 PM",
    seatLabel: "Lista Invitados · Acceso antes de 11 PM",
    shortCode: "EV-9003-VIP",
    status: "courtesy",
    stampSublabel: "INVITADO VIP",
    scope: "upcoming",
    qrPayload:
      "v1.AZsEooweeiG0EJ9KICaQAw.AZsEooweeiE.1.VaoRIjNEzN0.Kin360IBkqK3rk47DlXNPOozWvnxVp0VynlaFDq6IayHb-7N896JaceDUox0DinwcMe2oodzUNAAtxm066v4Bw",
    keyVersion: 1,
    subtotalCents: 0,
    serviceFeeCents: 0,
    vatCents: 0,
    totalPaidCents: 0,
    paymentMethodLabel: "Cortesía $0.00 MXN",
  },
  {
    id: "019b04a2-8c1e-7a21-b410-9f4a20269004",
    orderCode: "EV-2026-6308",
    eventId: "019b04a2-8c1e-7a21-b410-9f4a20260110",
    eventSlug: "noche-de-cosecha-vinicola-otono",
    eventTitle: "Noche de Cosecha · Edición Otoño",
    organizerName: "Solaris MX",
    tierLabel: "Acceso General · Fase 1",
    holderName: "Ana Sofía Martínez",
    venue: "Vinícola El Marqués · Querétaro",
    city: "Querétaro",
    month: "NOV",
    day: "14",
    dateLabel: "Sáb 14 Nov · 5:00 PM",
    seatLabel: "Puerta Principal",
    shortCode: "EV-9004-QRO",
    status: "scanned",
    stampSublabel: "VALIDADO 19:42",
    scope: "past",
    qrPayload:
      "v1.AZsEooweeiG0EJ9KICaQBA.AZsEooweeiE.1.d4iZqrvM3eA.Z8TuJAJyJ465E93HrO2sKr81VSVVuOo1NbtKHSAHclO2i4TaIoRTepPygSy8VGFI9QLQgtwmSGcKjdEuKb9ABg",
    keyVersion: 1,
    subtotalCents: 90_000,
    serviceFeeCents: 5_700,
    vatCents: 912,
    totalPaidCents: 96_612,
    paymentMethodLabel: "SPEI · Liquidado",
  },
];

export function filterWalletTicketsByScope(
  tickets: readonly WalletTicketPass[],
  scope: WalletTabScope,
): readonly WalletTicketPass[] {
  return tickets.filter((ticket) => ticket.scope === scope);
}

/**
 * Calcula totales de billetera con aritmética puramente entera `Cents` (BIGINT, cero float).
 */
export function computeWalletOrderSummary(
  tickets: readonly WalletTicketPass[],
): WalletOrderSummary {
  let subtotal: Cents = ZERO_CENTS;
  let feesAndVat: Cents = ZERO_CENTS;
  let totalPaid: Cents = ZERO_CENTS;
  let upcomingCount = 0;
  let pastCount = 0;

  for (const ticket of tickets) {
    if (ticket.scope === "upcoming") upcomingCount += 1;
    else pastCount += 1;

    subtotal = addCents(subtotal, cents(ticket.subtotalCents));
    feesAndVat = addCents(
      feesAndVat,
      addCents(cents(ticket.serviceFeeCents), cents(ticket.vatCents)),
    );
    totalPaid = addCents(totalPaid, cents(ticket.totalPaidCents));
  }

  return {
    ticketCount: tickets.length,
    upcomingCount,
    pastCount,
    subtotalFormatted: formatMxnCents(subtotal),
    feesAndVatFormatted: formatMxnCents(feesAndVat),
    totalPaidFormatted: formatMxnCents(totalPaid),
  };
}
