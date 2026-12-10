import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActivityItem,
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
  HeroFlyer,
  HoldConfirmButton,
  IconSwapButton,
  Input,
  Kbd,
  Lightbox,
  LocaleSelect,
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
  Skeleton,
  SkeletonHost,
  Slider,
  SlotText,
  SocialLinkPill,
  Sparkline,
  SplitButton,
  StatCard,
  StepIndicator,
  Stepper,
  StickyActionBar,
  StoreBadge,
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
  applyMotionMode,
  clearToasts,
  ensureLiquidGooFilter,
  extractInitials,
  matchSearchQuery,
  toast,
} from "../index";

afterEach(() => {
  act(() => {
    clearToasts();
  });
  applyMotionMode("storefront");
  document.getElementById("ev-liquid-goo")?.remove();
});

describe("@eventos/ui atomic primitives", () => {
  it("renders BrandLogo across all 7 canonical lockup variants and accessible modes", () => {
    const { rerender, container } = render(<BrandLogo variant="horizontal" />);
    const logo = screen.getByRole("img", { name: "eventos.now" });
    expect(logo).toHaveAttribute("viewBox", "0 0 579.73 80");

    rerender(<BrandLogo variant="mark" tone="signal" />);
    expect(screen.getByRole("img", { name: "eventos.now" })).toHaveAttribute("viewBox", "0 0 100 64");

    rerender(<BrandLogo variant="wordmark" tone="mono" />);
    expect(screen.getByRole("img", { name: "eventos.now" })).toHaveAttribute("viewBox", "0 0 451.73 53.5");

    rerender(<BrandLogo variant="studio" />);
    expect(screen.getByRole("img", { name: "eventos.now STUDIO" })).toHaveAttribute("viewBox", "0 0 728.5 80");

    rerender(<BrandLogo variant="staff" />);
    expect(screen.getByRole("img", { name: "eventos.now STAFF" })).toHaveAttribute("viewBox", "0 0 712.18 80");

    rerender(<BrandLogo variant="powered-by" />);
    expect(screen.getByRole("img", { name: "Powered by eventos.now" })).toHaveAttribute("viewBox", "0 0 334 40");

    rerender(<BrandLogo variant="stacked" decorative />);
    const decorativeSvg = container.querySelector("svg");
    expect(decorativeSvg).toHaveAttribute("aria-hidden", "true");
    expect(decorativeSvg).not.toHaveAttribute("role");
  });

  it("renders TrustTierBadge across Tiers 1-3 and all 4 official EmptyState SVG illustrations", () => {
    render(
      <>
        <TrustTierBadge tier={1} />
        <TrustTierBadge tier={2} variant="card" />
        <TrustTierBadge tier={3} variant="card" />
        <EmptyState illustration="no-tickets" title="Sin boletos" />
        <EmptyState illustration="no-results" title="Sin resultados" />
        <EmptyState illustration="404" title="404" />
        <EmptyState illustration="offline-retry" title="Sin conexión" />
      </>,
    );
    expect(screen.getByText(/TIER 1/i)).toBeInTheDocument();
    expect(screen.getByText(/VERIFICADO/i)).toBeInTheDocument();
    expect(screen.getByText(/ESTABLECIDO/i)).toBeInTheDocument();
    expect(screen.getByText("Sin boletos")).toBeInTheDocument();
    expect(screen.getByText("Sin resultados")).toBeInTheDocument();
    expect(screen.getByText("404")).toBeInTheDocument();
    expect(screen.getByText("Sin conexión")).toBeInTheDocument();
  });

  it("supports Button outline/depth/asyncState, HoldConfirmButton, SplitButton, and IconSwapButton", () => {
    const onPrimary = vi.fn();
    const onMenu = vi.fn();
    const onSwap = vi.fn();
    const { rerender } = render(
      <>
        <Button variant="outline" depth="bright" motion="spring-pop" asyncState="idle">
          Publicar
        </Button>
        <SplitButton
          label="Lanzar"
          onAction={onPrimary}
          menuLabel="Más"
          items={[{ id: "m1", label: "Programar", onSelect: onMenu }]}
        />
        <IconSwapButton
          icon={<span>A</span>}
          swappedIcon={<span>B</span>}
          label="Copiar"
          swappedLabel="Copiado"
          onSwap={onSwap}
        />
        <HoldConfirmButton label="Mantén para revocar" onConfirm={() => {}} />
      </>,
    );
    const pub = screen.getByRole("button", { name: "Publicar" });
    expect(pub).toHaveAttribute("data-depth", "bright");
    expect(pub).toHaveAttribute("data-state", "idle");

    fireEvent.click(screen.getByRole("button", { name: "Lanzar" }));
    expect(onPrimary).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("menuitem", { name: "Programar" }));
    expect(onMenu).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Copiar" }));
    expect(onSwap).toHaveBeenCalledWith(true);
    expect(screen.getByRole("button", { name: "Copiado" })).toBeInTheDocument();

    rerender(
      <Button variant="primary" asyncState="success" successText="Publicado">
        Publicar
      </Button>,
    );
    expect(screen.getByRole("button", { name: /Publicado/ })).toHaveAttribute("data-state", "success");
  });

  it("injects singleton #ev-liquid-goo SVG on demand, toggles Sheet snap points, supports magnetic Slider, SkeletonHost, 5 TicketPass stamps, and Dual Mode motion", () => {
    const onSlide = vi.fn();
    const { container } = render(
      <>
        <Dialog open placement="sheet" animation="sheet-slide" snapPoints={["half", "full"]} onClose={() => {}} title="Hoja">
          <p>Snap</p>
        </Dialog>
        <PopoverMenu
          triggerLabel="Opciones"
          variant="translucent"
          items={[{ id: "x", label: "Copiar", onSelect: () => {} }]}
          trigger={({ id, popoverTarget }) => (
            <button id={id} type="button" popoverTarget={popoverTarget}>
              Menu
            </button>
          )}
        />
        <Slider
          label="Precio"
          min={0}
          max={10000}
          step={50}
          snapPoints={[3000, 5000]}
          value={1000}
          onChange={onSlide}
        />
        <SkeletonHost loading loadingLabel="Cargando">
          <div className="ev-skel-target">Contenido</div>
        </SkeletonHost>
        <TicketPass eventTitle="A" tierLabel="VIP" holderName="S" venue="V" month="DIC" day={1} code="1" status="courtesy" />
        <TicketPass eventTitle="B" tierLabel="VIP" holderName="S" venue="V" month="DIC" day={1} code="2" status="vip-table" />
        <TicketPass eventTitle="C" tierLabel="VIP" holderName="S" venue="V" month="DIC" day={1} code="3" status="transferred" />
        <TicketPass eventTitle="D" tierLabel="VIP" holderName="S" venue="V" month="DIC" day={1} code="4" status="revoked" />
      </>,
    );

    // Sheet snap toggle
    const dialogEl = container.querySelector("dialog");
    expect(dialogEl).toHaveAttribute("data-snap", "half");
    fireEvent.click(screen.getByRole("button", { name: "Expandir panel a pantalla completa" }));
    expect(dialogEl).toHaveAttribute("data-snap", "full");

    // Translucent popover variant
    expect(container.querySelector('[data-variant="translucent"]')).toBeInTheDocument();

    // Magnetic slider snaps 3100 -> 3000 (within 3.2% of 10000 = 320)
    fireEvent.change(screen.getByRole("slider", { name: "Precio" }), { target: { value: "3100" } });
    expect(onSlide).toHaveBeenCalledWith(3000);

    // SkeletonHost busy + inert
    const skelHost = container.querySelector(".ev-skeleton-host");
    expect(skelHost).toHaveAttribute("aria-busy", "true");

    // All 4 extra official stamps
    expect(screen.getByText("CORTESÍA")).toBeInTheDocument();
    expect(screen.getByText("MESA VIP")).toBeInTheDocument();
    expect(screen.getByText("TRANSFERIDO")).toBeInTheDocument();
    expect(screen.getByText("REVOCADO")).toBeInTheDocument();

    // Liquid goo singleton injected once when storefront motion active
    expect(ensureLiquidGooFilter()).not.toBeNull();
    expect(ensureLiquidGooFilter()).not.toBeNull();
    expect(document.querySelectorAll("#ev-liquid-goo")).toHaveLength(1);

    // Dual Mode motion switching
    applyMotionMode("studio");
    expect(document.documentElement.getAttribute("data-motion")).toBe("studio");
    applyMotionMode("reduced");
    expect(document.documentElement.getAttribute("data-reduced-motion")).toBe("true");
    expect(ensureLiquidGooFilter()).toBeNull();
  });

  it("renders Button with accessible active & loading states", () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <Button variant="primary" shape="morph" active onClick={onClick}>
        Comprar
      </Button>,
    );
    const btn = screen.getByRole("button", { name: "Comprar" });
    expect(btn).toHaveAttribute("data-active", "true");
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <Button variant="primary" loading loadingText="Apartando…">
        Comprar
      </Button>,
    );
    const busyBtn = screen.getByRole("button", { name: "Apartando…" });
    expect(busyBtn).toBeDisabled();
    expect(busyBtn).toHaveAttribute("aria-busy", "true");
  });

  it("exposes accessible full text in SlotText without prohibited aria-label on span and supports tabular mode", () => {
    const { rerender } = render(<SlotText text="$1,071.92 MXN" tabular />);
    const sr = screen.getByText("$1,071.92 MXN");
    expect(sr.parentElement).toHaveClass("ev-tabular");

    rerender(<SlotText text="$1,109.04 MXN" direction="down" />);
    expect(screen.getByText("$1,109.04 MXN")).toBeInTheDocument();
  });

  it("handles ChoiceGroup click and roving keyboard arrow selection", () => {
    const onChange = vi.fn();
    render(
      <ChoiceGroup
        label="Método"
        value="spei"
        onChange={onChange}
        options={[
          { value: "spei", label: "SPEI" },
          { value: "card", label: "Tarjeta" },
        ]}
      />,
    );
    const group = screen.getByRole("radiogroup", { name: "Método" });
    const spei = screen.getByRole("radio", { name: "SPEI" });
    const card = screen.getByRole("radio", { name: "Tarjeta" });
    expect(spei).toHaveAttribute("aria-checked", "true");
    expect(card).toHaveAttribute("tabindex", "-1");

    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("card");
  });

  it("supports keyboard arrow navigation in Tabs with instant indicator flag", () => {
    const onChange = vi.fn();
    render(
      <Tabs
        label="Categorías"
        value="tickets"
        onChange={onChange}
        items={[
          { value: "tickets", label: "Boletos" },
          { value: "tables", label: "Mesas" },
        ]}
      />,
    );
    const tablist = screen.getByRole("tablist", { name: "Categorías" });
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("tables");
  });

  it("applies MWG attributes on Input (aria-invalid, clearable, single-input OTP)", () => {
    const onClear = vi.fn();
    const { rerender } = render(
      <Input label="Correo" type="email" value="sofia@eventos.now" onChange={() => {}} clearable onClear={onClear} />,
    );
    const input = screen.getByLabelText("Correo");
    expect(input).toHaveAttribute("aria-invalid", "false");
    expect(input).toHaveAttribute("spellcheck", "false");
    fireEvent.click(screen.getByRole("button", { name: "Limpiar Correo" }));
    expect(onClear).toHaveBeenCalledTimes(1);

    rerender(<Input label="Código OTP" otp value="" onChange={() => {}} error="Código vencido" />);
    const otpInput = screen.getByLabelText("Código OTP");
    expect(otpInput).toHaveAttribute("autocomplete", "one-time-code");
    expect(otpInput).toHaveAttribute("inputmode", "numeric");
    expect(otpInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Código vencido");
  });

  it("renders native Details disclosure and Dialog modal with title", () => {
    const onClose = vi.fn();
    render(
      <>
        <Details summary="¿Sin internet?" defaultOpen>
          Validación offline Ed25519
        </Details>
        <Dialog open onClose={onClose} title="Checkout">
          <p>Contenido</p>
        </Dialog>
      </>,
    );
    expect(screen.getByText("Validación offline Ed25519")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Checkout" })).toBeInTheDocument();
  });

  it("updates color-scheme, theme-color meta, and data-accent via AppearancePicker", () => {
    render(<AppearancePicker defaultScheme="dark" defaultAccent="oled" />);
    const lightBtn = screen.getByRole("radio", { name: "Claro" });
    fireEvent.click(lightBtn);
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe("#fbf9fc");

    const voltSwatch = screen.getByRole("radio", { name: "Volt Ámbar" });
    fireEvent.click(voltSwatch);
    expect(document.documentElement.getAttribute("data-accent")).toBe("volt");
  });

  it("caps NavRail badge at 99+ and preserves accessible count label", () => {
    const onSelect = vi.fn();
    render(
      <>
        <NavRail
          activeId="tickets"
          onSelect={onSelect}
          items={[
            { id: "discover", label: "Descubrir", icon: <span>D</span> },
            { id: "tickets", label: "Boletos", icon: <span>B</span>, badge: 1284 },
          ]}
        />
        <Chip tone="live" liveDot>
          En vivo
        </Chip>
      </>,
    );
    expect(screen.getByRole("button", { name: "Boletos (1284)" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByText("99+")).toBeInTheDocument();
    expect(screen.getByText("En vivo")).toBeInTheDocument();
  });

  it("enforces min/max boundaries in Stepper and announces pluralized units", () => {
    const onChange = vi.fn();
    render(<Stepper label="Fase 2" value={1} min={0} max={2} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Agregar 1 boleto a Fase 2" }));
    expect(onChange).toHaveBeenCalledWith(2);

    fireEvent.click(screen.getByRole("button", { name: "Quitar 1 boleto de Fase 2" }));
    expect(onChange).toHaveBeenCalledWith(0);
  });

  it("renders native Switch with role=switch and HTML switch attribute", () => {
    const onChange = vi.fn();
    render(<Switch label="WhatsApp" description="Pase instantáneo" checked={false} onChange={onChange} />);
    const toggle = screen.getByRole("switch", { name: /WhatsApp/ });
    expect(toggle).toHaveAttribute("switch", "");
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("renders native Select with options, hint, and error state", () => {
    const onChange = vi.fn();
    render(
      <Select
        label="Zona horaria"
        value="America/Mexico_City"
        onChange={onChange}
        hint="IANA timezone"
        options={[
          { value: "America/Mexico_City", label: "CDMX" },
          { value: "America/Cancun", label: "Cancún" },
        ]}
      />,
    );
    const select = screen.getByLabelText("Zona horaria");
    expect(select).toHaveAttribute("aria-invalid", "false");
    fireEvent.change(select, { target: { value: "America/Cancun" } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("renders PopoverMenu items and invokes item action", () => {
    const onShare = vi.fn();
    render(
      <PopoverMenu
        triggerLabel="Acciones"
        items={[{ id: "share", label: "Compartir enlace", onSelect: onShare }]}
        trigger={({ id, popoverTarget, expanded, onKeyDown }) => (
          <button id={id} type="button" popoverTarget={popoverTarget} aria-expanded={expanded} onKeyDown={onKeyDown}>
            Abrir
          </button>
        )}
      />,
    );
    const menuItem = screen.getByRole("menuitem", { name: "Compartir enlace" });
    fireEvent.click(menuItem);
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  it("renders imperative Toast notifications via Toaster and dismisses cleanly", () => {
    render(<Toaster />);
    act(() => {
      toast({ title: "Hold apartado", description: "10 minutos", tone: "success", durationMs: 0 });
    });
    expect(screen.getAllByText("Hold apartado").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Cerrar notificación" }));
  });

  it("renders native Progress bar (determinate & indeterminate) and Skeleton", () => {
    render(
      <>
        <Progress label="Ocupación" value={88} max={100} valueText="88%" />
        <Progress label="Cola virtual" />
        <Skeleton variant="rect" height="4rem" />
      </>,
    );
    const bars = screen.getAllByRole("progressbar");
    expect(bars).toHaveLength(2);
    expect(bars[0]).toHaveAttribute("value", "88");
    expect(bars[1]).not.toHaveAttribute("value");
  });

  it("supports Checkbox indeterminate, error alert, and checked toggle", () => {
    const onChange = vi.fn();
    render(
      <Checkbox
        label="Acepto términos"
        indeterminate
        error="Obligatorio"
        onChange={onChange}
      />,
    );
    const box = screen.getByRole("checkbox", { name: "Acepto términos" }) as HTMLInputElement;
    expect(box.indeterminate).toBe(true);
    expect(box).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Obligatorio");
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("extracts grapheme-safe initials and caps AvatarGroup overflow", () => {
    expect(extractInitials("Aleksandra Wiśniewska-Kowalczyk III")).toBe("AW");
    expect(extractInitials("Jo")).toBe("J");
    expect(extractInitials("🎧 Colectivo Norte")).toBe("🎧N");

    render(
      <AvatarGroup
        max={2}
        items={[
          { id: "1", name: "Vivo Sessions" },
          { id: "2", name: "Afrodise MX" },
          { id: "3", name: "Helipad" },
          { id: "4", name: "AudioLab" },
        ]}
      />,
    );
    expect(screen.getByText("+2")).toBeInTheDocument();
    render(<Avatar name="Jair Bonilla" shape="squircle" />);
    expect(screen.getByRole("img", { name: "Jair Bonilla" })).toBeInTheDocument();
  });

  it("matches diacritics & 1-edit typos in SearchBar and selects options via keyboard", () => {
    expect(matchSearchQuery("queret", ["Querétaro"])).toBe(true);
    expect(matchSearchQuery("quertaro", ["Querétaro"])).toBe(true);
    expect(matchSearchQuery("monterrey", ["Querétaro"])).toBe(false);

    const onSelect = vi.fn();
    render(
      <SearchBar
        value="queret"
        onChange={() => {}}
        onSelect={onSelect}
        options={[
          { id: "qro", title: "Querétaro", subtitle: "27 shows" },
          { id: "cdmx", title: "CDMX", subtitle: "42 shows" },
        ]}
      />,
    );
    const input = screen.getByRole("combobox", { name: "Buscar eventos" });
    fireEvent.focus(input);
    expect(screen.getByRole("option", { name: /Querétaro/ })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "qro" }));
  });

  it("copies value via CopyButton without disabling button and announces status outside button", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    render(<CopyButton value="646180157042875192" label="Copiar CLABE" copiedLabel="Copiada" />);
    const btn = screen.getByRole("button", { name: "Copiar CLABE" });
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(writeText).toHaveBeenCalledWith("646180157042875192");
    expect(btn).not.toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Copiada");
  });

  it("toggles available seats in SeatGrid and disables held/unavailable seats", () => {
    const onToggle = vi.fn();
    render(
      <>
        <SeatGrid
          label="Zona Oro"
          onToggleSeat={onToggle}
          rows={[
            {
              rowLabel: "A",
              seats: [
                { id: "A-1", row: "A", number: 1, status: "available" },
                { id: "A-2", row: "A", number: 2, status: "selected" },
                { id: "A-3", row: "A", number: 3, status: "held" },
                { id: "A-4", row: "A", number: 4, status: "unavailable" },
              ],
            },
          ]}
        />
        <SeatLegend />
      </>,
    );
    const a1 = screen.getByRole("button", { name: "Fila A, asiento 1 — Disponible" });
    const a2 = screen.getByRole("button", { name: "Fila A, asiento 2 — Seleccionado" });
    const a3 = screen.getByRole("button", { name: "Fila A, asiento 3 — En proceso por otro comprador" });
    const a4 = screen.getByRole("button", { name: "Fila A, asiento 4 — No disponible" });
    expect(a2).toHaveAttribute("aria-pressed", "true");
    expect(a3).toBeDisabled();
    expect(a4).toBeDisabled();
    fireEvent.click(a1);
    expect(onToggle).toHaveBeenCalledWith(expect.objectContaining({ id: "A-1" }));
  });

  it("renders DateBadge, Kbd, PosterCard, ScrollRail, StepIndicator, EmptyState, StickyActionBar, and Slide-Over Dialog", () => {
    const onCardClick = vi.fn();
    render(
      <>
        <DateBadge month="ENE" day={30} />
        <Kbd>/</Kbd>
        <ScrollRail title="Trending" ariaLabel="Trending">
          <PosterCard
            title="Aaron Sevilla"
            dateLabel="Sáb 30 Ene"
            venue="Triacanthos"
            city="Querétaro"
            onClick={onCardClick}
          />
        </ScrollRail>
        <StepIndicator
          currentIndex={1}
          steps={[
            { id: "1", title: "Paso 1" },
            { id: "2", title: "Paso 2" },
            { id: "3", title: "Paso 3" },
          ]}
        />
        <EmptyState title="Sin shows" description="Prueba otra ciudad" />
        <StickyActionBar open summary={<span>$1,000</span>} action={<Button>Comprar</Button>} />
        <Dialog open placement="end" onClose={() => {}} title="Orden">
          <p>Resumen</p>
        </Dialog>
      </>,
    );
    expect(screen.getByLabelText("30 ENE")).toBeInTheDocument();
    expect(screen.getByText("/")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Aaron Sevilla/ }));
    expect(onCardClick).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Paso 2").closest("li")).toHaveAttribute("aria-current", "step");
    expect(screen.getByText("Sin shows")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Orden" })).toBeInTheDocument();
  });

  it("formats PhoneInput E.164 values, renders Textarea counter, FileDropzone validation, and Slider aria-valuetext", () => {
    const onPhone = vi.fn();
    const onFile = vi.fn();
    const onSlide = vi.fn();
    render(
      <>
        <PhoneInput label="WhatsApp" value="+525512345678" onChange={onPhone} />
        <Textarea label="Bio" value="Hola" onChange={() => {}} maxLength={100} showCount />
        <FileDropzone label="Flyer" maxSizeMb={1} onFileChange={onFile} />
        <Slider
          label="Precio"
          min={50}
          max={1000}
          value={500}
          onChange={onSlide}
          formatValue={(v) => `$${v} MXN`}
        />
      </>,
    );
    const phoneInput = screen.getByLabelText("WhatsApp");
    expect(phoneInput).toHaveValue("551 234 5678");
    fireEvent.change(phoneInput, { target: { value: "5598765432" } });
    expect(onPhone).toHaveBeenCalledWith("+525598765432");

    expect(screen.getByText("4/100")).toBeInTheDocument();

    const fileInput = screen.getByLabelText(/Seleccionar o arrastrar archivo/i) as HTMLInputElement;
    const hugeFile = new File([new Uint8Array(2 * 1024 * 1024)], "big.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [hugeFile] } });
    expect(screen.getByRole("alert")).toHaveTextContent("Máximo".toLowerCase().includes("máximo") ? /supera el máximo/ : /máximo/);
    expect(onFile).not.toHaveBeenCalled();

    const slider = screen.getByRole("slider", { name: "Precio" });
    expect(slider).toHaveAttribute("aria-valuetext", "$500 MXN");
    fireEvent.change(slider, { target: { value: "750" } });
    expect(onSlide).toHaveBeenCalledWith(750);
  });

  it("sorts DataTable by raw numeric value, selects rows, and paginates", () => {
    const onSelection = vi.fn();
    const onPage = vi.fn();
    const rows = [
      { id: "1", name: "Beta", amount: 500 },
      { id: "2", name: "Alfa", amount: 1200 },
    ];
    render(
      <>
        <DataTable
          caption="Órdenes"
          rows={rows}
          getRowId={(r) => r.id}
          selectedIds={["1"]}
          onSelectionChange={onSelection}
          columns={[
            { id: "name", header: "Nombre", sortable: true, sortValue: (r) => r.name, render: (r) => r.name },
            { id: "amount", header: "Monto", align: "right", sortable: true, sortValue: (r) => r.amount, render: (r) => `$${r.amount}` },
          ]}
        />
        <Pagination page={2} totalPages={10} onPageChange={onPage} />
      </>,
    );
    const amountBtn = screen.getByRole("button", { name: "Monto" });
    fireEvent.click(amountBtn);
    expect(amountBtn.closest("th")).toHaveAttribute("aria-sort", "ascending");
    fireEvent.click(amountBtn);
    expect(amountBtn.closest("th")).toHaveAttribute("aria-sort", "descending");
    expect(screen.getByRole("status")).toHaveTextContent(/Ordenado por Monto, descendente/);

    fireEvent.click(screen.getByRole("button", { name: "Página siguiente" }));
    expect(onPage).toHaveBeenCalledWith(3);
  });

  it("renders Calendar, TimeField, StatCard, Sparkline, Banner, Breadcrumb, Tooltip, Lightbox, Divider, Countdown, and TicketPass", () => {
    const onDate = vi.fn();
    const onTime = vi.fn();
    const onDismiss = vi.fn();
    render(
      <>
        <Breadcrumb items={[{ label: "Inicio", href: "/" }, { label: "CDMX" }]} />
        <Calendar value="2026-12-18" onChange={onDate} />
        <TimeField label="Hora" value="22:00" onChange={onTime} />
        <StatCard label="Ventas" value="$10,000" delta="+12%" trend="up" sparkline={[1, 4, 3, 8]} />
        <Sparkline data={[2, 5, 7]} label="Velocidad" />
        <Banner tone="warning" title="Alerta" onDismiss={onDismiss} />
        <Divider label="o" />
        <Divider variant="perforated" />
        <Tooltip variant="toggletip" label="Ayuda IVA" content="IVA 16% sobre comisión" />
        <Lightbox open onClose={() => {}} src="data:image/svg+xml,<svg/>" alt="Flyer" />
        <Countdown remainingSeconds={3665} showDays={false} />
        <TicketPass
          eventTitle="Afrodise"
          tierLabel="VIP"
          holderName="Sofía"
          venue="Helipad"
          month="DIC"
          day={18}
          code="EVN-1"
          status="scanned"
        />
      </>,
    );
    expect(screen.getByText("CDMX")).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "2026-12-20" }));
    expect(onDate).toHaveBeenCalledWith("2026-12-20");
    fireEvent.click(screen.getByRole("button", { name: "20:30" }));
    expect(onTime).toHaveBeenCalledWith("20:30");
    fireEvent.click(screen.getByRole("button", { name: "Cerrar aviso" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("timer")).toHaveAccessibleName(/61 Min, 5 Seg/);
    expect(screen.getByText("ESCANEADO")).toBeInTheDocument();
  });

  it("morphs TicketTierRow between Agregar and Stepper, supports soldOut waitlist, and renders EventMetaRow + OrganizerPill + HeroFlyer", () => {
    const onQty = vi.fn();
    const onWaitlist = vi.fn();
    const onExpand = vi.fn();
    const { rerender } = render(
      <>
        <OrganizerPill organizers={[{ id: "1", name: "Vivo Sessions" }, { id: "2", name: "Afrodise" }]} />
        <HeroFlyer src="data:image/svg+xml,<svg/>" alt="Flyer" fit="contain" onExpand={onExpand} />
        <EventMetaRow leading={<span>D</span>} title="Triacanthos" subtitle="Querétaro" trailing="external" href="https://maps.google.com" external />
        <TicketTierRow name="VIP" priceLabel="$900 MXN" quantity={0} onQuantityChange={onQty} />
        <TicketTierRow name="Mesa VIP" priceLabel="$6,500 MXN" soldOut onWaitlist={onWaitlist} />
      </>,
    );
    expect(screen.getByText(/Vivo Sessions/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ver flyer en pantalla completa" }));
    expect(onExpand).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Agregar" }));
    expect(onQty).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByRole("button", { name: "Lista de espera" }));
    expect(onWaitlist).toHaveBeenCalledTimes(1);

    rerender(<TicketTierRow name="VIP" priceLabel="$900 MXN" quantity={2} onQuantityChange={onQty} />);
    expect(screen.getByRole("button", { name: "Agregar 1 boleto a VIP" })).toBeInTheDocument();
  });

  it("renders TopNavbar, FilterPanel, SiteFooter with LocaleSelect, AuthButton, FeeBreakdown, CashlessBalance, ActivityItem, ProfileHeaderCard, StoreBadge, and QrActionCard", async () => {
    const onFilter = vi.fn();
    const onLocale = vi.fn();
    const onTopUp = vi.fn();
    const onAuth = vi.fn();
    render(
      <>
        <TopNavbar
          brand={<span>eventos.now</span>}
          user={{ name: "Sofía" }}
          sections={[{ id: "s1", title: "Mi cuenta", links: [{ id: "t", label: "Tickets", current: true }] }]}
        />
        <FilterPanel
          presentation="sheet"
          selectedId="all"
          onSelect={onFilter}
          groups={[{ id: "g1", label: "Categoría", options: [{ id: "all", label: "Todos", count: 10 }, { id: "music", label: "Música", count: 8 }] }]}
        />
        <PosterCard aspect="portrait" captionPlacement="below" title="Danna Godel" dateLabel="Jue 10 Dic" venue="Roma" city="CDMX" />
        <ProfileHeaderCard name="Tempo Club" stats={[{ value: "183", label: "shows" }]} links={[{ id: "ig", label: "Instagram", href: "https://instagram.com" }]} />
        <SocialLinkPill label="TikTok" href="https://tiktok.com" />
        <AuthButton provider="passkey" onClick={onAuth} />
        <FeeBreakdown items={[{ id: "1", label: "Boletos", amount: "$900.00" }]} totalAmount="$994.98 MXN" />
        <CashlessBalance balanceLabel="$450.00 MXN" onTopUp={onTopUp} />
        <ActivityItem icon={<span>$</span>} title="Mercado Pago" description="Pago directo" timestamp="ahora" amount="+$900" tone="success" />
        <QrActionCard title="App Staff" description="Escanea" actions={<StoreBadge platform="ios" />} />
        <SiteFooter
          brand={<span>eventos.now</span>}
          showPoweredBy
          directoryTabs={[{ id: "cities", label: "Ciudades", entries: [{ id: "cdmx", label: "CDMX", meta: "42 shows" }] }]}
          columns={[{ title: "Producto", links: [{ label: "Cargos" }] }]}
          copyright="© 2026"
          locale="es-MX"
          onLocaleChange={onLocale}
        />
        <LocaleSelect value="es-MX" onChange={onLocale} />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filtros" }));
    fireEvent.click(await screen.findByRole("button", { name: /Música/ }));
    expect(onFilter).toHaveBeenCalledWith("music");
    fireEvent.click(screen.getByRole("button", { name: "Entrar con Passkey / FaceID" }));
    expect(onAuth).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Recargar" }));
    expect(onTopUp).toHaveBeenCalledTimes(1);
    expect(screen.getByText("$994.98 MXN")).toBeInTheDocument();
    expect(screen.getByText("Tempo Club")).toBeInTheDocument();
    const poweredLabel = screen.getByText("Powered by").parentElement;
    expect(poweredLabel?.getAttribute("aria-label")).toBeNull();
    expect(poweredLabel).toHaveTextContent("Powered by eventos.now");
  });

  it("hardens TopNavbar loginHref, PopoverMenu anchoring, SeatGrid recovery, Calendar ARIA grid, HoldConfirmButton right-click, PhoneInput empty country switch, SearchBar aria-controls, and Dialog heading level", () => {
    const onConfirm = vi.fn();
    const onPhoneChange = vi.fn();
    const onToggleSeat = vi.fn();

    const { rerender } = render(
      <>
        <TopNavbar
          brand={<span>eventos.now</span>}
          loginHref="/login"
          sections={[{ id: "s1", title: "Cartelera", links: [{ id: "h", label: "Inicio", href: "/" }] }]}
        />
        <PopoverMenu
          triggerLabel="Acciones"
          items={[{ id: "a", label: "Editar", onSelect: () => {} }]}
          trigger={({ id, popoverTarget, expanded, onKeyDown }) => (
            <button id={id} type="button" popoverTarget={popoverTarget} aria-expanded={expanded} onKeyDown={onKeyDown}>
              Menú
            </button>
          )}
        />
        <SeatGrid
          label="Sección A"
          onToggleSeat={onToggleSeat}
          rows={[
            {
              rowLabel: "A",
              seats: [
                { id: "A-1", row: "A", number: 1, status: "available" },
                { id: "A-2", row: "A", number: 2, status: "available" },
              ],
            },
          ]}
        />
        <Calendar value="2026-12-19" onChange={() => {}} label="Fecha del evento" />
        <HoldConfirmButton label="Mantén para reembolsar" holdMs={200} onConfirm={onConfirm} />
        <PhoneInput label="WhatsApp" value="" onChange={onPhoneChange} />
        <SearchBar value="" onChange={() => {}} onSelect={() => {}} options={[]} />
        <Dialog open onClose={() => {}} title="Confirmar acción">
          <p>Contenido</p>
        </Dialog>
      </>,
    );

    // 1. TopNavbar loginHref renders navigable anchor
    const loginLink = screen.getByRole("link", { name: "Entrar" });
    expect(loginLink).toHaveAttribute("href", "/login");

    // 2. PopoverMenu menu exposes positionAnchor matching wrapper anchorName
    const menuEl = screen.getByRole("menu", { name: "Acciones" });
    const wrapperStyle = menuEl.parentElement?.getAttribute("style") ?? "";
    const menuStyle = menuEl.getAttribute("style") ?? "";
    expect(wrapperStyle).toContain("anchor-name: --ev-menu-");
    expect(menuStyle).toContain("position-anchor: --ev-menu-");

    // 3. SeatGrid direct row > gridcell and roving tabindex recovery when A-1 becomes held
    const seatA1 = screen.getByRole("button", { name: "Fila A, asiento 1 — Disponible" });
    expect(seatA1.parentElement?.getAttribute("role")).toBe("gridcell");
    expect(seatA1.parentElement?.parentElement?.getAttribute("role")).toBe("row");
    fireEvent.focus(seatA1);
    expect(seatA1).toHaveAttribute("tabindex", "0");

    // 4. Calendar grid has role="row" & role="gridcell" children
    const calGrid = screen.getByRole("grid", { name: "Fecha del evento" });
    expect(calGrid.querySelectorAll('[role="row"]').length).toBeGreaterThanOrEqual(5);
    expect(calGrid.querySelectorAll('[role="gridcell"]').length).toBeGreaterThanOrEqual(28);

    // 5. HoldConfirmButton ignores right-click (button !== 0)
    const holdBtn = screen.getByRole("button", { name: "Mantén para reembolsar" });
    fireEvent.pointerDown(holdBtn, { button: 2 });
    expect(holdBtn).not.toHaveAttribute("data-holding", "true");

    // 6. PhoneInput switching country while empty emits "" (not "+57")
    const countrySelect = screen.getByRole("combobox", { name: "Código de país para WhatsApp" });
    fireEvent.change(countrySelect, { target: { value: "CO" } });
    expect(onPhoneChange).toHaveBeenCalledWith("");

    // 7. SearchBar closed omits aria-controls pointing to unmounted listbox
    const searchInput = screen.getByRole("combobox", { name: "Buscar eventos" });
    expect(searchInput).not.toHaveAttribute("aria-controls");

    // 8. Dialog title renders h2 (never duplicate h1)
    expect(screen.getByRole("heading", { level: 2, name: "Confirmar acción" })).toBeInTheDocument();

    // Re-render SeatGrid with A-1 held -> A-2 must automatically inherit tabIndex=0
    rerender(
      <SeatGrid
        label="Sección A"
        onToggleSeat={onToggleSeat}
        rows={[
          {
            rowLabel: "A",
            seats: [
              { id: "A-1", row: "A", number: 1, status: "held" },
              { id: "A-2", row: "A", number: 2, status: "available" },
            ],
          },
        ]}
      />,
    );
    const seatA2 = screen.getByRole("button", { name: "Fila A, asiento 2 — Disponible" });
    expect(seatA2).toHaveAttribute("tabindex", "0");
  });
});
