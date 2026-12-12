import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const EVENT_PATH = "/e/solaris-sessions-vinicola-el-marques";
const STUDIO_ORIGIN = `http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}`;
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function assertWcagAndZeroOverflow(page: Page, screenshotPrefix: string) {
  // 1. Desktop 1280x900 OLED Dark
  await page.setViewportSize({ width: 1280, height: 900 });
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(0);

  const axeDark = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  expect(axeDark.violations).toEqual([]);
  await page.screenshot({
    path: `test-results/${screenshotPrefix}-desktop-1280.png`,
    fullPage: true,
  });

  // 2. Desktop 1280x900 Alabastro Light
  await page.evaluate(() => {
    document.documentElement.setAttribute("data-reduced-motion", "true");
    document.documentElement.setAttribute("data-theme", "light");
  });
  await page.waitForTimeout(250);
  const axeLight = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  expect(axeLight.violations).toEqual([]);

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "dark");
    document.documentElement.removeAttribute("data-reduced-motion");
  });
  await page.waitForTimeout(250);

  // 3. Mobile 390x844
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(0);

  const axeMobile = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  expect(axeMobile.violations).toEqual([]);
  await page.screenshot({
    path: `test-results/${screenshotPrefix}-mobile-390.png`,
    fullPage: true,
  });

  await page.setViewportSize({ width: 1280, height: 900 });
}

test.describe("@rf03-map — F2-001 Lazy SeatMap LOD 20k >=55 FPS, ARIA SeatGrid Keyboard Fallback & Studio Venue Editor", () => {
  test("@rf03-map lazy-loads SeatMapPanel on /e/{slug}, profiles 20,000 seats >=55 FPS, selects A-12 via ARIA keyboard navigation, and passes WCAG 2.2 AA dark/light/mobile", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    const initialRequests: string[] = [];
    let trackingInitial = true;
    page.on("request", (req) => {
      if (trackingInitial) {
        initialRequests.push(req.url());
      }
    });

    let lockedSeatIds: string[] = [];
    let releasedWithToken = false;

    await page.route("**/api/v1/events/*/seats/lock", async (route) => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON() as { seatIds?: string[] };
        lockedSeatIds = body.seatIds ?? [];
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            seatLockId: "019b04a2-8c1e-7a21-b410-9f4a20289901",
            lockToken: "e2e_mock_seat_lock_token_256bit_entropy_001",
            sessionId: route.request().headers()["x-session-id"] ?? "sess_web_e2e",
            eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
            seatIds: ["019b04a2-8c1e-7a21-b410-9f4a2028000c"],
            seatLabels: lockedSeatIds,
            expiresAtIso: new Date(Date.now() + 600_000).toISOString(),
            ttlSeconds: 600,
            seq: 1,
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.route("**/api/v1/events/*/seats/lock/*", async (route) => {
      if (route.request().method() === "DELETE") {
        const lockToken = route.request().headers()["x-lock-token"] ?? "";
        const sessionId = route.request().headers()["x-session-id"] ?? "";
        releasedWithToken = lockToken.length > 16 && sessionId.length > 0;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            released: true,
            seatId: "019b04a2-8c1e-7a21-b410-9f4a2028000c",
            seatLabel: "A-12",
            status: "available",
            seq: 2,
          }),
        });
        return;
      }
      await route.continue();
    });

    // 1. Cargar /e/{slug} y verificar 0 descarga lazy de SeatMapPanel en carga inicial
    await page.goto(EVENT_PATH, { waitUntil: "networkidle" });
    trackingInitial = false;

    const eagerSeatMapChunks = initialRequests.filter((url) =>
      /SeatMapPanel|seat-map-engine|seat-map\./i.test(url),
    );
    expect(eagerSeatMapChunks).toEqual([]);
    await expect(page.getByTestId("seat-map-panel")).toHaveCount(0);

    // 2. Abrir mapa interactivo bajo demanda en vista estándar -> botón benchmark 20k NO expuesto a compradores
    await page.getByTestId("open-seat-map-btn").click();
    await expect(page.getByTestId("seat-map-panel")).toBeVisible();
    await expect(page.getByTestId("seat-map-canvas")).toBeVisible();
    await expect(page.getByTestId("seat-map-mode-20k")).toHaveCount(0);

    // 3. Cargar con flag ?bench=1 para perfilar Arena 20,000 asientos >= 55 FPS (< 18.18ms)
    await page.goto(`${EVENT_PATH}?bench=1`, { waitUntil: "networkidle" });
    await page.getByTestId("open-seat-map-btn").click();
    await expect(page.getByTestId("seat-map-panel")).toBeVisible();
    await page.getByTestId("seat-map-mode-20k").click();
    const fpsMeter = page.getByTestId("seat-map-fps-meter");
    await expect(fpsMeter).toHaveAttribute("data-total-seats", "20000");

    await page.getByTestId("seat-map-run-benchmark").click();
    const frameMs = Number(await fpsMeter.getAttribute("data-frame-ms"));
    const fps = Number(await fpsMeter.getAttribute("data-fps"));
    expect(frameMs).toBeGreaterThan(0);
    expect(frameMs).toBeLessThan(18.18);
    expect(fps).toBeGreaterThanOrEqual(55);

    // 4. Volver al plano del evento y cambiar al fallback 100% teclado ARIA (<SeatGrid>)
    await page.getByTestId("seat-map-mode-event").click();
    await page.getByRole("tab", { name: /Teclado accesible \(ARIA\)/i }).click();
    await expect(page.getByTestId("seat-map-aria-fallback")).toBeVisible();

    const grid = page.locator('[data-testid="seat-map-aria-fallback"] [role="grid"]');
    await expect(grid).toBeVisible();
    expect(await grid.locator('[role="row"]').count()).toBeGreaterThan(0);
    expect(await grid.locator('[role="gridcell"]').count()).toBeGreaterThan(0);

    // Navegación por teclado: foco en A-11 -> ArrowRight -> A-12 -> Enter selecciona A-12
    const seatA11 = grid.locator('button[data-seat-id="A-11"]');
    const seatA12 = grid.locator('button[data-seat-id="A-12"]');
    await seatA11.focus();
    await page.keyboard.press("ArrowRight");
    await expect(seatA12).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(seatA12).toHaveAttribute("aria-pressed", "true");
    await expect(seatA12).toHaveAttribute("data-state", "selected");

    // Confirmar bloqueo atómico vía API mockeada
    await page.getByTestId("seat-map-confirm-lock").click();
    expect(lockedSeatIds).toEqual(["A-12"]);
    await expect(page.getByText(/Asientos bloqueados 10 min: A-12/i)).toBeVisible();

    // 5. Auditoría WCAG 2.2 AA en OLED Dark, Alabastro Light y Mobile 390px + 0px overflow
    await assertWcagAndZeroOverflow(page, "rf03-storefront-seat-map");

    // 6. Liberar bloqueo verificando headers anti-IDOR
    await page.getByTestId("seat-map-release-lock").click();
    expect(releasedWithToken).toBe(true);
    await expect(page.getByText("Asientos liberados", { exact: true })).toBeVisible();

    expect(consoleErrors).toEqual([]);
  });

  test("@rf03-map renders Studio visual venue editor /events/venue-map with 0ms motion, batch section generator, JSON validation, 0px overflow, and 0 axe-core violations", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto(`${STUDIO_ORIGIN}/events/venue-map`, { waitUntil: "networkidle" });

    // 1. Verificar data-motion="studio" y --ev-motion-scale === "0"
    await expect(page.locator("html")).toHaveAttribute("data-motion", "studio");
    const motionScale = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--ev-motion-scale").trim(),
    );
    expect(motionScale).toBe("0");

    await expect(page.getByRole("heading", { level: 1 })).toContainText(/Editor visual de venue/i);
    await expect(page.getByTestId("venue-editor-canvas")).toBeVisible();
    await expect(page.getByTestId("venue-kpi-sections")).toHaveText("3");
    await expect(page.getByTestId("venue-kpi-seats")).toHaveText("98");

    // 2. Generar nueva sección de mesas VIP en lote
    await page.locator("#venue-new-section-name").fill("Palco Terraza E2E");
    await page.locator("#venue-new-section-kind").selectOption("table");
    await page.locator("#venue-new-section-price").fill("12500");
    await page.locator("#venue-new-section-prefix").fill("P");
    await page.locator("#venue-new-section-rows").fill("2");
    await page.locator("#venue-new-section-seats").fill("5");
    await page.getByTestId("venue-add-section-btn").click();

    await expect(page.getByTestId("venue-kpi-sections")).toHaveText("4");
    await expect(page.getByTestId("venue-kpi-seats")).toHaveText("108");

    // 3. Validar plano y comprobar JSON exportado con precios enteros en centavos
    await page.getByTestId("venue-validate-btn").click();
    await expect(page.getByText(/Plano de venue válido y listo para publicar/i)).toBeVisible();

    const jsonText = (await page.getByTestId("venue-exported-json").textContent()) ?? "";
    const parsed = JSON.parse(jsonText) as {
      sections: Array<{ name: string; priceCents: number }>;
      seats: Array<{ label: string; priceCents: number }>;
    };
    expect(parsed.sections).toHaveLength(4);
    expect(parsed.seats).toHaveLength(108);
    expect(parsed.sections.some((s) => s.name === "Palco Terraza E2E" && s.priceCents === 1_250_000)).toBe(
      true,
    );

    // 4. Auditoría WCAG 2.2 AA en Dark, Light y Mobile 390px + 0px overflow
    await assertWcagAndZeroOverflow(page, "rf03-studio-venue-editor");
    expect(consoleErrors).toEqual([]);
  });
});
