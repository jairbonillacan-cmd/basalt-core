# Manual Oficial de Identidad Visual — `eventos.now` (`v2.2.0`)

> **Fuente única de verdad (SVG-First):** Toda la identidad gráfica, manual, plantillas de producto y presskit derivan de los mismos trazos vectoriales inmutables registrados en [`tokens/brand-tokens.json`](./tokens/brand-tokens.json) — **cero deriva visual entre formatos, pantallas e imprenta**.  
> **Manual PDF imprimible (8 láminas vectoriales 16:9):** [`manual/eventos-now-brand-manual-v2.2.pdf`](./manual/eventos-now-brand-manual-v2.2.pdf)  
> **Suite oficial descargable (ZIP):** [`assets/eventos-now-brand-kit.zip`](./assets/eventos-now-brand-kit.zip)

---

## 1. Esencia y Posicionamiento

**`eventos.now`** es la plataforma no custodia de boletos, descubrimiento local SEO, mapas interactivos en vivo y Cashless QR creada para clubes, festivales, teatros, comedia y arenas en México y Latinoamérica.

- **Tesis central:** *"Vendes hoy, cobras hoy."* — Liquidación directa sin retenciones (`Stripe Connect`, `Mercado Pago`, `SPEI`), compra en `<10 s`, desglose centavo a centavo con IVA `16 %` y acceso offline `Ed25519` en `<3 ms`.
- **Personalidad:** Arquitectónica, nocturna, culta, táctil y radicalmente honesta. El núcleo monocromo OLED (`#070708` / `#F2F0EA`) permite que los flyers y artistas exploten en color, mientras **Signal Green `#00C853`** actúa exclusivamente como señal en vivo.
- **Diferenciación estricta frente a `shows.link`:**
  - **Sí:** Proporción panorámica real de talón (`100×64`), muescas semicirculares opuestas, apertura central hueca monocroma, wordmark extendido de doble peso (`Unbounded Bold` + `Regular`) y punto cuadrado redondeado Signal Green (`#00C853`, `rx = 22 %`).
  - **Nunca:** Esquinas biseladas a 45° (`.corner-cut`), morado corporativo `#837dff`, letras genéricas metidas en cajas, ni cuadros o puntos verdes dentro del isologo.

![Identidad Maestra y Mundo de Marca](./assets/01-master-identity.jpg)

---

## 2. Anatomía Inmutable del Logotipo (`100×64` Hueco + Punto Extraído)

### 2.1 Isologo (`El Timbre · Ratio Inmutable 100×64`)
- **Proporción fija:** **`100 × 64`** (`1.5625:1`), medida 1:1 de la Identidad Maestra `01`. **Jamás achatar, estirar ni cuadrar** en ningún soporte (isologo solo, horizontal, vertical, favicon, app icons, badges o `<BrandLogo />`).
- **Centro 100 % hueco:** Dos mitades especulares separadas por una hendidura vertical (`4.6u`) con muescas semicirculares opuestas (`r = 11.2u`) y un portal interior hueco de **`30.6 × 30.6u`** con esquinas redondeadas **`r = 6.73u` (`rx = 22 %`)**. **Nunca** se coloca un cuadro ni punto verde dentro del isologo.

### 2.2 Wordmark (`Architectural Dual-Weight`) y Extracción del Punto `.now`
- **`eventos`** en **`Unbounded Bold (700)`** (SIL OFL) con *kerning* óptico ajustado por pares (`ev`, `ve`, `to`, `os`).
- **`.` (Punto `.now`):** Toma **exactamente la misma silueta del cuadro redondeado (`rx = 22 %`)** que se forma por espacio negativo en el centro hueco del isologo — pintado en **Signal Green `#00C853`** (`#00A846` en polaridad clara).
- **`now`** en **`Unbounded Regular (400)`**, creando contraste inmediato entre destino (`eventos`) y velocidad en vivo (`.now`).

### 2.3 Suite Vectorial Oficial (`25 SVGs` · `22 PNGs`)

![Suite Vectorial Oficial v2.2](./assets/06-logo-suite-wordmark-lockups.png)

| Familia | SVGs Vectoriales ([`assets/svg/`](./assets/svg)) | PNGs ([`assets/png/`](./assets/png)) |
| :--- | :--- | :--- |
| **Solo Isologo (`100×64` hueco)** | `eventos-mark-{dark,light,green,mono}.svg` | `eventos-mark-{dark,light,green}.png` (`1200×800` RGBA) |
| **Solo Palabras (Wordmark)** | `eventos-wordmark-{dark,light,mono}.svg` | `eventos-wordmark-{dark,light}.png` (`2400×480` RGBA) |
| **Horizontal (Principal)** | `eventos-lockup-horizontal-{dark,light,mono}.svg` | `eventos-lockup-horizontal-{dark,light}.png` (`2800×640` RGBA) |
| **Vertical / Stacked** | `eventos-lockup-stacked-{dark,light,mono}.svg` | `eventos-lockup-stacked-{dark,light}.png` (`1440×1280` RGBA) |
| **Sub-Marcas (`Studio` & `Staff`)** | `eventos-{studio,staff}-lockup-{dark,light}.svg` | `eventos-{studio,staff}-lockup-{dark,light}.png` (`2800×520` RGBA) |
| **Badges Promotores & White-Label** | `eventos-badge-flyer-{dark,light}.svg` · `eventos-powered-by-{dark,light}.svg` | `eventos-badge-flyer-{dark,light}.png` (`1800×440` RGBA) |
| **Favicon & PWA / App Icons** | `favicon.svg` · `eventos-app-icon-{consumer,signal,staff}.svg` | `180`, `192`, `512`, `512-maskable` · `app-icon-{consumer,signal,staff}-1024.png` (RGB opaco) |

---

## 3. Láminas del Manual Vectorial (`8` Placas SVG → PDF)

![Resumen de las 8 láminas vectoriales del Manual de Marca](./manual/00-manual-overview-8-plates.png)

| # | Lámina | Vector SVG ([`manual/svg/`](./manual/svg)) | PNG Alta Res ([`manual/plates/`](./manual/plates)) |
| :---: | :--- | :--- | :--- |
| **01** | Portada y Esencia | [`01-portada-y-esencia.svg`](./manual/svg/01-portada-y-esencia.svg) | [`01-portada-y-esencia.png`](./manual/plates/01-portada-y-esencia.png) |
| **02** | Construcción, Retícula `100×64` y Extracción del Punto | [`02-construccion-y-reticula.svg`](./manual/svg/02-construccion-y-reticula.svg) | [`02-construccion-y-reticula.png`](./manual/plates/02-construccion-y-reticula.png) |
| **03** | Sistema de Logotipos y Polaridades | [`03-sistema-de-logotipos.svg`](./manual/svg/03-sistema-de-logotipos.svg) | [`03-sistema-de-logotipos.png`](./manual/plates/03-sistema-de-logotipos.png) |
| **04** | Usos Incorrectos (`8` Reglas de Protección) | [`04-usos-incorrectos.svg`](./manual/svg/04-usos-incorrectos.svg) | [`04-usos-incorrectos.png`](./manual/plates/04-usos-incorrectos.png) |
| **05** | Paleta Cromática y Contraste WCAG 2.2 AA | [`05-paleta-y-accesibilidad.svg`](./manual/svg/05-paleta-y-accesibilidad.svg) | [`05-paleta-y-accesibilidad.png`](./manual/plates/05-paleta-y-accesibilidad.png) |
| **06** | Sistema Tipográfico (`Unbounded` · `DM Sans` · `Geist Mono`) | [`06-sistema-tipografico.svg`](./manual/svg/06-sistema-tipografico.svg) | [`06-sistema-tipografico.png`](./manual/plates/06-sistema-tipografico.png) |
| **07** | Sub-Marcas (`Studio`, `Staff`), Trust Tiers y Flyer Badges | [`07-submarcas-y-ecosistema.svg`](./manual/svg/07-submarcas-y-ecosistema.svg) | [`07-submarcas-y-ecosistema.png`](./manual/plates/07-submarcas-y-ecosistema.png) |
| **08** | Aplicaciones en Producto Digital y Operación en Venue | [`08-aplicaciones-digitales-y-venue.svg`](./manual/svg/08-aplicaciones-digitales-y-venue.svg) | [`08-aplicaciones-digitales-y-venue.png`](./manual/plates/08-aplicaciones-digitales-y-venue.png) |

---

## 4. Reglas Rápidas de Uso y Voz de Marca

- **Ortografía:** Siempre minúsculas **`eventos.now`** (jamás `Eventos.Now` ni `EVENTOS.NOW` en lockups).
- **Clearspace mínimo:** `0.5×` la altura del isologo alrededor de todo el lockup.
- **Tamaños mínimos:** Isologo solo `>= 16 px` (`25×16 px`) · Horizontal `>= 22 px` alto / `12 mm` impreso · Wordmark `>= 16 px` alto.
- **Voz y tono (Español Mexicano Contemporáneo):** Directo, seguro, sin exageraciones ni signos de exclamación innecesarios. Ejemplos canónicos:
  - *"Vendes hoy, cobras hoy."*
  - *"Boletos en 10 segundos. Cero cargos ocultos."*
  - *"Prepara tu QR y sube el brillo."*
- **Documentos hermanos:**
  - Especificación técnica UI y tokens: [`DESIGN-SYSTEM.md`](./DESIGN-SYSTEM.md)
  - Dossier de prensa y 12 slides: [`PRESSKIT.md`](./PRESSKIT.md)
  - Catálogo completo de archivos: [`ASSET-CATALOG.md`](./ASSET-CATALOG.md)
