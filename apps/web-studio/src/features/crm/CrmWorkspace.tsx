/**
 * F2-006 (🟡 Tier Amarillo) — Vista Promoter Studio `/crm` (CRM de Asistentes LFPDPPP).
 * - `data-motion="studio"` (`0ms`): `ripple={false}`, `motion="none"`, cero animaciones decorativas (`remove-animations`).
 * - Brand v2.2.0 (`DESIGN.md`): Monocromo OLED / Alabastro, CTA primario monocromo invertido,
 *   Signal Green estrictamente racionado (`<= 5%`) para señales de consentimiento activo.
 * - Modern Web Guidance: tablas accesibles con región enfocable por teclado, hints sobre el campo,
 *   validación diferida tras `blur`/`submit` con foco al primer campo inválido y región `aria-live="polite"`.
 * - Resistente a datos worst-case (`break-ui`): `min-w-0`, `dir="auto"`, `[overflow-wrap:anywhere]`,
 *   límite de etiquetas visibles con `+N` y `tabular-nums` en todas las cifras/créditos.
 */

import {
  Banner,
  Button,
  Chip,
  DataTable,
  Dialog,
  Input,
  Select,
  Surface,
  Textarea,
  type DataTableColumn,
} from "@eventos/ui";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  apiDispatchCrmCampaign,
  apiFetchCrmAudiences,
  apiFetchCrmCampaigns,
  apiOptOutCrmContact,
  generateClientIdempotencyKey,
} from "../studio/studio-api";
import {
  formatIntegerCount,
  formatMxnCents,
  formatStudioDateTime,
  useStudioWorkspace,
} from "../studio/studio-data";
import {
  CRM_CHANNEL_OPTIONS,
  CRM_FILTER_CHANNEL_OPTIONS,
  CRM_FILTER_STATUS_OPTIONS,
  applyStudioOptOutInState,
  collectCrmTagOptions,
  computeCrmAudienceSummary,
  createInitialStudioCrmState,
  createWorstCaseStudioCrmState,
  dispatchStudioCampaignInState,
  filterCrmContacts,
  formatContactCount,
  formatCreditCount,
  formatOrderCount,
  isStudioContactEligibleForChannel,
  isStudioContactSuppressed,
  parseNonNegativeIntInput,
  previewCrmCampaign,
  splitVisibleTags,
  validateCampaignDraft,
  type StudioCrmAuditEntry,
  type StudioCrmCampaign,
  type StudioCrmChannel,
  type StudioCrmContact,
  type StudioCrmFilterChannel,
  type StudioCrmState,
  type StudioCrmStatusFilter,
} from "./crm-model";

interface FeedbackBannerState {
  readonly tone: "info" | "success" | "warning" | "danger";
  readonly title: string;
  readonly description: string;
}

export function CrmWorkspace() {
  const { workspace, syncMode, syncError } = useStudioWorkspace();
  const [crmState, setCrmState] = useState<StudioCrmState>(() => createInitialStudioCrmState());
  const [crmSyncedWithApi, setCrmSyncedWithApi] = useState(false);
  const [crmApiError, setCrmApiError] = useState<string | null>(null);

  // Soporte dev/QA opcional `?data=worst` o hidratación real desde api-core cuando hay sesión
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("data") === "worst") {
      setCrmState(createWorstCaseStudioCrmState());
      setCrmSyncedWithApi(false);
      setCrmApiError(null);
      return;
    }
    if (syncMode === "error") {
      setCrmSyncedWithApi(false);
      setCrmApiError(
        syncError ?? "No se pudo sincronizar tu sesión de Promoter Studio con el servidor.",
      );
      setFeedback({
        tone: "danger",
        title: "Error al sincronizar CRM con el servidor",
        description:
          syncError ?? "Verifica tus permisos RBAC o recarga antes de ejecutar acciones LFPDPPP.",
      });
      return;
    }
    if (syncMode !== "api") return;

    const controller = new AbortController();
    void Promise.all([
      apiFetchCrmAudiences(workspace.organization.id, controller.signal),
      apiFetchCrmCampaigns(workspace.organization.id, controller.signal),
    ]).then(([audRes, campRes]) => {
      if (controller.signal.aborted) return;
      if (!audRes.ok) {
        setCrmSyncedWithApi(false);
        setCrmApiError(audRes.message);
        setFeedback({
          tone: "danger",
          title: "No se pudo cargar la audiencia CRM del servidor",
          description: audRes.message,
        });
        return;
      }
      setCrmApiError(null);
      setCrmState((prev) => ({
        ...prev,
        organizationId: workspace.organization.id,
        organizationName: workspace.organization.displayName,
        emailCreditsBalance: audRes.data.summary.emailCreditsBalance,
        whatsappCreditsBalance: audRes.data.summary.whatsappCreditsBalance,
        contacts: audRes.data.contacts.map((c) => ({
          contactId: c.contactId,
          organizationId: c.organizationId,
          fullName: c.fullName,
          emailMasked: c.emailMasked,
          phoneMasked: c.phoneMasked,
          marketingEmailOptIn: c.marketingEmailOptIn,
          marketingWhatsappOptIn: c.marketingWhatsappOptIn,
          optOutAtIso: c.optOutAtIso,
          consentSource: c.consentSource,
          consentRecordedAtIso: c.consentRecordedAtIso,
          tags: c.tags,
          totalSpentCents: c.totalSpentCents,
          ordersCount: c.ordersCount,
          lastEventTitle: c.lastEventTitle,
          cityLabel: c.citySlug ? c.citySlug.toUpperCase() : null,
        })),
        campaigns: campRes.ok
          ? campRes.data.campaigns.map((cp) => ({
              campaignId: cp.campaignId,
              organizationId: workspace.organization.id,
              channel: cp.channel,
              subject: cp.subject,
              bodyPreview: cp.subject,
              segmentTag: cp.segment.tags[0] ?? "all",
              minOrders: cp.segment.minOrders,
              eligibleCount: cp.eligibleCount,
              sentCount: cp.sentCount,
              suppressedCount: cp.suppressedCount,
              creditsCharged: cp.creditsCharged,
              status: cp.status === "sent" ? "sent" : "suppressed",
              dispatchedAtIso: cp.completedAtIso,
            }))
          : prev.campaigns,
      }));
      setCrmSyncedWithApi(true);
    });

    return () => controller.abort();
  }, [syncError, syncMode, workspace.organization.displayName, workspace.organization.id]);

  // Filtros de tabla de audiencia
  const [filterChannel, setFilterChannel] = useState<StudioCrmFilterChannel>("all");
  const [filterTag, setFilterTag] = useState<string>("all");
  const [filterStatus, setFilterStatus] = useState<StudioCrmStatusFilter>("all");
  const [filterSearch, setFilterSearch] = useState<string>("");

  // Compositor de campaña CRM
  const [campaignChannel, setCampaignChannel] = useState<StudioCrmChannel>("email_resend");
  const [campaignTag, setCampaignTag] = useState<string>("all");
  const [campaignMinOrdersRaw, setCampaignMinOrdersRaw] = useState<string>("0");
  const [campaignSubject, setCampaignSubject] = useState<string>("");
  const [campaignBody, setCampaignBody] = useState<string>("");

  // Validación diferida (Modern Web Guidance: solo tras blur o intento de envío)
  const [touched, setTouched] = useState<{
    readonly subject: boolean;
    readonly body: boolean;
    readonly minOrders: boolean;
  }>({ subject: false, body: false, minOrders: false });
  const [hasSubmitted, setHasSubmitted] = useState<boolean>(false);

  const [feedback, setFeedback] = useState<FeedbackBannerState | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>("");
  const [pendingOptOutContact, setPendingOptOutContact] = useState<StudioCrmContact | null>(null);

  const subjectInputRef = useRef<HTMLInputElement | null>(null);
  const minOrdersInputRef = useRef<HTMLInputElement | null>(null);

  const summary = useMemo(() => computeCrmAudienceSummary(crmState), [crmState]);
  const tagOptions = useMemo(() => collectCrmTagOptions(crmState.contacts), [crmState.contacts]);

  const filteredContacts = useMemo(
    () =>
      filterCrmContacts(crmState.contacts, {
        channel: filterChannel,
        tag: filterTag,
        status: filterStatus,
        search: filterSearch,
      }),
    [crmState.contacts, filterChannel, filterSearch, filterStatus, filterTag],
  );

  const parsedMinOrders = useMemo(
    () => parseNonNegativeIntInput(campaignMinOrdersRaw),
    [campaignMinOrdersRaw],
  );

  const campaignPreview = useMemo(
    () =>
      previewCrmCampaign(crmState, {
        channel: campaignChannel,
        segmentTag: campaignTag,
        minOrders: parsedMinOrders ?? 0,
      }),
    [campaignChannel, campaignTag, crmState, parsedMinOrders],
  );

  const draftErrors = useMemo(
    () =>
      validateCampaignDraft({
        channel: campaignChannel,
        subject: campaignSubject,
        body: campaignBody,
        segmentTag: campaignTag,
        minOrders: parsedMinOrders ?? -1,
      }),
    [campaignBody, campaignChannel, campaignSubject, campaignTag, parsedMinOrders],
  );

  const subjectError =
    hasSubmitted || touched.subject ? draftErrors.subjectError : undefined;
  const bodyError = hasSubmitted || touched.body ? draftErrors.bodyError : undefined;
  const minOrdersError =
    hasSubmitted || touched.minOrders
      ? parsedMinOrders === null
        ? "Usa solo dígitos enteros entre 0 y 10,000."
        : draftErrors.minOrdersError
      : undefined;

  const handleConfirmOptOut = async (contact: StudioCrmContact) => {
    setPendingOptOutContact(null);
    if (syncMode === "loading" || syncMode === "error" || (syncMode === "api" && !crmSyncedWithApi)) {
      setFeedback({
        tone: "danger",
        title: "Sincronización requerida para registrar opt-out ARCO",
        description:
          crmApiError ??
          "No se puede confirmar un opt-out LFPDPPP sin conexión autoritativa al servidor.",
      });
      return;
    }
    if (syncMode === "api" && crmSyncedWithApi) {
      const apiRes = await apiOptOutCrmContact(
        workspace.organization.id,
        contact.contactId,
        "Revocación ARCO registrada desde Promoter Studio",
      );
      if (!apiRes.ok) {
        setFeedback({
          tone: "danger",
          title: "No se pudo registrar el opt-out ARCO en servidor",
          description: apiRes.message,
        });
        return;
      }
    }
    const result = applyStudioOptOutInState(crmState, contact.contactId);
    if (!result.ok) {
      setFeedback({
        tone: "danger",
        title: "No se pudo registrar el opt-out ARCO",
        description: result.message,
      });
      return;
    }

    setCrmState(result.state);
    const msg = `${contact.fullName} pasó a estado Suprimido ARCO (Email y WhatsApp revocados de inmediato).`;
    setFeedback({
      tone: "warning",
      title: "Opt-out ARCO registrado (LFPDPPP)",
      description: `${msg} Queda excluido automáticamente de toda campaña futura.`,
    });
  };

  const handleDispatchCampaign = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setHasSubmitted(true);

    if (draftErrors.subjectError) {
      subjectInputRef.current?.focus();
      setLiveAnnouncement(draftErrors.subjectError);
      return;
    }
    if (parsedMinOrders === null || draftErrors.minOrdersError) {
      minOrdersInputRef.current?.focus();
      setLiveAnnouncement(
        draftErrors.minOrdersError ?? "Ingresa un número entero válido de órdenes mínimas.",
      );
      return;
    }
    if (draftErrors.bodyError) {
      const bodyEl = document.getElementById("crm-campaign-body");
      if (bodyEl instanceof HTMLElement) bodyEl.focus();
      setLiveAnnouncement(draftErrors.bodyError);
      return;
    }

    if (syncMode === "loading" || syncMode === "error" || (syncMode === "api" && !crmSyncedWithApi)) {
      setFeedback({
        tone: "danger",
        title: "Sincronización requerida para despachar campañas",
        description:
          crmApiError ??
          "No se puede enviar una campaña CRM sin confirmar la audiencia autoritativa del servidor.",
      });
      return;
    }
    if (syncMode === "api" && crmSyncedWithApi) {
      const apiRes = await apiDispatchCrmCampaign(
        workspace.organization.id,
        generateClientIdempotencyKey("crm-camp"),
        {
          channel: campaignChannel,
          subject: campaignSubject.trim(),
          body: campaignBody.trim(),
          ...(campaignTag !== "all" ? { tags: [campaignTag] } : {}),
          minOrders: parsedMinOrders,
        },
      );
      if (!apiRes.ok) {
        setFeedback({
          tone: "danger",
          title:
            apiRes.code === "INSUFFICIENT_CRM_CREDITS"
              ? "Saldo insuficiente de créditos CRM (402)"
              : "El servidor rechazó la campaña CRM",
          description: apiRes.message,
        });
        return;
      }
    }

    const result = dispatchStudioCampaignInState(crmState, {
      channel: campaignChannel,
      subject: campaignSubject,
      body: campaignBody,
      segmentTag: campaignTag,
      minOrders: parsedMinOrders,
    });

    if (!result.ok) {
      setFeedback({
        tone: "danger",
        title:
          result.code === "INSUFFICIENT_CRM_CREDITS"
            ? "Saldo insuficiente de créditos CRM (402)"
            : "Revisa los datos de la campaña",
        description: result.message,
      });
      return;
    }

    setCrmState(result.state);
    setCampaignSubject("");
    setCampaignBody("");
    setTouched({ subject: false, body: false, minOrders: false });
    setHasSubmitted(false);

    const channelText =
      result.campaign.channel === "email_resend" ? "Email Resend" : "WhatsApp Marketing";
    const summaryLine =
      result.campaign.sentCount > 0
        ? `Campaña ${channelText} enviada a ${formatContactCount(result.campaign.sentCount)}. ${formatContactCount(result.campaign.suppressedCount)} suprimidos por LFPDPPP. Cobro exacto: ${formatCreditCount(result.campaign.creditsCharged)}.`
        : `Ningún destinatario elegible en el segmento seleccionado (${formatContactCount(result.campaign.suppressedCount)} suprimidos por LFPDPPP). Se cobraron 0 créditos.`;

    setFeedback({
      tone: result.campaign.sentCount > 0 ? "success" : "warning",
      title:
        result.campaign.sentCount > 0
          ? "Campaña CRM despachada con cumplimiento LFPDPPP"
          : "Campaña registrada sin envíos (100% suprimida)",
      description: summaryLine,
    });
  };

  const audienceColumns: readonly DataTableColumn<StudioCrmContact>[] = [
    {
      id: "attendee",
      header: "Asistente",
      sortable: true,
      sortValue: (row) => row.fullName,
      render: (row) => (
        <div className="min-w-0 max-w-[18rem] space-y-0.5">
          <p
            dir="auto"
            className="m-0 font-semibold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]"
          >
            {row.fullName}
          </p>
          <p className="m-0 font-mono text-xs text-[var(--ev-muted)] [overflow-wrap:anywhere]">
            {row.emailMasked}
          </p>
          {row.cityLabel || row.lastEventTitle ? (
            <p className="m-0 text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
              {[row.cityLabel, row.lastEventTitle].filter(Boolean).join(" · ")}
            </p>
          ) : null}
        </div>
      ),
    },
    {
      id: "tags",
      header: "Segmentos",
      render: (row) => {
        const { visible, overflowCount } = splitVisibleTags(row.tags);
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            {visible.map((tag) => (
              <Chip key={tag} tone="neutral" className="max-w-[10rem]">
                <span title={`#${tag}`} className="truncate">
                  #{tag}
                </span>
              </Chip>
            ))}
            {overflowCount > 0 ? (
              <Chip tone="neutral" mono>
                +{formatIntegerCount(overflowCount)}
              </Chip>
            ) : null}
          </div>
        );
      },
    },
    {
      id: "consent",
      header: "Consentimiento LFPDPPP",
      sortable: true,
      sortValue: (row) => (isStudioContactSuppressed(row) ? 0 : 1),
      render: (row) => {
        const suppressed = isStudioContactSuppressed(row);
        const emailActive = isStudioContactEligibleForChannel(row, "email_resend");
        const waActive = isStudioContactEligibleForChannel(row, "whatsapp_marketing");

        return (
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {suppressed ? (
                <Chip tone="danger">Suprimido ARCO</Chip>
              ) : (
                <Chip tone="success">Opt-in activo</Chip>
              )}
              {emailActive ? <Chip tone="neutral">Email</Chip> : null}
              {waActive ? <Chip tone="neutral">WhatsApp</Chip> : null}
            </div>
            <p className="ev-tabular m-0 text-xs text-[var(--ev-muted)]">
              {row.optOutAtIso
                ? `Revocado ${formatStudioDateTime(row.optOutAtIso)}`
                : `Consentimiento ${formatStudioDateTime(row.consentRecordedAtIso)}`}
            </p>
          </div>
        );
      },
    },
    {
      id: "spend",
      header: "Compras / Gasto",
      align: "right",
      sortable: true,
      sortValue: (row) => row.totalSpentCents,
      render: (row) => (
        <div className="ev-tabular space-y-0.5 text-right whitespace-nowrap">
          <p className="m-0 font-semibold text-[var(--ev-on-bg)]">
            {formatMxnCents(row.totalSpentCents)}
          </p>
          <p className="m-0 text-xs text-[var(--ev-muted)]">{formatOrderCount(row.ordersCount)}</p>
        </div>
      ),
    },
    {
      id: "action",
      header: "Acción ARCO",
      align: "right",
      render: (row) => {
        const suppressed = isStudioContactSuppressed(row);
        if (suppressed) {
          return (
            <span className="inline-block text-xs font-medium whitespace-nowrap text-[var(--ev-muted)]">
              Bloqueado
            </span>
          );
        }
        return (
          <Button
            type="button"
            variant="danger"
            size="sm"
            ripple={false}
            motion="none"
            data-testid={`crm-optout-${row.contactId}`}
            aria-label={`Registrar opt-out ARCO de ${row.fullName}`}
            onClick={() => setPendingOptOutContact(row)}
            className="shrink-0 whitespace-nowrap"
          >
            Registrar opt-out
          </Button>
        );
      },
    },
  ];

  const campaignColumns: readonly DataTableColumn<StudioCrmCampaign>[] = [
    {
      id: "subject",
      header: "Campaña",
      render: (row) => (
        <div className="min-w-0 max-w-[20rem] space-y-0.5">
          <p className="m-0 font-semibold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
            {row.subject}
          </p>
          <p className="m-0 text-xs text-[var(--ev-muted)] [overflow-wrap:anywhere]">
            Segmento: {row.segmentTag === "all" ? "Toda la audiencia" : `#${row.segmentTag}`} · Mín.{" "}
            {formatOrderCount(row.minOrders)}
          </p>
        </div>
      ),
    },
    {
      id: "channel",
      header: "Canal",
      render: (row) => (
        <Chip tone="neutral">
          {row.channel === "email_resend" ? "Email Resend" : "WhatsApp Marketing"}
        </Chip>
      ),
    },
    {
      id: "metrics",
      header: "Enviados / Suprimidos",
      align: "right",
      render: (row) => (
        <div className="ev-tabular space-y-0.5 text-right whitespace-nowrap">
          <p className="m-0 font-semibold text-[var(--ev-on-bg)]">
            {formatIntegerCount(row.sentCount)} {row.sentCount === 1 ? "enviado" : "enviados"}
          </p>
          <p className="m-0 text-xs text-[var(--ev-muted)]">
            {formatIntegerCount(row.suppressedCount)}{" "}
            {row.suppressedCount === 1 ? "suprimido" : "suprimidos"} LFPDPPP
          </p>
        </div>
      ),
    },
    {
      id: "credits",
      header: "Créditos",
      align: "right",
      render: (row) => (
        <span className="ev-tabular whitespace-nowrap font-medium text-[var(--ev-on-bg)]">
          {formatCreditCount(row.creditsCharged)}
        </span>
      ),
    },
    {
      id: "status",
      header: "Estado",
      align: "right",
      render: (row) =>
        row.status === "sent" ? (
          <Chip tone="success">Enviada</Chip>
        ) : (
          <Chip tone="warning">Suprimida</Chip>
        ),
    },
  ];

  return (
    <div className="min-w-0 space-y-6 pb-8">
      {/* Región viva accesible para anuncios ARCO y campañas */}
      <div className="ev-sr-only" role="status" aria-live="polite">
        {liveAnnouncement}
      </div>

      {/* Encabezado CRM LFPDPPP */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-[var(--ev-muted)]">
              {crmState.organizationName}
            </span>
            <Chip tone="success" mono>
              LFPDPPP · ARCO
            </Chip>
          </div>
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-3xl"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            CRM de Asistentes
          </h1>
          <p className="m-0 max-w-2xl text-sm text-[var(--ev-secondary)]">
            Audiencia con consentimiento verificado, bajas ARCO inmediatas y envío de campañas por
            correo o WhatsApp.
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

      {/* KPIs de audiencia y saldo de créditos: 2×2 en móvil, 4 cols en desktop */}
      <section
        aria-label="Indicadores de audiencia LFPDPPP y créditos CRM"
        className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4"
      >
        <Surface elevation="lowest" className="min-w-0 space-y-1 p-3 sm:p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Opt-in Email</p>
          <p
            data-testid="crm-kpi-email-optin"
            className="ev-tabular m-0 text-lg font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-2xl"
          >
            {formatIntegerCount(summary.emailOptInCount)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            de {formatContactCount(summary.totalContacts)}
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1 p-3 sm:p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Opt-in WhatsApp</p>
          <p
            data-testid="crm-kpi-whatsapp-optin"
            className="ev-tabular m-0 text-lg font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-2xl"
          >
            {formatIntegerCount(summary.whatsappOptInCount)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            consentimiento activo
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1 p-3 sm:p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Suprimidos</p>
          <p
            data-testid="crm-kpi-suppressed"
            className="ev-tabular m-0 text-lg font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-2xl"
          >
            {formatIntegerCount(summary.suppressedCount)}
          </p>
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            bloqueo automático
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1 p-3 sm:p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Créditos</p>
          <p
            data-testid="crm-kpi-credits"
            className="ev-tabular m-0 text-sm font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-xl"
          >
            {formatIntegerCount(summary.emailCreditsBalance)} Email ·{" "}
            {formatIntegerCount(summary.whatsappCreditsBalance)} WA
          </p>
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            1 crédito por envío
          </p>
        </Surface>
      </section>

      {/* Tabla de audiencia y filtros */}
      <section
        aria-labelledby="crm-audience-heading"
        data-testid="crm-audience-section"
        className="min-w-0 space-y-4"
      >
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h2
              id="crm-audience-heading"
              className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]"
            >
              Audiencia de la organización
            </h2>
            <p className="ev-tabular m-0 text-xs text-[var(--ev-muted)]">
              Mostrando {formatContactCount(filteredContacts.length)} de{" "}
              {formatContactCount(summary.totalContacts)} · correos y teléfonos enmascarados en vista
            </p>
          </div>
        </div>

        <Surface elevation="lowest" className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
          <Input
            id="crm-filter-search"
            label="Buscar asistente o etiqueta"
            type="search"
            value={filterSearch}
            onChange={(e) => setFilterSearch(e.target.value)}
            clearable
            onClear={() => setFilterSearch("")}
            placeholder="Nombre, ciudad, #vip..."
          />
          <Select
            id="crm-filter-channel"
            label="Canal con opt-in"
            value={filterChannel}
            onChange={(e) => setFilterChannel(e.target.value as StudioCrmFilterChannel)}
            options={CRM_FILTER_CHANNEL_OPTIONS}
          />
          <Select
            id="crm-filter-tag"
            label="Segmento / Etiqueta"
            value={filterTag}
            onChange={(e) => setFilterTag(e.target.value)}
            options={tagOptions}
          />
          <Select
            id="crm-filter-status"
            label="Estado LFPDPPP"
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value as StudioCrmStatusFilter)}
            options={CRM_FILTER_STATUS_OPTIONS}
          />
        </Surface>

        {filteredContacts.length === 0 ? (
          <Surface elevation="lowest" className="space-y-1 p-5 text-center md:hidden">
            <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
              Ningún contacto coincide con los filtros
            </p>
            <p className="m-0 text-xs text-[var(--ev-secondary)]">
              Ajusta los filtros para ver asistentes.
            </p>
          </Surface>
        ) : (
          <ul role="list" className="m-0 list-none space-y-2.5 p-0 md:hidden">
            {filteredContacts.map((row) => {
              const suppressed = isStudioContactSuppressed(row);
              return (
                <li key={row.contactId}>
                  <Surface elevation="lowest" className="space-y-2.5 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)] [overflow-wrap:break-word]">
                          {row.fullName}
                        </p>
                        <p className="m-0 font-mono text-xs text-[var(--ev-muted)] [overflow-wrap:anywhere]">
                          {row.emailMasked}
                        </p>
                      </div>
                      <Chip tone={suppressed ? "danger" : "success"}>
                        {suppressed ? "Suprimido" : "Opt-in"}
                      </Chip>
                    </div>
                    <div className="flex items-center justify-between gap-2 border-t border-[var(--ev-outline-variant)] pt-2.5 text-xs">
                      <span className="ev-tabular font-semibold text-[var(--ev-on-bg)]">
                        {formatMxnCents(row.totalSpentCents)} · {formatOrderCount(row.ordersCount)}
                      </span>
                      {suppressed ? (
                        <span className="text-[var(--ev-muted)]">Bloqueado</span>
                      ) : (
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          ripple={false}
                          motion="none"
                          data-testid={`crm-optout-mobile-${row.contactId}`}
                          aria-label={`Registrar opt-out de ${row.fullName}`}
                          onClick={() => setPendingOptOutContact(row)}
                        >
                          Opt-out
                        </Button>
                      )}
                    </div>
                  </Surface>
                </li>
              );
            })}
          </ul>
        )}

        <div className="hidden md:block">
          <DataTable
            caption="Audiencia CRM de la organización con estado de consentimiento LFPDPPP y acción ARCO"
            rows={filteredContacts}
            columns={audienceColumns}
            getRowId={(row) => row.contactId}
            emptyTitle="Ningún contacto coincide con los filtros"
            emptyDescription="Ajusta los filtros de segmento, canal o estado LFPDPPP para ver asistentes."
          />
        </div>
      </section>

      {/* Compositor de campaña + Vista previa de supresión y créditos */}
      <section aria-labelledby="crm-composer-heading" className="grid min-w-0 gap-6 lg:grid-cols-12">
        <Surface elevation="lowest" className="min-w-0 space-y-4 p-5 lg:col-span-7">
          <div className="space-y-1">
            <h2
              id="crm-composer-heading"
              className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]"
            >
              Nueva campaña marketing
            </h2>
            <p className="m-0 text-xs text-[var(--ev-muted)]">
              Cada envío inyecta cabecera <code className="font-mono">List-Unsubscribe</code> (RFC
              8058) y pie de derechos ARCO LFPDPPP automáticamente.
            </p>
          </div>

          <form onSubmit={handleDispatchCampaign} noValidate className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Select
                id="crm-campaign-channel"
                label="Canal de despacho"
                value={campaignChannel}
                onChange={(e) => setCampaignChannel(e.target.value as StudioCrmChannel)}
                options={CRM_CHANNEL_OPTIONS}
              />
              <Select
                id="crm-campaign-tag"
                label="Segmento objetivo"
                value={campaignTag}
                onChange={(e) => setCampaignTag(e.target.value)}
                options={tagOptions}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <Input
                ref={subjectInputRef}
                id="crm-campaign-subject"
                label="Asunto de la campaña"
                required
                maxLength={160}
                value={campaignSubject}
                onChange={(e) => setCampaignSubject(e.target.value)}
                onBlur={() => setTouched((prev) => ({ ...prev, subject: true }))}
                hint="3 a 160 caracteres (sin saltos de línea)."
                error={subjectError}
                placeholder="Ej. Preventa VIP 24h · Solaris CDMX"
                className="sm:col-span-2"
              />
              <Input
                ref={minOrdersInputRef}
                id="crm-campaign-min-orders"
                label="Órdenes mínimas"
                type="text"
                inputMode="numeric"
                mono
                value={campaignMinOrdersRaw}
                onChange={(e) => setCampaignMinOrdersRaw(e.target.value)}
                onBlur={() => setTouched((prev) => ({ ...prev, minOrders: true }))}
                hint="Entero >= 0"
                error={minOrdersError}
              />
            </div>

            <Textarea
              id="crm-campaign-body"
              label="Mensaje de la campaña"
              required
              rows={4}
              maxLength={4000}
              showCount
              value={campaignBody}
              onChange={(e) => setCampaignBody(e.target.value)}
              onBlur={() => setTouched((prev) => ({ ...prev, body: true }))}
              hint="Mínimo 10 caracteres. El pie ARCO / List-Unsubscribe se agrega al final al despachar."
              error={bodyError}
              placeholder="Comparte acceso anticipado, horario de puertas o beneficios exclusivos para tu comunidad..."
            />

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
                Cobro estimado:{" "}
                <strong className="font-semibold text-[var(--ev-on-bg)]">
                  {formatCreditCount(campaignPreview.creditsRequired)}
                </strong>
              </p>
              <Button
                type="submit"
                variant="primary"
                ripple={false}
                motion="none"
                data-testid="crm-send-campaign"
              >
                Enviar campaña CRM
              </Button>
            </div>
          </form>
        </Surface>

        {/* Panel de vista previa LFPDPPP y validación de créditos */}
        <Surface
          elevation="lowest"
          data-testid="crm-campaign-preview"
          className="min-w-0 space-y-4 p-5 lg:col-span-5"
        >
          <div className="space-y-1">
            <h3 className="m-0 text-base font-semibold text-[var(--ev-on-bg)]">
              Vista previa de supresión y créditos
            </h3>
            <p className="m-0 text-xs text-[var(--ev-muted)]">
              Recalculada en tiempo real con la garantía inviolable de supresión Opt-Out.
            </p>
          </div>

          <dl className="m-0 grid grid-cols-2 gap-3">
            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3">
              <dt className="text-xs text-[var(--ev-muted)]">Elegibles para envío</dt>
              <dd
                data-testid="crm-preview-eligible"
                className="ev-tabular m-0 mt-1 text-xl font-bold text-[var(--ev-on-bg)]"
              >
                {formatIntegerCount(campaignPreview.eligibleCount)}
              </dd>
            </div>

            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3">
              <dt className="text-xs text-[var(--ev-muted)]">Suprimidos LFPDPPP</dt>
              <dd
                data-testid="crm-preview-suppressed"
                className="ev-tabular m-0 mt-1 text-xl font-bold text-[var(--ev-on-bg)]"
              >
                {formatIntegerCount(campaignPreview.suppressedCount)}
              </dd>
            </div>

            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3">
              <dt className="text-xs text-[var(--ev-muted)]">Costo exacto</dt>
              <dd
                data-testid="crm-preview-cost"
                className="ev-tabular m-0 mt-1 text-base font-semibold text-[var(--ev-on-bg)]"
              >
                {formatCreditCount(campaignPreview.creditsRequired)}
              </dd>
            </div>

            <div className="min-w-0 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3">
              <dt className="text-xs text-[var(--ev-muted)]">Saldo disponible</dt>
              <dd
                data-testid="crm-preview-balance"
                className="ev-tabular m-0 mt-1 text-base font-semibold text-[var(--ev-on-bg)]"
              >
                {formatCreditCount(campaignPreview.creditsAvailable)}
              </dd>
            </div>
          </dl>

          {!campaignPreview.hasEnoughCredits ? (
            <Banner
              live={false}
              tone="danger"
              title="Créditos insuficientes"
              description={`El segmento requiere ${formatCreditCount(campaignPreview.creditsRequired)} y tu saldo actual es ${formatCreditCount(campaignPreview.creditsAvailable)}.`}
            />
          ) : campaignPreview.eligibleCount === 0 ? (
            <Banner
              live={false}
              tone="warning"
              title="0 destinatarios elegibles"
              description="Todos los contactos de este segmento están suprimidos por ARCO o no tienen opt-in en el canal elegido."
            />
          ) : (
            <Banner
              live={false}
              tone="info"
              title="Cumplimiento LFPDPPP activo"
              description={`Se despachará solo a ${formatContactCount(campaignPreview.eligibleCount)} con opt-in verificado; ${formatContactCount(campaignPreview.suppressedCount)} quedan excluidos.`}
            />
          )}

          {campaignPreview.suppressedContacts.length > 0 ? (
            <div className="space-y-2 border-t border-[var(--ev-outline-variant)] pt-3">
              <p className="m-0 text-xs font-semibold text-[var(--ev-muted)]">
                Contactos excluidos en este segmento
              </p>
              <ul className="m-0 list-none space-y-1.5 p-0">
                {campaignPreview.suppressedContacts.slice(0, 4).map((contact) => (
                  <li
                    key={contact.contactId}
                    className="flex min-w-0 items-center justify-between gap-2 text-xs text-[var(--ev-secondary)]"
                  >
                    <span dir="auto" className="min-w-0 truncate">
                      {contact.fullName}
                    </span>
                    <Chip tone={contact.optOutAtIso ? "danger" : "neutral"}>
                      {contact.optOutAtIso ? "Revocado ARCO" : "Sin opt-in canal"}
                    </Chip>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Surface>
      </section>

      {/* Diálogo de confirmación ARCO (acción irreversible LFPDPPP) */}
      <Dialog
        open={Boolean(pendingOptOutContact)}
        onClose={() => setPendingOptOutContact(null)}
        variant="danger"
        animation="instant-kbd"
        title="Registrar opt-out ARCO irrevocable"
        description={
          pendingOptOutContact
            ? `${pendingOptOutContact.fullName} (${pendingOptOutContact.emailMasked}) quedará excluido de futuras campañas de Email y WhatsApp.`
            : ""
        }
        footer={
          <>
            <Button
              type="button"
              variant="surface"
              size="sm"
              ripple={false}
              motion="none"
              onClick={() => setPendingOptOutContact(null)}
            >
              Cancelar
            </Button>
            {pendingOptOutContact ? (
              <Button
                type="button"
                variant="danger"
                size="sm"
                ripple={false}
                motion="none"
                data-testid="crm-confirm-optout"
                onClick={() => handleConfirmOptOut(pendingOptOutContact)}
              >
                Confirmar opt-out ARCO
              </Button>
            ) : null}
          </>
        }
      >
        <p className="m-0 text-sm text-[var(--ev-secondary)]">
          Esta acción cumple con derechos ARCO (LFPDPPP) y suprime inmediatamente el consentimiento
          comercial de la persona en toda la organización.
        </p>
      </Dialog>

      {/* Historial de campañas y bitácora ARCO sin PII cruda */}
      <section aria-labelledby="crm-campaigns-heading" data-testid="crm-campaigns-history" className="min-w-0 space-y-4">
        <h2
          id="crm-campaigns-heading"
          className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]"
        >
          Campañas recientes
        </h2>
        <DataTable
          caption="Historial de campañas CRM despachadas con conteo de enviados, suprimidos y créditos"
          rows={crmState.campaigns}
          columns={campaignColumns}
          getRowId={(row) => row.campaignId}
          emptyTitle="Aún no hay campañas enviadas"
          emptyDescription="Crea tu primera campaña en el compositor superior respetando opt-in LFPDPPP."
        />
      </section>

      <section aria-labelledby="crm-audit-heading" data-testid="crm-audit-logs" className="min-w-0 space-y-3">
        <h2 id="crm-audit-heading" className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]">
          Bitácora ARCO y despachos (sin PII cruda)
        </h2>
        <Surface elevation="lowest" className="divide-y divide-[var(--ev-outline-variant)]">
          {crmState.auditLogs.length === 0 ? (
            <p className="m-0 p-4 text-xs text-[var(--ev-muted)]">Sin eventos registrados todavía.</p>
          ) : (
            crmState.auditLogs.map((entry: StudioCrmAuditEntry) => (
              <div
                key={entry.id}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs"
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <Chip tone={entry.action === "crm.contact_opt_out" ? "warning" : "accent"} mono>
                    {entry.action}
                  </Chip>
                  <span className="min-w-0 text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                    {entry.summary}
                  </span>
                </div>
                <span className="ev-tabular shrink-0 text-[var(--ev-muted)]">
                  {formatStudioDateTime(entry.occurredAtIso)}
                </span>
              </div>
            ))
          )}
        </Surface>
      </section>
    </div>
  );
}
