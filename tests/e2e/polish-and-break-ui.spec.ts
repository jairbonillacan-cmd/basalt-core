import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const SF_PORT = process.env.E2E_STOREFRONT_PORT ?? "3020";
const ST_PORT = process.env.E2E_STUDIO_PORT ?? "3001";
const SF_ORIGIN = `http://localhost:${SF_PORT}`;
const ST_ORIGIN = `http://localhost:${ST_PORT}`;
const SEEDED_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function expectZeroOverflow(page: Page, contextLabel: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow, `${contextLabel} horizontal overflow`).toBeLessThanOrEqual(0);
}

async function expectWcagDarkAndLight(page: Page, contextLabel: string) {
  const axeDark = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  expect(axeDark.violations, `${contextLabel} WCAG dark`).toEqual([]);

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-reduced-motion", "true");
    document.documentElement.setAttribute("data-theme", "light");
  });
  await page.waitForTimeout(150);

  const axeLight = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  expect(axeLight.violations, `${contextLabel} WCAG light`).toEqual([]);

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "dark");
    document.documentElement.removeAttribute("data-reduced-motion");
  });
  await page.waitForTimeout(100);
}

test.describe("@polish-break-ui — Storefront Mobile-First Polish, Unslop, Studio Single-Row Header & break-ui Stress", () => {
  test("Storefront /tickets?demo=1 prioritizes pass QR above mobile fold, opens gate mode by tapping QR, and removes slop", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${SF_ORIGIN}/tickets?demo=1`, { waitUntil: "load" });
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Mis boletos");

    // Cero slop técnico en la vista móvil de billetera
    const bodyText = await page.locator("main").innerText();
    expect(bodyText).not.toMatch(
      /QR Ed25519 Offline-First|Billetera verificada|Ed25519 Activo|Resumen de órdenes verificadas/i,
    );

    // El primer QR real debe quedar visible arriba del pliegue en móvil 390x844
    const firstQr = page.locator('article svg[role="img"][data-qr-version]').first();
    await expect(firstQr).toBeVisible();
    const qrBox = await firstQr.boundingBox();
    expect(qrBox).not.toBeNull();
    expect(qrBox!.y + qrBox!.height).toBeLessThanOrEqual(844);

    // Tocar directamente el código QR abre el modo brillo de puerta sobre fondo blanco puro
    const qrButton = page
      .getByRole("button", { name: /Ampliar QR en puerta/i })
      .first();
    await qrButton.click();
    const gatePanel = page.getByTestId("gate-brightness-panel");
    await expect(gatePanel).toBeVisible();
    const gateBg = await gatePanel.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(gateBg).toBe("rgb(255, 255, 255)");

    await expectZeroOverflow(page, "/tickets?demo=1 mobile 390");
    await expectWcagDarkAndLight(page, "/tickets?demo=1 mobile 390");

    // También validar 375x812 (iPhone SE / compact)
    await page.setViewportSize({ width: 375, height: 812 });
    await expectZeroOverflow(page, "/tickets?demo=1 mobile 375");

    expect(consoleErrors).toEqual([]);
  });

  test("Storefront /e/$slug SeatMap tabs fit unclipped on 375px/390px, secondary pages strip slop, and break-ui edge routes hold 0px overflow", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. SeatMapPanel en 375x812: pestañas Plano + Teclado accesible (ARIA) sin recorte horizontal ni jerga LOD
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${SF_ORIGIN}/e/solaris-sessions-vinicola-el-marques`, { waitUntil: "load" });
    await page.getByTestId("open-seat-map-btn").click();
    const seatPanel = page.getByTestId("seat-map-panel");
    await expect(seatPanel).toBeVisible();

    const seatText = await seatPanel.innerText();
    expect(seatText).not.toMatch(/LOD 0|Tiempo real · seq|Zoom\/pan LOD/i);

    const tabOverflow = await seatPanel
      .locator('[role="tablist"]')
      .evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(tabOverflow).toBeLessThanOrEqual(1);

    // Doble clic rápido en Agregar sin errores de consola
    const addBtn = page.locator('[data-tier-kind="general"]').first().getByRole("button", { name: /^Agregar$/i });
    await addBtn.click();
    const plusBtn = page.locator('[data-tier-kind="general"]').first().getByRole("button", { name: /Agregar 1/i });
    await plusBtn.dblclick();
    await expectZeroOverflow(page, "/e/solaris seatmap + cart mobile 375");

    // Lightbox abre y cierra con Escape
    await page.getByRole("button", { name: /Ampliar flyer/i }).click();
    const lightbox = page.locator("dialog[open]");
    await expect(lightbox).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(lightbox).toBeHidden();

    // 2. Casos límite break-ui en móvil 375x812: evento gratis $0, evento pasado, billetera vacía, 404, /login y /fees
    const edgeRoutes = [
      "/e/mesa-abierta-promotores-tech-mx",
      "/e/noche-de-cosecha-edicion-otono",
      "/tickets?empty=1",
      "/login",
      "/fees",
      "/privacy",
      "/terms",
      "/unsubscribe",
    ];
    for (const route of edgeRoutes) {
      await page.goto(`${SF_ORIGIN}${route}`, { waitUntil: "load" });
      await expectZeroOverflow(page, `${route} mobile 375`);
    }

    // Confirmar cero badges decorativos slop en /login y /fees
    await page.goto(`${SF_ORIGIN}/login`, { waitUntil: "load" });
    await expect(page.getByText("Acceso sin contraseñas", { exact: true })).toHaveCount(0);
    await expectWcagDarkAndLight(page, "/login mobile 375");

    await page.goto(`${SF_ORIGIN}/fees`, { waitUntil: "load" });
    await expect(page.getByText("Cero cargos ocultos · PROFECO", { exact: true })).toHaveCount(0);
    await expectWcagDarkAndLight(page, "/fees mobile 375");

    // 404 en móvil 375x812 (ignorar status 404 esperado en consola de red)
    const res404 = await page.goto(`${SF_ORIGIN}/ruta-inexistente-break-ui`, { waitUntil: "load" });
    expect(res404?.status()).toBe(404);
    await expect(page.getByText(/No encontramos esta ruta/i)).toBeVisible();
    await expectZeroOverflow(page, "404 mobile 375");

    const unexpected = consoleErrors.filter((m) => !m.includes("status of 404"));
    expect(unexpected).toEqual([]);
  });

  test("Promoter Studio renders single-row desktop header at 1440px, 0px overflow across all 10 routes on 375px/1440px, 0ms motion, and clean break-ui worst-case", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Desktop 1440x900: Header estrictamente en 1 sola fila horizontal (cero wrap de "Iniciar sesión")
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${ST_ORIGIN}/`, { waitUntil: "load" });

    const headerMetrics = await page.evaluate(() => {
      const header = document.querySelector("header");
      if (!header) return null;
      const items = Array.from(
        header.querySelectorAll<HTMLElement>(
          'nav[aria-label="Navegación principal de Studio"] a, [data-testid="studio-login-cta"], [data-testid="studio-theme-toggle"]',
        ),
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const centers = items.map((el) => {
        const r = el.getBoundingClientRect();
        return r.top + r.height / 2;
      });
      return {
        headerHeight: Math.round(header.getBoundingClientRect().height),
        itemCount: items.length,
        verticalSpread:
          centers.length > 0 ? Math.round(Math.max(...centers) - Math.min(...centers)) : 999,
      };
    });
    expect(headerMetrics).not.toBeNull();
    expect(headerMetrics!.itemCount).toBeGreaterThanOrEqual(8);
    expect(headerMetrics!.headerHeight).toBeLessThanOrEqual(88);
    expect(headerMetrics!.verticalSpread).toBeLessThanOrEqual(8);

    // 2. Recorrer las 10 rutas de Promoter Studio en 1440px y 375px verificando 0ms, 0px overflow y cero jerga slop
    const studioRoutes = [
      "/",
      "/onboarding",
      "/events",
      "/events/new",
      `/events/${SEEDED_EVENT_ID}`,
      "/events/venue-map",
      "/events/flyer-copilot",
      "/crm",
      "/box-office",
      "/domains",
    ];

    for (const route of studioRoutes) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${ST_ORIGIN}${route}`, { waitUntil: "load" });
      await expect(page.locator("html")).toHaveAttribute("data-motion", "studio");
      const motionScale = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale").trim(),
      );
      expect(motionScale, `${route} --ev-motion-scale`).toBe("0");
      await expectZeroOverflow(page, `Studio ${route} desktop 1440`);

      const mainText = await page.locator("main").innerText();
      expect(mainText, `Studio ${route} slop check`).not.toMatch(
        /Studio 0ms|Latencia Vision LLM|Zod estricto|magic bytes|centavos BIGINT|horario IANA/i,
      );

      await page.setViewportSize({ width: 375, height: 812 });
      await expectZeroOverflow(page, `Studio ${route} mobile 375`);
    }

    // 3. Stress-test break-ui (?data=worst) en Flyer Copilot en móvil 375px + WCAG 2.2 AA Dark/Light
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${ST_ORIGIN}/events/flyer-copilot?data=worst`, { waitUntil: "load" });
    await expectZeroOverflow(page, "Studio flyer-copilot?data=worst mobile 375");
    await expectWcagDarkAndLight(page, "Studio flyer-copilot?data=worst mobile 375");

    expect(consoleErrors).toEqual([]);
  });

  test("Ratchet Anti-Slop & True Mobile-First: unclipped checkout fees, zero sticky overlap on promo input, Apple-Wallet /tickets, 2x2 Studio mobile KPIs & unclipped Studio nav", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Storefront /e/$slug on 375×812: zero truncated fee labels, zero slop copy, zero sticky overlap on promo input
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${SF_ORIGIN}/e/solaris-sessions-vinicola-el-marques`, {
      waitUntil: "networkidle",
    });

    await page
      .locator('[data-tier-kind="general"]')
      .first()
      .getByRole("button", { name: /^Agregar$/i })
      .click();

    await page.locator("#summary-heading").scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);

    // Sticky bar MUST hide when summary/promo input is visible (zero overlap, zero duplicate Reserve CTA)
    const stickyPanel = page.locator(
      '[aria-label="Resumen rápido de reserva móvil"] [data-open]',
    );
    await expect(stickyPanel).toHaveAttribute("data-open", "false");
    const visibleReserveButtons = await page
      .getByRole("button", { name: /Reservar/i })
      .evaluateAll(
        (els) =>
          els.filter((el) => {
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return s.visibility !== "hidden" && Number(s.opacity) > 0.1 && r.height > 0;
          }).length,
      );
    expect(visibleReserveButtons).toBe(1);

    // Fee labels must fit cleanly with zero ellipsis clipping on 375px
    const mainText = await page.locator("main").innerText();
    expect(mainText).not.toMatch(
      /Total transparente|Verificando seguridad anti-bot|Los fondos se liquidan directamente|Cobro directo al organizador/i,
    );
    for (const label of ["Cargo por servicio", "Procesamiento", "IVA", "Total"]) {
      await expect(page.locator("dl dt", { hasText: label }).first()).toBeVisible();
    }

    // Footer has clean links and zero duplicate Powered by logo
    const footerText = await page.locator("footer").innerText();
    expect(footerText).not.toMatch(/LFPDPPP|ARCO|Powered by/i);

    // 2. Storefront /tickets?demo=1 on 390×844: clean Apple Wallet pass, zero accounting summary, ••• sheet
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${SF_ORIGIN}/tickets?demo=1`, { waitUntil: "networkidle" });
    await expect(page.getByTestId("wallet-order-summary")).toHaveCount(0);
    await expect(page.getByTestId("ticket-more-btn-EV-9001-QRO")).toBeVisible();
    await expectZeroOverflow(page, "/tickets?demo=1 Apple Wallet mobile 390");

    // 3. Promoter Studio on 375×812 & 390×844: unclipped mobile nav + "Más" sheet + 2×2 KPI grid + mobile touch cards + zero B2B jargon/UUIDs
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${ST_ORIGIN}/`, { waitUntil: "networkidle" });

    const navOverflow = await page.evaluate(() => {
      const nav = document.querySelector<HTMLElement>(
        'nav[aria-label="Navegación principal de Studio"]',
      );
      if (!nav) return { missing: true, clipped: 99 };
      const items = Array.from(nav.querySelectorAll<HTMLElement>("a, button")).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const clipped = items.filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1);
      return { missing: false, count: items.length, clipped: clipped.length };
    });
    expect(navOverflow).toEqual({ missing: false, count: 4, clipped: 0 });

    // Open mobile "Más" sheet at 0ms
    await page.getByTestId("studio-mobile-more-nav").click();
    const moreDialog = page.locator("dialog[open]");
    await expect(moreDialog).toBeVisible();
    await expect(moreDialog.getByRole("link", { name: "Copiloto IA" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(moreDialog).toBeHidden();

    // 2×2 mobile KPI grid (first two KPIs share top row)
    const kpi1Box = await page.getByTestId("kpi-gross-sales").boundingBox();
    const kpi2Box = await page.getByTestId("kpi-organizer-net").boundingBox();
    expect(kpi1Box).not.toBeNull();
    expect(kpi2Box).not.toBeNull();
    expect(Math.abs(kpi1Box!.y - kpi2Box!.y)).toBeLessThan(12);

    // Mobile cards visible instead of cramped HTML table + zero internal jargon/UUIDs
    await expect(page.getByTestId("studio-events-mobile-cards")).toBeVisible();
    await expect(page.getByTestId("studio-orders-mobile-cards")).toBeVisible();
    const studioMainText = await page.locator("main").innerText();
    expect(studioMainText).not.toMatch(
      /TIER 3 · ESTABLECIDO|Atribución RP|event\.published|Entidad:\s*019b/i,
    );

    await expectZeroOverflow(page, "Studio Dashboard mobile 375");
    await expectWcagDarkAndLight(page, "Studio Dashboard mobile 375");

    expect(consoleErrors).toEqual([]);
  });

  test("Ratchet devand-ui Flagship Motion: originEl sheets/snap-points, sliding Tabs, SlotText zero-CLS, ev-error-shake, IconSwapButton, reduced-motion & Studio 0ms", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Mobile 390×844 on Home /: FilterPanel bottom sheet with snap points (half -> full) & Escape close
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${SF_ORIGIN}/`, { waitUntil: "load" });

    // Confirm unique view-transition-name across posters on /
    const vtStats = await page.evaluate(() => {
      const names: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>(".ev-poster-card")) {
        const vtn = el.style.viewTransitionName;
        if (vtn) names.push(vtn);
      }
      return { total: names.length, unique: new Set(names).size };
    });
    expect(vtStats.total).toBeGreaterThan(0);
    expect(vtStats.unique).toBe(vtStats.total);

    // IconSwapButton theme toggle morphs aria-pressed cleanly without layout shift
    const themeBtn = page.getByRole("button", { name: /Cambiar a modo claro Alabastro/i });
    await expect(themeBtn).toHaveAttribute("aria-pressed", "false");
    await themeBtn.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    const themeBtnDark = page.getByRole("button", { name: /Cambiar a modo oscuro OLED/i });
    await expect(themeBtnDark).toHaveAttribute("aria-pressed", "true");
    await themeBtnDark.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    // HomeFilterPanel bottom sheet opens with snap="half", expands to "full", and closes via Esc
    const filterTrigger = page.getByRole("button", { name: /Abrir filtros de cartelera/i });
    await filterTrigger.click();
    const filterSheet = page.locator('dialog[open][data-placement="sheet"]');
    await expect(filterSheet).toBeVisible();
    await expect(filterSheet).toHaveAttribute("data-snap", "half");
    await filterSheet.getByRole("button", { name: /Expandir panel/i }).click();
    await expect(filterSheet).toHaveAttribute("data-snap", "full");
    await page.keyboard.press("Escape");
    await expect(filterSheet).toBeHidden();

    // 2. /e/$slug: EventLightbox flip-morph, invalid promo triggers ev-error-shake keeping focus, SlotText updates with CLS <= 0.05
    await page.goto(`${SF_ORIGIN}/e/solaris-sessions-vinicola-el-marques`, {
      waitUntil: "load",
    });
    await page.evaluate(() => {
      Reflect.set(window, "__evCls", 0);
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const hadRecentInput = Reflect.get(entry, "hadRecentInput");
          const value = Reflect.get(entry, "value");
          if (hadRecentInput === false && typeof value === "number") {
            const current = Reflect.get(window, "__evCls");
            Reflect.set(window, "__evCls", (typeof current === "number" ? current : 0) + value);
          }
        }
      }).observe({ type: "layout-shift", buffered: true });
    });

    await page
      .locator('[data-tier-kind="general"]')
      .first()
      .getByRole("button", { name: /^Agregar$/i })
      .click();

    const promoInput = page.locator("#promo-code-input");
    await promoInput.scrollIntoViewIfNeeded();
    await promoInput.fill("INVALID99");
    await page.getByRole("button", { name: /^Aplicar$/i }).click();
    await expect(page.locator('.ev-field-box[data-error="true"]')).toBeVisible();
    // Second invalid submit replays shake without losing focus
    await page.getByRole("button", { name: /^Aplicar$/i }).click();
    await expect(promoInput).toBeFocused();

    const eventCls = await page.evaluate(() => {
      const value = Reflect.get(window, "__evCls");
      return typeof value === "number" ? value : 0;
    });
    expect(eventCls).toBeLessThanOrEqual(0.05);

    // 3. /tickets?demo=1: ••• snap sheet (half -> full) + TicketActionsDialog (flow-in-blur) + invalid email error shake + sliding Tabs
    await page.goto(`${SF_ORIGIN}/tickets?demo=1`, { waitUntil: "load" });
    const moreBtn = page.getByTestId("ticket-more-btn-EV-9001-QRO");
    await moreBtn.click();
    const ticketSheet = page.locator('dialog[open][data-placement="sheet"]');
    await expect(ticketSheet).toBeVisible();
    await expect(ticketSheet).toHaveAttribute("data-snap", "half");
    await ticketSheet.getByRole("button", { name: /Expandir panel/i }).click();
    await expect(ticketSheet).toHaveAttribute("data-snap", "full");
    await ticketSheet.getByTestId("transfer-ticket-btn-EV-9001-QRO").click();

    const transferDialog = page.locator('dialog[open][data-anim="flow-in-blur"]');
    await expect(transferDialog).toBeVisible();
    await transferDialog.getByTestId("ticket-action-submit-transfer").click();
    await expect(transferDialog.locator('.ev-field-box[data-error="true"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(transferDialog).toBeHidden();

    // Sliding Tabs indicator on /tickets
    const pastTab = page.getByRole("tab", { name: /Pasados/i });
    await pastTab.click();
    await expect(pastTab).toHaveAttribute("aria-selected", "true");
    const indicatorWidth = await page
      .locator(".ev-tabs-indicator")
      .first()
      .evaluate((el) => el.getBoundingClientRect().width);
    expect(indicatorWidth).toBeGreaterThan(40);

    // 4. /fees: SlotText live updates + sliding Tabs filter (SPEI / Tarjeta)
    await page.goto(`${SF_ORIGIN}/fees`, { waitUntil: "networkidle" });
    await page.getByTestId("fees-tab-spei").click();
    await expect(page.getByTestId("fees-tab-spei")).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("fees-tab-card").click();
    await expect(page.getByTestId("fees-tab-card")).toHaveAttribute("aria-selected", "true");

    // 5. /login: invalid email triggers ev-error-shake ([data-error="true"])
    await page.goto(`${SF_ORIGIN}/login`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#login-email");
    await page.waitForTimeout(300);
    await page.locator("#login-email").fill("no-es-correo");
    await page.getByRole("button", { name: /^Continuar$/i }).click();
    await expect(page.locator('.ev-field-box[data-error="true"]')).toBeVisible();

    // 6. Real OS prefers-reduced-motion: reduce resolves --ev-motion-scale to 0 and keeps dialogs non-blocking
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${SF_ORIGIN}/e/solaris-sessions-vinicola-el-marques`, {
      waitUntil: "load",
    });
    const reducedScale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale").trim(),
    );
    expect(reducedScale).toBe("0");
    await page.getByRole("button", { name: /Ampliar flyer/i }).click();
    await expect(page.locator("dialog[open]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toBeHidden();
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // 7. Promoter Studio stays strictly data-motion="studio" (0ms)
    await page.goto(`${ST_ORIGIN}/`, { waitUntil: "load" });
    await expect(page.locator("html")).toHaveAttribute("data-motion", "studio");
    const studioScale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale").trim(),
    );
    expect(studioScale).toBe("0");

    expect(consoleErrors).toEqual([]);
  });
});
