# ADR-005: Pagos No Custodios Multi-Pasarela y Motor Financiero Determinista en Centavos

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Finanzas / Legal (`eventos.now`)
- **Relacionado:** [PRD RF-05, Sec. 7–8](../prd/PRD-eventos-now.md) · [ADR-001](./ADR-001-core-stack-cloudflare-native.md) · [ADR-009](./ADR-009-async-workflows-messaging-and-capi.md) · [Seguridad y Compliance](../architecture/security-and-compliance.md)

---

## 1. Contexto y Problema

El mayor diferenciador comercial validado por `shows.link` es la **liquidez inmediata no custodia ("Vendes hoy, cobras hoy")**. Sin embargo, `shows.link` sufre tres limitaciones críticas observadas en Etapas 1 y 2:
1. Dependencia exclusiva de Mercado Pago México (sin Apple Pay, Google Pay, SPEI de tarifa fija ni tarjetas globales vía Stripe).
2. Opacidad en el cálculo de tarifas e IVA (`$94.98` en `$900` vs `$104.40` en `$1,000` sin fórmula visible), generando desconfianza y riesgo PROFECO.
3. Riesgo de fraude B2B ("eventos fantasma") si se automatiza el onboarding sin controles progresivos, y exposición fiscal SAT (Art. 113-A LISR / 18-J LIVA) si la plataforma toca o custodia fondos del boleto.

## 2. Opciones Consideradas

| Opción | Pros | Contras |
| :--- | :--- | :--- |
| **Opción 1: Multi-Pasarela No Custodia (`Stripe Connect Direct Charges` + `Mercado Pago Split`) detrás de `PaymentGatewayAdapter`** | Combina lo mejor de ambos mundos en México: **Apple Pay / Google Pay / Tarjetas Globales / SPEI `$7 MXN`** (Stripe) + **Saldo MP / MSI / OXXO** (Mercado Pago); fondos fluyen directo al organizador; `eventos.now` solo recibe `application_fee_amount` / `marketplace_fee`. | Requiere mantener dos adaptadores de pasarela y dos flujos OAuth/onboarding en Promoter Studio. |
| **Opción 2: Solo Mercado Pago Split** | Familiaridad en México y manejo nativo de retenciones MP. | Sin Apple Pay ni Google Pay 1-Tap; peor conversión en turistas (Tulum/Cancún/CDMX) y iOS; sin ventaja SPEI fija en mesas VIP. |
| **Opción 3: Modelo Custodio (Merchant of Record único + payout manual)** | UX uniforme y control total sobre reembolsos. | Destruye el diferenciador "Vendes hoy, cobras hoy"; obliga a retener ISR/IVA (Art. 113-A), timbrar CFDIs de retenciones y asumir el 100% del riesgo de contracargos. |

## 3. Decisión

### 3.1 Arquitectura Multi-Pasarela No Custodia (`PaymentGatewayAdapter`)
Implementamos una interfaz única `PaymentGatewayAdapter` en `apps/api-core` con dos implementaciones de producción desde Fase 1:

1. **`StripeConnectAdapter` (Primario para Tarjetas, Apple Pay, Google Pay y SPEI):**
   - SDK oficial `stripe` configurado obligatoriamente con **`Stripe.createFetchHttpClient()`** y **`Stripe.createSubtleCryptoProvider()`** para ejecución nativa 100% compatible con Cloudflare Workers (`workerd`).
   - Modo de cargo: **Direct Charges** en la cuenta conectada del organizador (`stripeAccount: org.stripeAccountId`) con `application_fee_amount` calculado exactamente en centavos (comisión `eventos.now` + IVA `16%` sobre comisión tecnológica). Así el organizador es el comercio directo frente al tarjetahabiente y absorbe sus propias disputas.
   - **SPEI en Stripe MX:** Habilitado destacadamente para boletos `>= $800 MXN` y Mesas VIP (`>= $1,500 MXN`), reduciendo el costo de procesamiento de `3.6% + $3` a `~$7.00 MXN + IVA`, con referencia CLABE única generada por orden y expiración controlada (`15 min` en drops / `60 min` normal).
2. **`MercadoPagoSplitAdapter` (Primario para Usuarios MP, MSI y OXXO):**
   - Conexión OAuth 2.0 por organización (refresh tokens cifrados con AES-GCM en `payment_accounts.oauth_tokens_enc`).
   - Cliente ligero tipado sobre `fetch()` nativo contra `https://api.mercadopago.com` (evita cualquier dependencia Node pesada en Workers), enviando `marketplace_fee` en centavos/decimales formateados de forma determinista y `external_reference = order.id`.
   - Validación criptográfica obligatoria de `x-signature` + `x-request-id` mediante `crypto.subtle` HMAC-SHA256 en el Edge antes de procesar cualquier notificación.

### 3.2 Motor Financiero Determinista en Centavos (`packages/ticketing-domain`)
- **Cero punto flotante:** Toda entrada y salida monetaria es `Cents` (`bigint` en operaciones internas, `BIGINT` en PostgreSQL, entero seguro en JSON).
- **Redondeo auditable:** Redondeo entero *half-up* determinista (`roundBps(amountCents, bps)`).
- **Fórmula transparente y desglose obligatorio (Cumplimiento PROFECO):**
  - `ticket_subtotal_cents`: suma de `qty * unit_price_cents` por ítem.
  - `discount_cents`: descuento por código promo (nunca mayor que `ticket_subtotal_cents`).
  - `net_ticket_cents = ticket_subtotal_cents - discount_cents`.
  - `platform_base_fee_cents`: por línea según tipo (`500 bps + 500c` en general/seated; `300 bps + 500c` en table; `0` en gratis/cortesía).
  - `platform_vat_cents = roundBps(platform_base_fee_cents, 1600)` (`16%` IVA México).
  - `gateway_fee_cents` + `gateway_vat_cents`: estimado determinista por método seleccionado (`card`/`apple_pay`/`spei`/`mp`/`oxxo`), recalculado al vuelo cuando el usuario cambia de método en checkout (ej. al elegir SPEI el total baja inmediatamente).
  - Modos `fee_bearer`:
    - `buyer`: comprador paga `net_ticket + platform_fee + platform_vat + gateway_fee + gateway_vat`; organizador recibe `net_ticket_cents` íntegros (con opción de *gross-up* exacto para cubrir el % de pasarela sobre las comisiones si aplica).
    - `organizer`: comprador paga exactamente `net_ticket_cents`; las comisiones e IVA se descuentan del neto del organizador.
    - `split`: división configurable por porcentaje en `bps`.

### 3.3 Idempotencia, Reembolsos y Contracargos
- **Idempotencia de creación:** `idempotencyKey = "order:" + orderId + ":attempt:" + attemptNo` enviado a Stripe (`Idempotency-Key`) y Mercado Pago (`X-Idempotency-Key`).
- **Idempotencia de webhooks:** Tabla `webhook_events (provider, external_event_id)` con `UNIQUE` en PostgreSQL + verificación HMAC en Edge antes de encolar/disparar `OrderFulfillmentWorkflow`.
- **Contracargos automatizados:** El webhook `charge.dispute.created` / `chargeback` revoca instantáneamente todos los `tickets` de la orden (`status = 'revoked'`), congela el `cashless_wallet`, actualiza alertas de riesgo del organizador y genera un dossier de evidencia (IP, User-Agent, logs de check-in en puerta si el boleto ya fue escaneado).

## 4. Consecuencias y Guardrails

- **Positivas:** Conversión móvil superior gracias a Apple Pay/Google Pay; diferenciador imbatible en mesas VIP vía SPEI (`3.62%` total); transparencia fiscal total; cero riesgo custodio directo.
- **Negativas:** Complejidad de conciliación entre dos pasarelas y dependencia de validación fiscal mexicana sobre el tratamiento exacto de `Stripe Connect Direct Charges` bajo Art. 113-A LISR.
- **Guardrails Obligatorios:**
  1. **Gate Bloqueante de Fase 0:** Dictamen escrito de despacho fiscal mexicano validando la configuración exacta de Stripe Connect Direct Charges vs Mercado Pago Split y emisión automática de CFDI 4.0 mensual al organizador por la comisión tecnológica de `eventos.now`.
  2. **Test Suite Financiera:** `100%` de cobertura de ramas + `10,000` iteraciones de *property-based testing* (`fast-check`) verificando que `buyer_total === organizer_net + platform_total + gateway_total` al centavo en todos los modos, monedas (`MXN`, `USD`) y carritos mixtos.
  3. **Evolución a Rust/WASM (`Opción C`):** Porque `packages/ticketing-domain/src/pricing.ts` es puro sin I/O, podrá compilarse a Rust/WASM en Fase 3 manteniendo exactamente la misma firma TypeScript.
