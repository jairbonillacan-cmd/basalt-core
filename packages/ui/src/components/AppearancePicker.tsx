import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Gauge, Monitor, Moon, Sun, Zap } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";
import { applyMotionMode, type MotionMode } from "../utils/motion";

export type ColorSchemeMode = "system" | "dark" | "light";
export type AccentName = "oled" | "volt" | "cyan" | "coral" | "emerald" | "cobalt" | "pink";

const SCHEME_STORAGE_KEY = "eventos:color-scheme";
const ACCENT_STORAGE_KEY = "eventos:accent";

export const ACCENT_SWATCHES: ReadonlyArray<{
  id: AccentName;
  label: string;
  preview: string;
}> = [
  { id: "oled", label: "OLED Signal", preview: "linear-gradient(135deg, #070708 0%, #00c853 100%)" },
  { id: "volt", label: "Volt Ámbar", preview: "linear-gradient(135deg, #ca8a04 0%, #facc15 100%)" },
  { id: "cyan", label: "Pulso Cian", preview: "linear-gradient(135deg, #0284c7 0%, #38bdf8 100%)" },
  { id: "coral", label: "Coral", preview: "linear-gradient(135deg, #dc2626 0%, #fb7185 100%)" },
  { id: "emerald", label: "Neogreen", preview: "linear-gradient(135deg, #059669 0%, #34d399 100%)" },
  { id: "cobalt", label: "Cobalto", preview: "linear-gradient(135deg, #1d4ed8 0%, #60a5fa 100%)" },
  { id: "pink", label: "Rosa", preview: "linear-gradient(135deg, #db2777 0%, #f472b6 100%)" },
];

export function applyColorScheme(mode: ColorSchemeMode): void {
  if (typeof document === "undefined") return;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "color-scheme";
    document.head.appendChild(meta);
  }
  const metaValue = mode === "system" ? "light dark" : mode;
  meta.content = metaValue;

  if (mode === "system") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", mode);
  }

  // Sincroniza la barra de estado móvil (mobile-native) con la polaridad activa
  let themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!themeColor) {
    themeColor = document.createElement("meta");
    themeColor.name = "theme-color";
    document.head.appendChild(themeColor);
  }
  const prefersDark =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolvedDark = mode === "dark" || (mode === "system" && prefersDark);
  themeColor.content = resolvedDark ? "#000000" : "#fbf9fc";

  try {
    if (mode === "system") window.localStorage.removeItem(SCHEME_STORAGE_KEY);
    else window.localStorage.setItem(SCHEME_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors when blocked
  }
}

export function applyAccent(accent: AccentName): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-accent", accent);
  try {
    window.localStorage.setItem(ACCENT_STORAGE_KEY, accent);
  } catch {
    // Ignore storage errors when blocked
  }
}

export interface AppearancePickerProps {
  defaultScheme?: ColorSchemeMode;
  defaultAccent?: AccentName;
  defaultMotionMode?: MotionMode;
  showMotionToggle?: boolean;
  onSchemeChange?: (mode: ColorSchemeMode) => void;
  onAccentChange?: (accent: AccentName) => void;
  onMotionModeChange?: (mode: MotionMode) => void;
  className?: string;
}

const MODES: ReadonlyArray<{ id: ColorSchemeMode; label: string; icon: typeof Moon }> = [
  { id: "dark", label: "OLED", icon: Moon },
  { id: "light", label: "Claro", icon: Sun },
  { id: "system", label: "Sistema", icon: Monitor },
];

const MOTION_MODES: ReadonlyArray<{ id: MotionMode; label: string; icon: typeof Zap }> = [
  { id: "storefront", label: "Storefront", icon: Zap },
  { id: "studio", label: "Studio 0ms", icon: Gauge },
  { id: "reduced", label: "Reducido", icon: Monitor },
];

export function AppearancePicker({
  defaultScheme = "dark",
  defaultAccent = "oled",
  defaultMotionMode = "storefront",
  showMotionToggle = true,
  onSchemeChange,
  onAccentChange,
  onMotionModeChange,
  className,
}: AppearancePickerProps) {
  const [scheme, setScheme] = useState<ColorSchemeMode>(defaultScheme);
  const [accent, setAccent] = useState<AccentName>(defaultAccent);
  const [motionMode, setMotionMode] = useState<MotionMode>(defaultMotionMode);
  const modeRefs = useRef<Map<ColorSchemeMode, HTMLButtonElement>>(new Map());
  const swatchRefs = useRef<Map<AccentName, HTMLButtonElement>>(new Map());

  useEffect(() => {
    applyColorScheme(scheme);
    onSchemeChange?.(scheme);
  }, [onSchemeChange, scheme]);

  useEffect(() => {
    applyAccent(accent);
    onAccentChange?.(accent);
  }, [accent, onAccentChange]);

  useEffect(() => {
    applyMotionMode(motionMode);
    onMotionModeChange?.(motionMode);
  }, [motionMode, onMotionModeChange]);

  const handleModeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const idx = MODES.findIndex((m) => m.id === scheme);
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (idx + 1) % MODES.length;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp")
      next = (idx - 1 + MODES.length) % MODES.length;
    if (next === null) return;
    const item = MODES[next];
    if (!item) return;
    event.preventDefault();
    setScheme(item.id);
    modeRefs.current.get(item.id)?.focus();
  };

  const handleSwatchKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const idx = ACCENT_SWATCHES.findIndex((s) => s.id === accent);
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown")
      next = (idx + 1) % ACCENT_SWATCHES.length;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp")
      next = (idx - 1 + ACCENT_SWATCHES.length) % ACCENT_SWATCHES.length;
    if (next === null) return;
    const item = ACCENT_SWATCHES[next];
    if (!item) return;
    event.preventDefault();
    setAccent(item.id);
    swatchRefs.current.get(item.id)?.focus();
  };

  return (
    <div className={cn("flex flex-col gap-4", className)}>
      <div>
        <p className="mb-2 text-xs font-medium tracking-wide text-[var(--ev-muted)] uppercase">
          Polaridad
        </p>
        <div
          role="radiogroup"
          aria-label="Modo de color"
          onKeyDown={handleModeKeyDown}
          className="inline-flex max-w-full flex-wrap gap-1.5 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-1"
        >
          {MODES.map((item) => {
            const Icon = item.icon;
            const active = scheme === item.id;
            return (
              <button
                key={item.id}
                ref={(node) => {
                  if (node) modeRefs.current.set(item.id, node);
                  else modeRefs.current.delete(item.id);
                }}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={active ? 0 : -1}
                onClick={() => {
                  triggerHaptic(14);
                  setScheme(item.id);
                }}
                className={cn(
                  "ev-btn min-h-9 rounded-full px-3.5 text-[0.8125rem]",
                  active
                    ? "bg-[var(--ev-primary)] text-[var(--ev-on-primary)]"
                    : "bg-transparent text-[var(--ev-muted)]",
                )}
              >
                <Icon className="size-3.5" aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <p className="mb-2.5 text-xs font-medium tracking-wide text-[var(--ev-muted)] uppercase">
          Halo dinámico de flyer (&le;24%)
        </p>
        <div
          role="radiogroup"
          aria-label="Color de acento"
          onKeyDown={handleSwatchKeyDown}
          className="flex flex-wrap gap-2.5"
        >
          {ACCENT_SWATCHES.map((swatch) => {
            const active = accent === swatch.id;
            return (
              <button
                key={swatch.id}
                ref={(node) => {
                  if (node) swatchRefs.current.set(swatch.id, node);
                  else swatchRefs.current.delete(swatch.id);
                }}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={swatch.label}
                tabIndex={active ? 0 : -1}
                data-active={active ? "true" : undefined}
                onClick={() => {
                  triggerHaptic(14);
                  setAccent(swatch.id);
                }}
                className="ev-swatch size-10 cursor-pointer border border-[var(--ev-outline-variant)]"
                style={{ background: swatch.preview }}
              />
            );
          })}
        </div>
      </div>

      {showMotionToggle ? (
        <div>
          <p className="mb-2 text-xs font-medium tracking-wide text-[var(--ev-muted)] uppercase">
            Movimiento (--ev-motion-scale)
          </p>
          <div
            role="radiogroup"
            aria-label="Modo de movimiento"
            className="inline-flex max-w-full flex-wrap gap-1.5 rounded-full border border-[var(--ev-outline-variant)] bg-[var(--ev-surface-low)] p-1"
          >
            {MOTION_MODES.map((item) => {
              const Icon = item.icon;
              const active = motionMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => {
                    triggerHaptic(12);
                    setMotionMode(item.id);
                  }}
                  className={cn(
                    "ev-btn min-h-9 rounded-full px-3 text-[0.8125rem]",
                    active
                      ? "bg-[var(--ev-primary)] text-[var(--ev-on-primary)]"
                      : "bg-transparent text-[var(--ev-muted)]",
                  )}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
