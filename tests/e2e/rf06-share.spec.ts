import fs from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const FORBIDDEN_PURPLE = ["#", "837", "dff"].join("");
const DEMO_TICKET_1_QR_NONCE = "obLD1OX2Bxg";
const DEMO_TICKET_1_QR_PAYLOAD =
  "v1.AZsEooweeiG0EJ9KICaQAQ.AZsEooweeiE.1.obLD1OX2Bxg.4cHhbvIg8E-9fd9Z4ZzAv0x_f65GbuQbfB9JjMiYUs5xre4FWtF1G1R3-AAjALZSic68mo1PJOgG1bIPSA5kCw";

function readPngDimensions(buffer: Buffer): {
  readonly isPng: boolean;
  readonly width: number;
  readonly height: number;
} {
  if (buffer.length < 24) return { isPng: false, width: 0, height: 0 };
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  if (!isPng) return { isPng: false, width: 0, height: 0 };
  return {
    isPng: true,
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

test.describe("@rf06-share — F1-008 Canvas 2D Share Generators (1080x1080 + 1080x1920 lazy-loaded) & Edge OG Cards 1200x630", () => {
  test("@rf06-share lazy-loads ShareTicketDrawer on click, renders valid 1080x1080 and 1080x1920 PNGs <600ms without QR leak, validates 1200x630 OG cards, 0 console errors & 0 axe-core WCAG 2.2 AA violations", async ({
    request,
    page,
  }) => {
    const consoleErrors: string[] = [];
    const requestedUrls: string[] = [];

    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));
    page.on("request", (req) => {
      requestedUrls.push(req.url());
    });

    // 1. Abrir /tickets?demo=1 y verificar que el chunk ShareTicketDrawer NO se descarga en carga inicial
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/tickets?demo=1", { waitUntil: "networkidle" });

    await expect(page.getByRole("heading", { level: 1 })).toContainText("Mis boletos");
    await expect(page.getByTestId("share-ticket-drawer")).toHaveCount(0);

    const shareChunkBeforeClick = requestedUrls.filter((u) =>
      /(ShareTicketDrawer|share-canvas|ticket-share|story-share)/i.test(u),
    );
    expect(shareChunkBeforeClick).toEqual([]);

    // 2. Abrir menú ••• y pulsar "Compartir pase" -> dispara lazy-load y genera PNG 1080x1080 (< 600ms)
    await page.getByTestId("ticket-more-btn-EV-9001-QRO").click();
    const shareBtn = page.getByTestId("share-ticket-btn-EV-9001-QRO");
    await expect(shareBtn).toBeVisible();
    await shareBtn.click();

    const drawer = page.getByTestId("share-ticket-drawer");
    await expect(drawer).toBeVisible();

    const previewImg = page.getByTestId("share-preview-img");
    await expect(previewImg).toBeVisible();
    await expect(previewImg).toHaveAttribute("data-share-format", "ticket");
    await expect(previewImg).toHaveAttribute("data-share-width", "1080");
    await expect(previewImg).toHaveAttribute("data-share-height", "1080");

    const ticketRenderMsAttr = await page
      .getByTestId("share-render-ms")
      .getAttribute("data-render-ms");
    expect(ticketRenderMsAttr).not.toBeNull();
    expect(Number(ticketRenderMsAttr)).toBeGreaterThanOrEqual(0);
    expect(Number(ticketRenderMsAttr)).toBeLessThan(600);

    // Verificar seguridad anti-clonación en textos renderizados y DOM del drawer
    const ticketRenderedTexts = (await previewImg.getAttribute("data-rendered-texts")) ?? "";
    const drawerText = (await drawer.textContent()) ?? "";
    expect(ticketRenderedTexts).toContain("EV-••••-8419");
    expect(ticketRenderedTexts).not.toContain(DEMO_TICKET_1_QR_NONCE);
    expect(ticketRenderedTexts).not.toContain(DEMO_TICKET_1_QR_PAYLOAD);
    expect(drawerText).not.toContain(DEMO_TICKET_1_QR_NONCE);
    expect(drawerText).not.toContain(DEMO_TICKET_1_QR_PAYLOAD);

    // Descargar PNG 1080x1080 y validar magic bytes PNG (89 50 4E 47) + IHDR exacto 1080x1080
    const ticketDownloadPromise = page.waitForEvent("download");
    await page.getByTestId("share-download-btn").click();
    const ticketDownload = await ticketDownloadPromise;
    expect(ticketDownload.suggestedFilename()).toMatch(/^eventos-now-ticket-.*\.png$/);
    const ticketPath = await ticketDownload.path();
    expect(ticketPath).not.toBeNull();
    const ticketPngInfo = readPngDimensions(fs.readFileSync(ticketPath!));
    expect(ticketPngInfo).toEqual({ isPng: true, width: 1080, height: 1080 });

    await page.screenshot({ path: "test-results/rf06-share-drawer-ticket-1280.png" });

    // 3. Alternar a Story vertical (1080x1920), medir tiempo <600ms y validar PNG 1080x1920
    const storyTab = page.getByTestId("share-format-story");
    await storyTab.click();
    await expect(storyTab).toHaveAttribute("aria-selected", "true");
    await expect(previewImg).toHaveAttribute("data-share-format", "story");
    await expect(previewImg).toHaveAttribute("data-share-width", "1080");
    await expect(previewImg).toHaveAttribute("data-share-height", "1920");

    const storyRenderMsAttr = await page
      .getByTestId("share-render-ms")
      .getAttribute("data-render-ms");
    expect(storyRenderMsAttr).not.toBeNull();
    expect(Number(storyRenderMsAttr)).toBeGreaterThanOrEqual(0);
    expect(Number(storyRenderMsAttr)).toBeLessThan(600);

    const storyRenderedTexts = (await previewImg.getAttribute("data-rendered-texts")) ?? "";
    expect(storyRenderedTexts).toContain("EV-••••-8419");
    expect(storyRenderedTexts).not.toContain(DEMO_TICKET_1_QR_NONCE);
    expect(storyRenderedTexts).not.toContain(DEMO_TICKET_1_QR_PAYLOAD);

    const storyDownloadPromise = page.waitForEvent("download");
    await page.getByTestId("share-download-btn").click();
    const storyDownload = await storyDownloadPromise;
    expect(storyDownload.suggestedFilename()).toMatch(/^eventos-now-story-.*\.png$/);
    const storyPath = await storyDownload.path();
    expect(storyPath).not.toBeNull();
    const storyPngInfo = readPngDimensions(fs.readFileSync(storyPath!));
    expect(storyPngInfo).toEqual({ isPng: true, width: 1080, height: 1920 });

    await page.screenshot({ path: "test-results/rf06-share-drawer-story-1280.png" });

    // 4. Accesibilidad WCAG 2.2 AA en modo oscuro OLED y modo claro Alabastro
    await expect(page.locator(".ev-ripple-wave")).toHaveCount(0);
    const axeDark = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDark.violations).toEqual([]);

    await page.evaluate(() => {
      document.documentElement.setAttribute("data-reduced-motion", "true");
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(200);

    const axeLight = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeLight.violations).toEqual([]);

    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
      document.documentElement.removeAttribute("data-reduced-motion");
    });
    await page.waitForTimeout(150);

    // 5. Vista móvil 390x844 con drawer abierto: 0px overflow + WCAG 2.2 AA + screenshot
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    const axeMobile = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobile.violations).toEqual([]);
    await page.screenshot({ path: "test-results/rf06-share-drawer-mobile-390.png" });

    // Cerrar drawer y confirmar 0 errores de consola durante todo el flujo /tickets + ShareTicketDrawer
    await page.getByRole("button", { name: "Cerrar", exact: true }).click();
    await expect(page.getByTestId("share-ticket-drawer")).toHaveCount(0);
    expect(consoleErrors).toEqual([]);

    // 6. OG Cards Dinámicas 1200x630 en Edge (/og/event/:slug y /og/org/:slug) + 404 en slugs inválidos
    const ogEventRes = await request.get("/og/event/solaris-sessions-vinicola-el-marques");
    expect(ogEventRes.status()).toBe(200);
    expect(ogEventRes.headers()["content-type"]).toBe("image/svg+xml; charset=utf-8");
    expect(ogEventRes.headers()["cache-control"]).toContain("s-maxage=86400");
    expect(ogEventRes.headers()["cache-tag"]).toBe(
      "og:event:solaris-sessions-vinicola-el-marques",
    );
    expect(ogEventRes.headers()["x-content-type-options"]).toBe("nosniff");
    expect(ogEventRes.headers()["content-security-policy"]).toContain("sandbox");
    const ogEventBody = await ogEventRes.text();
    expect(ogEventBody).toContain(`width="1200" height="630" viewBox="0 0 1200 630"`);
    expect(ogEventBody).toContain("#00C853");
    expect(ogEventBody.toLowerCase()).not.toContain(FORBIDDEN_PURPLE);

    const ogOrgRes = await request.get("/og/org/solaris-mx");
    expect(ogOrgRes.status()).toBe(200);
    expect(ogOrgRes.headers()["cache-tag"]).toBe("og:org:solaris-mx");
    expect(await ogOrgRes.text()).toContain("TIER 3 · VERIFICADO");

    const ogBuyerRes = await request.get("/og/org/jairbonilla");
    expect(ogBuyerRes.status()).toBe(404);
    const ogMissingEventRes = await request.get("/og/event/evento-inexistente-404");
    expect(ogMissingEventRes.status()).toBe(404);

    // Captura visual real 1200x630 embebiendo las SVG vía <img> en el mismo origen (preserva CSP sandbox estricto)
    const origin = new URL(page.url()).origin;
    await page.setViewportSize({ width: 1200, height: 630 });

    await page.setContent(
      `<!doctype html><html lang="es"><body style="margin:0;background:#000"><img src="${origin}/og/event/solaris-sessions-vinicola-el-marques" width="1200" height="630" alt="OG Event Card" style="display:block;width:1200px;height:630px" /></body></html>`,
      { waitUntil: "load" },
    );
    const eventOgDims = await page.locator("img").evaluate((el) => {
      const img = el as HTMLImageElement;
      return { complete: img.complete, width: img.naturalWidth, height: img.naturalHeight };
    });
    expect(eventOgDims).toEqual({ complete: true, width: 1200, height: 630 });
    await page.screenshot({ path: "test-results/rf06-og-event-1200x630.png" });

    await page.setContent(
      `<!doctype html><html lang="es"><body style="margin:0;background:#000"><img src="${origin}/og/org/solaris-mx" width="1200" height="630" alt="OG Org Card" style="display:block;width:1200px;height:630px" /></body></html>`,
      { waitUntil: "load" },
    );
    const orgOgDims = await page.locator("img").evaluate((el) => {
      const img = el as HTMLImageElement;
      return { complete: img.complete, width: img.naturalWidth, height: img.naturalHeight };
    });
    expect(orgOgDims).toEqual({ complete: true, width: 1200, height: 630 });
    await page.screenshot({ path: "test-results/rf06-og-org-1200x630.png" });

    expect(consoleErrors).toEqual([]);
  });
});
