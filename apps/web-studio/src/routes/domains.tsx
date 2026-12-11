import { createFileRoute } from "@tanstack/react-router";
import {
  Banner,
  Breadcrumb,
  Button,
  Chip,
  CopyButton,
  Dialog,
  EmptyState,
  Input,
  Surface,
  TrustTierBadge,
} from "@eventos/ui";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  apiCreateCustomDomain,
  apiDeleteCustomDomain,
  apiListCustomDomains,
  apiVerifyCustomDomain,
  type ApiCustomDomainDto,
} from "../features/studio/studio-api";
import { useStudioWorkspace } from "../features/studio/studio-data";

export const Route = createFileRoute("/domains")({
  head: () => ({
    meta: [
      { title: "Dominios personalizados | eventos.now Studio" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: StudioDomainsPage,
});

const PREVIEW_DOMAIN_RECORD: ApiCustomDomainDto = {
  id: "019b04a2-8c1e-7a21-b410-9f4a2026d001",
  organizationId: "019b04a2-8c1e-7a21-b410-9f4a20260011",
  orgSlug: "solaris-mx",
  hostname: "boletos.solaris.mx",
  cfCustomHostId: "cf_ch_preview_solaris",
  cnameTarget: "custom.eventos.now",
  txtRecordName: "_eventos-verify.boletos.solaris.mx",
  txtRecordValue: "eventos-verify-preview-solaris-mx",
  status: "active",
  sslStatus: "active",
  turnstileAllowed: true,
  showPoweredBy: true,
  verificationErrors: [],
  verifiedAt: "2026-12-08T18:00:00.000Z",
  createdAt: "2026-12-08T17:30:00.000Z",
  updatedAt: "2026-12-08T18:00:00.000Z",
};

interface FeedbackState {
  readonly tone: "info" | "success" | "warning" | "danger";
  readonly title: string;
  readonly description: string;
}

function StudioDomainsPage() {
  const { workspace, syncMode, syncError, waitUntilSynced } = useStudioWorkspace();
  const [domains, setDomains] = useState<readonly ApiCustomDomainDto[]>([PREVIEW_DOMAIN_RECORD]);
  const [cnameTarget, setCnameTarget] = useState("custom.eventos.now");
  const [unlocked, setUnlocked] = useState<boolean>(workspace.organization.trustTier === 3);
  const [hostnameInput, setHostnameInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ApiCustomDomainDto | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [liveStatus, setLiveStatus] = useState("");

  const loadDomains = useCallback(
    async (signal?: AbortSignal) => {
      if (syncMode !== "api") {
        setUnlocked(workspace.organization.trustTier === 3);
        return;
      }
      const res = await apiListCustomDomains(workspace.organization.id, signal);
      if (signal?.aborted) return;
      if (!res.ok) {
        if (res.kind !== "unauthenticated" && res.kind !== "offline") {
          setFeedback({
            tone: "danger",
            title: "No se pudieron cargar los dominios",
            description: res.message,
          });
        }
        return;
      }
      setDomains(res.data.domains);
      setCnameTarget(res.data.cnameTarget);
      setUnlocked(res.data.customDomainsUnlocked);
    },
    [syncMode, workspace.organization.id, workspace.organization.trustTier],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadDomains(controller.signal);
    return () => controller.abort();
  }, [loadDomains]);

  const handleAddDomain = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setFeedback(null);

    const normalized = hostnameInput.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(normalized)) {
      setFeedback({
        tone: "danger",
        title: "Hostname inválido",
        description: "Ingresa un dominio válido sin protocolo ni rutas (ej. boletos.tudominio.mx).",
      });
      return;
    }

    setSubmitting(true);
    try {
      const synced = await waitUntilSynced();
      if (synced.mode === "error") {
        setFeedback({
          tone: "danger",
          title: "Sincronización requerida",
          description:
            synced.error ??
            syncError ??
            "Espera a que se verifique tu sesión antes de registrar dominios.",
        });
        return;
      }
      if (synced.mode === "preview") {
        const created: ApiCustomDomainDto = {
          id: `dom-${Date.now()}`,
          organizationId: workspace.organization.id,
          orgSlug: workspace.organization.slug,
          hostname: normalized,
          cfCustomHostId: null,
          cnameTarget,
          txtRecordName: `_eventos-verify.${normalized}`,
          txtRecordValue: `eventos-verify-${normalized.replace(/\./g, "-")}`,
          status: "pending_dns",
          sslStatus: "pending",
          turnstileAllowed: false,
          showPoweredBy: true,
          verificationErrors: [],
          verifiedAt: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        setDomains((prev) => [created, ...prev]);
        setHostnameInput("");
        setFeedback({
          tone: "success",
          title: `Dominio ${normalized} registrado (vista previa)`,
          description: "Agrega los registros CNAME y TXT en tu proveedor DNS para completar la verificación.",
        });
        return;
      }

      const res = await apiCreateCustomDomain(synced.workspace.organization.id, normalized);
      if (!res.ok) {
        setFeedback({
          tone: "danger",
          title:
            res.code === "TIER_CUSTOM_DOMAIN_LOCKED"
              ? "Función exclusiva de Trust Tier 3"
              : "No se pudo registrar el dominio",
          description: res.message,
        });
        return;
      }
      setDomains((prev) => [res.data.domain, ...prev]);
      setHostnameInput("");
      setFeedback({
        tone: "success",
        title: `Dominio ${res.data.domain.hostname} registrado`,
        description: "Configura los registros CNAME y TXT en tu DNS y pulsa Verificar DNS.",
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyDomain = async (domain: ApiCustomDomainDto) => {
    if (verifyingId) return;
    setVerifyingId(domain.id);
    setFeedback(null);
    try {
      const synced = await waitUntilSynced();
      if (synced.mode === "error") {
        setFeedback({
          tone: "danger",
          title: "Sincronización requerida",
          description:
            synced.error ??
            syncError ??
            "Espera a que se verifique tu sesión antes de verificar DNS.",
        });
        return;
      }
      if (synced.mode === "preview") {
        const nextStatus = domain.status === "pending_dns" ? "pending_ssl" : "active";
        const updated: ApiCustomDomainDto = {
          ...domain,
          status: nextStatus,
          sslStatus: nextStatus === "active" ? "active" : "pending",
          turnstileAllowed: nextStatus === "active",
          verifiedAt: nextStatus === "active" ? new Date().toISOString() : null,
          updatedAt: new Date().toISOString(),
        };
        setDomains((prev) => prev.map((d) => (d.id === domain.id ? updated : d)));
        setLiveStatus(`Dominio ${domain.hostname} actualizado a ${nextStatus}.`);
        setFeedback({
          tone: "success",
          title: `Estado actualizado para ${domain.hostname}`,
          description:
            nextStatus === "active"
              ? "Certificado SSL y DNS verificados. Dominio listo para recibir tráfico."
              : "Propiedad TXT confirmada. Emitiendo certificado SSL automático.",
        });
        return;
      }

      const res = await apiVerifyCustomDomain(synced.workspace.organization.id, domain.id);
      if (!res.ok) {
        setFeedback({
          tone: "danger",
          title: "Verificación DNS pendiente",
          description: res.message,
        });
        return;
      }
      setDomains((prev) => prev.map((d) => (d.id === domain.id ? res.data.domain : d)));
      setFeedback({
        tone: res.data.domain.status === "active" ? "success" : "info",
        title: `Estado DNS/SSL: ${res.data.domain.status}`,
        description:
          res.data.domain.status === "active"
            ? `${res.data.domain.hostname} está activo con SSL verificado y habilitado en Turnstile.`
            : "Propagación en curso. Vuelve a verificar en unos minutos.",
      });
    } finally {
      setVerifyingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);

    const synced = await waitUntilSynced();
    if (synced.mode === "error") {
      setFeedback({
        tone: "danger",
        title: "Sincronización requerida",
        description:
          synced.error ??
          syncError ??
          "Espera a que se verifique tu sesión antes de revocar dominios.",
      });
      return;
    }
    if (synced.mode === "api") {
      const res = await apiDeleteCustomDomain(synced.workspace.organization.id, target.id);
      if (!res.ok) {
        setFeedback({
          tone: "danger",
          title: "No se pudo eliminar el dominio",
          description: res.message,
        });
        return;
      }
    }

    setDomains((prev) => prev.filter((d) => d.id !== target.id));
    setFeedback({
      tone: "warning",
      title: `Dominio ${target.hostname} revocado`,
      description: "Se retiró de tu organización y dejó de enrutar eventos públicos.",
    });
  };

  return (
    <div className="space-y-6 pb-8">
      <div className="ev-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveStatus}
      </div>

      <Breadcrumb
        items={[
          { label: "Studio", href: "/" },
          { label: "Dominios personalizados" },
        ]}
      />

      <div className="flex flex-col items-start justify-between gap-4 sm:flex-row">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <TrustTierBadge tier={workspace.organization.trustTier} />
            <Chip tone={unlocked ? "success" : "warning"}>
              {unlocked ? "Dominios propios habilitados" : "Requiere Trust Tier 3"}
            </Chip>
          </div>
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)]"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Dominios personalizados
          </h1>
          <p className="m-0 max-w-2xl text-sm text-[var(--ev-secondary)]">
            Publica tu cartelera y páginas de evento bajo tu propio subdominio con SSL automático y
            verificación DNS por CNAME y registro TXT.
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

      <Surface elevation="low" className="min-w-0 space-y-4 p-4 sm:p-5">
        <div className="space-y-1">
          <h2 className="m-0 text-base font-bold text-[var(--ev-on-bg)]">
            Conectar nuevo dominio
          </h2>
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            Apunta un registro CNAME hacia{" "}
            <strong className="font-mono text-[var(--ev-on-bg)]">{cnameTarget}</strong> y valida la
            propiedad con el registro TXT asignado.
          </p>
        </div>

        <form
          onSubmit={(e) => {
            void handleAddDomain(e);
          }}
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
          noValidate
        >
          <div className="min-w-0 flex-1">
            <Input
              id="custom-domain-hostname"
              name="hostname"
              label="Subdominio o dominio"
              placeholder="boletos.tuproductora.mx"
              value={hostnameInput}
              onChange={(e) => setHostnameInput(e.target.value)}
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            size="md"
            ripple={false}
            motion="none"
            disabled={submitting || !unlocked}
            data-testid="domain-add-submit"
          >
            {submitting ? "Registrando…" : "Registrar dominio"}
          </Button>
        </form>
      </Surface>

      {domains.length === 0 ? (
        <EmptyState
          title="Sin dominios personalizados aún"
          description="Registra un subdominio como boletos.tuproductora.mx para mostrar tus eventos bajo tu propia marca."
        />
      ) : (
        <div className="space-y-4" data-testid="domains-list">
          {domains.map((domain) => (
            <Surface key={domain.id} elevation="low" className="min-w-0 space-y-4 p-4 sm:p-5">
              <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="m-0 font-mono text-base font-bold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
                      {domain.hostname}
                    </h3>
                    <Chip
                      tone={
                        domain.status === "active"
                          ? "success"
                          : domain.status === "pending_ssl"
                            ? "warning"
                            : "neutral"
                      }
                    >
                      {domain.status === "active"
                        ? "Activo · SSL OK"
                        : domain.status === "pending_ssl"
                          ? "Emitiendo SSL"
                          : "Pendiente DNS"}
                    </Chip>
                  </div>
                  <p className="m-0 text-xs text-[var(--ev-secondary)]">
                    Organización: {workspace.organization.displayName} (/o/{domain.orgSlug})
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="surface"
                    size="sm"
                    ripple={false}
                    motion="none"
                    disabled={verifyingId === domain.id}
                    data-testid={`domain-verify-${domain.hostname}`}
                    onClick={() => {
                      void handleVerifyDomain(domain);
                    }}
                  >
                    {verifyingId === domain.id ? "Verificando…" : "Verificar DNS"}
                  </Button>
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    ripple={false}
                    motion="none"
                    data-testid={`domain-delete-${domain.hostname}`}
                    onClick={() => setPendingDelete(domain)}
                  >
                    Eliminar
                  </Button>
                </div>
              </div>

              <dl className="m-0 grid gap-3 border-t border-[var(--ev-outline-variant)] pt-3 text-xs sm:grid-cols-2">
                <div className="min-w-0 space-y-1">
                  <dt className="font-semibold text-[var(--ev-secondary)]">Registro CNAME</dt>
                  <dd className="m-0 flex flex-wrap items-center gap-2 font-mono text-[var(--ev-on-bg)]">
                    <span className="[overflow-wrap:anywhere]">{domain.cnameTarget}</span>
                    <CopyButton
                      value={domain.cnameTarget}
                      label="Copiar"
                      copiedLabel="Copiado"
                      haptic={false}
                    />
                  </dd>
                </div>
                <div className="min-w-0 space-y-1">
                  <dt className="font-semibold text-[var(--ev-secondary)]">
                    Registro TXT ({domain.txtRecordName})
                  </dt>
                  <dd className="m-0 flex flex-wrap items-center gap-2 font-mono text-[var(--ev-on-bg)]">
                    <span className="[overflow-wrap:anywhere]">{domain.txtRecordValue}</span>
                    <CopyButton
                      value={domain.txtRecordValue}
                      label="Copiar"
                      copiedLabel="Copiado"
                      haptic={false}
                    />
                  </dd>
                </div>
              </dl>
            </Surface>
          ))}
        </div>
      )}

      <Dialog
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        variant="danger"
        animation="instant-kbd"
        title="Eliminar dominio personalizado"
        description={
          pendingDelete
            ? `¿Seguro que deseas desvincular ${pendingDelete.hostname}? Los enlaces que usen este dominio dejarán de resolver tus eventos.`
            : ""
        }
        footer={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              ripple={false}
              motion="none"
              onClick={() => setPendingDelete(null)}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              ripple={false}
              motion="none"
              data-testid="domain-confirm-delete"
              onClick={() => {
                void handleConfirmDelete();
              }}
            >
              Confirmar eliminación
            </Button>
          </div>
        }
      >
        <p className="m-0 text-sm text-[var(--ev-secondary)]">
          Esta acción revoca el certificado y retira el dominio de la lista permitida de tu
          organización.
        </p>
      </Dialog>
    </div>
  );
}
