/**
 * F2-007 (🟡 Tier Amarillo) — Tests de Middleware Edge de Host Routing,
 * Allowlist Dinámica de Turnstile y Verificación `SiteFooter showPoweredBy`.
 *
 * Artefactos verificados (feature_list.json F2-007):
 * 1. `Host header -> org slug routing test`
 * 2. `Turnstile dynamic hostname allowlist test`
 * 3. `SiteFooter showPoweredBy verified`
 */

import { SiteFooter, type SiteFooterProps } from "@eventos/ui";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  PLATFORM_CANONICAL_HOSTS,
  applyCustomHostResponseHeaders,
  buildCustomHostRpRedirectResponse,
  createCustomHostRegistry,
  enforceCustomHostPoweredBy,
  isAllowedTurnstileHostnameForStorefront,
  parseAndNormalizeHostValue,
  parseAndNormalizeRequestHost,
  resolveCustomHostRequest,
  type CreateCustomHostRegistryOptions,
  type CustomHostRecord,
  type CustomHostRegistry,
  type CustomHostRouteResolution,
  type CustomHostSslStatus,
  type CustomHostStatus,
  type HostParseOptions,
  type HostRequestLike,
  type MutableCustomHostRegistry,
  type ParsedRequestHostResult,
} from "./custom-host";

function createTestRegistry(): MutableCustomHostRegistry {
  const activeStatus: CustomHostStatus = "active";
  const activeSsl: CustomHostSslStatus = "active";

  const records: readonly CustomHostRecord[] = [
    {
      hostname: "boletos.solaris.mx",
      organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      orgSlug: "solaris-collective",
      status: activeStatus,
      sslStatus: activeSsl,
      trustTier: 3,
    },
    {
      hostname: "pending.solaris.mx",
      organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      orgSlug: "solaris-collective",
      status: "pending_dns",
      sslStatus: "pending",
      trustTier: 3,
    },
    {
      hostname: "ssl-pending.solaris.mx",
      organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      orgSlug: "solaris-collective",
      status: "pending_ssl",
      sslStatus: "pending",
      trustTier: 3,
    },
    {
      hostname: "suspended.solaris.mx",
      organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      orgSlug: "solaris-collective",
      status: "suspended",
      sslStatus: "active",
      trustTier: 3,
    },
    {
      hostname: "revoked.solaris.mx",
      organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      orgSlug: "solaris-collective",
      status: "revoked",
      sslStatus: "failed",
      trustTier: 3,
    },
    {
      hostname: "tier2.boveda.mx",
      organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260013",
      orgSlug: "boveda-puebla",
      status: "active",
      sslStatus: "active",
      trustTier: 2,
    },
  ];

  const options: CreateCustomHostRegistryOptions = {
    records,
    eventOrgMap: {
      "solaris-desert-session": "solaris-collective",
      "nocturna-fest-parque-bicentenario": "distrito-vivo",
    },
    rpOrgMap: {
      "valeria-solaris": "solaris-collective",
      "mateo-distrito": "distrito-vivo",
    },
  };

  return createCustomHostRegistry(options);
}

describe("F2-007 storefront custom-host middleware", () => {
  it("Host header -> org slug routing test: rewrites /, isolates events/orgs/RPs, scopes SEO, and fails closed on unknown or malformed hosts", () => {
    const registry: CustomHostRegistry = createTestRegistry();
    expect(PLATFORM_CANONICAL_HOSTS.has("eventos.now")).toBe(true);
    expect(PLATFORM_CANONICAL_HOSTS.has("www.eventos.now")).toBe(true);

    // 1. Plataforma principal -> passthrough intacto
    expect(
      resolveCustomHostRequest(new Request("https://eventos.now/cdmx"), registry, {
        environment: "production",
      }),
    ).toEqual({ kind: "platform", hostname: "eventos.now" });
    expect(
      resolveCustomHostRequest(new Request("https://www.eventos.now/"), registry, {
        environment: "production",
      }),
    ).toEqual({ kind: "platform", hostname: "www.eventos.now" });
    expect(
      resolveCustomHostRequest(new Request("http://localhost:3000/fees"), registry, {
        environment: "development",
      }),
    ).toEqual({ kind: "platform", hostname: "localhost" });
    expect(
      resolveCustomHostRequest(new Request("http://127.0.0.1:3000/"), registry, {
        environment: "development",
      }),
    ).toEqual({ kind: "platform", hostname: "127.0.0.1" });

    // Localhost en producción (y por defecto cuando `environment` se omite) -> fail-closed
    const prodLocalhost = resolveCustomHostRequest(
      new Request("https://localhost/"),
      registry,
      { environment: "production" },
    );
    expect(prodLocalhost.kind).toBe("unknown_host");
    if (prodLocalhost.kind === "unknown_host") {
      expect(prodLocalhost.status).toBe(404);
    }

    const defaultEnvLocalhost = resolveCustomHostRequest(
      new Request("https://localhost/"),
      registry,
    );
    expect(defaultEnvLocalhost).toEqual({
      kind: "unknown_host",
      status: 404,
      code: "CUSTOM_HOST_NOT_FOUND",
      hostname: "localhost",
    });

    const defaultEnvLocalhostWithPort = resolveCustomHostRequest(
      new Request("http://localhost:3000/"),
      registry,
    );
    expect(defaultEnvLocalhostWithPort.kind).toBe("invalid_host");
    if (defaultEnvLocalhostWithPort.kind === "invalid_host") {
      expect(defaultEnvLocalhostWithPort.status).toBe(400);
      expect(defaultEnvLocalhostWithPort.code).toBe("INVALID_HOST_HEADER");
    }

    // 2. Raíz `/` en `boletos.solaris.mx` -> reescribe internamente a `/o/solaris-collective`
    const rootRes: CustomHostRouteResolution = resolveCustomHostRequest(
      new Request("https://eventos.now/", {
        headers: { Host: "BOLETOS.SOLARIS.MX" },
      }),
      registry,
      { environment: "production" },
    );
    expect(rootRes).toEqual({
      kind: "custom_host_rewrite",
      status: 200,
      hostname: "boletos.solaris.mx",
      organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
      orgSlug: "solaris-collective",
      canonicalOrigin: "https://boletos.solaris.mx",
      originalPathname: "/",
      rewrittenPathname: "/o/solaris-collective",
      rewrittenUrl: "https://boletos.solaris.mx/o/solaris-collective",
      cacheTags: ["org:solaris-collective", "custom-host:boletos.solaris.mx"],
      showPoweredBy: true,
    });

    // 3. `/e/<propio>` permitido; `/e/<otra-org>` bloqueado con 404
    const ownEvent = resolveCustomHostRequest(
      new Request("https://boletos.solaris.mx/e/solaris-desert-session"),
      registry,
      { environment: "production" },
    );
    expect(ownEvent.kind).toBe("custom_host_rewrite");
    if (ownEvent.kind === "custom_host_rewrite") {
      expect(ownEvent.rewrittenPathname).toBe("/e/solaris-desert-session");
      expect(ownEvent.cacheTags).toContain("event:solaris-desert-session");
      expect(ownEvent.showPoweredBy).toBe(true);
    }

    const crossOrgEvent = resolveCustomHostRequest(
      new Request("https://boletos.solaris.mx/e/nocturna-fest-parque-bicentenario"),
      registry,
      { environment: "production" },
    );
    expect(crossOrgEvent).toMatchObject({
      kind: "not_found",
      status: 404,
      code: "CROSS_ORG_EVENT_FORBIDDEN",
      showPoweredBy: true,
    });

    // 4. `/o/<propia>` permitido; `/o/<otra-org>` bloqueado con 404 (anti-enumeración)
    const ownOrgPath = resolveCustomHostRequest(
      new Request("https://boletos.solaris.mx/o/solaris-collective/past-shows"),
      registry,
      { environment: "production" },
    );
    expect(ownOrgPath.kind).toBe("custom_host_rewrite");

    const otherOrgPath = resolveCustomHostRequest(
      new Request("https://boletos.solaris.mx/o/distrito-vivo"),
      registry,
      { environment: "production" },
    );
    expect(otherOrgPath).toMatchObject({
      kind: "not_found",
      status: 404,
      code: "CROSS_ORG_PROFILE_FORBIDDEN",
      showPoweredBy: true,
    });

    // 5. `/r/{code}`: propio permitido con cookie `ev_rp` host-only; otra org -> 404
    const ownRp = resolveCustomHostRequest(
      new Request("https://boletos.solaris.mx/r/valeria-solaris"),
      registry,
      { environment: "production" },
    );
    expect(ownRp.kind).toBe("custom_host_rp");
    if (ownRp.kind === "custom_host_rp") {
      expect(ownRp.preserveHostCookie).toBe(true);
      expect(ownRp.cookieName).toBe("ev_rp");
      const redirectRes = buildCustomHostRpRedirectResponse(ownRp, "/e/solaris-desert-session");
      expect(redirectRes?.status).toBe(302);
      expect(redirectRes?.headers.get("Location")).toBe(
        "https://boletos.solaris.mx/e/solaris-desert-session?rp=valeria-solaris",
      );
      expect(redirectRes?.headers.get("Cache-Control")).toBe("private, no-store");
      const setCookie = redirectRes?.headers.get("Set-Cookie") ?? "";
      expect(setCookie).toContain("ev_rp=valeria-solaris");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      expect(setCookie).toContain("Secure");
      expect(setCookie).not.toContain("Domain=");
    }

    const otherRp = resolveCustomHostRequest(
      new Request("https://boletos.solaris.mx/r/mateo-distrito"),
      registry,
      { environment: "production" },
    );
    expect(otherRp).toMatchObject({
      kind: "not_found",
      status: 404,
      code: "CROSS_ORG_RP_FORBIDDEN",
    });

    // 6. Rutas explícitas de plataforma, estáticos, OG acotados y robots/sitemap acotados
    expect(
      resolveCustomHostRequest(new Request("https://boletos.solaris.mx/fees"), registry),
    ).toMatchObject({
      kind: "custom_host_platform_route",
      pathname: "/fees",
      cachePolicy: "public",
      showPoweredBy: true,
    });
    expect(
      resolveCustomHostRequest(new Request("https://boletos.solaris.mx/tickets"), registry),
    ).toMatchObject({
      kind: "custom_host_platform_route",
      pathname: "/tickets",
      cachePolicy: "private",
      showPoweredBy: true,
    });
    expect(
      resolveCustomHostRequest(new Request("https://boletos.solaris.mx/assets/app.js"), registry),
    ).toMatchObject({ kind: "custom_host_static", pathname: "/assets/app.js" });

    const robotsRes = resolveCustomHostRequest(
      new Request("https://boletos.solaris.mx/robots.txt"),
      registry,
    );
    expect(robotsRes.kind).toBe("custom_host_seo");
    if (robotsRes.kind === "custom_host_seo") {
      expect(robotsRes.body).toContain("Sitemap: https://boletos.solaris.mx/sitemap.xml");
    }

    const sitemapRes = resolveCustomHostRequest(
      new Request("https://boletos.solaris.mx/sitemap.xml"),
      registry,
    );
    expect(sitemapRes.kind).toBe("custom_host_seo");
    if (sitemapRes.kind === "custom_host_seo") {
      expect(sitemapRes.body).toContain("<loc>https://boletos.solaris.mx/</loc>");
      expect(sitemapRes.body).toContain(
        "<loc>https://boletos.solaris.mx/e/solaris-desert-session</loc>",
      );
      expect(sitemapRes.body).not.toContain("nocturna-fest-parque-bicentenario");
    }

    // Taxonomía global de plataforma y traversal -> 404 fail-closed
    expect(
      resolveCustomHostRequest(new Request("https://boletos.solaris.mx/cdmx"), registry),
    ).toMatchObject({ kind: "not_found", status: 404 });
    expect(
      resolveCustomHostRequest(
        {
          url: "https://boletos.solaris.mx/%2e%2e/secret",
          headers: { get: () => "boletos.solaris.mx" },
        },
        registry,
      ),
    ).toMatchObject({ kind: "not_found", status: 404, code: "INVALID_CUSTOM_HOST_PATH" });

    // 7. Host desconocido o inactivo -> 404 fail-closed (cero open redirect)
    for (const host of [
      "desconocido.mx",
      "pending.solaris.mx",
      "ssl-pending.solaris.mx",
      "suspended.solaris.mx",
      "revoked.solaris.mx",
      "tier2.boveda.mx",
    ]) {
      const res = resolveCustomHostRequest(
        new Request(`https://${host}/`),
        registry,
        { environment: "production" },
      );
      expect(res, `Expected unknown_host 404 for ${host}`).toEqual({
        kind: "unknown_host",
        status: 404,
        code: "CUSTOM_HOST_NOT_FOUND",
        hostname: host,
      });
    }

    // 8. Host malformado / CRLF / múltiples Host / puertos inesperados / @ -> 400 INVALID_HOST_HEADER
    const parseOpts: HostParseOptions = { environment: "production", protocol: "https:" };
    const maliciousRawHosts = [
      "",
      "boletos.solaris.mx, evil.com",
      "boletos.solaris.mx:8080",
      "eventos.now:3000",
      "boletos.solaris.mx\r\nX-Injected: 1",
      "boletos.solaris.mx\nHost: evil.com",
      "boletos.solaris.mx\x00.mx",
      "user@boletos.solaris.mx",
      "boletos.solaris.mx/path",
      "*.solaris.mx",
      "xn--solaris-0ya.mx",
      "bad host.mx",
      "127.0.0.1:8080",
    ];
    for (const badHost of maliciousRawHosts) {
      const parsed: ParsedRequestHostResult = parseAndNormalizeHostValue(badHost, parseOpts);
      expect(parsed.ok, `Expected 400 INVALID_HOST_HEADER for ${JSON.stringify(badHost)}`).toBe(
        false,
      );
      if (!parsed.ok) {
        expect(parsed.status).toBe(400);
        expect(parsed.code).toBe("INVALID_HOST_HEADER");
      }

      const syntheticReq: HostRequestLike = {
        url: "https://eventos.now/",
        headers: {
          get: (name: string) => (name.toLowerCase() === "host" ? badHost : null),
          has: (name: string) => name.toLowerCase() === "host",
        },
      };
      const reqParsed = parseAndNormalizeRequestHost(syntheticReq, parseOpts);
      expect(reqParsed.ok).toBe(false);
      const routed = resolveCustomHostRequest(syntheticReq, registry, parseOpts);
      expect(routed.kind).toBe("invalid_host");
      if (routed.kind === "invalid_host") {
        expect(routed.status).toBe(400);
        expect(routed.code).toBe("INVALID_HOST_HEADER");
      }
    }

    // 9. Cabeceras de seguridad y canonical Link en respuestas custom host
    const headers = new Headers();
    applyCustomHostResponseHeaders(headers, {
      hostname: "boletos.solaris.mx",
      orgSlug: "solaris-collective",
      canonicalOrigin: "https://boletos.solaris.mx",
      canonicalPath: "/e/solaris-desert-session",
    });
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("X-Frame-Options")).toBe("DENY");
    expect(headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    expect(headers.get("Strict-Transport-Security")).toBe("max-age=300");
    expect(headers.get("Vary")).toBe("Host, Accept-Encoding");
    expect(headers.get("X-Eventos-Custom-Host")).toBe("boletos.solaris.mx");
    expect(headers.get("X-Eventos-Org")).toBe("solaris-collective");
    expect(headers.get("Link")).toBe(
      '<https://boletos.solaris.mx/e/solaris-desert-session>; rel="canonical"',
    );
  });

  it("Turnstile dynamic hostname allowlist test: allows platform + active Tier 3 custom domains and rejects pending, suspended, revoked, and attacker hosts", () => {
    const registry = createTestRegistry();
    expect(registry.listActiveHostnames()).toEqual(["boletos.solaris.mx"]);

    // Permitidos
    expect(isAllowedTurnstileHostnameForStorefront("eventos.now", registry, "production")).toBe(
      true,
    );
    expect(isAllowedTurnstileHostnameForStorefront("www.eventos.now", registry, "production")).toBe(
      true,
    );
    expect(
      isAllowedTurnstileHostnameForStorefront("studio.eventos.now", registry, "production"),
    ).toBe(true);
    expect(
      isAllowedTurnstileHostnameForStorefront("boletos.solaris.mx", registry, "production"),
    ).toBe(true);
    expect(isAllowedTurnstileHostnameForStorefront("localhost", registry, "development")).toBe(true);
    expect(isAllowedTurnstileHostnameForStorefront("127.0.0.1", registry, "test")).toBe(true);
    // Default fail-closed sin `environment` explícito -> rechaza localhost/127.0.0.1
    expect(isAllowedTurnstileHostnameForStorefront("localhost", registry)).toBe(false);
    expect(isAllowedTurnstileHostnameForStorefront("127.0.0.1", registry)).toBe(false);

    // Rechazados (estados no activos, Tier 2, localhost en prod, atacantes y bypasses)
    const deniedInProduction = [
      "pending.solaris.mx",
      "ssl-pending.solaris.mx",
      "suspended.solaris.mx",
      "revoked.solaris.mx",
      "tier2.boveda.mx",
      "evil.com",
      "eventos.now.evil.com",
      "fake-eventos.now",
      "sub.eventos.now",
      "localhost",
      "127.0.0.1",
      "boletos.solaris.mx:443",
      "boletos.solaris.mx\r\nX-Spoof: 1",
      "",
      null,
      undefined,
    ];
    for (const host of deniedInProduction) {
      expect(
        isAllowedTurnstileHostnameForStorefront(host, registry, "production"),
        `Expected Turnstile hostname rejection in production for: ${String(host)}`,
      ).toBe(false);
    }

    // Revocación inmediata al eliminar dominio del registro
    expect(registry.removeHost("boletos.solaris.mx")).toBe(true);
    expect(
      isAllowedTurnstileHostnameForStorefront("boletos.solaris.mx", registry, "production"),
    ).toBe(false);
    expect(registry.listActiveHostnames()).toEqual([]);
  });

  it("SiteFooter showPoweredBy verified: enforces mandatory Powered by eventos.now branding on custom domains", () => {
    const baseFooterProps: SiteFooterProps = {
      showPoweredBy: false,
      columns: [
        {
          title: "Solaris Collective",
          links: [{ label: "Próximos shows", href: "/" }],
        },
      ],
      copyright: "© 2026 Solaris Collective",
    };

    // En dominio personalizado Tier 3, incluso si intentan apagar showPoweredBy -> se fuerza true
    const customDomainProps = enforceCustomHostPoweredBy(baseFooterProps, true);
    expect(customDomainProps.showPoweredBy).toBe(true);

    const customHostHtml = renderToStaticMarkup(createElement(SiteFooter, customDomainProps));
    expect(customHostHtml).toContain("<footer");
    expect(customHostHtml).toContain("Powered by");
    expect(customHostHtml).toContain("eventos.now");
    expect(customHostHtml).toContain("<svg");

    // Control negativo: fuera de dominio personalizado respeta showPoweredBy: false
    const nonCustomProps = enforceCustomHostPoweredBy(baseFooterProps, false);
    expect(nonCustomProps.showPoweredBy).toBe(false);
    const nonCustomHtml = renderToStaticMarkup(createElement(SiteFooter, nonCustomProps));
    expect(nonCustomHtml).not.toContain("Powered by");
  });
});
