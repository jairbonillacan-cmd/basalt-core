# ADR-007: App Móvil Staff Offline-First, Criptografía QR `Ed25519` y Cashless QR de Circuito Cerrado

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Mobile & Operations Lead (`eventos.now`)
- **Relacionado:** [PRD RF-06, RF-12, RF-13](../prd/PRD-eventos-now.md) · [ADR-001](./ADR-001-core-stack-cloudflare-native.md) · [ADR-005](./ADR-005-non-custodial-multi-gateway-payments.md) · [Seguridad y Compliance](../architecture/security-and-compliance.md)

---

## 1. Contexto y Problema

El día del evento es el momento de la verdad para una boletera: clubes subterráneos, haciendas en Querétaro o festivales al aire libre con `3,000+` personas donde la red 4G colapsa y `20–40` personas de staff escanean boletos y cobran bebidas simultáneamente en sus propios smartphones gama media.
Necesitamos:
1. Validación en puerta **100% infalible sin internet**, inmune a boletos falsos y capturas duplicadas.
2. Operación **Cashless sobre el mismo QR del boleto** (eliminando el costo prohibitivo de pulseras RFID/NFC en eventos de `500–5,000` personas), siendo matemáticamente honestos con el Teorema CAP sobre QR pasivos.
3. Cumplimiento estricto con la Ley Fintech mexicana (evitando que Cashless sea clasificado como IFPE/CNBV).

## 2. Opciones Consideradas

| Dimensión | Opción Elegida | Alternativas Descartadas |
| :--- | :--- | :--- |
| **Stack App Staff** | **React Native + Expo (Managed Workflow + Prebuild) + `react-native-vision-camera` + `expo-sqlite` (WAL)** | (a) PWA en navegador (falla cámara continua/batería en iOS Safari, cuotas volátiles de IndexedDB); (b) Flutter/Dart (exige duplicar validadores `Ed25519`, schemas Zod y tipos fuera del monorepo TS); (c) Nativo Swift+Kotlin separado (doble costo de equipo). |
| **Criptografía del QR** | **Firma asimétrica `Ed25519`** (WebCrypto nativo `crypto.subtle` en Workers + `@noble/ed25519` o módulo nativo en Expo) | (a) UUID plano en QR (no permite validar offline boletos comprados tras la última descarga de manifiesto); (b) HMAC-SHA256 simétrico (requeriría distribuir el secreto de firma a los celulares del staff — riesgo fatal de falsificación si un teléfono se compromete). |
| **Coordinación Cashless en Barras** | **`CashlessEventDO` en PoP MX (Online-First `<20ms`) + Tope de Contingencia Offline acotado** | (a) Offline ilimitado en QR estático (permite doble gasto infinito clonando el QR en dos barras desconectadas); (b) Pulseras NFC/DESFire obligatorias (destruye la ventaja económica de `$0` hardware para eventos medianos). |

## 3. Decisión

### 3.1 App Móvil `eventos.now Staff` (`apps/mobile-staff`)
- **Framework:** **Expo (React Native)** compartiendo directamente `packages/ticketing-domain` (formatos QR, verificación `Ed25519`, cálculos de menú de barra en centavos y contratos Zod).
- **Motor de escaneo:** **`react-native-vision-camera`** con frame processor nativo (ML Kit / Apple Vision) a `30–60 FPS`, control de linterna y retroalimentación háptica/sonora instantánea.
- **Almacenamiento local:** **`expo-sqlite` en modo WAL** (`PRAGMA journal_mode = WAL`) con índices sobre `ticket_id`, `qr_nonce` y `status`, capaz de manejar `50,000+` boletos en un teléfono gama media con consultas `<2ms`.
- **Autenticación efímera de Staff:** Código/QR de evento emitido por el `gate_supervisor` con alcance estricto (`door_only` | `bar_cashless` | `box_office`), TTL vinculado al horario del show y revocación remota inmediata.

### 3.2 Esquema Criptográfico `Ed25519` para Boletos QR
- **Generación de llaves:** Par de llaves `Ed25519` dedicado **por evento** (llave privada cifrada con clave maestra KMS/Secrets Store en BD/Worker; llave pública distribuida abiertamente a la app Staff del evento).
- **Payload compacto del QR (`~140` chars, nivel de corrección M, escaneo ultrarrápido en baja luz):**
  `v1.<ticket_uuid_b64url>.<event_short_id>.<key_ver>.<nonce_8b_b64url>.<ed25519_sig_64b_b64url>`
- **Validación en puerta (`<3ms` offline):**
  1. Verificar firma `Ed25519` contra la llave pública del evento (confirma autenticidad aunque el boleto haya sido comprado hace 10 segundos y aún no esté en el SQLite local).
  2. Consultar `expo-sqlite` local: verificar que no esté en `revoked_nonces` (transferido/revendido/reembolsado/disputado) ni en `scanned_tickets` (ya ingresó).
  3. Marcar como escaneado localmente y encolar en `sync_outbox`; en modo online, confirmar atómicamente contra `api-core` y sincronizar deltas (`sync_cursor`) cada `3–5s` hacia el resto de puertas.
- **Rotación en Transferencias y Reventa:** Al transferir o revender un boleto, el ticket anterior pasa a `revoked` (su `qr_nonce` entra en la lista delta de revocados y se envía push APNs/Google Wallet para anular el pase antiguo), y se genera un nuevo ticket con nuevo `qr_nonce` firmado.

### 3.3 Cashless QR de Circuito Cerrado (Fase 3)
1. **Diseño Regulatorio Estricto (Fuera de Ley Fintech / IFPE):**
   - Cada `cashless_wallet` está atado `1:1` a un `ticket_id` de un evento específico (`circuito cerrado de evento único`).
   - El saldo NO es transferible a otros usuarios ni utilizable en otros comercios/eventos.
   - Al cumplirse `48h` del fin del evento, `CashlessCloseoutWorkflow` ejecuta devolución automática del remanente neto al método de pago original (o SPEI/1-clic si fue recarga en efectivo).
2. **Operación en Barra — Online-First (`<20ms` MX) + Contingencia Offline Acotada:**
   - **Modo Normal (Online sobre WiFi dedicado / Starlink / 4G):** El POS de la app Staff envía `{ ticketId, amountCents, items, idempotencyKey, deviceId }` a **`CashlessEventDO`** (alojado en PoP mexicano). El DO ejecuta `UPDATE wallets SET balance_cents = balance_cents - ? WHERE ticket_id = ? AND balance_cents >= ?` de forma síncrona en SQLite (`<1ms` DB, `~20ms` RTT), registra `idempotency_key` para neutralizar reintentos de red y envía el asiento contable a **Cloudflare Queues** para inserción *append-only* en `cashless_ledger_entries` (PostgreSQL).
   - **Modo Contingencia (Caída total de red):** Si una barra pierde conectividad, acepta débitos locales contra la última foto de saldo sincronizada únicamente hasta un **tope configurable por evento** (`offline_allowance_cents`, p. ej. `$300 MXN` y máximo `2` transacciones offline consecutivas por QR sin re-sincronizar), firmando cada recibo con la llave del dispositivo (`device_sig`). Esto acota matemáticamente la exposición máxima ante un ataque coordinado de QR clonado en modo offline.

## 4. Consecuencias y Guardrails

- **Positivas:** Cero hardware RFID/NFC para el promotor; escaneo ultra-rápido incluso sin internet; imposible falsificar boletos aunque se pierda o robe un celular del staff (solo tiene la llave pública); 100% código compartido en TypeScript con el backend.
- **Negativas:** El modo contingencia offline de Cashless asume un riesgo residual estrictamente acotado por `offline_allowance_cents` (transparente al organizador en configuración).
- **Guardrails:**
  1. Jamás enviar la llave privada `Ed25519` a clientes móviles ni a navegadores.
  2. La rotación de llave (`qr_key_version`) debe soportar al menos 2 llaves públicas activas simultáneamente por evento en caso de rotación de emergencia.
  3. Validación legal previa (Fase 2→3) confirmando la exención de circuito cerrado de evento único ante normativa CNBV/IFPE antes de activar recargas Cashless en producción.
