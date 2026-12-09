// https://nuxt.com/docs/api/configuration/nuxt-config
import pkg from './package.json' with { type: 'json' }
import { clientScriptFileNames, newBuildTag } from './scripts/build/client-file-names'

// why(invariant): one id per build in every browser script's name, so an immutable cached script is never stale (scripts/build/client-file-names.ts says why a content hash is not enough).
const BUILD_TAG = newBuildTag()

// Routes left out of the typed route table (see `nitro.hooks` below for why):
// ones no page calls, and ones pages call only with an explicit answer type. `/api/v1/instances/:instanceId` itself and the two OAuth
// routes the consent page uses stay in.
const MACHINE_ONLY_ROUTES = [
  /^\/api\/health$/,
  /^\/\.well-known\//,
  /^\/demo-signin$/,
  /^\/api\/v1\/(mcp|plugin|internal|setup|governance)(\/|$)/,
  /^\/api\/v1\/oauth\/(register|revoke|token)$/,
  /^\/api\/v1\/instances\/:instanceId\//,
  // Called by pages, but every caller names the answer it expects (`$fetch<T>`), so leaving the
  // table costs no type. Added when #737's routes took the table past the limit again.
  /^\/api\/v1\/admin\/(mail|secrets)(\/|$)/,
  /^\/api\/v1\/admin\/diagnostics\/secret-writer$/,
  /^\/api\/v1\/admin\/reporting-readiness\//,
  // The AI budget routes (issue 683): every page caller names its answer type
  // (`useLazyFetch<T>`, `$fetch<T>`) or sends a PUT whose answer is unused, so leaving the table costs no type.
  /^\/api\/v1\/ai-budget\//,
  /^\/api\/v1\/me\/ai-budget$/,
  // The admin enhancement sprint's routes (PR 855): every page caller names its answer type
  // (`useFetch<T>`, `$fetch<T>`) or ignores the answer, so leaving the table costs no type.
  /^\/api\/v1\/admin\/(governance-settings|overview|placement-check\/freshness|regions\/by-code\/:code|users\/bulk-region)$/,
  // why(invariant): the Thresholds page names its answer type for the base allowance save and reset (`$fetch<T>`), so leaving the table costs no type and keeps it under the TS2589 limit.
  /^\/api\/v1\/admin\/base-allowance$/,
  /^\/api\/v1\/me\/sessions\/suggestions$/,
  // why(invariant): the project page names the setup answer (`useFetch<T>`) and ignores the budget-end answer, so leaving the table costs no type.
  /^\/api\/v1\/me\/projects\/:code\/setup$/,
  /^\/api\/v1\/projects\/:id\/budget-end-ack$/,
  // why(invariant): the day panel names its answer type (`$fetch<UsageDayResponse>`), so leaving the table costs no type and keeps it under the TS2589 limit.
  /^\/api\/v1\/me\/usage\/day$/,
  // The reporting-lines routes (issue 710): the one card that calls them takes its endpoint as a
  // string prop, names its answer type (`useLazyFetch<T>`, `$fetch<T>`) and sends a PUT whose answer
  // is unused, so leaving the table costs no type. Added when they took the table past the limit.
  /^\/api\/v1\/admin\/reporting-lines\//,
  /^\/api\/v1\/me\/reporting-lines$/,
  /^\/api\/v1\/reports\/region\/reporting-lines$/,
  /^\/api\/v1\/reports\/cost-centres\/:ccId\/reporting-lines$/,
  // Project cost feed and system identities (issue 711): the feed is called with a bearer token by other systems; the admin pages name their answer type.
  /^\/api\/v1\/feed\//,
  /^\/api\/v1\/admin\/system-clients(\/|$)/,
  // why(invariant): the Workers page names its answer type for both retention routes, so leaving the table costs no type and keeps it under the TS2589 limit.
  /^\/api\/v1\/admin\/provider-retention(\/check)?$/,
  // why(invariant): the activity-tags page names its answer type for both guidance routes (`useLazyFetch<T>`, `$fetch<T>`), so leaving the table costs no type and keeps it under the TS2589 limit.
  /^\/api\/v1\/admin\/activity-types\/guidance$/,
  // why(invariant): the Agent 365 views' Microsoft, outlook and trust callers name their answer type (`$fetch<T>`, `useFetch<T>`, `useM365<T>`), so leaving the table costs no type and keeps it under the TS2589 limit.
  /^\/api\/v1\/m365\/limits\/units\/:ccId\/people$/,
  /^\/api\/v1\/m365\/microsoft(\/|$)/,
  /^\/api\/v1\/(me\/projects|reports\/project)\/:code\/outlook$/,
  /^\/api\/v1\/reports\/finance\/trust$/,
  // why(invariant): the agent run cost callers (the Agents admin page and its dialogs, the project page's agent section) name their answer type or ignore it, so leaving the table costs no type and keeps it under the TS2589 limit.
  /^\/api\/v1\/admin\/agents(\/|$)/,
  /^\/api\/v1\/(me\/projects|reports\/project)\/:code\/agents$/,
  // why(invariant): the everyday-users routes are each called with a named answer type (`useFetch<T>`, `$fetch<T>`, `useMyAssignmentsRead<T>`) or an unused answer, so leaving the table costs no type and keeps it under the TS2589 limit.
  /^\/api\/v1\/me\/(recap(\/dismiss)?|assignments)$/,
  /^\/api\/v1\/me\/projects\/:code\/(close-out(\/export)?|statement(\/export)?|team\/ask)$/,
  // why(invariant): the project statement (useFetch<ProjectCloseOutResponse>, its export by URL) and the suggested budget ($fetch<T>) name their answer type, so leaving the table costs no type and keeps it under the TS2589 limit.
  /^\/api\/v1\/pickers\/suggested-budget$/,
  // why(invariant): the rate card preview, cost of pursuit and finance report callers name their answer type (`$fetch<T>`, `useFetch<T>`), so leaving the table costs no type and keeps it under the TS2589 limit; a PUT or PATCH route under a prefix with a GET-only route stays in, or its call is typed against that route's methods.
  /^\/api\/v1\/admin\/rate-cards\/preview$/,
  /^\/api\/v1\/reports\/finance\/cost-of-pursuit$/,
  /^\/api\/v1\/reports\/finance(\/:couId(\/people)?)?$/,
  // why(invariant): the region leader callers (the leaders dialog, the org setup draft) name their answer type or ignore it, so leaving the table costs no type.
  /^\/api\/v1\/admin\/regions\/:id\/leaders(\/|$)/,
]

export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',

  // Off: @nuxt/devtools 3.x imports simple-git's default export, which 4.x (the
  // only line with the fixes for its critical advisories) no longer has, so
  // with the override in package.json enabling it breaks `nuxt prepare`.
  // Re-enable once a devtools release depends on simple-git 4.
  devtools: { enabled: false },

  // Issue 746: a production build logs only "Hydration completed but contains
  // mismatches.", which names no node, so a mismatch seen on a deployed page
  // could not be traced. This turns on Vue's own mismatch details
  // (__VUE_PROD_HYDRATION_MISMATCH_DETAILS__ and nothing else): the console
  // then names the element and both renderings. A few KB of client code.
  debug: { hydration: true },

  // why(perf): a link fetches its page's code when the reader points at or focuses it, not whenever it scrolls into view; on load every header link pulled about forty chunks after the page's own reads.
  experimental: { defaults: { nuxtLink: { prefetchOn: { visibility: false, interaction: true } } } },

  // why(perf): over HTTP/1.1 a cold load's 8 chunk prefetches queued on the same six connections as the page's own 57 modulepreloads; links already fetch their page's code on pointer or focus, so nothing is prefetched on load.
  hooks: {
    'build:manifest'(manifest) {
      for (const file of Object.values(manifest)) file.prefetch = false
    },
  },

  // why(invariant): Nuxt keeps a client build's own chunk and entry names; the folder follows Nuxt's default and its install override.
  vite: { $client: { build: { rolldownOptions: { output: clientScriptFileNames(process.env.NUXT_APP_BUILD_ASSETS_DIR || '/_nuxt/', BUILD_TAG) } } } },

  modules: ['@nuxt/ui', '@nuxt/eslint', 'nuxt-oidc-auth', 'nuxt-security', 'nuxt-echarts'],

  css: ['~/assets/css/main.css'],

  // The app has one (light) theme. @nuxt/ui's colour mode followed the OS (and
  // remembers that choice in the browser), put `dark` on <html> and turned native
  // checkboxes into solid black squares on a light page. Off, not just defaulted.
  ui: { colorMode: false },

  // nuxt-echarts — tree-shaken ECharts wiring for the branded reporting chart
  // kit (app/components/reporting/charts/**). SVG renderer keeps the DOM
  // inspectable + CSP-clean (no canvas image data) and lets brand CSS vars
  // resolve; only the charts/components/features actually used are bundled so
  // we don't ship all of ECharts. The module registers <VChart> globally and a
  // generated global `ECOption` type composed from the enabled pieces.
  echarts: {
    renderer: 'svg',
    charts: ['LineChart', 'BarChart', 'PieChart', 'HeatmapChart'],
    components: [
      'GridComponent',
      'TooltipComponent',
      'LegendComponent',
      'DatasetComponent',
      'MarkLineComponent',
      'MarkAreaComponent',
      'GraphicComponent',
      'VisualMapComponent',
    ],
    // LegacyGridContainLabel is required in ECharts 6: `grid.containLabel` was
    // extracted into this opt-in legacy feature, so without it the option is a
    // silent no-op and axis / bar-end labels clip. The chart kit relies on
    // containLabel to fit ranked-bar category + value labels.
    features: ['LabelLayout', 'UniversalTransition', 'LegacyGridContainLabel'],
  },

  devServer: {
    host: '0.0.0.0',
    port: 3450,
  },

  app: {
    head: {
      htmlAttrs: { lang: 'en' },
      title: 'TokenScope',
      meta: [
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        {
          name: 'description',
          content:
            'TokenScope — Usage-Based Token Attribution Platform. Trust the developer. Track every token. Let the budget do the teaching.',
        },
      ],
      link: [
        { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&family=Zilla+Slab:ital,wght@1,500&family=JetBrains+Mono:wght@400;500&display=swap',
        },
      ],
    },
  },

  typescript: {
    strict: true,
    typeCheck: false,
  },

  runtimeConfig: {
    sessionSecret: process.env.NUXT_SESSION_SECRET || '',
    azureMonitorEndpoint: process.env.NUXT_AZURE_MONITOR_ENDPOINT || '',
    public: {
      // The artefact's own version, read from package.json at BUILD time —
      // which is the only time it can be known, and the only place it is
      // maintained. Surfaced through /api/v1/meta/build so no view ever
      // hand-types a version string (see shared/build-info.ts).
      appVersion: pkg.version,
      authDevMode: process.env.NUXT_OIDC_AUTH_DEV_MODE === 'true',
      // Client mirror of NUXT_DEPLOY_ENV, consumed by useDemoFeatures() to hide
      // persona/demo UI off demo-capable envs. Empty placeholder — runtime-overlaid
      // from NUXT_PUBLIC_DEPLOY_ENV at container BOOT (never a build-time read; see
      // the OIDC comment below for why build-time process.env reads are unsafe).
      // Bicep sets NUXT_PUBLIC_DEPLOY_ENV from the SAME `environment` param as
      // NUXT_DEPLOY_ENV so the client/server mirrors cannot drift. The UI gate is
      // cosmetic defense-in-depth; the server gate is authoritative.
      deployEnv: '',
    },
  },

  // OIDC config:
  //   - Local dev (NUXT_OIDC_AUTH_DEV_MODE=true): enabled:false; the
  //     custom cookie path (server/auth/session.ts) switches between
  //     4 demo personas.
  //   - Sandbox / prod (Epic 10): real Entra OIDC via nuxt-oidc-auth.
  //
  // CRITICAL: do NOT read process.env.* inside provider config fields.
  // nuxt.config.ts is evaluated at BUILD time (e.g. inside `az acr build`,
  // which has no Azure secrets). Build-baked '' would override every env
  // var read by the running container. Instead, declare placeholder
  // strings here and let Nuxt's runtime-config overlay fill them in
  // from these env vars at boot:
  //
  //   NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID
  //   NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET
  //   NUXT_OIDC_PROVIDERS_ENTRA_REDIRECT_URI
  //   NUXT_OIDC_PROVIDERS_ENTRA_AUTHORIZATION_URL
  //   NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL
  //
  // Bicep (infra/modules/container-app.bicep) sets each one. Placeholders
  // are non-empty so the build-time requiredProperties validation passes;
  // the runtime overlay swaps in real values.
  oidc: {
    enabled: process.env.NUXT_OIDC_AUTH_DEV_MODE !== 'true',
    middleware: { globalMiddlewareEnabled: false },
    defaultProvider: 'entra',
    providers: {
      entra: {
        // Placeholders — overridden at runtime by NUXT_OIDC_PROVIDERS_ENTRA_* env vars.
        clientId: '__set_at_runtime__',
        clientSecret: '__set_at_runtime__',
        authorizationUrl: 'https://login.microsoftonline.com/__tenant_id__/oauth2/v2.0/authorize',
        tokenUrl: 'https://login.microsoftonline.com/__tenant_id__/oauth2/v2.0/token',
        redirectUri: 'https://__hostname__/auth/entra/callback',
        // Federated logout. Both keys MUST be declared here (even as
        // placeholders) so Nuxt creates the runtimeConfig slots that
        // NUXT_OIDC_PROVIDERS_ENTRA_LOGOUT_{URL,REDIRECT_URI} override at
        // container boot — same build-time-declaration requirement as
        // redirectUri above. Without logoutUrl the module's logout handler
        // falls back to redirecting at getRequestURL().host, which under
        // Azure Front Door is the REWRITTEN origin FQDN → direct Container
        // App hit → require-front-door 500. logoutRedirectUri is the
        // post_logout_redirect_uri sent to Entra's end_session_endpoint;
        // it MUST be registered as a redirect URI on the app registration.
        logoutUrl: 'https://login.microsoftonline.com/__tenant_id__/oauth2/v2.0/logout',
        logoutRedirectUri: 'https://__hostname__/login',
        scope: ['openid', 'profile', 'email', 'offline_access'],
        userNameClaim: 'preferred_username',
        // Wave-V — JIT teammate creator reads these claims from the id
        // token. `oid` is the durable Entra object id (the audit
        // record's actualOid); `email` + `name` are the JIT-creation
        // payload. nuxt-oidc-auth's callback handler copies any claim
        // listed here into user.claims for downstream session-hook
        // consumers.
        //
        // `preferred_username` / `upn` carry the sign-in UPN, which is the axis
        // the directory-exclusion policy matches on (#121,
        // server/auth/jit-teammate.ts). THIS LIST IS THE ONLY SOURCE FOR THEM:
        // nuxt-oidc-auth populates user.claims strictly from optionalClaims
        // (dist/runtime/server/handler/callback.js), and user.userInfo is
        // written only when a userInfoUrl is configured — we configure none. So
        // while the UPN was absent from this list, extractClaims' three lookups
        // were all permanently undefined and the JIT exclusion guard fails open
        // on every sign-in.
        //
        // `userNameClaim` above is NOT a substitute: the module reads it out of
        // the ACCESS token, not the id token, and an Entra Graph access token
        // does not reliably carry preferred_username.
        //
        // TODAY'S EXPOSURE IS NIL, and this must not be described as closing a
        // live hole: mig 0083 seeds ZERO exclusion patterns and the cleanup
        // worker returns early with none, so the guard currently matches nobody
        // either way. This ARMS the control for the deployment that first adds
        // a pattern.
        optionalClaims: ['oid', 'email', 'name', 'preferred_username', 'upn'],
        // Per-provider override of the entra preset's expirationThreshold:1800
        // (defu leftmost-priority in the module's _useSession) — without it every
        // API request in the last 30 min of a token's life pays a synchronous
        // Entra refresh. docs/design/request-floor-performance.md F7.
        sessionConfiguration: { expirationThreshold: 300 },
      },
    },
  },

  // Security headers via nuxt-security. CSP frame-ancestors set to
  // 'none' (clickjacking defense — TokenScope is never iframed by
  // design); 'unsafe-inline' on style-src remains a known Epic-3
  // baseline gap that @nuxt/ui v4 requires.
  //
  // Rate limiting is server/middleware/rate-limit.ts (nuxt-security's limiter is
  // off): its one key is an address, so everyone behind an office NAT shared one
  // bucket. Signed-in requests are keyed on their session, anonymous ones on
  // clientAddress() (server/utils/client-address.ts). Limits: RATE_LIMIT_*
  // (docs/CONFIGURATION.md).
  security: {
    headers: {
      contentSecurityPolicy: {
        'img-src': ["'self'", 'data:'],
        'font-src': ["'self'", 'https://fonts.gstatic.com', 'data:'],
        'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        'frame-ancestors': ["'none'"],
      },
      crossOriginEmbedderPolicy: 'unsafe-none',
      strictTransportSecurity: { maxAge: 31_536_000, includeSubdomains: true, preload: false },
    },
    rateLimiter: false,
  },

  routeRules: {
    // API responses carry credentials and per-person data, so no shared cache
    // may keep them. Nitro sets route-rule headers before the handler runs, so a
    // handler that sets its own Cache-Control (report-cache's `private, max-age`,
    // the plugin files' `immutable`) still wins.
    '/api/**': { headers: { 'cache-control': 'no-store' } },
    // /api/health is probed by Container Apps' internal LB directly (no AFD →
    // no X-Azure-SocketIP). With ipHeader keying, every probe would share the
    // '' bucket and a 429'd health probe restart-loops the replicas — exempt
    // it (it is also the one path require-front-door excludes). nuxt-security
    // matches the path without its query, so this also covers the liveness
    // probe's /api/health?probe=live.
    '/api/health': { security: { rateLimiter: false } },
    // The consent page delivers an approved code to the MCP client's loopback in
    // a popup and closes it once the outcome is known (#478): on redeemed, and on
    // undelivered, where the popup shows a browser error over the paste-back
    // steps. Under the default COOP `same-origin` the popup's cross-origin
    // navigation severs this page's handle and close() does nothing.
    // `same-origin-allow-popups` keeps the handle for popups this page opens;
    // the only ones it opens are the client's own loopback callback, whose
    // opener is cleared before it navigates. Every other page keeps the default.
    '/oauth/authorize': { security: { headers: { crossOriginOpenerPolicy: 'same-origin-allow-popups' } } },
  },

  nitro: {
    // Build-time compression of the hashed /_nuxt assets; the node server
    // serves the .br/.gz siblings with Content-Encoding on every environment
    // — including Dev, which has no Front Door to compress for it
    // (docs/design/performance-observability-baseline.md O6a, dr-H10; the
    // 2026-08-20 cold-load capture moved 2.2 MB for 2.5 MB of resources).
    compressPublicAssets: { gzip: true, brotli: true },
    hooks: {
      // Nitro types `$fetch` from a generated table of every route. Checking a
      // call's `method` option matches every route against every other one, so
      // the work grows with the square of the table, and TypeScript gives up
      // (TS2589, at whichever call it reaches first) once it is too large.
      // That happened at about 250 routes (issue 676). Most routes in
      // MACHINE_ONLY_ROUTES are called by devices, MCP and OAuth clients and
      // the worker jobs, never by a page; the rest are called only with an
      // explicit answer type. So they leave the table and no page loses a type. A page
      // that does call one no longer gets that route's own answer type and has
      // to say what it expects.
      'types:extend'(types) {
        types.routes = Object.fromEntries(
          Object.entries(types.routes).filter(([route]) => !MACHINE_ONLY_ROUTES.some((r) => r.test(route))),
        )
      },
    },
  },
})
