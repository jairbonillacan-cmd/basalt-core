import { createFileRoute } from "@tanstack/react-router";
import {
  MoneyDomainError,
  addCents,
  basisPoints,
  calculateOrderBreakdown,
  cents,
  formatMxnCents,
  type FeeBearer,
  type LineItemKind,
  type PaymentMethod,
} from "@eventos/ticketing-domain/money";
import { ChoiceGroup, Chip, Details, FeeBreakdown, Slider, Surface } from "@eventos/ui";
import { useMemo, useState } from "react";

type SimPaymentMethod = Extract<PaymentMethod, "spei" | "card" | "mp_wallet" | "oxxo">;
type SimItemKind = Extract<LineItemKind, "general" | "table">;

const BENCHMARK_CASES: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly kind: SimItemKind;
  readonly priceMxn: number;
  readonly method: SimPaymentMethod;
  readonly methodLabel: string;
}> = [
  { id: "club-card", label: "Boleto Club ($500)", kind: "general", priceMxn: 500, method: "card", methodLabel: "Tarjeta / Apple Pay" },
  { id: "concert-card", label: "Concierto ($1,000)", kind: "general", priceMxn: 1000, method: "card", methodLabel: "Tarjeta / Apple Pay" },
  { id: "concert-spei", label: "Concierto ($1,000)", kind: "general", priceMxn: 1000, method: "spei", methodLabel: "SPEI" },
  { id: "vip-card", label: "Mesa VIP ($10,000)", kind: "table", priceMxn: 10000, method: "card", methodLabel: "Tarjeta / Apple Pay" },
  { id: "vip-spei", label: "Mesa VIP ($10,000)", kind: "table", priceMxn: 10000, method: "spei", methodLabel: "SPEI" },
];

export const Route = createFileRoute("/fees")({
  head: () => ({
    meta: [
      { title: "Tarifas transparentes y ahorro SPEI | eventos.now" },
      {
        name: "description",
        content:
          "Simula al centavo cuánto paga tu público y cuánto recibes al instante en MXN. IVA 16% explícito, cero cargos ocultos y ahorro SPEI.",
      },
      { property: "og:type", content: "website" },
      { property: "og:title", content: "Tarifas transparentes y ahorro SPEI | eventos.now" },
      {
        property: "og:description",
        content:
          "Simula al centavo cuánto paga tu público y cuánto recibes al instante en MXN. IVA 16% explícito, cero cargos ocultos y ahorro SPEI.",
      },
      { property: "og:url", content: "https://eventos.now/fees" },
    ],
    links: [{ rel: "canonical", href: "https://eventos.now/fees" }],
  }),
  component: FeesCalculatorPage,
});

function FeesCalculatorPage() {
  const [kind, setKind] = useState<SimItemKind>("general");
  const [priceMxn, setPriceMxn] = useState<number>(1000);
  const [quantity, setQuantity] = useState<number>(1);
  const [method, setMethod] = useState<SimPaymentMethod>("spei");
  const [feeBearer, setFeeBearer] = useState<FeeBearer>("buyer");

  const effectivePriceMxn = kind === "table" ? Math.max(priceMxn, 1500) : priceMxn;

  const computation = useMemo(() => {
    try {
      const breakdown = calculateOrderBreakdown({
        items: [{ kind, unitPriceCents: cents(effectivePriceMxn * 100), quantity }],
        method,
        feeBearer,
        ...(feeBearer === "split" ? { splitBuyerBps: basisPoints(5000) } : {}),
      });
      return { ok: true as const, breakdown };
    } catch (err) {
      const msg = err instanceof MoneyDomainError ? err.message : "No fue posible calcular este escenario.";
      return { ok: false as const, error: msg };
    }
  }, [kind, effectivePriceMxn, quantity, method, feeBearer]);

  const benchmarkRows = useMemo(
    () =>
      BENCHMARK_CASES.map((row) => {
        const res = calculateOrderBreakdown({
          items: [{ kind: row.kind, unitPriceCents: cents(row.priceMxn * 100), quantity: 1 }],
          method: row.method,
        });
        return {
          ...row,
          res,
          totalVat: addCents(res.platformVatCents, res.gatewayVatCents),
        };
      }),
    [],
  );

  const handleKindChange = (nextKind: SimItemKind) => {
    setKind(nextKind);
    if (nextKind === "table" && priceMxn < 1500) {
      setPriceMxn(10000);
    } else if (nextKind === "general" && priceMxn > 5000) {
      setPriceMxn(1000);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-12 py-2 sm:py-6">
      {/* Encabezado */}
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Chip liveDot tone="live">
            Cero cargos ocultos · PROFECO
          </Chip>
          <Chip tone="neutral">Aritmética exacta en centavos BIGINT</Chip>
        </div>

        <h1
          className="text-3xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-4xl"
          style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
        >
          Tarifas transparentes al centavo
        </h1>

        <p className="max-w-2xl text-base leading-relaxed text-[var(--ev-secondary)]">
          Vendes hoy, cobras hoy directamente en tu cuenta Stripe Connect o Mercado Pago. Simula
          exactamente cuánto paga tu asistente, cuánto IVA 16 % corresponde y cuánto ahorran pagando
          con SPEI.
        </p>
      </header>

      {/* Simulador interactivo */}
      <section aria-labelledby="simulador-heading" className="grid min-w-0 gap-6 lg:grid-cols-[1.1fr_0.9fr]">
        <Surface elevation="low" className="min-w-0 space-y-6 p-4 sm:p-6">
          <h2 id="simulador-heading" className="text-lg font-semibold text-[var(--ev-on-bg)]">
            Configura tu boleto o mesa
          </h2>

          <div className="space-y-2">
            <span className="block text-[0.8125rem] font-medium text-[var(--ev-on-bg)]">
              Tipo de entrada
            </span>
            <ChoiceGroup<SimItemKind>
              label="Tipo de entrada"
              value={kind}
              onChange={handleKindChange}
              options={[
                { value: "general", label: "Boleto General", badge: "5% + $5" },
                { value: "table", label: "Mesa VIP", badge: "3% + $5" },
              ]}
            />
          </div>

          <Slider
            label={kind === "table" ? "Precio nominal de la mesa (MXN)" : "Precio nominal del boleto (MXN)"}
            value={effectivePriceMxn}
            min={kind === "table" ? 1500 : 100}
            max={kind === "table" ? 25000 : 5000}
            step={50}
            snapPoints={kind === "table" ? [1500, 5000, 10000, 15000, 25000] : [250, 500, 1000, 2000, 5000]}
            onChange={setPriceMxn}
            formatValue={(val) => formatMxnCents(cents(val * 100))}
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span id="qty-label" className="text-[0.8125rem] font-medium text-[var(--ev-on-bg)]">
              Cantidad en la orden
            </span>
            <div role="group" aria-labelledby="qty-label" className="inline-flex items-center gap-2">
              <button
                type="button"
                aria-label="Disminuir cantidad"
                onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                disabled={quantity <= 1}
                className="inline-flex size-11 items-center justify-center rounded-full border border-[var(--ev-outline)] bg-[var(--ev-surface)] text-lg font-semibold text-[var(--ev-on-bg)] disabled:opacity-40"
              >
                −
              </button>
              <output
                aria-live="polite"
                className="ev-tabular inline-flex min-w-10 justify-center text-base font-bold text-[var(--ev-on-bg)]"
              >
                {quantity}
              </output>
              <button
                type="button"
                aria-label="Aumentar cantidad"
                onClick={() => setQuantity((q) => Math.min(8, q + 1))}
                disabled={quantity >= 8}
                className="inline-flex size-11 items-center justify-center rounded-full border border-[var(--ev-outline)] bg-[var(--ev-surface)] text-lg font-semibold text-[var(--ev-on-bg)] disabled:opacity-40"
              >
                +
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <span className="block text-[0.8125rem] font-medium text-[var(--ev-on-bg)]">
              Método de pago del asistente
            </span>
            <ChoiceGroup<SimPaymentMethod>
              label="Método de pago del asistente"
              value={method}
              onChange={setMethod}
              options={[
                { value: "spei", label: "SPEI", badge: "$7 fijo" },
                { value: "card", label: "Tarjeta / Apple Pay", badge: "3.6% + $3" },
                { value: "mp_wallet", label: "Mercado Pago", badge: "3.49% + $4" },
                { value: "oxxo", label: "OXXO", badge: "$12 fijo" },
              ]}
            />
          </div>

          <div className="space-y-2">
            <span className="block text-[0.8125rem] font-medium text-[var(--ev-on-bg)]">
              ¿Quién cubre las comisiones?
            </span>
            <ChoiceGroup<FeeBearer>
              label="Quién cubre las comisiones"
              value={feeBearer}
              onChange={setFeeBearer}
              options={[
                { value: "buyer", label: "Comprador (100%)" },
                { value: "split", label: "Dividido (50/50)" },
                { value: "organizer", label: "Organizador (100%)" },
              ]}
            />
          </div>
        </Surface>

        {/* Recibo en tiempo real */}
        <Surface elevation="low" className="flex min-w-0 flex-col justify-between gap-5 p-4 sm:p-6">
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-semibold text-[var(--ev-on-bg)]">Desglose exacto MXN</h2>
              {computation.ok && computation.breakdown.speiSavingsCents > 0n ? (
                <Chip tone="success">
                  Ahorro SPEI: {formatMxnCents(computation.breakdown.speiSavingsCents)}
                </Chip>
              ) : null}
            </div>

            {computation.ok ? (() => {
              const b = computation.breakdown;
              const totalVatCents = addCents(b.platformVatCents, b.gatewayVatCents);
              const totalFeesWithVatCents = addCents(
                addCents(b.platformFeeCents, b.gatewayFeeCents),
                totalVatCents,
              );
              const buyerFeesPaidCents = b.buyerTotalCents - b.ticketSubtotalCents;
              const organizerAbsorbedCents = totalFeesWithVatCents - buyerFeesPaidCents;

              return (
                <FeeBreakdown
                  items={[
                    {
                      id: "nominal",
                      label: `${quantity}× ${kind === "table" ? "Mesa VIP" : "Boleto General"}`,
                      amount: formatMxnCents(b.ticketSubtotalCents),
                    },
                    {
                      id: "platform-fee",
                      label:
                        kind === "table"
                          ? "Servicio eventos.now (3% + $5/u)"
                          : "Servicio eventos.now (5% + $5/u)",
                      amount: formatMxnCents(b.platformFeeCents),
                      tooltip:
                        "Comisión tecnológica facturable (CFDI 4.0) que cubre infraestructura edge, antifraude y QR Ed25519.",
                    },
                    {
                      id: "gateway-fee",
                      label:
                        method === "spei"
                          ? "Procesamiento SPEI (tarifa fija)"
                          : method === "card"
                            ? "Procesamiento Stripe (3.6% + $3)"
                            : method === "mp_wallet"
                              ? "Procesamiento Mercado Pago"
                              : "Procesamiento OXXO",
                      amount: formatMxnCents(b.gatewayFeeCents),
                      tone: method === "spei" ? "discount" : "default",
                    },
                    {
                      id: "vat",
                      label: "IVA 16% (sobre comisiones)",
                      amount: formatMxnCents(totalVatCents),
                      tone: "muted",
                      tooltip: "Calculado al 16% únicamente sobre las comisiones de servicio y procesamiento.",
                    },
                    ...(organizerAbsorbedCents > 0n
                      ? [
                          {
                            id: "organizer-absorbed",
                            label:
                              feeBearer === "organizer"
                                ? "Absorbido por organizador (100%)"
                                : "Absorbido por organizador (50%)",
                            amount: `-${formatMxnCents(cents(organizerAbsorbedCents))}`,
                            tone: "discount" as const,
                          },
                        ]
                      : []),
                  ]}
                  totalLabel="Total que paga el asistente"
                  totalAmount={formatMxnCents(b.buyerTotalCents)}
                  footnote={`Comisión tecnológica facturable (application_fee): ${formatMxnCents(b.applicationFeeCents)}.`}
                />
              );
            })() : (
              <div
                role="alert"
                className="rounded-[var(--ev-radius-md)] border border-[var(--ev-danger-bd)] bg-[var(--ev-danger-bg)] p-4 text-sm text-[var(--ev-on-bg)]"
              >
                {computation.error}
              </div>
            )}
          </div>

          {computation.ok ? (
            <div className="rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] p-4">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-sm font-medium text-[var(--ev-secondary)]">
                  Neto directo al organizador
                </span>
                <span className="ev-tabular text-xl font-bold text-[var(--ev-success)]">
                  {formatMxnCents(computation.breakdown.organizerNetCents)}
                </span>
              </div>
              <p className="mt-1 mb-0 text-xs text-[var(--ev-muted)]">
                Liquidado directamente en la cuenta Stripe Connect / Mercado Pago del organizador.
              </p>
            </div>
          ) : null}
        </Surface>
      </section>

      {/* Tabla semántica oficial de benchmarks MX (PRD §7.2) */}
      <section id="benchmarks" aria-labelledby="benchmarks-heading" className="min-w-0 space-y-4">
        <h2 id="benchmarks-heading" className="text-xl font-semibold text-[var(--ev-on-bg)]">
          Comparativa transparente en México (Comprador absorbe comisiones)
        </h2>

        <div
          tabIndex={0}
          role="region"
          aria-label="Comparativa transparente de tarifas en México"
          className="max-w-full overflow-x-auto rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-ring)]"
        >
          <table className="w-full border-collapse text-left text-sm">
            <caption className="ev-sr-only">
              Desglose oficial de tarifas de eventos.now en pesos mexicanos con IVA del 16 por ciento
            </caption>
            <thead>
              <tr className="border-b border-[var(--ev-outline-variant)] text-xs text-[var(--ev-muted)] uppercase">
                <th scope="col" className="px-4 py-3 font-semibold">Escenario</th>
                <th scope="col" className="px-4 py-3 font-semibold">Método</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Servicio</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Pasarela</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">IVA 16%</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--ev-outline-variant)]">
              {benchmarkRows.map((row) => (
                <tr key={row.id}>
                  <th scope="row" className="px-4 py-3 font-medium text-[var(--ev-on-bg)]">
                    {row.label}
                  </th>
                  <td className="px-4 py-3 text-[var(--ev-secondary)]">{row.methodLabel}</td>
                  <td className="ev-tabular px-4 py-3 text-right text-[var(--ev-secondary)]">
                    {formatMxnCents(row.res.platformFeeCents)}
                  </td>
                  <td className="ev-tabular px-4 py-3 text-right text-[var(--ev-secondary)]">
                    {formatMxnCents(row.res.gatewayFeeCents)}
                  </td>
                  <td className="ev-tabular px-4 py-3 text-right text-[var(--ev-muted)]">
                    {formatMxnCents(row.totalVat)}
                  </td>
                  <td className="ev-tabular px-4 py-3 text-right font-semibold text-[var(--ev-on-bg)]">
                    {formatMxnCents(row.res.buyerTotalCents)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* FAQ nativo <details> (sin encabezados dentro de <summary>) */}
      <section id="profeco-faq" aria-labelledby="fees-faq-heading" className="space-y-4">
        <h2 id="fees-faq-heading" className="text-xl font-semibold text-[var(--ev-on-bg)]">
          Preguntas frecuentes sobre cobros e IVA
        </h2>

        <div className="space-y-2.5">
          <Details
            groupName="fees-faq"
            defaultOpen
            summary="¿Por qué se muestra el desglose completo antes de pagar?"
          >
            Cumplimos estrictamente con las normas de transparencia de PROFECO en México: jamás
            escondemos cargos por servicio ni impuestos hasta el último paso. El comprador ve el
            desglose exacto desde el carrito y puede cambiar a SPEI con 1 toque para reducir el
            total.
          </Details>

          <Details
            groupName="fees-faq"
            summary="¿Cómo funciona el cobro directo no custodio para organizadores?"
          >
            El pago de cada boleto fluye directamente hacia tu cuenta conectada de Stripe Connect
            (Direct Charges) o Mercado Pago Split. eventos.now únicamente recibe su comisión
            tecnológica (más IVA 16 %) y emite tu CFDI 4.0 mensual por ese concepto.
          </Details>

          <Details
            groupName="fees-faq"
            summary="¿Cuánto cuestan los eventos gratuitos y las cortesías?"
          >
            Los eventos con entrada libre y las cortesías emitidas desde Promoter Studio tienen costo
            de $0.00 MXN: cero comisiones, cero IVA y firma criptográfica Ed25519 incluida.
          </Details>
        </div>
      </section>
    </div>
  );
}
