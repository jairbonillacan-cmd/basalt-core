import { gzipSync } from "node:zlib";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.describe("@rf01-seo — F1-001 Programmatic SEO Taxonomy, Edge Cache-Tag Purge, Sitemaps & JSON-LD", () => {
  test("@rf01-seo proves HTML SSR <45KB gzip zero-cookie, marketing param normalization, Cache-Tag HIT/purge <5s, and real 404/301", async ({
    request,
  }) => {
    // Asegurar estado limpio antes de medir MISS -> HIT -> PURGE -> MISS
    await request.post("/_internal/cache/purge", {
      data: { tags: ["feed", "city:cdmx", "cat:musica", "sitemap", "static"] },
    });

    // 1. Home `/` SSR zero-cookie + HTML < 45 kB gzip + Cache-Tag: feed
    const homeRes = await request.get("/?utm_source=instagram&fbclid=test123", {
      headers: { Cookie: "ev_session=must-not-leak" },
    });
    expect(homeRes.status()).toBe(200);
    expect(homeRes.headers()["set-cookie"]).toBeUndefined();
    expect(homeRes.headers()["cache-control"]).toContain("s-maxage=300");
    expect(homeRes.headers()["cache-tag"]).toContain("feed");
    expect(homeRes.headers()["x-cache"]).toBe("MISS");

    const homeHtml = await homeRes.text();
    const homeGzipKb = gzipSync(Buffer.from(homeHtml, "utf8")).length / 1024;
    expect(homeGzipKb).toBeLessThan(45);

    // 2. Segunda petición a `/` con otro param de tracking debe ser HIT
    const homeHitRes = await request.get("/?gclid=other999&rp=promo1");
    expect(homeHitRes.status()).toBe(200);
    expect(homeHitRes.headers()["x-cache"]).toBe("HIT");
    expect(homeHitRes.headers()["set-cookie"]).toBeUndefined();

    // 3. Ruta de taxonomía 3 niveles `/cdmx/musica/esta-semana`: MISS -> HIT -> PURGE (<5s) -> MISS
    const comboMiss = await request.get("/cdmx/musica/esta-semana?utm_campaign=launch", {
      headers: { Cookie: "ev_session=must-not-leak" },
    });
    expect(comboMiss.status()).toBe(200);
    expect(comboMiss.headers()["set-cookie"]).toBeUndefined();
    expect(comboMiss.headers()["cache-tag"]).toContain("city:cdmx");
    expect(comboMiss.headers()["cache-tag"]).toContain("cat:musica");
    expect(comboMiss.headers()["x-cache"]).toBe("MISS");

    const comboHtml = await comboMiss.text();
    const comboGzipKb = gzipSync(Buffer.from(comboHtml, "utf8")).length / 1024;
    expect(comboGzipKb).toBeLessThan(45);

    const comboHit = await request.get("/cdmx/musica/esta-semana");
    expect(comboHit.headers()["x-cache"]).toBe("HIT");

    const purgeStarted = Date.now();
    const purgeRes = await request.post("/_internal/cache/purge", {
      data: { tags: ["city:cdmx"] },
    });
    const elapsedMs = Date.now() - purgeStarted;
    expect(purgeRes.status()).toBe(200);
    const purgeJson = (await purgeRes.json()) as {
      ok: boolean;
      purgedUrls: number;
      durationMs: number;
    };
    expect(purgeJson.ok).toBe(true);
    expect(purgeJson.purgedUrls).toBeGreaterThanOrEqual(1);
    expect(purgeJson.durationMs).toBeLessThan(5000);
    expect(elapsedMs).toBeLessThan(5000);

    const comboAfterPurge = await request.get("/cdmx/musica/esta-semana");
    expect(comboAfterPurge.status()).toBe(200);
    expect(comboAfterPurge.headers()["x-cache"]).toBe("MISS");

    // 4. Orden no canónico `/musica/cdmx` -> 301 `/cdmx/musica`
    const nonCanonical = await request.get("/musica/cdmx", { maxRedirects: 0 });
    expect(nonCanonical.status()).toBe(301);
    expect(nonCanonical.headers()["location"]).toMatch(/\/cdmx\/musica$/);

    // 5. Slug inexistente `/jairbonilla` -> 404 HTTP real (cero soft-404)
    const notFound = await request.get("/jairbonilla");
    expect(notFound.status()).toBe(404);
    expect(notFound.headers()["set-cookie"]).toBeUndefined();

    // 6. Sitemaps XML particionados + robots.txt
    const robots = await request.get("/robots.txt");
    expect(robots.status()).toBe(200);
    expect(await robots.text()).toContain("Sitemap:");

    const sitemapIndex = await request.get("/sitemap-index.xml");
    expect(sitemapIndex.status()).toBe(200);
    expect(sitemapIndex.headers()["content-type"]).toContain("application/xml");
    const indexXml = await sitemapIndex.text();
    expect(indexXml).toContain("/sitemaps/static.xml");
    expect(indexXml).toContain("/sitemaps/taxonomy.xml");
    expect(indexXml).toContain("/sitemaps/organizers.xml");
    expect(indexXml).toContain("/sitemaps/events-1.xml");

    for (const part of [
      "/sitemaps/static.xml",
      "/sitemaps/taxonomy.xml",
      "/sitemaps/organizers.xml",
      "/sitemaps/events-1.xml",
    ]) {
      const partRes = await request.get(part);
      expect(partRes.status()).toBe(200);
      expect(partRes.headers()["content-type"]).toContain("application/xml");
      const xml = await partRes.text();
      expect(xml).toContain("<urlset");
      expect(xml).toContain("<loc>");
    }
  });

  test("@rf01-seo validates JSON-LD Organization/Event/BreadcrumbList, canonical links, WCAG 2.2 AA and captures desktop+mobile screenshots", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Verificar JSON-LD Organization + Event en Home `/`
    await page.goto("/", { waitUntil: "networkidle" });
    const homeLdRaw = await page.locator('script[type="application/ld+json"]').first().textContent();
    expect(homeLdRaw).toBeTruthy();
    const homeLd = JSON.parse(homeLdRaw ?? "{}") as {
      "@context": string;
      "@graph": Array<Record<string, unknown>>;
    };
    expect(homeLd["@context"]).toBe("https://schema.org");
    expect(homeLd["@graph"].some((n) => n["@type"] === "Organization" && n.name === "eventos.now")).toBe(true);
    const homeList = homeLd["@graph"].find((n) => n["@type"] === "ItemList") as {
      itemListElement: Array<{ item: Record<string, unknown> }>;
    };
    expect(homeList.itemListElement.length).toBeGreaterThanOrEqual(9);
    const firstEv = homeList.itemListElement[0]?.item as {
      "@type": string;
      startDate: string;
      offers: Array<{ priceCurrency: string }>;
    };
    expect(firstEv["@type"]).toBe("Event");
    expect(firstEv.startDate).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(firstEv.offers[0]?.priceCurrency).toBe("MXN");

    // 2. Navegar a `/cdmx` y validar canonical, BreadcrumbList + Event JSON-LD, 0px overflow y WCAG 2.2 AA
    await page.goto("/cdmx", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Ciudad de México");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://eventos.now/cdmx",
    );

    const cdmxLdRaw = await page.locator('script[type="application/ld+json"]').first().textContent();
    const cdmxLd = JSON.parse(cdmxLdRaw ?? "{}") as {
      "@graph": Array<Record<string, unknown>>;
    };
    expect(cdmxLd["@graph"].some((n) => n["@type"] === "BreadcrumbList")).toBe(true);
    expect(cdmxLd["@graph"].some((n) => n["@type"] === "ItemList")).toBe(true);

    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    const axeDesktop = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDesktop.violations).toEqual([]);
    await page.screenshot({ path: "test-results/taxonomy-cdmx-desktop-1280.png", fullPage: true });

    // 3. Captura móvil 390×844 en `/cdmx` (0px overflow + WCAG 2.2 AA)
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    const axeMobile = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobile.violations).toEqual([]);
    await page.screenshot({ path: "test-results/taxonomy-cdmx-mobile-390.png", fullPage: true });

    // 4. Combinación 3 niveles `/cdmx/musica/esta-semana` en desktop
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/cdmx/musica/esta-semana", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      "Música en Ciudad de México · Esta semana",
    );
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://eventos.now/cdmx/musica/esta-semana",
    );
    await page.screenshot({ path: "test-results/taxonomy-combo-desktop-1280.png", fullPage: true });

    expect(consoleErrors).toEqual([]);
  });
});
