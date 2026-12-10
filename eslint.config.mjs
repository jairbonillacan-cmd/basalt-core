import js from "@eslint/js";
import tseslint from "typescript-eslint";
import eventosPlugin from "./packages/config/eslint-plugin-eventos.mjs";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/dist-playground/**",
      "**/.turbo/**",
      "**/coverage/**",
      "**/worker-configuration.d.ts",
      "**/.wrangler/**",
      "**/.cloudflare/**",
      "**/routeTree.gen.ts",
      "test-results/**",
      "playwright-report/**",
      "docs/**",
      "packages/ui/playground/public/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    plugins: {
      eventos: eventosPlugin,
    },
    rules: {
      // No-Cheating Rule (ADR-011)
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-expect-error": true,
          "ts-ignore": true,
          "ts-nocheck": true,
          "ts-check": false,
        },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "TSAsExpression[expression.type='TSAsExpression'][expression.typeAnnotation.type='TSUnknownKeyword']",
          message: "Prohibido `as unknown as T` (ADR-011 No-Cheating Rule). Usa type guards o schemas Zod.",
        },
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.object.name=/^(test|it|describe)$/][callee.property.name='skip']",
          message: "Prohibido test.skip / describe.skip (ADR-011 No-Cheating Rule).",
        },
      ],
      // Sensores AST personalizados de eventos.now (ADR-011 / ADR-012)
      "eventos/no-math-random-in-critical": "error",
      "eventos/no-float-money-ops": "error",
      "eventos/no-do-block-concurrency-outside-ctor": "error",
      "eventos/no-hyperdrive-prepare-false": "error",
      "eventos/no-volatile-sql-in-hyperdrive-read": "error",
      "eventos/no-manual-env-interface": "error",
      "eventos/no-unstructured-console": "error",
      "eventos/no-brand-or-motion-violations": "error",
    },
  },
  {
    files: ["scripts/**/*.mjs", "packages/config/**/*.mjs", "eslint.config.mjs", ".dependency-cruiser.cjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        module: "readonly",
        fetch: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        AbortSignal: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
);
