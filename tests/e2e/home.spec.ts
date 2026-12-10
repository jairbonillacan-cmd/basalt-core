import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.describe("eventos.now — Discovery Home (/) E2E + WCAG 2.2 AA", () => {
  test("renders discovery billboard, filters live, opens Quick Preview modal, 0px overflow and 0 axe-core violations", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto("/", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "Trending en México" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Esta semana en México" })).toBeVisible();

    // Verificar que los pósters WebP reales cargaron sin roturas
    const brokenImages = await page.evaluate(() =>
      Array.from(document.querySelectorAll("img"))
        .filter((img) => img.complete && img.naturalWidth === 0)
        .map((img) => img.getAttribute("src")),
    );
    expect(brokenImages).toEqual([]);

    // Verificar 0px overflow desktop
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    // Captura limpia de la portada desktop OLED
    await page.screenshot({ path: "test-results/home-desktop-1280.png", fullPage: true });

    // Auditoría WCAG 2.2 AA desktop OLED
    const axeDesktop = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDesktop.violations).toEqual([]);

    // Interacción 1: abrir Quick Preview desde un póster Trending y validar cálculo SPEI
    await page.getByRole("button", { name: /Solaris Sessions/i }).first().click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/Ahorras .* con SPEI/)).toBeVisible();
    await page.screenshot({ path: "test-results/home-preview-modal.png" });
    await dialog.getByRole("button", { name: "Cerrar", exact: true }).click();
    await expect(dialog).toBeHidden();

    // Interacción 2: filtrar por ciudad CDMX vía chip rápido
    await page.getByRole("button", { name: "CDMX 3", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Ciudad de México" })).toBeVisible();
    await page.getByRole("button", { name: "Ver toda la cartelera" }).click();
    await expect(page.getByRole("heading", { name: "Trending en México" })).toBeVisible();

    // Vista móvil 390×844: 0px overflow + WCAG 2.2 AA + screenshot
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    const axeMobile = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobile.violations).toEqual([]);

    await page.screenshot({ path: "test-results/home-mobile-390.png", fullPage: true });
    expect(consoleErrors).toEqual([]);
  });
});
