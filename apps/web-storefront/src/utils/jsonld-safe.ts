/**
 * Serialización segura de JSON-LD para `<script type="application/ld+json">`.
 * Escapa `<`, `>`, `&`, U+2028 y U+2029 para impedir breakout `</script>` / XSS.
 */
export function serializeJsonLdSafe(payload: unknown): string {
  return JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
