import { gzipSync } from "node:zlib";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const EVENT_SLUG = "solaris-sessions-vinicola-el-marques";
const EVENT_PATH = `/e/${EVENT_SLUG}`;

test.describe("@rf02-event — F1-005 Public Event Page /e/{slug}, Mixed Cart, 2x1, Promo, 10m Hold & WCAG 2.2 AA", () => {
  test("@rf02-event proves SSR HTML <45KB gzip zero-cookie with Cache-Tag event:{slug} and real 404 on unknown slug", async ({
    request,
  }) => {
    const res = await request.get(`${EVENT_PATH}?utm_source=ig&fbclid=e2e123`, {
      headers: { Cookie: "ev_session=must-not-leak" },
    });
    expect(res.status()).toBe(200);
    expect(res.headers()["set-cookie"]).toBeUndefined();
    expect(res.headers()["cache-tag"]).toContain(`event:${EVENT_SLUG}`);

    const html = await res.text();
    const gzipKb = gzipSync(Buffer.from(html, "utf8")).length / 1024;
    expect(gzipKb).toBeLessThan(45);

    const notFound = await request.get("/e/evento-inexistente-no-existe-2026");
    expect(notFound.status()).toBe(404);
    expect(notFound.headers()["set-cookie"]).toBeUndefined();
  });

  test("@rf02-event renders /e/{slug} with mixed cart (table+general), 2x1 + NOCHE10 promo, exact SPEI savings, 10m hold countdown, 0px overflow, and 0 axe-core violations on desktop + mobile", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    let capturedHoldBody: Record<string, unknown> | null = null;
    let capturedIdempotencyKey: string | null = null;
    let deleteCalled = false;

    await page.route("**/api/v1/holds", async (route) => {
      const req = route.request();
      capturedIdempotencyKey = req.headers()["idempotency-key"] ?? null;
      capturedHoldBody = req.postDataJSON() as Record<string, unknown>;
      const now = Date.now();
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          holdId: "019b04a2-8c1e-7a21-b410-9f4a20269901",
          holdToken: "e2e_mock_hold_token_256bit_entropy_0001",
          sessionId: "sess_e2e_storefront_0001",
          orderCode: "EV-SOL10M",
          eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
          eventSlug: EVENT_SLUG,
          status: "active",
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 600_000).toISOString(),
          ttlSeconds: 600,
          ttlMs: 600_000,
          remainingSeconds: 600,
          seq: 1,
          items: [],
          promo: {
            promo2x1Applied: true,
            promo2x1DiscountCents: 95_000,
            promoCode: "NOCHE10",
            promoCodeDiscountCents: 109_500,
            totalDiscountCents: 204_500,
          },
          breakdown: {},
        }),
      });
    });

    await page.route("**/api/v1/holds/*", async (route) => {
      if (route.request().method() === "DELETE") {
        deleteCalled = true;
        await route.fulfill({ status: 204, body: "" });
        return;
      }
      await route.continue();
    });

    await page.goto(EVENT_PATH, { waitUntil: "networkidle" });

    // 1. Verificar encabezado, JSON-LD Event + BreadcrumbList y Hero LCP fetchpriority="high"
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Solaris Sessions");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      `https://eventos.now${EVENT_PATH}`,
    );

    const heroImg = page.locator('img[fetchpriority="high"]').first();
    await expect(heroImg).toBeVisible();
    await expect(heroImg).not.toHaveAttribute("loading", "lazy");

    const ldRaw = await page.locator('script[type="application/ld+json"]').first().textContent();
    expect(ldRaw).toBeTruthy();
    const ld = JSON.parse(ldRaw ?? "{}") as { "@graph": Array<Record<string, unknown>> };
    expect(ld["@graph"].some((n) => n["@type"] === "Event")).toBe(true);
    expect(ld["@graph"].some((n) => n["@type"] === "BreadcrumbList")).toBe(true);

    // 2. Verificar atributo de fase auto-advance sin la línea técnica ruidosa de fases partidas
    await expect(page.locator('[data-auto-advance="true"]')).toBeVisible();
    await expect(page.getByText(/Fase 1.*Agotada/i)).toHaveCount(0);

    // 3. Seleccionar carrito mixto: 2x Acceso General Fase 2 (2x1 = -$950) + 1x Mesa Viñedo ($10,000)
    const generalTier = page.locator('[data-tier-kind="general"]').first();
    await generalTier.getByRole("button", { name: /Agregar/i }).click();
    await generalTier.getByRole("button", { name: /Agregar 1 boleto/i }).click();

    const tableTier = page.locator('[data-tier-kind="table"]').first();
    await tableTier.getByRole("button", { name: /Agregar/i }).click();

    await expect(page.getByText("Carrito mixto Mesa + General").first()).toBeVisible();
    await expect(page.getByText(/Promoción 2x1 \(1 boleto gratis\)/i)).toBeVisible();
    await expect(page.getByText("-$950.00 MXN", { exact: true })).toBeVisible();

    // 4. Aplicar código promocional NOCHE10 (10% sobre $10,950 = -$1,095.00 MXN)
    const promoInput = page.locator("#promo-code-input");
    await promoInput.fill("NOCHE10");
    await page.getByRole("button", { name: /^Aplicar$/i }).click();
    await expect(page.getByText("Código NOCHE10", { exact: true })).toBeVisible();
    await expect(page.getByText("-$1,095.00 MXN", { exact: true })).toBeVisible();

    // 5. Verificar breakdown cent-exact en SPEI vs Tarjeta / Apple Pay
    // Neto tickets = $9,855.00 MXN
    // SPEI total exacto = $10,259.98 MXN; ahorro SPEI vs tarjeta = $406.90 MXN; Tarjeta total = $10,666.88 MXN
    await expect(page.getByText("Ahorro SPEI: $406.90 MXN")).toBeVisible();
    await expect(page.getByText("$10,259.98 MXN").first()).toBeVisible();

    await page.getByRole("radio", { name: /Tarjeta \/ Apple Pay/i }).click();
    await expect(page.getByText("$10,666.88 MXN").first()).toBeVisible();

    await page.getByRole("radio", { name: /^SPEI/i }).click();
    await expect(page.getByText("$10,259.98 MXN").first()).toBeVisible();

    // 6. Reservar lugares (10 min) -> verificar POST /api/v1/holds y Countdown activo
    await page.getByRole("button", { name: /Reservar lugares \(10 min\)/i }).click();
    await expect(page.locator('[data-hold-active="true"]')).toBeVisible();
    await expect(page.getByRole("timer", { name: /Tiempo restante de reserva/i })).toBeVisible();
    expect(capturedIdempotencyKey).toBeTruthy();
    expect(capturedHoldBody).not.toBeNull();
    expect(capturedHoldBody?.promoCode).toBe("NOCHE10");

    // 7. Auditoría desktop 1280px: 0px overflow + WCAG 2.2 AA en OLED oscuro y Alabastro claro
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    const axeDark = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDark.violations).toEqual([]);

    await page.screenshot({ path: "test-results/rf02-event-desktop-1280.png", fullPage: true });

    await page.evaluate(() => {
      document.documentElement.setAttribute("data-reduced-motion", "true");
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(300);
    const axeLight = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeLight.violations).toEqual([]);
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
    });
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      document.documentElement.removeAttribute("data-reduced-motion");
    });

    // 8. Vista móvil 390×844: barra sticky se oculta cuando el hold está en pantalla y aparece al subir arriba
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150);
    await expect(
      page.locator('[aria-label="Resumen rápido de reserva móvil"] [data-open="true"]'),
    ).toBeVisible();

    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    const axeMobile = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobile.violations).toEqual([]);

    await page.screenshot({ path: "test-results/rf02-event-mobile-390.png", fullPage: true });

    // 9. Liberar reserva abre confirmación danger-pop con HoldConfirmButton y llama DELETE /api/v1/holds/:holdId
    await page.getByRole("button", { name: /Liberar reserva/i }).click();
    const confirmDialog = page.locator('dialog[open][data-anim="danger-pop"]');
    await expect(confirmDialog).toBeVisible();
    const holdConfirmBtn = confirmDialog.getByRole("button", { name: /Mantener para liberar/i });
    await expect(holdConfirmBtn).toBeVisible();
    const holdBtnBox = await holdConfirmBtn.boundingBox();
    expect(holdBtnBox).not.toBeNull();
    await page.mouse.move(
      holdBtnBox!.x + holdBtnBox!.width / 2,
      holdBtnBox!.y + holdBtnBox!.height / 2,
    );
    await page.mouse.down();
    await page.waitForTimeout(720);
    await page.mouse.up();
    await expect(page.locator('[data-hold-active="true"]')).toHaveCount(0);
    expect(deleteCalled).toBe(true);

    expect(consoleErrors).toEqual([]);
  });
});
