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
import { ChoiceGroup, Details, FeeBreakdown, Slider, SlotText, Surface, Tabs } from "@eventos/ui";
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
      { title: "Tarifas | eventos.now" },
      {
        name: "description",
        content: "Calcula cargos en MXN, IVA 16% y cuánto recibes por cada boleto.",
      },
      { property: "og:type", content: "website" },
      { property: "og:title", content: "Tarifas | eventos.now" },
      {
        property: "og:description",
        content: "Calcula cargos en MXN, IVA 16% y cuánto recibes por cada boleto.",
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
  const [benchmarkScope, setBenchmarkScope] = useState<"all" | "spei" | "card">("all");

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

  const filteredBenchmarkRows = useMemo(
    () =>
      benchmarkScope === "all"
        ? benchmarkRows
        : benchmarkRows.filter((row) => row.method === benchmarkScope),
    [benchmarkRows, benchmarkScope],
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
      {/* Encabezado limpio */}
      <header className="space-y-2">
        <h1
          className="m-0 text-3xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-4xl"
          style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
        >
          Tarifas
        </h1>

        <p className="m-0 max-w-xl text-sm leading-relaxed text-[var(--ev-secondary)] sm:text-base">
          Calcula el total en MXN y cuánto recibes por cada boleto.
        </p>
      </header>

      {/* Simulador interactivo */}
      <section aria-labelledby="simulador-heading" className="grid min-w-0 gap-6 lg:grid-cols-[1.1fr_0.9fr]">
        <Surface elevation="low" className="min-w-0 space-y-6 p-4 sm:p-6">
          <h2 id="simulador-heading" className="m-0 text-base font-semibold text-[var(--ev-on-bg)]">
            Simulador
          </h2>

          <div className="space-y-2">
            <span className="block text-[0.8125rem] font-medium text-[var(--ev-on-bg)]">
              Tipo de entrada
            </span>
            <ChoiceGroup<SimItemKind>
              label="Tipo de entrada"
              tone="mono"
              value={kind}
              onChange={handleKindChange}
              options={[
                { value: "general", label: "Boleto General", badge: "5% + $5" },
                { value: "table", label: "Mesa VIP", badge: "3% + $5" },
              ]}
            />
          </div>

          <Slider
            label={kind === "table" ? "Precio de la mesa (MXN)" : "Precio del boleto (MXN)"}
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
              Cantidad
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
                className="inline-flex min-w-10 justify-center text-base font-bold text-[var(--ev-on-bg)]"
              >
                <SlotText text={String(quantity)} tabular durationMs={150} staggerMs={10} />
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
              Método de pago
            </span>
            <ChoiceGroup<SimPaymentMethod>
              label="Método de pago"
              tone="mono"
              value={method}
              onChange={setMethod}
              options={[
                { value: "spei", label: "SPEI", badge: "$7" },
                { value: "card", label: "Tarjeta / Apple Pay", badge: "3.6% + $3" },
                { value: "mp_wallet", label: "Mercado Pago", badge: "3.49% + $4" },
                { value: "oxxo", label: "OXXO", badge: "$12" },
              ]}
            />
          </div>

          <div className="space-y-2">
            <span className="block text-[0.8125rem] font-medium text-[var(--ev-on-bg)]">
              ¿Quién paga los cargos?
            </span>
            <ChoiceGroup<FeeBearer>
              label="Quién paga los cargos"
              tone="mono"
              value={feeBearer}
              onChange={setFeeBearer}
              options={[
                { value: "buyer", label: "Comprador" },
                { value: "split", label: "50 / 50" },
                { value: "organizer", label: "Organizador" },
              ]}
            />
          </div>
        </Surface>

        {/* Recibo en tiempo real */}
        <Surface elevation="low" className="flex min-w-0 flex-col justify-between gap-5 p-4 sm:p-6">
          <div className="space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="m-0 text-base font-semibold text-[var(--ev-on-bg)]">Desglose</h2>
              {computation.ok && computation.breakdown.speiSavingsCents > 0n ? (
                <span className="text-xs font-medium text-[var(--ev-secondary)]">
                  <SlotText
                    text={`Ahorro SPEI: ${formatMxnCents(computation.breakdown.speiSavingsCents)}`}
                    tabular
                    durationMs={170}
                    staggerMs={10}
                  />
                </span>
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
                      label: "Cargo por servicio",
                      amount: formatMxnCents(b.platformFeeCents),
                      tooltip:
                        kind === "table"
                          ? "3% + $5 por unidad."
                          : "5% + $5 por boleto.",
                    },
                    {
                      id: "gateway-fee",
                      label: "Procesamiento",
                      amount: formatMxnCents(b.gatewayFeeCents),
                      tooltip:
                        method === "spei"
                          ? "SPEI: tarifa fija de $7 MXN."
                          : method === "card"
                            ? "Tarjeta / Apple Pay: 3.6% + $3 MXN."
                            : method === "mp_wallet"
                              ? "Mercado Pago: 3.49% + $4 MXN."
                              : "OXXO: tarifa fija de $12 MXN.",
                    },
                    {
                      id: "vat",
                      label: "IVA",
                      amount: formatMxnCents(totalVatCents),
                      tone: "muted",
                      tooltip: "16% aplicado solo sobre cargos de servicio y procesamiento.",
                    },
                    ...(organizerAbsorbedCents > 0n
                      ? [
                          {
                            id: "organizer-absorbed",
                            label: "Cubierto por organizador",
                            amount: `-${formatMxnCents(cents(organizerAbsorbedCents))}`,
                            tone: "muted" as const,
                          },
                        ]
                      : []),
                  ]}
                  totalLabel="Total"
                  totalAmount={formatMxnCents(b.buyerTotalCents)}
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
                <span className="min-w-0 text-sm font-medium text-[var(--ev-secondary)]">
                  Recibe el organizador
                </span>
                <span className="shrink-0 whitespace-nowrap text-lg font-bold text-[var(--ev-on-bg)] sm:text-xl">
                  <SlotText
                    text={formatMxnCents(computation.breakdown.organizerNetCents)}
                    tabular
                    durationMs={180}
                    staggerMs={12}
                    className="flex-nowrap"
                  />
                </span>
              </div>
            </div>
          ) : null}
        </Surface>
      </section>

      {/* Ejemplos comunes — tarjetas en móvil, tabla en escritorio */}
      <section id="benchmarks" aria-labelledby="benchmarks-heading" className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="benchmarks-heading" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            Ejemplos en MXN
          </h2>
          <Tabs<"all" | "spei" | "card">
            label="Filtrar ejemplos por método"
            size="sm"
            value={benchmarkScope}
            onChange={setBenchmarkScope}
            items={[
              { value: "all", label: "Todos", testId: "fees-tab-all" },
              { value: "spei", label: "SPEI", testId: "fees-tab-spei" },
              { value: "card", label: "Tarjeta", testId: "fees-tab-card" },
            ]}
          />
        </div>

        <div className="grid grid-cols-1 gap-2.5 md:hidden">
          {filteredBenchmarkRows.map((row) => (
            <div
              key={row.id}
              className="rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3.5"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-semibold text-[var(--ev-on-bg)]">{row.label}</span>
                <span className="ev-tabular shrink-0 text-sm font-bold text-[var(--ev-on-bg)]">
                  {formatMxnCents(row.res.buyerTotalCents)}
                </span>
              </div>
              <p className="mt-0.5 mb-2 text-xs text-[var(--ev-muted)]">{row.methodLabel}</p>
              <dl className="m-0 grid grid-cols-3 gap-2 border-t border-[var(--ev-outline-variant)] pt-2 text-xs">
                <div>
                  <dt className="text-[var(--ev-muted)]">Servicio</dt>
                  <dd className="ev-tabular m-0 font-medium text-[var(--ev-secondary)]">
                    {formatMxnCents(row.res.platformFeeCents)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--ev-muted)]">Pago</dt>
                  <dd className="ev-tabular m-0 font-medium text-[var(--ev-secondary)]">
                    {formatMxnCents(row.res.gatewayFeeCents)}
                  </dd>
                </div>
                <div className="text-right">
                  <dt className="text-[var(--ev-muted)]">IVA</dt>
                  <dd className="ev-tabular m-0 font-medium text-[var(--ev-secondary)]">
                    {formatMxnCents(row.totalVat)}
                  </dd>
                </div>
              </dl>
            </div>
          ))}
        </div>

        <div
          tabIndex={0}
          role="region"
          aria-label="Ejemplos de tarifas en México"
          className="hidden max-w-full overflow-x-auto rounded-[var(--ev-radius-lg)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-ring)] md:block"
        >
          <table className="w-full border-collapse text-left text-sm">
            <caption className="ev-sr-only">
              Desglose de tarifas de eventos.now en pesos mexicanos con IVA del 16 por ciento
            </caption>
            <thead>
              <tr className="border-b border-[var(--ev-outline-variant)] text-xs text-[var(--ev-muted)]">
                <th scope="col" className="px-4 py-3 font-semibold">Escenario</th>
                <th scope="col" className="px-4 py-3 font-semibold">Método</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Servicio</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Procesamiento</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">IVA</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--ev-outline-variant)]">
              {filteredBenchmarkRows.map((row) => (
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

      {/* FAQ nativo <details> */}
      <section id="profeco-faq" aria-labelledby="fees-faq-heading" className="space-y-4">
        <h2 id="fees-faq-heading" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
          Preguntas frecuentes
        </h2>

        <div className="space-y-2.5">
          <Details
            groupName="fees-faq"
            defaultOpen
            summary="¿Cuándo veo el precio final?"
          >
            Siempre antes de pagar. Mostramos el precio del boleto, el cargo por servicio, el
            procesamiento y el IVA en el mismo resumen.
          </Details>

          <Details
            groupName="fees-faq"
            summary="¿Cómo recibe el dinero el organizador?"
          >
            Cada compra se acredita directo en la cuenta Stripe o Mercado Pago del organizador.
          </Details>

          <Details
            groupName="fees-faq"
            summary="¿Cuánto cuestan los eventos gratuitos?"
          >
            $0.00 MXN. Los eventos de entrada libre y cortesías no tienen cargos.
          </Details>
        </div>
      </section>
    </div>
  );
}
