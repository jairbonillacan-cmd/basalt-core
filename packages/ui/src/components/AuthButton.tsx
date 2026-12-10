import { type ButtonHTMLAttributes } from "react";
import { Fingerprint, Mail } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export type AuthProvider = "google" | "apple" | "passkey" | "email";

export interface AuthButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  provider: AuthProvider;
  label?: string | undefined;
  loading?: boolean;
  haptic?: boolean;
}

const DEFAULT_LABELS: Record<AuthProvider, string> = {
  google: "Continuar con Google",
  apple: "Continuar con Apple",
  passkey: "Entrar con Passkey / FaceID",
  email: "Continuar con correo",
};

function ProviderGlyph({ provider }: { provider: AuthProvider }) {
  if (provider === "google") {
    return (
      <svg className="size-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
        <path
          fill="#4285F4"
          d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5a5.5 5.5 0 0 1-2.4 3.6v3h3.9c2.3-2.1 3.5-5.2 3.5-8.8Z"
        />
        <path
          fill="#34A853"
          d="M12 24c3.2 0 6-1.1 8-3l-3.9-3c-1.1.7-2.5 1.2-4.1 1.2-3.2 0-5.8-2.1-6.8-5H1.2v3.1A12 12 0 0 0 12 24Z"
        />
        <path
          fill="#FBBC05"
          d="M5.2 14.2a7.2 7.2 0 0 1 0-4.4V6.7H1.2a12 12 0 0 0 0 10.6l4-3.1Z"
        />
        <path
          fill="#EA4335"
          d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A11.9 11.9 0 0 0 1.2 6.7l4 3.1c1-2.9 3.6-5 6.8-5Z"
        />
      </svg>
    );
  }
  if (provider === "apple") {
    return (
      <svg className="size-4 shrink-0 fill-current" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M16.4 12.8c0-2.1 1.7-3.1 1.8-3.2-1-1.5-2.5-1.7-3.1-1.7-1.3-.1-2.6.8-3.2.8-.7 0-1.7-.8-2.8-.8-1.5 0-2.8.9-3.5 2.2-1.5 2.6-.4 6.5 1.1 8.6.7 1 1.6 2.2 2.7 2.2 1.1 0 1.5-.7 2.8-.7 1.3 0 1.7.7 2.8.7 1.2 0 1.9-1 2.6-2.1.8-1.2 1.2-2.4 1.2-2.4-.1 0-2.4-.9-2.4-3.6ZM14.2 6.4c.6-.7 1-1.7.9-2.7-.9 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.6 1 .1 2-.5 2.5-1.2Z" />
      </svg>
    );
  }
  if (provider === "passkey") {
    return <Fingerprint className="size-4 shrink-0" aria-hidden="true" />;
  }
  return <Mail className="size-4 shrink-0" aria-hidden="true" />;
}

/**
 * Botón táctil de autenticación Zero-Friction (/login de shows.link + Passkeys/Apple/Email de RF-08).
 */
export function AuthButton({
  provider,
  label,
  loading = false,
  haptic = true,
  disabled,
  className,
  onClick,
  ...rest
}: AuthButtonProps) {
  const isHighContrast = provider === "apple" || provider === "passkey";

  return (
    <button
      type="button"
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      onClick={(e) => {
        if (haptic) triggerHaptic(12);
        onClick?.(e);
      }}
      className={cn(
        "ev-btn min-h-12 w-full rounded-full px-5 py-2.5 text-sm font-semibold",
        provider === "google"
          ? "border border-[var(--ev-outline-variant)] bg-white text-[#17171b] shadow-[var(--ev-shadow-xs)]"
          : isHighContrast
            ? "bg-[var(--ev-primary)] text-[var(--ev-on-primary)]"
            : "border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-on-bg)]",
        className,
      )}
      {...rest}
    >
      {loading ? <span className="ev-spinner-ring" aria-hidden="true" /> : <ProviderGlyph provider={provider} />}
      <span>{loading ? "Conectando…" : (label ?? DEFAULT_LABELS[provider])}</span>
    </button>
  );
}
