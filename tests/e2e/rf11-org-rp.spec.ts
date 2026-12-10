import { gzipSync } from "node:zlib";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const ORG_SLUG = "solaris-mx";
const ORG_PATH = `/o/${ORG_SLUG}`;

test.describe("@rf11-org-rp — F1-009 Public Organizer /o/{slug}, Buyer 404, RP /r/{code} 302 Cookie 30d & WCAG 2.2 AA", () => {
  test("@rf11-org-rp enforces real HTTP 404 + 404 UI for buyer profile /jairbonilla and /o/jairbonilla", async ({
    request,
    page,
  }) => {
    const buyerRoot = await request.get("/jairbonilla");
    expect(buyerRoot.status()).toBe(404);
    expect(buyerRoot.headers()["set-cookie"]).toBeUndefined();

    const buyerOrg = await request.get("/o/jairbonilla");
    expect(buyerOrg.status()).toBe(404);
    expect(buyerOrg.headers()["set-cookie"]).toBeUndefined();

    const navRes = await page.goto("/jairbonilla", { waitUntil: "networkidle" });
    expect(navRes?.status()).toBe(404);
    await expect(page.getByText(/No encontramos esta ruta/i)).toBeVisible();
  });

  test("@rf11-org-rp renders /o/{slug} SSR zero-cookie (<45KB gzip, Cache-Tag org:{slug}), TrustTierBadge, JSON-LD Organization, 0px overflow & 0 axe-core violations dark/light", async ({
    request,
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Prueba SSR Edge zero-cookie + Cache-Tag: org:{slug} + HTML < 45 kB gzip
    const ssrRes = await request.get(`${ORG_PATH}?utm_source=ig&fbclid=rf11test`, {
      headers: { Cookie: "ev_session=must-not-leak" },
    });
    expect(ssrRes.status()).toBe(200);
    expect(ssrRes.headers()["set-cookie"]).toBeUndefined();
    expect(ssrRes.headers()["cache-control"]).toContain("s-maxage=300");
    expect(ssrRes.headers()["cache-tag"]).toContain(`org:${ORG_SLUG}`);

    const html = await ssrRes.text();
    const gzipKb = gzipSync(Buffer.from(html, "utf8")).length / 1024;
    expect(gzipKb).toBeLessThan(45);

    // 2. Render en navegador desktop 1280px
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(ORG_PATH, { waitUntil: "networkidle" });

    await expect(page.getByRole("heading", { level: 1 })).toContainText("Solaris MX");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      `https://eventos.now${ORG_PATH}`,
    );

    // TrustTierBadge visible
    const trustBadge = page.getByTestId("org-trust-tier-badge");
    await expect(trustBadge).toBeVisible();
    await expect(trustBadge).toContainText(/TIER 3/i);

    // Enlaces sociales validados https:// only
    const socialNav = page.getByRole("navigation", { name: /Enlaces oficiales de Solaris MX/i });
    await expect(socialNav).toBeVisible();
    const socialHrefs = await socialNav.locator("a").evaluateAll((links) =>
      links.map((a) => a.getAttribute("href") ?? ""),
    );
    expect(socialHrefs.length).toBeGreaterThanOrEqual(1);
    for (const href of socialHrefs) {
      expect(href.startsWith("https://")).toBe(true);
    }

    // Acceso directo a próximo show /e/{slug}
    const eventLink = page.locator('a[href="/e/solaris-sessions-vinicola-el-marques"]').first();
    await expect(eventLink).toBeVisible();

    // JSON-LD Organization + BreadcrumbList válido
    const ldRaw = await page.locator('script[type="application/ld+json"]').first().textContent();
    expect(ldRaw).toBeTruthy();
    const ld = JSON.parse(ldRaw ?? "{}") as {
      "@context": string;
      "@graph": Array<Record<string, unknown>>;
    };
    expect(ld["@context"]).toBe("https://schema.org");
    const orgNode = ld["@graph"].find((n) => n["@type"] === "Organization");
    expect(orgNode?.name).toBe("Solaris MX");
    expect(orgNode?.url).toBe(`https://eventos.now${ORG_PATH}`);

    // Desktop 1280px: 0px overflow + WCAG 2.2 AA dark y light
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    const axeDark = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDark.violations).toEqual([]);

    await page.screenshot({ path: "test-results/rf11-org-desktop-1280.png", fullPage: true });

    await page.evaluate(() => {
      document.documentElement.setAttribute("data-reduced-motion", "true");
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(250);
    const axeLight = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeLight.violations).toEqual([]);

    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
      document.documentElement.removeAttribute("data-reduced-motion");
    });
    await page.waitForTimeout(200);

    // Mobile 390x844: 0px overflow + WCAG 2.2 AA
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    const axeMobile = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobile.violations).toEqual([]);

    await page.screenshot({ path: "test-results/rf11-org-mobile-390.png", fullPage: true });

    expect(consoleErrors).toEqual([]);
  });

  test("@rf11-org-rp redirects /r/{code} with 302 + 30d ev_rp HttpOnly SameSite=Lax cookie, private no-store, preserves cookie on target, and returns 404 on invalid RP code", async ({
    request,
    page,
  }) => {
    // 1. GET /r/diego-cdmx sin seguir redirect -> HTTP 302 + Set-Cookie 30d + Cache-Control: private, no-store
    const redirectRes = await request.get("/r/diego-cdmx", { maxRedirects: 0 });
    expect(redirectRes.status()).toBe(302);
    expect(redirectRes.headers()["location"]).toMatch(
      /\/e\/noche-de-vinilo-club-tokio\?rp=diego-cdmx$/,
    );
    expect(redirectRes.headers()["cache-control"]).toBe("private, no-store");

    const setCookie = redirectRes.headers()["set-cookie"] ?? "";
    expect(setCookie).toContain("ev_rp=diego-cdmx");
    expect(setCookie).toContain("Max-Age=2592000");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");

    // 2. Seguir el redirect en navegador -> aterriza en el evento y conserva la cookie ev_rp 30d
    await page.goto("/r/diego-cdmx", { waitUntil: "networkidle" });
    expect(page.url()).toContain("/e/noche-de-vinilo-club-tokio?rp=diego-cdmx");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Noche de Vinilo");

    const cookies = await page.context().cookies();
    const rpCookie = cookies.find((c) => c.name === "ev_rp");
    expect(rpCookie).toBeDefined();
    expect(rpCookie?.value).toBe("diego-cdmx");
    expect(rpCookie?.httpOnly).toBe(true);
    expect(rpCookie?.sameSite).toBe("Lax");
    const nowEpochSec = Math.floor(Date.now() / 1000);
    expect(rpCookie?.expires ?? 0).toBeGreaterThan(nowEpochSec + 29 * 24 * 60 * 60);

    // 3. También validar redirect RP hacia perfil de organizador (/r/sofia-mty -> /o/comedia-norte)
    await page.goto("/r/sofia-mty", { waitUntil: "networkidle" });
    expect(page.url()).toContain("/o/comedia-norte?rp=sofia-mty");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Comedia Norte");

    const updatedCookies = await page.context().cookies();
    const updatedRpCookie = updatedCookies.find((c) => c.name === "ev_rp");
    expect(updatedRpCookie?.value).toBe("sofia-mty");

    // 4. Código RP inválido o inactivo -> HTTP 404 real sin Set-Cookie
    const invalidRp = await request.get("/r/codigo-invalido", { maxRedirects: 0 });
    expect(invalidRp.status()).toBe(404);
    expect(invalidRp.headers()["set-cookie"]).toBeUndefined();

    const inactiveRp = await request.get("/r/inactivo-rp", { maxRedirects: 0 });
    expect(inactiveRp.status()).toBe(404);
    expect(inactiveRp.headers()["set-cookie"]).toBeUndefined();
  });
});
