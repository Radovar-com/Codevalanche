import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const enableBundleAnalyzer = process.env.CODEVALANCHE_STUDIO_BUNDLE_ANALYZE === '1'

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Next 16 writes AGENTS.md + CLAUDE.md into the project on every dev start.
  // The owner removed those files on purpose (2026-09-09): agent-facing
  // instructions in the tree steer agents wrong. Off, so no dev run brings
  // them back.
  agentRules: false,
  // Read-only public activation hint; the Account BFF still enforces this same
  // exact deployment opt-in. No token/configuration secret enters the renderer.
  env: { CODEVALANCHE_ACCOUNT_V2_ENABLED: process.env.CODEVALANCHE_ACCOUNT_V2_ENABLED === '1' ? '1' : '0' },
  distDir: process.env.CODEVALANCHE_NEXT_DIST_DIR || '.next',
  // The build IS type-checked — by TypeScript 7, in `npm run build`'s
  // `prebuild` step, before Next compiles anything. Next 16's own checker runs
  // the `tsc` of whatever package `typescript` resolves to, and here that is
  // 5.9: it stays the compiler-API library for the scripts and tests that
  // import it (TS 7.0 ships no JS API), while `typescript7` is the checker.
  // Measured 9 Oct 2026 on tsconfig.json: TS 5.9 20 s cold / 3.5 s warm, TS 7
  // 2.6 s / 0.7 s, identical diagnostics. `prebuild` runs `next typegen`
  // first, so the check still sees the generated route types and validator
  // that Next's own checker saw. tests/gate/codevalanche-typecheck-gate.test.mts
  // fails if this flag is on without that prebuild.
  typescript: {
    ignoreBuildErrors: true,
  },
  allowedDevOrigins: ["127.0.0.1"],
  experimental: {
    proxyClientMaxBodySize: "16mb",
    // MEASURED 2026-09-03 (three alternating cold-copy/warm pairs of the
    // standalone payload, probe protocol from AUDIT-COLD-BOOT-20260902.md).
    //
    // Next's default preloads EVERY route entry in the app the moment the
    // server is prepared, on the same single thread that has to answer the
    // sidecar readiness probe. On this payload that is 2,421 module loads
    // (1,445 unique requests) before Studio is rendered, for 133 routes of
    // which the first paint needs a handful.
    //
    //   metric                        preload   no preload     delta
    //   cold /api/health             10,725ms      2,147ms   -8,578ms
    //   cold /studio                 11,381ms      2,867ms   -8,514ms
    //   warm /api/health                879ms        382ms     -497ms
    //   warm /studio                  1,013ms        558ms     -455ms
    //   module loads before /studio     2,421        1,440       -981
    //
    // Every route family then pays its own first-request module load, which
    // is the honest cost of this switch: the models route's first answer
    // moves from 600ms to 1,025ms cold, the screenshot route's from 33ms to
    // 208ms. Charged in full it still wins - the wall clock until the whole
    // first wave of eight routes had answered fell from 12,902ms to 5,357ms
    // cold and from 2,303ms to 1,993ms warm, and all six paired runs
    // favoured it.
    preloadEntriesOnStart: false,
  },
  images: {
    unoptimized: true,
  },
  async redirects() {
    return [
      ...(process.env.NODE_ENV === "development" ? [
        { source: "/studio/vitrina", destination: "/vitrina", permanent: false },
      ] : []),
      {
        source: "/dashboard",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/dashboard/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/home",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/home/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/agent",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/agent/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/projects",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/projects/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/profile",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/profile/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/settings",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/settings/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/studio/dashboard",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/studio/projects",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/studio/projects/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/studio/releases",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/studio/releases/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/studio/stories",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/studio/stories/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/studio/ai-usage",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/studio/ai-usage/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/releases",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/releases/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/codevalanche",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/codevalanche/:path((?!oidc/callback(?:/|$)).*)",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/codevalanche/legacy",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/codevalanche/start",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/codevalanche/start/:path*",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/codevalanche/studio",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/codevalanche/workspaces",
        destination: "/studio",
        permanent: false,
      },
      {
        source: "/codevalanche/workspaces/:path*",
        destination: "/studio",
        permanent: false,
      },
    ]
  },
  output: "standalone",
  // Must match turbopack.root byte-for-byte: both follow the worktree-only
  // override so junctioned node_modules remains inside Next's resolution root.
  // Packaged builds do not set the override and therefore keep __dirname.
  outputFileTracingRoot: process.env.CODEVALANCHE_TURBOPACK_ROOT_OVERRIDE || __dirname,
  // KEY CHOICE (2026-08-30): these maps are keyed by a picomatch glob against
  // the traced ENTRY name. Routes look like "/api/foo", but the
  // INSTRUMENTATION entry is literally "instrumentation" — no slash — so the
  // old "/*" key could never match it and its trace received NO excludes at
  // all: measured full-repo sweep (.git 413 MB, .creator, cargo trees) in
  // server/instrumentation.js.nft.json while every route manifest stayed
  // clean. "*" (contains-mode) matches both shapes.
  outputFileTracingIncludes: {
    "/api/codevalanche-desktop/terminal-command": ["./lib/desktop/terminal/codevalanche.mjs", "./lib/desktop/terminal/messages.json"],
    "/api/codevalanche-desktop/voice/synthesis": [
      // The .node binding loads a neighbouring DLL/dylib. NFT may see the
      // addon without its native dependency; ship the build host's CPU pair.
      `./node_modules/onnxruntime-node/bin/napi-v6/${process.platform}/${process.arch}/**`,
    ],
    "/api/codevalanche-desktop/voice/activity": [
      `./node_modules/onnxruntime-node/bin/napi-v6/${process.platform}/${process.arch}/**`,
    ],
    "*": [
      // The runtime-pack REGISTRY (lib/ai/runtimePackRegistry.ts) reads the
      // committed pack descriptors, signatures, and the pinned signing key
      // from desktop/runtime-packs in the working/standalone layout. The
      // registry deliberately no longer names any broader directory in a
      // statically-traceable way (2026-08-30 sweep fix), so this precise
      // include is the ONE place that ships those few KB of metadata with the
      // standalone server.
      "./desktop/runtime-packs/**",
      // NOTE: the splash mirror is deliberately NOT an include here — the
      // scaffold pin holds this block to exactly the runtime-packs entry.
      // The splash ships via scripts/stage-next-standalone-static.mjs
      // (same channel as the packaged browsers manifest), because nothing
      // traces it since webOidcFlow's moduleDir moved to runtime-shared
      // (2026-08-30).
    ],
  },
  outputFileTracingExcludes: {
    // "*" not "/*": see the key-choice note above — "/*" never matched the
    // "instrumentation" entry, which is exactly where the whole-repo sweep
    // lived.
    "*": [
      // A Mac build carries Mac bindings, and a Windows build Windows bindings.
      // Model weights are installed in user data and are never bundled here.
      ...["win32", "darwin", "linux"].flatMap(platform => ["x64", "arm64"].filter(arch => platform !== process.platform || arch !== process.arch)
        .map(arch => `./node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/**`)),
      "./.claude/**",
      "./.codex/**",
      "./.creator/**",
      "./.creator-workspaces/**",
      // A normal checkout has a .git directory, while a Git worktree has a
      // root .git file pointing at the common repository. Exclude both shapes
      // so repository metadata can never enter standalone trace manifests.
      "./.git",
      "./.git/**",
      "./.github/**",
      "./.reconcile/**",
      "./.superpowers/**",
      "./scratchpad/**",
      "./.env",
      "./.env.*",
      "./*.tsbuildinfo",
      // Assurance campaigns are source-side release inputs, never runtime
      // dependencies. Keep their corpora, runners, and evidence out of Codevalanche.
      "./campaigns/**",
      "./docs/**",
      "./logo/**",
      "./audit/**",
      "./scripts/audit/**",
      // Developer assurance runners and design-review fixtures are build-host
      // inputs. They have no runtime imports; instrumentation's broad dynamic
      // filesystem trace otherwise packaged 195 of these source files.
      "./tools/design-review/**",
      "./scripts/probes/**",
      "./scripts/plan-20260912/**",
      "./scripts/super-regression/**",
      "./scripts/ci/**",
      "./scripts/configuration/**",
      "./scripts/astra-58/**",
      "./scripts/astra102/**",
      "./scripts/astra110/**",
      "./scripts/astra126/**",
      // Astra 123 replay banks (~870 corpus files) and the Astra 129 static
      // Studio tree (its own next.config.mjs, public/ and the untracked out/
      // export) are build-host inputs: no server module reads them, and the
      // static Studio ships through its own packaging step. Both were swept
      // into instrumentation.js.nft.json on 2026-10-28 (kept=3272/2000).
      "./scripts/astra123/**",
      "./desktop/studio-static/**",
      // The Rust domain crates (sources, Cargo files, test fixtures) build into
      // the native hosts; no server module reads them. 1.1.1 swept all 134 into
      // instrumentation.js.nft.json, a diagnostics fixture with a secret-shaped
      // string among them.
      "./desktop/domains/**",
      "./agents/**",
      "./dashboards/**",
      "./dist-electron/**",
      "./dist-electron-*/**",
      // Release artifacts and analyzer caches measured inside the
      // instrumentation sweep on 2026-08-30 — a 143 MB installer has no
      // business in a server trace.
      "./dist-tauri/**",
      "./graphify-out/**",
      "./dist-build-*.log",
      "./dist-build-*.pid",
      "./Dockerfile",
      "./eval/**",
      "./graphify-out/**",
      "./HANDOFF*",
      "./AGENTS.md",
      "./CHANGELOG.md",
      "./NEXT-*.md",
      "./components.json",
      "./eslint.config.mjs",
      "./package-lock.json",
      "./playwright*.ts",
      "./postcss.config.mjs",
      "./tsconfig*.json",
      // Build and release tooling, brand source art, root notes and dev logs: a
      // traced boot opens none of them, and Next 16.4 began sweeping them in.
      "./scripts/**",
      "./logo/**",
      "./*.md",
      "./*.log",
      "./qa-live-screenshots/**",
      "./next.config.mjs",
      "./test-results/**",
      "./tests/**",
      "./tooling/**",
      "./tmp/**",
      "./wiki/**",
      // The NATIVE half of the desktop tree is never a runtime dependency of a
      // web route: the clients under lib/desktop name dev-candidate paths like
      // desktop/native/rust/<sat>/target/release/<exe> for LOCAL resolution,
      // and NFT's static analysis turns those into directory globs that drag
      // thousands of Rust sources and cargo artifacts into route manifests
      // (measured 2026-08-07: 6,052 files on one route against the 4,000
      // verifier cap — ~3,200 of them under desktop/native/rust). The packaged
      // app receives every native exe via electron-builder extraResources.
      //
      // Scoped to desktop/native — NOT the whole desktop tree. Excluding
      // `./desktop/**` also dropped desktop/electron/splash/, and the packaged
      // runtime resolves the splash from the standalone mirror
      // (splash-window.cjs -> app.asar.unpacked/.next/standalone/desktop/
      // electron/splash/splash.html), so the splash screen silently stopped
      // shipping: ERR_FILE_NOT_FOUND in every packaged launch.
      "./desktop/native/**",
      // The Tauri crate and its staging trees are the same failure mode as
      // desktop/native above: cargo `target/` build output alone measured
      // 4.8 GB on 2026-08-30 when a broad `path.join(process.cwd(),
      // "desktop")` trace pattern (lib/ai/runtimePackRegistry.ts, since
      // narrowed at the source) swept them into standalone. The Next server
      // never imports the Tauri shell: desktop-host-bridge.js is compiled
      // into the Rust binary via include_str!, and packaging stages its own
      // payload. Guard the whole subtree so no future static path can drag
      // build output back in.
      "./desktop/src-tauri/**",
      "./desktop/src-tauri-macos-staging/**",
      // Vendored upstream HARNESS checkouts are the same failure mode as
      // desktop/native above, one order of magnitude worse. A hosted harness is
      // spawned as its own process from its own checkout; no web route imports
      // it. NFT still walked desktop/harnesses/deepseek-harness (a ~1.6 GB
      // upstream clone carrying its own node_modules) and put 5,033 of its
      // files into EVERY route manifest - measured 2026-08-18 at 7,792 files on
      // api/codevalanche-desktop/agent/mcp/tool against the 4,000 verifier cap;
      // without the harness that same route traces 2,759. The checkout is
      // provisioned per machine (scripts/provision-deepseek-harness.mjs), is
      // never committed, and is never a packaging input.
      "./desktop/harnesses/**",
      // Desktop-only native runtimes must NOT be traced into the web standalone
      // output. The Codex CLI native binary and the Electron shell are hundreds
      // of MB, they
      // are never imported by web routes (they are spawned or dynamically loaded
      // at runtime, or provided by the Electron host), and force-tracing them
      // exploded the build (.next hit tens of GB). Electron packages them from
      // root node_modules (electron-builder asarUnpack/files), so the desktop
      // runtime still resolves them via the parent node_modules. The web build
      // ships only the web/server routes — not the local AI + Codex engines.
      // The Codex CLI native binary (hundreds of MB) is spawned at runtime, not
      // imported. Exclude the wrapper + the platform binary packages precisely.
      // There is no SDK left to trace: the harness is the official CLI driven
      // over `app-server --stdio`, and @openai/codex-sdk is not a dependency.
      "./node_modules/@openai/codex/**",
      "./node_modules/@openai/codex-win32-x64/**",
      "./node_modules/@openai/codex-win32-arm64/**",
      // The same platform packages for macOS. package-lock.json declares
      // @openai/codex-darwin-arm64 and -darwin-x64 as optional siblings of the
      // win32 pair above, so a macOS install materialises one of them and NFT
      // would reach it by its own path exactly as it reaches the win32 ones -
      // the very trace explosion the comment above records. Listed here so the
      // postbuild trace gate behaves identically on both platforms.
      "./node_modules/@openai/codex-darwin-arm64/**",
      "./node_modules/@openai/codex-darwin-x64/**",
      "./node_modules/electron/**",
      // The bundled Node.js runtime for the packaged Next sidecar (~86MB node.exe)
      // is provided to the desktop app via electron-builder extraResources at
      // resources/runtime/node and resolved there at runtime (sidecar-runtime.cjs).
      // It must NOT be traced into the web standalone output, where it is a dead
      // ~86MB copy that no code path reads.
      "./desktop/electron/runtime/**",
      // TypeScript SOURCES are never read at runtime: every route and the
      // instrumentation hook run from the compiled chunks under .next/server,
      // and no runtime module reads a .ts file of this repo (grep, 14 Oct
      // 2026). They reach the traces only through runtime-built paths that
      // NFT widens to whole directories - path.join(<root>, "hooks") matches
      // every directory named hooks, path.join(<root>, "auth") every auth
      // route folder, and a module's fs call on path.resolve(<input>) its own
      // directory - which held instrumentation.js.nft.json at its 2000-file cap
      // (lib/desktop, lib/agent and lib/ai swept whole, so each new source
      // file there cost one trace entry). Measured on the 822496fe manifest:
      // 2000 -> 689 kept, and the only non-TS files that drop are the two
      // graphify-out analyzer caches below. Non-TS runtime assets under lib/
      // and app/ (.cjs, .json, .css, .js, .mjs) stay traced.
      "./lib/**/*.ts",
      "./lib/**/*.tsx",
      "./lib/**/*.mts",
      "./lib/**/*.cts",
      "./app/**/*.ts",
      "./app/**/*.tsx",
      "./hooks/**",
      "./lib/**/graphify-out/**",
    ],
  },
  serverExternalPackages: [
    // Native CPU bindings must stay external on Windows and macOS. They load only
    // after an explicit synthesis request, never during a settings/status read.
    "onnxruntime-node",
    "pino",
    "thread-stream",
    "@openai/codex",
    // N1 private MCP stdio broker resolves the maintained SDK at runtime.
    // Keep its locked runtime closure available outside the server bundle.
    "@modelcontextprotocol/sdk",
    // The code-intelligence stack (lib/codevalanche/workspace/codeIntelligence,
    // conformance/astScanner, operations/engine) imports ts-morph, which embeds
    // the TypeScript compiler and its own directory-globbing internals. When
    // Turbopack statically analyzes that code it derives match-anything file
    // patterns rooted at the project and swept ~4.5k repository files
    // (every *.json/exe, .creator staging, cargo fingerprints) into the
    // INSTRUMENTATION trace — silently, and immune to
    // outputFileTracingExcludes (2026-08-30, Agent F manifest forensics).
    // Externalizing ships the packages whole from node_modules instead of
    // analyzing them, which removes the pattern source entirely.
    "ts-morph",
    "@ts-morph/common",
    "typescript",
  ],
  turbopack: {
    // A junctioned agent-worktree keeps its node_modules OUTSIDE the checkout
    // (a directory junction into the main repo's install), which Turbopack
    // rejects when the root is the checkout itself. The override widens the
    // root to the workspace parent for exactly that dev setup; absent the
    // override, behaviour is byte-identical to before.
    root: process.env.CODEVALANCHE_TURBOPACK_ROOT_OVERRIDE || __dirname,
  },
}

const withBundleAnalyzer = enableBundleAnalyzer
  ? (await import('@next/bundle-analyzer')).default({
      enabled: true,
      openAnalyzer: false,
      analyzerMode: 'static',
      reportFilename: './analyze/client.html',
    })
  : (config) => config

export default withBundleAnalyzer(nextConfig)
