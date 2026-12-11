import { useId, useMemo, useState, type ChangeEvent } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "../utils/cn";

export interface DialCountry {
  iso: string;
  dial: string;
  label: string;
}

const DEFAULT_COUNTRY: DialCountry = {
  iso: "MX",
  dial: "+52",
  label: "México (+52)",
};

export const LATAM_DIAL_COUNTRIES: readonly DialCountry[] = [
  DEFAULT_COUNTRY,
  { iso: "US", dial: "+1", label: "Estados Unidos / Canadá (+1)" },
  { iso: "CO", dial: "+57", label: "Colombia (+57)" },
  { iso: "CL", dial: "+56", label: "Chile (+56)" },
  { iso: "AR", dial: "+54", label: "Argentina (+54)" },
  { iso: "PE", dial: "+51", label: "Perú (+51)" },
  { iso: "ES", dial: "+34", label: "España (+34)" },
] as const;

export interface PhoneInputProps {
  label: string;
  /** Valor en formato E.164 o dígitos locales (ej. "+525512345678") */
  value: string;
  onChange: (e164: string) => void;
  defaultCountry?: string;
  countries?: readonly DialCountry[];
  placeholder?: string;
  hint?: string | undefined;
  error?: string | undefined;
  required?: boolean;
  disabled?: boolean;
  className?: string;
}

function formatLocalDigits(digits: string, iso: string): string {
  const clean = digits.replace(/\D/g, "").slice(0, 12);
  if (iso === "MX" || iso === "US") {
    if (clean.length <= 3) return clean;
    if (clean.length <= 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`;
    return `${clean.slice(0, 3)} ${clean.slice(3, 6)} ${clean.slice(6, 10)}`;
  }
  return clean.replace(/(\d{3})(?=\d)/g, "$1 ").trim();
}

/**
 * Input telefónico ligero (<2 KB vs 673 KB de filament-phone-input en shows.link).
 * Emite E.164 limpio, mantiene font-size >= 1rem (anti-zoom iOS) y autocomplete="tel-national".
 */
export function PhoneInput({
  label,
  value,
  onChange,
  defaultCountry = "MX",
  countries = LATAM_DIAL_COUNTRIES,
  placeholder = "55 1234 5678",
  hint,
  error,
  required,
  disabled,
  className,
}: PhoneInputProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-err`;

  const [selectedIso, setSelectedIso] = useState(defaultCountry);

  const parsed = useMemo(() => {
    const matched = countries.find((c) => value.startsWith(c.dial));
    const country =
      matched ??
      countries.find((c) => c.iso === selectedIso) ??
      countries.find((c) => c.iso === defaultCountry) ??
      countries[0] ??
      DEFAULT_COUNTRY;
    const rawLocal = matched ? value.slice(matched.dial.length) : value;
    const digits = rawLocal.replace(/\D/g, "");
    return { country, digits, formatted: formatLocalDigits(digits, country.iso) };
  }, [countries, defaultCountry, selectedIso, value]);

  const handleCountryChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const next = countries.find((c) => c.iso === event.target.value);
    if (!next) return;
    setSelectedIso(next.iso);
    onChange(parsed.digits ? `${next.dial}${parsed.digits}` : "");
  };

  const handleNumberChange = (event: ChangeEvent<HTMLInputElement>) => {
    const digits = event.target.value.replace(/\D/g, "").slice(0, 12);
    onChange(digits ? `${parsed.country.dial}${digits}` : "");
  };

  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(" ");

  return (
    <div className={cn("ev-field-wrap gap-1", className)}>
      <label
        htmlFor={id}
        className={cn(
          "px-1 text-xs font-medium tracking-tight",
          error ? "text-[var(--ev-danger)]" : "text-[var(--ev-secondary)]",
        )}
      >
        {label}
        {required ? (
          <span aria-hidden="true" className="ml-0.5 text-[var(--ev-danger)]">
            *
          </span>
        ) : null}
      </label>

      {hint ? (
        <p id={hintId} className="m-0 px-1 text-xs text-[var(--ev-muted)]">
          {hint}
        </p>
      ) : null}

      <div className="ev-field-box min-h-[3.25rem]" data-error={error ? "true" : undefined}>
        <div className="relative flex shrink-0 items-center border-r border-[var(--ev-outline-variant)]">
          <select
            aria-label={`Código de país para ${label}`}
            value={parsed.country.iso}
            disabled={disabled}
            onChange={handleCountryChange}
            className="ev-select-inline ev-tabular inline-flex h-full min-h-[3.25rem] cursor-pointer items-center border-0 bg-transparent py-2 pr-6 pl-3.5 text-base font-semibold text-[var(--ev-on-bg)] sm:text-sm"
          >
            {countries.map((c) => (
              <option key={c.iso} value={c.iso} className="bg-[var(--ev-surface-lowest)] text-[var(--ev-on-bg)]">
                {c.iso} {c.dial}
              </option>
            ))}
          </select>
          <ChevronDown
            className="pointer-events-none absolute top-1/2 right-1.5 size-3.5 -translate-y-1/2 text-[var(--ev-muted)]"
            aria-hidden="true"
          />
        </div>

        <input
          id={id}
          type="tel"
          inputMode="tel"
          autoComplete="tel-national"
          enterKeyHint="next"
          required={required}
          disabled={disabled}
          value={parsed.formatted}
          placeholder={placeholder}
          onChange={handleNumberChange}
          aria-invalid={error ? "true" : "false"}
          aria-describedby={describedBy || undefined}
          className="ev-tabular min-w-0 flex-1 border-0 bg-transparent px-3.5 py-2.5 text-base text-[var(--ev-on-bg)] placeholder:text-[var(--ev-muted)] focus:outline-none"
        />
      </div>

      {error ? (
        <p id={errorId} role="alert" className="mt-1 mb-0 px-1 text-xs font-medium text-[var(--ev-danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
