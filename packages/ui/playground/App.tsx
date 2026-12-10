import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Bell,
  Calendar as CalendarIcon,
  Check,
  Copy,
  CreditCard,
  Flame,
  Globe,
  KeyRound,
  LayoutGrid,
  Link2,
  LogOut,
  MapPin,
  MessageCircle,
  Monitor,
  MoreHorizontal,
  Music,
  Palette,
  QrCode,
  Rocket,
  Search,
  Send,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Ticket,
  Trash2,
  TrendingUp,
  User,
  Wallet,
  Zap,
} from "lucide-react";
import {
  ActivityItem,
  AmbientBackground,
  AppearancePicker,
  AuthButton,
  Avatar,
  AvatarGroup,
  Banner,
  BrandLogo,
  Breadcrumb,
  Button,
  Calendar,
  CashlessBalance,
  Checkbox,
  Chip,
  ChoiceGroup,
  CopyButton,
  Countdown,
  DataTable,
  DateBadge,
  Details,
  Dialog,
  Divider,
  EmptyState,
  EventMetaRow,
  FeeBreakdown,
  FileDropzone,
  FilterPanel,
  FlowIn,
  HeroFlyer,
  HoldConfirmButton,
  IconSwapButton,
  Input,
  Kbd,
  Lightbox,
  MobileDock,
  NavRail,
  OrganizerPill,
  Pagination,
  PhoneInput,
  PopoverMenu,
  PosterCard,
  ProfileHeaderCard,
  Progress,
  QrActionCard,
  ScrollRail,
  SearchBar,
  SeatGrid,
  SeatLegend,
  Select,
  SiteFooter,
  SkeletonHost,
  Slider,
  SlotText,
  SplitButton,
  StatCard,
  StepIndicator,
  Stepper,
  StickyActionBar,
  StoreBadge,
  Surface,
  Switch,
  Tabs,
  Textarea,
  TicketPass,
  TicketTierRow,
  TimeField,
  Toaster,
  Tooltip,
  TopNavbar,
  TrustTierBadge,
  toast,
  type ButtonAsyncState,
  type ModalAnimationVariant,
  type SeatItem,
  type SeatRowData,
  type TicketPassStatus,
} from "../src";

const HERO_SLIDES = [
  { top: "Vendes hoy,", bottom: "cobras hoy." },
  { top: "Tus boletos", bottom: "en un toque." },
  { top: "Cashless QR", bottom: "sin pulseras." },
] as const;

type NavSection = "discover" | "tickets" | "studio" | "appearance";
type PayMethod = "spei" | "apple_pay" | "mp";
type CitySlug = "cdmx" | "qro" | "gdl" | "mty" | "tulum";
type DatasetMode = "demo" | "worst" | "empty";

const MXN_FORMATTER = new Intl.NumberFormat("es-MX", {
  style: "currency",
  currency: "MXN",
  minimumFractionDigits: 2,
});

function formatMxn(cents: number): string {
  return `${MXN_FORMATTER.format(cents / 100)} MXN`;
}

function computeTotalsCents(unitCents: number, qty: number, method: PayMethod) {
  if (qty <= 0) {
    return {
      subtotal: 0,
      platformFee: 0,
      gatewayFee: 0,
      vat: 0,
      total: 0,
      feeLabel: "Sin selección",
      savingLabel: "Selecciona boletos",
    };
  }
  const subtotal = unitCents * qty;
  const platformFee = Math.round((subtotal * 5) / 100) + 500 * qty;
  const gatewayFee =
    method === "spei"
      ? 700
      : method === "apple_pay"
        ? Math.round(((subtotal + platformFee) * 36) / 1000) + 300
        : Math.round(((subtotal + platformFee) * 349) / 10000) + 400;
  const vat = Math.round(((platformFee + gatewayFee) * 16) / 100);
  const total = subtotal + platformFee + gatewayFee + vat;

  const cardGateway = Math.round(((subtotal + platformFee) * 36) / 1000) + 300;
  const cardTotal =
    subtotal + platformFee + cardGateway + Math.round(((platformFee + cardGateway) * 16) / 100);
  const speiSaving = Math.max(0, cardTotal - total);

  const feeLabel =
    method === "spei"
      ? "SPEI fijo $7 + IVA"
      : method === "apple_pay"
        ? "Stripe 3.6% + $3 + IVA"
        : "Mercado Pago Split";

  const savingLabel =
    method === "spei"
      ? `Ahorras ${MXN_FORMATTER.format(speiSaving / 100)}`
      : method === "apple_pay"
        ? "1-Tap FaceID"
        : "MSI / Saldo MP";

  return { subtotal, platformFee, gatewayFee, vat, total, feeLabel, savingLabel };
}

function readInitialDataset(): DatasetMode {
  if (typeof window === "undefined") return "demo";
  const raw = new URLSearchParams(window.location.search).get("data");
  if (raw === "worst" || raw === "empty") return raw;
  return "demo";
}

const FIXTURES: Record<
  DatasetMode,
  {
    eventTitle: string;
    venueChip: string;
    dateLine: string;
    urgencyChip: string;
    soldPct: number;
    unitCents: number;
    defaultQty: number;
    ticketsBadge: number;
    email: string;
    cityLabel: string;
    userName: string;
    month: string;
    day: number;
    organizers: ReadonlyArray<{ id: string; name: string }>;
  }
> = {
  demo: {
    eventTitle: "Afrodise Helipad · Vivo Sessions",
    venueChip: "CDMX · Helipad",
    dateLine: "Sáb 18 Dic · 10:00 PM · Fase 2",
    urgencyChip: "Últimos 12",
    soldPct: 88,
    unitCents: 100_000,
    defaultQty: 1,
    ticketsBadge: 2,
    email: "sofia@eventos.now",
    cityLabel: "CDMX",
    userName: "Sofía Mendoza",
    month: "DIC",
    day: 18,
    organizers: [
      { id: "org-1", name: "Vivo Sessions" },
      { id: "org-2", name: "Afrodise MX" },
      { id: "org-3", name: "Helipad Collective" },
    ],
  },
  worst: {
    eventTitle:
      "Festival Internacional de Música Electrónica y Artes Audiovisuales Contemporáneas — Edición Aniversario",
    venueChip: "Zona Metropolitana CDMX · Foro Sol / Estadio GNP Seguros Acceso Norte",
    dateLine: "Vie 29 Nov – Dom 1 Dic · 21:30 CST (America/Mexico_City) · Fase VIP All-Access",
    urgencyChip: "Últimos 1,284 disponibles",
    soldPct: 97,
    unitCents: 450_000,
    defaultQty: 8,
    ticketsBadge: 1284,
    email: "aleksandra.wisniewska-kowalczyk@productora-independiente-norte-cdmx.example.com",
    cityLabel: "Ciudad de México (Área Metropolitana)",
    userName: "Aleksandra Wiśniewska-Kowalczyk III",
    month: "NOV",
    day: 29,
    organizers: [
      { id: "org-1", name: "Aleksandra Wiśniewska-Kowalczyk III" },
      { id: "org-2", name: "Jo" },
      { id: "org-3", name: "🎧 Colectivo Norte" },
      { id: "org-4", name: "Productora Independiente Sur" },
      { id: "org-5", name: "Estadio GNP" },
      { id: "org-6", name: "AudioLab MX" },
    ],
  },
  empty: {
    eventTitle: "Sesión Privada · Sin boletos seleccionados",
    venueChip: "Querétaro · Centro",
    dateLine: "Próximamente · Lista de espera abierta",
    urgencyChip: "0 seleccionados",
    soldPct: 0,
    unitCents: 65_000,
    defaultQty: 0,
    ticketsBadge: 0,
    email: "",
    cityLabel: "Querétaro",
    userName: "Jo",
    month: "ENE",
    day: 30,
    organizers: [{ id: "org-1", name: "Jair Bonilla" }],
  },
};

function createPosterDataUri(hueA: number, hueB: number, glyph: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="hsl(${hueA},68%,28%)"/><stop offset="100%" stop-color="hsl(${hueB},74%,14%)"/></linearGradient><radialGradient id="r" cx="72%" cy="28%" r="58%"><stop offset="0%" stop-color="hsl(${hueA},88%,62%)" stop-opacity="0.55"/><stop offset="100%" stop-color="transparent"/></radialGradient></defs><rect width="640" height="360" fill="url(#g)"/><rect width="640" height="360" fill="url(#r)"/><text x="50%" y="48%" text-anchor="middle" fill="rgba(255,255,255,0.16)" font-family="sans-serif" font-size="108" font-weight="800" letter-spacing="-4">${glyph}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const DEMO_POSTERS = [
  {
    id: "p1",
    title: "Aaron Sevilla + Mijangos @ Querétaro",
    dateLabel: "Sáb 30 Ene · 3:00 PM",
    venue: "Triacanthos Vinícola",
    city: "Querétaro",
    badge: "Hype",
    accent: "#00c853",
    imageSrc: createPosterDataUri(146, 178, "VIVO"),
  },
  {
    id: "p2",
    title: "@Villaseñor All Night Long",
    dateLabel: "Sáb 19 Dic · 8:00 PM",
    venue: "Secret Parking · Angelópolis",
    city: "Puebla",
    badge: "Últimos 14",
    accent: "#38bdf8",
    imageSrc: createPosterDataUri(204, 248, "ALL NIGHT"),
  },
  {
    id: "p3",
    title: "Human Fest 2027 — Sunset Sessions",
    dateLabel: "Sáb 27 Mar · 1:00 PM",
    venue: "Vinícola Triacanthos",
    city: "Querétaro",
    badge: "Fase 1",
    accent: "#fb7185",
    imageSrc: createPosterDataUri(348, 22, "HUMAN"),
  },
  {
    id: "p4",
    title: "Danna Godel · Tempo Live Set",
    dateLabel: "Jue 10 Dic · 10:00 PM",
    venue: "Terraza Roma Norte",
    city: "CDMX",
    badge: "Cashless QR",
    accent: "#34d399",
    imageSrc: undefined, // Demuestra fallback graceful AmbientBackground
  },
] as const;

const INITIAL_SEAT_ROWS: readonly SeatRowData[] = [
  {
    rowLabel: "A",
    seats: [
      { id: "A-1", row: "A", number: 1, status: "available" },
      { id: "A-2", row: "A", number: 2, status: "available" },
      { id: "A-3", row: "A", number: 3, status: "selected" },
      { id: "A-4", row: "A", number: 4, status: "selected" },
      null,
      { id: "A-5", row: "A", number: 5, status: "held" },
      { id: "A-6", row: "A", number: 6, status: "held" },
      { id: "A-7", row: "A", number: 7, status: "available" },
      { id: "A-8", row: "A", number: 8, status: "available" },
    ],
  },
  {
    rowLabel: "B",
    seats: [
      { id: "B-1", row: "B", number: 1, status: "unavailable" },
      { id: "B-2", row: "B", number: 2, status: "unavailable" },
      { id: "B-3", row: "B", number: 3, status: "available" },
      { id: "B-4", row: "B", number: 4, status: "available" },
      null,
      { id: "B-5", row: "B", number: 5, status: "available" },
      { id: "B-6", row: "B", number: 6, status: "available" },
      { id: "B-7", row: "B", number: 7, status: "unavailable" },
      { id: "B-8", row: "B", number: 8, status: "available" },
    ],
  },
  {
    rowLabel: "C",
    seats: [
      { id: "C-1", row: "C", number: 1, status: "available" },
      { id: "C-2", row: "C", number: 2, status: "available" },
      { id: "C-3", row: "C", number: 3, status: "available" },
      { id: "C-4", row: "C", number: 4, status: "held" },
      null,
      { id: "C-5", row: "C", number: 5, status: "available" },
      { id: "C-6", row: "C", number: 6, status: "available" },
      { id: "C-7", row: "C", number: 7, status: "available" },
      { id: "C-8", row: "C", number: 8, status: "unavailable" },
    ],
  },
];

export function App() {
  const [dataset, setDataset] = useState<DatasetMode>(readInitialDataset);
  const fx = FIXTURES[dataset];

  const [activeNav, setActiveNav] = useState<NavSection>("discover");
  const [heroIndex, setHeroIndex] = useState(0);
  const [heroDir, setHeroDir] = useState<"up" | "down">("up");

  const [qty, setQty] = useState<number>(fx.defaultQty);
  const [city, setCity] = useState<CitySlug>("cdmx");
  const [timezone, setTimezone] = useState("America/Mexico_City");
  const [payMethod, setPayMethod] = useState<PayMethod>("spei");
  const [catalogTab, setCatalogTab] = useState<"tickets" | "tables" | "cashless">("tickets");
  const [studioTab, setStudioTab] = useState<"account" | "org" | "gateways">("account");

  const [email, setEmail] = useState(fx.email);
  const [otp, setOtp] = useState("482910");
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [morphActive, setMorphActive] = useState(true);
  const [payLoading, setPayLoading] = useState(false);

  const [whatsappOptIn, setWhatsappOptIn] = useState(true);
  const [mixedCart, setMixedCart] = useState(true);
  const [faceValueResale, setFaceValueResale] = useState(false);
  const [showSkeleton, setShowSkeleton] = useState(false);
  const [holdSeconds, setHoldSeconds] = useState(522);

  const [modalOpen, setModalOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [flowKey, setFlowKey] = useState(0);

  // Laboratorio de físicas devand-ui (modales con originEl, async button)
  const [asyncBtnState, setAsyncBtnState] = useState<ButtonAsyncState>("idle");
  const [modalLabOpen, setModalLabOpen] = useState(false);
  const [modalLabAnim, setModalLabAnim] = useState<ModalAnimationVariant>("spring-pop");
  const [modalLabOrigin, setModalLabOrigin] = useState<HTMLElement | null>(null);
  const [modalLabPlacement, setModalLabPlacement] = useState<"center" | "sheet">("center");
  const [modalLabVariant, setModalLabVariant] = useState<"default" | "danger">("default");
  const [lightboxOrigin, setLightboxOrigin] = useState<HTMLElement | null>(null);

  const openModalLab = (
    anim: ModalAnimationVariant,
    origin: HTMLElement | null,
    opts?: { placement?: "center" | "sheet"; variant?: "default" | "danger" },
  ) => {
    setModalLabAnim(anim);
    setModalLabOrigin(origin);
    setModalLabPlacement(opts?.placement ?? (anim === "sheet-slide" ? "sheet" : "center"));
    setModalLabVariant(opts?.variant ?? (anim === "danger-pop" ? "danger" : "default"));
    setModalLabOpen(true);
  };

  const triggerAsyncButton = () => {
    if (asyncBtnState !== "idle") return;
    setAsyncBtnState("loading");
    window.setTimeout(() => {
      setAsyncBtnState("success");
      toast({ title: "Fase publicada al instante", description: "0 px de layout shift en el botón.", tone: "success" });
      window.setTimeout(() => setAsyncBtnState("idle"), 1600);
    }, 850);
  };

  // Estado de los primitivos replicados de shows.link al estilo Stepbro
  const [searchQuery, setSearchQuery] = useState("");
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [termsError, setTermsError] = useState<string | undefined>(undefined);
  const [promoterStep, setPromoterStep] = useState(1);
  const [selectedSeats, setSelectedSeats] = useState<readonly string[]>(["A-3", "A-4"]);

  // Estado de la suite completa (45 primitivos: Phone, Textarea, Dropzone, Lightbox, Slider, Studio, Calendar, Wallet)
  const [phone, setPhone] = useState("+525512345678");
  const [bio, setBio] = useState("Productora independiente de música electrónica en CDMX y Querétaro.");
  const [uploadedFile, setUploadedFile] = useState<File | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [showCheckoutBanner, setShowCheckoutBanner] = useState(true);
  const [feeSimPrice, setFeeSimPrice] = useState(1200);
  const [eventDate, setEventDate] = useState<string | null>("2026-12-18");
  const [eventTime, setEventTime] = useState("22:00");
  const [tableSelected, setTableSelected] = useState<string[]>(["ord-1"]);
  const [tablePage, setTablePage] = useState(1);
  const [passStatus, setPassStatus] = useState<TicketPassStatus>("valid");

  // Estado de componentes shows.link Desktop & Móvil (Secciones 10-12)
  const [previewViewport, setPreviewViewport] = useState<"desktop" | "mobile">("desktop");
  const [navSignedIn, setNavSignedIn] = useState(true);
  const [selectedFilter, setSelectedFilter] = useState("all");
  const [heroFit, setHeroFit] = useState<"cover" | "contain">("cover");
  const [vipQty, setVipQty] = useState(1);
  const [earlyQty, setEarlyQty] = useState(0);
  const [cashlessCents, setCashlessCents] = useState(45_000);
  const [footerLocale, setFooterLocale] = useState("es-MX");

  const tierSubtotalCents = vipQty * 90_000 + earlyQty * 25_000;
  const tierCalc = computeTotalsCents(
    tierSubtotalCents > 0 ? tierSubtotalCents : 0,
    tierSubtotalCents > 0 ? 1 : 0,
    "spei",
  );
  const tierTotalQty = vipQty + earlyQty;

  const filterGroups = [
    {
      id: "quick",
      label: "Explorar",
      options: [{ id: "all", label: "Todos los eventos", count: 142 }],
    },
    {
      id: "cat",
      label: "Categoría",
      options: [
        { id: "music", label: "Música", count: 112, icon: <Music className="size-4" aria-hidden="true" /> },
        { id: "networking", label: "Networking", count: 18, icon: <Globe className="size-4" aria-hidden="true" /> },
        { id: "comedy", label: "Comedia", count: 12, icon: <Sparkles className="size-4" aria-hidden="true" /> },
      ],
    },
    {
      id: "date",
      label: "Fecha",
      options: [
        { id: "week", label: "Esta semana", count: 43, icon: <CalendarIcon className="size-4" aria-hidden="true" /> },
        { id: "dec", label: "Diciembre 2026", count: 97, icon: <CalendarIcon className="size-4" aria-hidden="true" /> },
      ],
    },
  ] as const;

  const navMenuSections = [
    {
      id: "account",
      title: "Mi cuenta",
      links: navSignedIn
        ? [
            { id: "profile", label: "Perfil", description: fx.email || "sofia@eventos.now", onClick: () => setActiveNav("appearance") },
            { id: "tickets", label: "Mis tickets", description: `${fx.ticketsBadge} pases activos`, current: true, onClick: () => setActiveNav("tickets") },
            { id: "activate", label: "Activar cuenta de promotor", description: "Ingresa tu código de invitación", onClick: () => setActiveNav("studio") },
          ]
        : [{ id: "login", label: "Iniciar sesión", onClick: () => setNavSignedIn(true) }],
    },
    {
      id: "more",
      title: "Más",
      links: [
        { id: "help", label: "Ayuda por WhatsApp", external: true, href: "https://wa.me/525500000000" },
        { id: "fees", label: "Calculadora de cargos", onClick: () => setModalOpen(true) },
      ],
    },
  ];

  const studioOrders =
    dataset === "empty"
      ? []
      : [
          {
            id: "ord-1",
            buyer: dataset === "worst" ? fx.userName : "Sofía Mendoza",
            tier: "Fase 2 · General",
            qty: 2,
            totalCents: 214_384,
            method: "SPEI",
          },
          {
            id: "ord-2",
            buyer: "Diego Ramírez",
            tier: "Mesa VIP Silver (6)",
            qty: 6,
            totalCents: 1_559_200,
            method: "Apple Pay",
          },
          {
            id: "ord-3",
            buyer: "Valeria Ortega",
            tier: "Early Access",
            qty: 1,
            totalCents: 61_500,
            method: "Mercado Pago",
          },
        ];

  const simTotals = computeTotalsCents(feeSimPrice * 100, 1, "spei");

  const seatRows: SeatRowData[] = INITIAL_SEAT_ROWS.map((row) => ({
    rowLabel: row.rowLabel,
    seats: row.seats.map((seat) => {
      if (!seat) return null;
      if (seat.status === "held" || seat.status === "unavailable") return seat;
      return {
        ...seat,
        status: selectedSeats.includes(seat.id) ? "selected" : "available",
      };
    }),
  }));

  const handleToggleSeat = (seat: SeatItem) => {
    setSelectedSeats((prev) => {
      if (prev.includes(seat.id)) return prev.filter((id) => id !== seat.id);
      if (prev.length >= 6) {
        toast({
          title: "Máximo 6 asientos por orden",
          description: "Libera un asiento antes de seleccionar otro.",
          tone: "warning",
        });
        return prev;
      }
      return [...prev, seat.id];
    });
  };

  const searchOptions = [
    {
      id: "city-qro",
      title: "Querétaro",
      subtitle: "27 eventos esta semana",
      group: "Ciudades",
      keywords: ["qro", "santiago de queretaro"],
      leading: <MapPin className="size-4 text-[var(--ev-accent)]" aria-hidden="true" />,
      trailing: <Chip tone="neutral">27</Chip>,
    },
    {
      id: "city-cdmx",
      title: fx.cityLabel,
      subtitle: "42 eventos esta semana",
      group: "Ciudades",
      keywords: ["df", "mexico", "cdmx"],
      leading: <MapPin className="size-4 text-[var(--ev-accent)]" aria-hidden="true" />,
      trailing: <Chip tone="neutral">42</Chip>,
    },
    ...DEMO_POSTERS.map((poster) => ({
      id: poster.id,
      title: poster.title,
      subtitle: `${poster.dateLabel} · ${poster.venue}`,
      group: "Eventos",
      keywords: [poster.city, poster.venue, poster.badge],
      leading: <DateBadge month={poster.dateLabel.slice(7, 10).toUpperCase()} day={poster.dateLabel.slice(4, 6)} size="sm" />,
      trailing: <Chip tone="accent">{poster.city}</Chip>,
    })),
  ];

  // Sincroniza el toggle break-ui en la URL (?data=...) y actualiza los datos de prueba al instante
  const switchDataset = (next: DatasetMode) => {
    setDataset(next);
    const nextFx = FIXTURES[next];
    setQty(nextFx.defaultQty);
    setEmail(nextFx.email);
    setEmailError(undefined);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (next === "demo") url.searchParams.delete("data");
      else url.searchParams.set("data", next);
      window.history.replaceState({}, "", url.toString());
    }
  };

  useEffect(() => {
    const id = window.setInterval(() => {
      setHoldSeconds((prev) => (prev > 1 ? prev - 1 : 600));
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const currentHero = HERO_SLIDES[heroIndex] ?? HERO_SLIDES[0];
  const calc = computeTotalsCents(fx.unitCents, qty, payMethod);

  const cycleHero = (delta: 1 | -1) => {
    setHeroDir(delta > 0 ? "up" : "down");
    setHeroIndex((prev) => (prev + delta + HERO_SLIDES.length) % HERO_SLIDES.length);
  };

  const triggerShakeDemo = () => {
    setEmailError(undefined);
    window.requestAnimationFrame(() => {
      setEmailError("Ingresa un correo válido (ej. tu@dominio.com) para recibir tus boletos Ed25519.");
    });
  };

  const simulatePayment = () => {
    if (qty === 0) {
      toast({
        title: "Agrega al menos 1 boleto",
        description: "Usa el selector numérico para reservar tu fase antes de pagar.",
        tone: "warning",
      });
      return;
    }
    setPayLoading(true);
    window.setTimeout(() => {
      setPayLoading(false);
      toast({
        title: "Hold atómico apartado por 10:00",
        description: `${qty} ${qty === 1 ? "boleto" : "boletos"} · ${formatMxn(calc.total)}`,
        tone: "success",
        action: {
          label: "Ver pase",
          onClick: () => setSheetOpen(true),
        },
      });
    }, 950);
  };

  const navItems = [
    { id: "discover" as const, label: "Descubrir", icon: <Search className="size-5" aria-hidden="true" /> },
    {
      id: "tickets" as const,
      label: "Mis boletos",
      icon: <Ticket className="size-5" aria-hidden="true" />,
      badge: fx.ticketsBadge,
    },
    { id: "studio" as const, label: "Promoter Studio", icon: <LayoutGrid className="size-5" aria-hidden="true" /> },
    { id: "appearance" as const, label: "Apariencia", icon: <Palette className="size-5" aria-hidden="true" /> },
  ];

  const menuItems = [
    {
      id: "share",
      label: "Copiar enlace referido (?rp=)",
      icon: <Copy className="size-4" />,
      shortcut: "⌘C",
      onSelect: () =>
        toast({
          title: "Enlace RP copiado",
          description: "eventos.now/r/sofia-cdmx listo para compartir.",
          tone: "success",
        }),
    },
    {
      id: "wallet",
      label: "Vista previa Apple Wallet",
      icon: <Wallet className="size-4" />,
      shortcut: "W",
      onSelect: () => setSheetOpen(true),
    },
    {
      id: "story",
      label: "Generar Story 1080×1920",
      icon: <Share2 className="size-4" />,
      onSelect: () =>
        toast({
          title: "Canvas 2D listo en <600ms",
          description: "Exportación 100% client-side con $0 costo servidor.",
          tone: "neutral",
        }),
    },
    {
      id: "revoke",
      label: "Revocar QR de prueba",
      icon: <LogOut className="size-4" />,
      danger: true,
      separatorBefore: true,
      onSelect: () =>
        toast({
          title: "QR revocado en puerta",
          description: "El nonce Ed25519 anterior fue invalidado.",
          tone: "danger",
          action: {
            label: "Deshacer",
            onClick: () =>
              toast({ title: "Pase restaurado", tone: "success", durationMs: 2500 }),
          },
        }),
    },
  ];

  const holdMin = String(Math.floor(holdSeconds / 60)).padStart(2, "0");
  const holdSec = String(holdSeconds % 60).padStart(2, "0");

  return (
    <div className="min-h-dvh bg-[var(--ev-bg)] text-[var(--ev-on-bg)]">
      <a
        href="#main-content"
        className="ev-sr-only fixed top-3 left-3 z-50 rounded-full bg-[var(--ev-primary)] px-4 py-2 text-sm font-semibold text-[var(--ev-on-primary)]"
      >
        Saltar al contenido principal
      </a>

      <div className="mx-auto flex max-w-6xl gap-6 px-4 pt-6 pb-32 sm:px-6 lg:pb-16">
        {/* Desktop Floating Rail estilo Stepbro style-5 */}
        <aside className="hidden lg:block">
          <div className="sticky top-6">
            <NavRail
              brand={<BrandLogo variant="mark" size="sm" decorative className="text-[var(--ev-primary)]" />}
              items={navItems}
              activeId={activeNav}
              onSelect={setActiveNav}
              footerAction={
                <PopoverMenu
                  triggerLabel="Acciones rápidas"
                  align="start"
                  items={menuItems}
                  trigger={({ id, popoverTarget, expanded, onKeyDown }) => (
                    <Button
                      id={id}
                      popoverTarget={popoverTarget}
                      aria-haspopup="menu"
                      aria-expanded={expanded}
                      onKeyDown={onKeyDown}
                      size="icon"
                      shape="pill"
                      variant="surface"
                      aria-label="Abrir menú rápido"
                    >
                      <SlidersHorizontal className="size-4" aria-hidden="true" />
                    </Button>
                  )}
                />
              }
            />
          </div>
        </aside>

        {/* Contenido principal */}
        <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 space-y-6 outline-none">
          {/* Header superior */}
          <header className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3">
              <div className="min-w-0 space-y-1">
                <BrandLogo variant="horizontal" size="md" className="text-[var(--ev-primary)]" />
                <p className="m-0 truncate text-[0.8125rem] text-[var(--ev-muted)]">
                  @eventos/ui · Marca v2.2.0 + Físicas devand-ui (OLED &amp; Alabastro)
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div
                role="region"
                aria-label="Selector de datos de prueba (break-ui)"
                className="inline-flex items-center gap-0.5 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-0.5 text-xs"
              >
                {(
                  [
                    { id: "demo", label: "Demo" },
                    { id: "worst", label: "Worst case" },
                    { id: "empty", label: "Vacío" },
                  ] as const
                ).map((mode) => {
                  const active = dataset === mode.id;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => switchDataset(mode.id)}
                      className={
                        active
                          ? "cursor-pointer rounded-full bg-[var(--ev-primary)] px-2.5 py-1 font-semibold whitespace-nowrap text-[var(--ev-on-primary)]"
                          : "cursor-pointer rounded-full bg-transparent px-2.5 py-1 font-medium whitespace-nowrap text-[var(--ev-muted)] hover:text-[var(--ev-on-bg)]"
                      }
                    >
                      {mode.label}
                    </button>
                  );
                })}
              </div>

              <Chip tone="live" liveDot>
                PoPs MX 12ms
              </Chip>

              <PopoverMenu
                triggerLabel="Menú de cuenta"
                align="end"
                variant="translucent"
                items={menuItems}
                trigger={({ id, popoverTarget, expanded, onKeyDown }) => (
                  <Button
                    id={id}
                    popoverTarget={popoverTarget}
                    aria-haspopup="menu"
                    aria-expanded={expanded}
                    onKeyDown={onKeyDown}
                    variant="surface"
                    shape="pill"
                    size="sm"
                    leftIcon={<Avatar name={fx.userName} size="xs" />}
                    rightIcon={<MoreHorizontal className="size-4" aria-hidden="true" />}
                  >
                    <span className="max-w-28 truncate">{fx.userName}</span>
                  </Button>
                )}
              />

              <Button variant="primary" shape="pill" size="sm" onClick={() => setDrawerOpen(true)}>
                Checkout Slide-Over
              </Button>
            </div>
          </header>

          <Breadcrumb
            items={[
              { label: "Inicio", onClick: () => setActiveNav("discover") },
              { label: fx.cityLabel, onClick: () => setCity("cdmx") },
              { label: "Electrónica", onClick: () => setCatalogTab("tickets") },
              { label: fx.eventTitle },
            ]}
          />

          {/* 1. Hero SlotText + Simulador Transparente con Stepper & Progress */}
          <div key={flowKey} className="grid gap-5 lg:grid-cols-12">
            <FlowIn delayMs={0} className="lg:col-span-7">
              <Surface elevation="low" className="relative flex h-full flex-col justify-between overflow-hidden p-6 sm:p-8">
                <AmbientBackground intensity={0.22} />
                <div className="relative z-1 space-y-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Chip tone="accent" icon={<Sparkles className="size-3.5" aria-hidden="true" />}>
                      OLED Tactile Ticket Stub
                    </Chip>
                    <Chip tone="neutral" mono>
                      Modern Web Platform
                    </Chip>
                  </div>

                  <h1 className="m-0 space-y-0.5 text-[2.25rem] leading-[1.04] font-bold tracking-[-0.04em] sm:text-[3.25rem]">
                    <span className="block">
                      <SlotText text={currentHero.top} direction={heroDir} />
                    </span>
                    <span className="block text-[var(--ev-muted)]">
                      <SlotText text={currentHero.bottom} direction={heroDir} />
                    </span>
                  </h1>

                  <p className="m-0 max-w-lg text-[0.9375rem] leading-relaxed text-[var(--ev-secondary)]">
                    Primitivos nativos (<code className="ev-tabular">&lt;dialog&gt;</code>,{" "}
                    <code className="ev-tabular">popover</code>,{" "}
                    <code className="ev-tabular">&lt;select&gt;</code>,{" "}
                    <code className="ev-tabular">&lt;progress&gt;</code>,{" "}
                    <code className="ev-tabular">switch</code>), swipe-to-dismiss 1:1, escala{" "}
                    <code className="ev-tabular">rem</code> y cero bloat.
                  </p>
                </div>

                <div className="relative z-1 mt-7 flex flex-wrap items-center gap-2.5">
                  <Button variant="primary" shape="pill" onClick={() => cycleHero(1)} haptic>
                    Siguiente titular
                  </Button>
                  <Button variant="surface" shape="pill" onClick={() => cycleHero(-1)} haptic>
                    Anterior
                  </Button>
                  <Button
                    variant="tonal"
                    shape="pill"
                    loading={payLoading}
                    loadingText="Apartando hold…"
                    onClick={simulatePayment}
                    haptic
                  >
                    Probar Hold + Toast
                  </Button>
                  <Button variant="ghost" shape="pill" onClick={() => setFlowKey((k) => k + 1)}>
                    Repetir FlowIn
                  </Button>
                </div>
              </Surface>
            </FlowIn>

            {/* Tarjeta Ticket Stub con Stepper + SlotText + Progress en vivo */}
            <FlowIn delayMs={70} variant="scale" className="lg:col-span-5">
              <Surface
                elevation="low"
                interactive
                stub
                className="relative flex h-full flex-col justify-between overflow-hidden p-6"
              >
                <AmbientBackground intensity={0.22} />
                <div className="relative z-1 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Chip tone={qty === 0 ? "neutral" : "warning"} icon={<Flame className="size-3.5" aria-hidden="true" />}>
                      {fx.urgencyChip}
                    </Chip>
                    <Chip tone="neutral" mono icon={<MapPin className="size-3.5" aria-hidden="true" />}>
                      {fx.venueChip}
                    </Chip>
                  </div>

                  <div className="min-w-0">
                    <p className="m-0 text-[0.8125rem] text-[var(--ev-muted)]">{fx.dateLine}</p>
                    <h2 className="mt-1 mb-0 text-xl leading-snug font-semibold tracking-[-0.025em]">
                      {fx.eventTitle}
                    </h2>
                  </div>

                  <Progress
                    label="Disponibilidad Fase 2"
                    value={fx.soldPct}
                    max={100}
                    tone={fx.soldPct >= 90 ? "warning" : "accent"}
                    valueText={`${fx.soldPct}%`}
                  />

                  <div className="rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[0.8125rem] text-[var(--ev-muted)]">
                        {qty === 0
                          ? "Total transparente"
                          : `${qty} ${qty === 1 ? "boleto" : "boletos"} · Total`}
                      </span>
                      <Chip tone={qty === 0 ? "neutral" : "success"}>{calc.savingLabel}</Chip>
                    </div>
                    <div className="mt-1.5 text-[1.625rem] font-bold tracking-[-0.03em]">
                      <SlotText text={formatMxn(calc.total)} tabular durationMs={200} staggerMs={14} />
                    </div>
                    <p className="mt-1 mb-0 text-xs text-[var(--ev-muted)]">
                      {qty === 0
                        ? "Usa el selector para calcular comisiones e IVA 16% al centavo."
                        : `Subtotal ${MXN_FORMATTER.format(calc.subtotal / 100)} + Servicio ${MXN_FORMATTER.format(calc.platformFee / 100)} + ${calc.feeLabel}`}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <Stepper
                      label="Boletos Fase 2"
                      value={qty}
                      onChange={setQty}
                      min={0}
                      max={8}
                    />
                    <ChoiceGroup
                      label="Método de pago"
                      value={payMethod}
                      onChange={setPayMethod}
                      tone="mono"
                      options={[
                        { value: "spei", label: "SPEI" },
                        { value: "apple_pay", label: "Apple Pay" },
                        { value: "mp", label: "MP" },
                      ]}
                    />
                  </div>
                </div>

                <div className="relative z-1 mt-5 flex gap-2">
                  <Button
                    variant="primary"
                    shape="pill"
                    size="lg"
                    className="flex-1"
                    rightIcon={<ArrowUpRight className="size-4" aria-hidden="true" />}
                    onClick={() => setSheetOpen(true)}
                    haptic
                  >
                    Abrir Bottom Sheet (Swipe)
                  </Button>
                </div>
              </Surface>
            </FlowIn>
          </div>

          {/* 1B. Identidad Oficial eventos.now v2.2.0 (7 Lockups, Trust Tiers & Empty States) */}
          <FlowIn delayMs={90}>
            <Surface elevation="low" className="space-y-6 p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="m-0 text-lg font-semibold tracking-[-0.025em]">
                    Identidad Oficial <span className="ev-display">eventos.now</span> v2.2.0
                  </h2>
                  <p className="mt-0.5 mb-0 text-[0.8125rem] text-[var(--ev-muted)]">
                    Núcleo monocromo OLED + Signal Green (<code className="ev-tabular">#00C853</code> /{" "}
                    <code className="ev-tabular">#00A846</code>), <code className="ev-tabular">Unbounded</code> +{" "}
                    <code className="ev-tabular">DM Sans</code> + <code className="ev-tabular">Geist Mono</code>, isologo{" "}
                    <code className="ev-tabular">100×64</code> y activos vectoriales reales.
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <TrustTierBadge tier={1} />
                  <TrustTierBadge tier={2} />
                  <TrustTierBadge tier={3} />
                </div>
              </div>

              {/* 7 Variantes Oficiales de BrandLogo */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {(
                  [
                    { variant: "horizontal", label: "Horizontal (Principal)", size: "sm" },
                    { variant: "wordmark", label: "Wordmark", size: "sm" },
                    { variant: "mark", label: "Isologo 100×64", size: "md" },
                    { variant: "stacked", label: "Stacked", size: "md" },
                    { variant: "studio", label: "Sub-marca Studio", size: "sm" },
                    { variant: "staff", label: "Sub-marca Staff", size: "sm" },
                    { variant: "powered-by", label: "Powered By (Embed)", size: "sm" },
                  ] as const
                ).map((item) => (
                  <div
                    key={item.variant}
                    className="flex min-w-0 flex-col justify-between gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-4"
                  >
                    <div className="flex min-h-14 items-center justify-center overflow-hidden">
                      <BrandLogo variant={item.variant} size={item.size} className="max-w-full text-[var(--ev-primary)]" />
                    </div>
                    <span className="text-center text-xs text-[var(--ev-muted)]">{item.label}</span>
                  </div>
                ))}

                {/* Tarjeta resumen de paleta oficial */}
                <div className="flex min-w-0 flex-col justify-between gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-4">
                  <div className="flex items-center justify-center gap-2 pt-2">
                    <span className="size-7 rounded-full border border-[var(--ev-outline-strong)] bg-[var(--ev-obsidian)]" title="Obsidian #070708" />
                    <span className="size-7 rounded-full border border-[var(--ev-outline-strong)] bg-[var(--ev-chalk)]" title="Chalk #FBF9FC" />
                    <span className="size-7 rounded-[0.375rem] bg-[var(--ev-brand-signal)]" title="Signal Green #00C853" />
                  </div>
                  <span className="ev-tabular text-center text-xs text-[var(--ev-muted)]">
                    OLED · Alabastro · #00C853
                  </span>
                </div>
              </div>

              {/* Trust Tiers GRA-40 (Tarjetas completas) */}
              <div className="grid gap-3 md:grid-cols-3">
                <TrustTierBadge tier={1} variant="card" />
                <TrustTierBadge tier={2} variant="card" />
                <TrustTierBadge tier={3} variant="card" />
              </div>

              {/* 4 Estados Vacíos Vectoriales Oficiales (< 1.2 KB c/u) */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <EmptyState
                  illustration="no-tickets"
                  title="Sin boletos aún"
                  description="Tus pases Ed25519 aparecen aquí al confirmar."
                  className="p-5"
                />
                <EmptyState
                  illustration="no-results"
                  title="Sin resultados"
                  description="Ajusta ciudad, categoría o fecha."
                  className="p-5"
                />
                <EmptyState
                  illustration="404"
                  title="Evento no encontrado"
                  description="El enlace expiró o cambió de slug."
                  className="p-5"
                />
                <EmptyState
                  illustration="offline-retry"
                  title="Sin conexión"
                  description="Tus boletos guardados siguen operando offline."
                  className="p-5"
                />
              </div>
            </Surface>
          </FlowIn>

          {/* 2. Apariencia + Botones táctiles (devand-ui) + Switches nativos */}
          <div className="grid gap-5 md:grid-cols-2">
            <FlowIn delayMs={100}>
              <Surface elevation="low" className="h-full space-y-5 p-6">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                    Apariencia y Swatches
                  </h2>
                  <Chip tone="neutral">light-dark()</Chip>
                </div>
                <AppearancePicker defaultScheme="dark" defaultAccent="oled" />

                <div className="space-y-2 border-t border-[var(--ev-outline-variant)] pt-4">
                  <p className="m-0 text-xs font-medium tracking-wide text-[var(--ev-muted)] uppercase">
                    Switches nativos (Checkout &amp; Studio)
                  </p>
                  <Switch
                    label="Enviar pase por WhatsApp"
                    description="Notificación utilitaria sin spam al confirmar pago."
                    checked={whatsappOptIn}
                    onChange={(e) => setWhatsappOptIn(e.target.checked)}
                  />
                  <Switch
                    label="Permitir carrito mixto"
                    description="Combina Mesa VIP (3%+$5) + Boletos Generales (5%+$5)."
                    tone="primary"
                    checked={mixedCart}
                    onChange={(e) => setMixedCart(e.target.checked)}
                  />
                  <Switch
                    label="Reventa oficial (Face-Value Cap)"
                    description="Rota nonce Ed25519 automáticamente al revender."
                    checked={faceValueResale}
                    onChange={(e) => setFaceValueResale(e.target.checked)}
                  />
                </div>
              </Surface>
            </FlowIn>

            <FlowIn delayMs={140}>
              <Surface elevation="low" className="flex h-full flex-col justify-between gap-5 p-6">
                <div className="space-y-5">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                      Botones táctiles y Estados
                    </h2>
                    <Chip tone="neutral">scale 0.965</Chip>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button variant="primary" shape="pill" depth="bright" motion="spring-pop" haptic>
                      Primario Bright
                    </Button>
                    <Button variant="surface" shape="squircle" depth="cap" haptic>
                      Surface Cap
                    </Button>
                    <Button variant="tonal" shape="pill" leftIcon={<Wallet className="size-4" aria-hidden="true" />} haptic>
                      Apple Wallet
                    </Button>
                    <Button variant="glass" shape="pill" leftIcon={<QrCode className="size-4" aria-hidden="true" />}>
                      Glass QR
                    </Button>
                    <Button variant="outline" shape="pill">
                      Outline
                    </Button>
                    <Button variant="ghost" shape="pill">
                      Ghost
                    </Button>
                    <Button variant="danger" shape="squircle">
                      Danger
                    </Button>
                    <Button
                      variant="surface"
                      size="icon"
                      shape="morph"
                      active={morphActive}
                      aria-label="Alternar morph círculo a cuadro"
                      onClick={() => setMorphActive((v) => !v)}
                      haptic
                    >
                      <CalendarIcon className="size-4" aria-hidden="true" />
                    </Button>
                  </div>

                  {/* Controles avanzados devand-ui: Async 0-CLS, Hold-Confirm, Split & Icon-Swap */}
                  <div className="flex flex-wrap items-center gap-2 border-t border-[var(--ev-outline-variant)] pt-3">
                    <Button
                      variant="primary"
                      shape="pill"
                      size="sm"
                      asyncState={asyncBtnState}
                      loadingText="Publicando…"
                      successText="Publicado"
                      onClick={triggerAsyncButton}
                      haptic
                    >
                      Async (0 CLS)
                    </Button>

                    <HoldConfirmButton
                      holdMs={900}
                      icon={<Trash2 className="size-3.5" aria-hidden="true" />}
                      label="Mantén para revocar"
                      confirmedLabel="QR revocado"
                      onConfirm={() =>
                        toast({
                          title: "Acción destructiva confirmada",
                          description: "Hold-to-confirm evitó un toque accidental.",
                          tone: "danger",
                        })
                      }
                    />

                    <SplitButton
                      variant="surface"
                      label="Publicar show"
                      leftIcon={<Send className="size-3.5" aria-hidden="true" />}
                      onAction={() =>
                        toast({ title: "Evento publicado en eventos.now", tone: "success" })
                      }
                      menuLabel="Opciones de publicación"
                      items={[
                        {
                          id: "schedule",
                          label: "Programar drop",
                          shortcut: "⌘S",
                          onSelect: () => toast({ title: "Drop programado", tone: "neutral" }),
                        },
                        {
                          id: "draft",
                          label: "Guardar borrador",
                          onSelect: () => toast({ title: "Borrador guardado", tone: "neutral" }),
                        },
                      ]}
                    />

                    <IconSwapButton
                      variant="outline"
                      icon={<Link2 className="size-3.5" aria-hidden="true" />}
                      swappedIcon={<Check className="size-3.5 text-[var(--ev-success)]" aria-hidden="true" />}
                      label="Icon swap"
                      swappedLabel="Copiado"
                      onSwap={(active) => {
                        if (active) {
                          toast({ title: "Enlace copiado", tone: "success", durationMs: 2000 });
                        }
                      }}
                    />
                  </div>
                </div>

                {/* Nuevo bloque: Toasts + Progress + Skeleton */}
                <div className="space-y-4 border-t border-[var(--ev-outline-variant)] pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="m-0 text-xs font-medium tracking-wide text-[var(--ev-muted)] uppercase">
                      Toasts Top-Layer, Progreso &amp; Skeleton
                    </p>
                    <Button
                      size="sm"
                      variant="ghost"
                      shape="pill"
                      onClick={() => setShowSkeleton((s) => !s)}
                    >
                      {showSkeleton ? "Ver contenido" : "Ver Skeleton"}
                    </Button>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="surface"
                      shape="pill"
                      leftIcon={<Bell className="size-3.5" aria-hidden="true" />}
                      onClick={() =>
                        toast({
                          title: "Boletos apartados",
                          description: "Tienes 10:00 min en InventoryCoordinatorDO.",
                          tone: "success",
                        })
                      }
                    >
                      Toast éxito
                    </Button>
                    <Button
                      size="sm"
                      variant="surface"
                      shape="pill"
                      onClick={() =>
                        toast({
                          title: "Asiento A-12 liberado",
                          description: "Otro usuario reservó primero (409 Conflict).",
                          tone: "warning",
                          action: {
                            label: "Elegir siguiente",
                            onClick: () => setQty((q) => Math.min(8, q + 1)),
                          },
                        })
                      }
                    >
                      Toast con acción
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      shape="pill"
                      onClick={() =>
                        toast({
                          title: "Firma Turnstile expirada",
                          description: "Recarga la validación para continuar el pago.",
                          tone: "danger",
                        })
                      }
                    >
                      Toast error
                    </Button>
                  </div>

                  <SkeletonHost
                    loading={showSkeleton}
                    loadingLabel="Cargando estado de reserva"
                    className="space-y-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-4"
                  >
                    <div className="ev-skel-target">
                      <Progress
                        label="Reserva temporal activa (DO Alarm)"
                        value={holdSeconds}
                        max={600}
                        tone={holdSeconds < 120 ? "danger" : "success"}
                        valueText={`${holdMin}:${holdSec}`}
                      />
                    </div>
                    <div className="ev-skel-target">
                      <Progress
                        label="Fila virtual (Waiting Room WSS)"
                        tone="primary"
                        valueText="Conectando…"
                      />
                    </div>
                  </SkeletonHost>
                </div>
              </Surface>
            </FlowIn>
          </div>

          {/* 2B. Laboratorio de Modales, Sheets y Menús Translúcidos (originEl + stepbro-modals) */}
          <FlowIn delayMs={160}>
            <Surface elevation="low" className="space-y-4 p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                    Laboratorio de Modales, Sheets y Menús (<code className="ev-tabular">originEl</code>)
                  </h2>
                  <p className="mt-0.5 mb-0 text-xs text-[var(--ev-muted)]">
                    9 físicas portadas de <code className="ev-tabular">devand-ui</code> sobre{" "}
                    <code className="ev-tabular">&lt;dialog&gt;</code> top-layer con respeto automático a{" "}
                    <code className="ev-tabular">--ev-motion-scale</code> y <code className="ev-tabular">prefers-reduced-motion</code>.
                  </p>
                </div>
                <PopoverMenu
                  triggerLabel="Menú contextual translúcido"
                  align="end"
                  variant="translucent"
                  items={menuItems}
                  trigger={({ id, popoverTarget, expanded, onKeyDown }) => (
                    <Button
                      id={id}
                      popoverTarget={popoverTarget}
                      aria-haspopup="menu"
                      aria-expanded={expanded}
                      onKeyDown={onKeyDown}
                      size="sm"
                      variant="glass"
                      shape="pill"
                      rightIcon={<MoreHorizontal className="size-4" aria-hidden="true" />}
                    >
                      Menú translúcido
                    </Button>
                  )}
                />
              </div>

              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { anim: "fade-scale", label: "fade-scale", variant: "surface" },
                    { anim: "spring-pop", label: "spring-pop", variant: "surface" },
                    { anim: "radial-origin", label: "radial-origin", variant: "tonal" },
                    { anim: "flip-morph", label: "flip-morph", variant: "tonal" },
                    { anim: "flow-in-blur", label: "flow-in-blur", variant: "surface" },
                    { anim: "sheet-slide", label: "sheet-slide (snap)", variant: "primary" },
                    { anim: "danger-pop", label: "danger-pop", variant: "danger" },
                    { anim: "liquid-goo", label: "liquid-goo (SVG)", variant: "glass" },
                    { anim: "instant-kbd", label: "instant-kbd (0ms)", variant: "outline" },
                  ] as const
                ).map((item) => (
                  <Button
                    key={item.anim}
                    size="sm"
                    shape="pill"
                    variant={item.variant}
                    onClick={(e) => openModalLab(item.anim, e.currentTarget)}
                    haptic
                  >
                    {item.label}
                  </Button>
                ))}
              </div>
            </Surface>
          </FlowIn>

          {/* 3. Tabs + ChoiceGroup + Select + Inputs con hint superior y clearable */}
          <div className="grid gap-5 lg:grid-cols-12">
            <FlowIn delayMs={180} className="lg:col-span-6">
              <Surface elevation="low" className="h-full space-y-5 p-6">
                <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                  Tabs, ChoiceGroup y Select nativo
                </h2>

                <div className="space-y-3">
                  <Tabs
                    label="Secciones de venta"
                    value={catalogTab}
                    onChange={setCatalogTab}
                    items={[
                      { value: "tickets", label: "Boletos", badge: "5%+$5" },
                      { value: "tables", label: "Mesas VIP", badge: "3%+$5" },
                      { value: "cashless", label: "Cashless QR" },
                    ]}
                  />

                  <div className="pt-1">
                    <p className="mb-2 text-xs font-medium text-[var(--ev-muted)]">
                      Filtros locales (roving keyboard + overshoot spring)
                    </p>
                    <ChoiceGroup
                      label="Ciudad"
                      value={city}
                      onChange={setCity}
                      options={[
                        { value: "cdmx", label: fx.cityLabel, badge: "42" },
                        { value: "qro", label: "Querétaro", badge: "27" },
                        { value: "gdl", label: "Guadalajara", badge: "19" },
                        { value: "mty", label: "Monterrey", badge: "16" },
                        { value: "tulum", label: "Tulum", badge: "11" },
                      ]}
                    />
                  </div>

                  <Select
                    label="Zona horaria del evento (IANA / Temporal)"
                    hint="Evita desfases de horario de verano en ciudades fronterizas."
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    options={[
                      { value: "America/Mexico_City", label: "CDMX / GDL / MTY / QRO (CST)" },
                      { value: "America/Cancun", label: "Cancún / Tulum / Playa (EST)" },
                      { value: "America/Tijuana", label: "Tijuana / Baja California (PST/PDT)" },
                      { value: "America/Bogota", label: "Bogotá / Medellín (COT)" },
                      { value: "America/Santiago", label: "Santiago de Chile (CLT)" },
                    ]}
                  />
                </div>

                <div className="border-t border-[var(--ev-outline-variant)] pt-4">
                  <p className="mb-2 text-xs font-medium text-[var(--ev-muted)]">
                    Tabs verticales (Promoter Studio — instantáneas por teclado)
                  </p>
                  <Tabs
                    label="Ajustes Studio"
                    orientation="vertical"
                    size="sm"
                    value={studioTab}
                    onChange={setStudioTab}
                    className="w-full sm:w-56"
                    items={[
                      { value: "account", label: "Cuenta", icon: <User className="size-4" aria-hidden="true" /> },
                      { value: "org", label: "Organización", icon: <ShieldCheck className="size-4" aria-hidden="true" /> },
                      { value: "gateways", label: "Stripe & MP", icon: <CreditCard className="size-4" aria-hidden="true" /> },
                    ]}
                  />
                </div>
              </Surface>
            </FlowIn>

            <FlowIn delayMs={210} className="lg:col-span-6">
              <Surface elevation="low" className="h-full space-y-4 p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                    Inputs 1rem (anti-zoom iOS) + OTP único
                  </h2>
                  <Button size="sm" variant="danger" shape="pill" onClick={triggerShakeDemo}>
                    Simular error
                  </Button>
                </div>

                <Input
                  label="Correo electrónico para tus boletos"
                  type="email"
                  name="email"
                  autoComplete="email"
                  enterKeyHint="next"
                  required
                  clearable
                  onClear={() => {
                    setEmail("");
                    setEmailError(undefined);
                  }}
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (emailError) setEmailError(undefined);
                  }}
                  error={emailError}
                  hint="Guest checkout sin contraseña · Pista arriba para que autofill no la tape."
                />

                <Input
                  label="Código de verificación (6 dígitos)"
                  name="otp"
                  surfaceStyle="filled"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  maxLength={6}
                  otp
                  hint="Input único autocomplete='one-time-code' + surfaceStyle='filled'."
                />

                <div className="space-y-2 pt-2">
                  <Details
                    groupName="faq-demo"
                    defaultOpen
                    summary="¿Cómo funciona el cobro instantáneo no custodio?"
                    meta="Stripe + MP"
                  >
                    El valor nominal del boleto entra directo a tu cuenta de Stripe Connect o Mercado Pago al instante.{" "}
                    <code className="ev-tabular" translate="no">eventos.now</code> solo cobra su comisión tecnológica con IVA 16% explícito.
                  </Details>
                  <Details
                    groupName="faq-demo"
                    summary="¿Los boletos funcionan sin internet en puerta?"
                    meta="Ed25519"
                  >
                    Sí. Cada QR va firmado con criptografía asimétrica Ed25519 verificable en menos de 3 ms sin señal 4G.
                  </Details>
                </div>
              </Surface>
            </FlowIn>
          </div>

          {/* 4. Primitivos replicados de shows.link en lenguaje táctil Stepbro Tasks */}
          <FlowIn delayMs={230}>
            <Surface elevation="low" className="space-y-6 p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="m-0 text-lg font-semibold tracking-[-0.025em]">
                    Cartelera &amp; Descubrimiento (shows.link → Stepbro)
                  </h2>
                  <p className="mt-0.5 mb-0 text-[0.8125rem] text-[var(--ev-muted)]">
                    <code className="ev-tabular">SearchBar</code> con atajo <Kbd>/</Kbd> y tolerancia a typos,{" "}
                    <code className="ev-tabular">ScrollRail</code> con fades scroll-driven y{" "}
                    <code className="ev-tabular">PosterCard</code> 16:9 / 4:5 en squircle orgánico.
                  </p>
                </div>
                <Chip tone="accent">Zero Bloat</Chip>
              </div>

              <SearchBar
                value={searchQuery}
                onChange={setSearchQuery}
                options={dataset === "empty" ? [] : searchOptions}
                onSelect={(opt) => {
                  setSearchQuery(opt.title);
                  toast({
                    title: opt.title,
                    description: opt.subtitle ?? "Filtro aplicado en la cartelera.",
                    tone: "neutral",
                  });
                }}
                trailingAction={
                  <Button
                    variant="surface"
                    size="icon"
                    shape="pill"
                    aria-label="Abrir filtros avanzados"
                    onClick={() => setModalOpen(true)}
                  >
                    <SlidersHorizontal className="size-4" aria-hidden="true" />
                  </Button>
                }
              />

              {dataset === "empty" ? (
                <EmptyState
                  illustration="no-results"
                  title="No hay shows programados todavía"
                  description="Cuando el organizador publique fechas aparecerán aquí con boletos Ed25519 al instante."
                  action={
                    <Button variant="primary" shape="pill" size="sm" onClick={() => switchDataset("demo")}>
                      Explorar cartelera demo
                    </Button>
                  }
                />
              ) : (
                <ScrollRail
                  title="Trending en México"
                  subtitle="16:9 · Hover 3D tilt-glare + fallback"
                  icon={<TrendingUp className="size-4" aria-hidden="true" />}
                  ariaLabel="Eventos Trending en México"
                  wheelToHorizontal
                >
                  {DEMO_POSTERS.map((poster, idx) => (
                    <div
                      key={poster.id}
                      className="w-[17.5rem] shrink-0 snap-start sm:w-[21rem]"
                    >
                      <PosterCard
                        featured={idx === 0}
                        title={idx === 0 && dataset === "worst" ? fx.eventTitle : poster.title}
                        dateLabel={idx === 0 && dataset === "worst" ? fx.dateLine : poster.dateLabel}
                        venue={idx === 0 && dataset === "worst" ? fx.venueChip : poster.venue}
                        city={idx === 0 && dataset === "worst" ? fx.cityLabel : poster.city}
                        imageSrc={idx === 0 && dataset === "worst" ? "https://invalid.example.test/404.webp" : poster.imageSrc}
                        accentColor={poster.accent}
                        topRightBadge={
                          <Chip tone="warning" icon={<Flame className="size-3" aria-hidden="true" />}>
                            {poster.badge}
                          </Chip>
                        }
                        onClick={() =>
                          toast({
                            title: poster.title,
                            description: `${poster.city} · ${poster.venue}`,
                            tone: "neutral",
                          })
                        }
                      />
                    </div>
                  ))}
                </ScrollRail>
              )}
            </Surface>
          </FlowIn>

          {/* 5. Evento + Avatares + DateBadge + CopyButton + StickyActionBar + SeatGrid */}
          <div className="grid gap-5 lg:grid-cols-12">
            <FlowIn delayMs={250} className="lg:col-span-6">
              <Surface elevation="low" className="flex h-full flex-col justify-between gap-5 p-6">
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                      Detalle de Evento &amp; Barra Sticky
                    </h2>
                    <Chip tone="neutral">AvatarGroup · DateBadge</Chip>
                  </div>

                  {/* Píldora de organizadores (#organizers de shows.link al estilo Stepbro) */}
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <AvatarGroup items={fx.organizers} max={4} size="xs" />
                      <p className="m-0 min-w-0 truncate text-[0.8125rem] text-[var(--ev-secondary)]">
                        Presentado por{" "}
                        <strong className="font-semibold text-[var(--ev-on-bg)]">
                          {fx.organizers[0]?.name}
                        </strong>
                        {fx.organizers.length > 1 ? ` y ${fx.organizers.length - 1} más` : ""}
                      </p>
                    </div>
                    <Avatar name={fx.userName} shape="squircle" size="sm" />
                  </div>

                  {/* Bloque Fecha + Venue + Compartir / Copiar CLABE */}
                  <div className="flex items-start gap-3">
                    <DateBadge month={fx.month} day={fx.day} tone="accent" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="m-0 text-[0.9375rem] leading-snug font-semibold text-[var(--ev-on-bg)]">
                        {fx.dateLine}
                      </p>
                      <p className="m-0 text-[0.8125rem] text-[var(--ev-muted)]">{fx.venueChip}</p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <CopyButton
                      value="https://eventos.now/afrodise?rp=sofia"
                      label="Compartir show"
                      copiedLabel="Enlace copiado"
                      variant="surface"
                    />
                    <CopyButton
                      value="646180157042875192"
                      ariaLabel="Copiar CLABE SPEI"
                      copiedLabel="CLABE copiada"
                      variant="tonal"
                    />
                    <Button
                      size="sm"
                      variant="primary"
                      shape="pill"
                      onClick={() => setDrawerOpen(true)}
                      haptic
                    >
                      Confirmar orden (Slide-Over)
                    </Button>
                  </div>
                </div>

                {/* Preview inline de StickyActionBar (#cart-sheet) */}
                <div className="space-y-2 border-t border-[var(--ev-outline-variant)] pt-4">
                  <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">
                    Vista previa StickyActionBar (se oculta si boletos = 0)
                  </p>
                  <StickyActionBar
                    fixed={false}
                    open={qty > 0}
                    summary={
                      <div className="min-w-0">
                        <p className="m-0 text-xs text-[var(--ev-muted)]">
                          {qty} {qty === 1 ? "boleto" : "boletos"} · {calc.feeLabel}
                        </p>
                        <p className="m-0 text-[1.0625rem] font-bold">
                          <SlotText text={formatMxn(calc.total)} tabular durationMs={180} staggerMs={12} />
                        </p>
                      </div>
                    }
                    action={
                      <Button variant="primary" shape="pill" size="sm" onClick={() => setDrawerOpen(true)} haptic>
                        Comprar {qty}
                      </Button>
                    }
                    footnote="Pago directo al organizador · Sin retención de fondos"
                  />
                </div>
              </Surface>
            </FlowIn>

            {/* Selector de Asientos Numerados (seat-picker de shows.link + spatial-navigation) */}
            <FlowIn delayMs={270} className="lg:col-span-6">
              <Surface elevation="low" className="flex h-full flex-col justify-between gap-4 p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                      SeatGrid (Asientos Numerados)
                    </h2>
                    <p className="mt-0.5 mb-0 text-xs text-[var(--ev-muted)]">
                      Navegación 2D con flechas (spatial-navigation) y estados no solo por color.
                    </p>
                  </div>
                  <Chip tone={selectedSeats.length > 0 ? "success" : "neutral"} mono>
                    {selectedSeats.length}/6 elegidos
                  </Chip>
                </div>

                <SeatGrid
                  label="Mapa de asientos Zona Oro"
                  rows={seatRows}
                  onToggleSeat={handleToggleSeat}
                />

                <div className="space-y-3 border-t border-[var(--ev-outline-variant)] pt-3">
                  <SeatLegend />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="ev-tabular text-[0.8125rem] text-[var(--ev-secondary)]">
                      {selectedSeats.length > 0
                        ? `Asientos: ${selectedSeats.join(", ")}`
                        : "Selecciona tus asientos en el mapa"}
                    </span>
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        shape="pill"
                        disabled={selectedSeats.length === 0}
                        onClick={() => setSelectedSeats([])}
                      >
                        Limpiar
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        shape="pill"
                        disabled={selectedSeats.length === 0}
                        onClick={() =>
                          toast({
                            title: `${selectedSeats.length} ${selectedSeats.length === 1 ? "asiento apartado" : "asientos apartados"}`,
                            description: `Hold 10:00 min en DO: ${selectedSeats.join(", ")}`,
                            tone: "success",
                          })
                        }
                        haptic
                      >
                        Confirmar lote
                      </Button>
                    </div>
                  </div>
                </div>
              </Surface>
            </FlowIn>
          </div>

          {/* 6. StepIndicator (/promoters#activate) + EmptyState */}
          <div className="grid gap-5 lg:grid-cols-12">
            <FlowIn delayMs={290} className="lg:col-span-7">
              <Surface elevation="low" className="h-full space-y-5 p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                    StepIndicator (Onboarding Promotores)
                  </h2>
                  <div className="flex gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      shape="pill"
                      disabled={promoterStep === 0}
                      onClick={() => setPromoterStep((s) => Math.max(0, s - 1))}
                    >
                      Atrás
                    </Button>
                    <Button
                      size="sm"
                      variant="surface"
                      shape="pill"
                      onClick={() => setPromoterStep((s) => (s + 1) % 3)}
                    >
                      Siguiente paso
                    </Button>
                  </div>
                </div>

                <StepIndicator
                  currentIndex={promoterStep}
                  steps={[
                    {
                      id: "s1",
                      title: "Conecta Stripe o MP",
                      description: "Cobra directo en tu cuenta desde el día 1.",
                      icon: <MessageCircle className="size-5" aria-hidden="true" />,
                    },
                    {
                      id: "s2",
                      title: "Activa con tu código",
                      description: "Verificación instantánea y RBAC multi-tenant.",
                      icon: <KeyRound className="size-5" aria-hidden="true" />,
                    },
                    {
                      id: "s3",
                      title: "Publica tu evento",
                      description: "Boletos, Mesas VIP y Cashless QR listos.",
                      icon: <Rocket className="size-5" aria-hidden="true" />,
                    },
                  ]}
                />
              </Surface>
            </FlowIn>

            <FlowIn delayMs={310} className="lg:col-span-5">
              <EmptyState
                className="h-full"
                illustration="no-tickets"
                title="Tu billetera está vacía"
                description="Tus pases con firma Ed25519 offline aparecerán aquí al confirmar tu primera compra."
                action={
                  <Button variant="primary" shape="pill" size="sm" onClick={() => setDrawerOpen(true)}>
                    Simular primera compra
                  </Button>
                }
              />
            </FlowIn>
          </div>

          {/* 7. Formularios completos (PhoneInput, Textarea, FileDropzone, Slider, Tooltip, Banner, Lightbox) */}
          <div className="grid gap-5 lg:grid-cols-12">
            <FlowIn delayMs={320} className="lg:col-span-6">
              <Surface elevation="low" className="h-full space-y-4 p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                    PhoneInput, Textarea &amp; FileDropzone
                  </h2>
                  <Chip tone="accent">&lt;4 KB vs 1 MB</Chip>
                </div>

                <PhoneInput
                  label="WhatsApp para envío de boletos"
                  value={phone}
                  onChange={setPhone}
                  hint="Reemplaza 673 KB de filament-phone-input por E.164 nativo."
                />

                <Textarea
                  label="Biografía / Descripción del evento (auto-grow)"
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  maxLength={280}
                  showCount
                  hint="Usa CSS field-sizing: content sin saltos horizontales."
                />

                <FileDropzone
                  label="Flyer o logo del organizador (Flyer-to-Event)"
                  variant="avatar"
                  file={uploadedFile}
                  previewUrl={DEMO_POSTERS[0]?.imageSrc}
                  onFileChange={setUploadedFile}
                />

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="surface"
                    shape="pill"
                    onClick={(e) => {
                      setLightboxOrigin(e.currentTarget);
                      setLightboxOpen(true);
                    }}
                  >
                    Abrir Flyer Lightbox (FLIP)
                  </Button>
                  <Tooltip
                    variant="toggletip"
                    label="Explicación del IVA 16% sobre comisiones"
                    content="El IVA 16% se calcula únicamente sobre la comisión de servicio y pasarela, nunca sobre el valor nominal del boleto."
                  />
                  <Tooltip content="Atajo rápido con skip-delay estilo Emil Kowalski">
                    {(props) => (
                      <Button {...props} size="sm" variant="ghost" shape="pill">
                        Hover / Focus Tooltip
                      </Button>
                    )}
                  </Tooltip>
                </div>
              </Surface>
            </FlowIn>

            <FlowIn delayMs={330} className="lg:col-span-6">
              <Surface elevation="low" className="flex h-full flex-col justify-between gap-4 p-6">
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                      Calculadora /fees (Slider), Banners &amp; Divider
                    </h2>
                    <Chip tone="success">SPEI $7 fijo</Chip>
                  </div>

                  <Slider
                    label="Precio nominal del boleto (snap magnético)"
                    min={50}
                    max={10000}
                    step={50}
                    snapPoints={[500, 1500, 3000, 5000, 7500, 10000]}
                    value={feeSimPrice}
                    onChange={setFeeSimPrice}
                    formatValue={(v) => `${MXN_FORMATTER.format(v)} MXN`}
                  />

                  <div className="rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-lowest)] p-3.5 text-[0.8125rem]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--ev-muted)]">Total comprador vía SPEI</span>
                      <span className="ev-tabular font-bold text-[var(--ev-on-bg)]">
                        {formatMxn(simTotals.total)}
                      </span>
                    </div>
                    <p className="mt-1 mb-0 text-xs text-[var(--ev-success)]">
                      {simTotals.savingLabel} frente a tarjeta · Organizador recibe 100% al instante.
                    </p>
                  </div>

                  <Divider label="o continúa con" />

                  {showCheckoutBanner ? (
                    <Banner
                      tone="info"
                      title="Ahorra pagando con SPEI o tarjeta digital"
                      description="Tu banco genera una tarjeta digital temporal en 5 segundos o paga por SPEI exacto sin sobrecargos."
                      onDismiss={() => setShowCheckoutBanner(false)}
                    />
                  ) : (
                    <Button size="sm" variant="ghost" shape="pill" onClick={() => setShowCheckoutBanner(true)}>
                      Mostrar aviso SPEI
                    </Button>
                  )}

                  <Banner
                    tone="warning"
                    title="Trust Tier 1 activo (Eventos gratuitos)"
                    description="Conecta Stripe Connect o Mercado Pago para cobrar boletos pagados al instante."
                  />
                </div>
              </Surface>
            </FlowIn>
          </div>

          {/* 8. Promoter Studio: StatCard + Sparkline + DataTable ordenable + Pagination + Calendar/TimeField */}
          <FlowIn delayMs={340}>
            <Surface elevation="low" className="space-y-5 p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-1">
                  <BrandLogo variant="studio" size="sm" className="text-[var(--ev-primary)]" />
                  <p className="m-0 text-[0.8125rem] text-[var(--ev-muted)]">
                    KPIs con Sparkline SVG, tabla ordenable accesible (cero @tanstack/react-table) y PrettyCalendar + PrettyTime.
                  </p>
                </div>
                <Chip tone="neutral">Studio Ready</Chip>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <StatCard
                  label="Ventas brutas (hoy)"
                  value={dataset === "empty" ? "$0.00" : "$148,500"}
                  delta={dataset === "empty" ? "0%" : "+24.6%"}
                  trend={dataset === "empty" ? "flat" : "up"}
                  helper="Liquidado directo a Stripe + MP"
                  sparkline={[18, 26, 22, 39, 48, 44, 62, 79]}
                />
                <StatCard
                  label="Boletos emitidos"
                  value={dataset === "empty" ? "0" : "1,284"}
                  delta="+182/hr"
                  trend="up"
                  helper="0 sobreventas (DO SQLite)"
                  sparkline={[12, 19, 31, 45, 52, 68, 74, 88]}
                />
                <StatCard
                  label="Tasa de disputas"
                  value="0.12%"
                  delta="-0.08%"
                  trend="down"
                  helper="Trust Tier 3 · Cashless habilitado"
                  sparkline={[0.35, 0.28, 0.24, 0.21, 0.18, 0.15, 0.14, 0.12]}
                />
              </div>

              <div className="grid gap-5 lg:grid-cols-12">
                <div className="min-w-0 space-y-3 lg:col-span-7">
                  <DataTable
                    caption="Órdenes recientes del evento"
                    rows={studioOrders}
                    getRowId={(r) => r.id}
                    selectedIds={tableSelected}
                    onSelectionChange={setTableSelected}
                    columns={[
                      {
                        id: "buyer",
                        header: "Comprador",
                        sortable: true,
                        sortValue: (r) => r.buyer,
                        render: (r) => (
                          <div className="flex min-w-0 items-center gap-2">
                            <Avatar name={r.buyer} size="xs" />
                            <span className="truncate font-medium">{r.buyer}</span>
                          </div>
                        ),
                      },
                      {
                        id: "tier",
                        header: "Fase",
                        render: (r) => <span className="text-[var(--ev-secondary)]">{r.tier}</span>,
                      },
                      {
                        id: "qty",
                        header: "Cant.",
                        align: "right",
                        sortable: true,
                        sortValue: (r) => r.qty,
                        render: (r) => r.qty,
                      },
                      {
                        id: "total",
                        header: "Total MXN",
                        align: "right",
                        sortable: true,
                        sortValue: (r) => r.totalCents,
                        render: (r) => MXN_FORMATTER.format(r.totalCents / 100),
                      },
                    ]}
                  />
                  <Pagination page={tablePage} totalPages={12} onPageChange={setTablePage} />
                </div>

                <div className="flex flex-col gap-4 sm:flex-row lg:col-span-5 lg:flex-col">
                  <Calendar value={eventDate} onChange={setEventDate} className="max-w-none" />
                  <TimeField
                    label="Apertura de puertas"
                    value={eventTime}
                    onChange={setEventTime}
                    hint={eventDate ? `Fecha elegida: ${eventDate} · ${eventTime}` : undefined}
                  />
                </div>
              </div>
            </Surface>
          </FlowIn>

          {/* 9. Wallet Digital TicketPass (Ed25519) & Drop Countdown Split-Flap */}
          <div className="grid gap-5 lg:grid-cols-12">
            <FlowIn delayMs={350} className="lg:col-span-7">
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                    TicketPass (Wallet Ed25519 + Estados en Puerta)
                  </h2>
                  <ChoiceGroup
                    label="Estado del pase"
                    value={passStatus}
                    onChange={setPassStatus}
                    tone="mono"
                    options={[
                      { value: "valid", label: "Válido" },
                      { value: "scanned", label: "Escaneado" },
                      { value: "courtesy", label: "Cortesía" },
                      { value: "vip-table", label: "Mesa VIP" },
                      { value: "transferred", label: "Transferido" },
                      { value: "revoked", label: "Revocado" },
                    ]}
                  />
                </div>
                <TicketPass
                  interactive
                  eventTitle={fx.eventTitle}
                  tierLabel="VIP — Fase 2"
                  holderName={fx.userName}
                  venue={fx.venueChip}
                  month={fx.month}
                  day={fx.day}
                  seatLabel={selectedSeats.length > 0 ? `Zona Oro · ${selectedSeats.join(", ")}` : "Admisión General"}
                  code="v1.EVN-9F4A.k2.8c1e"
                  status={passStatus}
                  actions={
                    <>
                      <Button size="sm" variant="primary" shape="pill" leftIcon={<Wallet className="size-3.5" aria-hidden="true" />}>
                        Apple Wallet
                      </Button>
                      <CopyButton value="v1.EVN-9F4A.k2.8c1e" label="Copiar código" />
                    </>
                  }
                />
              </div>
            </FlowIn>

            <FlowIn delayMs={360} className="lg:col-span-5">
              <Surface elevation="low" className="flex h-full flex-col justify-between gap-5 p-6">
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="m-0 text-[1.0625rem] font-semibold tracking-[-0.02em]">
                      Countdown Split-Flap
                    </h2>
                    <Chip tone="accent">Drops &amp; Holds</Chip>
                  </div>

                  <div className="space-y-2">
                    <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">
                      Preventa Drop (Waiting Room)
                    </p>
                    <Countdown remainingSeconds={183_420 + holdSeconds} showDays label="Inicio del drop" />
                  </div>

                  <div className="space-y-2">
                    <p className="m-0 text-xs font-medium text-[var(--ev-muted)]">
                      Hold temporal en checkout (10:00 DO Alarm)
                    </p>
                    <Countdown
                      remainingSeconds={holdSeconds}
                      showDays={false}
                      tone={holdSeconds < 120 ? "danger" : "warning"}
                      label="Tiempo restante de reserva"
                    />
                  </div>
                </div>
              </Surface>
            </FlowIn>
          </div>

          {/* 10. Shows.link completo al estilo Stepbro — Vista Escritorio & Móvil */}
          <FlowIn delayMs={370}>
            <Surface elevation="low" className="space-y-6 p-5 sm:p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="m-0 text-lg font-semibold tracking-[-0.025em]">
                    Shows.link Completo — Versión Escritorio &amp; Móvil (Stepbro)
                  </h2>
                  <p className="mt-0.5 mb-0 text-xs text-[var(--ev-muted)]">
                    Alterna entre <strong>Escritorio</strong> y <strong>Simulación Móvil (390px)</strong> para inspeccionar{" "}
                    <code className="ev-tabular">TopNavbar</code> (popover vs cortina frosted 100dvh),{" "}
                    <code className="ev-tabular">FilterPanel</code> (popover vs sheet), grilla 4:5, fases y footer SEO.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <ChoiceGroup
                    label="Modo de vista previa"
                    tone="mono"
                    value={previewViewport}
                    onChange={setPreviewViewport}
                    options={[
                      { value: "desktop", label: "Escritorio", icon: <Monitor className="size-3.5" aria-hidden="true" /> },
                      { value: "mobile", label: "Móvil 390px", icon: <Smartphone className="size-3.5" aria-hidden="true" /> },
                    ]}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    shape="pill"
                    onClick={() => setNavSignedIn((s) => !s)}
                  >
                    {navSignedIn ? "Ver Invitado" : "Ver Sesión"}
                  </Button>
                </div>
              </div>

              {/* Marco responsivo (full-width en Escritorio o chasis OLED 390px en Móvil) */}
              <div
                className={
                  previewViewport === "mobile"
                    ? "mx-auto w-full max-w-[24.375rem] min-w-0 space-y-5 rounded-[2rem] border border-[var(--ev-outline-strong)] bg-[var(--ev-bg)] p-4 shadow-[var(--ev-shadow-lg)]"
                    : "min-w-0 space-y-6"
                }
              >
                {/* TopNavbar (Popover translúcido desktop / Cortina 100dvh frosted móvil) */}
                <TopNavbar
                  stickyFold
                  user={navSignedIn ? { name: fx.userName, email: fx.email } : null}
                  onLoginClick={() => setNavSignedIn(true)}
                  sections={navMenuSections}
                  promoCta={{
                    prefix: "¿Organizas shows?",
                    label: "Súmate como promotor",
                    onClick: () =>
                      toast({
                        title: "Onboarding Self-Serve",
                        description: "Activa eventos gratis en 0 min o conecta Stripe/MP.",
                        tone: "success",
                      }),
                  }}
                  menuPresentation={previewViewport === "mobile" ? "fullscreen" : "popover"}
                />

                {/* Barra de búsqueda + FilterPanel (Popover desktop / Sheet móvil) */}
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <SearchBar
                      value={searchQuery}
                      onChange={setSearchQuery}
                      options={dataset === "empty" ? [] : searchOptions}
                      globalShortcut={false}
                      onSelect={(opt) => setSearchQuery(opt.title)}
                    />
                  </div>
                  <FilterPanel
                    groups={filterGroups}
                    selectedId={selectedFilter}
                    onSelect={setSelectedFilter}
                    onReset={() => setSelectedFilter("all")}
                    presentation={previewViewport === "mobile" ? "sheet" : "popover"}
                  />
                </div>

                {/* Grilla 4:5 "Esta semana en México" (2-col móvil / 4-col escritorio con caption debajo) */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="m-0 text-base font-semibold tracking-[-0.02em]">
                      Esta semana en México <span className="font-normal text-[var(--ev-muted)]">· 7–13 Dic</span>
                    </h3>
                    <Chip tone="neutral">4:5 below</Chip>
                  </div>
                  <div
                    className={
                      previewViewport === "mobile"
                        ? "grid grid-cols-2 gap-3"
                        : "grid grid-cols-2 gap-3.5 sm:grid-cols-4"
                    }
                  >
                    {DEMO_POSTERS.map((poster) => (
                      <PosterCard
                        key={`week-${poster.id}`}
                        aspect="portrait"
                        captionPlacement="below"
                        title={poster.title}
                        dateLabel={poster.dateLabel}
                        venue={poster.venue}
                        city={poster.city}
                        imageSrc={poster.imageSrc}
                        accentColor={poster.accent}
                        topRightBadge={
                          <Chip tone="warning" icon={<Flame className="size-3" aria-hidden="true" />}>
                            {poster.badge}
                          </Chip>
                        }
                        onClick={() => setLightboxOpen(true)}
                      />
                    ))}
                  </div>
                </div>

                <Divider />

                {/* 11. Página de Evento completa (OrganizerPill, HeroFlyer, EventMetaRow, TicketTierRow, FeeBreakdown) */}
                <div
                  className={
                    previewViewport === "mobile"
                      ? "min-w-0 space-y-5"
                      : "grid min-w-0 gap-6 lg:grid-cols-12"
                  }
                >
                  <div className={previewViewport === "mobile" ? "min-w-0 space-y-4" : "min-w-0 space-y-4 lg:col-span-6"}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <OrganizerPill
                        organizers={fx.organizers}
                        onClick={() =>
                          toast({ title: fx.organizers[0]?.name ?? "Organizador", description: "183 shows · 51.9 mil asistentes", tone: "neutral" })
                        }
                      />
                      <ChoiceGroup
                        label="Ajuste del flyer"
                        value={heroFit}
                        onChange={setHeroFit}
                        options={[
                          { value: "cover", label: "16:9 Cover" },
                          { value: "contain", label: "Contain Blur" },
                        ]}
                      />
                    </div>

                    <HeroFlyer
                      src={DEMO_POSTERS[0]?.imageSrc}
                      alt={fx.eventTitle}
                      fit={heroFit}
                      onExpand={(el) => {
                        setLightboxOrigin(el);
                        setLightboxOpen(true);
                      }}
                    />

                    <div className="flex flex-wrap gap-1.5">
                      <Chip tone="warning" icon={<Flame className="size-3" aria-hidden="true" />}>
                        Hype
                      </Chip>
                      <Chip tone="neutral" icon={<MapPin className="size-3" aria-hidden="true" />}>
                        {fx.cityLabel}
                      </Chip>
                      <Chip tone="neutral">Adultos +18</Chip>
                    </div>

                    <div className="space-y-2">
                      <EventMetaRow
                        leading={<DateBadge month={fx.month} day={fx.day} size="sm" tone="accent" />}
                        title={fx.dateLine}
                        subtitle="Agregar a Google / Apple Calendar"
                        onClick={() => toast({ title: "Evento listo para calendario (.ics)", tone: "success" })}
                      />
                      <EventMetaRow
                        leading={
                          <span className="inline-flex size-10 items-center justify-center rounded-[var(--ev-radius-sm)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-on-bg)]">
                            <MapPin className="size-4" aria-hidden="true" />
                          </span>
                        }
                        title={fx.venueChip}
                        subtitle="Abrir ubicación en Google Maps"
                        trailing="external"
                        href="https://maps.google.com"
                        external
                      />
                      <EventMetaRow
                        surface="card"
                        leading={
                          <span className="inline-flex size-9 items-center justify-center rounded-full bg-[var(--ev-surface)] text-[var(--ev-on-bg)]">
                            <Share2 className="size-4" aria-hidden="true" />
                          </span>
                        }
                        title="Compartir show"
                        subtitle="Enlace directo con atribución ?rp="
                        onClick={() => toast({ title: "Enlace copiado", description: "eventos.now/e/afrodise?rp=sofia", tone: "success" })}
                      />
                    </div>
                  </div>

                  <div className={previewViewport === "mobile" ? "min-w-0 space-y-3" : "min-w-0 space-y-3 lg:col-span-6"}>
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="m-0 text-base font-bold">Tickets</h3>
                      <Chip tone="neutral" mono>
                        {tierTotalQty} {tierTotalQty === 1 ? "boleto" : "boletos"}
                      </Chip>
                    </div>

                    <TicketTierRow
                      name="VIP — RELEASE 3"
                      subtitle="Acceso preferente + barra dedicada"
                      description="Incluye acceso prioritario sin fila, zona elevada con vista al booth y baños privados."
                      priceLabel="$900 MXN"
                      thumbnailSrc={DEMO_POSTERS[0]?.imageSrc}
                      badge={{ label: "Últimos", tone: "warning", icon: <Flame className="size-3" aria-hidden="true" /> }}
                      quantity={vipQty}
                      onQuantityChange={setVipQty}
                    />

                    <TicketTierRow
                      name="EARLY ACCESS"
                      subtitle="Debes llegar antes de las 6:00 PM"
                      priceLabel="$250 MXN"
                      thumbnailSrc={DEMO_POSTERS[1]?.imageSrc}
                      badge={{ label: "Agotándose", tone: "accent" }}
                      quantity={earlyQty}
                      onQuantityChange={setEarlyQty}
                    />

                    <TicketTierRow
                      name="ZONA ORO — ASIENTOS NUMERADOS"
                      subtitle="Elige fila y asiento en tiempo real"
                      priceLabel="$1,200 MXN"
                      mode="picker"
                      quantity={selectedSeats.length}
                      pickerLabel="Elegir asientos"
                      pickerSummary={selectedSeats.length > 0 ? `Seleccionados: ${selectedSeats.join(", ")}` : undefined}
                      onOpenPicker={() =>
                        toast({
                          title: "Selector de asientos sincronizado",
                          description: "Usa el mapa SeatGrid arriba para modificar tu lote.",
                          tone: "neutral",
                        })
                      }
                    />

                    <TicketTierRow
                      name="MESA VIP SILVER (6 PERSONAS)"
                      subtitle="Incluye 6 accesos + botella nacional"
                      priceLabel="$6,500 MXN"
                      soldOut
                      onWaitlist={() =>
                        toast({
                          title: "Anotado en Lista de Espera",
                          description: "Te avisaremos por WhatsApp si se libera una mesa.",
                          tone: "success",
                        })
                      }
                    />

                    <FeeBreakdown
                      items={[
                        {
                          id: "sub",
                          label: tierTotalQty > 0 ? `${tierTotalQty}× Boletos seleccionados` : "Selecciona boletos",
                          amount: MXN_FORMATTER.format(tierCalc.subtotal / 100),
                        },
                        {
                          id: "svc",
                          label: "Cargo por servicio eventos.now",
                          amount: MXN_FORMATTER.format(tierCalc.platformFee / 100),
                        },
                        {
                          id: "gw",
                          label: "Procesamiento SPEI + IVA 16%",
                          amount: MXN_FORMATTER.format((tierCalc.gatewayFee + tierCalc.vat) / 100),
                          tooltip: "IVA 16% aplicado exclusivamente sobre la comisión tecnológica y procesamiento.",
                        },
                        {
                          id: "save",
                          label: "Ahorro SPEI vs tarjeta",
                          amount: tierTotalQty > 0 ? tierCalc.savingLabel : "$0.00",
                          tone: "discount",
                        },
                      ]}
                      totalAmount={formatMxn(tierCalc.total)}
                      footnote="Cobro directo no custodio a la cuenta del organizador."
                    />
                  </div>
                </div>

                <Divider />

                {/* 12. Perfil /o/{slug}, /login, /cashless, Cobro directo /promoters, /apps y SiteFooter */}
                <div
                  className={
                    previewViewport === "mobile"
                      ? "min-w-0 space-y-5"
                      : "grid min-w-0 gap-5 lg:grid-cols-12"
                  }
                >
                  <div className={previewViewport === "mobile" ? "min-w-0 space-y-4" : "min-w-0 space-y-4 lg:col-span-6"}>
                    <ProfileHeaderCard
                      name="Tempo Club"
                      stats={[
                        { value: "183", label: "shows" },
                        { value: "51.9 mil", label: "asistentes" },
                      ]}
                      links={[
                        { id: "ig", label: "Instagram", href: "https://instagram.com" },
                        { id: "tt", label: "TikTok", href: "https://tiktok.com" },
                        { id: "yt", label: "YouTube", href: "https://youtube.com" },
                        { id: "sc", label: "SoundCloud", href: "https://soundcloud.com" },
                        { id: "web", label: "Sitio web", href: "https://eventos.now" },
                      ]}
                      bio={"Music with purpose®\nPowered by @voidacoustics\nAv. Universidad 351 · Querétaro, MX."}
                    />

                    <CashlessBalance
                      balanceLabel={formatMxn(cashlessCents)}
                      onTopUp={() => {
                        setCashlessCents((prev) => prev + 20_000);
                        toast({ title: "+$200.00 MXN recargados", description: "Saldo sincronizado en CashlessEventDO.", tone: "success" });
                      }}
                    />

                    <div className="space-y-2">
                      <ActivityItem
                        icon={<CreditCard className="size-4" />}
                        title="Mercado Pago Split"
                        description="Recibiste pago directo · 1× VIP Release 3"
                        timestamp="ahora"
                        amount="+$900.00"
                        tone="success"
                      />
                      <ActivityItem
                        icon={<Zap className="size-4" />}
                        title="Stripe Connect · SPEI"
                        description="Liquidación instantánea · Mesa VIP Silver"
                        timestamp="hace 2 min"
                        amount="+$6,500.00"
                        tone="success"
                      />
                      <ActivityItem
                        icon={<QrCode className="size-4" />}
                        title="Puerta Norte · Staff Offline"
                        description="Validación Ed25519 · 2.4 ms"
                        timestamp="hace 14 s"
                        amount="Válido"
                      />
                    </div>
                  </div>

                  <div className={previewViewport === "mobile" ? "min-w-0 space-y-4" : "min-w-0 space-y-4 lg:col-span-6"}>
                    <Surface elevation="lowest" className="space-y-3 p-5">
                      <div className="space-y-1 text-center">
                        <h3 className="m-0 text-lg font-bold tracking-[-0.02em]">Iniciar sesión</h3>
                        <p className="m-0 text-xs text-[var(--ev-muted)]">
                          Sin contraseñas obligatorias · Passkeys, Apple o Google.
                        </p>
                      </div>
                      <div className="space-y-2">
                        <AuthButton
                          provider="passkey"
                          onClick={() => toast({ title: "Passkey / FaceID listo", description: "WebAuthn Conditional UI activo.", tone: "success" })}
                        />
                        <AuthButton
                          provider="google"
                          onClick={() => toast({ title: "Google OAuth", description: "Redirigiendo a Better Auth…", tone: "neutral" })}
                        />
                        <AuthButton
                          provider="apple"
                          onClick={() => toast({ title: "Apple Sign-In", description: "Autenticación nativa iOS/macOS.", tone: "neutral" })}
                        />
                        <Divider label="o con código único" />
                        <AuthButton
                          provider="email"
                          onClick={() => toast({ title: "OTP enviado", description: "Revisa tu correo o WhatsApp.", tone: "neutral" })}
                        />
                      </div>
                    </Surface>

                    <QrActionCard
                      title="App Staff Offline (Puerta & Cashless)"
                      description="¿Estás en computadora? Apunta la cámara de tu celular para instalar eventos.now Staff en iOS o Android."
                      actions={
                        <>
                          <BrandLogo variant="staff" size="sm" className="mr-1 text-[var(--ev-primary)]" />
                          <StoreBadge
                            platform="ios"
                            onClick={() => toast({ title: "App Store · eventos.now Staff", tone: "neutral" })}
                          />
                          <StoreBadge
                            platform="android"
                            onClick={() => toast({ title: "Google Play · eventos.now Staff", tone: "neutral" })}
                          />
                        </>
                      }
                    />
                  </div>
                </div>

                {/* SiteFooter con marca oficial, directorio SEO en pestañas, Powered by y LocaleSelect */}
                <SiteFooter
                  showPoweredBy
                  promoterCta={{
                    prefix: "¿Organizas shows?",
                    label: "Súmate como promotor",
                    onClick: () => setActiveNav("studio"),
                  }}
                  directoryTabs={[
                    {
                      id: "cities",
                      label: "Ciudades",
                      entries: [
                        { id: "c1", label: "CDMX", meta: "42 shows" },
                        { id: "c2", label: "Puebla", meta: "28 shows" },
                        { id: "c3", label: "Querétaro", meta: "27 shows" },
                        { id: "c4", label: "Guadalajara", meta: "19 shows" },
                        { id: "c5", label: "Monterrey", meta: "16 shows" },
                        { id: "c6", label: "Tulum", meta: "11 shows" },
                      ],
                    },
                    {
                      id: "organizers",
                      label: "Organizadores",
                      entries: [
                        { id: "o1", label: "Tempo Club", meta: "8 shows" },
                        { id: "o2", label: "DUNA CLUB", meta: "6 shows" },
                        { id: "o3", label: "Vivo Sessions", meta: "4 shows" },
                        { id: "o4", label: "Fractal", meta: "3 shows" },
                        { id: "o5", label: "Afrodise", meta: "2 shows" },
                        { id: "o6", label: "Sirilo House", meta: "6 shows" },
                      ],
                    },
                    {
                      id: "cats",
                      label: "Categorías",
                      entries: [
                        { id: "k1", label: "Música", meta: "112 shows" },
                        { id: "k2", label: "Networking", meta: "18 shows" },
                        { id: "k3", label: "Comedia", meta: "12 shows" },
                      ],
                    },
                  ]}
                  columns={[
                    {
                      title: "Producto",
                      links: [{ label: "Promotores" }, { label: "Cashless QR" }, { label: "App Staff" }, { label: "Cargos" }],
                    },
                    {
                      title: "Soporte",
                      links: [
                        { label: "Ayuda", external: true, href: "https://wa.me/525500000000" },
                        { label: "Reembolsos" },
                        { label: "Privacidad" },
                        { label: "Términos" },
                      ],
                    },
                    {
                      title: "Prensa",
                      links: [{ label: "Logos" }, { label: "Presskit" }],
                    },
                  ]}
                  copyright="© 2026 eventos.now México. Intermediario tecnológico no custodio."
                  locale={footerLocale}
                  onLocaleChange={(next) => {
                    setFooterLocale(next);
                    toast({ title: `Idioma: ${next}`, tone: "neutral" });
                  }}
                />
              </div>
            </Surface>
          </FlowIn>
        </main>
      </div>

      {/* Floating Bottom Dock móvil estilo Stepbro */}
      <div className="fixed inset-x-0 bottom-3 z-40 px-4 lg:hidden">
        <MobileDock
          items={navItems}
          activeId={activeNav}
          onSelect={setActiveNav}
          actionButton={
            <PopoverMenu
              triggerLabel="Opciones rápidas móvil"
              align="end"
              items={menuItems}
              trigger={({ id, popoverTarget, expanded, onKeyDown }) => (
                <Button
                  id={id}
                  popoverTarget={popoverTarget}
                  aria-haspopup="menu"
                  aria-expanded={expanded}
                  onKeyDown={onKeyDown}
                  size="icon"
                  shape="pill"
                  variant="primary"
                  className="size-14 shadow-[var(--ev-shadow-md)]"
                  aria-label="Abrir opciones rápidas"
                  haptic
                >
                  <SlidersHorizontal className="size-5" aria-hidden="true" />
                </Button>
              )}
            />
          }
        />
      </div>

      {/* Modal Top-Layer nativo (<dialog>) */}
      <Dialog
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Confirmar reserva"
        description="Bloqueo atómico de 10 minutos con cálculo transparente en centavos."
        footer={
          <>
            <Button variant="ghost" shape="pill" onClick={() => setModalOpen(false)}>
              Cancelar
            </Button>
            <Button
              variant="primary"
              shape="pill"
              onClick={() => {
                setModalOpen(false);
                simulatePayment();
              }}
              haptic
            >
              Pagar {formatMxn(calc.total)}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm">
          <div className="flex justify-between gap-4">
            <span className="min-w-0 truncate text-[var(--ev-secondary)]">
              {qty}× {fx.eventTitle}
            </span>
            <span className="ev-tabular shrink-0 font-medium">
              {MXN_FORMATTER.format(calc.subtotal / 100)}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-[var(--ev-secondary)]">Cargo de servicio eventos.now</span>
            <span className="ev-tabular shrink-0 font-medium">
              {MXN_FORMATTER.format(calc.platformFee / 100)}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-[var(--ev-secondary)]">{calc.feeLabel}</span>
            <span className="ev-tabular shrink-0 font-medium">
              {MXN_FORMATTER.format((calc.gatewayFee + calc.vat) / 100)}
            </span>
          </div>
          <div className="flex justify-between gap-4 border-t border-[var(--ev-outline-variant)] pt-3 text-base font-semibold">
            <span>Total a pagar</span>
            <span className="ev-tabular shrink-0">{formatMxn(calc.total)}</span>
          </div>
        </div>
      </Dialog>

      {/* Bottom Sheet móvil nativo arrastrable 1:1 con snap points (<dialog data-placement="sheet">) */}
      <Dialog
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        placement="sheet"
        animation="sheet-slide"
        snapPoints={["half", "full"]}
        title="Tu pase en Apple & Google Wallet"
        description="Arrastra hacia arriba/abajo para cambiar snap (half/full) o cerrar con inercia."
        footer={
          <Button variant="primary" shape="pill" className="w-full" onClick={() => setSheetOpen(false)} haptic>
            Entendido
          </Button>
        }
      >
        <Surface elevation="base" stub className="relative overflow-hidden p-5">
          <AmbientBackground intensity={0.22} />
          <div className="relative z-1 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <Chip tone="live" liveDot>
                Ed25519 Activo
              </Chip>
              <p className="mt-2 mb-0 truncate text-[1.0625rem] font-semibold">{fx.eventTitle}</p>
              <p className="ev-tabular m-0 text-[0.8125rem] text-[var(--ev-muted)]">EVN-9F4A-2026</p>
            </div>
            <div className="flex size-16 shrink-0 items-center justify-center rounded-[var(--ev-radius-sm)] bg-[var(--ev-primary)] text-[var(--ev-on-primary)]">
              <QrCode className="size-9" aria-hidden="true" />
            </div>
          </div>
        </Surface>
      </Dialog>

      {/* Slide-Over Checkout Drawer (<dialog data-placement="end"> — replica #review-order-modal) */}
      <Dialog
        open={drawerOpen}
        onClose={() => {
          setDrawerOpen(false);
          setTermsError(undefined);
        }}
        placement="end"
        title="Confirma tu orden"
        description="Arrastra hacia la derecha para cerrar o revisa tu desglose transparente."
        footer={
          <Button
            variant="primary"
            shape="pill"
            size="lg"
            className="w-full"
            onClick={() => {
              if (!termsAccepted) {
                setTermsError("Debes aceptar los términos del organizador antes de pagar.");
                return;
              }
              setTermsError(undefined);
              setDrawerOpen(false);
              simulatePayment();
            }}
            haptic
          >
            Confirmar y pagar {formatMxn(calc.total)}
          </Button>
        }
      >
        <div className="space-y-4">
          <div className="space-y-2.5 rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-4 text-sm">
            <div className="flex justify-between gap-3">
              <span className="min-w-0 truncate text-[var(--ev-secondary)]">
                {qty}× {fx.eventTitle}
              </span>
              <span className="ev-tabular shrink-0 font-medium">
                {MXN_FORMATTER.format(calc.subtotal / 100)}
              </span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="text-[var(--ev-secondary)]">Servicio + {calc.feeLabel}</span>
              <span className="ev-tabular shrink-0 font-medium">
                {MXN_FORMATTER.format((calc.platformFee + calc.gatewayFee + calc.vat) / 100)}
              </span>
            </div>
            <div className="flex justify-between gap-3 border-t border-[var(--ev-outline-variant)] pt-2.5 text-base font-semibold">
              <span>Total</span>
              <span className="ev-tabular shrink-0">{formatMxn(calc.total)}</span>
            </div>
          </div>

          <Input
            label="Nombre completo"
            name="name"
            autoComplete="name"
            defaultValue={fx.userName}
          />
          <Input
            label="Correo electrónico"
            type="email"
            name="checkout-email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <PhoneInput
            label="WhatsApp"
            value={phone}
            onChange={setPhone}
          />
          <Checkbox
            checked={termsAccepted}
            onChange={(e) => {
              setTermsAccepted(e.target.checked);
              if (e.target.checked) setTermsError(undefined);
            }}
            error={termsError}
            tone="accent"
            label={
              <span>
                Confirmo que mis datos son correctos y acepto los{" "}
                <strong className="font-semibold underline underline-offset-2">
                  términos y condiciones
                </strong>{" "}
                del organizador.
              </span>
            }
            description="Los reembolsos proceden únicamente en caso de cancelación o reprogramación."
          />
        </div>
      </Dialog>

      {/* Laboratorio interactivo de animaciones de Modal / Sheet */}
      <Dialog
        open={modalLabOpen}
        onClose={() => setModalLabOpen(false)}
        placement={modalLabPlacement}
        animation={modalLabAnim}
        originEl={modalLabOrigin}
        variant={modalLabVariant}
        {...(modalLabPlacement === "sheet" ? { snapPoints: ["half", "full"] as const } : {})}
        title={
          modalLabVariant === "danger"
            ? "Cancelar evento y reembolsar"
            : `Modal · ${modalLabAnim}`
        }
        description={
          modalLabVariant === "danger"
            ? "Esta acción revoca los QRs Ed25519 y dispara reembolsos en Stripe/MP."
            : modalLabPlacement === "sheet"
              ? "Toca el handle o arrastra para alternar entre half y full."
              : "Abierto con conciencia de originEl y limpieza determinista al desmontar."
        }
        footer={
          <>
            <Button variant="ghost" shape="pill" onClick={() => setModalLabOpen(false)}>
              Cerrar
            </Button>
            <Button
              variant={modalLabVariant === "danger" ? "danger" : "primary"}
              shape="pill"
              onClick={() => {
                setModalLabOpen(false);
                toast({
                  title: `Modal ${modalLabAnim} verificado`,
                  tone: modalLabVariant === "danger" ? "danger" : "success",
                });
              }}
              haptic
            >
              {modalLabVariant === "danger" ? "Confirmar revocación" : "Listo"}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm text-[var(--ev-secondary)]">
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone={modalLabVariant === "danger" ? "danger" : "accent"} mono>
              {modalLabAnim}
            </Chip>
            <Chip tone="neutral" mono>
              {modalLabPlacement}
            </Chip>
          </div>
          <p className="m-0">
            Respetando <code className="ev-tabular">--ev-motion-scale</code> y{" "}
            <code className="ev-tabular">prefers-reduced-motion</code>; en modo{" "}
            <code className="ev-tabular">liquid-goo</code> inyecta el singleton{" "}
            <code className="ev-tabular">&lt;svg id=&quot;ev-liquid-goo&quot;&gt;</code> bajo demanda.
          </p>
        </div>
      </Dialog>

      {/* Lightbox fullscreen nativo (<dialog data-placement="lightbox">) */}
      <Lightbox
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        originEl={lightboxOrigin}
        src={DEMO_POSTERS[0]?.imageSrc ?? ""}
        alt="Flyer oficial Aaron Sevilla + Mijangos"
        caption="Aaron Sevilla + Mijangos · Triacanthos Vinícola · Toca para acercar 1.5×"
      />

      {/* Contenedor Top-Layer global de notificaciones (<Toaster popover="manual" />) */}
      <Toaster />
    </div>
  );
}
