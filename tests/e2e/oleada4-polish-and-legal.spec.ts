import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const STUDIO_ORIGIN = `http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}`;
const SEEDED_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";

async function assertWcagDarkLightAndMobile(page: Page) {
  await page.setViewportSize({ width: 1280, height: 900 });
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(0);

  const axeDark = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axeDark.violations).toEqual([]);

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "light");
  });
  await page.waitForTimeout(150);
  const axeLight = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axeLight.violations).toEqual([]);

  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "dark");
  });
  await page.waitForTimeout(150);

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(0);

  const axeMobile = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axeMobile.violations).toEqual([]);

  await page.setViewportSize({ width: 1280, height: 900 });
}

test.describe("@oleada4 — Editorial Polish, Legal Routes, OLED TrustTierBadge, AuthButton Hierarchy & Toaster", () => {
  test("verifies /privacy and /terms zero-cookie SSR and WCAG 2.2 AA dark/light/mobile", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. /privacy zero-cookie SSR + WCAG 2.2 AA dark/light/mobile
    const privacyRes = await page.goto("/privacy", { waitUntil: "networkidle" });
    expect(privacyRes?.status()).toBe(200);
    expect(privacyRes?.headers()["set-cookie"]).toBeUndefined();
    await expect(page.getByRole("heading", { level: 1, name: /Aviso de Privacidad/i })).toBeVisible();
    await expect(
      page.locator("main").getByRole("link", { name: /cancelar correos/i }),
    ).toHaveAttribute(
      "href",
      "/unsubscribe",
    );
    await assertWcagDarkLightAndMobile(page);

    // 2. /terms zero-cookie SSR + WCAG 2.2 AA dark/light/mobile
    const termsRes = await page.goto("/terms", { waitUntil: "networkidle" });
    expect(termsRes?.status()).toBe(200);
    expect(termsRes?.headers()["set-cookie"]).toBeUndefined();
    await expect(page.getByRole("heading", { level: 1, name: /Términos de uso/i })).toBeVisible();
    await expect(page.getByRole("link", { name: /calculadora pública de tarifas/i })).toHaveAttribute(
      "href",
      "/fees",
    );
    await assertWcagDarkLightAndMobile(page);

    expect(consoleErrors).toEqual([]);
  });

  test("verifies /login AuthButton visual hierarchy and working legal links", async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    const passkeyBtn = page.getByRole("button", { name: /Acceso biométrico/i });
    const appleBtn = page.getByRole("button", { name: /Apple/i });
    const googleBtn = page.getByRole("button", { name: /Google/i });
    await expect(passkeyBtn).toBeVisible();
    await expect(appleBtn).toBeVisible();
    await expect(googleBtn).toBeVisible();

    const [passkeyBg, appleBg, googleBg] = await Promise.all([
      passkeyBtn.evaluate((el) => getComputedStyle(el).backgroundColor),
      appleBtn.evaluate((el) => getComputedStyle(el).backgroundColor),
      googleBtn.evaluate((el) => getComputedStyle(el).backgroundColor),
    ]);
    expect(passkeyBg).not.toBe(appleBg);
    expect(appleBg).toBe(googleBg);

    await page.getByRole("link", { name: /^Privacidad$/i }).first().click();
    await page.waitForURL(/\/privacy$/);
    await expect(page.getByRole("heading", { level: 1, name: /Aviso de Privacidad/i })).toBeVisible();

    expect(consoleErrors).toEqual([]);
  });

  test("verifies unique Home posters, lazy Storefront Toaster, deduplicated EventLightbox caption, and dark-OLED TrustTierBadge", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Home: unique poster-networking-cdmx.webp + lazy Toaster mounted + legal footer links
    await page.goto("/", { waitUntil: "networkidle" });
    await expect(page.locator('[role="region"][aria-label="Notificaciones de eventos.now"]')).toBeAttached();

    const posterCheck = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll<HTMLImageElement>('img[src^="/posters/"]'));
      const srcs = imgs.map((img) => img.getAttribute("src") ?? "");
      const broken = imgs.filter((img) => !img.complete || img.naturalWidth === 0).map((img) => img.src);
      return {
        srcs,
        hasNetworkingPoster: srcs.includes("/posters/poster-networking-cdmx.webp"),
        broken,
      };
    });
    expect(posterCheck.hasNetworkingPoster).toBe(true);
    expect(posterCheck.broken).toEqual([]);

    const footer = page.locator("footer");
    await expect(footer.getByRole("link", { name: /^Privacidad$/i })).toHaveAttribute(
      "href",
      "/privacy",
    );
    await expect(footer.getByRole("link", { name: /^Términos$/i })).toHaveAttribute("href", "/terms");
    await expect(footer.getByRole("link", { name: /^Cancelar correos$/i })).toHaveAttribute(
      "href",
      "/unsubscribe",
    );
    await expect(footer.getByText(/Powered by/i)).toHaveCount(0);

    // 2. Event detail: clean shows.link-style single column, deduplicated lightbox caption, no B2B badge slop
    await page.goto("/e/solaris-sessions-vinicola-el-marques", { waitUntil: "networkidle" });
    await expect(page.getByText(/Presentado por/i)).toBeVisible();
    await expect(page.getByText("TIER 3 · ESTABLECIDO")).toHaveCount(0);

    await page.getByRole("button", { name: /Ampliar flyer/i }).click();
    const lightboxDialog = page.locator("dialog[open]");
    await expect(lightboxDialog).toBeVisible();
    const captionText = await lightboxDialog.locator("p").textContent();
    expect(captionText).toBeTruthy();
    const venueMatches = (captionText ?? "").match(/Vinícola El Marqués/gi) ?? [];
    expect(venueMatches.length).toBe(1);
    await page.keyboard.press("Escape");
    await expect(lightboxDialog).toBeHidden();

    // 3. Organizer profile /o/solaris-mx: single dark-friendly OLED TrustTierBadge (not pure white)
    await page.goto("/o/solaris-mx", { waitUntil: "networkidle" });
    await expect(page.getByText("TIER 3 · ESTABLECIDO")).toHaveCount(1);
    const tierBadgeContainer = page.getByTestId("org-trust-tier-badge").locator("> div").first();
    const badgeBg = await tierBadgeContainer.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(badgeBg).not.toBe("rgb(255, 255, 255)");

    expect(consoleErrors).toEqual([]);
  });

  test("verifies Promoter Studio Toaster, clean copy, localized order payment methods, and Solaris MX consistency", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Studio Dashboard: Toaster mounted + zero internal technical jargon
    await page.goto(`${STUDIO_ORIGIN}/`, { waitUntil: "networkidle" });
    await expect(page.locator('[role="region"][aria-label="Notificaciones de Promoter Studio"]')).toBeAttached();
    const dashboardText = await page.locator("main").innerText();
    expect(dashboardText).not.toMatch(/data-motion|audit_logs|Cents BIGINT|ExportContainerDO/i);

    // 2. Studio Event Detail Orders tab: localized payment methods (no raw APPLE_PAY)
    await page.goto(`${STUDIO_ORIGIN}/events/${SEEDED_EVENT_ID}`, { waitUntil: "networkidle" });
    await page.getByRole("tab", { name: /Órdenes/i }).click();
    const ordersRegion = page.locator("main");
    await expect(ordersRegion.getByRole("table").getByText("SPEI", { exact: false }).first()).toBeVisible();
    const ordersText = await ordersRegion.innerText();
    expect(ordersText).not.toContain("APPLE_PAY");
    expect(ordersText).not.toContain("ExportContainerDO");

    // 3. CRM + Flyer Copilot: unified "Solaris MX" naming (zero "Solaris Live")
    await page.goto(`${STUDIO_ORIGIN}/crm`, { waitUntil: "networkidle" });
    await expect(page.locator("main")).not.toContainText("Solaris Live");

    await page.goto(`${STUDIO_ORIGIN}/events/flyer-copilot`, { waitUntil: "networkidle" });
    const flyerText = await page.locator("main").innerText();
    expect(flyerText).not.toContain("Solaris Live");
    expect(flyerText).not.toContain("<untrusted_hint>");

    expect(consoleErrors).toEqual([]);
  });
});
