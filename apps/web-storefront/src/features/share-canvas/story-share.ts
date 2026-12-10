/**
 * F1-008 — Generador Client-Side `storyShare` PNG vertical `1080×1920` (9:16 IG/WhatsApp Stories)
 * sobre HTML5 Canvas 2D en `< 600ms`.
 *
 * SAFE ZONES:
 * - Zona segura superior: `250px` libres de texto/logo crítico (cabecera IG/WA Stories).
 * - Zona segura inferior: `320px` libres de texto/CTA crítico (barra de respuesta IG/WA).
 *
 * SEGURIDAD: Jamás incluye `qrPayload`, `qrNonce` ni firma `Ed25519` del boleto.
 */

import {
  BRAND_PALETTE,
  FONT_STACK_DISPLAY,
  FONT_STACK_MONO,
  FONT_STACK_SANS,
  createCanvasTarget,
  drawBrandHorizontalLockup,
  drawDecorativeAccessMatrix,
  drawRoundedRectPath,
  drawStatusStamp,
  drawTicketStubPath,
  exportCanvasToPngBlob,
  extractSafeShareMetadata,
  hexToRgba,
  sanitizeShareFilename,
  wrapCanvasText,
  type CanvasRenderOptions,
  type GeneratedShareImage,
  type ShareTicketInput,
} from "./brand-draw";

export const STORY_SHARE_WIDTH = 1080;
export const STORY_SHARE_HEIGHT = 1920;
export const STORY_SAFE_ZONE_TOP = 250;
export const STORY_SAFE_ZONE_BOTTOM = 320;

export async function generateStorySharePng(
  input: ShareTicketInput,
  options: CanvasRenderOptions = {},
): Promise<GeneratedShareImage> {
  const startedAt = performance.now();
  const safe = extractSafeShareMetadata(input);
  const renderedTexts: string[] = [];

  const { canvas, ctx } = createCanvasTarget(
    STORY_SHARE_WIDTH,
    STORY_SHARE_HEIGHT,
    options.canvas,
  );

  // 1. Fondo OLED puro (#000000) + atmósfera editorial <= 24% de opacidad
  ctx.fillStyle = BRAND_PALETTE.oledBlack;
  ctx.fillRect(0, 0, STORY_SHARE_WIDTH, STORY_SHARE_HEIGHT);

  const topGlow = ctx.createRadialGradient(540, 420, 40, 540, 420, 740);
  topGlow.addColorStop(0, hexToRgba(safe.accentColor, 0.2));
  topGlow.addColorStop(0.55, hexToRgba(safe.accentColor, 0.06));
  topGlow.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = topGlow;
  ctx.fillRect(0, 0, STORY_SHARE_WIDTH, STORY_SHARE_HEIGHT);

  // Líneas arquitectónicas sutiles en el fondo OLED
  ctx.save();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.045)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(72, 0);
  ctx.lineTo(72, STORY_SHARE_HEIGHT);
  ctx.moveTo(1008, 0);
  ctx.lineTo(1008, STORY_SHARE_HEIGHT);
  ctx.stroke();
  ctx.restore();

  // 2. Píldora editorial debajo de la zona segura superior (y >= 250px)
  const eyebrowY = STORY_SAFE_ZONE_TOP + 34; // 284px
  const eyebrowLabel = "VOY A ESTAR AHÍ · BOLETO CONFIRMADO";
  renderedTexts.push(eyebrowLabel);
  ctx.font = `700 18px ${FONT_STACK_MONO}`;
  const eyebrowW = Math.min(720, ctx.measureText(eyebrowLabel).width + 72);
  const eyebrowX = (STORY_SHARE_WIDTH - eyebrowW) / 2;

  ctx.fillStyle = BRAND_PALETTE.surfaceLow;
  drawRoundedRectPath(ctx, eyebrowX, eyebrowY, eyebrowW, 50, 25);
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.signalGreenBorder;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.fillStyle = BRAND_PALETTE.signalGreen;
  drawRoundedRectPath(ctx, eyebrowX + 22, eyebrowY + 19, 12, 12, 2.64);
  ctx.fill();

  ctx.fillStyle = BRAND_PALETTE.chalkBone;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(eyebrowLabel, eyebrowX + 46, eyebrowY + 26, eyebrowW - 60);

  // 3. Tarjeta central vertical El Timbre (y = 374 .. 1384, totalmente dentro de safe zones)
  const cardX = 72;
  const cardY = 374;
  const cardW = 936;
  const cardH = 1010;
  const notchY = 1024;

  drawTicketStubPath(ctx, cardX, cardY, cardW, cardH, 40, notchY, 28);
  ctx.fillStyle = BRAND_PALETTE.cardBg;
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.borderHairline;
  ctx.lineWidth = 2;
  ctx.stroke();

  // Cabecera interior de tarjeta: DateBadge + Tier + Organizador
  const badgeX = 128;
  const badgeY = 430;
  ctx.fillStyle = BRAND_PALETTE.surface;
  drawRoundedRectPath(ctx, badgeX, badgeY, 124, 140, 24);
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.borderHairline;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = BRAND_PALETTE.signalGreen;
  ctx.font = `700 22px ${FONT_STACK_MONO}`;
  ctx.fillText(safe.month, badgeX + 62, badgeY + 40, 104);
  renderedTexts.push(safe.month);

  ctx.fillStyle = BRAND_PALETTE.white;
  ctx.font = `700 52px ${FONT_STACK_DISPLAY}`;
  ctx.fillText(safe.day, badgeX + 62, badgeY + 94, 104);
  renderedTexts.push(safe.day);

  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = BRAND_PALETTE.signalGreen;
  ctx.font = `700 22px ${FONT_STACK_SANS}`;
  const tierLines = wrapCanvasText(ctx, safe.tierLabel.toUpperCase(), 650, 1);
  const tierLine = tierLines[0] ?? safe.tierLabel.toUpperCase();
  ctx.fillText(tierLine, 282, 444, 650);
  renderedTexts.push(tierLine);

  const cityOrganizerLine = `${safe.organizerName} · ${safe.city}`;
  ctx.fillStyle = BRAND_PALETTE.secondary;
  ctx.font = `600 24px ${FONT_STACK_SANS}`;
  const cityOrgLines = wrapCanvasText(ctx, cityOrganizerLine, 650, 2);
  let coY = 486;
  for (const line of cityOrgLines) {
    ctx.fillText(line, 282, coY, 650);
    renderedTexts.push(line);
    coY += 32;
  }

  // Titular monumental del evento
  ctx.fillStyle = BRAND_PALETTE.white;
  ctx.font = `700 54px ${FONT_STACK_DISPLAY}`;
  const titleLines = wrapCanvasText(ctx, safe.eventTitle, 824, 3);
  let titleY = 616;
  for (const line of titleLines) {
    ctx.fillText(line, 128, titleY, 824);
    renderedTexts.push(line);
    titleY += 68;
  }

  // Recinto + Fecha completa
  const detailsY = Math.max(titleY + 26, 846);
  ctx.fillStyle = BRAND_PALETTE.chalkBone;
  ctx.font = `600 28px ${FONT_STACK_SANS}`;
  const dateLines = wrapCanvasText(ctx, safe.dateLabel, 610, 1);
  const dateLine = dateLines[0] ?? safe.dateLabel;
  ctx.fillText(dateLine, 128, detailsY, 610);
  renderedTexts.push(dateLine);

  ctx.fillStyle = BRAND_PALETTE.secondary;
  ctx.font = `500 25px ${FONT_STACK_SANS}`;
  const venueLines = wrapCanvasText(ctx, safe.venue, 610, 2);
  let venueY = detailsY + 42;
  for (const vLine of venueLines) {
    ctx.fillText(vLine, 128, venueY, 610);
    renderedTexts.push(vLine);
    venueY += 34;
  }

  // Sello oficial si el boleto tiene estado especial
  drawStatusStamp(ctx, safe.status, safe.stampSublabel, 842, 916, renderedTexts);

  // 4. Línea perforada
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(cardX + 38, notchY);
  ctx.lineTo(cardX + cardW - 38, notchY);
  ctx.strokeStyle = BRAND_PALETTE.borderStrong;
  ctx.lineWidth = 2;
  ctx.setLineDash([10, 10]);
  ctx.stroke();
  ctx.restore();

  // 5. Talón inferior de Story: acceso, orden enmascarada y emblema seguro
  const stubRows: ReadonlyArray<{ readonly label: string; readonly value: string; readonly mono?: boolean }> = [
    { label: "ACCESO / ZONA", value: safe.seatLabel },
    { label: "ORDEN VERIFICADA", value: safe.maskedOrderCode, mono: true },
    { label: "PRESENTADO POR", value: safe.organizerName },
  ];

  let stubY = 1076;
  for (const row of stubRows) {
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = BRAND_PALETTE.muted;
    ctx.font = `600 15px ${FONT_STACK_MONO}`;
    ctx.fillText(row.label, 128, stubY, 560);
    renderedTexts.push(row.label);

    ctx.fillStyle = BRAND_PALETTE.chalkBone;
    ctx.font = row.mono ? `700 26px ${FONT_STACK_MONO}` : `600 26px ${FONT_STACK_SANS}`;
    const lines = wrapCanvasText(ctx, row.value, 560, 1);
    const valLine = lines[0] ?? row.value;
    ctx.fillText(valLine, 128, stubY + 26, 560);
    renderedTexts.push(valLine);

    stubY += 86;
  }

  // Emblema decorativo derecho (SIN QR privado)
  const emblemX = 724;
  const emblemY = 1076;
  const emblemW = 228;
  const emblemH = 258;
  ctx.fillStyle = BRAND_PALETTE.surfaceLow;
  drawRoundedRectPath(ctx, emblemX, emblemY, emblemW, emblemH, 26);
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.borderHairline;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  drawDecorativeAccessMatrix(
    ctx,
    emblemX + 36,
    emblemY + 24,
    156,
    `story:${safe.eventSlug}:${safe.maskedOrderCode}`,
  );

  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillStyle = BRAND_PALETTE.signalGreen;
  ctx.font = `700 15px ${FONT_STACK_MONO}`;
  ctx.fillText("QR PROTEGIDO", emblemX + emblemW / 2, emblemY + 196, emblemW - 16);
  renderedTexts.push("QR PROTEGIDO");

  ctx.fillStyle = BRAND_PALETTE.muted;
  ctx.font = `500 12px ${FONT_STACK_MONO}`;
  ctx.fillText("ACCESO EN PUERTA", emblemX + emblemW / 2, emblemY + 220, emblemW - 16);
  renderedTexts.push("ACCESO EN PUERTA");

  // 6. Lockup oficial `eventos.now` + URL pública ARRIBA de la zona segura inferior (1920 - 320 = 1600px)
  const brandLockupHeight = 48;
  const lockupWidth = 579.73 * (brandLockupHeight / 80);
  drawBrandHorizontalLockup(
    ctx,
    (STORY_SHARE_WIDTH - lockupWidth) / 2,
    1442,
    brandLockupHeight,
  );
  renderedTexts.push("eventos.now");

  // Píldora URL pública centrada en y = 1516..1568 (margen libre hasta y = 1600)
  ctx.font = `500 20px ${FONT_STACK_MONO}`;
  const urlLines = wrapCanvasText(ctx, safe.shareUrlDisplay, 820, 1);
  const urlLine = urlLines[0] ?? safe.shareUrlDisplay;
  renderedTexts.push(urlLine);
  const urlPillW = Math.min(860, ctx.measureText(urlLine).width + 64);
  const urlPillX = (STORY_SHARE_WIDTH - urlPillW) / 2;

  ctx.fillStyle = BRAND_PALETTE.surfaceLow;
  drawRoundedRectPath(ctx, urlPillX, 1516, urlPillW, 52, 26);
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.borderHairline;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.fillStyle = BRAND_PALETTE.secondary;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(urlLine, STORY_SHARE_WIDTH / 2, 1543, urlPillW - 36);

  const blob = await exportCanvasToPngBlob(canvas);
  const renderMs = Math.round((performance.now() - startedAt) * 100) / 100;

  return {
    format: "story",
    width: STORY_SHARE_WIDTH,
    height: STORY_SHARE_HEIGHT,
    blob,
    mimeType: "image/png",
    filename: sanitizeShareFilename("story", safe.eventSlug),
    renderMs,
    renderedTexts,
  };
}
