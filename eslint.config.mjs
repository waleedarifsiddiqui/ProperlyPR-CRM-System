import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Unit 4.3b (docs/done/lead-source.md 1): every lead records where it came from, so lead rows are
  // inserted only through `insertLeads` (src/db/lead-insert.ts), whose row type requires the source.
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name='insert'][arguments.0.type='Identifier'][arguments.0.name='leads']",
          message: "Insert leads through insertLeads() in src/db/lead-insert.ts, so the new lead has a source (unit 4.3b).",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Project-specific output folders:
    ".next-e2e/**",
    ".data/**",
    "test-results/**",
    "playwright-report/**",
    "coverage/**",
  ]),
]);

export default eslintConfig;
