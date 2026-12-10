# Auditoría Competitiva de Identidad Gráfica: `shows.link` vs `eventos.now`

> **Fecha de auditoría en vivo:** 9 de diciembre de 2026  
> **Método:** Inspección directa en navegador real de todas las rutas públicas de `https://shows.link` (`/`, `/logos`, `/presskit` slides `01–13`, `/promoters`, `/cashless`, `/apps`, `/fees`, `/refunds`, `/privacy`, `/terms`, `/help`, evento activo `/fcking-christmas-mariana-bo/tickets`, organizador `/tempoclub`, `/login` y `404`), extracción de `<head>`/metadatos y auditoría visual píxel por píxel.  
> **Documento complementario:** [`GRAPHIC-IDENTITY-MASTER-PLAN.md`](./GRAPHIC-IDENTITY-MASTER-PLAN.md)

---

## 1. Resumen Ejecutivo: Por qué `shows.link` se percibe bien (y dónde tiene huecos explotables)

`shows.link` logró diferenciarse de boleteras heredadas (Ticketmaster, Boletia, Passline) no por tener cientos de ilustraciones, sino por **disciplina obsesiva en 4 piezas clave**:
1. **Un solo lenguaje arquitectónico repetido en todo el sitio:** fondo negro puro (`#000000`), bordes hairline `1px`, esquinas biseladas a `45°` (`.hairline.corner-cut`) y un único acento violeta-índigo (`oklch(0.6827 0.1700 282.027)`).
2. **Un emblema compacto con doble lectura (`S` + eslabón)** que luce fuerte sobre flyers ajenos y fondos oscuros de concierto.
3. **Un `/presskit` de 13 láminas + `/promoters` construidos como máquina de ventas B2B**, combinando fotografía real nocturna de shows en México (puerta, barras, backstage) con capturas de su producto y métricas grandes (`360k+`, `600+`, `48 segundos`).
4. **Distribución orgánica vía `/logos`:** facilitan 6 PNGs en un `.zip` para que cada promotor pegue el logo de `shows.link` en sus propios flyers de Instagram.

Sin embargo, la inspección profunda reveló **11 brechas claras de identidad gráfica** donde `shows.link` está incompleto, genérico o estancado — y donde **`eventos.now`** puede verse 10× más sólido, moderno y confiable desde el Día 1.

---

## 2. Radiografía Superficie por Superficie de `shows.link` (Evidencia En Vivo)

| Superficie / Ruta | HTTP | Metadatos & `og:image` Verificados | Activos Gráficos Observados en Vivo | Diagnóstico (Fuerza vs Brecha) |
| :--- | :---: | :--- | :--- | :--- |
| **Global `<head>`** | — | `favicon.svg`, `32×32`, `16×16`, `apple-touch-icon` (`180×180`), `theme-color: #000000`. **Cero `manifest.json` (`0`).** | Solo polaridad oscura fija; `Host Grotesk` + `Inter` + monospace en presskit. | **Brecha:** Sin PWA manifest/maskable icons ni soporte claro/sistema adaptable. |
| **Home `/`** | `200` | `og:image` genérico estático (`showslink.png`), `twitter:card: summary_large_image`. | `130` SVGs de UI, buscador píldora con tecla `/`, chips ciudad/fecha, carrusel *Trending* con badge `🔥 HYPE` ámbar, grid 5 columnas, directorio en footer (`21` ciudades). | **Fuerza:** Los flyers dominan sobre negro puro. **Brecha:** OG genérico, sin banners editoriales por ciudad ni jerarquía visual en categorías. |
| **`/logos`** | `200` | `og:image` genérico (`showslink.png`). | 6 lockups horizontales PNG sobre 6 tarjetas `.corner-cut` (3 negras, 3 blancas: blanco, negro, morado+blanco, morado+negro, morado) + botón `Descargar todos (.zip)`. | **Fuerza:** Práctico para flyers. **Brecha:** **No ofrece SVGs**, ni isotipo solo, ni versión vertical/stacked, ni badges *"Boletos en..."*, ni guía de área de resguardo/colores. |
| **`/presskit`** | `200` | `og:image` genérico (`showslink.png`). | Carrusel de **13 slides WebP** (`page-01..13.webp`) + botón `Descargar PDF`. Alterna láminas oscuras fotográficas (portada haces de luz + grid wireframe, backstage, acceso puerta, barra cashless, cierre QR) con láminas blancas limpias (bento features, mapa de asientos + ticket QR, precios). | **Fuerza:** Su mejor activo de marca B2B; ritmo oscuro/claro excelente y casos reales mexicanos (`Human Fest`, `Afrodise`, `Tempo Club`). **Brecha:** Estética violeta saturada; ticket blanco del slide 8 luce plano y genérico; sin Apple/Google Wallet ni CAPI. |
| **`/promoters`** | `200` | **Única página con `og:image` propio** (`og-promoters.jpg`). | Hero split: copy izquierda + foto editorial promotora con 3 toasts flotantes de `Mercado Pago (Recibiste $1,250 MXN)`. Grid casos de éxito (`48 segundos`, `2,300+`, `800+`), timeline pago al momento (`22:38`), píldoras de métodos (`Próximamente Stripe`), mockup iPhone mapa de asientos, fotos de puerta/cashless, bento de RPs y perfil de promotor. | **Fuerza:** Storytelling visual muy persuasivo para promotores. **Brecha:** Muestra `"Próximamente Stripe"`, sin Apple Pay/Google Pay ni comparador visual de ahorro SPEI, sin diagrama Meta/TikTok CAPI, CTA lleva a WhatsApp manual en lugar de Self-Serve. |
| **`/cashless`** | `200` | `og:image` genérico (`showslink.png`). | Hero con tarjeta digital QR + badge flotante `Saldo $450.00 MXN`; 3 pasos con mini-componentes UI (`Acceso: Válido`, `Saldo $0.00 MXN`); checklist de 4 tips con íconos lineales. | **Fuerza:** Explica cashless sin fotos de stock baratas usando UI limpia. **Brecha:** No muestra pre-recarga online, ni auto-refund 48h, ni kit visual imprimible para barras del venue. |
| **`/apps`** | `200` | `og:image` genérico (`showslink.png`). | Solo 2 badges oficiales (`App Store` y `Google Play`), un QR cuadrado en tarjeta oscura (`¿Estás en la computadora?`) y 2 links de texto. | **Brecha grande:** **Cero capturas visuales de la app**, cero demostración de escaneo offline ni estados verde/rojo en puerta. Se siente inconclusa. |
| **`/fees`** | `200` | `og:image` genérico (`showslink.png`). | Tabs `Tickets` / `Mesas`, input calculadora `Simular cargos` y tabla simple de 3 filas (`Precio`, `Cargos por servicio`, `Total`). | **Brecha:** No desglosa IVA `16%` ni compara visualmente Tarjeta vs SPEI ni muestra cuánto ahorra el organizador/fan frente a boleteras tradicionales. |
| **Evento vivo `/{slug}/tickets`** | `200` | **`og:image` = flyer crudo** sin marco, título, fecha ni marca. | Halo de fondo tintado por color del flyer; píldora `Presentado por` con avatares; flyer enmarcado; chips ciudad/`+18`; bloque fecha `DIC 12`; link venue; botón `Compartir show`; tarjeta boleto con miniatura; grid lineup 3 columnas con handles IG; fotos del venue. | **Fuerza:** Halo ambiental del flyer y simplicidad móvil. **Brecha:** Al compartir el link en WhatsApp/Telegram sale solo la imagen cruda sin fecha/precio/marca; cero tira visual de confianza de pagos (Apple Pay/SPEI/Stripe/MP). |
| **Organizador `/tempoclub`** | `200` | **`og:image` = avatar cuadrado crudo**. | Fondo `#000000` sin cover ni halo; avatar cuadrado redondeado; métricas (`183 shows`, `51.9 mil asistentes`) sin badge verificado; píldoras de redes; bio texto plano; grid cronológico + pasados. | **Fuerza:** Limpio tipo link-in-bio. **Brecha:** Falta cabecera/identidad atmosférica opcional, insignia de organizador verificado (Trust Tier 3) y OG card rica al compartir el perfil. |
| **`/login`** | `200` | `og:image` genérico (`showslink.png`). | Tarjeta oscura vacía con 1 botón blanco `Continuar con Google` + links legales. | **Brecha:** Sin identidad emocional, sin Apple Sign-In, sin Passkeys ni OTP visualmente integrados. |
| **`404`** | `404` | Sin OG dedicado. | Texto plano `"Página no encontrada."` + botón morado `"IR AL INICIO"` + directorio de ciudades. | **Brecha:** Cero gráfica de estado vacío/error; oportunidad fácil de memorabilidad con SVG ultraligero. |
| **Legales (`/terms`, `/privacy`, `/refunds`) y `/help`** | `200` / `302` | `og:image` genérico; `/help` redirige directo a `api.whatsapp.com`. | Prosa oscura limpia sin elementos visuales. | **Brecha:** `/help` sin centro de ayuda visual ni tarjetas de soporte diferenciadas (Comprador vs Promotor). |

---

## 3. Las 11 Conclusiones Estratégicas para `eventos.now`

1. **El logo NO es suficiente — el verdadero multiplicador de marca está en los "activos portátiles":**
   - Cada boleto emitido (`ticketShare` + `Apple/Google Wallet`), cada Story compartida (`storyShare`), cada link pegado en WhatsApp (`Dynamic OG Card`) y cada flyer de un promotor (`Co-branding Badges` en `/logos`) expone la marca de `eventos.now` ante miles de personas gratis. Ahí es donde hay que invertir el mayor craft gráfico.
2. **Adoptar un emblema geométrico escultórico propio (nivel V2), NO una letra dentro de una caja:**
   - La auditoría visual de `shows.link` confirmó que su ventaja estética nace de tener un **emblema sólido con color acento vibrante y doble lectura** que aguanta tanto `20px` en navbar como un fondo de escenario en `/presskit`. Nuestras propuestas V2 ([`5-propuestas-eventos-now.svg`](./proposals/5-propuestas-eventos-now.svg)) resuelven esto sin acercarse a sus chaflanes `45°` ni a su morado `#837dff`.
3. **Diferenciar la forma geométrica del sistema completo:**
   - `shows.link` = esquinas biseladas `45°` + morado `#837dff` + solo dark mode.
   - `eventos.now` = **OLED Tactile Ticket Stub** (superficies escalonadas `#000000 → #28282D`, radios squircle generosos, **muescas semicirculares reservadas exclusivamente a boletos/pases**, polaridad dual Dark OLED + Alabastro `#FBF9FC` y acento propio).
4. **Convertir `/presskit` y `/promoters` en una pieza editorial superior desde Fase 1:**
   - Necesitamos un **Presskit interactivo + PDF de 12–14 slides** y una landing `/promoters` con fotografía editorial nocturna real/coherente (arquitectura mexicana contemporánea, iluminación cálida/tungsteno + contraste OLED, cero baño morado genérico) + mockups vivos de nuestras 5 ventajas estructurales que `shows.link` **no tiene**: **Stripe + Apple Pay + SPEI `$7`**, **Apple/Google Wallet**, **Mapa WebGL `PixiJS`**, **Fila Virtual anti-bots** y **Meta/TikTok CAPI**.
5. **Ganar WhatsApp y Redes con Dynamic OG Cards en Cloudflare Edge:**
   - Mientras los links de `shows.link` muestran flyers crudos o un PNG genérico repetido, `eventos.now` debe generar OG Cards `1200×630` programáticas (cacheadas en R2/Edge) para **eventos, organizadores, ciudades SEO, páginas B2B y links de RPs**.
6. **Conquistar el mundo físico del venue (donde ocurre el 100% de la prueba social):**
   - Diseñar un **Venue & Flyer Kit descargable** (badges para flyers de promotores, habladores imprimibles de barra Cashless QR, señalética de fila/puerta `"Prepara tu QR"`, gafetes Staff) posiciona a `eventos.now` dentro de los clubes y festivales desde el evento #1.
7. **Darle identidad propia a las sub-plataformas (`Studio` y `Staff`):**
   - `eventos.now` (Storefront B2C), **`eventos.now Studio`** (panel B2B aislado) y **`eventos.now Staff`** (app móvil puerta/barra con ícono invertido de alto contraste y 3 pantallas de validación inequívocas).
8. **Respetar estrictamente el presupuesto de rendimiento del Storefront:**
   - Ningún activo gráfico decorativo puede violar `<60 KB` JS gzip, `<25 KB` CSS gzip ni `CLS = 0.00`. Priorizar **SVG inline optimizado (`<2–4 KB`)**, **AVIF/WebP vía Cloudflare Images** con `aspect-ratio` explícito, y **`OffscreenCanvas` client-side** para viralización (`$0` costo servidor).
