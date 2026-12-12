import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const STUDIO_ORIGIN = `http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}`;
const CAMILA_CONTACT_ID = "019b04a2-8c1e-7a21-b410-9f4a2026c101";

async function assertWcagAndZeroOverflow(page: Page, screenshotPrefix: string) {
  // 1. Desktop 1280x900: 0px overflow + WCAG 2.2 AA en OLED Oscuro y Alabastro Claro
  await page.setViewportSize({ width: 1280, height: 900 });
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(0);

  const axeDark = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axeDark.violations).toEqual([]);
  await page.screenshot({
    path: `test-results/${screenshotPrefix}-desktop-1280.png`,
    fullPage: true,
  });

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "light");
  });
  await page.waitForTimeout(200);
  const axeLight = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axeLight.violations).toEqual([]);

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "dark");
  });
  await page.waitForTimeout(200);

  // 2. Mobile 390x844: 0px overflow + WCAG 2.2 AA
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(0);

  const axeMobile = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axeMobile.violations).toEqual([]);
  await page.screenshot({
    path: `test-results/${screenshotPrefix}-mobile-390.png`,
    fullPage: true,
  });

  await page.setViewportSize({ width: 1280, height: 900 });
}

test.describe("@rf11-crm — F2-006 CRM de Asistentes LFPDPPP en Promoter Studio (/crm, 0ms motion, opt-out ARCO, campañas con créditos & WCAG 2.2 AA)", () => {
  test("@rf11-crm verifies Studio 0ms motion, immediate ARCO opt-out suppression, campaign dispatch with integer credits, worst-case layout, and WCAG 2.2 AA", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Navegar a /crm y confirmar data-motion="studio" (--ev-motion-scale === "0")
    await page.goto(`${STUDIO_ORIGIN}/crm`, { waitUntil: "networkidle" });
    await expect(page.locator("html")).toHaveAttribute("data-motion", "studio");
    const motionScale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale").trim(),
    );
    expect(motionScale).toBe("0");

    await expect(page.getByRole("heading", { level: 1 })).toContainText("CRM de Asistentes");
    await expect(page.getByTestId("crm-kpi-email-optin")).toHaveText("2");
    await expect(page.getByTestId("crm-kpi-whatsapp-optin")).toHaveText("2");
    await expect(page.getByTestId("crm-kpi-suppressed")).toHaveText("1");
    await expect(page.getByTestId("crm-kpi-credits")).toContainText("1,200 Email");

    // Vista previa inicial: 2 elegibles Email, 2 suprimidos (Valeria sin opt-in email + Mateo revocado ARCO)
    await expect(page.getByTestId("crm-preview-eligible")).toHaveText("2");
    await expect(page.getByTestId("crm-preview-suppressed")).toHaveText("2");

    // 2. Opt-out ARCO/LFPDPPP sobre Camila Mendoza -> requiere confirmación en diálogo danger
    await page.getByTestId(`crm-optout-${CAMILA_CONTACT_ID}`).click();
    await expect(page.getByTestId("crm-confirm-optout")).toBeVisible();
    await page.getByTestId("crm-confirm-optout").click();
    await expect(page.getByTestId("crm-kpi-email-optin")).toHaveText("1");
    await expect(page.getByTestId("crm-kpi-whatsapp-optin")).toHaveText("1");
    await expect(page.getByTestId("crm-kpi-suppressed")).toHaveText("2");
    await expect(page.getByTestId("crm-preview-eligible")).toHaveText("1");
    await expect(page.getByTestId("crm-preview-suppressed")).toHaveText("3");
    await expect(page.getByTestId(`crm-optout-${CAMILA_CONTACT_ID}`)).toHaveCount(0);

    // 3. Crear y despachar campaña Email Resend -> envía solo al contacto con opt-in activo y descuenta 1 crédito
    await page.locator("#crm-campaign-subject").fill("Preventa exclusiva E2E · Solaris CDMX");
    await page
      .locator("#crm-campaign-body")
      .fill("Acceso anticipado de 24 horas para nuestra comunidad con consentimiento LFPDPPP activo.");
    await page.getByTestId("crm-send-campaign").click();

    const campaignsSection = page.getByTestId("crm-campaigns-history");
    await expect(campaignsSection).toContainText("Preventa exclusiva E2E · Solaris CDMX");
    await expect(campaignsSection).toContainText("1 enviado");
    await expect(campaignsSection).toContainText("3 suprimidos LFPDPPP");
    await expect(page.getByTestId("crm-kpi-credits")).toContainText("1,199 Email");

    // Bitácora ARCO + campañas visible y sin PII cruda
    const auditLogs = page.getByTestId("crm-audit-logs");
    await expect(auditLogs).toContainText("crm.contact_opt_out");
    await expect(auditLogs).toContainText("crm.campaign_dispatched");
    const auditText = (await auditLogs.textContent()) ?? "";
    expect(auditText).not.toContain("camila.mendoza@correo.example.com");

    // Región scrollable enfocable por teclado en la tabla de audiencia
    await expect(page.locator('[role="region"][tabindex="0"]').first()).toBeVisible();

    await assertWcagAndZeroOverflow(page, "rf11-crm-studio");

    // 4. Resistencia visual worst-case (`?data=worst`): 0px overflow + 0 violaciones WCAG 2.2 AA
    await page.goto(`${STUDIO_ORIGIN}/crm?data=worst`, { waitUntil: "networkidle" });
    await expect(
      page.getByRole("table").first().getByText("Aleksandra Wiśniewska-Kowalczyk"),
    ).toBeVisible();
    await assertWcagAndZeroOverflow(page, "rf11-crm-worst-case");

    expect(consoleErrors).toEqual([]);
  });
});
