import { expect, test } from "@playwright/test";

const PAID_EVENT_PATH = "/e/solaris-sessions-vinicola-el-marques";
const FREE_EVENT_PATH = "/e/mesa-abierta-promotores-tech-mx";
const STUDIO_ORIGIN =
  process.env.STUDIO_BASE_URL ?? `http://localhost:${process.env.E2E_STUDIO_PORT ?? "3001"}`;

test.describe("@oleada1 — P0 Turnstile Runtime, Full Checkout, Free Event $0, SeatMap Session/Wheel & Auth Hydration", () => {
  test("@oleada1 exposes PUBLIC_TURNSTILE_SITE_KEY in /_public/config.json and sends X-Turnstile-Token on holds & login OTP", async ({
    page,
    request,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    const cfgRes = await request.get("/_public/config.json");
    expect(cfgRes.status()).toBe(200);
    expect(cfgRes.headers()["set-cookie"]).toBeUndefined();
    const cfg = (await cfgRes.json()) as { turnstileSiteKey: string | null };
    expect(cfg.turnstileSiteKey).toBeTruthy();

    // Inyectar stub determinista de Turnstile para probar el ciclo completo sin depender de CDN externo
    await page.addInitScript(() => {
      Reflect.set(window, "turnstile", {
        render: (
          container: HTMLElement,
          opts: { sitekey: string; action: string; callback: (token: string) => void },
        ) => {
          container.setAttribute("data-rendered-sitekey", opts.sitekey);
          container.setAttribute("data-rendered-action", opts.action);
          window.setTimeout(() => opts.callback("XXXX.DUMMY.TOKEN.XXXX"), 20);
          return `w_${opts.action}`;
        },
        reset: () => undefined,
        remove: () => undefined,
      });
    });

    let otpTurnstileHeader: string | null = null;
    await page.route("**/api/v1/auth/passkey/login/options", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          challenge: "dGVzdC1jaGFsbGVuZ2Utb2xlYWRhMQ",
          rpId: "localhost",
          timeout: 60_000,
          userVerification: "preferred",
          allowCredentials: [],
        }),
      });
    });
    await page.route("**/api/v1/auth/otp/request", async (route) => {
      otpTurnstileHeader = route.request().headers()["x-turnstile-token"] ?? null;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, expiresInSeconds: 600, message: "Código enviado." }),
      });
    });

    await page.goto("/login", { waitUntil: "networkidle" });
    await expect(page.locator("#turnstile-auth-otp")).toHaveAttribute(
      "data-rendered-action",
      "auth_otp",
    );
    await page.locator("#login-email").fill("qa@eventos.now");
    await page.getByRole("button", { name: /^Continuar$/i }).click();
    await expect(page.locator("#login-otp")).toBeVisible();
    expect(otpTurnstileHeader).toBe("XXXX.DUMMY.TOKEN.XXXX");
    expect(consoleErrors).toEqual([]);
  });

  test("@oleada1 completes paid checkout after 10m hold (SPEI CLABE + order status polling -> /tickets)", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.addInitScript(() => {
      Reflect.set(window, "turnstile", {
        render: (
          container: HTMLElement,
          opts: { action: string; callback: (token: string) => void },
        ) => {
          container.setAttribute("data-rendered-action", opts.action);
          window.setTimeout(() => opts.callback("XXXX.DUMMY.TOKEN.XXXX"), 20);
          return `w_${opts.action}`;
        },
        reset: () => undefined,
        remove: () => undefined,
      });
    });

    let holdTurnstileHeader: string | null = null;
    let checkoutHeaders: Record<string, string> = {};
    let checkoutBody: Record<string, unknown> | null = null;
    let pollCalls = 0;

    await page.route("**/api/v1/holds", async (route) => {
      holdTurnstileHeader = route.request().headers()["x-turnstile-token"] ?? null;
      const now = Date.now();
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          holdId: "019b04a2-8c1e-7a21-b410-9f4a20269911",
          holdToken: "e2e_hold_token_256bit_entropy_1111",
          sessionId: "sess_e2e_checkout_1111",
          orderCode: "EV-PAY01",
          expiresAt: new Date(now + 600_000).toISOString(),
        }),
      });
    });

    await page.route("**/api/v1/checkout/sessions", async (route) => {
      checkoutHeaders = route.request().headers();
      checkoutBody = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          orderId: "019b04a2-8c1e-7a21-b410-9f4a20269912",
          orderCode: "EV-PAY01",
          orderAccessToken: "ord_access_token_256bit_1111",
          holdId: "019b04a2-8c1e-7a21-b410-9f4a20269911",
          eventId: "019b04a2-8c1e-7a21-b410-9f4a20260101",
          organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
          status: "pending_spei",
          gateway: "stripe_connect",
          paymentMethod: "spei",
          currency: "MXN",
          rpCode: null,
          freeFulfilled: false,
          spei: {
            clabe: "646180157000000019",
            bankName: "STP México",
            reference: "EVPAY01",
            amountCents: 101_032,
            currency: "MXN",
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
          },
          breakdown: { buyerTotalCents: 101_032 },
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
        }),
      });
    });

    await page.route("**/api/v1/orders/019b04a2-8c1e-7a21-b410-9f4a20269912", async (route) => {
      pollCalls += 1;
      expect(route.request().headers()["x-order-token"]).toBe("ord_access_token_256bit_1111");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          orderId: "019b04a2-8c1e-7a21-b410-9f4a20269912",
          orderCode: "EV-PAY01",
          status: "paid",
          ticketsReady: true,
        }),
      });
    });

    await page.goto(PAID_EVENT_PATH, { waitUntil: "networkidle" });
    await page.locator('[data-tier-kind="general"]').first().getByRole("button", { name: /Agregar/i }).click();
    await page.getByRole("button", { name: /Reservar lugares \(10 min\)/i }).click();

    await expect(page.getByTestId("event-checkout-form")).toBeVisible();
    expect(holdTurnstileHeader).toBe("XXXX.DUMMY.TOKEN.XXXX");

    await page.locator("#checkout-buyer-name").fill("Sofía Hernández");
    await page.locator("#checkout-buyer-email").fill("sofia@eventos.now");
    await page.getByRole("button", { name: /Continuar al pago/i }).click();

    await expect(page.getByTestId("checkout-order-pending")).toBeVisible();
    await expect(page.getByText("646180157000000019")).toBeVisible();
    expect(checkoutHeaders["x-hold-token"]).toBe("e2e_hold_token_256bit_entropy_1111");
    expect(checkoutHeaders["x-session-id"]).toBe("sess_e2e_checkout_1111");
    expect(checkoutHeaders["idempotency-key"]).toBeTruthy();
    expect(checkoutHeaders["x-turnstile-token"]).toBe("XXXX.DUMMY.TOKEN.XXXX");
    expect(checkoutBody?.paymentMethod).toBe("spei");

    // Disparar verificación manual inmediata -> transiciona a Orden confirmada + enlace a /tickets
    await page.getByRole("button", { name: /Verificar estado del pago/i }).click();
    await expect(page.getByTestId("checkout-order-confirmed")).toBeVisible();
    await expect(page.getByRole("link", { name: /Ver mis boletos/i })).toHaveAttribute(
      "href",
      "/tickets",
    );
    expect(pollCalls).toBeGreaterThanOrEqual(1);
    expect(consoleErrors).toEqual([]);
  });

  test("@oleada1 handles $0 free events without SPEI/Card switcher and confirms free order immediately", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.addInitScript(() => {
      Reflect.set(window, "turnstile", {
        render: (_container: HTMLElement, opts: { callback: (token: string) => void }) => {
          window.setTimeout(() => opts.callback("XXXX.DUMMY.TOKEN.XXXX"), 15);
          return "w_free";
        },
        reset: () => undefined,
        remove: () => undefined,
      });
    });

    let holdMethod: unknown = null;
    let checkoutMethod: unknown = null;

    await page.route("**/api/v1/holds", async (route) => {
      holdMethod = (route.request().postDataJSON() as Record<string, unknown>).method;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          holdId: "019b04a2-8c1e-7a21-b410-9f4a20269921",
          holdToken: "e2e_free_hold_token_256bit_2222",
          sessionId: "sess_e2e_free_2222",
          orderCode: "EV-FREE1",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
      });
    });

    await page.route("**/api/v1/checkout/sessions", async (route) => {
      checkoutMethod = (route.request().postDataJSON() as Record<string, unknown>).paymentMethod;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          orderId: "019b04a2-8c1e-7a21-b410-9f4a20269922",
          orderCode: "EV-FREE1",
          orderAccessToken: "ord_free_token_256bit_2222",
          holdId: "019b04a2-8c1e-7a21-b410-9f4a20269921",
          eventId: "019b04a2-8c1e-7a21-b410-9f4a20260108",
          organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260015",
          status: "paid",
          gateway: "free",
          paymentMethod: "free",
          currency: "MXN",
          rpCode: null,
          freeFulfilled: true,
          breakdown: { buyerTotalCents: 0 },
          createdAt: new Date().toISOString(),
          expiresAt: null,
        }),
      });
    });

    await page.goto(FREE_EVENT_PATH, { waitUntil: "networkidle" });
    await page.locator('[data-tier-id]').first().getByRole("button", { name: /Agregar/i }).click();

    await expect(page.getByTestId("free-event-badge")).toBeVisible();
    await expect(page.getByRole("radiogroup", { name: /Método de pago/i })).toHaveCount(0);
    await expect(page.getByText(/Procesamiento SPEI/i)).toHaveCount(0);

    await page.getByRole("button", { name: /Reservar acceso gratuito \(10 min\)/i }).click();
    expect(holdMethod).toBe("free");

    await page.locator("#checkout-buyer-name").fill("Carlos Méndez");
    await page.locator("#checkout-buyer-email").fill("carlos@eventos.now");
    await page.getByRole("button", { name: /Confirmar boletos gratis/i }).click();

    expect(checkoutMethod).toBe("free");
    await expect(page.getByTestId("checkout-order-confirmed")).toBeVisible();
    expect(consoleErrors).toEqual([]);
  });

  test("@oleada1 isolates SeatMap X-Session-Id per context, avoids passive wheel console error, and syncs locked seats", async ({
    browser,
  }) => {
    const ctx1 = await browser.newContext();
    const ctx2 = await browser.newContext();
    try {
      const page1 = await ctx1.newPage();
      const page2 = await ctx2.newPage();

      const consoleErrors: string[] = [];
      page1.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      const capturedSessions: string[] = [];
      for (const p of [page1, page2]) {
        await p.route("**/api/v1/events/*/seats/lock", async (route) => {
          const sid = route.request().headers()["x-session-id"] ?? "";
          capturedSessions.push(sid);
          await route.fulfill({
            status: 201,
            contentType: "application/json",
            body: JSON.stringify({
              seatLockId: "019b04a2-8c1e-7a21-b410-9f4a20289909",
              lockToken: "e2e_lock_token_256bit_entropy_9909",
              sessionId: sid,
              seatIds: ["019b04a2-8c1e-7a21-b410-9f4a2028000c"],
              seatLabels: ["A-12"],
              expiresAtIso: new Date(Date.now() + 600_000).toISOString(),
            }),
          });
        });
      }

      // Contexto 1: probar mouse.wheel sobre canvas (0 console.error) + bloquear A-12 y verificar sync en resumen
      await page1.goto(PAID_EVENT_PATH, { waitUntil: "networkidle" });
      await page1.getByTestId("open-seat-map-btn").click();
      const canvas = page1.getByTestId("seat-map-canvas");
      await expect(canvas).toBeVisible();
      const box = await canvas.boundingBox();
      expect(box).not.toBeNull();
      if (box) {
        await page1.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page1.mouse.wheel(0, -180);
      }

      await page1.getByRole("tab", { name: /Teclado accesible \(ARIA\)/i }).click();
      await page1.locator('button[data-seat-id="A-12"]').click();
      await page1.getByTestId("seat-map-confirm-lock").click();
      await expect(page1.getByTestId("purchase-panel-locked-seats")).toContainText("A-12");

      // Contexto 2: debe generar un X-Session-Id distinto
      await page2.goto(PAID_EVENT_PATH, { waitUntil: "networkidle" });
      await page2.getByTestId("open-seat-map-btn").click();
      await page2.getByRole("tab", { name: /Teclado accesible \(ARIA\)/i }).click();
      await page2.locator('button[data-seat-id="A-12"]').click();
      await page2.getByTestId("seat-map-confirm-lock").click();

      expect(capturedSessions).toHaveLength(2);
      expect(capturedSessions[0]).not.toMatch(/^sess_web_/);
      expect(capturedSessions[1]).not.toMatch(/^sess_web_/);
      expect(capturedSessions[0]).not.toBe(capturedSessions[1]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await ctx1.close();
      await ctx2.close();
    }
  });

  test("@oleada1 hydrates Storefront authenticated header with logout and exposes Studio 401 login CTA + disabled Step 3", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    let loggedOut = false;
    await page.route("**/api/v1/auth/session", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          loggedOut
            ? { authenticated: false }
            : {
                authenticated: true,
                user: {
                  id: "019b04a2-8c1e-7a21-b410-9f4a20260777",
                  fullName: "Diego Sandoval",
                  email: "diego@eventos.now",
                  avatarUrl: null,
                },
              },
        ),
      });
    });

    await page.route("**/api/v1/auth/logout", async (route) => {
      loggedOut = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, authenticated: false }),
      });
    });

    await page.goto("/", { waitUntil: "networkidle" });
    const userButton = page.locator("header").getByRole("button", { name: /Diego Sandoval/i });
    await expect(userButton).toBeVisible();
    await userButton.click();
    await page.getByRole("button", { name: /Cerrar sesión/i }).click();
    await expect(page.locator("header").getByRole("link", { name: /^Entrar$/i }).first()).toBeVisible();
    expect(loggedOut).toBe(true);

    // Studio /onboarding: 401 muestra enlace directo a login y Paso 3 bloquea botones sin organización
    await page.route("**/api/v1/orgs", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "AUTH_REQUIRED",
            message: "Debes iniciar sesión para continuar.",
            retryable: false,
          },
        }),
      });
    });

    await page.goto(`${STUDIO_ORIGIN}/onboarding`, { waitUntil: "networkidle" });
    await expect(page.getByTestId("studio-login-cta")).toBeVisible();
    await page.locator("#org-display-name").fill("Productora Test MX");
    await page.locator("#org-slug").fill("productora-test-mx");
    await page.getByRole("button", { name: /Crear organización y continuar/i }).click();
    await expect(page.getByTestId("onboarding-login-cta")).toBeVisible();

    // Ir al Paso 3 sin organización: botones de pasarela y KYC deshabilitados
    await page.getByRole("button", { name: /3\.?\s+Conectar pasarelas/i }).click();
    await expect(page.getByRole("button", { name: /Conectar Stripe Connect Express/i })).toBeDisabled();
    await expect(page.getByRole("button", { name: /Conectar Mercado Pago OAuth/i })).toBeDisabled();
    await expect(page.getByRole("button", { name: /Guardar RFC y verificar KYC/i })).toBeDisabled();

    const unexpectedConsoleErrors = consoleErrors.filter(
      (msg) => !msg.includes("status of 401"),
    );
    expect(unexpectedConsoleErrors).toEqual([]);
  });
});
