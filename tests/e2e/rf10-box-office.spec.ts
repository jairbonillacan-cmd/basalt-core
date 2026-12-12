import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const STUDIO_ORIGIN = `http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}`;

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

test.describe("@rf10-box-office — F3-002 Taquilla Presencial / Box Office en Promoter Studio (/box-office, 0ms motion, Ed25519, ESC/POS, corte de turno & WCAG 2.2 AA)", () => {
  test("@rf10-box-office verifies Studio 0ms motion, cash sale with exact change, real Ed25519 signature verification, ESC/POS receipt, balanced shift cut, worst-case layout, and WCAG 2.2 AA", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Navegar a /box-office y confirmar data-motion="studio" (--ev-motion-scale === "0")
    await page.goto(`${STUDIO_ORIGIN}/box-office`, { waitUntil: "networkidle" });
    await expect(page.locator("html")).toHaveAttribute("data-motion", "studio");
    const motionScale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale").trim(),
    );
    expect(motionScale).toBe("0");

    await expect(page.getByRole("heading", { level: 1 })).toContainText("Taquilla Presencial");
    await expect(page.getByTestId("bo-kpi-opening-float")).toHaveText("$2,000.00 MXN");
    await expect(page.getByTestId("bo-kpi-expected-cash")).toHaveText("$2,000.00 MXN");

    // 2. Seleccionar 2 boletos de Acceso General · Taquilla ($950.00 c/u = $1,900.00 MXN) y pagar en efectivo con $2,000.00
    const addGeneralButton = page.getByRole("button", {
      name: /Agregar 1 boleto a Acceso General/i,
    });
    await addGeneralButton.click();
    await addGeneralButton.click();

    await expect(page.getByTestId("bo-order-total")).toHaveText("$1,900.00 MXN");

    await page.locator("#bo-buyer-name").fill("Sofía Velasco");
    await page.locator("#bo-cash-tendered").fill("2000");
    await expect(page.getByTestId("bo-change-due")).toHaveText("$100.00 MXN");

    // 3. Emitir boletos QR Ed25519 y verificar firma real + recibo térmico ESC/POS
    await page.getByTestId("bo-issue-submit").click();

    await expect(page.getByTestId("bo-ed25519-badge")).toContainText("Firma Ed25519 verificada");
    await expect(page.getByTestId("bo-issued-change")).toHaveText("$100.00 MXN");

    const escposBytesText = (await page.getByTestId("bo-escpos-bytes").textContent()) ?? "";
    expect(escposBytesText).toMatch(/\d+\s+bytes/);
    expect(escposBytesText).toContain("GS ( k QR");

    const escposPreview = page.getByTestId("bo-escpos-preview");
    await expect(escposPreview).toContainText("EVENTOS.NOW - TAQUILLA PRESENCIAL");
    await expect(escposPreview).toContainText("$1,900.00 MXN");
    await expect(escposPreview).toContainText("$100.00 MXN");
    await expect(escposPreview).toContainText("[ QR Ed25519 GS(k) VERIFICADO ]");

    // Efectivo esperado en cajón actualizado: $2,000 fondo + $1,900 venta = $3,900.00 MXN
    await expect(page.getByTestId("bo-kpi-expected-cash")).toHaveText("$3,900.00 MXN");
    await expect(page.getByTestId("bo-expected-drawer-cash")).toHaveText("$3,900.00 MXN");
    await expect(page.getByTestId("bo-kpi-tickets")).toContainText("2 activos");

    // 4. Ejecutar corte de turno con conteo físico exacto ($3,900.00 MXN) -> protegido con diálogo + HoldConfirmButton
    await page.locator("#bo-counted-cash").fill("3900");
    await page.getByTestId("bo-run-reconciliation").click();
    const holdCloseBtn = page
      .getByTestId("bo-confirm-shift-close")
      .getByRole("button", { name: /Mantén presionado para cerrar turno/i });
    await expect(holdCloseBtn).toBeVisible();
    const closeBox = await holdCloseBtn.boundingBox();
    if (!closeBox) throw new Error("HoldConfirmButton de cierre de turno sin boundingBox.");
    await page.mouse.move(closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(900);
    await page.mouse.up();

    await expect(page.getByTestId("bo-reconciliation-status")).toContainText("Cuadrado $0.00 MXN");
    await expect(page.getByTestId("bo-audit-logs")).toContainText("box_office.order_issued");
    await expect(page.getByTestId("bo-audit-logs")).toContainText("box_office.shift_closed");

    // Regiones scrollables enfocables por teclado visibles (recibo ESC/POS y tabla de órdenes)
    await expect(page.locator('[role="region"][tabindex="0"]').first()).toBeVisible();

    await assertWcagAndZeroOverflow(page, "rf10-box-office-studio");

    // 5. Resistencia visual worst-case (`?data=worst`): 0px overflow + 0 violaciones WCAG 2.2 AA
    await page.goto(`${STUDIO_ORIGIN}/box-office?data=worst`, { waitUntil: "networkidle" });
    await expect(page.getByText(/Aleksandra Wiśniewska-Kowalczyk/).first()).toBeVisible();
    await assertWcagAndZeroOverflow(page, "rf10-box-office-worst-case");

    expect(consoleErrors).toEqual([]);
  });
});
