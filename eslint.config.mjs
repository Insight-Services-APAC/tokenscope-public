// @ts-check
import withNuxt from './.nuxt/eslint.config.mjs'
import tokenscope from './eslint-rules/index.mjs'

export default withNuxt(
  // Spike prototypes and captured evidence in docs/background/ are not
  // production code — exclude from lint to avoid false-positive gate failures.
  // Generated files (*.gen.ts) carry a blanket `/* eslint-disable */` emitted by
  // their generator and must NEVER be hand-edited — ignore them so lint (and its
  // --fix) can't mangle the generated content out of sync with the generator.
  { ignores: ['docs/background/**', '**/*.gen.ts'] },
  {
    rules: {
      // Logging goes through consola; tools and scripts are exempt below.
      'no-console': ['error', { allow: ['warn', 'error'] }],

      // No `any`: use `unknown` and narrow.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],

      // A failure must not read as "nothing". Existing hits are in eslint-suppressions.json.
      'no-empty': 'error',
      'no-useless-catch': 'error',
    },
  },
  {
    // Local rules (eslint-rules/). Existing hits are in eslint-suppressions.json;
    // scripts/check-quality-ratchet.mjs keeps that file from growing.
    files: ['**/*.{ts,mts,cts,js,mjs,cjs,vue}'],
    plugins: { tokenscope },
    rules: {
      'tokenscope/catch-returns-default': 'error',
    },
  },
  {
    files: ['server/**/*.ts', 'shared/**/*.ts'],
    rules: {
      'tokenscope/bounded-array-bind': 'error',
    },
  },
  {
    // Standalone CLI executables that run OUTSIDE the Nuxt app: Claude Code /
    // Copilot plugin-runtime scripts (statusline, status, redeem), dev/ops
    // scripts, and the dev-stack tools. Their contract IS to write to stdout
    // (JSON for the host to read, or human progress output) — `consola` is
    // neither available nor wanted here, so `console` is the correct and
    // intended interface.
    //
    // `tools/**` belongs to this set for the same reason and was simply
    // omitted: they are standalone CLI utilities and local dev-stack
    // containers (fake-azure-monitor, synthetic-anthropic-api,
    // mutation-sweep, the OTLP capture server) that never load the Nitro
    // runtime, so they cannot import consola. Leaving them out produced 12
    // permanently-unfixable warnings that trained readers to ignore lint
    // output — the rule was reporting a violation of a convention that does
    // not apply to those files.
    files: ['plugin/scripts/**', 'copilot-plugin/scripts/**', 'scripts/**', 'tools/**'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // The same convention as @typescript-eslint/no-unused-vars above, for the
    // JavaScript files the core rule checks: a parameter kept for its callers
    // is named with a leading underscore. TypeScript files keep the TS rule only.
    files: ['plugin/scripts/**/*.{js,mjs,cjs}', 'copilot-plugin/scripts/**/*.{js,mjs,cjs}', 'scripts/**/*.{js,mjs,cjs}', 'tools/**/*.{js,mjs,cjs}'],
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
)
