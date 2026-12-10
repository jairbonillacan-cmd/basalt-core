import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.describe("@rf08-auth — F1-003 Zero-Friction /login (Passkeys Conditional UI, OAuth, Email OTP & WCAG 2.2 AA)", () => {
  test("@rf08-auth renders /login with Passkey Conditional UI, single numeric one-time-code input, 0px overflow and 0 axe-core violations", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // Interceptar endpoints de auth para probar el flujo OTP sin depender de Turnstile externo
    await page.route("**/api/v1/auth/passkey/login/options", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          challenge: "dGVzdC1jaGFsbGVuZ2UtZm9yLXBsYXl3cmlnaHQtZTJl",
          rpId: "localhost",
          timeout: 60_000,
          userVerification: "preferred",
          allowCredentials: [],
        }),
      });
    });

    await page.route("**/api/v1/auth/otp/request", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          expiresInSeconds: 600,
          message: "Si el correo es válido, enviamos un código de verificación de 6 dígitos.",
        }),
      });
    });

    await page.route("**/api/v1/auth/otp/verify", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          authenticated: true,
          reconciledOrdersCount: 1,
          reconciledTicketsCount: 2,
          user: {
            id: "019b04a2-8c1e-7a21-b410-9f4a20260999",
            fullName: "Bartholomew Fitzgerald",
            email: "bartholomew.fitzgerald@northwind-industries-holdings.example.com",
            emailVerified: true,
            avatarUrl: null,
          },
        }),
      });
    });

    await page.goto("/login", { waitUntil: "networkidle" });

    // 1. Verificar encabezado y métodos Zero-Friction (Passkey, Apple, Google)
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Entra a eventos.now");
    await expect(page.getByRole("button", { name: /Passkey/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /Apple/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /Google/i })).toBeVisible();

    // 2. Verificar atributo Conditional UI `autocomplete="username webauthn"` y tipo email
    const emailInput = page.locator("#login-email");
    await expect(emailInput).toBeVisible();
    await expect(emailInput).toHaveAttribute("type", "email");
    await expect(emailInput).toHaveAttribute("autocomplete", "username webauthn");
    await expect(emailInput).toHaveAttribute("required", "");

    // Verificar 0px overflow desktop (1280x900) + WCAG 2.2 AA OLED oscuro
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    const axeDark = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDark.violations).toEqual([]);

    // Verificar también Alabastro Claro (WCAG 2.2 AA)
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-reduced-motion", "true");
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(50);
    const axeLight = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeLight.violations).toEqual([]);
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
      document.documentElement.removeAttribute("data-reduced-motion");
    });

    // 3. Probar correo worst-case (`break-ui`) y transición al paso OTP único
    const worstCaseEmail = "bartholomew.fitzgerald@northwind-industries-holdings.example.com";
    await emailInput.fill(worstCaseEmail);
    await page.getByRole("button", { name: /Enviar código de 6 dígitos/i }).click();

    // Verificar que existe estrictamente UN solo input OTP con `autocomplete="one-time-code"` e `inputmode="numeric"`
    const otpInputs = page.locator('input[autocomplete="one-time-code"]');
    await expect(otpInputs).toHaveCount(1);
    const otpInput = otpInputs.first();
    await expect(otpInput).toBeVisible();
    await expect(otpInput).toHaveAttribute("type", "text");
    await expect(otpInput).toHaveAttribute("inputmode", "numeric");
    await expect(otpInput).toHaveAttribute("maxlength", "6");
    await expect(otpInput).toHaveAttribute("pattern", "\\d{6}");

    // 4. Vista móvil 390×844 en paso OTP con correo largo -> 0px overflow y 0 violaciones axe-core
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    const axeMobileOtp = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobileOtp.violations).toEqual([]);

    // 5. Completar verificación OTP y confirmar mensaje de reconciliación Guest -> Verified
    await otpInput.fill("482910");
    await page.getByRole("button", { name: /Verificar e iniciar sesión/i }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Sesión verificada");
    await expect(page.getByText(/2 boleto\(s\) de compra como invitado vinculados/i)).toBeVisible();

    expect(consoleErrors).toEqual([]);
  });
});
