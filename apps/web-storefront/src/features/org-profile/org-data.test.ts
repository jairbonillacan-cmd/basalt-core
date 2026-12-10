/**
 * F1-009 — Tests unitarios para helpers de Perfil Público `/o/{slug}`,
 * Enlaces Cortos RP `/r/{code}` (cookie 30d), sanitización URL `https://` y JSON-LD anti-XSS.
 */

import { describe, expect, it } from "vitest";
import {
  RP_ATTRIBUTION_MAX_AGE_SECONDS,
  RP_COOKIE_NAME,
  buildOrganizerJsonLd,
  buildRpRedirectResponse,
  resolvePublicOrganizer,
  resolveRpShortLink,
  sanitizeHttpsUrl,
  serializeOrgJsonLdSafe,
} from "./org-data";

describe("F1-009 storefront org-data: /o/{slug}, /r/{code} 30d cookie and anti-XSS JSON-LD", () => {
  it("resolves valid public organizers and returns null for buyer usernames (jairbonilla) or reserved slugs", () => {
    const solaris = resolvePublicOrganizer("SOLARIS-MX");
    expect(solaris).not.toBeNull();
    expect(solaris?.slug).toBe("solaris-mx");
    expect(solaris?.name).toBe("Solaris MX");
    expect(solaris?.trustTier).toBe(3);
    expect(solaris?.verifiedBadge).toBe(true);
    expect(solaris?.upcomingEvents.length).toBeGreaterThanOrEqual(1);
    expect(solaris?.pastEventsCount).toBe(1);
    expect(solaris?.socials.every((s) => s.url.startsWith("https://"))).toBe(true);

    expect(resolvePublicOrganizer("jairbonilla")).toBeNull();
    expect(resolvePublicOrganizer("login")).toBeNull();
    expect(resolvePublicOrganizer("cdmx")).toBeNull();
    expect(resolvePublicOrganizer("no-existe-org")).toBeNull();
    expect(resolvePublicOrganizer("ab")).toBeNull();
    expect(resolvePublicOrganizer("bad/slug")).toBeNull();
  });

  it("strictly validates https:// social URLs and rejects javascript:/data:/http: schemes", () => {
    expect(sanitizeHttpsUrl("https://instagram.com/solaris.mx")).toBe(
      "https://instagram.com/solaris.mx",
    );
    expect(sanitizeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpsUrl("JAVASCRIPT:alert(document.cookie)")).toBeNull();
    expect(sanitizeHttpsUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeHttpsUrl("vbscript:msgbox(1)")).toBeNull();
    expect(sanitizeHttpsUrl("http://insecure.example.com")).toBeNull();
    expect(sanitizeHttpsUrl("https://user:pass@example.com/path")).toBeNull();
    expect(sanitizeHttpsUrl("not-a-url")).toBeNull();
  });

  it("resolves active RP short links and rejects inactive or malformed codes", () => {
    const eventRp = resolveRpShortLink("DIEGO-CDMX");
    expect(eventRp).toEqual({
      code: "diego-cdmx",
      orgSlug: "roma-sound-system",
      eventSlug: "noche-de-vinilo-club-tokio",
      redirectPath: "/e/noche-de-vinilo-club-tokio",
      targetHref: "/e/noche-de-vinilo-club-tokio?rp=diego-cdmx",
      promoterName: "Diego Morales",
      cookieName: RP_COOKIE_NAME,
      maxAgeSeconds: RP_ATTRIBUTION_MAX_AGE_SECONDS,
    });

    const orgRp = resolveRpShortLink("sofia-mty");
    expect(orgRp?.redirectPath).toBe("/o/comedia-norte");
    expect(orgRp?.targetHref).toBe("/o/comedia-norte?rp=sofia-mty");

    expect(resolveRpShortLink("inactivo-rp")).toBeNull();
    expect(resolveRpShortLink("codigo-invalido")).toBeNull();
    expect(resolveRpShortLink("ab")).toBeNull();
    expect(resolveRpShortLink("bad/code")).toBeNull();
    expect(resolveRpShortLink("<script>")).toBeNull();
  });

  it("builds 302 RP redirect response with 30d HttpOnly SameSite=Lax cookie, private no-store, Secure on HTTPS, and null on invalid code", () => {
    // 1. HTTPS en producción -> incluye `; Secure`
    const httpsReq = new Request("https://eventos.now/r/diego-cdmx", { method: "GET" });
    const httpsRes = buildRpRedirectResponse(httpsReq, "diego-cdmx");
    expect(httpsRes).not.toBeNull();
    expect(httpsRes?.status).toBe(302);
    expect(httpsRes?.headers.get("Location")).toBe(
      "https://eventos.now/e/noche-de-vinilo-club-tokio?rp=diego-cdmx",
    );
    expect(httpsRes?.headers.get("Cache-Control")).toBe("private, no-store");
    const httpsCookie = httpsRes?.headers.get("Set-Cookie") ?? "";
    expect(httpsCookie).toContain("ev_rp=diego-cdmx");
    expect(httpsCookie).toContain("Max-Age=2592000");
    expect(httpsCookie).toContain("Path=/");
    expect(httpsCookie).toContain("HttpOnly");
    expect(httpsCookie).toContain("SameSite=Lax");
    expect(httpsCookie).toContain("Secure");

    // 2. HTTP localhost -> omite `; Secure` para permitir cookie en dev/E2E local
    const httpReq = new Request("http://127.0.0.1:3000/r/sofia-mty", { method: "GET" });
    const httpRes = buildRpRedirectResponse(httpReq, "sofia-mty");
    expect(httpRes?.status).toBe(302);
    expect(httpRes?.headers.get("Location")).toBe("http://127.0.0.1:3000/o/comedia-norte?rp=sofia-mty");
    expect(httpRes?.headers.get("Cache-Control")).toBe("private, no-store");
    const httpCookie = httpRes?.headers.get("Set-Cookie") ?? "";
    expect(httpCookie).toContain("ev_rp=sofia-mty");
    expect(httpCookie).toContain("Max-Age=2592000");
    expect(httpCookie).toContain("HttpOnly");
    expect(httpCookie).toContain("SameSite=Lax");
    expect(httpCookie).not.toContain("Secure");

    // 3. Código inválido o inactivo -> null (server.ts responde HTTP 404 real)
    expect(buildRpRedirectResponse(httpsReq, "codigo-invalido")).toBeNull();
    expect(buildRpRedirectResponse(httpsReq, "inactivo-rp")).toBeNull();
  });

  it("emits valid Schema.org Organization JSON-LD and escapes XSS characters in serializeOrgJsonLdSafe", () => {
    const solaris = resolvePublicOrganizer("solaris-mx");
    expect(solaris).not.toBeNull();
    const jsonLd = buildOrganizerJsonLd("https://eventos.now", solaris!) as {
      "@context": string;
      "@graph": Array<Record<string, unknown>>;
    };
    expect(jsonLd["@context"]).toBe("https://schema.org");
    const orgNode = jsonLd["@graph"].find((node) => node["@type"] === "Organization");
    expect(orgNode).toBeDefined();
    expect(orgNode?.name).toBe("Solaris MX");
    expect(orgNode?.url).toBe("https://eventos.now/o/solaris-mx");
    expect(Array.isArray(orgNode?.sameAs)).toBe(true);
    expect(jsonLd["@graph"].some((node) => node["@type"] === "BreadcrumbList")).toBe(true);

    // Anti-XSS escaping en `<script type="application/ld+json">`
    const hostile = serializeOrgJsonLdSafe({
      "@type": "Organization",
      name: "Bad </script><img src=x onerror=alert(1)> & Co",
      note: "line\u2028sep\u2029end",
    });
    expect(hostile).not.toContain("</script>");
    expect(hostile).not.toContain("<");
    expect(hostile).not.toContain(">");
    expect(hostile).not.toContain("&");
    expect(hostile).toContain("\\u003c/script\\u003e");
    expect(hostile).toContain("\\u0026");
    expect(hostile).toContain("\\u2028");
    expect(hostile).toContain("\\u2029");
    expect(JSON.parse(hostile)).toMatchObject({
      "@type": "Organization",
      name: "Bad </script><img src=x onerror=alert(1)> & Co",
    });
  });
});
