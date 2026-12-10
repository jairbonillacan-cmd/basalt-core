/**
 * F1-008 — Pruebas unitarias de generadores Canvas 2D (`ticketShare` 1080×1080,
 * `storyShare` 1080×1920 con safe zones IG/WA, seguridad anti-clonación QR) y
 * helper Edge OG Cards `1200×630` (`og-edge.ts`).
 */

import { describe, expect, it } from "vitest";
import { DEMO_WALLET_TICKETS } from "../tickets/wallet-data";
import {
  BRAND_PALETTE,
  extractSafeShareMetadata,
  hexToRgba,
  maskOrderCode,
  parsePngHeader,
  sanitizeBrandAccentHex,
  sanitizeShareFilename,
  type Canvas2DContextLike,
  type CanvasGradientLike,
  type CanvasTargetLike,
} from "./brand-draw";
import { renderOgCardResponse } from "./og-edge";
import {
  STORY_SAFE_ZONE_BOTTOM,
  STORY_SAFE_ZONE_TOP,
  STORY_SHARE_HEIGHT,
  STORY_SHARE_WIDTH,
  generateStorySharePng,
} from "./story-share";
import {
  TICKET_SHARE_HEIGHT,
  TICKET_SHARE_WIDTH,
  generateTicketSharePng,
} from "./ticket-share";

const FORBIDDEN_PURPLE = ["#", "837", "dff"].join("");

interface RecordedDrawOp {
  readonly texts: Array<{ readonly text: string; readonly x: number; readonly y: number }>;
  readonly fills: string[];
}

/** Construye bytes PNG con firma oficial `89 50 4E 47 0D 0A 1A 0A` + IHDR exacto (width × height). */
function buildSyntheticPngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i += 1) {
    bytes[i] = signature[i]!;
  }
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false); // IHDR length
  bytes[12] = 0x49; // 'I'
  bytes[13] = 0x48; // 'H'
  bytes[14] = 0x44; // 'D'
  bytes[15] = 0x52; // 'R'
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes[24] = 8; // bit depth
  bytes[25] = 6; // RGBA
  return bytes;
}

function createMockCanvasTarget(): {
  readonly canvas: CanvasTargetLike;
  readonly ops: RecordedDrawOp;
} {
  const ops: RecordedDrawOp = { texts: [], fills: [] };
  let translateY = 0;
  const stack: number[] = [];

  const mockGradient: CanvasGradientLike = {
    addColorStop: (_offset, color) => {
      ops.fills.push(color);
    },
  };

  let currentFill: string | CanvasGradientLike | CanvasPattern = "#000000";
  let currentStroke: string | CanvasGradientLike | CanvasPattern = "#000000";
  let currentFont = "700 24px sans-serif";

  const ctx: Canvas2DContextLike = {
    get fillStyle() {
      return currentFill;
    },
    set fillStyle(val) {
      currentFill = val;
      if (typeof val === "string") ops.fills.push(val);
    },
    get strokeStyle() {
      return currentStroke;
    },
    set strokeStyle(val) {
      currentStroke = val;
    },
    lineWidth: 1,
    get font() {
      return currentFont;
    },
    set font(val) {
      currentFont = val;
    },
    textAlign: "left",
    textBaseline: "top",
    globalAlpha: 1,
    save() {
      stack.push(translateY);
    },
    restore() {
      translateY = stack.pop() ?? 0;
    },
    translate(_x, y) {
      translateY += y;
    },
    scale() {},
    rotate() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    arcTo() {},
    rect() {},
    fillRect() {},
    fill() {},
    stroke() {},
    setLineDash() {},
    fillText(text, x, y) {
      ops.texts.push({ text, x, y: translateY + y });
    },
    measureText(text) {
      const sizeMatch = /(\d+)px/.exec(currentFont);
      const px = sizeMatch ? Number.parseInt(sizeMatch[1]!, 10) : 20;
      return { width: text.length * px * 0.56 };
    },
    createRadialGradient() {
      return mockGradient;
    },
    createLinearGradient() {
      return mockGradient;
    },
  };

  const canvas: CanvasTargetLike = {
    width: 0,
    height: 0,
    getContext(contextId) {
      return contextId === "2d" ? ctx : null;
    },
    toBlob(cb) {
      const pngBytes = buildSyntheticPngBytes(canvas.width, canvas.height);
      const buffer = new ArrayBuffer(pngBytes.byteLength);
      new Uint8Array(buffer).set(pngBytes);
      cb(new Blob([buffer], { type: "image/png" }));
    },
  };

  return { canvas, ops };
}

describe("F1-008 share-canvas: ticketShare 1080x1080, storyShare 1080x1920 & security guards", () => {
  it("generates ticketShare PNG 1080x1080 in <600ms with Brand v2.2.0 OLED + Signal Green and ZERO QR/nonce leak", async () => {
    const ticket = DEMO_WALLET_TICKETS[0]!;
    const qrSegments = ticket.qrPayload.split(".");
    const qrNonce = qrSegments[4]!;
    const qrSignature = qrSegments[5]!;

    const { canvas, ops } = createMockCanvasTarget();
    const res = await generateTicketSharePng(
      {
        ...ticket,
        // Intentar inyectar payload QR completo dentro de un campo textual público
        seatLabel: `${ticket.seatLabel} ${ticket.qrPayload}`,
        accentColor: FORBIDDEN_PURPLE,
      },
      { canvas },
    );

    expect(res.format).toBe("ticket");
    expect(res.width).toBe(TICKET_SHARE_WIDTH);
    expect(res.height).toBe(TICKET_SHARE_HEIGHT);
    expect(res.mimeType).toBe("image/png");
    expect(res.filename).toBe("eventos-now-ticket-solaris-sessions-vinicola-el-marques.png");
    expect(res.renderMs).toBeLessThan(600);

    // Verificar firma PNG real + dimensiones IHDR exactas 1080×1080
    const bytes = new Uint8Array(await res.blob.arrayBuffer());
    const header = parsePngHeader(bytes);
    expect(header).toEqual({ isPng: true, width: 1080, height: 1080 });

    // REGLA CRÍTICA DE SEGURIDAD: JAMÁS exponer qrPayload, qrNonce, firma Ed25519 ni shortCode
    const allDrawnText = [
      ...res.renderedTexts,
      ...ops.texts.map((t) => t.text),
      res.filename,
    ].join(" ");
    expect(allDrawnText).not.toContain(ticket.qrPayload);
    expect(allDrawnText).not.toContain(qrNonce);
    expect(allDrawnText).not.toContain(qrSignature);
    expect(allDrawnText).not.toContain(ticket.shortCode);
    expect(allDrawnText).toContain("EV-••••-8419");
    expect(allDrawnText).toContain("QR PROTEGIDO");

    // Brand v2.2.0: OLED #000000, tarjeta #0D0D10, Signal Green #00C853 y ZERO morado prohibido
    expect(ops.fills).toContain(BRAND_PALETTE.oledBlack);
    expect(ops.fills).toContain(BRAND_PALETTE.cardBg);
    expect(ops.fills).toContain(BRAND_PALETTE.signalGreen);
    expect(ops.fills.join(" ").toLowerCase()).not.toContain(FORBIDDEN_PURPLE);
  });

  it("generates storyShare PNG 1080x1920 in <600ms strictly inside IG/WhatsApp safe zones with ZERO QR leak", async () => {
    const vipTicket = DEMO_WALLET_TICKETS[1]!;
    const qrSegments = vipTicket.qrPayload.split(".");
    const qrNonce = qrSegments[4]!;
    const qrSignature = qrSegments[5]!;

    const { canvas, ops } = createMockCanvasTarget();
    const res = await generateStorySharePng(
      {
        ...vipTicket,
        rpCode: "diego-cdmx",
      },
      { canvas },
    );

    expect(res.format).toBe("story");
    expect(res.width).toBe(STORY_SHARE_WIDTH);
    expect(res.height).toBe(STORY_SHARE_HEIGHT);
    expect(res.filename).toBe("eventos-now-story-nocturna-fest-parque-bicentenario.png");
    expect(res.renderMs).toBeLessThan(600);

    const bytes = new Uint8Array(await res.blob.arrayBuffer());
    expect(parsePngHeader(bytes)).toEqual({ isPng: true, width: 1080, height: 1920 });

    // Safe zones IG/WA Stories: todo texto debe vivir entre y >= 250 y y <= 1600 (1920 - 320)
    expect(ops.texts.length).toBeGreaterThan(8);
    for (const item of ops.texts) {
      expect(item.y).toBeGreaterThanOrEqual(STORY_SAFE_ZONE_TOP);
      expect(item.y).toBeLessThanOrEqual(STORY_SHARE_HEIGHT - STORY_SAFE_ZONE_BOTTOM);
    }

    const joined = [...res.renderedTexts, ...ops.texts.map((t) => t.text)].join(" ");
    expect(joined).toContain("MESA VIP");
    expect(joined).toContain("EV-••••-1042");
    expect(joined).toContain("eventos.now/e/nocturna-fest-parque-bicentenario?rp=diego-cdmx");
    expect(joined).not.toContain(vipTicket.qrPayload);
    expect(joined).not.toContain(qrNonce);
    expect(joined).not.toContain(qrSignature);
    expect(joined).not.toContain(vipTicket.shortCode);
  });

  it("sanitizes order codes, filenames, accent colors, ambient opacity <=24%, and handles worst-case long copy", () => {
    expect(maskOrderCode("EV-2026-8419")).toBe("EV-••••-8419");
    expect(maskOrderCode("EV-2026-C014")).toBe("EV-••••-C014");
    expect(maskOrderCode("AB")).toBe("EV-••••");

    expect(sanitizeShareFilename("ticket", "Solaris Sessions / QRO!")).toBe(
      "eventos-now-ticket-solaris-sessions-qro.png",
    );
    expect(sanitizeBrandAccentHex(FORBIDDEN_PURPLE)).toBe(BRAND_PALETTE.signalGreen);
    expect(sanitizeBrandAccentHex("javascript:alert(1)")).toBe(BRAND_PALETTE.signalGreen);
    expect(sanitizeBrandAccentHex("#c98541")).toBe("#C98541");

    // Ambient opacity clamp <= 0.24 (DESIGN.md §1.2)
    expect(hexToRgba("#C98541", 0.95)).toBe("rgba(201, 133, 65, 0.24)");

    const safeMeta = extractSafeShareMetadata({
      orderCode: "EV-2026-9999",
      eventSlug: "Evento_Extremo!!",
      eventTitle: "Festival Internacional Extraordinariamente Largo de Electrónica Orgánica",
      organizerName: "Colectivo Arquitectónico Mexicano",
      tierLabel: "Acceso General Fase 2",
      venue: "Foro Principal de Conciertos",
      city: "CDMX",
      month: "dic",
      day: "31",
      dateLabel: "Jue 31 Dic · 11:00 PM",
      status: "courtesy",
      rpCode: "INVALID RP!",
    });
    expect(safeMeta.eventSlug).toBe("evento-extremo");
    expect(safeMeta.rpCode).toBeUndefined();
    expect(safeMeta.shareUrlDisplay).toBe("eventos.now/e/evento-extremo");
    expect(parsePngHeader(new Uint8Array([1, 2, 3])).isPng).toBe(false);
  });

  it("serves Edge OG cards 1200x630 via renderOgCardResponse and returns 404 OG_NOT_FOUND on invalid/buyer slugs", async () => {
    expect(renderOgCardResponse("/tickets")).toBeNull();

    const evRes = renderOgCardResponse("/og/event/solaris-sessions-vinicola-el-marques");
    expect(evRes).not.toBeNull();
    expect(evRes?.status).toBe(200);
    expect(evRes?.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
    expect(evRes?.headers.get("Cache-Tag")).toBe("og:event:solaris-sessions-vinicola-el-marques");
    expect(evRes?.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(evRes?.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    const evSvg = await evRes!.text();
    expect(evSvg).toContain(`width="1200" height="630" viewBox="0 0 1200 630"`);
    expect(evSvg).toContain("#00C853");
    expect(evSvg.toLowerCase()).not.toContain(FORBIDDEN_PURPLE);

    const orgRes = renderOgCardResponse("/og/org/solaris-mx");
    expect(orgRes?.status).toBe(200);
    expect(orgRes?.headers.get("Cache-Tag")).toBe("og:org:solaris-mx");
    const orgSvg = await orgRes!.text();
    expect(orgSvg).toContain("TIER 3 · VERIFICADO");
    expect(orgSvg).toContain("Solaris MX");

    const buyerRes = renderOgCardResponse("/og/org/jairbonilla");
    expect(buyerRes?.status).toBe(404);
    const buyerJson = (await buyerRes!.json()) as { error: { code: string } };
    expect(buyerJson.error.code).toBe("OG_NOT_FOUND");

    const missingEventRes = renderOgCardResponse("/og/event/no-existe-slug");
    expect(missingEventRes?.status).toBe(404);
  });
});
