# Plan Maestro de Identidad Gráfica y Catálogo de Activos — `eventos.now`

> **Versión:** `1.0.0` · **Fecha:** 9 de diciembre de 2026  
> **Base estratégica:** [`COMPETITIVE-BRAND-AUDIT-shows-link.md`](./COMPETITIVE-BRAND-AUDIT-shows-link.md) · [`PRD-eventos-now.md`](../prd/PRD-eventos-now.md) · [`ADR-007`](../adr/ADR-007-offline-first-access-and-cashless-qr.md) · [`ADR-008`](../adr/ADR-008-search-seo-edge-caching-and-media.md) · [`ADR-009`](../adr/ADR-009-async-workflows-messaging-and-capi.md)

---

## 1. Resumen del Inventario (`68` Activos en `10` Dominios)

| # | Dominio Gráfico | Total Activos | P0 (MVP) | P1 (10×) | P2 (Escala) | Motor Principal de Producción |
| :---: | :--- | :---: | :---: | :---: | :---: | :--- |
| **D1** | Sistema de Marca Core y Kit `/logos` | `10` | `8` | `2` | `0` | SVG vectorial `<path>` + PNG transparente |
| **D2** | Web Head, Favicons, PWA & Social OG Dinámicos | `9` | `6` | `3` | `0` | SVG adaptativo + Edge Satori/WASM (`1200×630`) |
| **D3** | Boletos, Wallets Nativos y Motores Virales (`Canvas`) | `9` | `4` | `5` | `0` | `OffscreenCanvas` + Apple `.pkpass` + Google Wallet |
| **D4** | Storefront UI, Mapas `PixiJS`, Waiting Room y Estados | `9` | `5` | `4` | `0` | SVG `<3 KB` + CSS `@eventos/ui` + sprites WebGL |
| **D5** | Sub-Identidades (`Studio`, `Staff`, RPs, Trust Tiers) | `6` | `4` | `2` | `0` | SVG vectorial + badges UI |
| **D6** | Páginas B2B (`/promoters`, `/fees`, `/cashless`, `/staff-app`) y `/presskit` | `8` | `5` | `2` | `1` | Foto editorial / Nano Banana + Mockups UI + PDF |
| **D7** | Mensajería Transaccional (Email, WhatsApp, Comprobantes) | `4` | `2` | `2` | `0` | HTML/PNG retina + Meta WhatsApp Cloud |
| **D8** | Tiendas Móviles (`App Store` & `Google Play` — Staff App) | `4` | `4` | `0` | `0` | PNG alta resolución + Expo Splash/Adaptive Icons |
| **D9** | Kit Físico de Venue, Puerta, Taquilla y Barra Cashless | `5` | `2` | `1` | `2` | PDF CMYK/vector imprimible + térmico 1-tinta |
| **D10** | Dirección Fotográfica, Ads (Meta/TikTok) y OOH Urbano | `4` | `1` | `2` | `1` | Foto real en eventos piloto + Nano Banana + Templates |
| — | **TOTAL** | **`68`** | **`41`** | **`23`** | **`4`** | — |

---

## 2. Catálogo Detallado por Dominio (`GRA-01` a `GRA-68`)

> **Leyenda de Ventaja Competitiva:**  
> `= Paridad` (existe en `shows.link`, debemos superarlo en craft) · `★ 10× Ventaja` (`shows.link` no lo tiene o está incompleto)

### Dominio 1 — Sistema de Marca Core y Kit `/logos` (Descarga para Promotores y Prensa)
*Clave comercial: cada promotor que pega nuestro logo en su flyer de Instagram distribuye gratis la marca `eventos.now`.*

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-01` | **Emblema / Isotipo maestro** (Dark, Light, Accent, Mono 1-tinta) | Navbar, avatares, flyers chicos, sellos | `SVG` (`viewBox 64×64`) + `PNG` `1024×1024` RGBA | Vector SVG | `P0` | `★ 10×` *(solo dan lockup PNG)* |
| `GRA-02` | **Wordmark solo letras** (`eventos.now` Dark, Light, Mono) | Headers editoriales, watermarks, footers | `SVG` (`<path>` sin fuente) + `PNG` `2400×480` RGBA | Vector SVG | `P0` | `★ 10×` |
| `GRA-03` | **Lockup Horizontal** (`[icono] eventos.now` — 6 variantes color/polaridad) | Storefront, flyers, prensa, decks | `SVG` + `PNG` `2800×640` RGBA (`6` variantes estilo `/logos`) | Vector SVG | `P0` | `= Paridad` *(+SVG incluido)* |
| `GRA-04` | **Lockup Vertical / Stacked** (Dark, Light, Mono) | Posters OOH, tote bags, splash screens, LEDs | `SVG` + `PNG` `1440×1280` RGBA | Vector SVG | `P0` | `★ 10×` |
| `GRA-05` | **Badges Co-Branding para Flyers de Promotores** (`"Boletos en eventos.now"` / `"Tickets en eventos.now"`) | Esquinas inferiores de flyers en IG/TikTok | `SVG` + `PNG` transparente (versión píldora oscura, clara y transparente) | Vector SVG | `P0` | `★ 10×` |
| `GRA-06` | **Paquete ZIP `eventos-now-brand-kit.zip`** en `/logos` | Página pública `/logos` | `.zip` con carpetas `svg/`, `png/`, `flyer-badges/` + `README-uso.pdf` | Build script | `P0` | `= Paridad` *(más completo)* |
| `GRA-07` | **Manual Visual + Reglas de Uso (`/logos` + `BRAND-IDENTITY.md`)** | Equipo interno, agencias, prensa | Área de resguardo, tamaños mínimos, usos prohibidos, tokens OKLCH/Hex | Docs + SVG | `P0` | `★ 10×` |
| `GRA-08` | **Componente React `<BrandLogo />`** en `@eventos/ui` | `web-storefront` y `web-studio` | `<1.5 KB` gzip, soporta `mark \| wordmark \| horizontal \| stacked` + `currentColor` | Código TSX | `P0` | `★ 10×` |
| `GRA-09` | **Animated Logo Stinger / Intro (`3s`)** | Reels, anuncios Meta/TikTok, pantallas de festival | `MP4` `1080×1920` y `1920×1080` + `Lottie`/`CSS` | Motion / GPU | `P1` | `★ 10×` |
| `GRA-10` | **Marca Co-Branded para Dominios Custom (`Powered by eventos.now`)** | Footer discreto en `tickets.tuclub.mx` (CF for SaaS) | Micro-badge `SVG` `14px` alto, monocromo sutil | Vector SVG | `P1` | `★ 10×` |

---

### Dominio 2 — Web Head, Favicons, PWA & Social OG Dinámicos (`Edge`)
*Clave viral: el 70%+ del tráfico B2C llega por links compartidos en WhatsApp, Instagram DMs y grupos.*

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-11` | **Favicon SVG adaptativo (`prefers-color-scheme`)** + fallback `favicon.ico` (`16/32px`) | Pestañas navegador Storefront y Studio | `SVG` `<1.5 KB` + `ICO` + `PNG` `32×32` | Vector SVG | `P0` | `= Paridad` *(+adaptativo)* |
| `GRA-12` | **Apple Touch Icon & PWA Manifest Icons** | Pantalla de inicio iOS/Android, `manifest.webmanifest` | `180×180`, `192×192`, `512×512` + `512×512 maskable` (`safe zone 80%`) | PNG desde SVG | `P0` | `★ 10×` *(sin manifest)* |
| `GRA-13` | **OG Card Maestra Home (`/`)** | Compartir `eventos.now` en WhatsApp/X/LinkedIn | `1200×630` `PNG/WebP` (`<180 KB`) — OLED + claim + marca | Diseño / Edge | `P0` | `= Paridad` |
| `GRA-14` | **OG Card B2B (`/promoters`, `/fees`, `/cashless`, `/staff-app`)** | Links comerciales enviados a promotores por WA | `1200×630` dedicado por página (`4` variantes con KPI/mensaje específico) | Diseño / Edge | `P0` | `★ 10×` *(solo tienen 1 en `/promoters`)* |
| `GRA-15` | **Motor Dynamic OG Card de Evento (`/og/e/{slug}.png`)** | Preview al compartir `/e/{slug}` en WA/IG/X | `1200×630` generado en Cloudflare Worker (`Satori`/WASM + caché R2): flyer + halo + título + fecha/ciudad + precio desde + `eventos.now` | Programático Edge | `P0` | `★ 10×` *(usan flyer crudo)* |
| `GRA-16` | **Motor Dynamic OG Card de Organizador (`/og/o/{slug}.png`)** | Preview al compartir `/o/{org_slug}` | `1200×630` Edge: avatar + nombre + badge verificado + `"183 shows · Próximas fechas"` + marca | Programático Edge | `P0` | `★ 10×` *(usan avatar crudo)* |
| `GRA-17` | **Motor Dynamic OG Card Taxonomía SEO (`/og/{city}/{cat}.png`)** | Preview de `/cdmx`, `/monterrey`, `/queretaro/electronica` | `1200×630` Edge: collage 3 flyers activos + titular `"Qué hacer en CDMX esta semana"` + marca | Programático Edge | `P1` | `★ 10×` |
| `GRA-18` | **Dynamic OG Card de Link RP (`/r/{code}`)** | Links compartidos por embajadores en grupos WA | `1200×630` Edge: card del evento + badge discreto `"Invitación de @mateo"` | Programático Edge | `P1` | `★ 10×` |
| `GRA-19` | **Dynamic OG Card de Presskit y Logos** | Links enviados a prensa, venues y aliados | `1200×630` editorial con portada del Presskit | Diseño / Edge | `P1` | `★ 10×` |

---

### Dominio 3 — Boletos Digitales, Wallets Nativos y Motores Virales (`OffscreenCanvas`)
*Clave de retención y viralidad orgánica (`12%–30%` share rate objetivo en PRD §9).*

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-20` | **Plantilla `ticketShare` PNG (Talón Digital)** | Descarga/compartir tras compra (`OffscreenCanvas`) | `1080×1350` (4:5) — muescas semicirculares laterales, flyer, titular, fase/mesa, QR `Ed25519` alta legibilidad, precio/folio `Geist Mono`, marca `eventos.now` | Programático Canvas 2D | `P0` | `= Paridad` *(mejor estética stub)* |
| `GRA-21` | **Sellos Dinámicos sobre Boleto (`ESCANEADO`, `CORTESÍA`, `MESA VIP`, `TRANSFERIDO`, `REVOCADO`)** | Overlay en Web Ticket + `ticketShare` PNG | Insignias geométricas con textura de sello/borde hairline (`SVG`/Canvas) | Vector + Canvas | `P0` | `★ 10×` |
| `GRA-22` | **Plantilla `storyShare` Instagram / TikTok Stories** | Botón `"Compartir en Story"` en evento y post-compra | `1080×1920` (9:16) respetando zonas seguras IG/TikTok (top `250px`, bottom `340px`), halo ambiental por flyer, collage lineup hasta 5 artistas + `+N`, flip-countdown `Geist Mono`, firma `eventos.now` + `?rp=` | Programático Canvas 2D | `P0` | `= Paridad` *(más limpio + RP)* |
| `GRA-23` | **Boleto Web Interactivo (`/tickets/{id}`)** | Pantalla de acceso en fila sin app | Tarjeta OLED táctil con muescas, brillo alto en zona QR (fondo blanco `#FFFFFF` con quiet-zone `>=4` módulos), botón Wallet y toggle brillo máximo | CSS/UI `@eventos/ui` | `P0` | `= Paridad` |
| `GRA-24` | **Apple Wallet `.pkpass` — Asset Bundle Oficial** | Pases nativos iOS en pantalla bloqueada | `icon.png` (`29/58/87px`), `logo.png` (`160×50` @1x/2x/3x), `strip.png` (`375×98` @1x/2x/3x) o `thumbnail` (`90×90` @1x/2x/3x) + fondo/tinta calibrados por contraste WCAG | Vector + Pipeline R2 | `P1` | `★ 10×` *(no tienen)* |
| `GRA-25` | **Google Wallet `EventTicketObject` — Asset Bundle** | Pases nativos Android | `logo` (`660×660` circular safe-zone), `heroImage` (`1032×336` strip derivado del flyer) + color hex temático | Vector + Pipeline R2 | `P1` | `★ 10×` *(no tienen)* |
| `GRA-26` | **Botones Oficiales Localizados *"Agregar a Apple Wallet"* y *"Agregar a Google Wallet"*** | Confirmación de compra, `/tickets` y correos | SVGs oficiales conforme a guías de Apple/Google en español MX | Oficial SVG | `P1` | `★ 10×` |
| `GRA-27` | **PDF Imprimible / Taquilla (`A4` / `80mm` térmico)** | Respaldo descargable en correo y taquilla Box Office | Layout monocromo 100% vector (cero tintas de fondo para ahorrar tóner/papel térmico) con QR `Ed25519` | Template PDF | `P1` | `★ 10×` |
| `GRA-28` | **Tarjeta de Transferencia / Reventa Oficial Verificada** | Flujo enviar boleto a un amigo o listar en reventa *face-value* | Micro-ilustración de rotación de QR + badge `"Precio oficial protegido · Nuevo QR Ed25519"` | Vector SVG | `P1` | `★ 10×` |

---

### Dominio 4 — Storefront UI, Mapas `PixiJS v8`, Waiting Room y Estados Vacíos
*Clave de conversión (`>= 6.5–10%`) y diferenciación visual diaria en producto.*

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-29` | **Set de Insignias de Estado y Urgencia Real** | Cards de catálogo y selector de fases | `En vivo` (punto verde ping), `Últimos`, `Agotado`, `Próximamente`, `2×1`, `Ahorras $X con SPEI`, `Gratis`, `+18` | CSS/UI `@eventos/ui` | `P0` | `= Paridad` *(+SPEI real)* |
| `GRA-30` | **Tira de Métodos de Pago Calibrada (Dark/Light)** | Checkout Guest y `/promoters` | SVGs monocromos/oficiales armonizados (`Apple Pay`, `Google Pay`, `SPEI`, `Visa`, `Mastercard`, `AMEX`, `Mercado Pago`, `OXXO` opcional) — misma altura óptica `20px` | Vector SVG | `P0` | `★ 10×` *(solo MP)* |
| `GRA-31` | **Placeholders & Fallbacks de Imagen Elegantes** | Cuando un artista/venue/organizador aún no sube foto | Patrón arquitectónico monocromo con iniciales `DM Sans` + rejilla sutil OLED (cero siluetas grises genéricas) | SVG / CSS | `P0` | `★ 10×` |
| `GRA-32` | **Micro-Ilustraciones de Estados Vacíos y Errores (`404`, `500`, Sin resultados, Sin boletos)** | Storefront y `/tickets` | `4` SVGs minimalistas línea/talón (`<3 KB` c/u, `currentColor` adaptable Dark/Light): talón roto (`404`), radar sin señal (sin resultados), billetera vacía (sin boletos), reconexión (`500`) | Vector SVG | `P0` | `★ 10×` *(404 plano)* |
| `GRA-33` | **Pantalla `/login` Multi-Método (Passkey FaceID + Apple + Google + OTP)** | Acceso sin contraseñas | Header con emblema + iconografía nítida Passkey/biometría + tarjetas limpias sin fricción | Vector SVG + UI | `P0` | `★ 10×` *(solo Google)* |
| `GRA-34` | **Sistema Visual del Mapa Interactivo `PixiJS v8`** | Selector de asientos numerados y mesas VIP | Paleta semántica accesible (daltonismo-safe con forma + color): Disponible, En tu carrito, En hold (`10m`), Vendido, Accesible silla de ruedas; íconos vectoriales de Escenario, Cabina DJ, Barra, Baños, Entrada, Mesas VIP | Sprites SVG/Atlas | `P1` | `★ 10×` *(su mapa es básico)* |
| `GRA-35` | **Shell Gráfico de Fila Virtual (`Waiting Room` 50k/60s)** | Preventas masivas (HTML ultraligero `<25 KB`) | Estética "puerta de club": halo ambiental del flyer, emblema con pulso vivo, barra de progreso tabular `Geist Mono`, badge `"Turno justo garantizado"` | SVG + CSS mínimo | `P1` | `★ 10×` *(no tienen)* |
| `GRA-36` | **Badges de Categoría y Descubrimiento Local** | Navegación y páginas SEO (`Electrónica`, `Comedia`, `Conciertos`, `Festivales`, `Congresos`, `Teatro`) | Set coherente de íconos (`1.75px` stroke) + micro-cabecera editorial por ciudad (`CDMX`, `GDL`, `MTY`, `QRO`, `Puebla`, `Tulum`, `Mérida`) | Vector SVG | `P1` | `★ 10×` |
| `GRA-37` | **Iconografía de Seguridad & Transparencia PROFECO** | Pie de checkout y `/fees` | Sellos minimalistas `"Cobro directo no custodio"`, `"Desglose IVA 16% incluido"`, `"Firma offline Ed25519"` | Vector SVG | `P1` | `★ 10×` |

---

### Dominio 5 — Sub-Identidades de Producto (`Studio`, `Staff`, RPs y Trust Tiers)
*Clave B2B: separar el mundo del fan del cockpit operativo del promotor.*

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-38` | **Lockup `eventos.now Studio`** | `studio.eventos.now` (sidebar, login B2B, emails B2B) | Emblema + `eventos.now` + pill monospace `STUDIO` (`SVG` Dark/Light) + favicon distinto o acento de barra para distinguir pestañas | Vector SVG | `P0` | `★ 10×` *(Filament genérico)* |
| `GRA-39` | **Lockup e Ícono `eventos.now Staff`** | App Expo, `/staff-app`, gafetes de puerta | Ícono de app invertido (alto contraste blanco sobre pantalla oscura del celular) + lockup `eventos.now STAFF` | Vector SVG | `P0` | `★ 10×` |
| `GRA-40` | **Insignias de Trust Tiers (`Tier 1`, `Tier 2 Verificado`, `Tier 3 Promotor Establecido`)** | Onboarding Self-Serve, Promoter Studio y perfil `/o/{slug}` | 3 micro-badges progresivos (neutro, verificado verde/acento, establecido sólido) para gamificar activación y dar confianza al comprador | Vector SVG | `P0` | `★ 10×` *(onboarding WA)* |
| `GRA-41` | **Estados Vacíos de Onboarding Studio ("Crea tu primer show en 5 min")** | Dashboard vacío, Cortesías vacías, RPs vacíos | 3 ilustraciones técnicas minimalistas estilo blueprint/talón (`<4 KB` SVG c/u) | Vector SVG | `P0` | `★ 10×` |
| `GRA-42` | **Portal de RPs — Tarjeta de Metas y Link Compartible** | Vista del embajador (`/rp/dashboard`) | Barra visual de escalones (`15 boletos → 10% + 2 cortesías`) + tarjeta descargable para compartir en WhatsApp | UI + Canvas | `P1` | `★ 10×` |
| `GRA-43` | **Identidad de Copiloto IA (`Flyer-to-Event`)** | Studio Fase 3 (subir flyer → autocompletar show) | Micro-animación de escaneo geométrico sobre el flyer (sin chispas genéricas ✨ clichés de IA) | CSS / SVG | `P2` | `★ 10×` |

---

### Dominio 6 — Marketing B2B (`/promoters`, `/fees`, `/cashless`, `/staff-app`) y `/presskit`
*Clave de adquisición B2B: aquí es donde `shows.link` cierra promotores — debemos ganar cada pantalla.*

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-44` | **Hero Visual `/promoters` ("Vendes hoy, cobras hoy.")** | Above-the-fold `/promoters` | Fotografía editorial nocturna mexicana (promotor/a en backstage/club con luz cálida realista) + 3 notificaciones flotantes reales (`Stripe Connect +$1,000 MXN`, `SPEI +$10,000 MXN`, `Mercado Pago +$500 MXN`) | Foto / Nano Banana + UI | `P0` | `= Paridad` *(multi-pasarela)* |
| `GRA-45` | **Mockup Abanico 3 Smartphones Storefront + Wallet** | `/promoters` y `/presskit` | 3 teléfonos en ángulo mostrando: (1) Página de evento con halo dinámico, (2) Checkout 1-toque Apple Pay / SPEI con ahorro visible, (3) Boleto en Apple Wallet + `storyShare` | UI real + Composite | `P0` | `= Paridad` *(+Wallet & SPEI)* |
| `GRA-46` | **Visual de Puerta Offline (`eventos.now Staff`)** | `/promoters`, `/staff-app` y `/presskit` | Fotografía nocturna en acceso de club + teléfono mostrando los 3 estados inequívocos de escaneo (`VÁLIDO` verde `#4ADE80` `3ms offline`, `CORTESÍA` ámbar, `YA ESCANEADO` rojo) | Foto / Nano Banana + UI | `P0` | `★ 10×` *(su `/apps` está vacío)* |
| `GRA-47` | **Diagrama Visual Comparativo de Tarifas y Ahorro SPEI** | `/fees` y `/promoters` | Tarjeta visual comparativa interactiva: Boleto `$1,000` y Mesa VIP `$10,000` (`eventos.now SPEI 3.62%` vs Tarjeta vs Boleteras tradicionales `15%–29%`) con desglose centavo a centavo + IVA `16%` | UI / SVG | `P0` | `★ 10×` |
| `GRA-48` | **Presskit Completo (`12–14` Slides WebP + PDF Descargable)** | `/presskit` (carrusel + descarga PDF) | Guion completo slide-por-slide en **§3 abajo**; ritmo alternado OLED Oscuro fotográfico + Alabastro Claro editorial; `1920×1080` WebP + PDF vectorial | Diseño + Foto + UI | `P0` | `= Paridad` *(superior en producto)* |
| `GRA-49` | **Diagrama Visual Meta CAPI + TikTok Events API** | `/promoters` y `/presskit` | Ilustración esquemática limpia mostrando cómo el navegador con Adblock bloquea el Pixel pero `eventos.now` entrega el evento `Purchase` server-side deduplicado (`+15–35%` atribución recuperada) | Vector SVG | `P1` | `★ 10×` *(no tienen CAPI)* |
| `GRA-50` | **Showcase Mapa Interactivo `PixiJS v8` (Asientos + Mesas VIP)** | `/promoters` y `/presskit` | Captura/render de plano real con zoom fluido de secciones a asientos numerados + mesas VIP + bloqueos en vivo (`<80ms`) | Captura real + Frame | `P1` | `= Paridad` *(+mesas + 60fps)* |
| `GRA-51` | **Visualización Cashless QR Circuito Cerrado (`/cashless`)** | `/cashless`, `/promoters` y `/presskit` | Foto real en barra nocturna + UI de 4 pasos: (1) Pre-recarga online antes del show, (2) Escaneo QR en `<20ms`, (3) Menú POS en celular del staff, (4) Auto-refund automático a las 48h | Foto / Nano Banana + UI | `P2` | `= Paridad` *(+pre-recarga + refund)* |

---

### Dominio 7 — Mensajería Transaccional y Comprobantes (Email & WhatsApp)
*Superficie que abre casi el 100% de los compradores.*

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-52` | **Header & Footer Email Transaccional (Dark/Light safe)** | Confirmación de boleto, OTP, reembolso, invitación Studio (`tickets@eventos.now`) | PNG retina `2×` (`280×64` renderizado a `140×32`) con padding limpio (los clientes de email bloquean SVG!), más bloque visual de ticket stub + botones Apple/Google Wallet | PNG + HTML table | `P0` | `= Paridad` |
| `GRA-53` | **Diseño de Comprobante / Resumen de Compra Transparente** | Correo y `/orders/{id}` | Desglose tabular claro: Subtotal, Cargo `eventos.now`, Procesamiento, IVA `16%`, Total, Razón Social del organizador y política de reembolso (cumplimiento PROFECO) | HTML/CSS | `P0` | `★ 10×` |
| `GRA-54` | **Identidad WhatsApp Business Cloud API** | Notificación utilitaria de boletos y soporte oficial | Foto de perfil oficial (`640×640` emblema centrado con margen seguro circular) + imagen header opcional (`800×418`) para plantillas utilitarias/recordatorios | PNG desde SVG | `P1` | `★ 10×` |
| `GRA-55` | **Plantilla Email Marketing B2B (`mail.promos.eventos.now`)** | Campañas CRM de preventas de organizadores | Encabezado co-branded (Avatar organizador + sutil `vía eventos.now`), bloque flyer hero y CTA de alta conversión | HTML Email | `P1` | `★ 10×` |

---

### Dominio 8 — Tiendas de Apps (`App Store` & `Google Play` — `eventos.now Staff`)
*Indispensable para publicar la app Expo `apps/mobile-staff` en Fase 1 (`P0`).*

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-56` | **App Icon iOS (`1024×1024` sin canal alfa) + Android Adaptive Icon** | App Store Connect, Google Play, `app.json` Expo | `icon.png` `1024×1024` fondo sólido (blanco alto contraste o `#09090B`) + `adaptive-icon-foreground.png` (`1024×1024` safe-zone `66%`) + `monochrome-icon.png` | PNG desde SVG | `P0` | `= Paridad` |
| `GRA-57` | **Splash Screen Nativo OLED** | Arranque instantáneo App Staff iOS/Android | Fondo `#000000` + emblema vectorial centrado (`200dp`) — transición sin flash blanco en clubes oscuros | PNG/Vector Expo | `P0` | `★ 10×` |
| `GRA-58` | **Screenshots Enmarcados de Tiendas (`5` pantallas)** | Ficha App Store (`1290×2796` / `1320×2868`) y Google Play | 5 láminas oscuras con titulares directos: (1) Escaneo `Ed25519` `<3ms`, (2) Funciona 100% sin internet, (3) Acceso en 5s con QR de evento, (4) Aforo y puertas en tiempo real, (5) Cobro Cashless QR en barra | UI real + Frame | `P0` | `★ 10×` |
| `GRA-59` | **Google Play Feature Graphic (`1024×500`)** | Cabecera obligatoria de Google Play Store | Banner oscuro `1024×500` con emblema Staff, teléfono escaneando y titular `"Control de acceso offline en 3ms"` | Diseño compuesto | `P0` | `= Paridad` |

---

### Dominio 9 — Kit Físico de Venue, Puerta, Taquilla y Barra Cashless
*Convierte cada evento operado en un anuncio físico de `eventos.now`.*

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-60` | **Señalética Imprimible de Puerta (`"Prepara tu QR y sube el brillo"`)** | Filas de acceso en clubes/teatros | PDF vectorial `A4` y `Tabloide` (versión Dark y versión ahorro de tinta Light) con emblema `eventos.now` | PDF Vector | `P0` | `★ 10×` |
| `GRA-61` | **Gafete Imprimible + Lanyard de Staff de Puerta / Barra** | Identificación rápida de equipo en eventos | PDF troquelable `85×54mm` / `100×70mm` con espacio para rol (`PUERTA 01`, `BARRA`) y QR de configuración temporal | PDF Vector | `P0` | `★ 10×` |
| `GRA-62` | **Sticker / Holograma de Taquilla & Puerta** | Cabinas, taquillas físicas y puertas de venues aliados | Troquel circular o squircle `8×8cm` en vinil negro mate con emblema vivo | Vector CMYK | `P1` | `★ 10×` |
| `GRA-63` | **Hablador de Barra Cashless QR (`"Paga con el QR de tu boleto"`)** | Acrílicos de mesa/barra y módulos de recarga en festivales | PDF vectorial `A5` / `10×15cm` con 3 iconos visuales (Recarga → Escanea → Reembolso automático 48h) + QR de recarga del evento | PDF Vector | `P2` | `★ 10×` |
| `GRA-64` | **Boleto Térmico de Taquilla Presencial (`80mm` / `Boca`)** | Impresoras térmicas Box Office Fase 3 | Diseño 1-tinta puro blanco y negro (`eventos-mark-mono.svg`) con QR `Ed25519` y tipografía tabular | ZPL/ESC-POS + Vector | `P2` | `★ 10×` |

---

### Dominio 10 — Dirección Fotográfica, Ads (Meta/TikTok) y OOH Urbano

| ID | Activo Gráfico | Dónde se usa | Especificación / Formato | Método | Pri. | vs `shows.link` |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| `GRA-65` | **Banco Fotográfico Editorial Propio (6–10 fotos clave)** | `/promoters`, `/presskit`, `/cashless`, prensa | Fotografía nocturna mexicana (arquitectura concreto/rooftop/club, luz cálida tungsteno + negro profundo — **cero filtro morado genérico**): (1) Promotor backstage, (2) Puerta escaneando QR, (3) Barra Cashless, (4) Multitud/DJ, (5) Teatro/comedia, (6) Detalle teléfono Apple Pay | Nano Banana inicial → Foto real en primeros 3 eventos | `P0` | `= Paridad` *(sin look morado)* |
| `GRA-66` | **Plantillas de Redes Sociales (`@eventos.now` IG/TikTok)** | Agenda semanal por ciudad (*"Qué hacer en CDMX este finde"*), anuncios B2B | `1080×1350` carruseles y `1080×1920` Reels/Stories con retícula modular OLED + `DM Sans` + `Geist Mono` | Figma / SVG templates | `P1` | `★ 10×` |
| `GRA-67` | **Creativos de Performance Ads B2B (Meta / TikTok)** | Captación de promotores (`"Deja de esperar 15 días por tu dinero"`) | `1080×1080`, `1080×1350` y `1080×1920` (4 ángulos: liquidez hoy, ahorro SPEI, CAPI ads, cero pulseras RFID) | Diseño + Motion | `P1` | `★ 10×` |
| `GRA-68` | **Carteles OOH / Wheatpaste y Merch de Lanzamiento** | Activaciones CDMX/GDL/MTY/QRO, regalos a promotores fundadores | Trilogía tipográfica `60×90cm`, tote bag lona negra, playera alabastro, sobre VIP | Vector Print | `P2` | `★ 10×` |

---

## 3. Guion Gráfico del `/presskit` de `eventos.now` (`12` Slides para Superar al de `shows.link`)

Aprendiendo del ritmo visual verificado en `shows.link/presskit` (alternancia de láminas oscuras fotográficas y láminas claras editoriales), este es el storyboard exacto que debemos construir:

| Slide | Polaridad | Tema / Titular | Activo Visual Principal |
| :---: | :---: | :--- | :--- |
| **01** | OLED Oscuro | **Portada:** `eventos.now` — *Ticketing instantáneo, mapas en vivo y Cashless QR.* | Fotografía arquitectónica de escenario nocturno (luz cálida/neutra, cero violeta) + grilla hairline + lockup maestro. |
| **02** | Alabastro Claro | **El problema:** *El dinero del show es del promotor, no de la boletera.* | Comparativa tipográfica brutal: `"15–30 días retenido + 15–29% cargos"` vs `"Hoy en tu cuenta · Desglose al centavo"`. |
| **03** | OLED Oscuro | **Vendes hoy, cobras hoy.** | Foto backstage + notificaciones flotantes en vivo (`Stripe Connect`, `SPEI`, `Mercado Pago`) + timeline `22:38 → 22:38`. |
| **04** | Alabastro Claro | **Compra en 10 segundos (y ahorra con SPEI).** | Mockup checkout Apple Pay 1-toque + tabla transparente de ahorro SPEI (`3.62%` todo incluido en mesas VIP). |
| **05** | OLED Oscuro | **Tu página de venta y perfil propio.** | Abanico de 3 teléfonos reales (Evento con halo dinámico, Perfil `/o/{slug}`, Dominio custom `tickets.tuclub.mx`). |
| **06** | Alabastro Claro | **Apple Wallet, Google Wallet y viralidad en Stories.** | Pase `.pkpass` en pantalla bloqueada + talón `ticketShare` con muescas + `storyShare` `9:16` con countdown. |
| **07** | OLED Oscuro | **Mapas a 60 FPS y preventas de 50,000 personas sin caídas.** | Plano WebGL `PixiJS v8` (asientos + mesas VIP en el mismo carrito) + tarjeta de Fila Virtual anti-bots. |
| **08** | Alabastro Claro | **Recupera hasta 35% de tus campañas de Meta y TikTok Ads.** | Diagrama limpio Pixel + **Meta CAPI / TikTok Events API server-side** + leaderboard de RPs con metas. |
| **09** | OLED Oscuro | **Escanea sin internet en 3ms (`eventos.now Staff`).** | Foto real en puerta de club + pantalla verde `VÁLIDO · ED25519 OFFLINE` + aviso de rotación QR contra reventa fraudulenta. |
| **10** | OLED Oscuro | **Cashless QR sin pulseras RFID.** | Foto real en barra + pre-recarga online + cobro `<20ms` + auto-refund automático a las 48h. |
| **11** | Alabastro Claro | **Tarifas transparentes (con IVA 16% incluido desde el carrito).** | Bento de tarifas (`5% + $5` boletos, `3% + $5` mesas, `$0` cortesías) + comparador SPEI vs Tarjeta. |
| **12** | OLED Oscuro | **Activa tu cuenta hoy en 5 minutos (sin WhatsApp manual).** | QR grande hacia `eventos.now/promoters` + pasos `01 Crea tu organización · 02 Conecta Stripe/MP · 03 Publica tu show`. |

---

## 4. Roadmap de Ejecución Recomendado (Qué Producir y Cuándo)

### Ola 0 — Cierre de Marca (Antes de escribir la primera ruta pública)
1. Elegir **1 propuesta ganadora** de [`docs/brand/proposals/`](./proposals) (o combinación híbrida emblema + tipografía + acento).
2. Congelar el kit vectorial definitivo (`GRA-01` a `GRA-08`): isotipo, wordmark, horizontal, vertical, mono, badges para flyers, `favicon.svg` adaptativo y `<BrandLogo />` en `@eventos/ui`.
3. Sincronizar el acento de marca ganador con `packages/ui/src/styles/tokens.css`.

### Ola 1 — MVP Vendible (`P0`: `41` activos)
1. **Identidad de navegación y enlaces:** PWA manifest (`GRA-12`), OG Cards base (`GRA-13`, `GRA-14`) y motor **Dynamic OG Cards Edge** para eventos y organizadores (`GRA-15`, `GRA-16`).
2. **Boletos y viralidad:** `ticketShare` (`GRA-20`), sellos dinámicos (`GRA-21`), `storyShare` (`GRA-22`), tira de pagos (`GRA-30`), estados vacíos/`404`/`login` (`GRA-32`, `GRA-33`).
3. **B2B y Staff:** Sub-identidades `Studio` y `Staff` (`GRA-38` a `GRA-41`), banco fotográfico base (`GRA-65`), páginas `/logos`, `/promoters`, `/fees`, `/staff-app`, `/presskit` (`GRA-44` a `GRA-48`), email transaccional (`GRA-52`), App Store/Play assets (`GRA-56` a `GRA-59`), y señalética imprimible de puerta + gafete (`GRA-60`, `GRA-61`).

### Ola 2 — Diferenciadores 10× (`P1`: `23` activos)
- Bundles nativos **Apple Wallet `.pkpass`** y **Google Wallet** (`GRA-24` a `GRA-26`), sprites/leyenda del mapa **`PixiJS v8`** (`GRA-34`), shell de **Fila Virtual** (`GRA-35`), diagramas **CAPI** (`GRA-49`), **WhatsApp Cloud API** (`GRA-54`), OG Cards de ciudades/RPs (`GRA-17`, `GRA-18`), y creativos de performance ads (`GRA-66`, `GRA-67`).

### Ola 3 — Cashless Pro & Escala (`P2`: `4` activos)
- Visuales y habladores de barra **Cashless QR** (`GRA-51`, `GRA-63`), boleto térmico de taquilla (`GRA-64`), micro-animación Copiloto IA (`GRA-43`), y campañas OOH/merch (`GRA-68`).
