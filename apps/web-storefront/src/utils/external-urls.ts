/**
 * Resuelve la URL base de Promoter Studio de forma determinista entre SSR y cliente
 * (cero hydration mismatch y cero `localhost` hardcodeado en builds de producción).
 */
export function resolveStudioBaseUrl(): string {
  const configured = (import.meta.env.VITE_STUDIO_URL as string | undefined)?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  return import.meta.env.DEV ? "http://localhost:3001" : "https://studio.eventos.now";
}
