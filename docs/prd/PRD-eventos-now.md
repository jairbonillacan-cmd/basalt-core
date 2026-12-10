# PRD — `eventos.now`: Plataforma de Ticketing No Custodio, Descubrimiento Local y Cashless QR

| Campo | Valor |
| :--- | :--- |
| **Producto (nombre temporal)** | **`eventos.now`** |
| **Versión del documento** | `2.0.0` (Ready-to-Build — Marca v2.2.0 + `@eventos/ui` verificado + Contratos API/Rutas) |
| **Fecha** | 9 de diciembre de 2026 |
| **Mercado inicial** | México (CDMX, Guadalajara, Monterrey, Querétaro, Puebla, Tulum/Cancún, Mérida) → Expansión LATAM (CO, CL, AR) + US Hispanic |
| **Fuentes de inteligencia base** | Ingeniería inversa Etapas 1 y 2 de `shows.link`, especificación Frontend 1:1, Blueprint estratégico, Comparativa técnica e Identidad Oficial `eventos.now` v2.2.0 ([`docs/brand/`](../brand/BRAND-IDENTITY.md)) |
| **Documentos relacionados** | [Índice de ADRs (001–012)](../adr/README.md) · [DESIGN.md](../../DESIGN.md) · [Arquitectura de Sistema](../architecture/system-architecture.md) · [Contratos API / WS / RPC](../architecture/api-contracts.md) · [Mapa de Rutas & UI](../architecture/frontend-routes-and-ui-map.md) · [Modelo de Datos SQL](../architecture/data-model-and-sql.md) · [Seguridad y Compliance](../architecture/security-and-compliance.md) · [Infraestructura Cloudflare](../infrastructure/cloudflare-infrastructure.md) · [Sistema de Ingeniería Agéntica](../engineering/agentic-engineering-system.md) · [`feature_list.json`](../../feature_list.json) |

---

## 1. Resumen Ejecutivo y Visión

### 1.1 Visión del Producto
**`eventos.now`** es la plataforma de **ticketing instantáneo no custodio, descubrimiento local de eventos, mapas interactivos en tiempo real y operación cashless sobre código QR** diseñada para la nueva generación de clubes, colectivos de música electrónica, teatros de comedia, congresos y festivales independientes en México y Latinoamérica.

Nuestra tesis central es simple: **el dinero de cada boleto pertenece al organizador desde el segundo en que se vende, y comprar o entrar a un show debe tomar menos de 10 segundos sin fricción ni cargos ocultos.**

### 1.2 El Problema que Resolvemos
1. **Para Organizadores y Promotores (B2B):**
   - **Estrangulación de liquidez:** Las boleteras tradicionales en México (Ticketmaster, Passline, Boletia) retienen los fondos hasta días o semanas después del evento, obligando al promotor a financiar de su bolsillo anticipos de artistas/DJs, producción audiovisual, renta de venue y pauta en Meta/TikTok Ads.
   - **Comisiones abusivas y opacas:** Cargos del `15%` al `30%` al comprador destruyen la conversión, y las plataformas que no transparentan el IVA sobre comisiones generan fricción y exposición ante PROFECO.
   - **Pérdida ciega de atribución publicitaria:** Los bloqueadores modernos (iOS ITP, Safari, Brave) tumban entre `15%` y `35%` de las conversiones del Meta Pixel client-side (confirmado en vivo en el análisis de `shows.link`), impidiendo optimizar campañas pagadas.
   - **Fragmentación operativa:** Hoy un promotor combina Linktree + boletera + hojas de cálculo de RPs + Google Forms para cortesías + proveedores externos carísimos de pulseras RFID para barras cashless.
   - **Cuellos de botella en preventas virales y onboarding:** Preventas que se agotan en `<60` segundos tiran backends tradicionales o permiten acaparamiento por bots; mientras que altas manuales por WhatsApp limitan el crecimiento orgánico.

2. **Para Compradores y Asistentes (B2C):**
   - **Fricción de compra en móvil:** Formularios largos, cuentas obligatorias, ausencia de Apple Pay / Google Pay / SPEI y selectores de asientos o mesas rígidos en pantallas pequeñas provocan abandonos masivos en tráfico proveniente de Instagram Stories y WhatsApp.
   - **Miedo a estafas en reventa y problemas en puerta:** Capturas de pantalla estáticas duplicadas, pérdida de PDFs en el correo sin señal en la entrada del venue, y filas eternas para recargar o reembolsar pulseras cashless.

### 1.3 Posicionamiento Estratégico ("10× Mejor que `shows.link`")
`shows.link` demostró tracción real en México (reportando `360k+` asistentes, `600+` promotores y `1,100+` shows) combinando liquidez inmediata en Mercado Pago, compra sin cuenta obligatoria, cashless en el mismo QR del ticket y distribución viral. **`eventos.now` adopta esos fundamentos validados, corrige cada deuda técnica y de producto detectada en la ingeniería inversa de `shows.link`, y construye 5 ventajas estructurales difíciles de replicar:**

1. **Multi-Pasarela No Custodia 1-Tap (`Stripe Connect` + `Mercado Pago Split` + `Apple Pay` + `Google Pay` + `SPEI` de tarifa fija):** Cobro instantáneo directo al organizador con desglose centavo a centavo (incluyendo IVA `16%`) y ahorro drástico vía SPEI en boletos de alto valor y mesas VIP (`3.62%` todo incluido vs `7.7%–15%+` en tarjeta).
2. **Boleto Nativo en `Apple Wallet (.pkpass)` + `Google Wallet` + Firma `Ed25519` Offline:** Cero apps obligatorias para el fan, pases actualizables por push en pantalla bloqueada y validación criptográfica `<3ms` sin internet en puerta.
3. **Mapas Interactivos en Tiempo Real (`PixiJS v8` WebGL + `Sharded Durable Objects`):** Asientos numerados y mesas VIP sobre el mismo plano real a `60 FPS`, bloqueos concurrentes en `<50ms` desde PoPs mexicanos (`CDMX`, `QRO`, `GDL`, `MTY`) y carrito mixto configurable.
4. **Drops Masivos Sin Sobreventa ni Bots (`50,000` concurrentes / `60s`):** Fila virtual distribuida en Cloudflare Edge + Turnstile invisible + inventario serializado en SQLite local de Durable Objects + ratificación ACID en PostgreSQL.
5. **Motor de Crecimiento Real para Promotores:** Atribución server-side inmune a adblockers (**Meta CAPI + TikTok Events API** deduplicado), **Waitlist + Reventa Oficial con precio tope (*face-value cap*)** con rotación criptográfica de QR, **Onboarding Self-Serve con Trust Tiers**, **Cashless QR con pre-recarga online y auto-refund**, y **Copiloto IA**.

---

## 2. Inteligencia Competitiva Basada en Evidencia (`shows.link`)

Cada decisión de producto en este PRD se conecta directamente con hallazgos verificados en las auditorías previas:

| Hallazgo Verificado en `shows.link` | Evidencia Base | Decisión en `eventos.now` |
| :--- | :--- | :--- |
| Liquidez instantánea directa al organizador | `/promoters`, `/terms`: fondos a cuenta del promotor sin retención | **Conservar y expandir** a Stripe Connect Direct Charges + Mercado Pago Split + SPEI con Trust Tiers antifraude. |
| Guest checkout sin cuenta obligatoria | Compra en `/{slug}/tickets` solo con nombre, email y teléfono | **Conservar y acelerar** con Apple/Google Pay en 1 toque + vinculación automática post-compra vía Passkey/Magic Link/WhatsApp. |
| Cashless sobre el mismo QR del boleto (sin RFID) | Caso Human Fest Querétaro (`2,100+` tickets, `2,300+` compras, `38` staff) | **Conservar y robustecer** con pre-recarga online, `CashlessEventDO` en PoP MX (`<20ms`), tope de contingencia offline y auto-refund 48h. |
| SEO programático (`3,380` URLs) + perfiles `/{slug}` | `sitemap-taxonomy.json`, JSON-LD `Event` completo | **Conservar y sanear:** rutas limpias `/e/{slug}`, `/o/{slug}`, ciudades completas (incl. `/monterrey`), sitemaps particionados, sin slugs corruptos (`/httpswwwinstagramcompbz`) ni perfiles de comprador expuestos (`/jairbonilla`). |
| Generadores Canvas 2D (`ticketShare` + `storyShare`) | `app-DCQRU8yI.js` (`20.7 KB`): PNG `1080px` + Story `1080×1920` con flip-clock | **Conservar y evolucionar** 100% client-side con marca propia `eventos.now`, link referido `?rp=` embebido y formato optimizado para Instagram/TikTok Stories. |
| Portada HTML `610.8 KB` sin caché (`no-store`) | Todo el catálogo JSON embebido en `<script data-search-data>` | **Eliminar:** HTML SSR `<45 KB` cacheado en Edge (`TTFB <50ms`) + búsqueda Meilisearch/Typesense `<25ms`. |
| `910.8 KB` CSS + JS de Filament v5 en superficie pública | `app-CHXDtLVO.css` + `livewire.min.js` + `filament-phone-input.js` (`673 KB`) | **Eliminar:** Storefront público 100% desacoplado del Promoter Studio (`<60 KB` JS gzip, `<25 KB` CSS gzip, input telefónico diferido `<15 KB`). |
| Solo Google OAuth + Solo Mercado Pago | `/login` solo Google; `/fees` solo MP ("Próximamente Stripe") | **Corregir:** Apple Sign-In + Google + Passkeys + WhatsApp/Email OTP (`Better Auth`, `$0/MAU`); Stripe Connect + Mercado Pago desde Día 1. |
| Opacidad de IVA y cargos (`$94.98` en `$900` vs `$104.40` en `$1,000`) | Captura Livewire Etapa 1 y Etapa 2 sin fórmula visible | **Corregir:** Desglose explícito en centavos de Subtotal + Cargo Servicio + Procesamiento + IVA `16%` desde el carrito (cumplimiento PROFECO). |
| Onboarding manual por WhatsApp + PIN de 4 dígitos | `/promoters#activate` (`x-mask="9999"`, `wa.me/525535963195`) | **Reemplazar:** Onboarding Self-Serve en 5 min con Trust Tiers progresivos y KYC automatizado (INE/Pasaporte + Selfie + RFC). |
| Meta Pixel bloqueado en Brave sin CAPI | `fbevents.js` falló (`request-failed`) pero Livewire marcó `hasTrackedInitiateCheckout: true` | **Corregir:** Arquitectura dual Pixel + Meta CAPI + TikTok Events API server-side con deduplicación exacta por `event_id`. |
| `seat-picker` diferido sin locks + `table-picker` PNG+`<select>` + carrito excluyente | `$wire.$entangle(..., false)`, error `"Tables and regular tickets can't share a cart"` | **Reemplazar:** Motor único `PixiJS v8` con WebSockets reales (`DO Hibernation`), locks TTL 10 min y carrito mixto configurable. |
| Modelo `User = Promoter` acoplado | `/jairbonilla` responde `200` en `pages.index-feed` | **Eliminar:** Entidades separadas `users` y `organizations` con multi-membresía y RBAC granular. |

---

## 3. Usuarios Objetivo, ICP y Personas

### 3.1 Perfil de Cliente Ideal B2B (ICP)
1. **ICP Primario (Lanzamiento — Meses 1–6):** Promotores independientes de música electrónica, clubes nocturnos, rooftops, colectivos y ciclos de *stand-up comedy* en **CDMX, Querétaro, Puebla, Guadalajara, Monterrey, Tulum y Mérida** que venden entre `200` y `5,000` boletos por fecha y sufren retención de flujo de caja o bloqueos de atribución en Meta Ads.
2. **ICP Secundario (Crecimiento — Meses 6–12):** Teatros y auditorios con localidades numeradas (`500`–`5,000` asientos), congresos/workshops de negocios y festivales boutique (`2,000`–`15,000` asistentes) que necesitan mapas interactivos y operación Cashless QR sin pagar renta de pulseras NFC.

### 3.2 Personas Clave
| Persona | Contexto y Comportamiento | Dolor Principal | Meta con `eventos.now` |
| :--- | :--- | :--- | :--- |
| **Sofía (Asistente Móvil, 24 años, iOS)** | Descubre una fiesta en Instagram Stories a las 11 PM del viernes; compra desde el navegador embebido de Instagram. | Le da pereza crear cuenta y buscar su tarjeta física; pierde el PDF del boleto en la fila sin señal. | Comprar en 10 segundos con Apple Pay sin crear cuenta, guardar el pase en Apple Wallet y compartir su Story automática. |
| **Diego (Promotor / Dueño de Club, 31 años)** | Organiza 2–4 fechas/mes en CDMX/QRO; invierte `$40,000 MXN` en Meta Ads y paga anticipo al DJ extranjero. | Boletia/Passline le retienen el dinero hasta después del evento; no sabe qué anuncio ni qué RP vendió realmente. | Recibir el dinero al instante en su Stripe/MP, medir ROAS real con Meta CAPI y liquidar comisiones de sus 15 RPs sin Excel. |
| **Valeria (Directora de Operaciones / Teatro o Festival)** | Opera auditorios de 2,000 asientos o festivales con 40 personas de staff en puerta y 6 barras. | Los mapas lentos pierden ventas, los revendedores saturan preventas, el WiFi del venue falla y las pulseras RFID cuestan `$35–$60 MXN`/persona. | Mapa fluido 60 FPS sin sobreventa, fila virtual anti-bot, puerta offline infalible en celulares del staff y cashless en el mismo QR. |
| **Mateo (RP / Embajador, 22 años)** | Comparte links por WhatsApp e Instagram a grupos universitarios y amigos para ganar cortesías o 10% por boleto. | Discute cada semana con el promotor porque los links no atribuyeron compras o le pagan tarde. | Link corto personalizado con preview atractivo, dashboard en vivo de sus ventas/metas y registro transparente de su comisión. |
| **Carla (Staff de Puerta / Barra)** | Usa su propio Android/iPhone gama media en un club oscuro con señal 4G saturada durante 8 horas. | Apps lentas que se traban al escanear o cobran doble en barra cuando parpadea el WiFi. | Entrar con PIN de evento en 5 segundos, escanear 1 boleto por segundo incluso sin internet y cobrar en barra con confirmación instantánea. |

---

## 4. Requisitos Funcionales (`RF-01` a `RF-14`)

> **Prioridad de fases:** `P0 = Fase 1 (MVP Vendible)` · `P1 = Fase 2 (Diferenciadores 10×)` · `P2 = Fase 3 (Cashless Pro, Taquilla & IA)`.

### `RF-01` — Descubrimiento Local, SEO Programático y Búsqueda Instantánea (`P0`)
- **Descripción:** Portada pública de descubrimiento de eventos en tiempo real, páginas taxonómicas indexables por Google y búsqueda instantánea tolerante a errores tipográficos.
- **Rutas públicas canónicas:**
  - `/` (Home editorial + carrusel *Trending* + bloques cronológicos *Hoy*, *Esta semana*, *Próxima semana*, por mes + enlace `/past-shows`)
  - Taxonomía SEO limpia: `/{city}`, `/{category}`, `/{date_window}`, `/{city}/{category}`, `/{city}/{date_window}`, `/{category}/{date_window}`, `/{city}/{category}/{date_window}`
  - Perfil de organizador: `/o/{org_slug}` y `/o/{org_slug}/past-shows` (más soporte de dominio personalizado `tickets.mi-club.mx` en `P1` vía Cloudflare for SaaS)
  - Evento: `/e/{event_slug}` (redirección canónica o vista directa con módulo de boletos integrado; soporte de alias `/e/{event_slug}/tickets`)
  - Páginas informativas/B2B: `/promoters`, `/fees` (calculadora transparente en vivo), `/cashless`, `/staff-app`, `/presskit`, `/terms`, `/privacy`, `/refunds`, `/help`
- **Reglas de negocio:**
  - Validación estricta de slugs (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, `3–80` chars) y lista reservada que bloquea colisiones con rutas del sistema.
  - Los perfiles de usuarios compradores **nunca** se publican ni indexan en el sitemap.
  - Sitemaps particionados (`sitemap-index.xml` → `static`, `taxonomy`, `organizers`, `events`) generados dinámicamente con solo rutas con inventario activo o histórico válido.
  - JSON-LD completo en cada vista: `Organization`, `BreadcrumbList` y `Event` con `offers` actualizadas (`InStock` / `LimitedAvailability` / `SoldOut`), `performer`, `location` y `organizer`.
  - Búsqueda envuelta en landmark semántico `<search>` (`<form method="GET">`, `autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="search"`) consumiendo `GET /api/search?q=...&city=...&category=...` con sinónimos locales mexicanos (`CDMX` = `Ciudad de México` = `DF`, `MTY` = `Monterrey`, `GDL` = `Guadalajara`, `QRO` = `Querétaro`), tolerancia a 1–2 typos, atajo de teclado `/`, historial reciente local (`localStorage`, máx. 5) y facetas dinámicas.
- **Criterios de aceptación:**
  1. `GET /` y todas las rutas taxonómicas responden HTML SSR sin cookies de sesión (`<45 KB` gzip, `TTFB <50ms` en cache hit en PoPs MX) y **jamás** envían `Cache-Control: no-store` en páginas públicas (preservando el *Back-Forward Cache / bfcache* para navegación instantánea atrás/adelante).
  2. Al agotarse una fase o publicarse un show, el tag de caché correspondiente (`event:{id}`, `city:{slug}`, `feed`) se purga en `<5s` y actualiza el JSON-LD y el índice de búsqueda.
  3. Teclear `"queret"` o `"temp"` devuelve resultados relevantes en `<80ms` percibidos incluyendo coincidencias en nombre, artista, venue y ciudad.

### `RF-02` — Página de Evento, Fases, Cortesías, Promociones y Carrito Mixto (`P0`)
- **Descripción:** Vista de conversión optimizada para tráfico móvil desde Instagram/WhatsApp con flyer, halo ambiental derivado del color dominante, información estructurada, lineup con links sociales, mapa de venue y selección de boletos/mesas.
- **Reglas de negocio:**
  - Tipos de boleto soportados: `general` (admisión general), `seated` (asiento numerado, `P1`), `table` (mesa VIP con `seats_per_unit` boletos individuales generados al comprar), `cortesia` (`$0`, emisión controlada por invitación o link secreto), `addon` (estacionamiento, merch, upgrade).
  - Fases (*ticket releases*) por tipo de boleto con precio en centavos (`BIGINT`), capacidad estricta, ventana temporal (`starts_at` / `ends_at`), transición automática a siguiente fase al agotarse la anterior (*auto-advance*), mínimo/máximo por orden (default `1–8`, configurable; cortesías/gratis límite default `2`).
  - Promociones nativas: **2x1 / NxM** (`tickets_per_purchase`), **códigos promocionales** (porcentaje, monto fijo o desbloqueo de fase oculta *pre-sale*), vigencia temporal y límite de redenciones por código y por email/teléfono.
  - **Carrito mixto configurable (`allow_mixed_cart`):** Por defecto habilitado para permitir combinar Mesa VIP + boletos generales/add-ons en una misma orden, aplicando a cada línea su regla de comisión correspondiente (`3% + $5` mesa, `5% + $5` general).
  - **Estados de urgencia reales** (nunca falsificados): `Disponible`, `Últimos` (`<=15%` o `<=10` unidades), `Agotado`, `Próximamente`.
  - **Campo de código promo inteligente:** visible solo si el evento tiene códigos activos (evitando que el usuario abandone el checkout a buscar cupones inexistentes).
  - **Fechas y zonas horarias deterministas:** Toda programación y visualización de horarios de eventos usa zonas IANA explícitas (`America/Mexico_City`, `America/Cancun`, `America/Tijuana`, donde ciudades fronterizas sí aplican DST) modeladas con **`Temporal.ZonedDateTime`** (con carga condicional de `temporal-polyfill` cuando no existe soporte nativo) y formateo vía `.toLocaleString()`.
- **Criterios de aceptación:**
  1. Un boleto gratuito o cortesía procesa `$0.00 MXN` sin invocar pasarela de pago y emite QR `Ed25519` en `<2s`.
  2. La UI de carrito muestra barra inferior sticky ergonómica (targets `>= 44×44px` en `@media (pointer: coarse)`, `safe-area-inset-bottom` y **`scroll-padding-bottom` compensatorio en `html`** para cumplir WCAG 2.4.11 *Focus Not Obscured*) con desglose en vivo en `tabular-nums`.
  3. Al seleccionar 1 Mesa VIP (para 6 personas) + 2 Boletos Generales con `allow_mixed_cart = true`, se generan 8 boletos QR individuales vinculados a la orden con comisiones diferenciadas exactas.

### `RF-03` — Mapa Interactivo de Asientos y Mesas VIP en Tiempo Real (`P1`)
- **Descripción:** Selector visual unificado de asientos numerados y mesas VIP sobre un plano interactivo de alta fluidez con bloqueos en tiempo real entre compradores concurrentes.
- **Reglas de negocio:**
  - Renderizado en **`PixiJS v8` (WebGL/WebGPU)** con *Level of Detail (LOD)*: vista macro por secciones/zonas con precios y disponibilidad → zoom fluido (pinch/rueda) hacia asientos individuales y polígonos de mesas VIP.
  - Al seleccionar un asiento/mesa, se solicita un bloqueo temporal (**TTL `10` minutos**) al `InventoryCoordinatorDO` del evento; todos los demás compradores conectados ven el cambio de estado (`available → held`) en `<100ms` vía WebSocket (`FanOutShardDO`).
  - Al reconectar tras un microcorte de señal móvil, el cliente reconcilia con `since={last_seq}` para evitar "asientos fantasma".
  - **Regla anti-asiento huérfano (opcional por evento):** previene dejar un único asiento aislado en medio de una fila cuando quedan alternativas contiguas.
  - **Accesibilidad WCAG 2.2 AA:** alternativa estructurada de lista accesible por teclado/lector de pantalla ("Elegir mejor asiento disponible en Sección X" o selección manual por fila/número).
- **Criterios de aceptación:**
  1. Un plano de `20,000` asientos mantiene `>=55 FPS` al hacer pan/zoom en smartphones gama media (Android/iOS).
  2. Dos usuarios haciendo clic simultáneo en el mismo asiento `A-12` reciben: uno `201 Held` y el otro `409 Conflict` inmediato sin doble reserva posible.
  3. Al expirar los `10` minutos sin completar pago, la alarma del Durable Object libera el asiento automáticamente y lo marca disponible para todos los usuarios conectados en `<2s`.

### `RF-04` — Drops Masivos, Fila Virtual y Protección Anti-Bots (`P0` Turnstile + Holds / `P1` Waiting Room)
- **Descripción:** Sistema de protección y control de admisión para preventas de altísima demanda (ej. `50,000` usuarios intentando comprar en `60` segundos).
- **Reglas de negocio:**
  - **Protección perimetral obligatoria (`P0`):** **Cloudflare Turnstile** en modo *managed/invisible* en creación de holds, submit de checkout, envío de OTP y registro en waitlist, validado server-side (`siteverify` verificando `success`, `action` y `hostname`).
  - **Fila Virtual distribuida (`P1`):** Activada manual o automáticamente cuando los concurrentes de un evento superan un umbral configurable (ej. `>500` activos simultáneos). Los usuarios esperan en un shell HTML ultra-ligero conectado vía WebSocket Hibernation al shard de cola, recibiendo posición FIFO / ventana aleatoria pre-drop (*fair lottery* para usuarios que llegan antes de la hora exacta de apertura) y un **Queue Pass token HMAC** de `10` minutos al pasar su turno.
  - **Cero sobreventa garantizada:** Todo hold decrementa stock en el actor serializado `InventoryCoordinatorDO` (SQLite síncrono) y al confirmar pago se ratifica mediante `CHECK (sold_count + held_count <= capacity)` en PostgreSQL.
- **Criterios de aceptación:**
  1. Prueba de carga simulada con `10,000` solicitudes concurrentes sobre `500` boletos resulta en exactamente `500` vendidos, `0` sobreventas y `0` caídas de PostgreSQL.
  2. Reutilizar un token de Turnstile ya consumido devuelve `403 Forbidden`.

### `RF-05` — Checkout Guest-First, Motor de Tarifas Transparente y Multi-Pasarela No Custodia (`P0`)
- **Descripción:** Flujo de pago ultrarrápido sin cuenta obligatoria, con transparencia total de comisiones e IVA `16%`, y ruteo directo no custodio a las cuentas del organizador.
- **Métodos de pago soportados:**
  - **Stripe Connect (Direct Charges):** Tarjetas crédito/débito MX e internacionales, **Apple Pay**, **Google Pay** y **SPEI** (CLABE única generada por orden con ventana de pago configurable de `15` min en drops / `60` min normal).
  - **Mercado Pago Split (`marketplace_fee`):** Saldo en cuenta Mercado Pago, tarjetas MX, Meses Sin Intereses (MSI, cuando el organizador lo active) y OXXO (opcional por evento con cierre automático `>=72h` antes del show).
- **Reglas del motor de tarifas (aritmética estricta en centavos `BIGINT`):**
  - Tarifas base configurables por organización/evento (defaults públicos):
    - Boletos generales/asientos: **`5.00% + $5.00 MXN`** (mín. `$20 MXN` valor nominal)
    - Mesas VIP: **`3.00% + $5.00 MXN`** (mín. `$1,500 MXN` valor nominal)
    - Boletos gratuitos y cortesías: **`$0.00 MXN`** (`0%`)
  - Modos de cargo (`fee_bearer`): `buyer` (comprador paga comisiones + IVA `16%`, organizador recibe `100%` nominal), `organizer` (organizador absorbe todo, comprador ve precio final neto) o `split` (porcentaje configurable).
  - **Desglose obligatorio visible antes del botón Pagar:**
    - Boletos (`subtotal - descuento`)
    - Cargo por servicio `eventos.now`
    - Costo de procesamiento de pago (varía dinámicamente al elegir Tarjeta vs SPEI — mostrando explícitamente el ahorro de SPEI en montos altos)
    - IVA `16%` sobre comisiones
    - **Total exacto a pagar** + razón social del organizador responsable y enlace a política de reembolsos.
  - **Estándar HTML, Autofill y Validación Accesible de Checkout:**
    - Un solo campo `<input autocomplete="name">` (aceptando letras Unicode `\p{L}`, sin dividir innecesariamente Nombre/Apellido ni restringir a ASCII), `type="email" autocomplete="email" autocorrect="off" autocapitalize="none" spellcheck="false"`, campo único `type="tel" autocomplete="tel"`, `enterkeyhint="next"|"done"`, y atributos `autocomplete="cc-number"|"cc-name"|"cc-exp"|"cc-csc"` (`type="text" inputmode="numeric"`, nunca `type="number"` ni `type="password"` para CSC) en entradas de tarjeta no hospedadas.
    - Instrucciones de formato colocadas **arriba** del input (ligadas con `aria-describedby`) para que teclados móviles y popovers de autofill no las tapen; `font-size: max(1rem, 1em)` (`>= 16px` anti-zoom en iOS) y `min-height: 48px` (`52px` en `pointer: coarse`).
    - **Validación diferida no intrusiva:** estilos sobre `:user-invalid` / `:user-valid` sincronizados con `aria-invalid="false"|"true"`, enlace dinámico de error en `aria-describedby` y una región `aria-live="polite"` centralizada (prohibido mostrar errores con `:invalid` al cargar o por cada tecla pulsada; prohibido deshabilitar el botón Pagar antes del submit — solo se deshabilita *tras* un envío válido para evitar doble cobro).
  - **Reembolsos y disputas:** Si el organizador cancela o reembolsa una orden, el workflow dispara reembolso contra la pasarela del organizador y revoca instantáneamente los QR emitidos. Si llega un contracargo (`dispute.created`), se revocan los QR, se congela saldo cashless asociado y se ensambla un paquete de evidencia automática (IP, timestamp, dispositivo, log de escaneo en puerta si ya asistió).
- **Criterios de aceptación:**
  1. Un comprador en Safari iOS completa una compra desde la página de evento con Apple Pay en `<=3` toques y `<15` segundos.
  2. La suma de las líneas del desglose coincide al centavo con el cargo enviado a Stripe/Mercado Pago y con el registro `orders` en PostgreSQL (100% cubierto por tests de propiedades sin uso de `float`).
  3. Un webhook duplicado o con firma HMAC inválida es rechazado/ignorado de forma idempotente sin emitir boletos duplicados.

### `RF-06` — Emisión de Boletos Criptográficos, Wallets Nativos y Viralización Client-Side (`P0` QR + Web + Canvas / `P1` Apple & Google Wallet)
- **Descripción:** Entrega omnicanal instantánea de boletos infalsificables y herramientas visuales de compartición orgánica.
- **Reglas de negocio:**
  - Cada boleto individual emite un payload firmado con **`Ed25519`** (`v1.{ticket_id}.{event_short_id}.{key_ver}.{nonce}.{sig}`) verificable 100% offline.
  - Entrega inmediata tras `payment.succeeded`:
    1. Pantalla de confirmación con QR vivo, botón **"Agregar a Apple Wallet"** (`.pkpass` firmado + APNs push updates) / **"Agregar a Google Wallet"** (`EventTicketObject`, `P1`), descarga PNG y botón **"Compartir en Instagram Story"**.
    2. Correo transaccional (Cloudflare Email Service / Resend) con resumen, enlace directo de acceso seguro y adjunto `.pkpass` / PDF opcional.
    3. Notificación utilitaria por **WhatsApp Cloud API** (si el usuario dio opt-in en checkout) con link de su boleto.
  - **Generadores Client-Side Canvas 2D (`OffscreenCanvas`) + OG Cards Dinámicas:**
    - `ticketShare`: PNG `1080px` estética *El Timbre OLED* con muescas laterales, flyer, titular, asiento/mesa, QR y sellos oficiales (`ESCANEADO`, `CORTESÍA`, `MESA VIP`, `TRANSFERIDO`, `REVOCADO`).
    - `storyShare`: PNG `1080×1920` optimizado para Instagram/TikTok Stories con fondo ambiental (`<= 24%`), collage dinámico de lineup (hasta 5 artistas + `+N`), cuenta regresiva y lockup oficial `eventos.now`.
    - **OG Cards dinámicas `1200×630` (`P0`/`P1`):** generadas en Edge (`/api/v1/og/event/{slug}.png`, `/api/v1/og/org/{slug}.png`) cacheadas en R2/Edge con el sistema gráfico v2.2.0 para previsualizaciones impecables en WhatsApp, Instagram DMs y X.
- **Criterios de aceptación:**
  1. El boleto está disponible en pantalla y enviado por email en `<5s` tras la confirmación del webhook de pago.
  2. La generación de PNG (`ticketShare` / `storyShare`) ocurre 100% en el navegador en `<600ms` con `$0` costo de CPU en servidor.
  3. Toda URL compartida (`/e/{slug}`, `/o/{slug}`) incluye `og:image` (`1200×630`) y `twitter:card=summary_large_image` con flyer, fecha/ciudad y marca `eventos.now` v2.2.0.

### `RF-07` — Lista de Espera Inteligente, Transferencia y Reventa con Precio Tope (`P1`)
- **Descripción:** Mecanismos oficiales para capturar demanda insatisfecha y erradicar el fraude en el mercado secundario.
- **Reglas de negocio:**
  - **Waitlist:** Cuando una fase o evento llega a `sold_out`, el fan se anota (email/WhatsApp + cantidad deseada). Al liberarse boletos (por hold expirado, nueva liberación o reventa), el sistema notifica por lotes ordenados FIFO con enlace exclusivo válido `30` min.
  - **Transferencia segura 1-a-1:** El dueño transfiere un boleto gratuito o pagado a otro email/teléfono. Al aceptar el destinatario, el ticket original cambia a `transferred` (revocando inmediatamente su `qr_nonce` en puerta y en Apple/Google Wallet) y se emite un nuevo ticket con nuevo `qr_nonce` firmado `Ed25519`.
  - **Reventa Oficial (*Face-Value Cap*):** Habilitable por el organizador con tope de precio configurable (ej. `100%` valor nominal o máx. `+10%`). El pago al comprador nuevo liquida al revendedor (vía payout/reembolso parcial controlado según cumplimiento legal/Stripe), cobra tarifa de re-emisión transparente, revoca el QR viejo y emite uno nuevo infalsificable.
- **Criterios de aceptación:**
  1. Después de completar una transferencia o reventa, escanear el QR antiguo en la app Staff devuelve rojo `REVOKED — Boleto transferido` incluso en modo offline tras sincronización delta.

### `RF-08` — Identidad Zero-Friction y Separación `User` vs `Organization` (`P0`)
- **Descripción:** Sistema de cuentas sin contraseñas para asistentes y arquitectura multi-organización con RBAC para promotores.
- **Reglas de negocio:**
  - Métodos de login (`Better Auth` self-hosted, `$0/MAU`): **Apple Sign-In**, **Google OAuth**, **Passkeys (WebAuthn FaceID/TouchID)**, **Email OTP / Magic Link** y **WhatsApp/SMS OTP** (`P1`).
  - **Estándar Moderno de Passkeys (WebAuthn) y OTP:**
    - En `/login`: **Conditional UI** (`mediation: "conditional"` + `<input autocomplete="username webauthn">`) junto a botón explícito de Passkey (que aborta el `AbortController` condicional antes de abrir el prompt y lo rearma si el usuario cancela).
    - **Quick Sign-In contextual (`uiMode: "immediate"`):** Al iniciar checkout o pulsar `"Entrar"`/`"Guardar"`, consultar `PublicKeyCredential.getClientCapabilities().immediateGet` (con `webauthn-polyfills` como fallback) para ofrecer inicio 1-tap con passkey local sin perder contexto, cayendo silenciosamente en `NotAllowedError` al Guest Checkout o `/login` *(prohibido usar `uiMode: "immediate"` en `/login` o en reautenticación step-up, y prohibido enviar `signal` o `allowCredentials` no vacío)*.
    - **Step-Up Reauthentication (`owner`/`finance`):** Obliga lista explícita `allowCredentials` del usuario activo y verificación server-side de propiedad (`storedCredential.userId === session.user.id`). Usa serialización nativa (`parseRequestOptionsFromJSON`/`toJSON`) y **WebAuthn Signal API** (`signalUnknownCredential`, siempre con `publicKey.rpId` provisto por el servidor — jamás `window.location.hostname`, habilitando dominios compartidos `.eventos.now` y `/.well-known/webauthn`). `AAGUID` se usa solo como pista UX, nunca para seguridad.
    - **Campos OTP / PIN:** Siempre un **único** `<input type="text" inputmode="numeric" autocomplete="one-time-code" pattern="\d{6}">` (prohibido dividir en 6 inputs `maxlength="1"` o usar `type="number"`/`type="tel"`), mensajes SMS con última línea origin-bound `@eventos.now #<otp>` y extracción progresiva vía **WebOTP API** (`OTPCredential` + `AbortController` + `form.requestSubmit()`).
  - **Reconciliación automática de compras Guest:** Si un usuario compró como invitado con `sofia@gmail.com` o `+5255...` y luego inicia sesión verificando ese mismo email o teléfono, todas sus órdenes y boletos históricos aparecen automáticamente en `/tickets`.
  - **Separación estricta de entidades:** Un `User` puede pertenecer a `0..N` `Organizations` mediante `organization_members` con roles RBAC:
    - `owner`: control total, cuentas bancarias/pasarelas, equipo, reembolsos y facturación.
    - `admin`: gestión completa de eventos, precios, RPs, cortesías y reportes.
    - `finance`: solo lectura de ventas, conciliación, exportaciones y reembolsos autorizados.
    - `promoter_manager`: gestión de RPs, códigos promo y cortesías con tope asignado.
    - `gate_supervisor`: configuración de PINs de acceso, monitoreo de puerta/barras en vivo.
  - **Perfil público de organización (`/o/{slug}`):** Estética *link-in-bio* con avatar, bio, redes, métricas sociales verificadas (*"183 shows · 51.9k asistentes"*), próximos shows, archivo histórico y soporte para dominio propio (`tickets.tuclub.mx` en `P1`).
- **Criterios de aceptación:**
  1. Un usuario con rol `gate_supervisor` recibe `403` si intenta acceder a configuración de pasarelas o modificar precios de boletos, tanto en la capa API como a nivel de PostgreSQL RLS.
  2. La ruta `/jairbonilla` (usuario comprador sin organización) devuelve `404` y no existe en el sitemap.

### `RF-09` — Onboarding Self-Serve B2B y Trust Tiers Progresivos (`P0`)
- **Descripción:** Eliminación del cuello de botella manual de activación por WhatsApp sin abrir la puerta a fraudes de "eventos fantasma".
- **Reglas de negocio (Sistema de 3 Trust Tiers):**
  - **Tier 1 — Instantáneo (0 minutos):** Cualquier usuario crea su `Organization` y puede publicar inmediatamente eventos **gratuitos / cortesías / pre-registros** (hasta `500` registros/evento) sin espera humana.
  - **Tier 2 — Cobro Verificado (<10 minutos automatizado):** Para activar boletos pagados, el organizador conecta **Stripe Connect Express/Standard** y/o **Mercado Pago OAuth**, completa KYC automatizado (**INE/Pasaporte + Selfie biométrica + RFC** vía Stripe Identity o proveedor equivalente) y acepta el contrato de intermediación no custodia. Arranca con límites monitoreados (ej. hasta `$150,000 MXN` en ventas abiertas simultáneas o revisión rápida en eventos >`$100k`).
  - **Tier 3 — Promotor Establecido (Automático tras historial):** Desbloqueado automáticamente tras `>=2` eventos completados con `>=70%` tasa de check-in y tasa de disputas `<0.5%`. Límites ilimitados, habilitación de Cashless QR, dominios custom y acceso prioritario a Waiting Room.
- **Criterios de aceptación:**
  1. Un promotor legítimo pasa de registro a evento gratuito publicado en `<5` minutos sin intervención de soporte.
  2. Una organización en Tier 1 no puede cambiar un evento a precio `> 0` hasta completar conexión de pasarela con `charges_enabled = true` y `kyc_status = 'verified'`.

### `RF-10` — Promoter Studio: Gestión Operativa, Editor de Mapas y Reportes (`P0` Core / `P1` Editor Venues / `P2` Taquilla)
- **Descripción:** Panel web moderno y veloz en `studio.eventos.now` (o `/studio/*`, bundle 100% aislado del Storefront público) para operar eventos de principio a fin.
- **Módulos incluidos:**
  - **Dashboard en tiempo real (`P0`):** Ventas brutas, boletos vendidos/cortesías/disponibles por fase, velocidad de venta por hora, tasa de conversión y check-in en vivo.
  - **Creador/Editor de Eventos (`P0`):** Flyer (con extracción automática de color dominante `--event-accent`), venue con autocompletado de ubicación, lineup con handles de Instagram, fases, 2x1, códigos promo, formularios personalizados por asistente (ej. talla de playera, empresa en congresos), absorción de tarifas y toggles de waitlist/reventa/carrito mixto.
  - **Gestor de Cortesías e Invitados (`P0`):** Emisión individual o masiva (CSV), notas de anfitrión, límite por emisor y trazabilidad completa en `audit_logs`.
  - **Editor Visual de Mapas de Asientos y Mesas (`P1`):** Editor drag-and-drop para cargar plano del venue, dibujar secciones, grillas de asientos (curvas/rectas) y mesas VIP, asignar precios y reutilizar plantillas por venue.
  - **Reportes Fiscales, Kit de Marca / Venue Print Kit y Conciliación (`P0` básico / `P1` avanzado):** Exportación CSV/Excel (delegada a Cloudflare Containers si `>10,000` filas), desglose de comisiones/IVA para contabilidad SAT, estado de disputas, webhooks de pasarela y descarga directa del **Kit de Marca & Venue Print Kit** (badges oficiales `eventos-badge-flyer` para flyers, señalética QR de puerta/barra y `powered-by` para embeds, ver [`docs/brand/ASSET-CATALOG.md`](../brand/ASSET-CATALOG.md)).
  - **Taquilla Presencial (*Box Office*, `P2`):** Venta rápida en puerta con efectivo, Tap-to-Pay / terminal e impresión térmica de boletos.
- **Criterios de aceptación:**
  1. Todas las acciones sensibles (emitir cortesías, cambiar precios en evento publicado, emitir reembolsos, cambiar cuentas bancarias) escriben un registro inmutable en `audit_logs` con `actor_id`, `ip`, `timestamp` y diff JSON.

### `RF-11` — Atribución Server-Side (Meta/TikTok CAPI), Red de RPs y CRM Multicanal (`P0` RPs + Pixel / `P1` CAPI + CRM)
- **Descripción:** Suite de marketing y ventas para que los promotores vendan más boletos y midan con precisión cada peso invertido.
- **Reglas de negocio:**
  - **Atribución Dual Pixel + CAPI (`P1`):** Cada organización configura su `Meta Pixel ID` + `CAPI Access Token` (cifrado en BD) y `TikTok Pixel ID` + `Events API Token`. El frontend envía `event_id` (UUIDv4/v7) en `ViewContent`, `InitiateCheckout` y `Purchase`, y el `OrderFulfillmentWorkflow` envía el mismo `event_id` desde servidor con `email` y `phone` normalizados y hasheados `SHA-256`, `fbc`/`fbp`, `client_ip_address` y `client_user_agent`.
  - **Sistema de RPs (`P0` core / `P1` metas y liquidación):** Enlaces cortos `/r/{code}` (atribución por cookie `30` días + parámetro `?rp=`), metas por escalones (*"Vende 15 → 10% comisión + 2 cortesías"*), portal propio de consulta para el RP y reporte de liquidación por evento.
  - **CRM de Asistentes y Mensajería (`P1`):** Audiencia propia por organización (respetando opt-in LFPDPPP), filtros por eventos asistidos, ciudad, gasto total y categoría, con envío de campañas de preventa por Email (Resend/canal marketing separado) y WhatsApp Business Cloud API (facturado al promotor con recarga de créditos).
- **Criterios de aceptación:**
  1. En pruebas con Brave Shields activado (bloqueando `fbevents.js`), el evento `Purchase` llega al Events Manager de Meta vía CAPI con Event Match Quality `>=7.5/10` y `0` duplicaciones cuando el pixel sí carga.

### `RF-12` — App Móvil Staff Offline-First (`eventos.now Staff` iOS/Android) (`P0`)
- **Descripción:** Aplicación nativa en **React Native + Expo** optimizada para control de acceso de alta velocidad en condiciones hostiles de red e iluminación.
- **Reglas de negocio:**
  - **Acceso rápido sin fricción:** El supervisor genera en Studio un **Código de Acceso de Evento** (6 caracteres + QR de configuración con vigencia acotada a `starts_at - 12h` hasta `ends_at + 12h` y rol específico: `door_only` o `bar_cashless`). El staff entra escaneando el QR de configuración sin crear cuenta.
  - **Descarga de manifiesto y operación 100% Offline:** Descarga llave pública `Ed25519` del evento + snapshot comprimido de boletos válidos, revocados y lista de cortesías a **`expo-sqlite` (modo WAL)**.
  - **Escaneo a 30–60 FPS (`react-native-vision-camera`):** Feedback visual a pantalla completa (Verde = Válido + nombre + tipo de boleto/mesa; Amarillo = Cortesía/Re-ingreso; Rojo = Ya escaneado con hora/dispositivo o Revocado/Falso) + sonido + vibración háptica diferenciada + linterna táctil.
  - **Sincronización delta multi-puerta:** Cada `3–5s` en online (y drenaje automático en lote al recuperar señal) con resolución determinista de conflictos (primer timestamp de escaneo gana y alerta al supervisor si hay intento de doble ingreso desde otra puerta).
- **Criterios de aceptación:**
  1. Con el teléfono en **Modo Avión**, escanea y valida un boleto auténtico recién comprado (incluso antes de la última sincronización gracias a `Ed25519`) en `<50ms` y rechaza cualquier QR manipulado o de otro evento.
  2. Soporta `2,500+` escaneos continuos en una jornada de 8 horas sin fugas de memoria ni caídas de cámara.

### `RF-13` — Módulo Cashless QR de Circuito Cerrado (`P2`)
- **Descripción:** Cartera digital sin pulseras RFID embebida en el mismo QR del boleto, diseñada como **circuito cerrado de evento único** para cumplir con el marco regulatorio mexicano (evitando clasificación como IFPE/CNBV).
- **Reglas de negocio:**
  - **Pre-recarga online:** Desde 72h antes del evento, el asistente recarga saldo a su boleto específico con Apple Pay, tarjeta o SPEI (sin filas en cajas de recarga en el venue). También se soporta recarga en caja física del evento (efectivo/terminal) desde la app Staff.
  - **Cobro en barra (`<20ms` en PoP MX):** El staff selecciona productos de un menú rápido en la app Staff, escanea el QR del boleto y el sistema ejecuta un débito atómico contra `CashlessEventDO` (con `idempotency_key` único por operación para impedir cobros dobles ante reintentos de red) y replica el asiento inmutable en `cashless_ledger_entries` en PostgreSQL.
  - **Degradación controlada ante caída de internet:** Si una barra pierde conexión, opera contra la última foto de saldo sincronizada con un **tope máximo de contingencia configurable por evento** (ej. `$300 MXN` y máx. 2 cobros offline por QR sin re-sincronizar) firmados con `device_sig`.
  - **Cierre y Auto-Refund (`CashlessCloseoutWorkflow`):** A las `48h` del fin del evento, todo saldo remanente se reembolsa automáticamente al método de pago original (o vía SPEI/solicitud 1-clic para recargas en efectivo), cerrando el saldo del evento a `$0.00`.
- **Criterios de aceptación:**
  1. Ninguna operación online puede dejar un `cached_balance_cents < 0` (protegido en DO SQLite + `CHECK` en PostgreSQL).
  2. Reenviar 5 veces la misma petición de cobro por microcorte de señal solo descuenta 1 vez gracias a `UNIQUE(wallet_id, idempotency_key)`.

### `RF-14` — Copiloto IA Operativo para Promotores (`P2`)
- **Descripción:** Automatizaciones de IA con ROI inmediato dentro del Promoter Studio (ejecutadas vía Cloudflare AI Gateway / Workers AI / Vision LLM).
- **Capacidades:**
  1. **Flyer-to-Event:** El promotor sube el póster del show y la IA extrae automáticamente título, fecha/hora, venue, lineup de artistas, ciudad, categoría y borrador de descripción SEO en `<5s`.
  2. **Pricing & Sell-Out Insights:** Alertas proactivas cuando una fase va camino a agotarse antes de tiempo o cuando la velocidad de venta cae respecto al histórico del promotor.
  3. **Detector de Anomalías:** Señales tempranas de *card testing*, abuso de códigos promocionales o picos atípicos de cortesías por miembro del equipo.

---

## 5. Requisitos No Funcionales (RNF) y SLOs

| Dimensión | Métrica / SLO Objetivo | Mecanismo de Verificación |
| :--- | :--- | :--- |
| **Disponibilidad Global** | **`99.95%`** mensual (`<=21.6 min` downtime/mes); **`99.99%`** en ventanas de drops anunciados | Monitoreo sintético desde CDMX/MTY/GDL + alertas PagerDuty/Slack |
| **Latencia Storefront y CWV (México)** | `TTFB p95 < 50ms` (edge cache hit) · `< 150ms` (cache miss SSR) · `LCP < 1.2s` en 4G · `INP < 100ms` · `CLS = 0.00` · `bfcache` habilitado (cero `no-store` público) | Cloudflare Web Analytics + **`web-vitals/attribution`** (`onINP` + Long Animation Frames API vía `sendBeacon`) + Lighthouse CI; flyer LCP en SSR `<img>` con `fetchpriority="high"` (nunca `loading="lazy"`), `fetchpriority="low"` solo en slides ocultos sobre el pliegue, `content-visibility: auto` + `contain-intrinsic-size` en feeds largos off-screen y `scheduler.yield()` (`>50ms`) / Web Workers (`>250ms`) |
| **Presupuesto de Assets Públicos** | HTML SSR `< 45 KB` gzip · JS inicial `< 60 KB` gzip · CSS inicial `< 25 KB` gzip (PixiJS y phone-input lazy-loaded) | Gate automático en CI (`size-limit` / Vite bundle analyzer) |
| **Latencia Operaciones Críticas** | Lock asiento/mesa `p95 < 80ms` en MX · Búsqueda `< 25ms` engine (`< 80ms` E2E) · Débito Cashless online `< 60ms` en MX | Cloudflare Workers Traces + k6 desde nodos MX |
| **Escalabilidad en Drops** | Absorber **`50,000` usuarios concurrentes en `60s`** sin degradar el resto de eventos de la plataforma | Pruebas de carga k6 + arquitectura Two-Tier Sharded DOs |
| **Integridad de Inventario y Dinero** | **`0%`** sobreventa · **`0`** discrepancias de centavos · **`0`** cobros duplicados por webhooks/reintentos | Tests de propiedad en `ticketing-domain` + constraints DB + caos testing |
| **Seguridad y Privacidad** | OWASP ASVS L2, TLS 1.3, cifrado AES-GCM en secretos de terceros, RLS estricto en Postgres, cumplimiento LFPDPPP | Auditoría automatizada + tests de aislamiento multi-tenant en CI |
| **Accesibilidad** | **WCAG 2.2 Nivel AA** en todo flujo público y checkout (incluyendo fallback accesible del mapa de asientos, `<meta name="text-scale" content="scale">`, resize `200%` y reflow `320px` sin `overflow-x: hidden` en raíz, targets `>= 24×24px` / `>= 44×44px` táctil `2.5.8` y `scroll-padding-*` `2.4.11`) | axe-core en Playwright E2E + navegación solo por teclado + pruebas manuales con VoiceOver/TalkBack |
| **Recuperación ante Desastres** | `RPO <= 5 min` (PITR PostgreSQL) · `RTO <= 30 min` · `0` pérdida de transacciones confirmadas | Backups PITR verificados mensualmente + replay desde Postgres a DOs |

---

## 6. Identidad Oficial v2.2.0, Design System `@eventos/ui` y Movimiento Dual Mode

Para diferenciarnos legal y estéticamente de `shows.link` (prohibiendo expresamente `.corner-cut` biselado a 45° y el morado `#837dff`), `eventos.now` adopta la **Identidad Oficial v2.2.0 (`El Timbre`)** ([`docs/brand/BRAND-IDENTITY.md`](../brand/BRAND-IDENTITY.md), [`ADR-012`](../adr/ADR-012-brand-v2-design-system-and-dual-mode-motion.md) y [`DESIGN.md`](../../DESIGN.md)), ya implementada y verificada en [`packages/ui`](../../packages/ui/AGENTS.md) (`60` archivos de componentes atómicos, `29/29` tests unitarios, CSS core **`8.66 kB` / `8.45 KiB` gzip**, techo `< 15 KB` librería / `<= 25 KB` Storefront total):

1. **Superficies Monocromas OLED + Alabastro Claro (`light-dark()` + `color-scheme`) y Signal Green Racionado:**
   - **Modo OLED Oscuro (Default Storefront & Staff):** Fondo negro OLED (`#000000`, obsidiana de marca `#070708`) con contenedores escalonados M3 (`#09090b → #101012 → #17171a → #202024 → #28282d`), bordes hairline `oklch(1 0 0 / 11%)` y CTA primario monocromo invertido (`#ffffff` con tinta `#0a0a0c`).
   - **Modo Claro Alabastro:** Fondo `#fbf9fc` (tiza `#f2f0ea`) con CTA negro puro (`#0a0a0c`), bordes `oklch(0 0 0 / 9%)`.
   - **Signal Green (`#00C853` oscuro / `#00A846` gráfico claro / `#008A38` texto claro AA `4.65:1`):** Reservado exclusivamente al punto cuadrado-redondeado `.now` (`rx = 22%`), señales en vivo (`liveDot`), ahorro SPEI, estados confirmados y sellos autorizados (`<= 5%` del área visible). Halos ambientales por flyer (`AmbientBackground`) acotados estrictamente a `<= 24%` de opacidad.
2. **Activos Oficiales de Marca e Isologo Hueco `100×64` (`El Timbre`):**
   - `<BrandLogo />` implementa las **7 variantes oficiales** con centro hueco inmutable (`horizontal`, `stacked`, `wordmark`, `mark`, `studio`, `staff`, `powered-by`), usadas por defecto en `TopNavbar`, `SiteFooter`, Studio y Staff.
   - `<TrustTierBadge />` (GRA-40 Tiers 1–3 en `pill` y `card`), `<EmptyState />` con las **4 ilustraciones SVG oficiales** (`no-tickets`, `no-results`, `404`, `offline-retry`, `< 1.2 KB` c/u), y `<TicketPass />` con **3D hover tilt/glare** y los **5 sellos oficiales** (`ESCANEADO`, `CORTESÍA`, `MESA VIP`, `TRANSFERIDO`, `REVOCADO`).
   - Radios táctiles en escala `rem` (`0.75rem` squircle, `1rem` inputs, `1.5rem` tarjetas, `2rem` modales), *shape morph* en `NavRail` + `MobileDock` flotante y muescas *ticket notches* reservadas exclusivamente a boletos emitidos y resúmenes de compra.
3. **Sistema Tipográfico Oficial (3 Familias SIL OFL en Escala `rem`):**
   - **Display de Marca (`--ev-font-display`):** **`Unbounded`** (`400`/`700`) — exclusiva para wordmark, encabezados display de marca y sellos de boletos.
   - **UI & Lectura (`--ev-font-sans`):** **`DM Sans`** — tracking ajustado en titulares, `text-wrap: balance` en `h1–h3`, `text-wrap: pretty` en `p/li`.
   - **Datos, Dinero & Códigos (`--ev-font-mono`):** **`Geist Mono`** con `font-variant-numeric: tabular-nums` obligatorio en precios, totales, OTP, conteos regresivos y seriales QR.
   - **Escala nativa del SO:** `<meta name="text-scale" content="scale">` sin sobrescribir `font-size` en `:root`/`html`.
4. **Primitivos Web Nativos, Port Quirúrgico `devand-ui` y Movimiento Dual Mode (`--ev-motion-scale`):**
   - **Modales, Sheets y Popovers Nativos (9 físicas conscientes de `originEl`):** `<dialog>.showModal()` (sin `role="dialog"` ni focus traps manuales), `closedby="any"` + fallback pointer, bloqueo de scroll CSS (`overscroll-behavior: contain` — **prohibido** `overflow: hidden`/`position: fixed` en `html`/`body`), con variantes `fade-scale`, `spring-pop`, `radial-origin`, `flip-morph`, `flow-in-blur` (`blur <= 10px`), `sheet-slide` (arrastre 1:1 + `snapPoints: ["half", "full"]` + handle accesible `>= 44px`), `danger-pop`, `liquid-goo` (singleton `<svg id="ev-liquid-goo">` bajo demanda, desactivado en reduced motion) e `instant-kbd` (`0ms` en Studio). Menús contextuales translúcidos (`PopoverMenu variant="translucent"`), tooltips y `Toaster` consciente de `dialog:modal` usan **`popover`** nativo; acordeones usan `<details>::details-content`.
   - **Controles Táctiles y Microinteracciones de Boletería:** 7 variantes de `Button` + `depth="bright"|"cap"` + `asyncState` cero-CLS, `HoldConfirmButton` (reembolsos/cancelaciones críticas), `SplitButton`, `IconSwapButton`, `Input` `surfaceStyle="elevated"|"filled"|"glass"` + `:autofill` sin saltos, `Slider` magnético (`snapPoints`), `SkeletonHost` (`aria-busy` + `inert`), `SlotText` (`Intl.Segmenter`), `ChoiceGroup` con overshoot spring, `Tabs` deslizantes, `TopNavbar` con `stickyFold` y **View Transitions** limpiando `view-transition-name` en `finished.finally()` para preservar `bfcache` y enrutar foco al heading destino (`tabindex="-1"`).
   - **Dual Mode `--ev-motion-scale` y Accesibilidad WCAG 2.2 AA:** `--ev-motion-scale: 1` en `web-storefront`, `0` en `web-studio` (`data-motion="studio"`) y `0` bajo `@media (prefers-reduced-motion: reduce)`; `:hover` encapsulado en `@media (hover: hover) and (pointer: fine)`; targets `>= 44×44px` en `pointer: coarse`; `touch-action` por eje (`none` solo en `PixiJS`); `:focus-visible` `>= 3:1` con soporte `forced-colors`. Ver mapa completo pantalla por pantalla en [frontend-routes-and-ui-map.md](../architecture/frontend-routes-and-ui-map.md).

---

## 7. Modelo de Negocio, Tarifas y Economía Unitaria

### 7.1 Estructura de Ingresos
1. **Core Transaccional (Boletería No Custodia):**
   - Boletos generales/numerados: **`5.00% + $5.00 MXN`** (+ IVA `16%` sobre comisión tecnológica).
   - Mesas VIP (`>= $1,500 MXN`): **`3.00% + $5.00 MXN`** (+ IVA `16%`).
   - Boletos gratuitos / cortesías: **`$0.00 MXN`** (motor de adquisición PLG).
2. **Reventa Oficial (`P1`):** Tarifa de re-emisión transparente al comprador (`5%` del precio de reventa) + protección antifraude.
3. **Módulo Cashless QR (`P2`):** Tarifa de activación por evento o `%` reducido (`1.5%–2.5%`) sobre recargas/consumo procesado.
4. **Add-ons B2B (`P1`/`P2`):** Paquetes de créditos WhatsApp Marketing (margen sobre costo Meta `$0.0397 USD/msg`), dominios personalizados de alto volumen y servicios presenciales (soporte en puerta / taquilla).

### 7.2 Economía Unitaria Transparente por Transacción (MXN)
*(Ejemplo cuando `fee_bearer = buyer`; el organizador recibe el 100% del valor nominal al instante)*

| Caso de Uso | Nominal | Comisión `eventos.now` | Procesamiento Base | IVA `16%` (sobre comisiones) | Total Comprador | % Efectivo Total | Ventaja vs Competencia |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **Boleto Club (`$500`) — Tarjeta** | `$500.00` | `$30.00` | `$21.00` *(Stripe)* | `$8.16` | **`$559.16`** | `11.83%` | Debajo de Boletia/Passline (`~15–16%`) y Ticketmaster (`~29%`) |
| **Concierto (`$1,000`) — Tarjeta** | `$1,000.00` | `$55.00` | `$39.00` *(Stripe)* | `$15.04` | **`$1,109.04`** | `10.90%` | 100% desglosado + Apple Pay 1-Tap |
| **Concierto (`$1,000`) — SPEI** | `$1,000.00` | `$55.00` | **`$7.00`** *(SPEI)* | `$9.92` | **`$1,071.92`** | **`7.19%`** | **Ahorra `$32+ MXN` frente a `shows.link` (`$1,104.40`)** |
| **Mesa VIP (`$10,000`) — Tarjeta** | `$10,000.00` | `$305.00` | `$363.00` *(Stripe)* | `$106.88` | **`$10,774.88`** | `7.75%` | Carrito mixto + mapa interactivo |
| **Mesa VIP (`$10,000`) — SPEI** | `$10,000.00` | `$305.00` | **`$7.00`** *(SPEI)* | `$49.92` | **`$10,361.92`** | **`3.62%`** | **Diferenciador brutal VIP: ahorra `$413 MXN` por mesa** |

### 7.3 Proyección Margen de Software (Escala 100,000 boletos pagados/mes)
- Ticket promedio conservador: `$650 MXN` → Ingreso bruto de comisión tecnológica `eventos.now`: `~$37.50 MXN/boleto` = **`$3,750,000 MXN/mes` (`~$190,000 USD/mes`)**.
- Costo total estimado de infraestructura Cloudflare-Native + Postgres + Search + Comms (incluyendo `Better Auth` `$0/MAU` y `Cloudflare Email Service`): **`$330 – $665 USD/mes`** (detallado en [Infraestructura Cloudflare](../infrastructure/cloudflare-infrastructure.md)).
- **Costo de infraestructura por boleto emitido:** **`$0.003 – $0.007 USD`** (`~$0.06 – $0.14 MXN`), generando un **margen bruto de infraestructura > 99.6%**.

---

## 8. Compliance Legal, Fiscal y Regulatorio (México — Bloqueantes de Fase 0)

| Marco Legal | Obligación / Riesgo | Diseño de Cumplimiento en `eventos.now` |
| :--- | :--- | :--- |
| **SAT — Plataformas Tecnológicas (`Art. 113-A LISR`, `Art. 18-J LIVA`)** | Si la plataforma recauda y custodia dinero por cuenta de terceros, debe retener `2.5% ISR + 8% IVA` (con RFC) o `20% ISR + 16% IVA` (sin RFC) y emitir CFDI de retenciones. | Modelo estrictamente **no custodio** (`Stripe Connect Direct Charges` + `Mercado Pago Split`) donde el comercio conectado cobra directamente y `eventos.now` solo percibe y factura CFDI 4.0 por su comisión tecnológica (`+ IVA 16%`). **Gate obligatorio Fase 0:** dictamen fiscal escrito validando Stripe Connect Direct Charges vs MP Split en México. |
| **CNBV — Ley Fintech (IFPE)** | Un monedero digital recargable multi-comercio o persistente puede considerarse emisión de fondos de pago electrónico regulada por CNBV. | **Cashless QR (`P2`) diseñado estrictamente como circuito cerrado de un solo evento:** el saldo vive ligado a un `ticket_id` de un show único, no es transferible entre organizadores ni fuera del evento, y el remanente se devuelve automáticamente al cerrar el show (`<=48h`). Validación legal previa al inicio de Fase 3. |
| **PROFECO — Transparencia y Cancelaciones** | Prohibición de *drip pricing* (cargos sorpresa) y obligación de identificar claramente al responsable del evento y política de reembolsos. | Desglose explícito de todos los cargos e IVA `16%` desde el resumen del carrito antes de solicitar pago; exhibición prominente de la razón social del organizador responsable y términos de cancelación (`<=30` días naturales). |
| **LFPDPPP — Protección de Datos Personales** | Protección de PII (nombre, email, teléfono, INE/RFC en KYC) y derechos ARCO. | Aviso de privacidad diferenciado (plataforma vs organizador), opt-in explícito para comunicaciones de marketing del promotor, cifrado en tránsito/reposo, minimización de PII en logs y ruta planificada de residencia de datos en México (`AWS RDS mx-central-1 Querétaro`). |

---

## 9. Métricas de Éxito (KPIs)

| Categoría | Métrica | Meta Fase 1 (Mes 3) | Meta Fase 2 (Mes 6) | Meta Fase 3 (Mes 12) |
| :--- | :--- | :---: | :---: | :---: |
| **North Star** | **Boletos emitidos y escaneados/mes (GMV verificado)** | `10,000` | `50,000` | `200,000+` |
| **Conversión B2C** | Conversión `View Event → Purchase` en tráfico móvil | `>= 6.5%` | `>= 8.5%` | `>= 10%` |
| **Velocidad Checkout** | Tiempo mediano desde "Comprar" hasta QR emitido | `< 35s` | `< 18s` *(Apple Pay)* | `< 15s` |
| **Adopción B2B** | Organizaciones activas publicando >=1 show/mes | `25` | `150` | `600+` |
| **Retención B2B** | Retención mensual de promotores recurrentes (M3) | `>= 70%` | `>= 80%` | `>= 85%` |
| **Confiabilidad** | Tasa de sobreventa / error de centavos / incidentes de puerta | `0%` | `0%` | `0%` |
| **Atribución Ads** | Event Match Quality promedio Meta CAPI | N/A | `>= 8.0 / 10` | `>= 8.5 / 10` |
| **Viralidad Orgánica** | % de compradores que generan `storyShare` o tráfico atribuido a RPs | `>= 12%` | `>= 22%` | `>= 30%` |

---

## 10. Roadmap de Ejecución y Fuera de Alcance por Fase

| Fase | Ventana | Entregables Clave | Criterio de Salida (Go-Live Gate) | Fuera de Alcance en Esta Fase |
| :--- | :---: | :--- | :--- | :--- |
| **Fase 0: Cimientos, Harness & Compliance** | Semanas 1–2 | **`S0-000` (✅ Completado):** Design System `@eventos/ui` v2.2.0 (`60` primitivos + Marca oficial + físicas `devand-ui` + `8.66 kB` gzip CSS core + `29/29` tests). **Por ejecutar (`S0-001`–`S0-005`):** Monorepo Turborepo, Harness agéntico y sensores mecánicos `<10s` (ADR-011), `packages/ticketing-domain` (centavos/IVA + Ed25519), esquema PostgreSQL + RLS, infraestructura Cloudflare base (`dev/staging`), **5 Golden Paths**, cuentas Stripe Connect + MP + Apple Dev + Meta WA y dictamen fiscal SAT. | Harness 100% verde (`check:fast <10s`, `test:invariants`, `dev:smoke`, `size-limit`); 100% cobertura tarifas/QR; entornos CI/CD desplegando en `<60s`; validación legal SAT completada; `S0-000`..`S0-005` con `passes: true` en `feature_list.json`. | Venta pública en producción y ejecución paralela multi-agente antes de validar el bucle de 1 agente. |
| **Fase 1: MVP Vendible (`P0`)** | Semanas 3–10 | Storefront SEO programático + Edge Cache + Meilisearch; Evento con fases/2x1/promos/cortesías/carrito mixto; Checkout Guest + Stripe Connect (Card/Apple Pay/Google Pay/SPEI) + Mercado Pago Split; Better Auth (Apple/Google/Passkeys/Email OTP); Onboarding Tier 1/2 + Promoter Studio core + RPs v1; QR `Ed25519` + Canvas `ticketShare`/`storyShare`; App Staff Expo v1 offline. | 3 eventos reales vendidos y escaneados en puerta en producción; `TTFB < 60ms` MX; `0` sobreventa; `0` discrepancias contables. | Mapas interactivos de asientos (`PixiJS`), Waiting Room, Apple/Google Wallet, Reventa, Cashless QR, Copiloto IA. |
| **Fase 2: Diferenciadores 10× (`P1`)** | Semanas 11–18 | Motor `PixiJS v8` + Sharded DOs (asientos numerados + mesas VIP en vivo + editor visual de venues); Waiting Room distribuida para drops 50k/60s; Apple Wallet `.pkpass` + Google Wallet; Meta CAPI + TikTok Events API deduplicado; Waitlist + Transferencia + Reventa *face-value cap*; CRM WhatsApp Cloud API + dominios custom (`CF for SaaS`). | Evento sentado de `2,000+` localidades + drop simulado de `10,000+` concurrentes en producción sin degradación; CAPI EMQ `>= 8.0`. | Cashless QR en barras, Taquilla con hardware térmico, Copiloto IA. |
| **Fase 3: Cashless QR, Taquilla & IA (`P2`)** | Semanas 19–26 | Cashless QR circuito cerrado (`CashlessEventDO`, pre-recarga online, POS barra en Expo con tope offline, `CashlessCloseoutWorkflow` auto-refund 48h); Taquilla presencial (Tap-to-Pay / impresión térmica); Copiloto IA (Flyer-to-Event, alertas pricing/fraude); Migración opcional de Postgres a `AWS RDS mx-central-1` (Querétaro) y núcleo financiero Rust/WASM si auditoría lo solicita. | Festival real de `3,000+` asistentes operando puerta + barras Cashless QR + taquilla con conciliación cerrada en `<24h`. | Expansión fuera de LATAM/US. |
