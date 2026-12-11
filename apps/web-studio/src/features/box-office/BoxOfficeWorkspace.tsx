/**
 * F3-002 (🟡 Tier Amarillo) — Taquilla Presencial (Box Office) en Promoter Studio (`/box-office`, 0ms).
 * - `data-motion="studio"` (`0ms`): `ripple={false}`, `motion="none"`, cero animaciones decorativas (`remove-animations`).
 * - Brand v2.2.0 (`DESIGN.md`): OLED / Alabastro, CTA primario monocromo invertido,
 *   Signal Green (`<= 5%`) reservado para turno abierto, firma Ed25519 verificada y cuadre exacto.
 * - Modern Web Guidance: formularios nombrados con `aria-labelledby`, validación diferida (`blur`/`submit`)
 *   con foco al primer campo inválido, pistas arriba del campo, radio group visible para 2 métodos de pago,
 *   región scrollable enfocable por teclado en tabla/recibo y región `aria-live="polite"` única.
 * - `break-ui` (`?data=worst`): `min-w-0`, `dir="auto"`, `[overflow-wrap:anywhere]`, `ev-tabular` (`CLS = 0.00`)
 *   y `0px` overflow horizontal en desktop `1280px` y mobile `390px`.
 */

import {
  Banner,
  Button,
  Chip,
  ChoiceGroup,
  DataTable,
  Dialog,
  EmptyState,
  HoldConfirmButton,
  Input,
  Select,
  Stepper,
  Surface,
  type ChoiceOption,
  type DataTableColumn,
  type SelectOption,
} from "@eventos/ui";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { generateUuidV7 } from "@eventos/ticketing-domain/ids";
import {
  ZERO_CENTS,
  addCents,
  cents,
  formatMxnCents,
  subCents,
  toSafeNumber,
  type Cents,
} from "@eventos/ticketing-domain/money";
import {
  importEd25519PublicKey,
  verifyTicketQr,
  type EventSigningKeyPair,
} from "@eventos/ticketing-domain/qr-crypto";
import {
  apiCloseBoxOfficeShift,
  apiIssueBoxOfficeOrder,
  apiVoidBoxOfficeOrder,
} from "../studio/studio-api";
import { formatStudioDateTime, useStudioWorkspace } from "../studio/studio-data";
import { buildEscPosThermalReceipt } from "./escpos-receipt";
import {
  buildShiftReconciliationReport,
  closeBoxOfficeShift,
  createBoxOfficeSigningKeyPair,
  createInitialBoxOfficeCatalog,
  createWorstCaseBoxOfficeCatalog,
  formatCentsToEditablePesos,
  formatSignedMxnCents,
  formatTicketQuantityLabel,
  generateTapToPayTerminalRef,
  issueBoxOfficeOrder,
  openBoxOfficeShift,
  parsePesosToCents,
  voidBoxOfficeOrder,
  type BoxOfficeCartLineInput,
  type BoxOfficeEventCatalogItem,
  type BoxOfficeOrder,
  type BoxOfficePaymentMethod,
  type BoxOfficeShift,
  type BoxOfficeTerminalProvider,
  type ShiftReconciliationReport,
} from "./box-office-engine";

interface FeedbackState {
  readonly tone: "info" | "success" | "warning" | "danger";
  readonly title: string;
  readonly description: string;
}

const DEFAULT_OPENING_FLOAT_CENTS = cents(200_000); // $2,000.00 MXN
const WORST_OPENING_FLOAT_CENTS = cents(98_765_432); // $987,654.32 MXN
const INITIAL_SHIFT_ID = "019b04a2-8c1e-7a21-b410-9f4a2026b001";
const INITIAL_AUDIT_ID = "019b04a2-8c1e-7a21-b410-9f4a2026b002";
const INITIAL_OPENED_AT_ISO = "2026-12-10T18:00:00.000Z";

const PAYMENT_METHOD_OPTIONS: readonly ChoiceOption<BoxOfficePaymentMethod>[] = [
  { value: "cash", label: "Efectivo MXN", badge: "Cambio exacto" },
  { value: "tap_to_pay", label: "Tap-to-Pay NFC", badge: "Stripe / MP" },
];

const TERMINAL_PROVIDER_OPTIONS: readonly SelectOption[] = [
  { value: "stripe_tap_to_pay", label: "Stripe Tap-to-Pay (NFC)" },
  { value: "mercadopago_point", label: "Mercado Pago Point (Terminal)" },
];

const TIER_KIND_LABELS: Readonly<Record<"general" | "seated" | "table", string>> = {
  general: "General",
  seated: "Asiento",
  table: "Mesa VIP",
};

function createSeedShift(
  eventItem: BoxOfficeEventCatalogItem,
  openingFloatCents: Cents,
  registerLabel: string,
  operatorName: string,
): BoxOfficeShift {
  return openBoxOfficeShift({
    shiftId: INITIAL_SHIFT_ID,
    initialAuditId: INITIAL_AUDIT_ID,
    organizationName: eventItem.organizationName,
    eventId: eventItem.eventId,
    eventTitle: eventItem.title,
    venueName: eventItem.venueName,
    operatorName,
    registerLabel,
    openingFloatCents,
    keyVersion: 1,
    publicKeySpkiB64Url: "",
    openedAtIso: INITIAL_OPENED_AT_ISO,
  });
}

function nextClientIdempotencyKey(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return `bo-${globalThis.crypto.randomUUID()}`;
  }
  return `bo-local-${Date.now()}`;
}

export function BoxOfficeWorkspace() {
  const { workspace, syncMode, syncError } = useStudioWorkspace();
  const [catalog, setCatalog] = useState<readonly BoxOfficeEventCatalogItem[]>(() =>
    createInitialBoxOfficeCatalog(),
  );
  const initialEvent = catalog[0]!;

  const [selectedEventId, setSelectedEventId] = useState<string>(initialEvent.eventId);
  const [shift, setShift] = useState<BoxOfficeShift>(() =>
    createSeedShift(
      initialEvent,
      DEFAULT_OPENING_FLOAT_CENTS,
      "Taquilla Principal · Caja 1",
      "Carla Domínguez (Taquilla)",
    ),
  );
  const apiShiftInitializedRef = useRef<boolean>(false);

  // Cantidades seleccionadas por tierId
  const [quantitiesByTier, setQuantitiesByTier] = useState<Readonly<Record<string, number>>>({});
  const [buyerName, setBuyerName] = useState<string>("");
  const [paymentMethod, setPaymentMethod] = useState<BoxOfficePaymentMethod>("cash");
  const [cashTenderedRaw, setCashTenderedRaw] = useState<string>("");
  const [terminalProvider, setTerminalProvider] =
    useState<BoxOfficeTerminalProvider>("stripe_tap_to_pay");
  const [terminalRef, setTerminalRef] = useState<string>("");
  const [cardLast4, setCardLast4] = useState<string>("");

  // Validación diferida del formulario de venta (Modern Web Guidance)
  const [saleTouched, setSaleTouched] = useState<{
    readonly cash: boolean;
    readonly terminalRef: boolean;
    readonly cardLast4: boolean;
  }>({ cash: false, terminalRef: false, cardLast4: false });
  const [saleSubmitted, setSaleSubmitted] = useState<boolean>(false);
  const [isIssuing, setIsIssuing] = useState<boolean>(false);

  // Clave de idempotencia del borrador actual: estable ante doble clic, rota tras emitir o cambiar carrito
  const draftIdempotencyKeyRef = useRef<string>("bo-draft-initial-0001");

  // Llave Ed25519 WebCrypto real de sesión (inicializada en cliente)
  const signingKeyPairPromiseRef = useRef<Promise<EventSigningKeyPair> | null>(null);
  const [keyReadyVersion, setKeyReadyVersion] = useState<number>(0);

  // Recibo seleccionado en panel derecho
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);

  // Panel de Corte de Turno / Reconciliación
  const [countedCashRaw, setCountedCashRaw] = useState<string>("");
  const [countedCashTouched, setCountedCashTouched] = useState<boolean>(false);
  const [cutSubmitted, setCutSubmitted] = useState<boolean>(false);
  const [pendingCloseCountedCents, setPendingCloseCountedCents] = useState<Cents | null>(null);
  const [saleFormResetKey, setSaleFormResetKey] = useState<number>(0);
  const [reconciliationPreview, setReconciliationPreview] =
    useState<ShiftReconciliationReport | null>(null);

  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>("");

  const saleFormRef = useRef<HTMLFormElement | null>(null);
  const cashInputRef = useRef<HTMLInputElement | null>(null);
  const terminalRefInputRef = useRef<HTMLInputElement | null>(null);
  const cardLast4InputRef = useRef<HTMLInputElement | null>(null);
  const countedCashInputRef = useRef<HTMLInputElement | null>(null);

  const ensureSigningKeyPair = (): Promise<EventSigningKeyPair> => {
    if (!signingKeyPairPromiseRef.current) {
      signingKeyPairPromiseRef.current = createBoxOfficeSigningKeyPair().then((pair) => {
        setShift((prev) =>
          prev.publicKeySpkiB64Url.length === 0
            ? { ...prev, publicKeySpkiB64Url: pair.publicKeySpkiB64Url }
            : prev,
        );
        setKeyReadyVersion((v) => v + 1);
        return pair;
      });
    }
    return signingKeyPairPromiseRef.current;
  };

  // Hidratación cliente: soporte `?data=worst` (break-ui), shift UUIDv7 único por sesión API (HIGH-2) y llave local solo en preview
  useEffect(() => {
    draftIdempotencyKeyRef.current = nextClientIdempotencyKey();
    if (syncMode === "preview") {
      void ensureSigningKeyPair();
    } else if (syncMode === "api" && !apiShiftInitializedRef.current) {
      apiShiftInitializedRef.current = true;
      const freshShiftId = generateUuidV7();
      const firstOrgEvent = workspace.events[0];
      setShift((prev) => ({
        ...prev,
        shiftId: freshShiftId,
        organizationName: workspace.organization.displayName,
        operatorName: workspace.organization.actorLabel,
        ...(firstOrgEvent
          ? {
              eventId: firstOrgEvent.id,
              eventTitle: firstOrgEvent.title,
              venueName: firstOrgEvent.venueName,
            }
          : {}),
      }));
    } else if (syncMode === "error") {
      setFeedback({
        tone: "danger",
        title: "No se pudo sincronizar la taquilla con el servidor",
        description:
          syncError ?? "Verifica tu sesión y permisos antes de emitir o cerrar turnos de caja.",
      });
    }

    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("data") === "worst") {
      const worstCatalog = createWorstCaseBoxOfficeCatalog();
      const worstEvent = worstCatalog[0]!;
      setCatalog(worstCatalog);
      setSelectedEventId(worstEvent.eventId);
      setShift(
        createSeedShift(
          worstEvent,
          WORST_OPENING_FLOAT_CENTS,
          "Taquilla Puerta B-14 · Acceso Internacional Norte",
          "Aleksandra Wiśniewska-Kowalczyk (Supervisora)",
        ),
      );
      setBuyerName("Đặng Thị Ngọc Hân / نور الهدى عبد الرحمن");
      setQuantitiesByTier({ [worstEvent.tiers[0]!.tierId]: 1 });
    }
  }, [syncMode]);

  // Sincronizar catálogo de eventos autoritativo cuando hay sesión Studio activa
  useEffect(() => {
    if (syncMode !== "api" || workspace.events.length === 0) return;
    const mapped: BoxOfficeEventCatalogItem[] = workspace.events.map((ev) => ({
      eventId: ev.id,
      organizationName: workspace.organization.displayName,
      title: ev.title,
      venueName: ev.venueName,
      startsAtIso: ev.startsAt,
      tiers: ev.tiers.map((t) => ({
        tierId: t.id,
        name: t.name,
        kind: t.kind === "table" ? "table" : t.kind === "seated" ? "seated" : "general",
        unitPriceCents: cents(t.priceCents),
        availableCount: Math.max(0, t.capacity - t.soldCount - t.courtesiesCount),
      })),
    }));
    setCatalog(mapped);
    if (!mapped.some((m) => m.eventId === selectedEventId) && mapped[0]) {
      setSelectedEventId(mapped[0].eventId);
    }
  }, [selectedEventId, syncMode, workspace.events, workspace.organization.displayName]);

  const activeEvent = useMemo(
    () => catalog.find((item) => item.eventId === selectedEventId) ?? catalog[0]!,
    [catalog, selectedEventId],
  );

  const eventOptions: readonly SelectOption[] = useMemo(
    () =>
      catalog.map((ev) => ({
        value: ev.eventId,
        label: `${ev.title} (${formatStudioDateTime(ev.startsAtIso)})`,
      })),
    [catalog],
  );

  const cartLines: readonly BoxOfficeCartLineInput[] = useMemo(() => {
    const lines: BoxOfficeCartLineInput[] = [];
    for (const tier of activeEvent.tiers) {
      const qty = quantitiesByTier[tier.tierId] ?? 0;
      if (qty > 0) {
        lines.push({
          tierId: tier.tierId,
          tierName: tier.name,
          unitPriceCents: tier.unitPriceCents,
          quantity: qty,
        });
      }
    }
    return lines;
  }, [activeEvent.tiers, quantitiesByTier]);

  const totalTicketsInCart = useMemo(
    () => cartLines.reduce((acc, line) => acc + line.quantity, 0),
    [cartLines],
  );

  const cartTotalCents = useMemo(() => {
    let total = ZERO_CENTS;
    for (const line of cartLines) {
      total = addCents(total, (line.unitPriceCents * BigInt(line.quantity)) as Cents);
    }
    return total;
  }, [cartLines]);

  const parsedCashTenderedCents = useMemo(
    () => parsePesosToCents(cashTenderedRaw),
    [cashTenderedRaw],
  );

  const cashValidationError = useMemo((): string | undefined => {
    if (paymentMethod !== "cash") return undefined;
    if (!saleSubmitted && !saleTouched.cash) return undefined;
    if (cashTenderedRaw.trim().length === 0) {
      return "Ingresa el monto recibido en efectivo (MXN).";
    }
    if (parsedCashTenderedCents === null) {
      return "Formato inválido. Usa pesos con hasta 2 decimales (ej. 2000 o 1950.50).";
    }
    if (cartTotalCents > 0n && parsedCashTenderedCents < cartTotalCents) {
      const missing = subCents(cartTotalCents, parsedCashTenderedCents);
      return `Efectivo insuficiente: faltan ${formatMxnCents(missing)} para cubrir el total.`;
    }
    return undefined;
  }, [cartTotalCents, cashTenderedRaw, parsedCashTenderedCents, paymentMethod, saleSubmitted, saleTouched.cash]);

  const terminalRefError = useMemo((): string | undefined => {
    if (paymentMethod !== "tap_to_pay") return undefined;
    if (!saleSubmitted && !saleTouched.terminalRef) return undefined;
    const clean = terminalRef.trim();
    if (clean.length < 4 || clean.length > 64) {
      return "Ingresa o simula una referencia de terminal NFC (4 a 64 caracteres).";
    }
    return undefined;
  }, [paymentMethod, saleSubmitted, saleTouched.terminalRef, terminalRef]);

  const cardLast4Error = useMemo((): string | undefined => {
    if (paymentMethod !== "tap_to_pay") return undefined;
    if (!saleSubmitted && !saleTouched.cardLast4) return undefined;
    if (!/^\d{4}$/.test(cardLast4.trim())) {
      return "Ingresa exactamente 4 dígitos numéricos de la tarjeta o wallet NFC.";
    }
    return undefined;
  }, [cardLast4, paymentMethod, saleSubmitted, saleTouched.cardLast4]);

  // Resumen en tiempo real del turno (efectivo esperado, Tap-to-Pay neto, boletos)
  const liveShiftSnapshot = useMemo(
    () => buildShiftReconciliationReport(shift, shift.openingFloatCents, INITIAL_OPENED_AT_ISO),
    [shift],
  );

  const parsedCountedCashCents = useMemo(
    () => parsePesosToCents(countedCashRaw),
    [countedCashRaw],
  );

  const countedCashError = useMemo((): string | undefined => {
    if (!cutSubmitted && !countedCashTouched) return undefined;
    if (countedCashRaw.trim().length === 0) {
      return "Ingresa el efectivo físico contado en el cajón (incluye el fondo inicial).";
    }
    if (parsedCountedCashCents === null) {
      return "Formato inválido. Usa pesos MXN positivos con hasta 2 decimales (ej. 3900 o 3900.00).";
    }
    return undefined;
  }, [countedCashRaw, countedCashTouched, cutSubmitted, parsedCountedCashCents]);

  const selectedOrder: BoxOfficeOrder | null = useMemo(() => {
    if (selectedOrderId) {
      const match = shift.orders.find((ord) => ord.orderId === selectedOrderId);
      if (match) return match;
    }
    return shift.orders[0] ?? null;
  }, [selectedOrderId, shift.orders]);

  const activeReconciliation = shift.lastReconciliation ?? reconciliationPreview;

  const rotateDraftIdempotencyKey = () => {
    draftIdempotencyKeyRef.current = nextClientIdempotencyKey();
  };

  const handleEventChange = (nextEventId: string) => {
    setSelectedEventId(nextEventId);
    setQuantitiesByTier({});
    setSaleSubmitted(false);
    rotateDraftIdempotencyKey();
  };

  const handleTierQtyChange = (tierId: string, nextQty: number) => {
    setQuantitiesByTier((prev) => ({ ...prev, [tierId]: nextQty }));
    rotateDraftIdempotencyKey();
  };

  const handleQuickCashPreset = (preset: "exact" | "add_500" | "add_1000" | "add_2000") => {
    if (preset === "exact") {
      setCashTenderedRaw(formatCentsToEditablePesos(cartTotalCents));
      return;
    }
    const base = parsedCashTenderedCents ?? ZERO_CENTS;
    const delta =
      preset === "add_500"
        ? cents(50_000)
        : preset === "add_1000"
          ? cents(100_000)
          : cents(200_000);
    setCashTenderedRaw(formatCentsToEditablePesos(addCents(base, delta)));
  };

  const handleSimulateNfcTap = () => {
    const ref = generateTapToPayTerminalRef(terminalProvider);
    setTerminalRef(ref);
    setCardLast4("4242");
    setSaleTouched((prev) => ({ ...prev, terminalRef: true, cardLast4: true }));
    setLiveAnnouncement(`Cobro NFC aprobado en terminal ${ref}, terminación 4242.`);
  };

  const handleIssueOrder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isIssuing) return;
    setSaleSubmitted(true);

    if (shift.status !== "open") {
      const msg = "El turno está cerrado. Abre un nuevo turno para emitir boletos.";
      setFeedback({ tone: "warning", title: "Turno cerrado", description: msg });
      return;
    }

    if (cartLines.length === 0) {
      const msg = "Selecciona al menos 1 boleto con los controles Stepper antes de cobrar.";
      setFeedback({ tone: "danger", title: "Carrito vacío", description: msg });
      return;
    }

    if (paymentMethod === "cash") {
      if (parsedCashTenderedCents === null || parsedCashTenderedCents < cartTotalCents) {
        cashInputRef.current?.focus();
        const msg =
          parsedCashTenderedCents === null
            ? "Ingresa un monto válido en pesos MXN para el efectivo recibido."
            : `Efectivo insuficiente: faltan ${formatMxnCents(subCents(cartTotalCents, parsedCashTenderedCents))}.`;
        setFeedback({ tone: "danger", title: "Revisa el efectivo recibido", description: msg });
        return;
      }
    } else {
      if (terminalRef.trim().length < 4) {
        terminalRefInputRef.current?.focus();
        setLiveAnnouncement("Ingresa o simula la referencia de terminal Tap-to-Pay NFC.");
        return;
      }
      if (!/^\d{4}$/.test(cardLast4.trim())) {
        cardLast4InputRef.current?.focus();
        setLiveAnnouncement("Ingresa los últimos 4 dígitos de la tarjeta NFC.");
        return;
      }
    }

    setIsIssuing(true);
    try {
      if (syncMode === "loading" || syncMode === "error") {
        setFeedback({
          tone: "danger",
          title: "Taquilla pendiente de sincronización con servidor",
          description:
            syncError ??
            "Espera a que se verifique tu sesión o recarga antes de emitir boletos en taquilla.",
        });
        return;
      }
      if (syncMode === "api") {
        const apiRes = await apiIssueBoxOfficeOrder(
          workspace.organization.id,
          draftIdempotencyKeyRef.current,
          {
            eventId: activeEvent.eventId,
            shiftId: shift.shiftId,
            openingFloatCents: toSafeNumber(shift.openingFloatCents),
            registerLabel: shift.registerLabel,
            buyerDisplayName: buyerName.trim() || "Asistente Taquilla",
            paymentMethod,
            ...(paymentMethod === "cash"
              ? { cashTenderedCents: toSafeNumber(parsedCashTenderedCents ?? ZERO_CENTS) }
              : {
                  terminalProvider,
                  terminalRef: terminalRef.trim(),
                  cardLast4: cardLast4.trim(),
                }),
            items: cartLines.map((line) => ({ tierId: line.tierId, quantity: line.quantity })),
          },
        );
        if (!apiRes.ok) {
          setFeedback({
            tone: "danger",
            title: "No se pudo emitir la orden en servidor",
            description: apiRes.message,
          });
          return;
        }
        const srv = apiRes.data;
        const verifyStart = performance.now();
        const serverPubKey = await importEd25519PublicKey(srv.publicKeySpkiB64Url);
        for (const t of srv.tickets) {
          const check = await verifyTicketQr({
            payload: t.qrPayload,
            expectedEventId: srv.eventId,
            publicKeysByVersion: new Map([[t.keyVersion, serverPubKey]]),
          });
          if (!check.ok) {
            setFeedback({
              tone: "danger",
              title: "Error de verificación criptográfica",
              description: "La firma Ed25519 recibida no superó la validación local.",
            });
            return;
          }
        }
        const verifyDurationMs = Math.max(0.1, performance.now() - verifyStart);
        const mappedItems = srv.items.map((item) => ({
          tierId: item.tierId,
          tierName: item.tierName,
          quantity: item.quantity,
          unitPriceCents: cents(item.unitPriceCents),
          lineSubtotalCents: cents(item.lineSubtotalCents),
        }));
        const escposReceipt = buildEscPosThermalReceipt({
          organizationName: workspace.organization.displayName,
          eventTitle: srv.eventTitle,
          venueName: activeEvent.venueName,
          registerLabel: shift.registerLabel,
          operatorName: shift.operatorName,
          orderCode: srv.orderCode,
          buyerDisplayName: srv.buyerDisplayName,
          issuedAtIso: srv.issuedAtIso,
          paymentMethod: srv.payment.method,
          totalCents: cents(srv.payment.totalCents),
          cashTenderedCents: cents(srv.payment.cashTenderedCents),
          changeDueCents: cents(srv.payment.changeDueCents),
          terminalRef: srv.payment.terminalRef,
          cardLast4: srv.payment.cardLast4,
          items: mappedItems,
          tickets: srv.tickets.map((t) => ({
            ticketId: t.ticketId,
            tierName: t.tierName,
            seatOrUnitLabel: t.seatOrUnitLabel,
            qrPayload: t.qrPayload,
            qrNonce: t.qrNonce,
          })),
        });
        const newOrder: BoxOfficeOrder = {
          orderId: srv.orderId,
          orderCode: srv.orderCode,
          idempotencyKey: draftIdempotencyKeyRef.current,
          requestFingerprint: srv.auditLogId,
          shiftId: srv.shiftId,
          eventId: srv.eventId,
          eventTitle: srv.eventTitle,
          buyerDisplayName: srv.buyerDisplayName,
          status: srv.status,
          payment: {
            method: srv.payment.method,
            totalCents: cents(srv.payment.totalCents),
            cashTenderedCents: cents(srv.payment.cashTenderedCents),
            changeDueCents: cents(srv.payment.changeDueCents),
            terminalProvider: srv.payment.terminalProvider,
            terminalRef: srv.payment.terminalRef,
            cardLast4: srv.payment.cardLast4,
          },
          items: mappedItems,
          tickets: srv.tickets.map((t) => ({
            ticketId: t.ticketId,
            eventId: t.eventId,
            tierId: t.tierId,
            tierName: t.tierName,
            seatOrUnitLabel: t.seatOrUnitLabel,
            holderName: t.holderName,
            qrPayload: t.qrPayload,
            qrNonce: t.qrNonce,
            eventShortId: t.eventShortId,
            keyVersion: t.keyVersion,
            status: t.status,
            verifiedOfflineMs: verifyDurationMs / Math.max(1, srv.tickets.length),
          })),
          verifiedAtIssuance: true,
          verificationDurationMs: verifyDurationMs,
          escposReceipt,
          issuedAtIso: srv.issuedAtIso,
          voidedAtIso: srv.voidedAtIso,
          voidReason: srv.voidReason,
        };
        setShift((prev) => ({
          ...prev,
          keyVersion: srv.keyVersion,
          publicKeySpkiB64Url: srv.publicKeySpkiB64Url,
          orders: [newOrder, ...prev.orders.filter((o) => o.orderId !== newOrder.orderId)],
          auditLogs: [
            {
              id: srv.auditLogId,
              action: "box_office.order_issued",
              entityId: srv.orderId,
              summary: `Emisión autoritativa servidor ${srv.orderCode} (${formatTicketQuantityLabel(srv.tickets.length)})`,
              occurredAtIso: srv.issuedAtIso,
            },
            ...prev.auditLogs,
          ],
        }));
        setSelectedOrderId(newOrder.orderId);
        setQuantitiesByTier({});
        setCashTenderedRaw("");
        setTerminalRef("");
        setCardLast4("");
        setSaleTouched({ cash: false, terminalRef: false, cardLast4: false });
        setSaleSubmitted(false);
        saleFormRef.current?.reset();
        setSaleFormResetKey((k) => k + 1);
        rotateDraftIdempotencyKey();

        setFeedback({
          tone: "success",
          title: "Boletos emitidos por servidor y sincronizados con puerta",
          description: `Orden ${newOrder.orderCode} (${formatTicketQuantityLabel(newOrder.tickets.length)}) firmada en servidor con Ed25519 y verificada en ${verifyDurationMs.toFixed(2)} ms.`,
        });
        return;
      }

      const keyPair = await ensureSigningKeyPair();
      const result = await issueBoxOfficeOrder(shift, {
        idempotencyKey: draftIdempotencyKeyRef.current,
        eventId: activeEvent.eventId,
        eventTitle: activeEvent.title,
        venueName: activeEvent.venueName,
        buyerDisplayName: buyerName,
        items: cartLines,
        paymentMethod,
        cashTenderedCents:
          paymentMethod === "cash" ? (parsedCashTenderedCents ?? ZERO_CENTS) : undefined,
        terminalProvider: paymentMethod === "tap_to_pay" ? terminalProvider : undefined,
        terminalRef: paymentMethod === "tap_to_pay" ? terminalRef : undefined,
        cardLast4: paymentMethod === "tap_to_pay" ? cardLast4 : undefined,
        signingKeyPair: keyPair,
      });

      if (!result.ok) {
        setFeedback({
          tone: "danger",
          title: "No se pudo emitir la orden en taquilla",
          description: result.message,
        });
        return;
      }

      setShift(result.shift);
      setSelectedOrderId(result.order.orderId);
      setQuantitiesByTier({});
      setCashTenderedRaw("");
      setTerminalRef("");
      setCardLast4("");
      setSaleTouched({ cash: false, terminalRef: false, cardLast4: false });
      setSaleSubmitted(false);
      saleFormRef.current?.reset();
      setSaleFormResetKey((k) => k + 1);
      rotateDraftIdempotencyKey();

      const changeNote =
        result.order.payment.method === "cash"
          ? ` Cambio exacto: ${formatMxnCents(result.order.payment.changeDueCents)}.`
          : ` Tap-to-Pay ref ${result.order.payment.terminalRef ?? "NFC"}.`;
      const summaryMsg = `Orden ${result.order.orderCode} emitida (${formatTicketQuantityLabel(result.order.tickets.length)}). Firma Ed25519 verificada en ${result.order.verificationDurationMs.toFixed(2)} ms.${changeNote} Recibo ESC/POS listo (${result.order.escposReceipt.byteLength} bytes).`;
      setFeedback({
        tone: "success",
        title: "Boletos emitidos y verificados con Ed25519",
        description: summaryMsg,
      });
    } finally {
      setIsIssuing(false);
    }
  };

  const handleVoidOrder = async (order: BoxOfficeOrder) => {
    if (syncMode === "loading" || syncMode === "error") {
      setFeedback({
        tone: "danger",
        title: "Sincronización requerida para anular orden",
        description:
          syncError ?? "No se puede anular ni revocar un boleto QR sin conexión autoritativa.",
      });
      return;
    }
    if (syncMode === "api") {
      const apiRes = await apiVoidBoxOfficeOrder(
        workspace.organization.id,
        order.orderId,
        "Anulación solicitada en taquilla",
      );
      if (!apiRes.ok) {
        setFeedback({
          tone: "danger",
          title: "No se pudo anular la orden en servidor",
          description: apiRes.message,
        });
        return;
      }
    }
    const result = voidBoxOfficeOrder(shift, order.orderId, "Anulación solicitada en taquilla");
    if (!result.ok) {
      setFeedback({ tone: "danger", title: "No se pudo anular", description: result.message });
      return;
    }
    setShift(result.shift);
    const msg = `Orden ${order.orderCode} anulada (${formatMxnCents(order.payment.totalCents)}). ${result.revokedNonces.length} nonce(s) QR Ed25519 revocados de inmediato.`;
    setFeedback({
      tone: "warning",
      title: "Orden anulada y QR revocado",
      description: msg,
    });
  };

  const handleDownloadEscPos = (order: BoxOfficeOrder) => {
    if (typeof window === "undefined") return;
    const copy = new Uint8Array(order.escposReceipt.bytes);
    const blob = new Blob([copy], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `recibo-${order.orderCode}.bin`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setLiveAnnouncement(
      `Descargado archivo térmico ESC/POS recibo-${order.orderCode}.bin (${order.escposReceipt.byteLength} bytes).`,
    );
  };

  const handlePrintReceipt = (order: BoxOfficeOrder) => {
    if (typeof window !== "undefined" && typeof window.print === "function") {
      window.print();
    }
    setLiveAnnouncement(
      `Recibo térmico de la orden ${order.orderCode} enviado a cola de impresión.`,
    );
  };

  const executeShiftClose = async (countedCents: Cents) => {
    setPendingCloseCountedCents(null);
    if (syncMode === "loading" || syncMode === "error") {
      setFeedback({
        tone: "danger",
        title: "Sincronización requerida para cierre de turno",
        description:
          syncError ?? "No se puede cerrar el turno de caja sin respuesta autoritativa del servidor.",
      });
      return;
    }
    let authoritativeReport: ShiftReconciliationReport | null = null;
    if (syncMode === "api") {
      const apiRes = await apiCloseBoxOfficeShift(workspace.organization.id, {
        shiftId: shift.shiftId,
        eventId: activeEvent.eventId,
        openingFloatCents: toSafeNumber(shift.openingFloatCents),
        countedCashCents: toSafeNumber(countedCents),
        registerLabel: shift.registerLabel,
      });
      if (!apiRes.ok) {
        setFeedback({
          tone: "danger",
          title: "No se pudo cerrar el corte en servidor",
          description: apiRes.message,
        });
        return;
      }
      const r = apiRes.data.reconciliation;
      authoritativeReport = {
        shiftId: shift.shiftId,
        eventId: activeEvent.eventId,
        registerLabel: shift.registerLabel,
        operatorName: shift.operatorName,
        openingFloatCents: cents(r.openingFloatCents),
        cashGrossCents: cents(r.cashGrossCents),
        cashRefundsCents: cents(r.cashRefundsCents),
        cashNetCents: cents(r.cashNetCents),
        expectedCashInDrawerCents: cents(r.expectedCashInDrawerCents),
        tapToPayGrossCents: cents(r.tapToPayGrossCents),
        tapToPayRefundsCents: cents(r.tapToPayRefundsCents),
        tapToPayNetCents: cents(r.tapToPayNetCents),
        totalGrossSalesCents: cents(r.totalGrossSalesCents),
        totalRefundsCents: cents(r.totalRefundsCents),
        totalNetSalesCents: cents(r.totalNetSalesCents),
        ordersCount: r.ordersCount,
        activeOrdersCount: r.activeOrdersCount,
        voidedOrdersCount: r.voidedOrdersCount,
        ticketsIssuedCount: r.ticketsIssuedCount,
        ticketsRevokedCount: r.ticketsRevokedCount,
        ticketsActiveCount: r.ticketsActiveCount,
        countedCashCents: cents(r.countedCashCents),
        discrepancyCents: BigInt(r.discrepancyCents),
        discrepancyAbsCents: cents(r.discrepancyAbsCents),
        reconciliationStatus: r.reconciliationStatus,
        generatedAtIso: r.generatedAtIso,
      };
    }
    const closed = closeBoxOfficeShift(shift, countedCents);
    if (!closed.ok) {
      setFeedback({
        tone: "danger",
        title: "No se pudo cerrar el corte",
        description: closed.message,
      });
      return;
    }
    const finalReport = authoritativeReport ?? closed.report;
    setShift({
      ...closed.shift,
      lastReconciliation: finalReport,
    });
    setReconciliationPreview(finalReport);
    const statusText =
      finalReport.reconciliationStatus === "balanced"
        ? "Cuadrado $0.00 MXN"
        : finalReport.reconciliationStatus === "over"
          ? `Sobrante ${formatSignedMxnCents(finalReport.discrepancyCents)}`
          : `Faltante ${formatSignedMxnCents(finalReport.discrepancyCents)}`;
    const msg = `Corte de turno ejecutado: esperado ${formatMxnCents(finalReport.expectedCashInDrawerCents)}, contado ${formatMxnCents(finalReport.countedCashCents)}. Resultado: ${statusText}.`;
    setFeedback({
      tone: finalReport.reconciliationStatus === "balanced" ? "success" : "warning",
      title: `Corte de caja cerrado · ${statusText}`,
      description: msg,
    });
  };

  const handleRunShiftReconciliation = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCutSubmitted(true);

    if (parsedCountedCashCents === null) {
      countedCashInputRef.current?.focus();
      setLiveAnnouncement("Ingresa un conteo físico de efectivo válido en pesos MXN.");
      return;
    }

    if (shift.status === "open") {
      setPendingCloseCountedCents(parsedCountedCashCents);
      return;
    }

    const report = buildShiftReconciliationReport(shift, parsedCountedCashCents);
    setReconciliationPreview(report);
  };

  const handleReopenNewShift = () => {
    const nextShift = openBoxOfficeShift({
      organizationName: activeEvent.organizationName,
      eventId: activeEvent.eventId,
      eventTitle: activeEvent.title,
      venueName: activeEvent.venueName,
      operatorName: shift.operatorName,
      registerLabel: shift.registerLabel,
      openingFloatCents: shift.openingFloatCents,
      keyVersion: shift.keyVersion,
      publicKeySpkiB64Url: shift.publicKeySpkiB64Url,
    });
    setShift(nextShift);
    setSelectedOrderId(null);
    setReconciliationPreview(null);
    setCountedCashRaw("");
    setCountedCashTouched(false);
    setCutSubmitted(false);
    rotateDraftIdempotencyKey();
    setFeedback({
      tone: "info",
      title: "Nuevo turno de taquilla abierto",
      description: `Fondo inicial ${formatMxnCents(nextShift.openingFloatCents)} listo para operar en ${nextShift.registerLabel}.`,
    });
    setLiveAnnouncement("Nuevo turno de taquilla abierto.");
  };

  const orderColumns: readonly DataTableColumn<BoxOfficeOrder>[] = [
    {
      id: "order",
      header: "Orden / Titular",
      sortable: true,
      sortValue: (row) => row.orderCode,
      render: (row) => (
        <div className="min-w-0 max-w-[16rem] space-y-0.5">
          <p className="ev-tabular m-0 font-semibold text-[var(--ev-on-bg)]">{row.orderCode}</p>
          <p dir="auto" className="m-0 text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
            {row.buyerDisplayName}
          </p>
        </div>
      ),
    },
    {
      id: "method",
      header: "Método",
      render: (row) => (
        <div className="min-w-0 space-y-0.5">
          <Chip tone="neutral">
            {row.payment.method === "cash" ? "Efectivo" : `Tap-to-Pay •••• ${row.payment.cardLast4 ?? "NFC"}`}
          </Chip>
          {row.payment.method === "cash" ? (
            <p className="ev-tabular m-0 text-xs text-[var(--ev-muted)]">
              Cambio {formatMxnCents(row.payment.changeDueCents)}
            </p>
          ) : (
            <p className="ev-tabular m-0 text-xs text-[var(--ev-muted)]">
              {row.payment.terminalRef}
            </p>
          )}
        </div>
      ),
    },
    {
      id: "status",
      header: "Boletos / Ed25519",
      render: (row) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <Chip tone={row.status === "issued" ? "success" : "danger"}>
            {row.status === "issued" ? "Ed25519 verificado" : "Anulada · QR revocado"}
          </Chip>
          <span className="ev-tabular text-xs text-[var(--ev-muted)]">
            {formatTicketQuantityLabel(row.tickets.length)}
          </span>
        </div>
      ),
    },
    {
      id: "total",
      header: "Total MXN",
      align: "right",
      sortable: true,
      sortValue: (row) => Number(row.payment.totalCents),
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap font-semibold text-[var(--ev-on-bg)]">
          {formatMxnCents(row.payment.totalCents)}
        </span>
      ),
    },
    {
      id: "actions",
      header: "Acciones",
      align: "right",
      render: (row) => (
        <div className="flex flex-wrap justify-end gap-1.5">
          <Button
            type="button"
            variant="surface"
            size="sm"
            ripple={false}
            motion="none"
            onClick={() => setSelectedOrderId(row.orderId)}
            className="shrink-0 whitespace-nowrap"
          >
            Ver recibo
          </Button>
          {row.status === "issued" && shift.status === "open" ? (
            <Button
              type="button"
              variant="danger"
              size="sm"
              ripple={false}
              motion="none"
              data-testid={`bo-void-${row.orderCode}`}
              onClick={() => handleVoidOrder(row)}
              className="shrink-0 whitespace-nowrap"
            >
              Anular
            </Button>
          ) : null}
        </div>
      ),
    },
  ];

  const liveCashChangePreview:
    | { readonly state: "ready"; readonly changeCents: Cents }
    | { readonly state: "short"; readonly missingCents: Cents }
    | { readonly state: "idle" } = useMemo(() => {
    if (paymentMethod !== "cash" || cartTotalCents === 0n || parsedCashTenderedCents === null) {
      return { state: "idle" };
    }
    if (parsedCashTenderedCents >= cartTotalCents) {
      return { state: "ready", changeCents: subCents(parsedCashTenderedCents, cartTotalCents) };
    }
    return { state: "short", missingCents: subCents(cartTotalCents, parsedCashTenderedCents) };
  }, [cartTotalCents, parsedCashTenderedCents, paymentMethod]);

  return (
    <div className="min-w-0 space-y-6 pb-8">
      {/* Región viva accesible única para anuncios de taquilla, firma Ed25519 y corte */}
      <div className="ev-sr-only" role="status" aria-live="polite">
        {liveAnnouncement}
      </div>

      {/* Encabezado de Taquilla Presencial */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone="neutral">{shift.organizationName}</Chip>
            <Chip tone={shift.status === "open" ? "success" : "warning"}>
              {shift.status === "open" ? "Turno abierto" : "Turno cerrado"}
            </Chip>
            <Chip tone="neutral" mono>
              {shift.registerLabel}
            </Chip>
            <Chip tone={syncMode === "api" ? "success" : "warning"}>
              {syncMode === "api"
                ? "Firma oficial Ed25519 servidor"
                : "Modo demostración sin sesión"}
            </Chip>
          </div>

          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-3xl"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Taquilla Presencial (Box Office)
          </h1>

          <p className="m-0 max-w-3xl text-sm text-[var(--ev-secondary)]">
            Emisión instantánea en puerta con{" "}
            <strong className="font-semibold text-[var(--ev-on-bg)]">Efectivo MXN</strong> o{" "}
            <strong className="font-semibold text-[var(--ev-on-bg)]">Tap-to-Pay NFC</strong>, firma
            criptográfica{" "}
            <strong className="font-semibold text-[var(--ev-on-bg)]">Ed25519</strong> verificada al
            instante, impresión térmica{" "}
            <strong className="font-semibold text-[var(--ev-on-bg)]">ESC/POS</strong> y corte de
            caja exacto en centavos.
          </p>
        </div>
      </div>

      {feedback ? (
        <Banner
          tone={feedback.tone}
          title={feedback.title}
          description={feedback.description}
          onDismiss={() => setFeedback(null)}
        />
      ) : null}

      {/* KPIs del Turno Actual (tabular-nums) */}
      <section
        aria-label="Resumen financiero del turno de taquilla"
        className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
      >
        <Surface elevation="lowest" className="min-w-0 space-y-1.5 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Fondo inicial de caja</p>
          <p
            data-testid="bo-kpi-opening-float"
            className="ev-tabular m-0 text-xl font-bold tracking-tight text-[var(--ev-on-bg)]"
          >
            {formatMxnCents(liveShiftSnapshot.openingFloatCents)}
          </p>
          <p dir="auto" className="m-0 truncate text-xs text-[var(--ev-secondary)]">
            {shift.operatorName}
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1.5 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">
            Efectivo esperado en cajón
          </p>
          <p
            data-testid="bo-kpi-expected-cash"
            className="ev-tabular m-0 text-xl font-bold tracking-tight text-[var(--ev-on-bg)]"
          >
            {formatMxnCents(liveShiftSnapshot.expectedCashInDrawerCents)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            Ventas netas efectivo: {formatMxnCents(liveShiftSnapshot.cashNetCents)}
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1.5 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Tap-to-Pay NFC neto</p>
          <p
            data-testid="bo-kpi-tap-net"
            className="ev-tabular m-0 text-xl font-bold tracking-tight text-[var(--ev-on-bg)]"
          >
            {formatMxnCents(liveShiftSnapshot.tapToPayNetCents)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            Venta neta total: {formatMxnCents(liveShiftSnapshot.totalNetSalesCents)}
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1.5 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">
            Boletos Ed25519 en turno
          </p>
          <p
            data-testid="bo-kpi-tickets"
            className="ev-tabular m-0 whitespace-nowrap text-base font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-lg"
          >
            {liveShiftSnapshot.ticketsActiveCount} activos · {liveShiftSnapshot.ticketsRevokedCount}{" "}
            revocados
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            Llave pública v{shift.keyVersion} {keyReadyVersion > 0 ? "activa" : "preparando"}
          </p>
        </Surface>
      </section>

      {/* Flujo Principal: Cobro rápido + Recibo Térmico ESC/POS & Firma Ed25519 */}
      <div className="grid min-w-0 gap-6 lg:grid-cols-12">
        {/* Columna Izquierda: Venta rápida en puerta */}
        <section aria-labelledby="bo-sale-heading" className="min-w-0 lg:col-span-7">
          <Surface elevation="lowest" className="min-w-0 space-y-5 p-5">
            <div className="space-y-1">
              <h2 id="bo-sale-heading" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
                Venta rápida en puerta
              </h2>
              <p className="m-0 text-xs text-[var(--ev-muted)]">
                Selecciona evento y localidades, confirma cobro en efectivo o Tap-to-Pay y emite QR
                Ed25519 + recibo térmico ESC/POS al instante.
              </p>
            </div>

            <form
              ref={saleFormRef}
              aria-labelledby="bo-sale-heading"
              onSubmit={(ev) => {
                void handleIssueOrder(ev);
              }}
              noValidate
              className="space-y-5"
            >
              <Select
                id="bo-event-select"
                name="eventId"
                label="Evento activo en taquilla"
                value={activeEvent.eventId}
                onChange={(e) => handleEventChange(e.target.value)}
                options={eventOptions}
                disabled={shift.status !== "open"}
              />

              {/* Localidades con Stepper */}
              <fieldset className="m-0 min-w-0 space-y-3 border-0 p-0">
                <legend className="mb-2 text-xs font-semibold tracking-wide text-[var(--ev-muted)] uppercase">
                  Localidades disponibles ({activeEvent.venueName})
                </legend>

                <div className="space-y-2.5">
                  {activeEvent.tiers.map((tier) => {
                    const qty = quantitiesByTier[tier.tierId] ?? 0;
                    const maxAllowed = Math.min(20, tier.availableCount);
                    return (
                      <div
                        key={tier.tierId}
                        data-testid={`bo-tier-${tier.tierId}`}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3.5"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p
                              dir="auto"
                              className="m-0 font-semibold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]"
                            >
                              {tier.name}
                            </p>
                            <Chip tone="neutral">{TIER_KIND_LABELS[tier.kind]}</Chip>
                          </div>
                          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
                            <strong className="font-semibold text-[var(--ev-on-bg)]">
                              {formatMxnCents(tier.unitPriceCents)}
                            </strong>{" "}
                            · {tier.availableCount} disponibles
                          </p>
                        </div>

                        <div className="shrink-0">
                          <Stepper
                            label={tier.name}
                            value={qty}
                            onChange={(nextVal) => handleTierQtyChange(tier.tierId, nextVal)}
                            min={0}
                            max={maxAllowed}
                            disabled={shift.status !== "open"}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </fieldset>

              <Input
                id="bo-buyer-name"
                name="buyerName"
                label="Nombre del titular (opcional)"
                autoComplete="name"
                maxLength={120}
                value={buyerName}
                onChange={(e) => setBuyerName(e.target.value)}
                hint="Si se deja vacío se imprimirá como Cliente Taquilla (sanitizado ASCII para ESC/POS)."
                placeholder="Ej. Sofía Velasco"
                disabled={shift.status !== "open"}
              />

              {/* Método de cobro (2 opciones exclusivas -> radio pills visibles) */}
              <div className="space-y-2">
                <p className="m-0 text-xs font-semibold tracking-wide text-[var(--ev-muted)] uppercase">
                  Método de cobro
                </p>
                <ChoiceGroup
                  label="Método de cobro en taquilla"
                  tone="mono"
                  haptic={false}
                  options={
                    shift.status === "open"
                      ? PAYMENT_METHOD_OPTIONS
                      : PAYMENT_METHOD_OPTIONS.map((opt) => ({ ...opt, disabled: true }))
                  }
                  value={paymentMethod}
                  onChange={(nextMethod) => {
                    setPaymentMethod(nextMethod);
                    setSaleSubmitted(false);
                    rotateDraftIdempotencyKey();
                  }}
                />
              </div>

              {paymentMethod === "cash" ? (
                <div className="space-y-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[var(--ev-muted)]">
                      Atajos rápidos de efectivo
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        type="button"
                        variant="surface"
                        size="sm"
                        ripple={false}
                        motion="none"
                        data-testid="bo-cash-exact"
                        disabled={shift.status !== "open" || cartTotalCents === 0n}
                        onClick={() => handleQuickCashPreset("exact")}
                      >
                        Exacto
                      </Button>
                      <Button
                        type="button"
                        variant="surface"
                        size="sm"
                        ripple={false}
                        motion="none"
                        disabled={shift.status !== "open"}
                        onClick={() => handleQuickCashPreset("add_500")}
                      >
                        +$500
                      </Button>
                      <Button
                        type="button"
                        variant="surface"
                        size="sm"
                        ripple={false}
                        motion="none"
                        disabled={shift.status !== "open"}
                        onClick={() => handleQuickCashPreset("add_1000")}
                      >
                        +$1,000
                      </Button>
                      <Button
                        type="button"
                        variant="surface"
                        size="sm"
                        ripple={false}
                        motion="none"
                        disabled={shift.status !== "open"}
                        onClick={() => handleQuickCashPreset("add_2000")}
                      >
                        +$2,000
                      </Button>
                    </div>
                  </div>

                  <Input
                    key={`bo-cash-${saleFormResetKey}`}
                    ref={cashInputRef}
                    id="bo-cash-tendered"
                    name="cashTendered"
                    label="Efectivo recibido (MXN)"
                    type="text"
                    inputMode="decimal"
                    mono
                    required={cartLines.length > 0}
                    value={cashTenderedRaw}
                    onChange={(e) => setCashTenderedRaw(e.target.value)}
                    onBlur={() => setSaleTouched((prev) => ({ ...prev, cash: true }))}
                    hint="Pesos MXN exactos (ej. 2000 o 1950.50). Debe cubrir el total para calcular cambio."
                    error={cashValidationError}
                    placeholder="2000.00"
                    disabled={shift.status !== "open"}
                  />

                  <dl
                    data-testid="bo-change-summary"
                    className="m-0 grid grid-cols-2 gap-3 border-t border-[var(--ev-outline-variant)] pt-3"
                  >
                    <div className="min-w-0">
                      <dt className="text-xs text-[var(--ev-muted)]">Total a cobrar</dt>
                      <dd
                        data-testid="bo-order-total"
                        className="ev-tabular m-0 mt-0.5 text-base font-bold text-[var(--ev-on-bg)]"
                      >
                        {formatMxnCents(cartTotalCents)}
                      </dd>
                    </div>
                    <div className="min-w-0 text-right">
                      <dt className="text-xs text-[var(--ev-muted)]">Cambio a entregar</dt>
                      <dd
                        data-testid="bo-change-due"
                        className="ev-tabular m-0 mt-0.5 text-base font-bold text-[var(--ev-on-bg)]"
                      >
                        {liveCashChangePreview.state === "ready"
                          ? formatMxnCents(liveCashChangePreview.changeCents)
                          : liveCashChangePreview.state === "short"
                            ? `Faltan ${formatMxnCents(liveCashChangePreview.missingCents)}`
                            : "$0.00 MXN"}
                      </dd>
                    </div>
                  </dl>
                </div>
              ) : (
                <div className="space-y-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[var(--ev-muted)]">
                      Terminal Tap-to-Pay / NFC
                    </span>
                    <Button
                      type="button"
                      variant="surface"
                      size="sm"
                      ripple={false}
                      motion="none"
                      data-testid="bo-simulate-nfc"
                      disabled={shift.status !== "open"}
                      onClick={handleSimulateNfcTap}
                    >
                      Simular cobro NFC
                    </Button>
                  </div>

                  <Select
                    id="bo-terminal-provider"
                    name="terminalProvider"
                    label="Pasarela de terminal"
                    value={terminalProvider}
                    onChange={(e) =>
                      setTerminalProvider(e.target.value as BoxOfficeTerminalProvider)
                    }
                    options={TERMINAL_PROVIDER_OPTIONS}
                    disabled={shift.status !== "open"}
                  />

                  <div className="grid gap-3 sm:grid-cols-3">
                    <Input
                      key={`bo-term-${saleFormResetKey}`}
                      ref={terminalRefInputRef}
                      id="bo-terminal-ref"
                      name="terminalRef"
                      label="Referencia terminal NFC"
                      mono
                      required={cartLines.length > 0}
                      maxLength={64}
                      value={terminalRef}
                      onChange={(e) => setTerminalRef(e.target.value)}
                      onBlur={() => setSaleTouched((prev) => ({ ...prev, terminalRef: true }))}
                      hint="Código de autorización NFC."
                      error={terminalRefError}
                      placeholder="TTP-STR-9A4K2M"
                      disabled={shift.status !== "open"}
                      className="sm:col-span-2"
                    />
                    <Input
                      key={`bo-last4-${saleFormResetKey}`}
                      ref={cardLast4InputRef}
                      id="bo-card-last4"
                      name="cardLast4"
                      label="Últimos 4 dígitos"
                      type="text"
                      inputMode="numeric"
                      mono
                      required={cartLines.length > 0}
                      maxLength={4}
                      value={cardLast4}
                      onChange={(e) => setCardLast4(e.target.value)}
                      onBlur={() => setSaleTouched((prev) => ({ ...prev, cardLast4: true }))}
                      hint="4 dígitos"
                      error={cardLast4Error}
                      placeholder="4242"
                      disabled={shift.status !== "open"}
                    />
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-4">
                <div className="min-w-0 space-y-0.5">
                  <p className="ev-tabular m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                    {formatTicketQuantityLabel(totalTicketsInCart)} · {formatMxnCents(cartTotalCents)}
                  </p>
                  <p className="m-0 text-xs text-[var(--ev-muted)]">
                    Firma criptográfica Ed25519 + recibo térmico ESC/POS
                  </p>
                </div>

                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  ripple={false}
                  motion="none"
                  data-testid="bo-issue-submit"
                  disabled={isIssuing || shift.status !== "open" || cartLines.length === 0}
                >
                  {isIssuing ? "Firmando Ed25519…" : "Emitir boleto(s) QR Ed25519"}
                </Button>
              </div>
            </form>
          </Surface>
        </section>

        {/* Columna Derecha: Boleto Ed25519 Verificado + Recibo Térmico ESC/POS */}
        <section aria-labelledby="bo-receipt-heading" className="min-w-0 lg:col-span-5">
          {selectedOrder ? (
            <Surface
              elevation="lowest"
              stub
              data-testid="bo-issued-order-panel"
              className="min-w-0 space-y-4 p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <h2
                    id="bo-receipt-heading"
                    className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]"
                  >
                    Orden {selectedOrder.orderCode}
                  </h2>
                  <p dir="auto" className="m-0 text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                    {selectedOrder.buyerDisplayName} · {selectedOrder.eventTitle}
                  </p>
                </div>

                <span data-testid="bo-ed25519-badge" className="shrink-0">
                  <Chip tone={selectedOrder.status === "issued" ? "success" : "danger"}>
                    {selectedOrder.status === "issued"
                      ? "Firma Ed25519 verificada"
                      : "QR Ed25519 revocado"}
                  </Chip>
                </span>
              </div>

              <dl className="m-0 grid grid-cols-2 gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3 text-xs">
                <div className="min-w-0">
                  <dt className="text-[var(--ev-muted)]">Cobro total</dt>
                  <dd className="ev-tabular m-0 mt-0.5 font-semibold text-[var(--ev-on-bg)]">
                    {formatMxnCents(selectedOrder.payment.totalCents)}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-[var(--ev-muted)]">Verificación offline</dt>
                  <dd className="ev-tabular m-0 mt-0.5 font-semibold text-[var(--ev-on-bg)]">
                    {selectedOrder.verificationDurationMs.toFixed(2)} ms · v{shift.keyVersion}
                  </dd>
                </div>
                {selectedOrder.payment.method === "cash" ? (
                  <>
                    <div className="min-w-0">
                      <dt className="text-[var(--ev-muted)]">Efectivo recibido</dt>
                      <dd className="ev-tabular m-0 mt-0.5 font-medium text-[var(--ev-on-bg)]">
                        {formatMxnCents(selectedOrder.payment.cashTenderedCents)}
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-[var(--ev-muted)]">Cambio entregado</dt>
                      <dd
                        data-testid="bo-issued-change"
                        className="ev-tabular m-0 mt-0.5 font-semibold text-[var(--ev-on-bg)]"
                      >
                        {formatMxnCents(selectedOrder.payment.changeDueCents)}
                      </dd>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="min-w-0">
                      <dt className="text-[var(--ev-muted)]">Referencia NFC</dt>
                      <dd className="ev-tabular m-0 mt-0.5 font-medium text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
                        {selectedOrder.payment.terminalRef}
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-[var(--ev-muted)]">Tarjeta</dt>
                      <dd className="ev-tabular m-0 mt-0.5 font-medium text-[var(--ev-on-bg)]">
                        •••• {selectedOrder.payment.cardLast4}
                      </dd>
                    </div>
                  </>
                )}
              </dl>

              {/* Lista de boletos QR Ed25519 emitidos */}
              <div className="space-y-2">
                <h3 className="m-0 text-xs font-semibold tracking-wide text-[var(--ev-muted)] uppercase">
                  Boletos emitidos ({selectedOrder.tickets.length})
                </h3>
                <ul className="m-0 list-none space-y-2 p-0">
                  {selectedOrder.tickets.map((ticket) => (
                    <li
                      key={ticket.ticketId}
                      className="min-w-0 space-y-1 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span
                          dir="auto"
                          className="min-w-0 font-semibold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]"
                        >
                          {ticket.seatOrUnitLabel}
                        </span>
                        <Chip tone={ticket.status === "valid" ? "success" : "danger"} mono>
                          {ticket.status === "valid" ? `Nonce ${ticket.qrNonce}` : "REVOCADO"}
                        </Chip>
                      </div>
                      <p
                        title={ticket.qrPayload}
                        className="ev-tabular m-0 truncate font-mono text-[0.7rem] text-[var(--ev-muted)]"
                      >
                        {ticket.qrPayload}
                      </p>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Recibo Térmico ESC/POS */}
              <div
                data-testid="bo-escpos-panel"
                className="min-w-0 space-y-2.5 border-t border-[var(--ev-outline-variant)] pt-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="m-0 text-xs font-semibold tracking-wide text-[var(--ev-muted)] uppercase">
                    Recibo Térmico ESC/POS
                  </h3>
                  <span
                    data-testid="bo-escpos-bytes"
                    className="ev-tabular font-mono text-xs text-[var(--ev-secondary)]"
                  >
                    {selectedOrder.escposReceipt.byteLength} bytes ·{" "}
                    {selectedOrder.escposReceipt.paperWidthCols} cols · GS ( k QR
                  </span>
                </div>

                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Vista previa de recibo térmico ESC/POS"
                  className="max-h-64 max-w-full overflow-auto rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3"
                >
                  <pre
                    data-testid="bo-escpos-preview"
                    className="m-0 font-mono text-xs leading-relaxed whitespace-pre text-[var(--ev-on-bg)]"
                  >
                    {selectedOrder.escposReceipt.previewText}
                  </pre>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    ripple={false}
                    motion="none"
                    data-testid="bo-download-escpos"
                    onClick={() => handleDownloadEscPos(selectedOrder)}
                  >
                    Descargar ESC/POS .bin
                  </Button>
                  <Button
                    type="button"
                    variant="surface"
                    size="sm"
                    ripple={false}
                    motion="none"
                    data-testid="bo-print-receipt"
                    onClick={() => handlePrintReceipt(selectedOrder)}
                  >
                    Imprimir
                  </Button>
                </div>
              </div>
            </Surface>
          ) : (
            <Surface elevation="lowest" className="min-w-0 p-5">
              <h2
                id="bo-receipt-heading"
                className="mb-3 m-0 text-lg font-semibold text-[var(--ev-on-bg)]"
              >
                Emisión Ed25519 y Recibo ESC/POS
              </h2>
              <EmptyState
                variant="surface"
                title="Listo para emitir en taquilla"
                description="Selecciona localidades, confirma efectivo o Tap-to-Pay y emite boletos con firma criptográfica Ed25519 verificada en <3ms y buffer ESC/POS descargable."
              />
            </Surface>
          )}
        </section>
      </div>

      {/* Panel de Corte de Turno / Reconciliación */}
      <section
        aria-labelledby="bo-reconciliation-heading"
        data-testid="bo-reconciliation-section"
        className="min-w-0"
      >
        <Surface elevation="lowest" className="min-w-0 space-y-5 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <h2
                id="bo-reconciliation-heading"
                className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]"
              >
                Corte de Turno / Reconciliación de Caja
              </h2>
              <p className="m-0 text-xs text-[var(--ev-muted)]">
                Aritmética entera exacta en centavos: Efectivo esperado = Fondo inicial + Ventas
                efectivo − Anulaciones efectivo.
              </p>
            </div>

            {shift.status === "closed" ? (
              <Button
                type="button"
                variant="surface"
                size="sm"
                ripple={false}
                motion="none"
                data-testid="bo-reopen-shift"
                onClick={handleReopenNewShift}
              >
                Abrir nuevo turno
              </Button>
            ) : null}
          </div>

          <dl className="m-0 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3">
              <dt className="text-xs text-[var(--ev-muted)]">Fondo inicial</dt>
              <dd className="ev-tabular m-0 mt-1 text-base font-semibold text-[var(--ev-on-bg)]">
                {formatMxnCents(liveShiftSnapshot.openingFloatCents)}
              </dd>
            </div>

            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3">
              <dt className="text-xs text-[var(--ev-muted)]">Efectivo bruto / anul.</dt>
              <dd className="ev-tabular m-0 mt-1 text-base font-semibold text-[var(--ev-on-bg)]">
                {formatMxnCents(liveShiftSnapshot.cashGrossCents)}
              </dd>
              <dd className="ev-tabular m-0 mt-0.5 text-xs text-[var(--ev-muted)]">
                Anul.: -{formatMxnCents(liveShiftSnapshot.cashRefundsCents)}
              </dd>
            </div>

            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-strong)] bg-[var(--ev-surface)] p-3">
              <dt className="text-xs font-medium text-[var(--ev-secondary)]">
                Efectivo esperado en cajón
              </dt>
              <dd
                data-testid="bo-expected-drawer-cash"
                className="ev-tabular m-0 mt-1 text-lg font-bold text-[var(--ev-on-bg)]"
              >
                {formatMxnCents(liveShiftSnapshot.expectedCashInDrawerCents)}
              </dd>
            </div>

            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3">
              <dt className="text-xs text-[var(--ev-muted)]">Tap-to-Pay neto</dt>
              <dd className="ev-tabular m-0 mt-1 text-base font-semibold text-[var(--ev-on-bg)]">
                {formatMxnCents(liveShiftSnapshot.tapToPayNetCents)}
              </dd>
            </div>

            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3">
              <dt className="text-xs text-[var(--ev-muted)]">Venta neta total</dt>
              <dd className="ev-tabular m-0 mt-1 text-base font-semibold text-[var(--ev-on-bg)]">
                {formatMxnCents(liveShiftSnapshot.totalNetSalesCents)}
              </dd>
            </div>
          </dl>

          <form
            aria-labelledby="bo-reconciliation-heading"
            onSubmit={handleRunShiftReconciliation}
            noValidate
            className="grid min-w-0 items-end gap-3 sm:grid-cols-12"
          >
            <div className="min-w-0 sm:col-span-6">
              <Input
                ref={countedCashInputRef}
                id="bo-counted-cash"
                name="countedCash"
                label="Conteo físico de efectivo en cajón (MXN)"
                type="text"
                inputMode="decimal"
                mono
                required
                value={countedCashRaw}
                onChange={(e) => setCountedCashRaw(e.target.value)}
                onBlur={() => setCountedCashTouched(true)}
                hint="Suma billetes y monedas actuales del cajón (incluyendo el fondo inicial)."
                error={countedCashError}
                placeholder={formatCentsToEditablePesos(
                  liveShiftSnapshot.expectedCashInDrawerCents,
                )}
              />
            </div>

            <div className="flex flex-wrap gap-2 sm:col-span-6">
              <Button
                type="button"
                variant="surface"
                ripple={false}
                motion="none"
                data-testid="bo-fill-expected-cash"
                onClick={() =>
                  setCountedCashRaw(
                    formatCentsToEditablePesos(liveShiftSnapshot.expectedCashInDrawerCents),
                  )
                }
              >
                Igualar al esperado
              </Button>
              <Button
                type="submit"
                variant="primary"
                ripple={false}
                motion="none"
                data-testid="bo-run-reconciliation"
              >
                {shift.status === "open" ? "Ejecutar corte de turno" : "Recalcular arqueo"}
              </Button>
            </div>
          </form>

          {activeReconciliation ? (
            <div
              data-testid="bo-reconciliation-result"
              className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-4"
            >
              <div className="min-w-0 space-y-1">
                <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">
                  Resultado del arqueo de caja
                </p>
                <p className="ev-tabular m-0 text-sm text-[var(--ev-on-bg)]">
                  Esperado:{" "}
                  <strong>{formatMxnCents(activeReconciliation.expectedCashInDrawerCents)}</strong> ·
                  Contado: <strong>{formatMxnCents(activeReconciliation.countedCashCents)}</strong> ·
                  Órdenes: <strong>{activeReconciliation.ordersCount}</strong> (
                  {activeReconciliation.ticketsIssuedCount} emitidos /{" "}
                  {activeReconciliation.ticketsRevokedCount} revocados)
                </p>
              </div>

              <span data-testid="bo-reconciliation-status" className="shrink-0">
                {activeReconciliation.reconciliationStatus === "balanced" ? (
                  <Chip tone="success" mono>
                    Cuadrado $0.00 MXN
                  </Chip>
                ) : activeReconciliation.reconciliationStatus === "over" ? (
                  <Chip tone="warning" mono>
                    Sobrante {formatSignedMxnCents(activeReconciliation.discrepancyCents)}
                  </Chip>
                ) : (
                  <Chip tone="danger" mono>
                    Faltante {formatSignedMxnCents(activeReconciliation.discrepancyCents)}
                  </Chip>
                )}
              </span>
            </div>
          ) : null}
        </Surface>
      </section>

      {/* Diálogo destructivo con HoldConfirmButton para confirmar corte irreversible de turno */}
      <Dialog
        open={pendingCloseCountedCents !== null}
        onClose={() => setPendingCloseCountedCents(null)}
        variant="danger"
        animation="instant-kbd"
        title="Confirmar corte y cierre de turno"
        description="Cerrar el turno bloquea nuevas ventas en esta caja hasta abrir un nuevo turno."
        footer={
          <>
            <Button
              type="button"
              variant="surface"
              size="sm"
              ripple={false}
              motion="none"
              onClick={() => setPendingCloseCountedCents(null)}
            >
              Cancelar
            </Button>
            {pendingCloseCountedCents !== null ? (
              <div data-testid="bo-confirm-shift-close" className="inline-flex">
                <HoldConfirmButton
                  label="Mantén para cerrar turno"
                  ariaLabel="Mantén presionado para cerrar turno de taquilla"
                  confirmedLabel="Turno cerrado"
                  holdMs={750}
                  onConfirm={() => {
                    void executeShiftClose(pendingCloseCountedCents);
                  }}
                  className="whitespace-nowrap px-4 py-2 text-xs"
                />
              </div>
            ) : null}
          </>
        }
      >
        {pendingCloseCountedCents !== null ? (
          <dl className="m-0 grid grid-cols-2 gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3.5 text-sm">
            <div className="min-w-0">
              <dt className="text-xs text-[var(--ev-muted)]">Efectivo esperado</dt>
              <dd className="ev-tabular m-0 mt-0.5 font-semibold text-[var(--ev-on-bg)]">
                {formatMxnCents(liveShiftSnapshot.expectedCashInDrawerCents)}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-[var(--ev-muted)]">Conteo físico capturado</dt>
              <dd className="ev-tabular m-0 mt-0.5 font-semibold text-[var(--ev-on-bg)]">
                {formatMxnCents(pendingCloseCountedCents)}
              </dd>
            </div>
          </dl>
        ) : null}
      </Dialog>

      {/* Tabla de órdenes emitidas en el turno */}
      <section aria-labelledby="bo-orders-heading" className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="bo-orders-heading" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
            Órdenes del turno ({shift.orders.length})
          </h2>
        </div>

        <DataTable
          caption="Órdenes emitidas en el turno actual de taquilla presencial con estado de firma Ed25519"
          rows={shift.orders}
          columns={orderColumns}
          getRowId={(row) => row.orderId}
          emptyTitle="Sin ventas registradas en este turno"
          emptyDescription="Cada venta en efectivo o Tap-to-Pay aparecerá aquí con su recibo térmico ESC/POS y opción de anulación."
        />
      </section>

      {/* Bitácora inmutable de auditoría de taquilla */}
      <section
        aria-labelledby="bo-audit-heading"
        data-testid="bo-audit-logs"
        className="min-w-0 space-y-3"
      >
        <h2 id="bo-audit-heading" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
          Bitácora de auditoría de caja
        </h2>
        <Surface elevation="lowest" className="min-w-0 divide-y divide-[var(--ev-outline-variant)] p-0">
          {shift.auditLogs.map((entry) => (
            <div
              key={entry.id}
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <span className="font-mono font-semibold text-[var(--ev-on-bg)]">
                  {entry.action}
                </span>
                <p className="m-0 text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                  {entry.summary}
                </p>
              </div>
              <span className="ev-tabular shrink-0 text-[var(--ev-muted)]">
                {formatStudioDateTime(entry.occurredAtIso)}
              </span>
            </div>
          ))}
        </Surface>
      </section>
    </div>
  );
}
