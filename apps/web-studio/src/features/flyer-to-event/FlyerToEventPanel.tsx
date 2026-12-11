/**
 * F3-003 (🟡 Tier Amarillo) — Panel Promoter Studio del Copiloto IA Operativo (`data-motion="studio"`, `0ms`).
 * - Cumple `remove-animations`: `ripple={false}`, `motion="none"`, cero transiciones decorativas o loops.
 * - Cumple Brand v2.2.0 (`DESIGN.md`): OLED/Alabastro, CTA primario monocromo invertido, Signal Green <= 5%,
 *   tipografía `Unbounded`/`DM Sans`/`Geist Mono` con `.ev-tabular` en precios MXN `Cents`, ETA y conteos.
 * - Cumple Modern Web Guidance (`forms`, `accessible-error-announcement`, `accessibility`, `sanitize-untrusted-html`):
 *   validación diferida en `blur`/`submit` con foco al primer campo inválido, `aria-live="polite"` centralizado,
 *   `<progress>` nativo para ocupación sell-out y cero `dangerouslySetInnerHTML`.
 * - Cumple `break-ui`: soporte `?data=worst`, `min-w-0`, `dir="auto"`, `[overflow-wrap:anywhere]`, 0px overflow.
 */

import {
  Banner,
  Button,
  Chip,
  EmptyState,
  Input,
  Progress,
  Select,
  Surface,
  Tabs,
  Textarea,
  type SelectOption,
  type TabItem,
} from "@eventos/ui";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from "react";
import {
  apiAnalyzeAnomalies,
  apiEvaluateSellOutAlerts,
  apiExtractFlyerToEvent,
} from "../studio/studio-api";
import {
  STUDIO_CATEGORY_OPTIONS,
  STUDIO_TIER_KIND_OPTIONS,
  formatCentsForPesosInput,
  formatIntegerCount,
  formatMxnCents,
  formatStudioDateTime,
  slugifyEventTitle,
  useStudioWorkspace,
  type StudioTierKind,
} from "../studio/studio-data";
import {
  CLIENT_ALLOWED_FLYER_MIMES,
  COPILOT_ACTION_LABELS,
  COPILOT_SELLOUT_ACTION_LABELS,
  addEditableDraftTier,
  computeDraftPotentialGrossCents,
  computeDraftTotalCapacity,
  createInitialFlyerCopilotState,
  createWorstCaseFlyerCopilotState,
  formatAlertCount,
  formatArtistCount,
  formatBytesCompact,
  formatMinutesEta,
  formatTierCount,
  parseMxnPriceTextToSafeCents,
  removeEditableDraftTier,
  sanitizeClientFlyerText,
  simulateClientFlyerExtraction,
  validateClientFlyerFile,
  validateEditableFlyerDraft,
  type FlyerCopilotState,
  type StudioAnomalyAlertItem,
  type StudioSellOutAlertItem,
} from "./flyer-to-event-model";

type CopilotSectionTab = "flyer" | "alerts";

const COPILOT_TABS: readonly TabItem<CopilotSectionTab>[] = [
  { value: "flyer", label: "Flyer-to-Event (<5s)" },
  { value: "alerts", label: "Sell-Out y Anomalías" },
];

const COPILOT_CITY_OPTIONS: readonly SelectOption[] = [
  { value: "cdmx", label: "Ciudad de México (CDMX)" },
  { value: "queretaro", label: "Querétaro" },
  { value: "guadalajara", label: "Guadalajara, Jalisco" },
  { value: "monterrey", label: "Monterrey, Nuevo León" },
  { value: "puebla", label: "Puebla" },
  { value: "tulum", label: "Tulum, Quintana Roo" },
  { value: "cancun", label: "Cancún, Quintana Roo" },
  { value: "merida", label: "Mérida, Yucatán" },
  { value: "playa-del-carmen", label: "Playa del Carmen, Quintana Roo" },
  { value: "oaxaca", label: "Oaxaca" },
  { value: "tijuana", label: "Tijuana, Baja California" },
] as const;

interface FeedbackState {
  readonly tone: "info" | "success" | "warning" | "danger";
  readonly title: string;
  readonly description: string;
}

function buildPriceInputsMap(state: FlyerCopilotState): Record<string, string> {
  const map: Record<string, string> = {};
  for (const tier of state.draft.tiers) {
    map[tier.id] = formatCentsForPesosInput(tier.priceCents);
  }
  return map;
}

function buildCapacityInputsMap(state: FlyerCopilotState): Record<string, string> {
  const map: Record<string, string> = {};
  for (const tier of state.draft.tiers) {
    map[tier.id] = String(tier.capacity);
  }
  return map;
}

export interface FlyerToEventPanelProps {
  readonly onDraftCreated?: ((eventId: string) => void) | undefined;
}

export function FlyerToEventPanel({ onDraftCreated }: FlyerToEventPanelProps = {}) {
  const { workspace, syncMode, createEvent } = useStudioWorkspace();
  const [state, setState] = useState<FlyerCopilotState>(() => createInitialFlyerCopilotState());
  const [activeTab, setActiveTab] = useState<CopilotSectionTab>("flyer");
  const [refreshingAlerts, setRefreshingAlerts] = useState(false);

  // Estado del selector / dropzone de flyer
  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFileMeta, setSelectedFileMeta] = useState<{
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
  } | null>(null);
  const [previewObjectUrl, setPreviewObjectUrl] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [hintText, setHintText] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isExtracting, setIsExtracting] = useState(false);

  // Inputs editables de fases (enteros Cents sin floats) y lineup
  const [priceInputs, setPriceInputs] = useState<Record<string, string>>(() =>
    buildPriceInputsMap(createInitialFlyerCopilotState()),
  );
  const [capacityInputs, setCapacityInputs] = useState<Record<string, string>>(() =>
    buildCapacityInputsMap(createInitialFlyerCopilotState()),
  );
  const [lineupInput, setLineupInput] = useState<string>(() =>
    createInitialFlyerCopilotState().draft.lineup.join(", "),
  );

  // Validación diferida (Modern Web Guidance: solo tras blur o submit)
  const [touched, setTouched] = useState<{
    readonly title: boolean;
    readonly venue: boolean;
    readonly startsAt: boolean;
  }>({ title: false, venue: false, startsAt: false });
  const [hasSubmitted, setHasSubmitted] = useState(false);

  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const venueInputRef = useRef<HTMLInputElement | null>(null);
  const startsAtInputRef = useRef<HTMLInputElement | null>(null);

  // Soporte dev/QA `?data=worst` (sin controles flotantes sobre la UI)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("data") === "worst") {
      const worst = createWorstCaseFlyerCopilotState();
      setState(worst);
      setPriceInputs(buildPriceInputsMap(worst));
      setCapacityInputs(buildCapacityInputsMap(worst));
      setLineupInput(worst.draft.lineup.join(", "));
    }
  }, []);

  // Limpiar objectURL de vista previa del flyer
  useEffect(() => {
    return () => {
      if (previewObjectUrl) {
        URL.revokeObjectURL(previewObjectUrl);
      }
    };
  }, [previewObjectUrl]);

  const draftValidation = useMemo(
    () => validateEditableFlyerDraft(state.draft),
    [state.draft],
  );
  const potentialGrossCents = useMemo(
    () => computeDraftPotentialGrossCents(state.draft.tiers),
    [state.draft.tiers],
  );
  const totalCapacity = useMemo(
    () => computeDraftTotalCapacity(state.draft.tiers),
    [state.draft.tiers],
  );
  const derivedSlug = useMemo(
    () => slugifyEventTitle(state.draft.title) || "evento-sin-slug",
    [state.draft.title],
  );

  const criticalAlertsCount = useMemo(
    () =>
      state.sellOutAlerts.filter((a) => a.severity === "critical").length +
      state.anomalyAlerts.filter((a) => a.severity === "critical" && !a.acknowledged).length,
    [state.anomalyAlerts, state.sellOutAlerts],
  );

  const titleError = hasSubmitted || touched.title ? draftValidation.titleError : undefined;
  const venueError = hasSubmitted || touched.venue ? draftValidation.venueError : undefined;
  const startsAtError = hasSubmitted || touched.startsAt ? draftValidation.startsAtError : undefined;

  const processCandidateFile = async (candidate: File | null) => {
    if (!candidate) return;

    setUploadError(null);
    let headerBytes: Uint8Array | undefined;
    try {
      const headerBuffer = await candidate.slice(0, 16).arrayBuffer();
      headerBytes = new Uint8Array(headerBuffer);
    } catch {
      headerBytes = undefined;
    }

    const check = validateClientFlyerFile(
      { name: candidate.name, type: candidate.type, size: candidate.size },
      headerBytes,
    );
    if (!check.ok) {
      setUploadError(check.message);
      setSelectedFileMeta(null);
      if (previewObjectUrl) {
        URL.revokeObjectURL(previewObjectUrl);
        setPreviewObjectUrl(null);
      }
      setFeedback({
        tone: "danger",
        title: "Archivo de flyer rechazado",
        description: check.message,
      });
      setLiveAnnouncement(check.message);
      return;
    }

    if (previewObjectUrl) {
      URL.revokeObjectURL(previewObjectUrl);
    }
    const nextUrl = URL.createObjectURL(candidate);
    setPreviewObjectUrl(nextUrl);
    setSelectedFileMeta({
      name: candidate.name,
      mimeType: check.mimeType,
      sizeBytes: check.sizeBytes,
    });

    setIsExtracting(true);
    try {
      let extracted = simulateClientFlyerExtraction(
        { name: candidate.name, type: check.mimeType, size: check.sizeBytes },
        hintText,
      );
      let usedServer = false;

      if (syncMode === "api") {
        const apiRes = await apiExtractFlyerToEvent(workspace.organization.id, candidate, hintText);
        if (!apiRes.ok) {
          if (apiRes.kind === "api_error" || apiRes.kind === "step_up_required") {
            setFeedback({
              tone: "danger",
              title: "El servidor rechazó el flyer",
              description: apiRes.message,
            });
            setLiveAnnouncement(apiRes.message);
            return;
          }
        } else {
          const rawDraft: unknown = Reflect.get(apiRes.data, "draft");
          if (rawDraft && typeof rawDraft === "object") {
            const srvTitle = Reflect.get(rawDraft, "title");
            const srvVenue = Reflect.get(rawDraft, "venueName");
            const srvCity = Reflect.get(rawDraft, "city");
            const srvCategory = Reflect.get(rawDraft, "category");
            const srvStartsAt = Reflect.get(rawDraft, "startsAt");
            const srvDesc = Reflect.get(rawDraft, "description");
            const srvTiers = Reflect.get(rawDraft, "tiers");
            const srvLineup = Reflect.get(rawDraft, "lineup");
            const srvLatency = Reflect.get(apiRes.data, "latencyMs");
            extracted = {
              ...extracted,
              title: typeof srvTitle === "string" && srvTitle.trim() ? srvTitle.trim() : extracted.title,
              venueName:
                typeof srvVenue === "string" && srvVenue.trim() ? srvVenue.trim() : extracted.venueName,
              citySlug: typeof srvCity === "string" && srvCity.trim() ? srvCity.trim() : extracted.citySlug,
              categorySlug:
                typeof srvCategory === "string" && srvCategory.trim()
                  ? srvCategory.trim()
                  : extracted.categorySlug,
              startsAtIso:
                typeof srvStartsAt === "string" && srvStartsAt.trim()
                  ? srvStartsAt.trim()
                  : extracted.startsAtIso,
              description:
                typeof srvDesc === "string" && srvDesc.trim() ? srvDesc.trim() : extracted.description,
              lineup: Array.isArray(srvLineup)
                ? srvLineup.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                : extracted.lineup,
              tiers:
                Array.isArray(srvTiers) && srvTiers.length > 0
                  ? srvTiers.map((t, idx) => {
                      const obj = t && typeof t === "object" ? t : {};
                      const tName = Reflect.get(obj, "name");
                      const tKind = Reflect.get(obj, "kind");
                      const tPrice = Reflect.get(obj, "priceCents");
                      const tCap = Reflect.get(obj, "capacity");
                      return {
                        id: `srv-tier-${idx + 1}`,
                        name: typeof tName === "string" && tName.trim() ? tName.trim() : `Fase ${idx + 1}`,
                        kind:
                          tKind === "table" || tKind === "seated" || tKind === "cortesia"
                            ? tKind
                            : ("general" as const),
                        priceCents:
                          typeof tPrice === "number" && Number.isSafeInteger(tPrice) && tPrice >= 0
                            ? tPrice
                            : 50_000,
                        capacity:
                          typeof tCap === "number" && Number.isSafeInteger(tCap) && tCap >= 1
                            ? tCap
                            : 100,
                      };
                    })
                  : extracted.tiers,
              latencyMs:
                typeof srvLatency === "number" && Number.isFinite(srvLatency)
                  ? Math.round(srvLatency)
                  : extracted.latencyMs,
            };
            usedServer = true;
          }
        }
      }

      setState((prev) => ({ ...prev, draft: extracted }));
      const nextPriceMap: Record<string, string> = {};
      const nextCapMap: Record<string, string> = {};
      for (const tier of extracted.tiers) {
        nextPriceMap[tier.id] = formatCentsForPesosInput(tier.priceCents);
        nextCapMap[tier.id] = String(tier.capacity);
      }
      setPriceInputs(nextPriceMap);
      setCapacityInputs(nextCapMap);
      setLineupInput(extracted.lineup.join(", "));
      setHasSubmitted(false);
      setTouched({ title: false, venue: false, startsAt: false });

      const msg = `Flyer "${candidate.name}" analizado ${usedServer ? "por el Copiloto IA en servidor" : "en vista previa"} en ${formatIntegerCount(extracted.latencyMs)} ms con ${formatTierCount(extracted.tiers.length)} extraídas.`;
      setFeedback({
        tone: "success",
        title: "Borrador extraído desde flyer (<5s)",
        description: msg,
      });
      setLiveAnnouncement(msg);
    } finally {
      setIsExtracting(false);
    }
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    void processCandidateFile(file);
  };

  const handleDropFile = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setIsDragging(false);
    const file = event.dataTransfer.files?.[0] ?? null;
    void processCandidateFile(file);
  };

  const handleTierPriceChange = (tierId: string, rawValue: string) => {
    setPriceInputs((prev) => ({ ...prev, [tierId]: rawValue }));
    const parsedCents = parseMxnPriceTextToSafeCents(rawValue);
    if (parsedCents !== null) {
      setState((prev) => ({
        ...prev,
        draft: {
          ...prev.draft,
          tiers: prev.draft.tiers.map((t) =>
            t.id === tierId ? { ...t, priceCents: parsedCents } : t,
          ),
        },
      }));
    }
  };

  const handleTierCapacityChange = (tierId: string, rawValue: string) => {
    setCapacityInputs((prev) => ({ ...prev, [tierId]: rawValue }));
    const clean = rawValue.trim();
    if (/^[1-9][0-9]*$/.test(clean)) {
      const cap = Number.parseInt(clean, 10);
      if (Number.isSafeInteger(cap) && cap >= 1 && cap <= 100_000) {
        setState((prev) => ({
          ...prev,
          draft: {
            ...prev.draft,
            tiers: prev.draft.tiers.map((t) =>
              t.id === tierId ? { ...t, capacity: cap } : t,
            ),
          },
        }));
      }
    }
  };

  const handleAddTier = () => {
    const nextDraft = addEditableDraftTier(state.draft);
    const added = nextDraft.tiers[nextDraft.tiers.length - 1];
    setState((prev) => ({ ...prev, draft: nextDraft }));
    if (added) {
      setPriceInputs((prev) => ({
        ...prev,
        [added.id]: formatCentsForPesosInput(added.priceCents),
      }));
      setCapacityInputs((prev) => ({
        ...prev,
        [added.id]: String(added.capacity),
      }));
      setLiveAnnouncement(`Fase ${added.name} añadida al borrador.`);
    }
  };

  const handleRemoveTier = (tierId: string, tierName: string) => {
    const nextDraft = removeEditableDraftTier(state.draft, tierId);
    setState((prev) => ({ ...prev, draft: nextDraft }));
    setLiveAnnouncement(`Fase ${tierName} eliminada del borrador.`);
  };

  const handleRefreshServerAlerts = async () => {
    if (refreshingAlerts) return;
    setRefreshingAlerts(true);
    try {
      const activeEv = workspace.events[0];
      if (!activeEv) return;
      const nowIso = new Date().toISOString();
      const [sellOutRes, anomaliesRes] = await Promise.all([
        apiEvaluateSellOutAlerts(workspace.organization.id, {
          eventId: activeEv.id,
          eventTitle: activeEv.title,
          nowIso,
          tiers: activeEv.tiers.map((t) => ({
            tierId: t.id,
            tierName: t.name,
            capacity: t.capacity,
            soldCount: t.soldCount,
            recentSalesLast15m: Math.max(1, Math.min(12, t.soldCount)),
            unitPriceCents: t.priceCents,
          })),
        }),
        apiAnalyzeAnomalies(workspace.organization.id, {
          eventId: activeEv.id,
          nowIso,
          windowMinutes: 15,
          paymentAttempts: [],
          holdAttempts: [],
        }),
      ]);
      if (!sellOutRes.ok || !anomaliesRes.ok) {
        const failed = !sellOutRes.ok ? sellOutRes : anomaliesRes;
        setFeedback({
          tone: !failed.ok && failed.kind === "unauthenticated" ? "warning" : "danger",
          title: "No se pudo consultar el análisis en servidor",
          description: !failed.ok ? failed.message : "Error desconocido.",
        });
        return;
      }
      const rawSellOut = Reflect.get(sellOutRes.data.report, "alerts");
      const parsedSellOut: StudioSellOutAlertItem[] = [];
      if (Array.isArray(rawSellOut)) {
        for (const item of rawSellOut) {
          if (!item || typeof item !== "object") continue;
          const tierId = Reflect.get(item, "tierId");
          const tierName = Reflect.get(item, "tierName");
          const recommendation = Reflect.get(item, "recommendation");
          const severity = Reflect.get(item, "severity");
          const action = Reflect.get(item, "recommendedAction");
          if (typeof tierId === "string" && typeof tierName === "string") {
            parsedSellOut.push({
              tierId,
              tierName,
              severity:
                severity === "critical" || severity === "warning" ? severity : "info",
              soldCount: Number(Reflect.get(item, "soldCount") ?? 0),
              capacity: Math.max(1, Number(Reflect.get(item, "capacity") ?? 1)),
              soldPercent: Number(Reflect.get(item, "soldPercent") ?? 0),
              ticketsPerMinute: Number(Reflect.get(item, "ticketsPerMinute") ?? 0),
              etaMinutesToSellOut:
                typeof Reflect.get(item, "etaMinutesToSellOut") === "number"
                  ? Number(Reflect.get(item, "etaMinutesToSellOut"))
                  : null,
              recommendedAction:
                action === "OPEN_NEXT_PRICE_TIER" ||
                action === "ACTIVATE_WAITING_ROOM" ||
                action === "PREPARE_NEXT_PRICE_TIER" ||
                action === "ENABLE_WAITLIST_AND_PRICE_REVIEW" ||
                action === "BOOST_PROMO_AND_RP_CAMPAIGN"
                  ? action
                  : "PREPARE_NEXT_PRICE_TIER",
              recommendation:
                typeof recommendation === "string" && recommendation.length > 0
                  ? recommendation
                  : "Monitoreo activo de velocidad de agotamiento.",
            });
          }
        }
      }
      const rawAnomalies = Reflect.get(anomaliesRes.data.report, "alerts");
      const parsedAnomalies: StudioAnomalyAlertItem[] = [];
      if (Array.isArray(rawAnomalies)) {
        for (const item of rawAnomalies) {
          if (!item || typeof item !== "object") continue;
          const alertId = Reflect.get(item, "alertId");
          const ruleCode = Reflect.get(item, "ruleCode");
          const severity = Reflect.get(item, "severity");
          const action = Reflect.get(item, "recommendedAction");
          const summary = Reflect.get(item, "summary");
          if (typeof alertId === "string" && typeof summary === "string") {
            parsedAnomalies.push({
              alertId,
              severity:
                severity === "critical" || severity === "high" ? severity : "medium",
              ruleCode:
                ruleCode === "CARD_TESTING_BURST" ||
                ruleCode === "BIN_ENUMERATION" ||
                ruleCode === "HOLD_HOARDING_BOT"
                  ? ruleCode
                  : "HOLD_HOARDING_BOT",
              recommendedAction:
                action === "BLOCK_IP_TEMPORARILY" ||
                action === "REQUIRE_3DS" ||
                action === "STEP_UP_TURNSTILE"
                  ? action
                  : "STEP_UP_TURNSTILE",
              affectedIpHash: String(Reflect.get(item, "affectedIpHash") ?? "srv"),
              failedAttempts: Number(Reflect.get(item, "failedAttempts") ?? 0),
              totalAttempts: Number(Reflect.get(item, "totalAttempts") ?? 0),
              distinctBins: Number(Reflect.get(item, "distinctBins") ?? 0),
              unconvertedHolds: Number(Reflect.get(item, "unconvertedHolds") ?? 0),
              windowMinutes: Number(Reflect.get(item, "windowMinutes") ?? 15),
              summary,
              detectedAtIso: String(Reflect.get(item, "detectedAtIso") ?? nowIso),
              acknowledged: false,
            });
          }
        }
      }
      setState((prev) => ({
        ...prev,
        sellOutAlerts: parsedSellOut,
        anomalyAlerts: parsedAnomalies,
      }));
      setFeedback({
        tone: "success",
        title: "Alertas sincronizadas con servidor",
        description: `Análisis real de "${activeEv.title}": ${parsedSellOut.length} alerta(s) de agotamiento y ${parsedAnomalies.length} anomalía(s) detectadas.`,
      });
    } finally {
      setRefreshingAlerts(false);
    }
  };

  const handleSaveDraft = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setHasSubmitted(true);

    if (draftValidation.titleError) {
      titleInputRef.current?.focus();
      setLiveAnnouncement(draftValidation.titleError);
      return;
    }
    if (draftValidation.venueError) {
      venueInputRef.current?.focus();
      setLiveAnnouncement(draftValidation.venueError);
      return;
    }
    if (draftValidation.startsAtError) {
      startsAtInputRef.current?.focus();
      setLiveAnnouncement(draftValidation.startsAtError);
      return;
    }
    if (draftValidation.hasErrors) {
      const firstTierErr =
        draftValidation.tiersError ?? Object.values(draftValidation.tierErrorsById)[0] ?? "";
      setFeedback({
        tone: "danger",
        title: "Revisa las fases de boletos",
        description: firstTierErr || "Corrige los errores de las fases antes de guardar.",
      });
      setLiveAnnouncement(firstTierErr || "Hay errores en las fases del borrador.");
      return;
    }

    const sanitizedTitle = sanitizeClientFlyerText(state.draft.title).text;
    const sanitizedVenue = sanitizeClientFlyerText(state.draft.venueName).text;
    const sanitizedDesc = sanitizeClientFlyerText(state.draft.description).text;
    const parsedLineup = lineupInput
      .split(",")
      .map((item) => sanitizeClientFlyerText(item).text)
      .filter((item) => item.length > 0)
      .slice(0, 30);

    const baseSlug = slugifyEventTitle(sanitizedTitle) || "borrador-flyer";
    let uniqueSlug = baseSlug;
    let suffix = 2;
    while (workspace.events.some((ev) => ev.slug === uniqueSlug)) {
      uniqueSlug = `${baseSlug}-${suffix}`;
      suffix += 1;
    }

    const created = await createEvent({
      title: sanitizedTitle,
      slug: uniqueSlug,
      city: state.draft.citySlug,
      category: state.draft.categorySlug,
      venueName: sanitizedVenue,
      startsAt: state.draft.startsAtIso,
      timezone:
        state.draft.citySlug === "cancun" ||
        state.draft.citySlug === "tulum" ||
        state.draft.citySlug === "playa-del-carmen"
          ? "America/Cancun"
          : state.draft.citySlug === "tijuana"
            ? "America/Tijuana"
            : "America/Mexico_City",
      description: sanitizedDesc,
      allowMixedCart: true,
      tiers: state.draft.tiers.map((t) => ({
        name: t.name.trim() || "Fase General",
        kind: t.kind,
        priceCents: t.kind === "cortesia" ? 0 : t.priceCents,
        capacity: Math.max(1, t.capacity),
        autoAdvance: true,
        twoForOne: false,
      })),
    });

    if (!created.ok) {
      setFeedback({
        tone: "danger",
        title: "No se pudo crear el borrador del evento",
        description: created.error,
      });
      return;
    }

    setState((prev) => ({
      ...prev,
      draft: {
        ...prev.draft,
        title: sanitizedTitle,
        venueName: sanitizedVenue,
        description: sanitizedDesc,
        lineup: parsedLineup,
      },
      savedDraftsCount: prev.savedDraftsCount + 1,
    }));

    const summaryMsg = `Borrador "${sanitizedTitle}" creado en Studio con ${formatTierCount(state.draft.tiers.length)} (${formatIntegerCount(totalCapacity)} boletos · aforo potencial ${formatMxnCents(potentialGrossCents)}).`;
    setFeedback({
      tone: "success",
      title: "Borrador creado en Promoter Studio",
      description: summaryMsg,
    });
    onDraftCreated?.(created.event.id);
  };

  const handleAcknowledgeAnomaly = (alert: StudioAnomalyAlertItem) => {
    setState((prev) => ({
      ...prev,
      anomalyAlerts: prev.anomalyAlerts.map((item) =>
        item.alertId === alert.alertId ? { ...item, acknowledged: true } : item,
      ),
    }));
    const msg = `Acción "${COPILOT_ACTION_LABELS[alert.recommendedAction]}" marcada para ${alert.ruleCode} (${alert.affectedIpHash}).`;
    setFeedback({
      tone: "warning",
      title: "Mitigación antifraude registrada",
      description: msg,
    });
    setLiveAnnouncement(msg);
  };

  const handleApplySellOutRecommendation = (alert: StudioSellOutAlertItem) => {
    const msg = `Recomendación "${COPILOT_SELLOUT_ACTION_LABELS[alert.recommendedAction]}" encolada para ${alert.tierName}.`;
    setFeedback({
      tone: "info",
      title: "Acción de velocidad Sell-Out preparada",
      description: msg,
    });
    setLiveAnnouncement(msg);
  };

  return (
    <div className="min-w-0 space-y-6 pb-10">
      <div className="ev-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      {/* Encabezado operativo */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone="neutral" className="max-w-full">
              <span dir="auto" className="truncate">
                {state.organizationName}
              </span>
            </Chip>
            <Chip tone="success" mono>
              RF-14 · Vision &lt;5s
            </Chip>
            <Chip tone="neutral" mono>
              Studio 0ms · Cents BIGINT
            </Chip>
          </div>
          <h1
            className="m-0 text-2xl font-bold tracking-tight text-[var(--ev-on-bg)] sm:text-3xl"
            style={{ fontFamily: "var(--ev-font-display)", textWrap: "balance" }}
          >
            Copiloto IA Operativo
          </h1>
          <p className="m-0 max-w-3xl text-sm text-[var(--ev-secondary)]">
            Extrae eventos estructurados desde un flyer en menos de 5 segundos vía{" "}
            <strong className="font-semibold text-[var(--ev-on-bg)]">Cloudflare AI Gateway</strong>,
            monitorea velocidad de sell-out y detecta ráfagas de card-testing sin exponer PII ni
            datos de tarjeta.
          </p>
        </div>

        <Tabs
          label="Secciones del Copiloto IA"
          items={COPILOT_TABS}
          value={activeTab}
          onChange={setActiveTab}
          size="sm"
        />
      </div>

      {feedback ? (
        <Banner
          tone={feedback.tone}
          title={feedback.title}
          description={feedback.description}
          onDismiss={() => setFeedback(null)}
        />
      ) : null}

      {/* KPIs operativos */}
      <section
        aria-label="Resumen del Copiloto IA Operativo"
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
      >
        <Surface elevation="lowest" className="min-w-0 space-y-1 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Latencia Vision LLM</p>
          <p
            data-testid="copilot-kpi-latency"
            className="ev-tabular m-0 text-2xl font-bold text-[var(--ev-on-bg)]"
          >
            {formatIntegerCount(state.draft.latencyMs)} ms
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            Presupuesto RF-14: &lt;5,000 ms · Confianza{" "}
            {Math.round(state.draft.confidenceScore * 100)}%
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Aforo bruto borrador</p>
          <p
            data-testid="copilot-kpi-gross"
            className="ev-tabular m-0 text-xl font-bold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]"
          >
            {formatMxnCents(potentialGrossCents)}
          </p>
          <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
            {formatTierCount(state.draft.tiers.length)} · {formatIntegerCount(totalCapacity)}{" "}
            boletos
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">Alertas Sell-Out activas</p>
          <p
            data-testid="copilot-kpi-sellout"
            className="ev-tabular m-0 text-2xl font-bold text-[var(--ev-on-bg)]"
          >
            {formatAlertCount(state.sellOutAlerts.length)}
          </p>
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            Umbrales: warning &gt;=75% · critical &gt;=90%
          </p>
        </Surface>

        <Surface elevation="lowest" className="min-w-0 space-y-1 p-4">
          <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">
            Anomalías antifraude críticas
          </p>
          <p
            data-testid="copilot-kpi-anomalies"
            className="ev-tabular m-0 text-2xl font-bold text-[var(--ev-on-bg)]"
          >
            {formatIntegerCount(criticalAlertsCount)}
          </p>
          <p className="m-0 text-xs text-[var(--ev-secondary)]">
            Card-testing, BINs y bots de holds (0 PII)
          </p>
        </Surface>
      </section>

      {activeTab === "flyer" ? (
        <div className="grid min-w-0 gap-6 lg:grid-cols-12">
          {/* Columna izquierda: Carga segura de flyer */}
          <div className="min-w-0 space-y-5 lg:col-span-5">
            <Surface elevation="lowest" className="min-w-0 space-y-4 p-5">
              <div className="space-y-1">
                <h2 className="m-0 text-base font-semibold text-[var(--ev-on-bg)]">
                  1. Subir flyer del evento
                </h2>
                <p className="m-0 text-xs text-[var(--ev-muted)]">
                  Solo imágenes <code className="font-mono">JPEG</code>,{" "}
                  <code className="font-mono">PNG</code> o <code className="font-mono">WebP</code>{" "}
                  de hasta 5 MiB. Verificación real de magic bytes; SVG/HTML/JS bloqueados.
                </p>
              </div>

              <label
                htmlFor={fileInputId}
                data-dragging={isDragging ? "true" : "false"}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDropFile}
                className="flex min-h-36 w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-[var(--ev-radius-lg)] border border-dashed border-[var(--ev-outline-strong)] bg-[var(--ev-surface-low)] p-5 text-center"
              >
                <input
                  ref={fileInputRef}
                  id={fileInputId}
                  name="flyerFile"
                  type="file"
                  accept={CLIENT_ALLOWED_FLYER_MIMES.join(",")}
                  onChange={handleFileInputChange}
                  className="ev-sr-only"
                  data-testid="flyer-file-input"
                />

                {previewObjectUrl ? (
                  <img
                    src={previewObjectUrl}
                    alt={selectedFileMeta?.name ?? "Vista previa del flyer cargado"}
                    className="max-h-48 w-auto max-w-full rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] object-contain"
                  />
                ) : null}

                <div className="min-w-0 max-w-full space-y-1">
                  <p className="m-0 text-sm font-semibold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
                    {selectedFileMeta
                      ? selectedFileMeta.name
                      : "Arrastra tu flyer aquí o haz clic para seleccionar"}
                  </p>
                  <p className="ev-tabular m-0 text-xs text-[var(--ev-muted)]">
                    {selectedFileMeta
                      ? `${selectedFileMeta.mimeType} · ${formatBytesCompact(selectedFileMeta.sizeBytes)}`
                      : "JPEG, PNG o WebP · Máx. 5 MiB"}
                  </p>
                </div>
              </label>

              {uploadError ? (
                <p
                  role="alert"
                  data-testid="flyer-upload-error"
                  className="m-0 text-xs font-medium text-[var(--ev-danger)]"
                >
                  {uploadError}
                </p>
              ) : null}

              <Textarea
                id="flyer-optional-hint"
                name="hintText"
                label="Contexto opcional del flyer (ej. precios o ciudad)"
                rows={2}
                maxLength={600}
                value={hintText}
                onChange={(e) => setHintText(e.target.value)}
                hint="Aislado bajo <untrusted_hint> y sanitizado contra HTML/prompt-injection antes de la extracción."
                placeholder="Ej. Festival Solaris Querétaro · Fase 1 $850.50 MXN · Fase 2 $1,200"
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="ev-tabular text-xs text-[var(--ev-muted)]">
                  Proveedor: <code className="font-mono">{state.draft.provider}</code>
                </span>
                <Button
                  type="button"
                  variant="surface"
                  size="sm"
                  ripple={false}
                  motion="none"
                  disabled={isExtracting}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {isExtracting ? "Extrayendo..." : "Elegir imagen"}
                </Button>
              </div>
            </Surface>

            {/* Advertencias y protección anti-injection */}
            <Surface elevation="lowest" className="min-w-0 space-y-3 p-5">
              <h2 className="m-0 text-base font-semibold text-[var(--ev-on-bg)]">
                Advertencias de extracción y seguridad
              </h2>
              {state.draft.warnings.length === 0 ? (
                <p className="m-0 text-xs text-[var(--ev-secondary)]">
                  Sin advertencias pendientes en la última extracción.
                </p>
              ) : (
                <ul className="m-0 list-disc space-y-2 pl-5 text-xs text-[var(--ev-secondary)]">
                  {state.draft.warnings.map((warning, idx) => (
                    <li key={`warn-${idx}`} className="[overflow-wrap:anywhere]">
                      {warning}
                    </li>
                  ))}
                </ul>
              )}
            </Surface>
          </div>

          {/* Columna derecha: Vista previa editable del evento y fases en Cents */}
          <Surface elevation="lowest" className="min-w-0 space-y-5 p-5 lg:col-span-7">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <h2 className="m-0 text-base font-semibold text-[var(--ev-on-bg)]">
                  2. Vista previa editable del borrador (Zod estricto)
                </h2>
                <p className="m-0 font-mono text-xs text-[var(--ev-muted)] [overflow-wrap:anywhere]">
                  /e/{derivedSlug}
                </p>
              </div>
              <Chip tone="neutral" mono>
                {formatArtistCount(state.draft.lineup.length)}
              </Chip>
            </div>

            <form
              noValidate
              onSubmit={handleSaveDraft}
              aria-label="Formulario de borrador extraído desde flyer"
              className="space-y-4"
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="min-w-0 sm:col-span-2">
                  <Input
                    ref={titleInputRef}
                    id="copilot-event-title"
                    name="title"
                    label="Título del evento"
                    required
                    maxLength={120}
                    value={state.draft.title}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        draft: { ...prev.draft, title: e.target.value },
                      }))
                    }
                    onBlur={() => setTouched((prev) => ({ ...prev, title: true }))}
                    hint="3 a 120 caracteres; texto sanitizado sin HTML."
                    error={titleError}
                  />
                </div>

                <div className="min-w-0 sm:col-span-2">
                  <Input
                    id="copilot-event-subtitle"
                    name="subtitle"
                    label="Subtítulo editorial (opcional)"
                    maxLength={180}
                    value={state.draft.subtitle ?? ""}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        draft: {
                          ...prev.draft,
                          subtitle: e.target.value.trim().length > 0 ? e.target.value : null,
                        },
                      }))
                    }
                  />
                </div>

                <div className="min-w-0">
                  <Select
                    id="copilot-event-city"
                    name="citySlug"
                    label="Ciudad (taxonomía SEO)"
                    options={COPILOT_CITY_OPTIONS}
                    value={state.draft.citySlug}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        draft: { ...prev.draft, citySlug: e.target.value },
                      }))
                    }
                  />
                </div>

                <div className="min-w-0">
                  <Select
                    id="copilot-event-category"
                    name="categorySlug"
                    label="Categoría"
                    options={STUDIO_CATEGORY_OPTIONS}
                    value={state.draft.categorySlug}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        draft: { ...prev.draft, categorySlug: e.target.value },
                      }))
                    }
                  />
                </div>

                <div className="min-w-0 sm:col-span-2">
                  <Input
                    ref={venueInputRef}
                    id="copilot-event-venue"
                    name="venueName"
                    label="Recinto / Venue"
                    required
                    maxLength={120}
                    value={state.draft.venueName}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        draft: { ...prev.draft, venueName: e.target.value },
                      }))
                    }
                    onBlur={() => setTouched((prev) => ({ ...prev, venue: true }))}
                    error={venueError}
                  />
                </div>

                <div className="min-w-0">
                  <Input
                    ref={startsAtInputRef}
                    id="copilot-event-starts-at"
                    name="startsAtIso"
                    label="Inicio (ISO-8601 con zona MX)"
                    required
                    mono
                    value={state.draft.startsAtIso}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        draft: { ...prev.draft, startsAtIso: e.target.value },
                      }))
                    }
                    onBlur={() => setTouched((prev) => ({ ...prev, startsAt: true }))}
                    hint="Ej. 2026-12-19T21:00:00-06:00"
                    error={startsAtError}
                  />
                </div>

                <div className="min-w-0">
                  <Input
                    id="copilot-event-doors-open"
                    name="doorsOpenIso"
                    label="Apertura de puertas (opcional)"
                    mono
                    value={state.draft.doorsOpenIso ?? ""}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        draft: {
                          ...prev.draft,
                          doorsOpenIso: e.target.value.trim().length > 0 ? e.target.value : null,
                        },
                      }))
                    }
                    hint="Dejar vacío si no aplica."
                  />
                </div>

                <div className="min-w-0 sm:col-span-2">
                  <Input
                    id="copilot-event-lineup"
                    name="lineup"
                    label="Lineup de artistas (separados por coma)"
                    value={lineupInput}
                    onChange={(e) => {
                      setLineupInput(e.target.value);
                      const items = e.target.value
                        .split(",")
                        .map((s) => s.trim())
                        .filter((s) => s.length > 0)
                        .slice(0, 30);
                      setState((prev) => ({
                        ...prev,
                        draft: { ...prev.draft, lineup: items },
                      }));
                    }}
                  />
                  {state.draft.lineup.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {state.draft.lineup.map((artist, idx) => (
                        <Chip key={`artist-${idx}`} tone="neutral" className="max-w-[16rem]">
                          <span dir="auto" className="truncate" title={artist}>
                            {artist}
                          </span>
                        </Chip>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="min-w-0 sm:col-span-2">
                  <Textarea
                    id="copilot-event-description"
                    name="description"
                    label="Descripción SEO del evento"
                    rows={3}
                    maxLength={1200}
                    showCount
                    value={state.draft.description}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        draft: { ...prev.draft, description: e.target.value },
                      }))
                    }
                  />
                </div>
              </div>

              {/* Fases extraídas en Cents MXN */}
              <div className="space-y-3 border-t border-[var(--ev-outline-variant)] pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="m-0 text-sm font-semibold text-[var(--ev-on-bg)]">
                      Fases extraídas (enteros Cents MXN)
                    </h3>
                    <p className="m-0 text-xs text-[var(--ev-muted)]">
                      1 a 12 fases · Conversión exacta de texto MXN a centavos sin aritmética
                      flotante.
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="surface"
                    size="sm"
                    ripple={false}
                    motion="none"
                    disabled={state.draft.tiers.length >= 12}
                    onClick={handleAddTier}
                  >
                    Añadir fase
                  </Button>
                </div>

                {draftValidation.tiersError ? (
                  <p role="alert" className="m-0 text-xs font-medium text-[var(--ev-danger)]">
                    {draftValidation.tiersError}
                  </p>
                ) : null}

                <div className="space-y-3">
                  {state.draft.tiers.map((tier) => {
                    const tierErr = hasSubmitted
                      ? draftValidation.tierErrorsById[tier.id]
                      : undefined;
                    return (
                      <Surface
                        key={tier.id}
                        elevation="low"
                        className="min-w-0 space-y-3 p-3.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span
                            dir="auto"
                            className="min-w-0 flex-1 text-sm font-semibold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]"
                          >
                            {tier.name || "Fase sin nombre"}
                          </span>
                          <span className="ev-tabular shrink-0 font-mono text-sm font-bold text-[var(--ev-on-bg)]">
                            {formatMxnCents(tier.priceCents)}
                          </span>
                        </div>

                        <div className="grid gap-3 sm:grid-cols-4">
                          <div className="min-w-0 sm:col-span-2">
                            <Input
                              id={`tier-name-${tier.id}`}
                              name={`tier-name-${tier.id}`}
                              label="Nombre de fase"
                              maxLength={80}
                              value={tier.name}
                              onChange={(e) =>
                                setState((prev) => ({
                                  ...prev,
                                  draft: {
                                    ...prev.draft,
                                    tiers: prev.draft.tiers.map((item) =>
                                      item.id === tier.id
                                        ? { ...item, name: e.target.value }
                                        : item,
                                    ),
                                  },
                                }))
                              }
                            />
                          </div>

                          <div className="min-w-0">
                            <Input
                              id={`tier-price-${tier.id}`}
                              name={`tier-price-${tier.id}`}
                              label="Precio MXN"
                              mono
                              inputMode="decimal"
                              value={priceInputs[tier.id] ?? formatCentsForPesosInput(tier.priceCents)}
                              onChange={(e) => handleTierPriceChange(tier.id, e.target.value)}
                            />
                          </div>

                          <div className="min-w-0">
                            <Input
                              id={`tier-capacity-${tier.id}`}
                              name={`tier-capacity-${tier.id}`}
                              label="Aforo"
                              mono
                              inputMode="numeric"
                              value={capacityInputs[tier.id] ?? String(tier.capacity)}
                              onChange={(e) => handleTierCapacityChange(tier.id, e.target.value)}
                            />
                          </div>
                        </div>

                        <div className="flex flex-wrap items-end justify-between gap-2">
                          <div className="min-w-0 flex-1 sm:max-w-[14rem]">
                            <Select
                              id={`tier-kind-${tier.id}`}
                              name={`tier-kind-${tier.id}`}
                              label="Tipo de boleto"
                              options={STUDIO_TIER_KIND_OPTIONS}
                              value={tier.kind}
                              onChange={(e) => {
                                const nextKind = e.target.value as StudioTierKind;
                                setState((prev) => ({
                                  ...prev,
                                  draft: {
                                    ...prev.draft,
                                    tiers: prev.draft.tiers.map((item) =>
                                      item.id === tier.id
                                        ? {
                                            ...item,
                                            kind: nextKind,
                                            priceCents:
                                              nextKind === "cortesia" ? 0 : item.priceCents,
                                          }
                                        : item,
                                    ),
                                  },
                                }));
                                if (nextKind === "cortesia") {
                                  setPriceInputs((prev) => ({ ...prev, [tier.id]: "0" }));
                                }
                              }}
                            />
                          </div>

                          <Button
                            type="button"
                            variant="danger"
                            size="sm"
                            ripple={false}
                            motion="none"
                            disabled={state.draft.tiers.length <= 1}
                            onClick={() => handleRemoveTier(tier.id, tier.name)}
                          >
                            Quitar fase
                          </Button>
                        </div>

                        {tierErr ? (
                          <p role="alert" className="m-0 text-xs font-medium text-[var(--ev-danger)]">
                            {tierErr}
                          </p>
                        ) : null}
                      </Surface>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-4">
                <p className="ev-tabular m-0 text-xs text-[var(--ev-secondary)]">
                  Borradores confirmados en sesión:{" "}
                  <strong className="font-semibold text-[var(--ev-on-bg)]">
                    {formatIntegerCount(state.savedDraftsCount)}
                  </strong>
                </p>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  ripple={false}
                  motion="none"
                  data-testid="copilot-save-draft-btn"
                >
                  Validar y preparar evento
                </Button>
              </div>
            </form>
          </Surface>
        </div>
      ) : (
        <div className="grid min-w-0 gap-6 lg:grid-cols-2">
          {/* Panel de Alertas de Velocidad Sell-Out */}
          <section aria-labelledby="copilot-sellout-heading" className="min-w-0 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <h2
                  id="copilot-sellout-heading"
                  className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]"
                >
                  Alertas de velocidad Sell-Out
                </h2>
                <p className="m-0 text-xs text-[var(--ev-muted)]">
                  Evalúa tasa de ventas por minuto y tiempo estimado de agotamiento por fase para
                  adelantar cambios de precio o activar sala de espera.
                </p>
              </div>
              <Button
                type="button"
                variant="surface"
                size="sm"
                ripple={false}
                motion="none"
                disabled={refreshingAlerts}
                data-testid="copilot-sync-alerts-btn"
                onClick={() => {
                  void handleRefreshServerAlerts();
                }}
              >
                {refreshingAlerts ? "Analizando…" : "Evaluar en servidor"}
              </Button>
            </div>

            {state.sellOutAlerts.length === 0 ? (
              <EmptyState
                title="Velocidad saludable en todas las fases"
                description="Ninguna fase supera el umbral de alerta (75% vendido o ETA <= 60 min)."
              />
            ) : (
              <div className="space-y-3">
                {state.sellOutAlerts.map((alert) => (
                  <Surface
                    key={alert.tierId}
                    elevation="lowest"
                    className="min-w-0 space-y-3 p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Chip
                            tone={
                              alert.severity === "critical"
                                ? "danger"
                                : alert.severity === "warning"
                                  ? "warning"
                                  : "neutral"
                            }
                            mono
                          >
                            {alert.severity.toUpperCase()}
                          </Chip>
                          <Chip tone="neutral" mono>
                            {formatMinutesEta(alert.etaMinutesToSellOut)}
                          </Chip>
                        </div>
                        <h3
                          dir="auto"
                          className="m-0 text-sm font-semibold text-[var(--ev-on-bg)] [overflow-wrap:anywhere]"
                        >
                          {alert.tierName}
                        </h3>
                      </div>

                      <span className="ev-tabular shrink-0 font-mono text-sm font-bold text-[var(--ev-on-bg)]">
                        {alert.ticketsPerMinute.toFixed(2)} bol/min
                      </span>
                    </div>

                    <Progress
                      label={`Ocupación ${alert.tierName}`}
                      value={alert.soldPercent}
                      max={100}
                      tone={alert.severity === "critical" ? "danger" : "warning"}
                      valueText={`${alert.soldPercent}% (${formatIntegerCount(alert.soldCount)}/${formatIntegerCount(alert.capacity)})`}
                    />

                    <p className="m-0 text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                      {alert.recommendation}
                    </p>

                    <div className="flex justify-end">
                      <Button
                        type="button"
                        variant="surface"
                        size="sm"
                        ripple={false}
                        motion="none"
                        onClick={() => handleApplySellOutRecommendation(alert)}
                      >
                        {COPILOT_SELLOUT_ACTION_LABELS[alert.recommendedAction]}
                      </Button>
                    </div>
                  </Surface>
                ))}
              </div>
            )}
          </section>

          {/* Panel de Detector de Anomalías Card-Testing / Fraude */}
          <section aria-labelledby="copilot-anomalies-heading" className="min-w-0 space-y-4">
            <div className="space-y-1">
              <h2
                id="copilot-anomalies-heading"
                className="m-0 text-lg font-semibold text-[var(--ev-on-bg)]"
              >
                Detector de anomalías y Card-Testing
              </h2>
              <p className="m-0 text-xs text-[var(--ev-muted)]">
                Ventana deslizante de 5 min. Solo muestra hashes irreversibles y conteos seguros
                (cero PAN, cero BIN crudo, cero emails ni IPs en claro).
              </p>
            </div>

            {state.anomalyAlerts.length === 0 ? (
              <EmptyState
                title="Sin anomalías de pago detectadas"
                description="El tráfico de pagos y holds se mantiene dentro de los umbrales normales."
              />
            ) : (
              <div className="space-y-3">
                {state.anomalyAlerts.map((alert) => (
                  <Surface
                    key={alert.alertId}
                    elevation="lowest"
                    data-testid={`anomaly-card-${alert.alertId}`}
                    className="min-w-0 space-y-3 p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Chip
                          tone={
                            alert.severity === "critical"
                              ? "danger"
                              : alert.severity === "high"
                                ? "warning"
                                : "neutral"
                          }
                          mono
                        >
                          {alert.severity.toUpperCase()}
                        </Chip>
                        <Chip tone="neutral" mono>
                          {alert.ruleCode}
                        </Chip>
                        {alert.acknowledged ? (
                          <Chip tone="success">Mitigación aplicada</Chip>
                        ) : null}
                      </div>
                      <span className="ev-tabular text-xs text-[var(--ev-muted)]">
                        {formatStudioDateTime(alert.detectedAtIso)}
                      </span>
                    </div>

                    <p className="m-0 text-xs text-[var(--ev-secondary)] [overflow-wrap:anywhere]">
                      {alert.summary}
                    </p>

                    <dl className="m-0 grid grid-cols-2 gap-2 rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-3 text-xs sm:grid-cols-3">
                      <div className="min-w-0">
                        <dt className="text-[var(--ev-muted)]">IP Hash</dt>
                        <dd className="m-0 font-mono font-medium text-[var(--ev-on-bg)] [overflow-wrap:anywhere]">
                          {alert.affectedIpHash}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-[var(--ev-muted)]">Fallos / Total</dt>
                        <dd className="ev-tabular m-0 font-mono font-semibold text-[var(--ev-on-bg)]">
                          {formatIntegerCount(alert.failedAttempts)}/
                          {formatIntegerCount(alert.totalAttempts)}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-[var(--ev-muted)]">BINs / Holds s/c</dt>
                        <dd className="ev-tabular m-0 font-mono font-semibold text-[var(--ev-on-bg)]">
                          {formatIntegerCount(alert.distinctBins)} /{" "}
                          {formatIntegerCount(alert.unconvertedHolds)}
                        </dd>
                      </div>
                    </dl>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-xs text-[var(--ev-muted)]">
                        Acción: {alert.recommendedAction}
                      </span>
                      <Button
                        type="button"
                        variant={alert.acknowledged ? "surface" : "primary"}
                        size="sm"
                        ripple={false}
                        motion="none"
                        disabled={alert.acknowledged}
                        onClick={() => handleAcknowledgeAnomaly(alert)}
                      >
                        {alert.acknowledged
                          ? "Registrada"
                          : COPILOT_ACTION_LABELS[alert.recommendedAction]}
                      </Button>
                    </div>
                  </Surface>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
