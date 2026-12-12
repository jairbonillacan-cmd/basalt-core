import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

const STUDIO_ORIGIN = `http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}`;
const SEEDED_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";

async function holdPointerOn(page: Page, locator: Locator, holdMs: number) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error("El botón HoldConfirmButton no tiene boundingBox visible.");
  }
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.waitForTimeout(holdMs);
  await page.mouse.up();
}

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

test.describe("@rf05-refund - F1-011 Studio HoldConfirmButton, Immediate QR Revocation, Audit Log & Massive CSV Export (>10k)", () => {
  test("@rf05-refund requires hold >= 750ms (early release aborts), revokes QR immediately, logs order.refunded_and_revoked, exports >10k CSV with SHA-256, and passes WCAG 2.2 AA dark/light with 0px overflow", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto(`${STUDIO_ORIGIN}/events/${SEEDED_EVENT_ID}`, { waitUntil: "networkidle" });
    await expect(page.locator("html")).toHaveAttribute("data-motion", "studio");
    const motionScale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale").trim(),
    );
    expect(motionScale).toBe("0");

    // 1. Abrir pestaña Órdenes
    await page.getByRole("tab", { name: /Órdenes/i }).click();
    await expect(page.getByRole("table").getByText("EV-2026-9012")).toBeVisible();

    const holdWrap9012 = page.getByTestId("hold-refund-EV-2026-9012");
    const holdBtn9012 = holdWrap9012.getByRole("button", {
      name: /Mantén para reembolsar y revocar QR · EV-2026-9012/i,
    });
    await expect(holdBtn9012).toBeVisible();

    // 2. Soltar ANTES de 750ms (~180ms) -> NO debe disparar el reembolso ni revocar el QR
    await holdPointerOn(page, holdBtn9012, 180);
    await expect(holdBtn9012).toBeVisible();
    await expect(page.getByTestId("order-revoked-status-EV-2026-9012")).toHaveCount(0);

    // 3. Mantener presionado >= 850ms -> confirma reembolso y revoca QR inmediatamente
    await holdPointerOn(page, holdBtn9012, 900);
    await expect(page.getByTestId("order-revoked-status-EV-2026-9012")).toBeVisible();
    await expect(page.getByText(/Reembolsada · QR revocado/i).first()).toBeVisible();
    await expect(page.getByTestId("hold-refund-EV-2026-9012")).toHaveCount(0);

    // 4. Soporte de teclado (Space): pulsación corta no confirma; mantener Space >= 850ms confirma EV-2026-9018
    const holdBtn9018 = page
      .getByTestId("hold-refund-EV-2026-9018")
      .getByRole("button", { name: /Mantén para reembolsar y revocar QR · EV-2026-9018/i });
    await holdBtn9018.focus();
    await page.keyboard.down(" ");
    await page.waitForTimeout(150);
    await page.keyboard.up(" ");
    await expect(holdBtn9018).toBeVisible();

    await page.keyboard.down(" ");
    await page.waitForTimeout(900);
    await page.keyboard.up(" ");
    await expect(page.getByTestId("order-revoked-status-EV-2026-9018")).toBeVisible();

    // 5. Exportar CSV (+10k filas) -> muestra conteo >10k, motor ExportContainerDO, SHA-256 y enlace de descarga
    const exportBtn = page.getByTestId("export-orders-csv-btn");
    await expect(exportBtn).toBeVisible();
    await exportBtn.click();

    const exportSummary = page.getByTestId("export-csv-summary");
    await expect(exportSummary).toBeVisible();
    await expect(exportSummary).toContainText("10,050 filas");
    await expect(exportSummary).toContainText("export_container_do");
    await expect(exportSummary).toContainText(/SHA-256:\s*[0-9a-f]{64}/);
    await expect(page.getByTestId("export-csv-download-link")).toHaveAttribute(
      "download",
      /\.csv$/,
    );

    // Verificar WCAG 2.2 AA dark/light + 0px overflow 390px en pestaña Órdenes
    await assertWcagAndZeroOverflow(page, "rf05-studio-refund-orders");

    // 6. Pestaña Auditoría -> verificar entrada inmutable order.refunded_and_revoked sin PII cruda
    await page.getByRole("tab", { name: /Auditoría/i }).click();
    const auditPanel = page.getByTestId("event-audit-logs");
    await expect(auditPanel).toBeVisible();
    await expect(auditPanel).toContainText("order.refunded_and_revoked");
    await expect(auditPanel).toContainText("EV-2026-9012");
    await expect(auditPanel).toContainText("report.export_generated");

    await assertWcagAndZeroOverflow(page, "rf05-studio-refund-audit");
    expect(consoleErrors).toEqual([]);
  });
});
