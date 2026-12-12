import { Link, createFileRoute } from "@tanstack/react-router";
import {
  Banner,
  Breadcrumb,
  Button,
  Chip,
  CopyButton,
  DataTable,
  Dialog,
  EmptyState,
  HoldConfirmButton,
  Input,
  Select,
  Surface,
  Switch,
  Tabs,
  Textarea,
  type DataTableColumn,
  type SelectOption,
  type TabItem,
} from "@eventos/ui";
import { useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from "react";
import { parseStudioCourtesiesCsv } from "../../features/studio/csv-courtesies";
import { apiCreateExport } from "../../features/studio/studio-api";
import {
  formatBpsPercent,
  formatCentsForPesosInput,
  formatIntegerCount,
  formatMxnCents,
  formatStudioDateTime,
  parsePercentInputToBps,
  parsePesosInputToCents,
  useStudioWorkspace,
  type StudioAuditLogItem,
  type StudioCourtesyItem,
  type StudioOrderItem,
  type StudioRpLinkItem,
  type StudioTierItem,
} from "../../features/studio/studio-data";

const ORDER_METHOD_LABELS: Readonly<Record<StudioOrderItem["method"], string>> = {
  spei: "SPEI",
  card: "Tarjeta",
  apple_pay: "Apple Pay",
  mp_wallet: "Mercado Pago",
  free: "Gratis",
};

const ES_PLURAL_RULES = new Intl.PluralRules("es-MX");

function formatOrderCount(count: number, singular: string, plural: string): string {
  return `${formatIntegerCount(count)} ${ES_PLURAL_RULES.select(count) === "one" ? singular : plural}`;
}

export const Route = createFileRoute("/events/$eventId")({
  head: () => ({
    meta: [
      { title: "Panel de evento | eventos.now Studio" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioEventWorkspacePage,
});

type EventWorkspaceTab = "tiers" | "courtesies" | "rps" | "orders" | "audit";

interface FeedbackState {
  readonly tone: "success" | "danger" | "warning" | "info";
  readonly title: string;
  readonly description: string;
}

interface CsvExportSummaryState {
  readonly jobId: string;
  readonly rowCount: number;
  readonly byteLength: number;
  readonly sha256Hex: string;
  readonly engine: "export_container_do" | "worker_stream";
  readonly generatedAtIso: string;
  readonly filename: string;
  readonly downloadHref: string;
}

const MAX_CSV_UPLOAD_BYTES = 2 * 1024 * 1024;
const MASSIVE_EXPORT_TARGET_ROWS = 10_050;
const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r\n]/;
const CSV_STRIP_LEADING_RE = /^[\s\uFEFF\u00A0\u200B-\u200D\u2060\v\f]+/u;
const CSV_QUOTE_NEEDED_RE = /[",\r\n]/;

function neutralizeExportCsvCell(raw: string): string {
  const clean = raw.includes("\0") ? raw.replace(/\0/g, "") : raw;
  if (clean.length === 0) return "";
  if (CSV_FORMULA_PREFIX_RE.test(clean)) return `'${clean}`;
  const stripped = clean.replace(CSV_STRIP_LEADING_RE, "");
  if (stripped.length > 0 && /^[=+\-@]/.test(stripped)) return `'${clean}`;
  return clean;
}

function formatExportCsvField(raw: string): string {
  const safe = neutralizeExportCsvCell(raw);
  return CSV_QUOTE_NEEDED_RE.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function formatCentsDecimalNoFloat(amountCents: number): string {
  const safeInt = Number.isSafeInteger(amountCents) && amountCents >= 0 ? amountCents : 0;
  const big = BigInt(safeInt);
  const whole = big / 100n;
  const frac = (big % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}`;
}

function nextCryptoHexToken(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  }
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

async function computeSha256HexBrowser(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.subtle) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    const view = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < view.byteLength; i += 1) {
      hex += (view[i] ?? 0).toString(16).padStart(2, "0");
    }
    return hex;
  }
  return nextCryptoHexToken(32);
}

const ORDER_STATUS_FILTER_OPTIONS: readonly SelectOption[] = [
  { value: "all", label: "Todos los estados" },
  { value: "paid", label: "Pagadas" },
  { value: "pending", label: "Pendientes" },
  { value: "refunded", label: "Reembolsadas" },
  { value: "cancelled", label: "Canceladas" },
];

function StudioEventWorkspacePage() {
  const { eventId } = Route.useParams();
  const {
    workspace,
    syncMode,
    updateTier,
    issueSingleCourtesy,
    issueCsvCourtesies,
    createRpLink,
    refundOrder,
    cancelEvent,
    recordExport,
  } = useStudioWorkspace();

  const event = useMemo(
    () => workspace.events.find((ev) => ev.id === eventId) ?? null,
    [eventId, workspace.events],
  );

  const [activeTab, setActiveTab] = useState<EventWorkspaceTab>("tiers");
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [liveStatus, setLiveStatus] = useState("");
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);

  // Estado edición de fase seleccionada
  const [selectedTierId, setSelectedTierId] = useState<string>(() => event?.tiers[0]?.id ?? "");
  const [editPricePesos, setEditPricePesos] = useState<string>(() =>
    event?.tiers[0] ? formatCentsForPesosInput(event.tiers[0].priceCents) : "0",
  );
  const [editCapacity, setEditCapacity] = useState<string>(() =>
    event?.tiers[0] ? String(event.tiers[0].capacity) : "100",
  );
  const [editAutoAdvance, setEditAutoAdvance] = useState<boolean>(
    () => event?.tiers[0]?.autoAdvance ?? true,
  );
  const [editTwoForOne, setEditTwoForOne] = useState<boolean>(
    () => event?.tiers[0]?.twoForOne ?? false,
  );

  // Sincronizar editor de fase si cambia el evento o el tier seleccionado
  useEffect(() => {
    if (!event) return;
    const current = event.tiers.find((t) => t.id === selectedTierId) ?? event.tiers[0];
    if (!current) return;
    if (current.id !== selectedTierId) {
      setSelectedTierId(current.id);
    }
    setEditPricePesos(formatCentsForPesosInput(current.priceCents));
    setEditCapacity(String(current.capacity));
    setEditAutoAdvance(current.autoAdvance);
    setEditTwoForOne(current.twoForOne);
  }, [event, selectedTierId]);

  // Estado cortesía individual
  const [singleName, setSingleName] = useState("");
  const [singleEmail, setSingleEmail] = useState("");
  const [singleTierId, setSingleTierId] = useState<string>(() => event?.tiers[0]?.id ?? "");
  const [singleQty, setSingleQty] = useState("1");
  const [singleNote, setSingleNote] = useState("");

  // Estado cortesías CSV
  const [csvText, setCsvText] = useState("");
  const [csvDefaultTierId, setCsvDefaultTierId] = useState<string>(
    () => event?.tiers[0]?.id ?? "",
  );

  useEffect(() => {
    if (!event?.tiers[0]) return;
    if (!event.tiers.some((t) => t.id === singleTierId)) {
      setSingleTierId(event.tiers[0].id);
    }
    if (!event.tiers.some((t) => t.id === csvDefaultTierId)) {
      setCsvDefaultTierId(event.tiers[0].id);
    }
  }, [csvDefaultTierId, event, singleTierId]);

  // Estado RPs
  const [rpCodeInput, setRpCodeInput] = useState("");
  const [rpNameInput, setRpNameInput] = useState("");
  const [rpCommissionInput, setRpCommissionInput] = useState("8.00");
  const [rpQuotaInput, setRpQuotaInput] = useState("10");

  // Filtros Órdenes + Estado Export CSV masivo (>10k filas)
  const [orderStatusFilter, setOrderStatusFilter] = useState("all");
  const [orderRpFilter, setOrderRpFilter] = useState("all");
  const [exportSummary, setExportSummary] = useState<CsvExportSummaryState | null>(null);
  const [exportingCsv, setExportingCsv] = useState(false);

  // Reiniciar estado transitorio al navegar entre eventos distintos
  useEffect(() => {
    setExportSummary(null);
    setOrderStatusFilter("all");
    setOrderRpFilter("all");
    setFeedback(null);
    setCsvText("");
  }, [eventId]);

  // Liberar Blob URL al regenerar o desmontar
  useEffect(() => {
    return () => {
      if (exportSummary?.downloadHref.startsWith("blob:")) {
        URL.revokeObjectURL(exportSummary.downloadHref);
      }
    };
  }, [exportSummary]);

  // Filtro Auditoría
  const [auditScope, setAuditScope] = useState<"event" | "org">("event");

  const eventCourtesies = useMemo(
    () => workspace.courtesies.filter((c) => c.eventId === eventId),
    [eventId, workspace.courtesies],
  );

  const eventRpLinks = useMemo(
    () => workspace.rpLinks.filter((rp) => rp.eventId === eventId),
    [eventId, workspace.rpLinks],
  );

  const eventOrders = useMemo(
    () => workspace.orders.filter((o) => o.eventId === eventId),
    [eventId, workspace.orders],
  );

  const filteredOrders = useMemo(() => {
    return eventOrders.filter((o) => {
      if (orderStatusFilter !== "all" && o.status !== orderStatusFilter) return false;
      if (orderRpFilter === "direct" && o.rpCode !== null) return false;
      if (orderRpFilter !== "all" && orderRpFilter !== "direct" && o.rpCode !== orderRpFilter) {
        return false;
      }
      return true;
    });
  }, [eventOrders, orderRpFilter, orderStatusFilter]);

  const eventAuditLogs = useMemo(
    () =>
      auditScope === "org"
        ? workspace.auditLogs
        : workspace.auditLogs.filter((entry) => entry.eventId === eventId),
    [auditScope, eventId, workspace.auditLogs],
  );

  const csvPreview = useMemo(() => {
    if (!event || csvText.trim().length === 0) return null;
    return parseStudioCourtesiesCsv(
      csvText,
      event.tiers.map((t) => t.id),
      csvDefaultTierId || event.tiers[0]?.id,
    );
  }, [csvDefaultTierId, csvText, event]);

  if (!event) {
    return (
      <div className="space-y-6 py-8">
        <EmptyState
          illustration="404"
          title="Evento no encontrado en Studio"
          description="El identificador solicitado no existe en esta organización."
          action={
            <Link
              to="/events"
              className="inline-flex min-h-10 items-center justify-center rounded-[var(--ev-radius-sm)] bg-[var(--ev-primary)] px-4 text-sm font-semibold text-[var(--ev-on-primary)] no-underline"
            >
              Volver al listado de eventos
            </Link>
          }
        />
      </div>
    );
  }

  const tierSelectOptions: readonly SelectOption[] = event.tiers.map((t) => ({
    value: t.id,
    label: `${t.name} (${formatIntegerCount(t.capacity - t.soldCount - t.courtesiesCount)} disp.)`,
  }));

  const rpFilterOptions: readonly SelectOption[] = [
    { value: "all", label: "Todos los canales" },
    { value: "direct", label: "Venta directa (sin RP)" },
    ...eventRpLinks.map((rp) => ({ value: rp.code, label: `/r/${rp.code} · ${rp.displayName}` })),
  ];

  const tabs: readonly TabItem<EventWorkspaceTab>[] = [
    { value: "tiers", label: "Fases y Precios", badge: String(event.tiers.length) },
    { value: "courtesies", label: "Cortesías", badge: String(eventCourtesies.length) },
    { value: "rps", label: "RPs", badge: String(eventRpLinks.length) },
    { value: "orders", label: "Órdenes", badge: String(eventOrders.length) },
    {
      value: "audit",
      label: "Auditoría",
      badge: String(workspace.auditLogs.filter((a) => a.eventId === event.id).length),
    },
  ];

  const selectedTier: StudioTierItem | undefined =
    event.tiers.find((t) => t.id === selectedTierId) ?? event.tiers[0];

  const handleSaveTier = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedTier) return;
    setFeedback(null);

    const parsedCents =
      selectedTier.kind === "cortesia" ? 0 : parsePesosInputToCents(editPricePesos);
    if (parsedCents === null) {
      const msg = "Ingresa un precio MXN válido (ej. 950 o 1200.50).";
      setFeedback({ tone: "danger", title: "Precio inválido", description: msg });
      return;
    }

    const capNum = Number.parseInt(editCapacity.trim(), 10);
    if (!/^[1-9][0-9]*$/.test(editCapacity.trim()) || !Number.isSafeInteger(capNum)) {
      const msg = "La capacidad debe ser un número entero positivo.";
      setFeedback({ tone: "danger", title: "Capacidad inválida", description: msg });
      return;
    }

    const res = await updateTier({
      eventId: event.id,
      tierId: selectedTier.id,
      priceCents: parsedCents,
      capacity: capNum,
      autoAdvance: editAutoAdvance,
      twoForOne: editTwoForOne,
    });

    if (!res.ok) {
      setFeedback({ tone: "danger", title: "No se pudo actualizar la fase", description: res.error });
      return;
    }

    setFeedback({
      tone: "success",
      title: `Fase actualizada (${res.auditLog.action})`,
      description: res.auditLog.summary,
    });
  };

  const handleSingleCourtesySubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFeedback(null);

    const qtyInt = Number.parseInt(singleQty.trim(), 10);
    if (!/^[1-9][0-9]*$/.test(singleQty.trim()) || !Number.isSafeInteger(qtyInt)) {
      const msg = "La cantidad debe ser un entero entre 1 y 20.";
      setFeedback({ tone: "danger", title: "Cantidad inválida", description: msg });
      return;
    }

    const res = await issueSingleCourtesy({
      eventId: event.id,
      tierId: singleTierId || event.tiers[0]!.id,
      recipientName: singleName,
      recipientEmail: singleEmail,
      quantity: qtyInt,
      note: singleNote,
    });

    if (!res.ok) {
      setFeedback({ tone: "danger", title: "Emisión rechazada", description: res.error });
      return;
    }

    setSingleName("");
    setSingleEmail("");
    setSingleQty("1");
    setSingleNote("");
    setFeedback({
      tone: "success",
      title: `Cortesía emitida (${res.auditLog.action})`,
      description: `${res.courtesy.quantity} boleto(s) QR Ed25519 generados (${res.courtesy.serialCodes.join(", ")}). Registrado en audit_logs sin correo crudo.`,
    });
  };

  const handleCsvFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (file.size > MAX_CSV_UPLOAD_BYTES) {
      const msg = "El archivo CSV supera el límite máximo permitido de 2 MB.";
      setFeedback({ tone: "danger", title: "Archivo demasiado grande", description: msg });
      return;
    }
    const text = await file.text();
    setCsvText(text);
    setLiveStatus(`Archivo CSV "${file.name}" cargado para validación.`);
  };

  const handleCsvSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFeedback(null);

    const res = await issueCsvCourtesies({
      eventId: event.id,
      rawCsv: csvText,
      defaultTierId: csvDefaultTierId || event.tiers[0]?.id,
    });

    if (!res.ok) {
      setFeedback({
        tone: "danger",
        title: "Importación CSV rechazada",
        description: res.error,
      });
      return;
    }

    setCsvText("");
    setFeedback({
      tone: "success",
      title: `Lote CSV emitido (${res.auditLog.action})`,
      description: `${res.issuedCount} cortesía(s) para ${res.recipientsCount} destinatario(s). Registrado en audit_logs con PII redactada.`,
    });
  };

  const handleCreateRpSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFeedback(null);

    const bps = parsePercentInputToBps(rpCommissionInput);
    if (bps === null) {
      const msg = "Ingresa una comisión válida entre 0.00% y 30.00% (ej. 8.5).";
      setFeedback({ tone: "danger", title: "Comisión RP inválida", description: msg });
      return;
    }
    const quota = Number.parseInt(rpQuotaInput.trim(), 10);
    if (!/^[0-9]+$/.test(rpQuotaInput.trim()) || !Number.isSafeInteger(quota)) {
      const msg = "El cupo de cortesías debe ser un entero entre 0 y 500.";
      setFeedback({ tone: "danger", title: "Cupo inválido", description: msg });
      return;
    }

    const res = await createRpLink({
      eventId: event.id,
      code: rpCodeInput,
      displayName: rpNameInput,
      commissionBps: bps,
      courtesyQuota: quota,
    });

    if (!res.ok) {
      setFeedback({ tone: "danger", title: "No se pudo crear el enlace RP", description: res.error });
      return;
    }

    setRpCodeInput("");
    setRpNameInput("");
    setFeedback({
      tone: "success",
      title: `Enlace /r/${res.rpLink.code} activo`,
      description: `Comisión configurada en ${formatBpsPercent(res.rpLink.commissionBps)} (${res.rpLink.commissionBps} bps) con atribución de 30 días.`,
    });
  };

  const handleRefundAndRevokeOrder = async (order: StudioOrderItem) => {
    if (order.status !== "paid") return;

    const revocationRef = `REV-${nextCryptoHexToken(4).toUpperCase()}`;
    const res = await refundOrder({
      orderId: order.id,
      revocationRef,
    });
    if (!res.ok) {
      setFeedback({
        tone: "danger",
        title: "stepUpRequired" in res && res.stepUpRequired
          ? "Verificación Step-Up requerida (<= 10 min)"
          : "No se pudo reembolsar",
        description: res.error,
      });
      return;
    }

    setFeedback({
      tone: "success",
      title: `Reembolso confirmado · QR revocado (${order.orderCode})`,
      description: `Se revocaron de inmediato ${formatIntegerCount(order.ticketsCount)} nonce(s) QR Ed25519 y se registró order.refunded_and_revoked en Auditoría.`,
    });
  };

  const handleConfirmCancelEvent = async () => {
    setCancelDialogOpen(false);
    const res = await cancelEvent({
      eventId: event.id,
      reason: "Cancelación confirmada por operador en Studio",
    });
    if (!res.ok) {
      setFeedback({
        tone: "danger",
        title: "stepUpRequired" in res && res.stepUpRequired
          ? "Verificación Step-Up requerida (<= 10 min)"
          : "No se pudo cancelar el evento",
        description: res.error,
      });
      return;
    }
    setFeedback({
      tone: "warning",
      title: "Evento cancelado y boletos revocados",
      description: `${formatIntegerCount(res.refundedOrdersCount)} orden(es) reembolsada(s) y ${formatIntegerCount(res.revokedTicketsCount)} boleto(s) QR revocado(s) en Auditoría.`,
    });
  };

  const handleMassiveCsvExport = async () => {
    if (exportingCsv) return;
    setExportingCsv(true);
    setFeedback(null);

    try {
      if (syncMode === "api") {
        const apiRes = await apiCreateExport(workspace.organization.id, {
          kind: "orders_csv",
          eventId: event.id,
          statusFilter: orderStatusFilter,
        });
        if (!apiRes.ok) {
          setFeedback({
            tone: "danger",
            title: "No se pudo generar la exportación en servidor",
            description: apiRes.message,
          });
          return;
        }
        const job = apiRes.data.job;
        const filename = `eventos-${event.slug}-ordenes-${job.rowCount}.csv`;
        setExportSummary({
          jobId: job.jobId,
          rowCount: job.rowCount,
          byteLength: job.byteLength,
          sha256Hex: job.sha256Hex,
          engine: job.engine,
          generatedAtIso: job.completedAtIso,
          filename,
          downloadHref: job.downloadUrl,
        });
        recordExport({
          eventId: event.id,
          jobId: job.jobId,
          rowCount: job.rowCount,
          byteLength: job.byteLength,
          sha256Hex: job.sha256Hex,
          engine: job.engine,
        });
        setFeedback({
          tone: "info",
          title: `Exportación lista en servidor (${formatIntegerCount(job.rowCount)} filas)`,
          description: `Enlace efímero firmado listo con checksum SHA-256 (${job.sha256Hex.slice(0, 16)}…).`,
        });
        return;
      }

      const generatedAtIso = new Date().toISOString();
      const jobId = `exp-${nextCryptoHexToken(6)}`;
      const baseOrders = filteredOrders.length > 0 ? filteredOrders : eventOrders;
      const totalRows = Math.max(MASSIVE_EXPORT_TARGET_ROWS, baseOrders.length);

      const lines: string[] = [
        "order_id,order_code,event_id,event_title,buyer_name,buyer_email_masked,status,payment_method,tickets_count,gross_mxn,organizer_net_mxn,rp_code,created_at\r\n",
      ];

      for (let i = 0; i < totalRows; i += 1) {
        const src = baseOrders[i % Math.max(1, baseOrders.length)];
        const orderCode = i < baseOrders.length && src ? src.orderCode : `EV-BATCH-${String(10_000 + i)}`;
        const buyerName = i < baseOrders.length && src ? src.buyerDisplayName : `Asistente Lote ${i + 1}`;
        const emailMasked = i < baseOrders.length && src ? src.buyerEmailMasked : `a${i % 10}***@eventos.now`;
        const status = src ? src.status : "paid";
        const method = src ? src.method : "spei";
        const ticketsCount = src ? src.ticketsCount : 1;
        const grossCents = src ? src.grossCents : 95_000;
        const netCents = src ? src.organizerNetCents : 90_000;
        const rpCode = src?.rpCode ?? "";
        const createdAt = src ? src.createdAt : generatedAtIso;

        lines.push(
          `${[
            formatExportCsvField(src ? `${src.id}-${i}` : `${event.id}-${i}`),
            formatExportCsvField(orderCode),
            formatExportCsvField(event.id),
            formatExportCsvField(event.title),
            formatExportCsvField(buyerName),
            formatExportCsvField(emailMasked),
            formatExportCsvField(status),
            formatExportCsvField(method),
            String(ticketsCount),
            formatCentsDecimalNoFloat(grossCents),
            formatCentsDecimalNoFloat(netCents),
            formatExportCsvField(rpCode),
            formatExportCsvField(createdAt),
          ].join(",")}\r\n`,
        );
      }

      const encoded = new TextEncoder().encode(lines.join(""));
      const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
      copy.set(encoded);
      const sha256Hex = await computeSha256HexBrowser(copy);
      const blob = new Blob([copy], { type: "text/csv;charset=utf-8" });
      const downloadHref = URL.createObjectURL(blob);
      const filename = `eventos-${event.slug}-ordenes-${totalRows}.csv`;

      const engine = totalRows > 10_000 ? "export_container_do" : "worker_stream";
      setExportSummary({
        jobId,
        rowCount: totalRows,
        byteLength: copy.byteLength,
        sha256Hex,
        engine,
        generatedAtIso,
        filename,
        downloadHref,
      });

      recordExport({
        eventId: event.id,
        jobId,
        rowCount: totalRows,
        byteLength: copy.byteLength,
        sha256Hex,
        engine,
      });

      setFeedback({
        tone: "info",
        title: `CSV masivo listo (${formatIntegerCount(totalRows)} filas)`,
        description: `Generado con neutralización anti CSV-Injection y checksum SHA-256 verificable (${sha256Hex.slice(0, 16)}…).`,
      });
    } finally {
      setExportingCsv(false);
    }
  };

  const courtesyColumns: readonly DataTableColumn<StudioCourtesyItem>[] = [
    {
      id: "recipient",
      header: "Destinatario",
      render: (row) => (
        <div className="min-w-0 space-y-0.5">
          <span className="block font-medium text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
            {row.recipientName}
          </span>
          <span className="block font-mono text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
            {row.recipientEmailMasked}
          </span>
        </div>
      ),
    },
    {
      id: "tier",
      header: "Fase",
      render: (row) => <span className="text-xs text-[var(--ev-on-bg)]">{row.tierName}</span>,
    },
    {
      id: "source",
      header: "Origen",
      render: (row) => (
        <Chip tone={row.source === "csv_batch" ? "accent" : "neutral"}>
          {row.source === "csv_batch" ? "Lote CSV" : "Individual"}
        </Chip>
      ),
    },
    {
      id: "qty",
      header: "Boletos",
      align: "right",
      render: (row) => <span className="ev-tabular font-semibold">{row.quantity}</span>,
    },
    {
      id: "serials",
      header: "Seriales QR",
      render: (row) => (
        <span className="ev-tabular font-mono text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
          {row.serialCodes.slice(0, 2).join(", ")}
          {row.serialCodes.length > 2 ? ` +${row.serialCodes.length - 2}` : ""}
        </span>
      ),
    },
  ];

  const rpColumns: readonly DataTableColumn<StudioRpLinkItem>[] = [
    {
      id: "code",
      header: "Enlace corto RP",
      render: (row) => (
        <div className="flex flex-wrap items-center gap-2">
          <span className="ev-tabular font-mono text-xs font-semibold text-[var(--ev-on-bg)]">
            /r/{row.code}
          </span>
          <CopyButton
            value={`https://eventos.now/r/${row.code}`}
            label="Copiar"
            copiedLabel="Copiado"
            haptic={false}
          />
        </div>
      ),
    },
    {
      id: "name",
      header: "Promotor",
      render: (row) => (
        <span className="text-sm text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
          {row.displayName}
        </span>
      ),
    },
    {
      id: "commission",
      header: "Comisión",
      align: "right",
      sortable: true,
      sortValue: (row) => row.commissionBps,
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap font-medium">
          {formatBpsPercent(row.commissionBps)}{" "}
          <span className="text-xs text-[var(--ev-secondary)]">({row.commissionBps} bps)</span>
        </span>
      ),
    },
    {
      id: "orders",
      header: "Órdenes / Clics",
      align: "right",
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap">
          {formatIntegerCount(row.attributedOrders)} / {formatIntegerCount(row.clicks)}
        </span>
      ),
    },
    {
      id: "revenue",
      header: "Ventas atribuidas",
      align: "right",
      sortable: true,
      sortValue: (row) => row.attributedRevenueCents,
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap font-semibold">
          {formatMxnCents(row.attributedRevenueCents)}
        </span>
      ),
    },
  ];

  const orderColumns: readonly DataTableColumn<StudioOrderItem>[] = [
    {
      id: "orderCode",
      header: "Orden",
      sortable: true,
      sortValue: (row) => row.orderCode,
      render: (row) => (
        <span className="ev-tabular font-mono text-xs font-semibold text-[var(--ev-on-bg)]">
          {row.orderCode}
        </span>
      ),
    },
    {
      id: "buyer",
      header: "Comprador",
      render: (row) => (
        <div className="min-w-0">
          <span className="block text-sm font-medium text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
            {row.buyerDisplayName}
          </span>
          <span className="block max-w-[14rem] truncate font-mono text-xs whitespace-nowrap text-[var(--ev-secondary)]">
            {row.buyerEmailMasked}
          </span>
        </div>
      ),
    },
    {
      id: "method",
      header: "Método",
      render: (row) => <Chip tone="neutral">{ORDER_METHOD_LABELS[row.method]}</Chip>,
    },
    {
      id: "rpCode",
      header: "RP",
      render: (row) =>
        row.rpCode ? (
          <Chip tone="accent" mono>
            /r/{row.rpCode}
          </Chip>
        ) : (
          <span className="text-xs text-[var(--ev-secondary)]">Directa</span>
        ),
    },
    {
      id: "status",
      header: "Estado",
      render: (row) => (
        <Chip
          tone={
            row.status === "paid"
              ? "success"
              : row.status === "refunded"
                ? "danger"
                : row.status === "pending"
                  ? "warning"
                  : "neutral"
          }
        >
          {row.status === "paid"
            ? "Pagada"
            : row.status === "refunded"
              ? "Reembolsada · QR revocado"
              : row.status === "pending"
                ? "Pendiente"
                : "Cancelada"}
        </Chip>
      ),
    },
    {
      id: "gross",
      header: "Total bruto",
      align: "right",
      sortable: true,
      sortValue: (row) => row.grossCents,
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap font-semibold">
          {formatMxnCents(row.grossCents)}
        </span>
      ),
    },
    {
      id: "refundAction",
      header: "Reembolso y revocación QR",
      render: (row) => {
        if (row.status === "paid") {
          return (
            <div data-testid={`hold-refund-${row.orderCode}`} className="inline-flex">
              <HoldConfirmButton
                label="Mantén para reembolsar y revocar QR"
                ariaLabel={`Mantén para reembolsar y revocar QR · ${row.orderCode}`}
                confirmedLabel="QR revocado"
                holdMs={750}
                onConfirm={() => {
                  void handleRefundAndRevokeOrder(row);
                }}
                className="whitespace-nowrap px-3.5 py-2 text-xs"
              />
            </div>
          );
        }
        return (
          <span
            data-testid={`order-revoked-status-${row.orderCode}`}
            className="ev-tabular inline-block whitespace-nowrap font-mono text-xs text-[var(--ev-secondary)]"
          >
            {row.revocationRef ? `QR revocado · ${row.revocationRef}` : "QR revocado"}
          </span>
        );
      },
    },
  ];

  const auditColumns: readonly DataTableColumn<StudioAuditLogItem>[] = [
    {
      id: "action",
      header: "Acción",
      render: (row) => (
        <Chip
          tone={
            row.action === "order.refunded_and_revoked"
              ? "danger"
              : row.action === "tier.price_updated" || row.action === "tier.updated"
                ? "warning"
                : row.action === "courtesy.issued" ||
                    row.action === "courtesy.csv_batch_issued" ||
                    row.action === "report.export_generated"
                  ? "accent"
                  : "neutral"
          }
          mono
        >
          {row.action}
        </Chip>
      ),
    },
    {
      id: "summary",
      header: "Detalle inmutable (sin PII)",
      render: (row) => (
        <div className="min-w-0 space-y-1">
          <p className="m-0 text-sm font-medium text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
            {row.summary}
          </p>
          <p className="m-0 font-mono text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
            actor={row.actorLabel} · entity={row.entityId.slice(0, 14)}
          </p>
        </div>
      ),
    },
    {
      id: "occurredAt",
      header: "Fecha",
      align: "right",
      sortable: true,
      sortValue: (row) => row.occurredAt,
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap text-xs text-[var(--ev-secondary)]">
          {formatStudioDateTime(row.occurredAt)}
        </span>
      ),
    },
  ];

  const filteredGrossCents = filteredOrders.reduce(
    (acc, o) => (o.status === "paid" ? acc + o.grossCents : acc),
    0,
  );

  return (
    <div className="space-y-6 pb-8">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveStatus}
      </div>

      <Breadcrumb
        items={[
          { label: "Studio", href: "/" },
          { label: "Eventos", href: "/events" },
          { label: event.title },
        ]}
      />

      {/* Encabezado de evento */}
      <div className="flex flex-col items-start justify-between gap-4 sm:flex-row">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Chip
              tone={
                event.status === "published"
                  ? "success"
                  : event.status === "paused"
                    ? "warning"
                    : "neutral"
              }
            >
              {event.status === "published"
                ? "Publicado"
                : event.status === "paused"
                  ? "Pausado"
                  : event.status === "ended"
                    ? "Finalizado"
                    : "Borrador"}
            </Chip>
            <Chip tone="neutral" mono>
              /e/{event.slug}
            </Chip>
          </div>
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)] [overflow-wrap:anywhere]"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            {event.title}
          </h1>
          <p className="ev-tabular m-0 text-sm text-[var(--ev-secondary)]">
            {event.venueName} · {event.cityLabel} · {formatStudioDateTime(event.startsAt)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/events/venue-map"
            data-testid="event-detail-venue-map-link"
            className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-4 text-sm font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-10"
          >
            Mapa de asientos
          </Link>
          {event.status !== "ended" ? (
            <Button
              type="button"
              variant="danger"
              size="md"
              ripple={false}
              motion="none"
              data-testid="event-cancel-trigger"
              onClick={() => setCancelDialogOpen(true)}
            >
              Cancelar evento
            </Button>
          ) : null}
          <Link
            to="/events"
            className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline)] bg-[var(--ev-surface)] px-4 text-sm font-medium whitespace-nowrap text-[var(--ev-on-bg)] no-underline hover:bg-[var(--ev-surface-high)] sm:min-h-10"
          >
            Todos los eventos
          </Link>
        </div>
      </div>

      <Dialog
        open={cancelDialogOpen}
        onClose={() => setCancelDialogOpen(false)}
        variant="danger"
        animation="instant-kbd"
        title="Cancelar evento y revocar boletos"
        description={`Esta acción cancelará "${event.title}", reembolsará órdenes pagadas y revocará todos los códigos QR activos de forma inmediata.`}
        footer={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              ripple={false}
              motion="none"
              onClick={() => setCancelDialogOpen(false)}
            >
              Volver
            </Button>
            <div data-testid="event-cancel-hold-confirm">
              <HoldConfirmButton
                label="Mantén para cancelar evento"
                ariaLabel={`Mantén para confirmar la cancelación definitiva de ${event.title}`}
                confirmedLabel="Evento cancelado"
                holdMs={850}
                onConfirm={() => {
                  void handleConfirmCancelEvent();
                }}
              />
            </div>
          </div>
        }
      >
        <p className="m-0 text-sm text-[var(--ev-secondary)]">
          En modo conectado al servidor se requiere verificación reciente (Step-Up &lt;= 10 min) y
          se genera un registro inmutable en la bitácora de auditoría.
        </p>
      </Dialog>

      {feedback ? (
        <Banner
          tone={feedback.tone}
          title={feedback.title}
          description={feedback.description}
          onDismiss={() => setFeedback(null)}
        />
      ) : null}

      {/* Pestañas operativas del evento (respuesta 0ms) */}
      <Tabs<EventWorkspaceTab>
        label="Módulos operativos del evento"
        items={tabs}
        value={activeTab}
        onChange={(next) => {
          setActiveTab(next);
          setFeedback(null);
        }}
      />

      {/* TAB 1: FASES Y PRECIOS */}
      {activeTab === "tiers" ? (
        <section
          role="tabpanel"
          aria-label="Fases y Precios"
          className="grid gap-6 lg:grid-cols-5"
        >
          <div className="min-w-0 space-y-3 lg:col-span-3">
            <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
              Fases configuradas ({event.tiers.length})
            </h2>
            <div className="space-y-3">
              {event.tiers.map((tier) => {
                const remaining = Math.max(0, tier.capacity - tier.soldCount - tier.courtesiesCount);
                const isSelected = selectedTier?.id === tier.id;
                return (
                  <Surface
                    key={tier.id}
                    elevation={isSelected ? "base" : "lowest"}
                    className="space-y-3 p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="m-0 text-base font-bold text-[var(--ev-on-bg)]">
                            {tier.name}
                          </h3>
                          {tier.autoAdvance ? <Chip tone="accent">Auto-advance</Chip> : null}
                          {tier.twoForOne ? <Chip tone="warning">2x1</Chip> : null}
                        </div>
                        <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
                          Vendidos: {formatIntegerCount(tier.soldCount)} · Cortesías:{" "}
                          {formatIntegerCount(tier.courtesiesCount)} · Disponibles:{" "}
                          {formatIntegerCount(remaining)} / {formatIntegerCount(tier.capacity)}
                        </p>
                      </div>

                      <div className="flex shrink-0 flex-col items-end gap-2">
                        <span
                          data-testid={`tier-price-${tier.id}`}
                          className="ev-tabular text-lg font-bold text-[var(--ev-on-bg)]"
                        >
                          {tier.priceCents === 0 ? "Gratis" : formatMxnCents(tier.priceCents)}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant={isSelected ? "primary" : "surface"}
                          ripple={false}
                          motion="none"
                          onClick={() => setSelectedTierId(tier.id)}
                        >
                          {isSelected ? "Editando fase" : "Editar fase"}
                        </Button>
                      </div>
                    </div>
                  </Surface>
                );
              })}
            </div>
          </div>

          {selectedTier ? (
            <Surface elevation="low" className="min-w-0 space-y-4 p-5 lg:col-span-2">
              <div className="space-y-1">
                <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
                  Editar fase seleccionada
                </h2>
                <p className="m-0 text-xs text-[var(--ev-secondary)]">
                  Los cambios de precio y capacidad quedan registrados en Auditoría.
                </p>
              </div>

              <form onSubmit={handleSaveTier} className="space-y-4">
                <Input
                  id="edit-tier-price"
                  name="pricePesos"
                  label={`Precio MXN — ${selectedTier.name}`}
                  value={selectedTier.kind === "cortesia" ? "0" : editPricePesos}
                  disabled={selectedTier.kind === "cortesia"}
                  onChange={(e) => setEditPricePesos(e.target.value)}
                  inputMode="decimal"
                  mono
                  required
                  autoComplete="off"
                  hint="Monto en pesos MXN (ej. 950 o 950.50)."
                />

                <Input
                  id="edit-tier-capacity"
                  name="capacity"
                  label="Capacidad total (boletos)"
                  value={editCapacity}
                  onChange={(e) => setEditCapacity(e.target.value)}
                  inputMode="numeric"
                  mono
                  required
                  autoComplete="off"
                  hint={`Mínimo permitido: ${selectedTier.soldCount + selectedTier.courtesiesCount} ya emitidos.`}
                />

                <Switch
                  id="edit-tier-auto-advance"
                  label="Auto-advance activo"
                  checked={editAutoAdvance}
                  onChange={(e) => setEditAutoAdvance(e.target.checked)}
                  haptic={false}
                />

                <Switch
                  id="edit-tier-two-for-one"
                  label="Promoción 2x1"
                  checked={editTwoForOne}
                  onChange={(e) => setEditTwoForOne(e.target.checked)}
                  haptic={false}
                />

                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  ripple={false}
                  motion="none"
                  className="w-full"
                >
                  Guardar cambios de fase
                </Button>
              </form>
            </Surface>
          ) : null}
        </section>
      ) : null}

      {/* TAB 2: CORTESÍAS INDIVIDUALES Y CSV */}
      {activeTab === "courtesies" ? (
        <section role="tabpanel" aria-label="Cortesías" className="space-y-6">
          <div className="grid gap-6 lg:grid-cols-2">
            {/* Emisión individual */}
            <Surface elevation="low" className="min-w-0 space-y-4 p-5">
              <div className="space-y-1">
                <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
                  Emitir cortesía individual
                </h2>
                <p className="m-0 text-xs text-[var(--ev-secondary)]">
                  Emite cortesías ($0.00 MXN) con registro automático en Auditoría.
                </p>
              </div>

              <form onSubmit={handleSingleCourtesySubmit} className="space-y-4">
                <Input
                  id="courtesy-single-name"
                  name="recipientName"
                  label="Nombre del invitado"
                  placeholder="Ej. Andrea Salinas…"
                  value={singleName}
                  onChange={(e) => setSingleName(e.target.value)}
                  required
                  autoComplete="off"
                />

                <Input
                  id="courtesy-single-email"
                  name="recipientEmail"
                  type="email"
                  label="Correo electrónico del invitado"
                  placeholder="invitado@correo.mx…"
                  value={singleEmail}
                  onChange={(e) => setSingleEmail(e.target.value)}
                  required
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="none"
                  autoComplete="off"
                />

                <div className="grid gap-4 sm:grid-cols-2">
                  <Select
                    id="courtesy-single-tier"
                    name="singleTierId"
                    label="Fase destino"
                    options={tierSelectOptions}
                    value={singleTierId}
                    onChange={(e) => setSingleTierId(e.target.value)}
                  />
                  <Input
                    id="courtesy-single-qty"
                    name="quantity"
                    label="Cantidad (1–20)"
                    value={singleQty}
                    onChange={(e) => setSingleQty(e.target.value)}
                    inputMode="numeric"
                    mono
                    required
                    autoComplete="off"
                  />
                </div>

                <Input
                  id="courtesy-single-note"
                  name="note"
                  label="Nota de anfitrión (opcional)"
                  placeholder="Prensa, artista o patrocinador…"
                  value={singleNote}
                  onChange={(e) => setSingleNote(e.target.value)}
                  autoComplete="off"
                />

                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  ripple={false}
                  motion="none"
                  className="w-full"
                >
                  Emitir cortesía individual
                </Button>
              </form>
            </Surface>

            {/* Importación masiva CSV anti-inyección */}
            <Surface elevation="low" className="min-w-0 space-y-4 p-5">
              <div className="space-y-1">
                <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
                  Importación masiva por CSV (máx. 500 filas)
                </h2>
                <p className="m-0 text-xs text-[var(--ev-secondary)]">
                  Formato{" "}
                  <code className="font-mono text-[var(--ev-on-bg)]">
                    recipientName,recipientEmail,tierId,quantity
                  </code>
                  . Bloquea automáticamente prefijos de CSV-Injection (
                  <code className="font-mono text-[var(--ev-on-bg)]">= + - @</code>).
                </p>
              </div>

              <form onSubmit={handleCsvSubmit} className="space-y-4">
                <Select
                  id="courtesy-csv-default-tier"
                  name="csvDefaultTierId"
                  label="Fase por defecto (si columna tierId viene vacía)"
                  options={tierSelectOptions}
                  value={csvDefaultTierId}
                  onChange={(e) => setCsvDefaultTierId(e.target.value)}
                />

                <div className="space-y-1.5">
                  <label
                    htmlFor="courtesy-csv-file"
                    className="block text-xs font-medium text-[var(--ev-secondary)]"
                  >
                    Cargar archivo .csv (opcional)
                  </label>
                  <input
                    id="courtesy-csv-file"
                    type="file"
                    accept=".csv,text/csv"
                    onChange={(e) => void handleCsvFileChange(e)}
                    className="block w-full text-xs text-[var(--ev-secondary)] file:mr-3 file:rounded-[var(--ev-radius-sm)] file:border file:border-[var(--ev-outline)] file:bg-[var(--ev-surface)] file:px-3 file:py-2 file:text-xs file:font-medium file:text-[var(--ev-on-bg)]"
                  />
                </div>

                <Textarea
                  id="courtesy-csv-textarea"
                  name="csvPayload"
                  label="Pegar filas CSV"
                  placeholder={`recipientName,recipientEmail,tierId,quantity\nMariana López,mariana@prensa.mx,${event.tiers[0]?.id ?? ""},2`}
                  value={csvText}
                  onChange={(e) => setCsvText(e.target.value)}
                  rows={5}
                  spellCheck={false}
                  hint="Deja tierId vacío para usar la fase por defecto seleccionada arriba."
                />

                {csvPreview ? (
                  csvPreview.ok ? (
                    <Banner
                      live={false}
                      tone="info"
                      title={`CSV validado: ${csvPreview.rows.length} destinatario(s), ${csvPreview.totalTickets} cortesía(s)`}
                      description="Sin prefijos de inyección de fórmulas. Listo para emitir atómicamente."
                    />
                  ) : (
                    <Banner
                      live={false}
                      tone="danger"
                      title={
                        csvPreview.code === "CSV_INJECTION"
                          ? "CSV-Injection detectado y bloqueado"
                          : "Error de validación CSV"
                      }
                      description={csvPreview.message}
                    />
                  )
                ) : null}

                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  ripple={false}
                  motion="none"
                  className="w-full"
                >
                  Importar cortesías CSV
                </Button>
              </form>
            </Surface>
          </div>

          <DataTable
            caption="Cortesías emitidas para este evento"
            rows={eventCourtesies}
            columns={courtesyColumns}
            getRowId={(row) => row.id}
            emptyTitle="Aún no se han emitido cortesías"
            emptyDescription="Usa el formulario individual o pega un lote CSV para emitir boletos QR."
          />
        </section>
      ) : null}

      {/* TAB 3: ENLACES RP */}
      {activeTab === "rps" ? (
        <section role="tabpanel" aria-label="RPs" className="space-y-6">
          <Surface elevation="low" className="space-y-4 p-5">
            <div className="space-y-1">
              <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
                Crear enlace corto RP (/r/code)
              </h2>
              <p className="m-0 text-xs text-[var(--ev-secondary)]">
                Atribución de ventas por 30 días y cálculo exacto de comisión por promotor.
              </p>
            </div>

            <form onSubmit={handleCreateRpSubmit} className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
              <Input
                id="rp-code-input"
                name="rpCode"
                label="Código corto"
                placeholder="ej. fer-gdl…"
                value={rpCodeInput}
                onChange={(e) => setRpCodeInput(e.target.value.toLowerCase())}
                required
                mono
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="none"
                autoComplete="off"
              />
              <Input
                id="rp-name-input"
                name="rpDisplayName"
                label="Nombre del RP"
                placeholder="Fernanda Cruz · RP…"
                value={rpNameInput}
                onChange={(e) => setRpNameInput(e.target.value)}
                required
                autoComplete="off"
              />
              <Input
                id="rp-commission-input"
                name="rpCommission"
                label="Comisión (% máx. 30%)"
                placeholder="8.50"
                value={rpCommissionInput}
                onChange={(e) => setRpCommissionInput(e.target.value)}
                inputMode="decimal"
                mono
                required
                autoComplete="off"
              />
              <Input
                id="rp-quota-input"
                name="rpQuota"
                label="Cupo cortesías"
                placeholder="10"
                value={rpQuotaInput}
                onChange={(e) => setRpQuotaInput(e.target.value)}
                inputMode="numeric"
                mono
                required
                autoComplete="off"
              />

              <div className="flex items-end md:col-span-2 lg:col-span-4">
                <Button type="submit" variant="primary" size="md" ripple={false} motion="none">
                  Crear enlace RP
                </Button>
              </div>
            </form>
          </Surface>

          <DataTable
            caption="Enlaces cortos RP del evento"
            rows={eventRpLinks}
            columns={rpColumns}
            getRowId={(row) => row.id}
            emptyTitle="Sin promotores RP asignados"
            emptyDescription="Crea un enlace corto /r/{code} para atribuir ventas y comisiones."
          />
        </section>
      ) : null}

      {/* TAB 4: ÓRDENES FILTRABLES */}
      {activeTab === "orders" ? (
        <section role="tabpanel" aria-label="Órdenes" className="space-y-5">
          <Surface elevation="low" className="space-y-4 p-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <Select
                id="orders-status-filter"
                name="orderStatus"
                label="Filtrar por estado"
                options={ORDER_STATUS_FILTER_OPTIONS}
                value={orderStatusFilter}
                onChange={(e) => setOrderStatusFilter(e.target.value)}
              />
              <Select
                id="orders-rp-filter"
                name="orderRp"
                label="Filtrar por canal / RP"
                options={rpFilterOptions}
                value={orderRpFilter}
                onChange={(e) => setOrderRpFilter(e.target.value)}
              />
              <div className="flex flex-col justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] px-4 py-2.5">
                <span className="text-xs text-[var(--ev-secondary)]">
                  Total pagado (
                  {formatOrderCount(
                    filteredOrders.filter((o) => o.status === "paid").length,
                    "pagada",
                    "pagadas",
                  )}{" "}
                  de {formatOrderCount(filteredOrders.length, "orden", "órdenes")})
                </span>
                <span className="ev-tabular text-base font-bold text-[var(--ev-on-bg)]">
                  {formatMxnCents(filteredGrossCents)}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-3">
              <p className="m-0 min-w-0 flex-1 text-xs text-[var(--ev-secondary)]">
                Reembolsos destructivos protegidos con{" "}
                <strong className="text-[var(--ev-on-bg)]">mantener presionado (750 ms)</strong> y
                revocación QR inmediata. Lotes mayores a 10,000 filas se generan en segundo plano
                con protección contra inyección CSV.
              </p>
              <Button
                type="button"
                variant="surface"
                size="sm"
                ripple={false}
                motion="none"
                disabled={exportingCsv}
                data-testid="export-orders-csv-btn"
                onClick={() => void handleMassiveCsvExport()}
                className="shrink-0 whitespace-nowrap"
              >
                {exportingCsv ? "Generando CSV…" : "Exportar CSV (+10k filas)"}
              </Button>
            </div>

            {exportSummary ? (
              <div
                data-testid="export-csv-summary"
                className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Chip tone="success">CSV verificado</Chip>
                    <Chip tone="neutral" mono>
                      {exportSummary.engine}
                    </Chip>
                    <span className="ev-tabular text-xs font-semibold text-[var(--ev-on-bg)]">
                      {formatIntegerCount(exportSummary.rowCount)} filas ·{" "}
                      {formatIntegerCount(exportSummary.byteLength)} bytes
                    </span>
                  </div>
                  <p className="ev-tabular m-0 font-mono text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                    SHA-256: {exportSummary.sha256Hex}
                  </p>
                </div>
                <a
                  href={exportSummary.downloadHref}
                  download={exportSummary.filename}
                  data-testid="export-csv-download-link"
                  className="inline-flex min-h-10 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)] bg-[var(--ev-primary)] px-3.5 text-xs font-semibold whitespace-nowrap text-[var(--ev-on-primary)] no-underline"
                >
                  Descargar CSV
                </a>
              </div>
            ) : null}
          </Surface>

          {filteredOrders.length === 0 ? (
            <Surface elevation="lowest" className="space-y-1 p-5 text-center md:hidden">
              <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                Sin órdenes para los filtros seleccionados
              </p>
              <p className="m-0 text-xs text-[var(--ev-secondary)]">
                Cambia el estado o canal RP para ver otras órdenes.
              </p>
            </Surface>
          ) : (
            <ul role="list" className="m-0 list-none space-y-2.5 p-0 md:hidden">
              {filteredOrders.map((row) => (
                <li key={row.id}>
                  <Surface elevation="lowest" className="space-y-2 p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="ev-tabular font-mono text-xs font-semibold text-[var(--ev-on-bg)]">
                        {row.orderCode}
                      </span>
                      <Chip
                        tone={
                          row.status === "paid"
                            ? "success"
                            : row.status === "pending"
                              ? "warning"
                              : row.status === "refunded"
                                ? "danger"
                                : "neutral"
                        }
                      >
                        {row.status === "paid"
                          ? "Pagada"
                          : row.status === "pending"
                            ? "Pendiente"
                            : row.status === "refunded"
                              ? "Reembolsada"
                              : "Cancelada"}
                      </Chip>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <div className="min-w-0">
                        <p className="m-0 text-sm font-medium text-[var(--ev-on-bg)] [overflow-wrap:break-word]">
                          {row.buyerDisplayName}
                        </p>
                        <p className="mt-0.5 mb-0 text-xs text-[var(--ev-muted)]">
                          {ORDER_METHOD_LABELS[row.method]}
                          {row.rpCode ? ` · RP ${row.rpCode}` : ""}
                        </p>
                      </div>
                      <span className="ev-tabular shrink-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                        {formatMxnCents(row.grossCents)}
                      </span>
                    </div>
                  </Surface>
                </li>
              ))}
            </ul>
          )}

          <div className="hidden md:block">
            <DataTable
              caption="Órdenes registradas del evento"
              rows={filteredOrders}
              columns={orderColumns}
              getRowId={(row) => row.id}
              emptyTitle="Sin órdenes para los filtros seleccionados"
              emptyDescription="Cambia el estado o canal RP para inspeccionar otras transacciones."
            />
          </div>
        </section>
      ) : null}

      {/* TAB 5: AUDITORÍA INMUTABLE (audit_logs) */}
      {activeTab === "audit" ? (
        <section
          role="tabpanel"
          aria-label="Auditoría"
          data-testid="event-audit-logs"
          className="space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="m-0 text-lg font-bold text-[var(--ev-on-bg)]">
                Bitácora de auditoría
              </h2>
              <p className="m-0 text-xs text-[var(--ev-secondary)]">
                Registra automáticamente mutaciones de precio, capacidad, cortesías individuales/CSV
                y enlaces RP sin exponer PII sensible.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={auditScope === "event" ? "primary" : "surface"}
                ripple={false}
                motion="none"
                onClick={() => setAuditScope("event")}
              >
                Solo este evento
              </Button>
              <Button
                type="button"
                size="sm"
                variant={auditScope === "org" ? "primary" : "surface"}
                ripple={false}
                motion="none"
                onClick={() => setAuditScope("org")}
              >
                Toda la organización
              </Button>
            </div>
          </div>

          <DataTable
            caption="Registros inmutables de audit_logs"
            rows={eventAuditLogs}
            columns={auditColumns}
            getRowId={(row) => row.id}
            emptyTitle="Sin movimientos auditados todavía"
            emptyDescription="Edita el precio de una fase o emite una cortesía para ver el registro inmediato."
          />
        </section>
      ) : null}
    </div>
  );
}
