import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const STUDIO_PORT = process.env.E2E_STUDIO_PORT ?? "3001";
const STUDIO_URL = `http://localhost:${STUDIO_PORT}`;

test.describe("@storefront-redesign — Clean shows.link-Style Mobile-First Storefront, devand-ui Physics & WCAG 2.2 AA", () => {
  test("@storefront-redesign validates / on 375px & 390px mobile + 1440px desktop (direct /e/$slug links, zero QuickPreview/price slop, 0px overflow, CLS <= 0.05, 0 axe)", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    page.on("pageerror", (err) => errors.push(err.message));

    await page.addInitScript(() => {
      let clsTotal = 0;
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const shift = entry as PerformanceEntry & {
            value?: number;
            hadRecentInput?: boolean;
          };
          if (!shift.hadRecentInput && typeof shift.value === "number") {
            clsTotal += shift.value;
          }
        }
        Reflect.set(window, "__evClsTotal", clsTotal);
      });
      obs.observe({ type: "layout-shift", buffered: true });
    });

    // 1. Mobile 375×812 baseline
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/", { waitUntil: "networkidle" });

    await expect(page.locator('header[data-nav-variant="bar"]')).toBeVisible();
    // Clean shows.link cards: no "Desde $..." price noise on home cards
    await expect(page.getByText(/Desde \$/)).toHaveCount(0);
    // ScrollRail arrow buttons are hidden on touch mobile
    await expect(page.getByRole("button", { name: /Desplazar .* hacia atrás/i })).toBeHidden();
    await expect(page.getByRole("button", { name: /Desplazar .* hacia adelante/i })).toBeHidden();

    const overflow375 = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow375).toBeLessThanOrEqual(0);

    // 2. Mobile 390×844 — quick filter + direct poster link to /e/$slug
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);

    const cdmxPill = page.getByRole("button", { name: /^CDMX/i }).first();
    await cdmxPill.click();
    await expect(cdmxPill).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("3 shows").first()).toBeVisible();
    await page.getByRole("button", { name: /^Todo$/i }).click();

    // Clicking a card navigates directly to /e/$slug (no intermediate slop modal)
    const solarisCard = page.getByRole("link", { name: /Solaris Sessions/i }).first();
    await expect(solarisCard).toHaveAttribute("href", "/e/solaris-sessions-vinicola-el-marques");

    // Scroll through page so lazy images load and verify 0 broken images
    await page.evaluate(async () => {
      for (let y = 0; y <= document.body.scrollHeight; y += 600) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 80));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(300);

    const brokenImages = await page.evaluate(() =>
      Array.from(document.querySelectorAll("img"))
        .filter((img) => !img.complete || img.naturalWidth === 0)
        .map((img) => img.getAttribute("src") ?? "unknown"),
    );
    expect(brokenImages).toEqual([]);

    const clsMobile = await page.evaluate(() => {
      const raw: unknown = Reflect.get(window, "__evClsTotal");
      return typeof raw === "number" ? raw : 0;
    });
    expect(clsMobile).toBeLessThanOrEqual(0.05);

    const axeMobileDark = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobileDark.violations).toEqual([]);

    await page.evaluate(() => {
      document.documentElement.setAttribute("data-reduced-motion", "true");
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(250);
    const axeMobileLight = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobileLight.violations).toEqual([]);
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
      document.documentElement.removeAttribute("data-reduced-motion");
    });

    // 3. Desktop 1440×900 — ScrollRail arrows visible + 0px overflow
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);
    await expect(page.getByRole("button", { name: /Desplazar .* hacia adelante/i })).toBeVisible();

    const overflow1440 = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow1440).toBeLessThanOrEqual(0);

    expect(errors).toEqual([]);
  });

  test("@storefront-redesign validates /e/$slug single-column shows.link layout, zero empty sidebar/FAQ slop, progressive sticky bar on ticket add, tier alignment at 375px & free event copy", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);

    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    page.on("pageerror", (err) => errors.push(err.message));

    // 1. Paid event on 375×812 narrow mobile
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/e/solaris-sessions-vinicola-el-marques", { waitUntil: "networkidle" });

    // Ambient flyer tint + centered organizer pill + zero SaaS slop
    await expect(page.locator(".ev-event-backdrop")).toHaveCount(1);
    await expect(page.locator('a[href="/o/solaris-mx"]').first()).toBeVisible();
    await expect(page.getByText(/Auto-advance activo/i)).toHaveCount(0);
    await expect(page.getByText(/Resumen de reserva/i)).toHaveCount(0);
    await expect(page.getByText(/Transparencia PROFECO/i)).toHaveCount(0);
    await expect(page.locator('[data-auto-advance="true"]')).toBeVisible();

    // No sticky bar or empty summary clutter BEFORE adding any ticket
    const stickyBar = page.getByRole("region", { name: "Resumen rápido de reserva móvil" });
    await expect(stickyBar).toHaveCount(0);

    // Share show button works and emits toast
    await page.getByRole("button", { name: /Compartir show/i }).click();
    await expect(page.getByText("Enlace copiado", { exact: true }).first()).toBeVisible();

    // Mesa Viñedo ($10,000) price and + Agregar button remain on the same row at 375px
    const tableTier = page.locator('[data-tier-kind="table"]').first();
    const priceBox = await tableTier.getByText("$10,000 MXN").boundingBox();
    const addBtnBox = await tableTier.getByRole("button", { name: /Agregar/i }).boundingBox();
    expect(priceBox).not.toBeNull();
    expect(addBtnBox).not.toBeNull();
    if (priceBox && addBtnBox) {
      const priceCenterY = priceBox.y + priceBox.height / 2;
      const btnCenterY = addBtnBox.y + addBtnBox.height / 2;
      expect(Math.abs(priceCenterY - btnCenterY)).toBeLessThan(28);
    }

    // Adding 1 general ticket reveals centered checkout summary; sticky bar shows ONLY when scrolled above summary (never covering promo input or duplicating Reserve)
    const generalTier = page.locator('[data-tier-kind="general"]').first();
    await generalTier.getByRole("button", { name: /Agregar/i }).click();
    await expect(page.locator("#summary-heading")).toBeVisible();

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150);
    const stickyPanel = stickyBar.locator("[data-open]");
    await expect(stickyPanel).toHaveAttribute("data-open", "true");
    await expect(stickyBar.getByText("1 boleto")).toBeVisible();
    await expect(stickyBar.getByRole("button", { name: /^Continuar$/i })).toBeVisible();

    await stickyBar.getByRole("button", { name: /^Continuar$/i }).click();
    await page.waitForTimeout(350);
    await expect(stickyPanel).toHaveAttribute("data-open", "false");
    await expect(page.locator("#promo-code-input")).toBeVisible();

    // Lightbox opens and closes cleanly
    await page.getByRole("button", { name: /Ampliar flyer/i }).click();
    await expect(page.locator("dialog[open]").first()).toBeVisible();
    await page.keyboard.press("Escape");

    const overflow375 = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow375).toBeLessThanOrEqual(0);

    // 2. Desktop 1440×900 — clean single column with zero empty summary box until ticket selected
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/e/solaris-sessions-vinicola-el-marques", { waitUntil: "networkidle" });
    await expect(page.locator("#summary-heading")).toHaveCount(0);
    await expect(page.getByTestId("open-seat-map-btn")).toBeVisible();

    // 3. Free event /e/mesa-abierta-promotores-tech-mx on 390×844
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/e/mesa-abierta-promotores-tech-mx", { waitUntil: "networkidle" });
    await expect(page.getByText("Entrada libre").first()).toBeVisible();
    await expect(page.getByText("Sin cargos").first()).toBeVisible();
    await expect(page.getByText("Desde $0 MXN")).toHaveCount(0);

    const overflowFree = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflowFree).toBeLessThanOrEqual(0);

    const axeFree = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeFree.violations).toEqual([]);

    expect(errors).toEqual([]);
  });

  test("@storefront-redesign validates /cdmx taxonomy at 375px and verifies web-studio remains 0ms (data-motion='studio')", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    page.on("pageerror", (err) => errors.push(err.message));

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/cdmx", { waitUntil: "networkidle" });

    await expect(page.getByRole("heading", { level: 1 })).toContainText("Ciudad de México");
    await expect(page.getByText("3 shows")).toBeVisible();
    await expect(page.getByText(/Desde \$/)).toHaveCount(0);

    const overflow375 = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow375).toBeLessThanOrEqual(0);

    const axeCdmx = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeCdmx.violations).toEqual([]);

    // Regression guard: Promoter Studio stays strictly 0ms
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(STUDIO_URL, { waitUntil: "networkidle" });
    const studioMotion = await page.evaluate(() => ({
      dataMotion: document.documentElement.getAttribute("data-motion"),
      motionScale: getComputedStyle(document.documentElement)
        .getPropertyValue("--ev-motion-scale")
        .trim(),
    }));
    expect(studioMotion.dataMotion).toBe("studio");
    expect(studioMotion.motionScale).toBe("0");

    expect(errors).toEqual([]);
  });
});
