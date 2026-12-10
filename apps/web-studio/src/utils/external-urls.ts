/**
 * Resuelve la URL base del Storefront público de forma determinista entre SSR y cliente
 * (cero hydration mismatch y cero `localhost` hardcodeado en builds de producción).
 */
export function resolveStorefrontBaseUrl(): string {
  const configured = (import.meta.env.VITE_STOREFRONT_URL as string | undefined)?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  return import.meta.env.DEV ? "http://localhost:3000" : "https://eventos.now";
}
