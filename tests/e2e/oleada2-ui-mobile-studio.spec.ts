import { expect, test } from "@playwright/test";

const STUDIO_ORIGIN = `http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}`;

test.describe("@oleada2 — Ratchet Regressions: Popovers, Mobile >=44px, ScrollRail, Sheet, /tickets CLS & Studio UX", () => {
  test("Storefront desktop: 2nd-click closes TopNavbar & FilterPanel popovers, SearchBar closes on FilterPanel open, and theme persists without broken locale select", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/", { waitUntil: "networkidle" });

    // 1. Meta tags mobile-native (viewport-fit=cover & theme-color)
    await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
      "content",
      /viewport-fit=cover/,
    );
    expect(await page.locator('meta[name="theme-color"]').count()).toBeGreaterThanOrEqual(2);

    // 2. TopNavbar menu popover abre al 1er clic y CIERRA al 2do clic (BUG-P1-01)
    const openMenuBtn = page.getByRole("button", { name: "Abrir menú" });
    await openMenuBtn.click();
    const closeMenuBtn = page.getByRole("button", { name: "Cerrar menú" });
    await expect(closeMenuBtn).toHaveAttribute("aria-expanded", "true");
    await closeMenuBtn.click();
    await expect(page.getByRole("button", { name: "Abrir menú" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    // 3. SearchBar listbox se cierra cuando se abre FilterPanel (BUG-P1-04) + 2do clic cierra FilterPanel (BUG-P1-01)
    const searchInput = page.getByRole("combobox", { name: "Buscar eventos en México" });
    await searchInput.click();
    await expect(page.getByRole("listbox", { name: "Buscar eventos en México" })).toBeVisible();

    const filterBtn = page.getByRole("button", { name: "Abrir filtros de cartelera" });
    await filterBtn.click();
    await expect(page.getByRole("listbox", { name: "Buscar eventos en México" })).toHaveCount(0);
    await expect(filterBtn).toHaveAttribute("aria-expanded", "true");

    await filterBtn.click();
    await expect(filterBtn).toHaveAttribute("aria-expanded", "false");

    // 4. Persistencia de tema Dark/Light al recargar y ausencia de selector de idioma falso (BUG-P1-05)
    await expect(page.locator('select[aria-label="Idioma"]')).toHaveCount(0);
    const themeToggle = page.getByRole("button", { name: /Cambiar a modo claro/i });
    await themeToggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // Reset back to dark
    await page.getByRole("button", { name: /Cambiar a modo oscuro/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    expect(consoleErrors).toEqual([]);
  });

  test("Storefront mobile 390x844: ScrollRail fadeStart=0px at scrollLeft=0, FilterPanel sheet fits <=844px, and key controls >=44px", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/", { waitUntil: "networkidle" });

    // 1. ScrollRail fadeStart === 0px cuando scrollLeft === 0 (BUG-P1-02)
    const railState = await page.evaluate(() => {
      const rail = document.querySelector<HTMLElement>(".ev-scroll-rail");
      if (!rail) return null;
      return {
        scrollLeft: rail.scrollLeft,
        fadeStart: getComputedStyle(rail).getPropertyValue("--ev-fade-start").trim(),
      };
    });
    expect(railState).not.toBeNull();
    expect(railState?.scrollLeft).toBe(0);
    expect(railState?.fadeStart).toBe("0px");

    // 2. Targets táctiles principales >= 44px en móvil (BUG-P1-06)
    const targetHeights = await page.evaluate(() => {
      const checks: Array<{ label: string; w: number; h: number }> = [];
      const selectors = [
        'header button[aria-label*="menú"]',
        'header button[aria-label*="modo"]',
        'header a[href="/login"]',
        '[aria-label="Filtros rápidos por fecha y ciudad"] button[aria-pressed]',
      ];
      for (const sel of selectors) {
        const el = document.querySelector<HTMLElement>(sel);
        if (el) {
          const r = el.getBoundingClientRect();
          checks.push({ label: sel, w: Math.round(r.width), h: Math.round(r.height) });
        }
      }
      return checks;
    });
    expect(targetHeights.length).toBeGreaterThanOrEqual(4);
    for (const item of targetHeights) {
      expect(item.h, `${item.label} height`).toBeGreaterThanOrEqual(44);
      expect(item.w, `${item.label} width`).toBeGreaterThanOrEqual(44);
    }

    // 3. FilterPanel bottom sheet en móvil no se corta debajo de 844px (BUG-P1-07)
    await page.getByRole("button", { name: "Abrir filtros de cartelera" }).click();
    const sheetDialog = page.locator('dialog[open][data-placement="sheet"]');
    await expect(sheetDialog).toBeVisible();
    await page.waitForTimeout(420);
    const sheetRect = await sheetDialog.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
    });
    expect(sheetRect.top).toBeGreaterThanOrEqual(0);
    expect(sheetRect.bottom).toBeLessThanOrEqual(844);
    await expect(sheetDialog.getByRole("button", { name: "Limpiar filtros" })).toBeVisible();

    expect(consoleErrors).toEqual([]);
  });

  test("Storefront /tickets: anonymous hides brightness toggle and drains 401 cleanly; /tickets?demo=1 keeps CLS < 0.05", async ({
    page,
  }) => {
    await page.route("**/api/v1/me/tickets", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Inicia sesión." } }),
      });
    });

    await page.goto("/tickets", { waitUntil: "networkidle" });
    await expect(page.getByTestId("wallet-signin-cta")).toBeVisible();
    await expect(page.getByTestId("gate-brightness-toggle")).toHaveCount(0);

    await page.unroute("**/api/v1/me/tickets");

    await page.addInitScript(() => {
      let cls = 0;
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const shift = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
          if (!shift.hadRecentInput && typeof shift.value === "number") {
            cls += shift.value;
          }
        }
        Reflect.set(window, "__ev_cls_score", cls);
      });
      observer.observe({ type: "layout-shift", buffered: true });
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/tickets?demo=1", { waitUntil: "networkidle" });
    await expect(page.locator('article svg[role="img"][data-qr-version]').first()).toBeVisible();
    await page.waitForTimeout(300);

    const clsScore = await page.evaluate(() => Number(Reflect.get(window, "__ev_cls_score") ?? 0));
    expect(clsScore).toBeLessThan(0.05);
  });

  test("Studio UX: single active tab on flyer-copilot, draft creates event, venue-map link visible, theme toggle persists, /events/new focuses invalid tier price, and /box-office avoids :user-invalid after sale", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.setViewportSize({ width: 1280, height: 900 });

    // 1. /events/flyer-copilot marca solo 1 tab activo (BUG-P1-14) + crea borrador real y navega (BUG-P1-15)
    await page.goto(`${STUDIO_ORIGIN}/events/flyer-copilot`, { waitUntil: "networkidle" });
    const activeNavLinks = await page
      .locator('nav[aria-label="Navegación principal de Studio"] a[aria-current="page"]')
      .count();
    expect(activeNavLinks).toBe(1);

    await page.getByTestId("copilot-save-draft-btn").click();
    await page.waitForURL(/\/events\/[^/]+$/);
    await expect(page.getByTestId("event-detail-venue-map-link")).toBeVisible();

    // 2. Enlace visible a /events/venue-map desde /events (BUG-P1-12) y toggle tema persistente (BUG-P1-11)
    await page.goto(`${STUDIO_ORIGIN}/events`, { waitUntil: "networkidle" });
    await expect(page.getByTestId("studio-events-venue-map-link")).toHaveAttribute(
      "href",
      "/events/venue-map",
    );

    await page.getByTestId("studio-theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.getByTestId("studio-theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    // 3. /events/new: precio negativo marca aria-invalid="true" y enfoca el input (BUG-P2-14)
    await page.goto(`${STUDIO_ORIGIN}/events/new`, { waitUntil: "networkidle" });
    await page.locator("#new-event-title").fill("Prueba Precio Inválido");
    await page.locator("#new-event-venue").fill("Foro QA CDMX");
    await page.locator("#tier-price-tier-1").fill("-50");
    await page.getByRole("button", { name: /Crear evento y administrar fases/i }).click();
    await expect(page.locator("#tier-price-tier-1")).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("#tier-price-tier-1")).toBeFocused();

    // 4. /onboarding: stepper único unificado (BUG-P2-13)
    await page.goto(`${STUDIO_ORIGIN}/onboarding`, { waitUntil: "networkidle" });
    await expect(
      page.locator('div[aria-label="Navegación directa entre pasos de onboarding"]'),
    ).toHaveCount(0);
    await expect(
      page.locator('nav[aria-label="Pasos de activación B2B"] button'),
    ).toHaveCount(3);

    // 5. /box-office: botón emitir deshabilitado con carrito vacío (BUG-P1-17) y cero :user-invalid tras venta (BUG-P2-16)
    await page.goto(`${STUDIO_ORIGIN}/box-office`, { waitUntil: "networkidle" });
    await expect(page.getByTestId("bo-issue-submit")).toBeDisabled();

    await page.getByRole("button", { name: /Agregar 1 boleto a Acceso General/i }).click();
    await expect(page.getByTestId("bo-issue-submit")).toBeEnabled();
    await page.getByTestId("bo-cash-exact").click();
    await page.getByTestId("bo-issue-submit").click();
    await expect(page.getByTestId("bo-ed25519-badge")).toContainText("Firma Ed25519 verificada");

    const cashHasUserInvalid = await page.evaluate(() => {
      const input = document.getElementById("bo-cash-tendered");
      return input ? input.matches(":user-invalid") : true;
    });
    expect(cashHasUserInvalid).toBe(false);

    expect(consoleErrors).toEqual([]);
  });
});
