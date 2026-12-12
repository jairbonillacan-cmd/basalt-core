import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const SF_PORT = process.env.E2E_STOREFRONT_PORT ?? "3020";
const ST_PORT = process.env.E2E_STUDIO_PORT ?? "3001";
const SF_ORIGIN = `http://localhost:${SF_PORT}`;
const ST_ORIGIN = `http://localhost:${ST_PORT}`;
const SOLARIS_ORG_ID = "019b04a2-8c1e-7a21-b410-9f4a20260011";
const SOLARIS_EVENT_ID = "019b04a2-8c1e-7a21-b410-9f4a20260101";

test.describe("@oleada3 — Storefront Phase 2/3 Features, /unsubscribe & Studio API Wiring", () => {
  test("@oleada3 mounts lazy WaitingRoomPanel, Waitlist FIFO, Resale & /unsubscribe with WCAG 2.2 AA", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Fila virtual lazy en /e/$slug?queue=1
    await page.goto(`${SF_ORIGIN}/e/solaris-sessions-vinicola-el-marques?queue=1`, {
      waitUntil: "networkidle",
    });
    await expect(page.getByText(/Sala de espera oficial/i)).toBeVisible();

    // 2. Lista de espera FIFO + Reventa oficial en /e/$slug
    let waitlistPayload: Record<string, unknown> | null = null;
    await page.route("**/api/v1/events/*/resale", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          eventId: SOLARIS_EVENT_ID,
          currency: "MXN",
          listings: [
            {
              listingId: "019b04a2-8c1e-7a21-b410-9f4a2026r001",
              tierName: "Acceso General · Fase 2",
              seatLabel: "Puerta Norte",
              faceValueCents: 95_000,
              askingPriceCents: 90_000,
              status: "active",
            },
          ],
        }),
      });
    });
    await page.route("**/api/v1/events/*/waitlist", async (route) => {
      waitlistPayload = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ entryId: "019b04a2-8c1e-7a21-b410-9f4a2026w001", position: 4 }),
      });
    });

    await page.goto(`${SF_ORIGIN}/e/solaris-sessions-vinicola-el-marques`, {
      waitUntil: "networkidle",
    });
    await page.getByTestId("open-waitlist-resale-btn").click();
    await expect(page.getByTestId("event-waitlist-resale-panel")).toBeVisible();

    await page.locator("#waitlist-email-input").fill("fan.waitlist@correo.mx");
    await page.getByTestId("waitlist-submit-btn").click();
    await expect(
      page.getByTestId("event-waitlist-resale-panel").getByText(/Posición #4/i),
    ).toBeVisible();
    expect(waitlistPayload?.["email"]).toBe("fan.waitlist@correo.mx");

    await page.getByTestId("tab-resale-btn").click();
    await expect(page.getByTestId("buy-resale-019b04a2-8c1e-7a21-b410-9f4a2026r001")).toBeVisible();

    // 3. Apple/Google Wallet + Transferir + Reventa oficial en /tickets?demo=1
    let appleRequested = false;
    let googleRequested = false;
    let resaleSubmittedCents: number | null = null;
    await page.route("**/api/v1/tickets/*/wallet/apple.pkpass", async (route) => {
      appleRequested = true;
      await route.fulfill({
        status: 200,
        contentType: "application/vnd.apple.pkpass",
        body: Buffer.from("PK\x03\x04demo-pkpass"),
      });
    });
    await page.route("**/api/v1/tickets/*/wallet/google", async (route) => {
      googleRequested = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          saveUrl: "https://pay.google.com/gp/v/save/demo-jwt-token",
          objectId: "3388000000022299999.demo",
          state: "ACTIVE",
        }),
      });
    });
    await page.route("**/api/v1/tickets/*/resale", async (route) => {
      const data = route.request().postDataJSON() as Record<string, unknown>;
      resaleSubmittedCents = Number(data["askingPriceCents"]);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ listingId: "019b04a2-8c1e-7a21-b410-9f4a2026r002", status: "active" }),
      });
    });

    await page.goto(`${SF_ORIGIN}/tickets?demo=1`, { waitUntil: "networkidle" });
    await page.getByTestId("apple-wallet-btn-EV-9001-QRO").click();
    await expect(page.getByText(/Pase Apple Wallet descargado/i)).toBeVisible();
    expect(appleRequested).toBe(true);

    // Evitar popup real en headless al verificar Google Wallet desde el sheet •••
    await page.evaluate(() => {
      window.open = () => null;
    });
    await page.getByTestId("ticket-more-btn-EV-9001-QRO").click();
    await page.getByTestId("google-wallet-btn-EV-9001-QRO").click();
    await expect(page.getByText(/Enlace Google Wallet listo/i)).toBeVisible();
    expect(googleRequested).toBe(true);

    // Reventa oficial valida tope de precio nominal (<= $950) desde el sheet •••
    await page.getByTestId("ticket-more-btn-EV-9001-QRO").click();
    await page.getByTestId("resale-ticket-btn-EV-9001-QRO").click();
    await page.locator("#resale-asking-price").fill("1200");
    await page.getByTestId("ticket-action-submit-resale").click();
    await expect(page.getByText(/valor nominal original/i)).toBeVisible();

    await page.locator("#resale-asking-price").fill("900");
    await page.getByTestId("ticket-action-submit-resale").click();
    await expect(
      page.getByText("Publicado en reventa oficial", { exact: true }),
    ).toBeVisible();
    expect(resaleSubmittedCents).toBe(90_000);

    // 4. Ruta pública /unsubscribe conectada a POST /api/v1/crm/unsubscribe + WCAG 2.2 AA
    let unsubTokenSent: string | null = null;
    await page.route("**/api/v1/crm/unsubscribe", async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      unsubTokenSent = String(body["token"] ?? "");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          organizationId: SOLARIS_ORG_ID,
          contactId: "019b04a2-8c1e-7a21-b410-9f4a2026c001",
          marketingEmailOptIn: false,
          marketingWhatsappOptIn: false,
          optOutAtIso: "2026-12-11T21:00:00.000Z",
          alreadyOptedOut: false,
          auditLogId: "019b04a2-8c1e-7a21-b410-9f4a2026a001",
        }),
      });
    });

    await page.goto(`${SF_ORIGIN}/unsubscribe?token=v1.test-token-arco`, {
      waitUntil: "networkidle",
    });
    await page.getByTestId("unsubscribe-confirm-btn").click();
    await expect(page.getByText(/Suscripción cancelada/i)).toBeVisible();
    expect(unsubTokenSent).toBe("v1.test-token-arco");

    const axeUnsub = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeUnsub.violations).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("@oleada3 reconciles Studio KPIs, renders /domains WCAG 2.2 AA, and wires VenueMap + Box Office to api-core", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    // 1. Verificar reconciliación exacta KPI vs Eventos en Dashboard preview (6 boletos vendidos)
    await page.goto(`${ST_ORIGIN}/`, { waitUntil: "networkidle" });
    await expect(page.getByTestId("kpi-tickets-sold")).toHaveText("6");
    await expect(page.getByTestId("kpi-gross-sales")).toContainText("$12,950.00");

    // 2. Ruta /domains con registro, verificación y borrado protegido + WCAG 2.2 AA en móvil 390px
    await page.getByRole("link", { name: /^Dominios$/i }).click();
    await page.waitForURL(`${ST_ORIGIN}/domains`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Dominios personalizados");
    await expect(page.getByRole("heading", { name: "boletos.solaris.mx" })).toBeVisible();

    await page.locator("#custom-domain-hostname").fill("entradas.solaris.mx");
    await page.getByTestId("domain-add-submit").click();
    await expect(page.getByRole("heading", { name: "entradas.solaris.mx" })).toBeVisible();
    await page.getByTestId("domain-verify-entradas.solaris.mx").click();
    await expect(page.getByText(/Estado actualizado para entradas\.solaris\.mx/i)).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);
    const axeDomains = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeDomains.violations).toEqual([]);
    await page.setViewportSize({ width: 1280, height: 900 });

    // 3. Sesión autenticada simulada -> VenueMapEditor PUT /venue-map + Box Office POST /box-office/orders
    let venuePutCalled = false;
    await page.route("**/api/v1/me/summary", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          authenticated: true,
          user: { id: "019b04a2-8c1e-7a21-b410-9f4a20269901", fullName: "Operador Solaris", email: "op@solaris.mx" },
          memberships: [
            {
              organizationId: SOLARIS_ORG_ID,
              slug: "solaris-mx",
              displayName: "Solaris MX",
              role: "owner",
              trustTier: "tier_3",
            },
          ],
        }),
      });
    });
    await page.route(`**/api/v1/studio/orgs/${SOLARIS_ORG_ID}/events`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          events: [
            {
              id: SOLARIS_EVENT_ID,
              organizationId: SOLARIS_ORG_ID,
              title: "Solaris Sessions · Vinícola El Marqués",
              slug: "solaris-sessions-vinicola-el-marques",
              city: "queretaro",
              category: "musica",
              venueName: "Vinícola El Marqués",
              startsAt: "2026-12-19T16:00:00-06:00",
              timezone: "America/Mexico_City",
              status: "published",
              description: "Sesión en vivo",
              allowMixedCart: true,
              tiers: [
                {
                  id: "019b04a2-8c1e-7a21-b410-9f4a20261102",
                  eventId: SOLARIS_EVENT_ID,
                  name: "Acceso General · Fase 2",
                  kind: "general",
                  priceCents: 95_000,
                  capacity: 400,
                  soldCount: 2,
                  courtesiesCount: 2,
                  autoAdvance: true,
                  twoForOne: true,
                  status: "active",
                },
              ],
            },
          ],
          total: 1,
        }),
      });
    });
    await page.route(`**/api/v1/studio/orgs/${SOLARIS_ORG_ID}/orders`, async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ orders: [], total: 0 }) });
    });
    await page.route(`**/api/v1/studio/orgs/${SOLARIS_ORG_ID}/audit-logs*`, async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ auditLogs: [], total: 0 }) });
    });
    await page.route(`**/api/v1/orgs/${SOLARIS_ORG_ID}/rps`, async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ rps: [] }) });
    });
    await page.route(`**/api/v1/studio/orgs/${SOLARIS_ORG_ID}/events/*/venue-map`, async (route) => {
      if (route.request().method() === "PUT") {
        venuePutCalled = true;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ eventId: SOLARIS_EVENT_ID, seq: 7, seatsCount: 48 }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`${ST_ORIGIN}/events/venue-map`, { waitUntil: "networkidle" });
    await page.getByTestId("venue-save-server-btn").click();
    await expect(page.getByText(/Plano guardado en servidor \(rev\. #7\)/i)).toBeVisible();
    expect(venuePutCalled).toBe(true);

    // En /box-office con sesión activa debe mostrar insignia de firma servidor autoritativa
    await page.goto(`${ST_ORIGIN}/box-office`, { waitUntil: "networkidle" });
    await expect(page.getByText(/Firma oficial Ed25519 servidor/i)).toBeVisible();

    expect(consoleErrors).toEqual([]);
  });
});
