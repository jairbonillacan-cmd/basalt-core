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

    // 2. Render en desktop 1280x900 (modo demo explícito permitido únicamente en preview/dev local)
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/tickets?demo=1", { waitUntil: "networkidle" });

    await expect(page.getByRole("heading", { level: 1 })).toContainText("Mis boletos");
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");

    // Sin resumen contable de 4 cifras al fondo (estética limpia Apple Wallet)
    await expect(page.getByTestId("wallet-order-summary")).toHaveCount(0);

    // Menú compacto ••• abre bottom sheet con acciones secundarias
    await page.getByTestId("ticket-more-btn-EV-9001-QRO").click();
    await expect(page.getByTestId("ticket-actions-sheet-EV-9001-QRO")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("ticket-actions-sheet-EV-9001-QRO")).toHaveCount(0);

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

  test("@rf06-tickets AUD1-07 fetches /api/v1/me/tickets with credentials, renders sign-in CTA on 401 and empty state on [] without leaking demo tickets", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 1. Sin sesión (401) -> CTA de inicio de sesión hacia /login?redirectTo=/tickets, cero boletos demo
    await page.route("**/api/v1/me/tickets", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Inicia sesión." } }),
      });
    });

    await page.goto("/tickets", { waitUntil: "networkidle" });
    await expect(page.getByTestId("wallet-signin-cta")).toBeVisible();
    await expect(page.getByTestId("wallet-signin-link")).toHaveAttribute(
      "href",
      "/login?redirectTo=/tickets",
    );
    await expect(page.locator('article svg[role="img"][data-qr-version]')).toHaveCount(0);
    await expect(page.getByText("$21,142.86 MXN")).toHaveCount(0);

    const axeUnauth = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeUnauth.violations).toEqual([]);

    // 2. Sesión autenticada con 0 boletos (200 { tickets: [] }) -> EmptyState, jamás boletos demo
    await page.unroute("**/api/v1/me/tickets");
    await page.route("**/api/v1/me/tickets", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ tickets: [] }),
      });
    });

    await page.goto("/tickets", { waitUntil: "networkidle" });
    await expect(
      page.getByRole("heading", { level: 3, name: "Aún no tienes boletos próximos" }),
    ).toBeVisible();
    await expect(page.getByText("$21,142.86 MXN")).toHaveCount(0);

    // 3. Sesión autenticada con boleto real retornado por /api/v1/me/tickets
    await page.unroute("**/api/v1/me/tickets");
    await page.route("**/api/v1/me/tickets", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          tickets: [
            {
              id: "019b04a2-8c1e-7a21-b410-9f4a20269999",
              orderCode: "EV-2026-API1",
              eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
              eventSlug: "solaris-sessions-vinicola-el-marques",
              eventTitle: "Solaris Sessions · Boleto Autenticado",
              organizerName: "Solaris MX",
              tierLabel: "Acceso General · API",
              holderName: "Usuario Autenticado",
              venue: "Vinícola El Marqués · Querétaro",
              city: "Querétaro",
              month: "DIC",
              day: "19",
              dateLabel: "Sáb 19 Dic · 4:00 PM",
              shortCode: "EV-API1-QRO",
              status: "valid",
              scope: "upcoming",
              qrPayload:
                "v1.AZsEooweeiG0EJ9KICaQAQ.AZsEooweeiE.1.obLD1OX2Bxg.4cHhbvIg8E-9fd9Z4ZzAv0x_f65GbuQbfB9JjMiYUs5xre4FWtF1G1R3-AAjALZSic68mo1PJOgG1bIPSA5kCw",
              keyVersion: 1,
              subtotalCents: 95000,
              serviceFeeCents: 5950,
              vatCents: 952,
              totalPaidCents: 101902,
              paymentMethodLabel: "SPEI · Verificado",
            },
          ],
        }),
      });
    });

    await page.goto("/tickets", { waitUntil: "networkidle" });
    await expect(
      page.getByRole("heading", { level: 3, name: "Solaris Sessions · Boleto Autenticado" }),
    ).toBeVisible();
    await expect(page.getByText("EV-API1-QRO")).toBeVisible();
    expect(pageErrors).toEqual([]);
  });
});
