import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.describe("@rf01-search — F1-002 Instant Search, '/' Shortcut, MX Synonyms & FilterPanel", () => {
  test("@rf01-search focuses SearchBar on '/' shortcut, resolves MX synonyms (cdmx/df/mty) and typos, combines FilterPanel, and keeps 0 console errors", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto("/", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "Trending en México" })).toBeVisible();

    const searchInput = page.getByRole("combobox", { name: "Buscar eventos en México" });
    const filteredSection = page.locator('section[aria-labelledby="filtered-heading"]');
    await expect(searchInput).not.toBeFocused();

    // 1. Atajo global "/" enfoca el buscador y abre el listbox instantáneo
    await page.keyboard.press("/");
    await expect(searchInput).toBeFocused();
    await expect(searchInput).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByRole("listbox", { name: "Buscar eventos en México" })).toBeVisible();

    // 2. Sinónimo MX "df" -> equivale a CDMX (3 shows) tanto en combobox como en grilla
    await page.keyboard.type("df");
    await expect(page.getByRole("heading", { name: 'Resultados para "df"' })).toBeVisible();
    await expect(filteredSection.getByText("3 shows", { exact: true })).toBeVisible();
    await expect(
      filteredSection.getByRole("button", { name: /Nocturna Fest 2027/i }).first(),
    ).toBeVisible();

    // Captura limpia de búsqueda activa con sinónimo MX en desktop
    await page.keyboard.press("Escape");
    await page.screenshot({ path: "test-results/rf01-search-desktop-1280.png", fullPage: true });

    // Auditoría WCAG 2.2 AA con vista de resultados de búsqueda activa
    const axeSearch = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeSearch.violations).toEqual([]);

    // 3. Combinación búsqueda ("df") + FilterPanel ("Festivales") -> 1 show exacto
    await page.getByRole("button", { name: "Abrir filtros de cartelera" }).click();
    await page.getByRole("button", { name: /Festivales/ }).click();
    await expect(
      page.getByRole("heading", { name: 'Resultados para "df" · Festivales' }),
    ).toBeVisible();
    await expect(filteredSection.getByText("1 show", { exact: true })).toBeVisible();
    await expect(
      filteredSection.getByRole("button", { name: /Nocturna Fest 2027/i }).first(),
    ).toBeVisible();

    // 4. Reset y sinónimo MX "mty" -> Monterrey Stand-Up
    await page.getByRole("button", { name: "Ver toda la cartelera" }).click();
    await expect(page.getByRole("heading", { name: "Trending en México" })).toBeVisible();

    await page.keyboard.press("/");
    await expect(searchInput).toBeFocused();
    await page.keyboard.type("mty");
    await expect(page.getByRole("heading", { name: 'Resultados para "mty"' })).toBeVisible();
    await expect(
      filteredSection.getByRole("button", { name: /Stand-Up Sin Filtro/i }).first(),
    ).toBeVisible();

    // 5. Sinónimo multipalabra "ciudad de mexico" y tolerancia a typos ("noctruna")
    await page.getByRole("button", { name: "Limpiar búsqueda" }).click();
    await searchInput.fill("ciudad de mexico");
    await expect(filteredSection.getByText("3 shows", { exact: true })).toBeVisible();

    await searchInput.fill("noctruna");
    await expect(
      filteredSection.getByRole("button", { name: /Nocturna Fest 2027/i }).first(),
    ).toBeVisible();

    // 6. Estrés móvil 390×844 con consulta larga sin espacios (0px overflow + estado vacío limpio)
    await page.setViewportSize({ width: 390, height: 844 });
    await searchInput.fill("busquedaextensasinresultadosconocidosenmexico2026");
    await page.keyboard.press("Escape");
    await expect(filteredSection.getByText("Sin shows con esos filtros")).toBeVisible();

    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    const axeMobile = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(axeMobile.violations).toEqual([]);

    expect(consoleErrors).toEqual([]);
  });
});
