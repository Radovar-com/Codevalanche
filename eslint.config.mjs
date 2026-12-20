import tseslint from "typescript-eslint"
import reactHooks from "eslint-plugin-react-hooks"

/**
 * RESIDUAL ESLint — only what oxlint 1.87 cannot check.
 *
 * `npm run lint:v2` (scripts/run-lint.mjs) lints every file with oxlint and
 * `.oxlintrc.json`, which carries the whole former ruleset: eslint:recommended,
 * typescript-eslint's recommended set, the V2 import boundaries and the
 * no-console / no-explicit-any product rules. This config runs in the same
 * command, over JavaScript files only, for the three gaps measured on
 * 9 Oct 2026 by planting one violation of every rule in every config region
 * and comparing both linters finding by finding:
 *
 *   1. oxlint runs its typescript plugin on .ts/.tsx/.mts/.cts only. The old
 *      config applied ban-ts-comment, no-this-alias and triple-slash-reference
 *      to .js/.mjs/.cjs as well, so they stay here for those files.
 *   2. The old config parsed EVERY file as an ES module (sourceType "module"),
 *      so sloppy-mode syntax in a .cjs file — a legacy octal literal `010` —
 *      failed the lint as a parse error. oxlint parses .cjs as a script and
 *      has neither no-octal nor no-dupe-args. Module parsing is kept, and the
 *      two rules are named for the cases the parser lets through.
 *   3. Unused-directive reporting is oxlint's job (it sees every file and
 *      every rule); here it is off, or a `// eslint-disable-next-line
 *      no-control-regex` in a .cjs file would read as unused to a config
 *      that does not run no-control-regex.
 *
 * Audited React files also run exhaustive-deps below; other TypeScript rules
 * remain owned by oxlint.
 */
export const auditedReactHookFiles = [
  "app/studio/_components/useCodevalancheRestartGate.tsx",
  "app/studio/_components/useCodevalancheConversationImportSync.ts",
  "app/studio/_components/useCodevalancheStudioActivityContext.ts",
  "app/studio/_components/containers/useAgentChatQuickAskEvent.ts",
  "app/studio/_components/containers/useAgentChatPullRequestFixEvents.ts",
  "app/studio/_components/CodevalancheStudioAutomationsDialog.tsx",
  "app/studio/_components/CodevalancheStudioAccountRestoreNotice.tsx",
  "app/studio/_components/CodevalancheStudioOfflineBanner.tsx",
  "app/studio/settings/_components/CodevalancheNaturalVoicePanel.tsx",
  "app/studio/settings/_components/CodevalancheDesktopSettingsGeneralSection.tsx"
]

export default [
  {
    files: [...auditedReactHookFiles, "tests/shared/astra-72-*.test.mts", "tests/components/astra-72-*.test.mts", "tests/localization/codevalanche-effect-*-mounted.test.mts", "tests/components/codevalanche-*-effect-*-mounted.test.mts"],
    languageOptions: { parser: tseslint.parser, ecmaVersion: "latest", sourceType: "module" },
    plugins: { "react-hooks": reactHooks },
    rules: { "react-hooks/exhaustive-deps": "error" },
  },
  {
    ignores: [
      "**/.next/**",
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      "scratch/**",
    ],
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    linterOptions: {
      reportUnusedDisableDirectives: "off",
    },
    plugins: {
      "@typescript-eslint": tseslint.plugin,
    },
    rules: {
      "no-dupe-args": "error",
      "no-octal": "error",
      "@typescript-eslint/ban-ts-comment": "error",
      "@typescript-eslint/no-this-alias": "error",
      "@typescript-eslint/triple-slash-reference": "error",
    },
  },
]
