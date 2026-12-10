import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.describe("@rf06-tickets — F1-007 Billetera Digital /tickets (QR SVG Ed25519, Modo Brillo, Tabs Próximos/Pasados, EmptyState & WCAG 2.2 AA)", () => {
  test("@rf06-tickets serves /tickets with private no-store, renders TicketPass + deterministic SVG QR, gate brightness mode, tabs, 0px overflow and 0 axe-core violations dark/light", async ({
    request,
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Verificar cabeceras SSR privadas de /tickets (nunca caché CDN ni Set-Cookie)
    const ssrRes = await request.get("/tickets", {
      headers: { Cookie: "ev_session=must-not-be-cached" },
    });
    expect(ssrRes.status()).toBe(200);
    expect(ssrRes.headers()["cache-control"]).toBe("private, no-store");
    expect(ssrRes.headers()["set-cookie"]).toBeUndefined();

    // 2. Render en desktop 1280x900
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/tickets", { waitUntil: "networkidle" });

    await expect(page.getByRole("heading", { level: 1 })).toContainText("Mis boletos");
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");

    // Resumen de órdenes en tabular-nums visible
    const summary = page.getByTestId("wallet-order-summary");
    await expect(summary).toBeVisible();
    await expect(summary).toContainText("$21,142.86 MXN");

    // TicketPass + SVG QR determinista visible
    const qrSvgs = page.locator('article svg[role="img"][data-qr-version]');
    await expect(qrSvgs.first()).toBeVisible();
    expect(await qrSvgs.count()).toBe(3);
    await expect(qrSvgs.first().locator('rect[fill="#FFFFFF"]')).toHaveCount(1);
    await expect(qrSvgs.first().locator('path[fill="#000000"]')).toHaveCount(1);

    // 3. Probar pestañas Próximos / Pasados
    const pastTab = page.getByRole("tab", { name: /Pasados/i });
    const upcomingTab = page.getByRole("tab", { name: /Próximos/i });
    await expect(upcomingTab).toHaveAttribute("aria-selected", "true");

    await pastTab.click();
    await expect(pastTab).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("heading", { level: 3, name: "Noche de Cosecha · Edición Otoño" }),
    ).toBeVisible();
    await expect(page.getByText("ESCANEADO", { exact: true })).toBeVisible();

    await upcomingTab.click();
    await expect(upcomingTab).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("heading", { level: 3, name: "Solaris Sessions · Vinícola El Marqués" }),
    ).toBeVisible();

    // 4. Probar toggle "Modo brillo de puerta" (alto contraste sobre fondo blanco puro)
    const gateToggle = page.getByTestId("gate-brightness-toggle");
    await expect(gateToggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("gate-brightness-panel")).toHaveCount(0);

    await gateToggle.click();
    await expect(gateToggle).toHaveAttribute("aria-pressed", "true");
    const gatePanel = page.getByTestId("gate-brightness-panel");
    await expect(gatePanel).toBeVisible();
    await expect(gatePanel.locator('svg[role="img"][data-qr-version]')).toBeVisible();

    const gateBg = await gatePanel.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(gateBg).toBe("rgb(255, 255, 255)");

    // Screenshot desktop 1280px (con billetera OLED + panel brillo de puerta)
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    // axe-core WCAG 2.2 AA en modo oscuro OLED (con brillo de puerta abierto; esperar fin de .ev-ripple-wave)
    await expect(page.locator(".ev-ripple-wave")).toHaveCount(0);
    const axeDark = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDark.violations).toEqual([]);

    await page.screenshot({ path: "test-results/rf06-tickets-desktop-1280.png", fullPage: true });

    // axe-core WCAG 2.2 AA en modo claro Alabastro
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-reduced-motion", "true");
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(250);

    const axeLight = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeLight.violations).toEqual([]);

    // Regresar a modo oscuro y cerrar brillo de puerta para validar vista móvil estándar
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
      document.documentElement.removeAttribute("data-reduced-motion");
    });
    await page.waitForTimeout(200);
    await gateToggle.click();
    await expect(gateToggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("gate-brightness-panel")).toHaveCount(0);

    // 5. Vista móvil 390x844: 0px overflow + WCAG 2.2 AA + screenshot
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    await expect(page.locator(".ev-ripple-wave")).toHaveCount(0);
    const axeMobile = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobile.violations).toEqual([]);

    await page.screenshot({ path: "test-results/rf06-tickets-mobile-390.png", fullPage: true });

    // 6. Estado vacío accesible (EmptyState lazy) con CTA a cartelera `/`
    await page.goto("/tickets?empty=1", { waitUntil: "networkidle" });
    await expect(
      page.getByRole("heading", { level: 3, name: "Aún no tienes boletos próximos" }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: /Explorar cartelera/i })).toHaveAttribute("href", "/");

    const axeEmpty = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeEmpty.violations).toEqual([]);

    expect(consoleErrors).toEqual([]);
  });
});
