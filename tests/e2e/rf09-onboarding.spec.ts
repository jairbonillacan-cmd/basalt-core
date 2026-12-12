import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const STUDIO_ONBOARDING_URL = `http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}/onboarding`;

test.describe("@rf09-onboarding — F1-004 Studio /onboarding (0ms Motion, Trust Tiers 1-3, Stripe/MP OAuth & WCAG 2.2 AA)", () => {
  test("@rf09-onboarding verifies data-motion=studio 0ms, 3-step B2B onboarding, Trust Tiers 1-3 selector, Stripe/MP connect, 0px overflow and 0 axe-core violations", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    let capturedCreateOrgBody: Record<string, unknown> | null = null;
    const capturedConnectProviders: string[] = [];

    await page.route("**/api/v1/orgs", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      capturedCreateOrgBody = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          organization: {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261004",
            slug: capturedCreateOrgBody.slug ?? "solaris-producciones-mx",
            displayName: capturedCreateOrgBody.displayName ?? "Solaris Producciones MX",
            city: capturedCreateOrgBody.city ?? "cdmx",
            category: capturedCreateOrgBody.category ?? "musica",
            trustTier: "tier_1",
            kycStatus: "none",
            rfcRegistered: false,
            openSalesLimitCents: 0,
            defaultCurrency: "MXN",
            capabilities: {
              canPublishFreeEvents: true,
              canPublishPaidEvents: false,
              canUseCustomDomains: false,
              maxFreeEventCapacity: 500,
            },
            createdAt: "2026-12-10T18:00:00.000Z",
            updatedAt: "2026-12-10T18:00:00.000Z",
          },
          membership: {
            id: "019b04a2-8c1e-7a21-b410-9f4a20261005",
            role: "owner",
            organizationId: "019b04a2-8c1e-7a21-b410-9f4a20261004",
          },
          paymentAccounts: [],
        }),
      });
    });

    await page.route("**/api/v1/orgs/*/payments/connect", async (route) => {
      const body = route.request().postDataJSON() as { provider?: string };
      const provider = body.provider ?? "stripe_connect";
      capturedConnectProviders.push(provider);

      const authorizationUrl =
        provider === "stripe_connect"
          ? "https://connect.stripe.com/express/oauth/authorize?state=v1.signed_test_state.sig"
          : "https://auth.mercadopago.com.mx/authorization?state=v1.signed_mp_state.sig";

      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          provider,
          authorizationUrl,
          state: "v1.signed_test_state.sig",
          expiresAt: "2026-12-10T18:10:00.000Z",
          ttlSeconds: 600,
          returnPath: "/onboarding",
        }),
      });
    });

    await page.goto(STUDIO_ONBOARDING_URL, { waitUntil: "networkidle" });

    // 1. Verificar invariante ADR-012: data-motion="studio" + --ev-motion-scale = 0 (0ms)
    const motionCheck = await page.evaluate(() => {
      const root = document.documentElement;
      const styles = getComputedStyle(root);
      return {
        dataMotion: root.getAttribute("data-motion"),
        motionScale: styles.getPropertyValue("--ev-motion-scale").trim(),
      };
    });
    expect(motionCheck.dataMotion).toBe("studio");
    expect(motionCheck.motionScale).toBe("0");

    // 2. Verificar encabezado H1 y StepIndicator de 3 pasos
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      "Activa tu organización y cobros no custodios",
    );
    const activeStepItem = page.locator('nav[aria-label="Pasos de activación B2B"] li[aria-current="step"]');
    await expect(activeStepItem).toHaveCount(1);
    await expect(activeStepItem).toContainText("Crear organización");

    // Verificar 0px overflow desktop (1280x900) y 0 violaciones axe-core WCAG 2.2 AA (OLED Dark + Light)
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    const axeDarkStep1 = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDarkStep1.violations).toEqual([]);

    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(50);
    const axeLightStep1 = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeLightStep1.violations).toEqual([]);
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
    });

    // 3. Paso 1: probar validación diferida en slug reservado (`admin`), luego llenar con nombre worst-case (`break-ui`) y crear org
    const nameInput = page.locator("#org-display-name");
    const slugInput = page.locator("#org-slug");
    await nameInput.fill("Productora Internacional de Experiencias Escénicas del Bajío");
    await slugInput.fill("admin");
    await slugInput.blur();
    await expect(page.getByText(/está reservado por el sistema/i)).toBeVisible();

    await slugInput.fill("productora-experiencias-bajio-mx");
    await page.locator("#org-city").selectOption("queretaro");
    await page.locator("#org-category").selectOption("festivales");
    await page.getByRole("button", { name: /Crear organización y continuar/i }).click();

    // 4. Paso 2: Verificar Trust Tiers 1-3 visibles y selector radiogroup interactivo
    await expect(page.getByRole("heading", { level: 2 })).toContainText(
      "Paso 2 · Revisa tus Trust Tiers 1–3",
    );
    expect(capturedCreateOrgBody).not.toBeNull();
    expect(capturedCreateOrgBody).toMatchObject({
      slug: "productora-experiencias-bajio-mx",
      city: "queretaro",
      category: "festivales",
    });
    await expect(page.getByText("TIER 1 · ACTIVO").first()).toBeVisible();
    await expect(page.getByText("TIER 2 · VERIFICADO").first()).toBeVisible();
    await expect(page.getByText("TIER 3 · ESTABLECIDO").first()).toBeVisible();

    const tierRadioGroup = page.getByRole("radiogroup", { name: /Seleccionar objetivo de Trust Tier/i });
    await expect(tierRadioGroup).toBeVisible();
    await tierRadioGroup.getByRole("radio", { name: /Tier 1 · Solo gratis/i }).click();
    await expect(page.getByText(/HTTP 403 TIER_PAYMENTS_LOCKED/i).first()).toBeVisible();

    await tierRadioGroup.getByRole("radio", { name: /Tier 3 · Enterprise/i }).click();
    await expect(page.getByText(/Dominio propio/i).first()).toBeVisible();

    await tierRadioGroup.getByRole("radio", { name: /Tier 2 · Cobro directo/i }).click();

    const axeStep2 = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeStep2.violations).toEqual([]);

    await page.getByRole("button", { name: /Continuar a conectar pasarelas/i }).click();

    // 5. Paso 3: Conectar Stripe Connect Express y Mercado Pago OAuth + verificar vista móvil 390px y axe-core
    await expect(page.getByRole("heading", { level: 2 })).toContainText(
      "Paso 3 · Conecta tus pasarelas no custodias",
    );

    await page.getByRole("button", { name: /Conectar Stripe Connect Express/i }).click();
    await expect(page.getByRole("link", { name: /Abrir onboarding en Stripe Connect/i })).toBeVisible();

    await page.getByRole("button", { name: /Conectar Mercado Pago OAuth/i }).click();
    await expect(page.getByRole("link", { name: /Autorizar en Mercado Pago México/i })).toBeVisible();
    expect(capturedConnectProviders).toEqual(["stripe_connect", "mercadopago"]);

    const axeStep3Desktop = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeStep3Desktop.violations).toEqual([]);

    // Vista móvil 390x844 -> 0px overflow y 0 violaciones WCAG 2.2 AA
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    const axeStep3Mobile = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeStep3Mobile.violations).toEqual([]);

    expect(consoleErrors).toEqual([]);
  });
});
