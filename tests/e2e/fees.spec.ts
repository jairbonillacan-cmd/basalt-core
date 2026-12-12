import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.describe("eventos.now S0-005 — Storefront /fees & Studio E2E + WCAG 2.2 AA", () => {
  test("renders /fees interactively on desktop and mobile with 0 console errors, 0px overflow, and 0 axe-core violations", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto("/fees", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Tarifas transparentes");

    // Verificar cálculo inicial ($1,000 General SPEI -> $1,071.92 MXN, ahorro $37.12 MXN)
    await expect(page.getByText("$1,071.92 MXN").first()).toBeVisible();
    await expect(page.getByText("Ahorro SPEI: $37.12 MXN")).toBeVisible();

    // Interacción real: cambiar a Mesa VIP -> $10,000 SPEI = $10,361.92 MXN, ahorro $412.96 MXN
    await page.getByRole("radio", { name: /Mesa VIP/i }).click();
    await expect(page.getByText("$10,361.92 MXN").first()).toBeVisible();
    await expect(page.getByText("Ahorro SPEI: $412.96 MXN")).toBeVisible();

    // Cambiar a Tarjeta / Apple Pay -> $10,774.88 MXN
    await page.getByRole("radio", { name: /Tarjeta \/ Apple Pay/i }).click();
    await expect(page.getByText("$10,774.88 MXN").first()).toBeVisible();

    // Volver a SPEI para captura desktop
    await page.getByRole("radio", { name: /^SPEI/i }).click();
    await expect(page.getByText("Ahorro SPEI: $412.96 MXN")).toBeVisible();

    // Verificar 0px overflow desktop
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    // Auditoría WCAG 2.2 AA con axe-core en OLED Oscuro
    const axeDesktopDark = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDesktopDark.violations).toEqual([]);

    await page.screenshot({ path: "test-results/fees-desktop-1280.png", fullPage: true });

    // Auditoría WCAG 2.2 AA también en Alabastro Claro (sin transición en vuelo al cambiar polaridad)
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-reduced-motion", "true");
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(50);
    const axeDesktopLight = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDesktopLight.violations).toEqual([]);
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
    });
    await page.waitForTimeout(50);
    await page.evaluate(() => {
      document.documentElement.removeAttribute("data-reduced-motion");
    });

    // Verificar vista móvil 390×844 (0px overflow + WCAG 2.2 AA)
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    const axeMobile = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobile.violations).toEqual([]);

    await page.screenshot({ path: "test-results/fees-mobile-390.png", fullPage: true });
    expect(consoleErrors).toEqual([]);
  });

  test("renders isolated Promoter Studio on :3001 with data-motion=studio (0ms) and 0 axe-core violations", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto(`http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}/`, {
      waitUntil: "networkidle",
    });
    await expect(page.locator("html")).toHaveAttribute("data-motion", "studio");
    const motionScale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale").trim(),
    );
    expect(motionScale).toBe("0");

    const axeStudio = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeStudio.violations).toEqual([]);
    await page.screenshot({ path: "test-results/studio-desktop-1280.png", fullPage: true });
    expect(consoleErrors).toEqual([]);
  });
});
