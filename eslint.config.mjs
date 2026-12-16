import eslint from "@eslint/js";
import simpleImportSort from "eslint-plugin-simple-import-sort";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      // a package build's staging directory (scripts/dist-output.mjs)
      "**/.dist-staging-*/**",
      "examples/local-project/.hooknostic/artifacts/**",
      "**/node_modules/**",
      "**/*.snap.*",
      "fixtures/**",
      ".capture/**",
      // generated Agent Plugins extension outputs
      "examples/*/com.*/**",
      // app-created git worktrees: separate checkouts, linted on their own
      ".claude/worktrees/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Package build scripts, repo scripts, and test fixture servers run under Node.
    files: [
      "packages/*/scripts/**/*.mjs",
      "scripts/**/*.mjs",
      "packages/*/test/**/*.mjs",
      "examples/*/build/**/*.mjs",
      "media/*/scripts/**/*.mjs",
    ],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
        URL: "readonly",
        fetch: "readonly",
        AbortSignal: "readonly",
      },
    },
  },
  {
    // Import order: node builtins, external packages, workspace packages,
    // then relative — the order the source already follows dominantly.
    // Longest-match routing sends `@hooknostic/*` here even though `^@?\w`
    // also matches it. Prettier runs after this fixer and tidies its spacing.
    plugins: { "simple-import-sort": simpleImportSort },
    rules: {
      "simple-import-sort/imports": [
        "error",
        {
          groups: [
            ["^\\u0000"], // side-effect imports
            ["^node:"], // node: builtins
            ["^@?\\w"], // external packages
            ["^@hooknostic/"], // workspace packages
            ["^\\."], // relative
          ],
        },
      ],
    },
  },
  {
    rules: {
      // Preserve the ESLint 9 policy during the toolchain upgrade; adopting
      // ESLint 10's stricter recommended rules is a separate lint-policy change.
      "no-unassigned-vars": "off",
      "no-useless-assignment": "off",
      "preserve-caught-error": "off",
      "no-shadow-restricted-names": ["error", { reportGlobalThis: false }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "error",
      // `unknown` payloads from vendor decode paths require controlled assertions.
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // Opt-in suites print progress through report() (packages/cli/test/report.ts),
    // whose stderr every reporter shows on a passing run (#274). The rule bans
    // every console method so a later console.log cannot restore the hidden
    // output. Inline config is off so an eslint-disable comment cannot reopen
    // the regression (#291).
    files: [
      "packages/cli/test/report.ts",
      "packages/cli/test/yarn-pnp-consumer.test.ts",
      "packages/cli/test/opencode-v2-playback.test.ts",
    ],
    linterOptions: { noInlineConfig: true },
    rules: { "no-console": "error" },
  },
);
