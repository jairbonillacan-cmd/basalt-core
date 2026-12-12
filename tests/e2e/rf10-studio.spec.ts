import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const STUDIO_ORIGIN = `http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}`;
const SEEDED_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";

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
  await page.waitForTimeout(250);
  const axeLight = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axeLight.violations).toEqual([]);

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "dark");
  });
  await page.waitForTimeout(250);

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

test.describe("@rf10-studio — F1-010 Promoter Studio Core (0ms motion, CRUD Eventos/Fases, Cortesías CSV anti-injection, RPs, Órdenes, audit_logs & WCAG 2.2 AA)", () => {
  test("@rf10-studio verifies 0ms motion-scale, Dashboard KPIs, event creation, tier price & single/CSV courtesy audit_logs, RPs, and WCAG 2.2 AA dark/light", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Dashboard en :3001 con data-motion="studio" y --ev-motion-scale === "0"
    await page.goto(`${STUDIO_ORIGIN}/`, { waitUntil: "networkidle" });
    await expect(page.locator("html")).toHaveAttribute("data-motion", "studio");
    const motionScale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale").trim(),
    );
    expect(motionScale).toBe("0");

    await expect(page.getByRole("heading", { level: 1 })).toContainText("Promoter Studio");
    await expect(page.getByTestId("kpi-gross-sales")).toContainText("MXN");
    await expect(page.getByTestId("kpi-organizer-net")).toContainText("MXN");
    await expect(page.getByTestId("kpi-tickets-sold")).toBeVisible();
    await expect(page.getByTestId("kpi-rp-attributed")).toContainText("MXN");
    await expect(page.getByTestId("dashboard-audit-logs")).toBeVisible();

    await assertWcagAndZeroOverflow(page, "rf10-studio-dashboard");

    // 2. Crear evento + fase con auto-advance desde /events/new
    await page.getByRole("link", { name: /^Nuevo evento$/i }).click();
    await page.waitForURL(`${STUDIO_ORIGIN}/events/new`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Crear nuevo evento");

    await page.locator("#new-event-title").fill("Noche Sonora E2E");
    await page.locator("#new-event-venue").fill("Foro Condesa CDMX");
    await page.locator("#tier-price-tier-1").fill("500");
    await page.locator("#tier-capacity-tier-1").fill("120");
    await page.getByRole("button", { name: /Crear evento y administrar fases/i }).click();

    await page.waitForURL(/\/events\/[^/]+$/);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Noche Sonora E2E");

    // 3. Mutar precio de fase -> verifica actualización y registro en audit_logs
    await page.locator("#edit-tier-price").fill("650");
    await page.locator("#edit-tier-capacity").fill("150");
    await page.getByRole("button", { name: /Guardar cambios de fase/i }).click();
    await expect(page.getByText("$650.00 MXN").first()).toBeVisible();
    await expect(page.getByText(/tier\.price_updated/).first()).toBeVisible();

    // 4. Pestaña Cortesías: individual + bloqueo anti CSV-Injection + lote CSV válido
    await page.getByRole("tab", { name: /Cortesías/i }).click();
    await page.locator("#courtesy-single-name").fill("Andrea Salinas");
    await page.locator("#courtesy-single-email").fill("andrea.salinas@privado.mx");
    await page.locator("#courtesy-single-qty").fill("2");
    await page.getByRole("button", { name: /Emitir cortesía individual/i }).click();
    await expect(page.getByText(/courtesy\.issued/).first()).toBeVisible();

    // CSV-Injection bloqueado al instante
    await page
      .locator("#courtesy-csv-textarea")
      .fill("recipientName,recipientEmail,tierId,quantity\n=CMD|'/C calc'!A0,evil@example.mx,,1");
    await expect(page.getByText(/CSV-Injection detectado y bloqueado/i)).toBeVisible();

    // Lote CSV válido -> emite atómicamente
    await page
      .locator("#courtesy-csv-textarea")
      .fill(
        [
          "recipientName,recipientEmail,tierId,quantity",
          "Mariana López,mariana.secret@prensa.mx,,2",
          "Carlos Vega,carlos.secret@disquera.mx,,1",
        ].join("\n"),
      );
    await page.getByRole("button", { name: /Importar cortesías CSV/i }).click();
    await expect(page.getByText(/courtesy\.csv_batch_issued/).first()).toBeVisible();

    // 5. Pestaña RPs -> crear enlace corto /r/{code} con comisión en bps
    await page.getByRole("tab", { name: /^RPs/i }).click();
    await page.locator("#rp-code-input").fill("fer-cdmx");
    await page.locator("#rp-name-input").fill("Fernanda Cruz");
    await page.locator("#rp-commission-input").fill("9.5");
    await page.getByRole("button", { name: /Crear enlace RP/i }).click();
    await expect(page.getByText("/r/fer-cdmx").first()).toBeVisible();
    await expect(page.getByText("9.50%").first()).toBeVisible();

    // 6. Pestaña Auditoría -> verificar entradas de precio y cortesías sin PII de correos crudos
    await page.getByRole("tab", { name: /Auditoría/i }).click();
    const auditPanel = page.getByTestId("event-audit-logs");
    await expect(auditPanel).toBeVisible();
    await expect(auditPanel).toContainText("tier.price_updated");
    await expect(auditPanel).toContainText("courtesy.issued");
    await expect(auditPanel).toContainText("courtesy.csv_batch_issued");
    const auditText = (await auditPanel.textContent()) ?? "";
    expect(auditText).not.toContain("andrea.salinas@privado.mx");
    expect(auditText).not.toContain("mariana.secret@prensa.mx");

    await assertWcagAndZeroOverflow(page, "rf10-studio-event-audit");

    // 7. Pestaña Órdenes en evento sembrado + wrapper scrollable accesible en móvil 390px
    await page.goto(`${STUDIO_ORIGIN}/events/${SEEDED_EVENT_ID}`, { waitUntil: "networkidle" });
    await page.getByRole("tab", { name: /Órdenes/i }).click();
    const ordersTable = page.getByRole("table");
    await expect(ordersTable.getByText("EV-2026-9012")).toBeVisible();
    await expect(ordersTable.getByText("EV-2026-9018")).toBeVisible();

    await page.locator("#orders-status-filter").selectOption("paid");
    await page.locator("#orders-rp-filter").selectOption("valeria-qro");
    await expect(ordersTable.getByText("EV-2026-9012")).toBeVisible();
    await expect(ordersTable.getByText("EV-2026-9018")).toHaveCount(0);

    // Verificar scrollable region focusable (tabIndex=0 + role=region)
    const tableRegion = page.locator('[role="region"][tabindex="0"]').first();
    await expect(tableRegion).toBeVisible();

    await assertWcagAndZeroOverflow(page, "rf10-studio-orders");
    expect(consoleErrors).toEqual([]);
  });
});
