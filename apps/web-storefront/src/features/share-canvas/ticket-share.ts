/**
 * F1-008 — Generador Client-Side `ticketShare` PNG `1080×1080` sobre HTML5 Canvas 2D (< 600ms).
 * Estética oficial `eventos.now` v2.2.0 (`El Timbre` OLED + Signal Green `#00C853` racionado).
 *
 * SEGURIDAD: Jamás renderiza `qrPayload`, `qrNonce` ni firma `Ed25519` del boleto.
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

export const TICKET_SHARE_WIDTH = 1080;
export const TICKET_SHARE_HEIGHT = 1080;

export async function generateTicketSharePng(
  input: ShareTicketInput,
  options: CanvasRenderOptions = {},
): Promise<GeneratedShareImage> {
  const startedAt = performance.now();
  const safe = extractSafeShareMetadata(input);
  const renderedTexts: string[] = [];

  const { canvas, ctx } = createCanvasTarget(
    TICKET_SHARE_WIDTH,
    TICKET_SHARE_HEIGHT,
    options.canvas,
  );

  // 1. Fondo OLED puro (#000000) + brillo ambiental editorial estrictamente <= 24%
  ctx.fillStyle = BRAND_PALETTE.oledBlack;
  ctx.fillRect(0, 0, TICKET_SHARE_WIDTH, TICKET_SHARE_HEIGHT);

  const glow = ctx.createRadialGradient(220, 170, 20, 220, 170, 620);
  glow.addColorStop(0, hexToRgba(safe.accentColor, 0.18));
  glow.addColorStop(0.55, hexToRgba(safe.accentColor, 0.06));
  glow.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, TICKET_SHARE_WIDTH, TICKET_SHARE_HEIGHT);

  // Marco arquitectónico exterior sutil
  drawRoundedRectPath(ctx, 28, 28, 1024, 1024, 40);
  ctx.strokeStyle = BRAND_PALETTE.borderSubtle;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // 2. Cabecera: Lockup oficial eventos.now + píldora de estado
  drawBrandHorizontalLockup(ctx, 76, 72, 46);
  renderedTexts.push("eventos.now");

  const statusPillLabel = safe.status === "valid" ? "PASE CONFIRMADO" : "ENTRADA COMPARTIBLE";
  renderedTexts.push(statusPillLabel);
  ctx.font = `700 16px ${FONT_STACK_MONO}`;
  const pillTextWidth = ctx.measureText(statusPillLabel).width;
  const pillW = Math.min(310, pillTextWidth + 58);
  const pillX = 1004 - pillW;
  const pillY = 74;

  ctx.fillStyle = BRAND_PALETTE.surfaceLow;
  drawRoundedRectPath(ctx, pillX, pillY, pillW, 42, 21);
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.signalGreenBorder;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Punto vivo Signal Green (#00C853, rx = 22%)
  ctx.fillStyle = BRAND_PALETTE.signalGreen;
  drawRoundedRectPath(ctx, pillX + 18, pillY + 16, 10, 10, 2.2);
  ctx.fill();

  ctx.fillStyle = BRAND_PALETTE.chalkBone;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(statusPillLabel, pillX + 38, pillY + 22, pillW - 50);

  // 3. Tarjeta central estilo Talón "El Timbre" (#0D0D10 + muescas semicirculares)
  const cardX = 76;
  const cardY = 160;
  const cardW = 928;
  const cardH = 766;
  const notchY = 594;

  drawTicketStubPath(ctx, cardX, cardY, cardW, cardH, 36, notchY, 26);
  ctx.fillStyle = BRAND_PALETTE.cardBg;
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.borderHairline;
  ctx.lineWidth = 2;
  ctx.stroke();

  // Insignia de fecha (DateBadge OLED)
  const badgeX = 128;
  const badgeY = 216;
  ctx.fillStyle = BRAND_PALETTE.surface;
  drawRoundedRectPath(ctx, badgeX, badgeY, 114, 130, 22);
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.borderHairline;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = BRAND_PALETTE.signalGreen;
  ctx.font = `700 20px ${FONT_STACK_MONO}`;
  ctx.fillText(safe.month, badgeX + 57, badgeY + 38, 96);
  renderedTexts.push(safe.month);

  ctx.fillStyle = BRAND_PALETTE.white;
  ctx.font = `700 48px ${FONT_STACK_DISPLAY}`;
  ctx.fillText(safe.day, badgeX + 57, badgeY + 86, 96);
  renderedTexts.push(safe.day);

  // Tier label en Signal Green + Título del evento
  const textStartX = 272;
  const titleMaxW = 682;

  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = BRAND_PALETTE.signalGreen;
  ctx.font = `700 20px ${FONT_STACK_SANS}`;
  const tierLines = wrapCanvasText(ctx, safe.tierLabel.toUpperCase(), titleMaxW, 1);
  const tierLine = tierLines[0] ?? safe.tierLabel.toUpperCase();
  ctx.fillText(tierLine, textStartX, 220, titleMaxW);
  renderedTexts.push(tierLine);

  ctx.fillStyle = BRAND_PALETTE.white;
  ctx.font = `700 44px ${FONT_STACK_DISPLAY}`;
  const titleLines = wrapCanvasText(ctx, safe.eventTitle, titleMaxW, 3);
  let titleCursorY = 262;
  for (const line of titleLines) {
    ctx.fillText(line, textStartX, titleCursorY, titleMaxW);
    renderedTexts.push(line);
    titleCursorY += 56;
  }

  // Recinto y organizador en bloque medio superior
  const metaTopY = Math.max(titleCursorY + 18, 434);
  ctx.fillStyle = BRAND_PALETTE.secondary;
  ctx.font = `500 24px ${FONT_STACK_SANS}`;
  const venueLines = wrapCanvasText(ctx, safe.venue, 620, 1);
  const venueLine = venueLines[0] ?? safe.venue;
  ctx.fillText(venueLine, 128, metaTopY, 620);
  renderedTexts.push(venueLine);

  const presenterText = `Presentado por ${safe.organizerName}`;
  ctx.fillStyle = BRAND_PALETTE.muted;
  ctx.font = `500 20px ${FONT_STACK_SANS}`;
  const orgLines = wrapCanvasText(ctx, presenterText, 620, 1);
  const orgLine = orgLines[0] ?? presenterText;
  ctx.fillText(orgLine, 128, metaTopY + 40, 620);
  renderedTexts.push(orgLine);

  // Sello oficial diagonal si el pase tiene estado especial (MESA VIP, CORTESÍA, ESCANEADO, etc.)
  drawStatusStamp(ctx, safe.status, safe.stampSublabel, 846, 486, renderedTexts);

  // 4. Línea perforada entre las muescas semicirculares
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(cardX + 36, notchY);
  ctx.lineTo(cardX + cardW - 36, notchY);
  ctx.strokeStyle = BRAND_PALETTE.borderStrong;
  ctx.lineWidth = 2;
  ctx.setLineDash([10, 10]);
  ctx.stroke();
  ctx.restore();

  // 5. Talón inferior: metadatos públicos + emblema visual decorativo (SIN QR privado)
  const stubFields: ReadonlyArray<{ readonly label: string; readonly value: string; readonly col: 0 | 1; readonly row: 0 | 1 }> = [
    { label: "FECHA Y HORA", value: safe.dateLabel, col: 0, row: 0 },
    { label: "ACCESO / ZONA", value: safe.seatLabel, col: 1, row: 0 },
    { label: "ORDEN VERIFICADA", value: safe.maskedOrderCode, col: 0, row: 1 },
    { label: "CIUDAD", value: safe.city, col: 1, row: 1 },
  ];

  for (const field of stubFields) {
    const fx = field.col === 0 ? 128 : 426;
    const fy = field.row === 0 ? 644 : 764;
    const fieldW = 276;

    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = BRAND_PALETTE.muted;
    ctx.font = `600 14px ${FONT_STACK_MONO}`;
    ctx.fillText(field.label, fx, fy, fieldW);
    renderedTexts.push(field.label);

    ctx.fillStyle = BRAND_PALETTE.chalkBone;
    ctx.font =
      field.label === "ORDEN VERIFICADA"
        ? `700 22px ${FONT_STACK_MONO}`
        : `600 22px ${FONT_STACK_SANS}`;
    const valueLines = wrapCanvasText(ctx, field.value, fieldW, 2);
    let vy = fy + 26;
    for (const vLine of valueLines) {
      ctx.fillText(vLine, fx, vy, fieldW);
      renderedTexts.push(vLine);
      vy += 30;
    }
  }

  // Caja derecha: emblema geométrico decorativo + aviso QR protegido (cero clonación)
  const emblemBoxX = 736;
  const emblemBoxY = 638;
  const emblemBoxW = 216;
  const emblemBoxH = 242;
  ctx.fillStyle = BRAND_PALETTE.surfaceLow;
  drawRoundedRectPath(ctx, emblemBoxX, emblemBoxY, emblemBoxW, emblemBoxH, 24);
  ctx.fill();
  ctx.strokeStyle = BRAND_PALETTE.borderHairline;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  drawDecorativeAccessMatrix(
    ctx,
    emblemBoxX + 34,
    emblemBoxY + 22,
    148,
    `${safe.eventSlug}:${safe.maskedOrderCode}`,
  );

  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillStyle = BRAND_PALETTE.signalGreen;
  ctx.font = `700 14px ${FONT_STACK_MONO}`;
  ctx.fillText("QR PROTEGIDO", emblemBoxX + emblemBoxW / 2, emblemBoxY + 186, emblemBoxW - 16);
  renderedTexts.push("QR PROTEGIDO");

  ctx.fillStyle = BRAND_PALETTE.muted;
  ctx.font = `500 12px ${FONT_STACK_MONO}`;
  ctx.fillText("SOLO EN BILLETERA", emblemBoxX + emblemBoxW / 2, emblemBoxY + 208, emblemBoxW - 16);
  renderedTexts.push("SOLO EN BILLETERA");

  // 6. Pie de página oficial
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = BRAND_PALETTE.secondary;
  ctx.font = `500 20px ${FONT_STACK_MONO}`;
  const urlLines = wrapCanvasText(ctx, safe.shareUrlDisplay, 620, 1);
  const urlLine = urlLines[0] ?? safe.shareUrlDisplay;
  ctx.fillText(urlLine, 76, 982, 620);
  renderedTexts.push(urlLine);

  ctx.textAlign = "right";
  ctx.fillStyle = BRAND_PALETTE.muted;
  ctx.font = `500 18px ${FONT_STACK_SANS}`;
  ctx.fillText("Vendes hoy, cobras hoy.", 1004, 982, 300);
  renderedTexts.push("Vendes hoy, cobras hoy.");

  const blob = await exportCanvasToPngBlob(canvas);
  const renderMs = Math.round((performance.now() - startedAt) * 100) / 100;

  return {
    format: "ticket",
    width: TICKET_SHARE_WIDTH,
    height: TICKET_SHARE_HEIGHT,
    blob,
    mimeType: "image/png",
    filename: sanitizeShareFilename("ticket", safe.eventSlug),
    renderMs,
    renderedTexts,
  };
}
