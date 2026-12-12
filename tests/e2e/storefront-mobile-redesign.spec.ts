import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const STUDIO_PORT = process.env.E2E_STUDIO_PORT ?? "3001";
const STUDIO_URL = `http://localhost:${STUDIO_PORT}`;

test.describe("@storefront-redesign — Mobile-First Editorial Storefront, devand-ui Physics & WCAG 2.2 AA", () => {
  test("@storefront-redesign validates / on 375px & 390px mobile + 1440px desktop (Dark & Light, QuickPreview sheet, copy toast, 0px overflow, CLS <= 0.05, 0 axe)", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);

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

    // 1. Mobile 375×812 — strict narrow-phone baseline
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/", { waitUntil: "networkidle" });

    await expect(page.locator('header[data-nav-variant="bar"]')).toBeVisible();

    // Free event shows "Entrada libre", never "Desde $0 MXN"
    await expect(page.getByText("Entrada libre").first()).toBeVisible();
    await expect(page.getByText("Desde $0 MXN")).toHaveCount(0);

    // ScrollRail arrow buttons are hidden on touch mobile
    await expect(page.getByRole("button", { name: /Desplazar .* hacia atrás/i })).toBeHidden();
    await expect(page.getByRole("button", { name: /Desplazar .* hacia adelante/i })).toBeHidden();

    // Zero horizontal overflow at 375px
    const overflow375 = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow375).toBeLessThanOrEqual(0);

    // 2. Mobile 390×844 — quick filter + QuickPreview bottom sheet + copy toast
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);

    // Click CDMX quick-filter pill -> active state + filtered results
    const cdmxPill = page.getByRole("button", { name: /^CDMX/i }).first();
    await cdmxPill.click();
    await expect(cdmxPill).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("3 shows").first()).toBeVisible();

    // Return to Todo
    await page.getByRole("button", { name: /^Todo$/i }).click();

    // Click Trending card -> QuickPreview opens as mobile bottom sheet
    await page.getByRole("button", { name: /Solaris Sessions/i }).first().click();
    const sheetDialog = page.locator('dialog[data-placement="sheet"]');
    await expect(sheetDialog).toBeVisible();

    // Copy link button provides inline feedback inside the modal and queues toast for MWG top-layer drain on close
    await sheetDialog.getByRole("button", { name: /Copiar enlace/i }).click();
    await expect(sheetDialog.getByRole("button", { name: "Copiado" })).toBeVisible();

    // Close sheet with Escape -> queued toast drains onto top layer
    await page.keyboard.press("Escape");
    await expect(sheetDialog).toBeHidden();
    await expect(page.getByText("Enlace del show copiado")).toBeVisible();

    // Scroll through page so lazy images load and check broken images = 0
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

    const overflow390 = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow390).toBeLessThanOrEqual(0);

    // WCAG 2.2 AA audit in Dark & Light on mobile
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

    // 3. Desktop 1440×900 — ScrollRail arrows visible + centered QuickPreview dialog
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);
    await expect(page.getByRole("button", { name: /Desplazar .* hacia adelante/i })).toBeVisible();

    await page.getByRole("button", { name: /Solaris Sessions/i }).first().click();
    const centerDialog = page.locator('dialog[data-placement="center"]');
    await expect(centerDialog).toBeVisible();
    // Ratchet: no duplicated B2B "Tier 3" jargon and fits cleanly on desktop without ugly outer scrollbar
    await expect(centerDialog.getByText(/Tier \d/i)).toHaveCount(0);
    const dialogScrollMetrics = await centerDialog.evaluate((el) => {
      const body = el.querySelector(".ev-scroll-thin");
      return {
        dialogOverflow: getComputedStyle(el).overflowY,
        bodyOverflowY: body ? body.scrollHeight - body.clientHeight : 0,
      };
    });
    expect(dialogScrollMetrics.dialogOverflow).toBe("hidden");
    expect(dialogScrollMetrics.bodyOverflowY).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(centerDialog).toBeHidden();

    const overflow1440 = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow1440).toBeLessThanOrEqual(0);

    expect(errors).toEqual([]);
  });

  test("@storefront-redesign validates /e/$slug mobile thumb-zone sticky bar, tier alignment at 375px, ambient backdrop, share action & free event copy", async ({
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

    // Ambient flyer tint + top organizer pill + no internal jargon badge
    await expect(page.locator(".ev-event-backdrop")).toHaveCount(1);
    await expect(page.locator('a[href="/o/solaris-mx"]').first()).toBeVisible();
    await expect(page.getByText(/Auto-advance activo/i)).toHaveCount(0);
    await expect(page.locator('[data-auto-advance="true"]')).toBeVisible();

    // Thumb-zone sticky bar is immediately visible BEFORE selecting any tickets
    const stickyBar = page.getByRole("region", { name: "Resumen rápido de reserva móvil" });
    await expect(stickyBar).toBeVisible();
    await expect(stickyBar.getByRole("link", { name: /Elegir boletos/i })).toBeVisible();

    // Share event button works and emits toast
    await page.getByRole("button", { name: /Compartir evento/i }).click();
    await expect(page.getByText("Enlace copiado")).toBeVisible();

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

    // Adding 1 general ticket morphs mobile sticky bar to show quantity, rolling total & Reserve CTA
    const generalTier = page.locator('[data-tier-kind="general"]').first();
    await generalTier.getByRole("button", { name: /Agregar/i }).click();
    await expect(stickyBar.getByText("1 lugar")).toBeVisible();
    await expect(stickyBar.getByRole("button", { name: /Reservar \(10 min\)/i })).toBeVisible();

    // Lightbox opens and closes cleanly
    await page.getByRole("button", { name: /Ampliar flyer/i }).click();
    await expect(page.locator("dialog[open]").first()).toBeVisible();
    await page.keyboard.press("Escape");

    // Zero horizontal overflow at 375px
    const overflow375 = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow375).toBeLessThanOrEqual(0);

    // 2. Desktop 1440×900 — actionable right rail with no dead dashed empty box
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/e/solaris-sessions-vinicola-el-marques", { waitUntil: "networkidle" });
    const summaryHeading = page.locator("#summary-heading");
    await expect(summaryHeading).toBeVisible();
    await expect(page.getByRole("link", { name: /Elegir boletos/i }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Ver mapa de asientos/i })).toBeVisible();

    // 3. Free event /e/mesa-abierta-promotores-tech-mx on 390×844
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/e/mesa-abierta-promotores-tech-mx", { waitUntil: "networkidle" });
    await expect(page.getByText("Entrada libre").first()).toBeVisible();
    await expect(page.getByText("Sin cargos de servicio").first()).toBeVisible();
    await expect(page.getByText("Desde $0 MXN")).toHaveCount(0);

    const freeSticky = page.getByRole("region", { name: "Resumen rápido de reserva móvil" });
    await expect(freeSticky).toBeVisible();
    await expect(freeSticky.getByText("Entrada libre")).toBeVisible();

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
