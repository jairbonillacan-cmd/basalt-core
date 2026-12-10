# ADR-009: Orquestación Asíncrona, Mensajería, Wallets Nativos y Atribución Server-Side (CAPI)

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Growth & Platform Lead (`eventos.now`)
- **Relacionado:** [PRD RF-06, RF-07, RF-11, RF-13](../prd/PRD-eventos-now.md) · [ADR-001](./ADR-001-core-stack-cloudflare-native.md) · [ADR-005](./ADR-005-non-custodial-multi-gateway-payments.md)

---

## 1. Contexto y Problema

Cuando un comprador completa un pago o termina un festival, ocurren múltiples efectos secundarios críticos que **jamás** deben ejecutarse bloqueando el webhook HTTP ni perderse por un fallo transitorio de red:
1. Emisión criptográfica de boletos `Ed25519` y ratificación ACID en PostgreSQL.
2. Generación y entrega de pases **Apple Wallet (`.pkpass`)** y **Google Wallet (`EventTicketObject`)**.
3. Envío de confirmaciones transaccionales por **Email** y **WhatsApp Cloud API**.
4. Envío server-side deduplicado a **Meta Conversions API (CAPI)** y **TikTok Events API** (resolviendo el fallo real de `fbevents.js` observado en Brave sobre `shows.link`).
5. Procesos de larga duración: cierre y **auto-refund Cashless a las 48h** post-evento, exportación de reportes de `100,000` filas y notificaciones de Waitlist.

## 2. Opciones Consideradas

| Subsistema | Opción Elegida | Alternativas Descartadas |
| :--- | :--- | :--- |
| **Orquestación Durable** | **Cloudflare Workflows** (para sagas multi-paso y sleeps largos) + **Cloudflare Queues** (para buffering de alta tasa y desacople de escrituras) | (a) Temporal.io externo (infraestructura y costo operativo extra); (b) Solo Queues sin Workflows (difícil coordinar sleeps de 48h y estados multi-paso con reintentos parciales). |
| **Cargas >128 MB RAM** | **Cloudflare Containers** (`scale-to-zero` a `10ms`, hasta `4 vCPU / 12 GiB`) | (a) AWS Lambda / Fargate externo (doble nube y credenciales); (b) Intentar generar Excels/PDFs masivos en Worker de 128 MB (crashes OOM). |
| **Email Transaccional vs Marketing** | **Cloudflare Email Service** (`send_email` binding: `3k/mes` incl., luego **`$0.35 / 1,000`**) para transaccional primario + **Resend** como fallback transaccional y canal de campañas marketing B2B | (a) Solo Resend (`$0.90/1k` a escala — ~61% más caro en transaccionales masivos); (b) Solo Cloudflare Email Service para todo (prohibido explícitamente por Cloudflare para envíos bulk/marketing y cuota diaria conservadora inicial en cuentas nuevas). |
| **Mensajería WhatsApp** | **Meta WhatsApp Business Cloud API Directa** (`$0.0085 USD` utilitario MX, cero markup BSP) | (a) Twilio / MessageBird / BSP intermediario (cobran `$0.005+` de markup extra por mensaje sobre la tarifa de Meta). |

## 3. Decisión

### 3.1 División Clara: Queues vs Workflows vs Containers (Respetando Límites 2026)
Con los límites verificados de abril de 2026 (`50,000` instancias concurrentes de Workflows, `300/s` por cuenta, `100/s` por workflow, `2M` en cola):

1. **Cloudflare Queues (`queues` con Dead Letter Queues obligatorias):**
   - `payment-webhooks-queue`: amortigua ráfagas de webhooks Stripe/MP en drops masivos para disparar `OrderFulfillmentWorkflow` respetando el techo de `100/s/workflow` sin perder un solo pago.
   - `cashless-ledger-queue`: persiste en lote (*batch insert*) asientos contables desde `CashlessEventDO` hacia `cashless_ledger_entries` en PostgreSQL.
   - `search-index-queue`: sincroniza altas/cambios/sold-outs hacia Meilisearch y purga `Cache-Tag` en Workers Cache.
   - `waitlist-notify-queue`: notifica lotes FIFO de usuarios en waitlist cuando un `InventoryCoordinatorDO` libera holds expirados.

2. **Cloudflare Workflows (`apps/workflows-worker`):**
   - **`OrderFulfillmentWorkflow` (1 instancia por orden pagada, `id = "fulfill:" + orderId`):**
     - `step.do("commit-order-and-issue-tickets")`: transacción ACID en `HYPERDRIVE_WRITE`, ratifica `held → sold`, genera `tickets` firmados `Ed25519` (idempotente).
     - `step.do("generate-wallet-passes")`: genera/guarda `.pkpass` en R2 y registra `EventTicketObject` en Google Wallet (`P1`).
     - `step.do("deliver-comms")`: dispara Email transaccional (`MailAdapter`) + WhatsApp Utility opt-in.
     - `step.do("dispatch-capi")`: envía `Purchase` a Meta CAPI + TikTok Events API usando el mismo `analytics_event_id` que el navegador y PII hasheada SHA-256 (`em`, `ph`, `external_id`, `fbc`, `fbp`).
     - `step.do("invalidate-edge-and-search")`: encola actualización de disponibilidad en Meilisearch y purga `Cache-Tag: event:{id}`.
   - **`RefundAndRevokeWorkflow`:** Dispara reembolso en Stripe/MP, revoca `qr_nonce` en Postgres y en `InventoryCoordinatorDO`, envía push APNs/Google Wallet invalidando pases y actualiza `audit_logs`.
   - **`CashlessCloseoutWorkflow` (`P2`):** Al publicar un evento cashless, ejecuta `step.sleepUntil(event.ends_at + 48h)` (`$0` CPU en espera), calcula remanentes auditables desde `cashless_ledger_entries`, ejecuta reembolsos idempotentes y cierra el ledger del evento a `$0`.

3. **Cloudflare Containers (`ExportContainer`):**
   - Instancia *scale-to-zero* invocada desde Promoter Studio únicamente para exportaciones pesadas (`>10,000` filas CSV/XLSX de asistentes o conciliación fiscal masiva, generación de paquetes PDF de boletos impresos para taquilla). Al terminar sube el archivo a R2 y envía un enlace presignado de 15 min al organizador.

### 3.2 Estrategia Dual de Email (`MailAdapter`)
- **Primario Transaccional (`Cloudflare Email Service`):** Binding nativo `"send_email": [{ "name": "EMAIL" }]` sin API keys, dominio `eventos.now` configurado con SPF/DKIM/DMARC estrictos, siempre enviando versiones `html` y `text` (`25 MiB` máx., ideal para adjuntar `.pkpass`).
- **Fallback Transaccional + Canal Marketing (`Resend`):**
  - Si Cloudflare Email Service devuelve `E_DAILY_LIMIT_EXCEEDED` / `429` durante un pico inicial mientras escala la cuota diaria de la cuenta, `MailAdapter` conmuta automáticamente a **Resend** para que ningún comprador quede sin su boleto.
  - Todas las campañas de CRM/preventas enviadas por organizadores usan exclusivamente un subdominio separado (`mail.promos.eventos.now`) sobre Resend/canal marketing, aislando 100% la reputación IP/dominio del correo transaccional crítico (`tickets@eventos.now`).

### 3.3 Wallets Nativos (`P1`) y Atribución CAPI (`P1`)
- **Apple Wallet (`.pkpass`):** Archivo ZIP firmado con PKCS#7 (certificado Pass Type ID en Secrets Store) generado en Worker (`fflate` + `node-forge`/WebCrypto PKCS7 o Container ligero si se requiere OpenSSL), más servicio web PassKit mínimo (`/v1/passes/...`) + push silencioso vía **APNs** ante cambios de horario/cancelación/revocación.
- **Google Wallet:** Emisión de JWT firmado RS256 para enlace *"Save to Google Wallet"* (`EventTicketClass` por evento + `EventTicketObject` por boleto) con actualizaciones vía REST API.
- **Deduplicación CAPI:** Cada orden nace en el navegador con `analytics_event_id = crypto.randomUUID()`, enviado tanto a `fbq('track', 'Purchase', ..., { eventID })` como guardado en `orders.analytics_event_id` para que `OrderFulfillmentWorkflow` dispare el mismo `event_id` a Graph API `/{pixel_id}/events`.

## 4. Consecuencias y Guardrails

- **Positivas:** Resiliencia total ante fallos de proveedores externos (reintentos exponenciales por paso sin re-ejecutar pasos previos); ahorro ~61% en correo transaccional a escala; recuperación del `15–35%` de atribuciones perdidas en Meta/TikTok Ads; cero límites de RAM en exportaciones masivas.
- **Negativas:** Cada `step.do` de Cloudflare Workflows puede re-ejecutarse si falla justo tras completar una llamada externa.
- **Guardrails Obligatorios (`Rules of Workflows`):**
  1. **Todo `step.do` debe ser estrictamente idempotente:** usar `idempotency_key` en pasarelas, `ON CONFLICT DO NOTHING` en Postgres, y verificación de `sent_at` antes de reenviar emails/WhatsApp.
  2. Mantener nombres de pasos y ramas condicionales deterministas; jamás persistir blobs grandes dentro del retorno de un `step.do` (guardar en R2 y retornar solo la `r2Key`).
  3. Configurar Dead Letter Queue (`DLQ`) en cada Queue con alerta automática en Slack/PagerDuty si `dlq_depth > 0`.
