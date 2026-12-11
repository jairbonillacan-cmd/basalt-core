import { Breadcrumb, Chip, Surface } from "@eventos/ui";
import { Link, createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [
      { title: "Términos de uso | eventos.now" },
      {
        name: "description",
        content:
          "Condiciones de uso de la plataforma eventos.now, modelo no custodio de cobro directo al organizador, transparencia de precios PROFECO y políticas de cancelación y reembolso.",
      },
    ],
    links: [{ rel: "canonical", href: "https://eventos.now/terms" }],
  }),
  component: TermsOfUsePage,
});

function TermsOfUsePage() {
  return (
    <article className="mx-auto max-w-3xl space-y-8 py-4 sm:py-6">
      <Breadcrumb
        items={[
          { label: "Cartelera", href: "/" },
          { label: "Términos de uso" },
        ]}
      />

      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone="live" liveDot>
            Transparencia PROFECO
          </Chip>
          <Chip tone="neutral">Boletera no custodia</Chip>
        </div>
        <h1
          className="m-0 text-3xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-4xl"
          style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
        >
          Términos de uso
        </h1>
        <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
          Última actualización: diciembre 2026 · Aplicable a compradores y organizadores en México.
        </p>
      </header>

      <Surface elevation="low" className="space-y-6 p-5 sm:p-7">
        <section aria-labelledby="terms-noncustodial" className="space-y-2">
          <h2 id="terms-noncustodial" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            1. Modelo tecnológico no custodio
          </h2>
          <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
            eventos.now provee la infraestructura tecnológica de venta, emisión de boletos QR y
            control de acceso. El valor nominal de cada boleto se liquida directamente en la cuenta
            Stripe Connect o Mercado Pago del organizador verificado del evento, quien es
            responsable de la realización del espectáculo y de los reembolsos por cancelación.
          </p>
        </section>

        <section aria-labelledby="terms-pricing" className="space-y-2">
          <h2 id="terms-pricing" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            2. Transparencia total de precios e IVA 16 %
          </h2>
          <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
            Antes de confirmar cualquier pago mostramos el desglose íntegro en pesos mexicanos
            (MXN): precio nominal del boleto, cargo por servicio tecnológico, costo de pasarela
            elegida e IVA del 16 % exclusivamente sobre las comisiones. Puedes simular cualquier
            escenario en nuestra{" "}
            <Link
              to="/fees"
              className="font-medium text-[var(--ev-on-bg)] underline underline-offset-4"
            >
              calculadora pública de tarifas
            </Link>
            .
          </p>
        </section>

        <section aria-labelledby="terms-refunds" className="space-y-2">
          <h2 id="terms-refunds" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            3. Cancelaciones, reembolsos y revocación de accesos
          </h2>
          <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
            En caso de cancelación oficial del evento o reembolso aprobado, el organizador
            reintegrará el monto correspondiente conforme a las disposiciones de PROFECO (plazo
            máximo de 30 días naturales) y los códigos QR asociados quedarán revocados de inmediato
            para evitar accesos duplicados.
          </p>
        </section>

        <section aria-labelledby="terms-resale" className="space-y-2">
          <h2 id="terms-resale" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            4. Transferencia y reventa oficial a precio tope
          </h2>
          <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
            Cuando el organizador habilite la transferencia o reventa oficial desde tu billetera{" "}
            <Link
              to="/tickets"
              className="font-medium text-[var(--ev-on-bg)] underline underline-offset-4"
            >
              /tickets
            </Link>
            , el código QR original se invalida al instante y se emite un acceso nuevo para el
            destinatario, respetando siempre el tope de precio nominal original (cero sobreprecio).
          </p>
        </section>
      </Surface>

      <div className="flex flex-wrap items-center gap-4 text-sm">
        <Link
          to="/privacy"
          className="font-medium text-[var(--ev-on-bg)] underline underline-offset-4"
        >
          Leer Aviso de Privacidad (LFPDPPP) →
        </Link>
        <Link
          to="/login"
          className="font-medium text-[var(--ev-secondary)] underline-offset-4 hover:underline"
        >
          Volver a iniciar sesión
        </Link>
      </div>
    </article>
  );
}
