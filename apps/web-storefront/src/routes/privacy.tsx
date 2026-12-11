import { Breadcrumb, Chip, Surface } from "@eventos/ui";
import { Link, createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "Aviso de Privacidad (LFPDPPP) | eventos.now" },
      {
        name: "description",
        content:
          "Aviso de Privacidad Integral conforme a la Ley Federal de Protección de Datos Personales en Posesión de los Particulares (LFPDPPP) y ejercicio de derechos ARCO en eventos.now.",
      },
    ],
    links: [{ rel: "canonical", href: "https://eventos.now/privacy" }],
  }),
  component: PrivacyPolicyPage,
});

function PrivacyPolicyPage() {
  return (
    <article className="mx-auto max-w-3xl space-y-8 py-4 sm:py-6">
      <Breadcrumb
        items={[
          { label: "Cartelera", href: "/" },
          { label: "Aviso de Privacidad" },
        ]}
      />

      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone="live" liveDot>
            LFPDPPP · México
          </Chip>
          <Chip tone="neutral">Derechos ARCO</Chip>
        </div>
        <h1
          className="m-0 text-3xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-4xl"
          style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
        >
          Aviso de Privacidad Integral
        </h1>
        <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
          Última actualización: diciembre 2026 · Cumplimiento con la Ley Federal de Protección de
          Datos Personales en Posesión de los Particulares (LFPDPPP).
        </p>
      </header>

      <Surface elevation="low" className="space-y-6 p-5 sm:p-7">
        <section aria-labelledby="privacy-scope" className="space-y-2">
          <h2 id="privacy-scope" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            1. Datos personales recabados y finalidades
          </h2>
          <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
            Recabamos únicamente los datos indispensables para emitir tus boletos digitales,
            validar tu acceso en puerta y enviarte comprobantes de compra: nombre del titular,
            correo electrónico y, cuando solicites entrega o alertas opcionales, número de teléfono.
            Jamás almacenamos números completos de tarjeta; los pagos son procesados directamente
            por Stripe Connect o Mercado Pago.
          </p>
        </section>

        <section aria-labelledby="privacy-marketing" className="space-y-2">
          <h2 id="privacy-marketing" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            2. Comunicaciones promocionales (opt-in explícito)
          </h2>
          <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
            Solo recibirás avisos promocionales de un organizador si otorgas tu consentimiento
            expreso por canal (correo electrónico o WhatsApp). Puedes revocar este permiso en
            cualquier momento con efecto inmediato desde el enlace de baja incluido en cada mensaje
            o en nuestra página de{" "}
            <Link
              to="/unsubscribe"
              className="font-medium text-[var(--ev-on-bg)] underline underline-offset-4"
            >
              cancelación de suscripción ARCO
            </Link>
            .
          </p>
        </section>

        <section aria-labelledby="privacy-arco" className="space-y-2">
          <h2 id="privacy-arco" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            3. Ejercicio de Derechos ARCO
          </h2>
          <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
            Tienes derecho a Acceder, Rectificar, Cancelar u Oponerte al tratamiento de tus datos
            personales (Derechos ARCO). Para ejercerlos, escribe a{" "}
            <a
              href="mailto:privacidad@eventos.now"
              className="font-medium text-[var(--ev-on-bg)] underline underline-offset-4"
            >
              privacidad@eventos.now
            </a>{" "}
            indicando el correo asociado a tus compras. Atenderemos tu solicitud dentro de los
            plazos establecidos por la LFPDPPP.
          </p>
        </section>

        <section aria-labelledby="privacy-security" className="space-y-2">
          <h2 id="privacy-security" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            4. Conservación y medidas de seguridad
          </h2>
          <p className="m-0 text-sm leading-relaxed text-[var(--ev-secondary)]">
            Tus accesos utilizan firmas criptográficas verificables y sesiones seguras con cookies
            protegidas. Las bitácoras operativas en Promoter Studio nunca exponen correos completos
            ni credenciales de pago.
          </p>
        </section>
      </Surface>

      <div className="flex flex-wrap items-center gap-4 text-sm">
        <Link
          to="/terms"
          className="font-medium text-[var(--ev-on-bg)] underline underline-offset-4"
        >
          Consultar Términos de uso →
        </Link>
        <Link
          to="/fees"
          className="font-medium text-[var(--ev-secondary)] underline-offset-4 hover:underline"
        >
          Ver tarifas transparentes
        </Link>
      </div>
    </article>
  );
}
