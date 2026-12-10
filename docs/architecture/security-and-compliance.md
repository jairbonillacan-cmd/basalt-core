# Arquitectura de Seguridad, Threat Model y Compliance México — `eventos.now`

**Versión:** `1.0.0` · **Fecha:** 2026-12-09  
**Alcance:** Seguridad de aplicación, criptografía de boletos, protección en preventas, pagos no custodios, aislamiento multi-tenant y cumplimiento legal/fiscal en México.

---

## 1. Threat Model Específico de Boletería (STRIDE + Vectores Reales)

| # | Amenaza / Vector Real | Severidad | Controles Preventivos (Diseño) | Detección y Respuesta |
| :-: | :--- | :---: | :--- | :--- |
| **T1** | **Scalper Bots & Acaparamiento de Preventas** | `Crítica` | Cloudflare WAF + Rate Limit por ASN/IP + **Cloudflare Turnstile** (`siteverify` verificando `success`, `action=hold_create`, `hostname` sin `localhost`) + Waiting Room con Queue Pass HMAC + límites estrictos `max_tickets_per_order`. | Métricas en Workers Analytics Engine; bloqueo automático de rangos IP/fingerprints abusivos. |
| **T2** | **Sobreventa por Race Conditions** | `Crítica` | Serialización física single-thread en `InventoryCoordinatorDO` (SQLite síncrono sin `await`) + ratificación ACID en PostgreSQL (`CHECK (sold_count + held_count <= capacity)` + `UNIQUE INDEX uniq_active_seat_lock`). | Cron nocturno de reconciliación `orders`/`tickets` vs `ticket_releases`. |
| **T3** | **Falsificación o Clonación de Boletos QR** | `Crítica` | Firma asimétrica **`Ed25519`** por evento (llave privada cifrada AES-256-GCM en servidor, jamás enviada a celulares). Puerta valida firma en `<3ms` offline + check de estado en `expo-sqlite` + sincronización delta cada `3–5s`. Transferencias/reventas revocan `qr_nonce` anterior y empujan actualización APNs/Google Wallet. | Log de `checkin_logs` marca intentos `duplicate`/`revoked` con alerta visual/sonora roja al staff y tablero en vivo para `gate_supervisor`. |
| **T4** | **Webhooks Falsificados o Replay Attacks** | `Crítica` | Verificación HMAC-SHA256 en tiempo constante (`crypto.subtle.timingSafeEqual`) y ventana de timestamp (`<=5 min`) en Edge antes de tocar colas/BD + `UNIQUE(provider, external_event_id)` en `webhook_events` + Workflow `id="fulfill:"+orderId`. | Rechazo `401/400` inmediato con alerta si sube tasa de firmas inválidas. |
| **T5** | **Fraude B2B ("Eventos Fantasma") en Modelo No Custodio** | `Crítica` | **Trust Tiers Progresivos:** Tier 1 solo eventos gratuitos; Tier 2 requiere KYC automatizado (INE/Pasaporte + Selfie biométrica + RFC) + cuenta conectada Stripe/MP verificada + tope de ventas abiertas; Tier 3 tras `>=2` eventos reales escaneados con `<0.5%` disputas. | Copiloto/reglas antifraude vigilan velocidad anómala en cuentas Tier 2, cambios súbitos de datos bancarios o cero escaneos históricos. |
| **T6** | **Card Testing (Tarjetas Robadas)** | `Alta` | Turnstile en `checkout_submit` + **Stripe Radar** / antifraude MP + límite de intentos fallidos por IP/email/tarjeta + no permitir checkout con monto arbitrario. | Alerta automática si `failed_payments / attempts > 25%` en ventana de 5 min por evento. |
| **T7** | **Doble Gasto en Cashless QR Offline** | `Alta` | Modo **Online-First** (`CashlessEventDO` en PoP MX `<20ms`, `CHECK balance >= 0`, `UNIQUE(wallet_id, idempotency_key)`). En caída total de red, **tope estricto de contingencia** (`offline_allowance_cents` ej. `$300 MXN`, máx. `2` tx offline por QR) firmado con `device_sig`. | Reconciliación automática al reconectar barra; bandera de deuda/incidente en reporte de cierre. |
| **T8** | **IDOR / Escalación de Privilegios Multi-Organización** | `Alta` | Separación estricta `users` vs `organizations`; middleware RBAC tipado en `api-core` + **PostgreSQL RLS** (`SET LOCAL app.current_user_id`) como segunda barrera independiente + `payment_accounts` restringido a `owner`/`finance` con Passkey/2FA para cambios. | Tests automatizados de aislamiento cross-tenant en CI (`orgA` jamás puede leer/mutar recursos de `orgB`). |
| **T9** | **Abuso de OTP (SMS / WhatsApp / Email Pumping)** | `Media-Alta` | Turnstile (`action=auth_otp`) + rate limit estricto por teléfono/email (`3` códigos / `15` min) + bloqueo geográfico configurable + cooldown exponencial. | Monitoreo de tasa de OTP solicitados vs verificados (alerta si `<30%`). |
| **T10** | **Fuga de Secretos o PII en Logs** | `Alta` | Cloudflare **Secrets Store** por entorno, cifrado envelope `AES-256-GCM` para tokens OAuth/CAPI/llaves privadas `Ed25519` en Postgres, redactor automático de PII en logger JSON y escaneo `gitleaks` en CI. | Revisión automática de logs y rotación programada de llaves. |

---

## 2. Especificación Criptográfica del Boleto QR (`Ed25519` v1)

### 2.1 Formato del Payload
```text
v1.<ticket_id_b64url>.<event_short_id>.<key_ver>.<nonce_b64url>.<sig_b64url>
```
- **`v1`**: versión del esquema (permite evolución criptográfica futura sin romper boletos activos).
- **`ticket_id_b64url`**: 16 bytes del `UUIDv7` del ticket codificados en Base64URL sin padding (22 chars).
- **`event_short_id`**: primeros 8 bytes del `event.id` en Base64URL (11 chars) — permite rechazo instantáneo si el staff apunta a un boleto de otro show.
- **`key_ver`**: entero (`1`, `2`...) que identifica qué llave pública `Ed25519` del evento valida la firma.
- **`nonce_b64url`**: 8 bytes aleatorios (`crypto.getRandomValues`) únicos por emisión (11 chars). Cambia en cada transferencia o reventa.
- **`sig_b64url`**: firma `Ed25519` (64 bytes → 86 chars Base64URL) calculada sobre los bytes UTF-8 de `v1.<ticket_id_b64url>.<event_short_id>.<key_ver>.<nonce_b64url>`.
- **Longitud total:** `~136` caracteres → genera un QR versión 5–6 de baja densidad que `VisionCamera` lee en `<100ms` incluso en pantallas con brillo bajo o cristal rayado.

### 2.2 Ciclo de Vida de Llaves
1. Al crear un evento, `api-core` genera un par `Ed25519` usando `crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])`.
2. La llave privada (`PKCS#8`) se cifra con `AES-256-GCM` usando `ED25519_MASTER_KEK` (alojada en Cloudflare Secrets Store) y se guarda en `events.qr_private_key_enc`.
3. La llave pública (`SPKI` Base64) se guarda en `events.qr_public_key_b64` y se descarga en el manifiesto offline de `apps/mobile-staff`.
4. **Rotación de emergencia:** Si se sospecha compromiso, se incrementa `qr_key_version`, se genera nuevo par, y el manifiesto distribuye ambas llaves públicas (la anterior solo para boletos ya emitidos no revocados).

---

## 3. Validación Canónica de Webhooks y Turnstile

### 3.1 Turnstile Server-Side (Fail-Closed)
- Timeout de red máximo: `10s` (`AbortSignal.timeout(10_000)`).
- Ante cualquier timeout, error HTTP no-2xx o JSON malformado: **fail-closed (`403`)**.
- Validación de los 3 invariantes obligatorios:
  1. `result.success === true`
  2. `result.action === expectedAction` (evita reutilizar un token obtenido en `waitlist_join` para llamar `checkout_submit`)
  3. `ALLOWED_HOSTNAMES.has(result.hostname)` (en producción solo `eventos.now` y hostnames activos verificados en `custom_domains`, **nunca** `localhost` ni `127.0.0.1`).

### 3.2 Webhooks Financieros
- **Stripe:** `stripe.webhooks.constructEventAsync(rawBody, sigHeader, env.STRIPE_WEBHOOK_SECRET, 300, Stripe.createSubtleCryptoProvider())` — verifica timestamp `<= 5 min` y firma `v1`.
- **Mercado Pago:** Parseo estricto de `x-signature` (`ts=...,v1=...`), validación `Math.abs(now - ts) <= 300`, reconstrucción del manifest oficial `id:${dataId};request-id:${xRequestId};ts:${ts};`, cálculo `HMAC-SHA256` vía `crypto.subtle` y comparación constante `timingSafeEqual`.

---

## 4. Compliance Legal, Fiscal y Regulatorio (México)

### 4.1 SAT — Plataformas Tecnológicas (`Art. 113-A LISR` y `Art. 18-J LIVA`)
- **Principio rector:** `eventos.now` opera como **proveedor de software e intermediario tecnológico no custodio**. El dinero nominal del boleto se liquida directamente de la tarjeta/banco del asistente a la cuenta conectada de Stripe Connect (`Direct Charges`) o Mercado Pago del organizador.
- **Facturación propia de `eventos.now`:** Al cierre de cada mes (o por evento), `eventos.now` emite un **CFDI 4.0** (vía PAC mexicano como Facturama/Finkok integrado en Fase 1/2) al organizador por el monto exacto de las comisiones tecnológicas (`platform_fee_cents` + `platform_vat_cents` `16%`).
- **Gate Obligatorio de Fase 0 (Antes del primer cobro en producción):** Obtener memorando fiscal escrito de despacho contable/fiscal mexicano confirmando:
  1. Redacción exacta de Términos y Condiciones y Contrato de Intermediación con organizadores.
  2. Configuración jurídica exacta de `Stripe Connect Direct Charges` en México para no detonar obligación de retención Art. 113-A por parte de `eventos.now` (y protocolo de contingencia si en algún escenario o jurisdicción aplicara).

### 4.2 CNBV — Ley Fintech (IFPE) para Módulo Cashless QR (Fase 3)
- **Regla de arquitectura legal:** El módulo Cashless QR se construye exclusivamente como **medio de pago de circuito cerrado para un evento único** (exención de monedero cerrado de uso limitado):
  - El saldo solo puede consumirse en barras/puntos del evento `event_id` específico.
  - No permite transferencias P2P entre usuarios ni retiro en efectivo en cajeros ni uso en comercios externos.
  - Todo remanente se liquida/devuelve obligatoriamente dentro de las `48h` posteriores al fin del evento (`CashlessCloseoutWorkflow`), evitando retener pasivos flotantes de usuarios.
- **Gate Obligatorio de Fase 2→3:** Opinión legal fintech confirmando el encuadre regulatorio y la estructura de cuenta segregada o flujo directo del organizador para recargas Cashless antes de activar Fase 3.

### 4.3 PROFECO y LFPDPPP
- **Anti-Drip Pricing (PROFECO):** Prohibido ocultar cargos hasta el último paso. Desde el primer resumen de carrito se muestran: Precio del boleto, Cargo por servicio `eventos.now`, Costo de procesamiento según método (destacando ahorro SPEI) e **IVA `16%`** explícito, junto con la razón social del organizador responsable de cancelaciones y reembolsos (`<= 30` días naturales).
- **Privacidad (LFPDPPP):**
  - Aviso de privacidad integral separando el tratamiento de datos por `eventos.now` (emisión de boletos, prevención de fraude, soporte) y el de cada organizador (control de acceso y marketing solo con `marketing_opt_in = true`).
  - Flujo automatizado de **Derechos ARCO** (exportación JSON de datos personales y anonimización/eliminación de cuenta preservando únicamente registros contables/fiscales exigidos por ley durante 5 años).
  - Hoja de ruta documentada hacia **residencia de datos 100% en México** mediante migración a `AWS RDS mx-central-1` (Querétaro) en Fase 2/3.
