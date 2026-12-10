# ADR-006: Identidad Zero-Friction, Separación `User` vs `Organization` y RBAC Multi-Tenant

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Seguridad (`eventos.now`)
- **Relacionado:** [PRD RF-08, RF-09](../prd/PRD-eventos-now.md) · [ADR-003](./ADR-003-database-and-hyperdrive-strategy.md) · [ADR-010](./ADR-010-security-observability-and-anti-bot.md)

---

## 1. Contexto y Problema

En `shows.link` observamos tres debilidades estructurales de identidad y permisos:
1. `/login` solo ofrece `"Continuar con Google"` (dejando fuera a usuarios de iOS sin Google o que prefieren Apple Sign-In, Passkeys o acceso rápido por correo/WhatsApp).
2. Un comprador estándar sin rol de promotor tiene página pública en `/{username}` (`/jairbonilla` devuelve `200` usando `pages.index-feed`), evidenciando que `User` y `Promoter` viven acoplados en el mismo modelo y dificultando equipos multi-organización.
3. En una boletera de consumo masivo (`360k+` asistentes/año), contratar un proveedor de Auth SaaS cobrado por MAU (ej. Clerk/Auth0 a `$0.02–$0.05/MAU`) costaría **`$4,000–$12,000+ USD/mes`** únicamente en autenticación, destruyendo el margen de software.

## 2. Opciones Consideradas

| Opción | Costo a 300k MAU | Pros | Contras |
| :--- | :---: | :--- | :--- |
| **Opción 1: `Better Auth` self-hosted sobre Workers + Drizzle/PostgreSQL** | **`$0 / MAU`** *(solo costo marginal DB)* | 100% TypeScript nativo en Cloudflare Workers; adaptador oficial Drizzle (`pg`); plugins oficiales para **Apple Sign-In, Google OAuth, Passkeys (WebAuthn), Email OTP, Phone/WhatsApp OTP y Organizations/RBAC**; control total de reconciliación Guest→User; datos en nuestra propia BD (LFPDPPP). | Responsabilidad propia de configurar cookies, rotación de secretos, rate limiting y actualizaciones de versión. |
| **Opción 2: Supabase Auth** | `~$900–$1,000+/mes` *(overage MAU)* | Integrado nativamente con RLS `auth.uid()` en Supabase. | Costo escalado por MAU en consumo masivo; acoplamiento fuerte al migrar Postgres a AWS RDS `mx-central-1`; menos flexibilidad en flujos custom Guest-Shadow + WhatsApp OTP. |
| **Opción 3: Clerk / Auth0** | `$5,800–$10,000+/mes` | UX preconstruida excelente, setup en 10 min. | Completamente inviable económicamente para un marketplace B2C de boletaje con cientos de miles de asistentes esporádicos. |

## 3. Decisión

1. **Motor de Identidad:** **`Better Auth`** ejecutado dentro de `apps/api-core` sobre Cloudflare Workers con `drizzleAdapter(db, { provider: "pg" })`, instanciado por request a partir de `env` bindings (`HYPERDRIVE_WRITE`, secretos OAuth en Secrets Store).
2. **Métodos de Autenticación (Zero-Password) y Contratos WebAuthn/OTP Modernos:**
   - **Compradores (B2C):** **Apple Sign-In**, **Google OAuth**, **Passkeys (WebAuthn / FaceID / TouchID)**, **Email OTP / Magic Link** (vía Cloudflare Email Service) y **WhatsApp/SMS OTP** (`P1` vía Meta Cloud API). Sin contraseñas tradicionales que filtrar o resetear.
     - *Passkeys en `/login`:* Conditional UI (`mediation: "conditional"` + `<input autocomplete="username webauthn">`) + botón explícito que aborta primero el `AbortController` condicional para evitar colisiones de diálogo.
     - *Quick Sign-In contextual (`uiMode: "immediate"`):* En checkout/header, feature-detectado vía `PublicKeyCredential.getClientCapabilities().immediateGet` (+ `webauthn-polyfills`), cayendo silenciosamente en `NotAllowedError` al flujo guest (prohibido usar `uiMode: "immediate"` en `/login` o step-up reauth, y prohibido pasar `signal` o `allowCredentials` no vacío).
     - *OTP cliente:* Único `<input type="text" inputmode="numeric" autocomplete="one-time-code" pattern="\d{6}">`, formato SMS origin-bound `@eventos.now #<otp>` y extracción progresiva vía WebOTP (`OTPCredential` + `AbortController` + `form.requestSubmit()`).
   - **Promotores / Studio (B2B):** Mismos métodos + obligación de **Passkey Reauthentication (`allowCredentials` restringido a las credenciales del usuario activo + validación server-side `storedCredential.userId === session.user.id`)** o 2FA (TOTP/OTP) para roles `owner` y `finance` antes de modificar cuentas bancarias/pasarelas o emitir reembolsos masivos.
   - **App Staff de Puerta/Barra:** Autenticación separada de corta vida mediante **Código/QR de Acceso de Evento** (firmado en servidor, TTL acotado `starts_at - 12h` a `ends_at + 12h`, revocable al instante desde Studio), sin requerir cuenta personal del staff.
3. **Reconciliación Automática de Compras Guest (*Shadow User Merging*):**
   - Comprar sin cuenta crea o reutiliza un registro en `users` con `is_verified_guest = true` indexado por `email` (normalizado en minúsculas) y `phone_e164`.
   - En cuanto la persona inicia sesión posteriormente mediante cualquier método que **verifique criptográficamente** ese mismo correo (Apple/Google/Email OTP) o teléfono (WhatsApp OTP), el registro se promueve a cuenta verificada y sus órdenes previas aparecen instantáneamente en `/tickets`. *(Regla de seguridad: nunca fusionar sobre un email/teléfono no verificado para impedir account takeover).*
4. **Separación Estricta `users` vs `organizations` + RBAC:**
   - Un `User` es una persona física (identidad y billetera `/tickets`). No tiene URL pública.
   - Una `Organization` es una productora/club/teatro/festival (perfil público `/o/{slug}`, cuentas Stripe/MP, RFC, Trust Tier, Meta/TikTok CAPI, venues y eventos).
   - Un `User` puede pertenecer a múltiples `Organizations` mediante `organization_members` con roles estrictos: `owner`, `admin`, `finance`, `promoter_manager`, `gate_supervisor`.
5. **Sesiones y Caché Edge Compatible:**
   - Cookies `HttpOnly; Secure; SameSite=Lax; Domain=.eventos.now` compartidas entre `eventos.now` y `studio.eventos.now`.
   - **Regla anti-destrucción de caché Edge:** Las rutas públicas de `apps/web-storefront` **ignoran** la cookie de sesión en el Worker SSR cacheado; el header del cliente hidrata el avatar y sesión llamando a `GET /api/me/summary` (con cookie) en `<35ms`.
   - En cada operación de `api-core` sobre Postgres, se abre transacción con `SET LOCAL app.current_user_id = ...; SET LOCAL app.current_org_id = ...;` para activar **Row-Level Security (RLS)** como segunda barrera contra IDOR.

## 4. Consecuencias y Guardrails

- **Positivas:** Ahorro de miles de dólares/mes en costos por MAU; compatibilidad total con migración futura a AWS RDS `mx-central-1`; soporte completo Apple + Passkeys + Guest Checkout sin fricción; aislamiento limpio multi-organización.
- **Negativas:** Debemos mantener actualizados los plugins de Better Auth y auditar la configuración OAuth de Apple (rotación de client secret JWT cada 6 meses automatizable).
- **Guardrails:**
  1. Nunca usar claims editables por el usuario para autorización; todo permiso se valida contra `organization_members` en servidor y RLS.
  2. Rate limiting estricto + Turnstile en `/api/auth/email-otp/*` y `/api/auth/phone-otp/*` para evitar abuso de envíos SMS/WhatsApp/Email (*SMS pumping*).
  3. Revocación inmediata de sesión al eliminar cuenta o expulsar a un miembro de una organización (`sessions` verificadas contra BD o ventana corta con invalidación).
  4. **Higiene WebAuthn / Signal API:** Persistir `expectedUserVerification` en sesión server-side; usar APIs nativas `parseRequestOptionsFromJSON`/`parseCreationOptionsFromJSON`/`toJSON` (+ `webauthn-polyfills`) y **Signal API** (`signalUnknownCredential` ante HTTP `404`) pasando siempre `rpId: publicKey.rpId` provisto por servidor (nunca `window.location.hostname`, compatible con `.eventos.now` y dominios custom vía `/.well-known/webauthn`). Tratar `AAGUID` solo como pista UX, jamás para decisiones de seguridad.
