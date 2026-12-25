import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { CODEX_TURN_FAST_PARAMETER } from "./_helpers/codexTurnFastContract.mts"

import {
  CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CAPABILITIES,
  CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLI_VERSION,
  CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLIENT_INFO,
  CODEVALANCHE_DESKTOP_CODEX_MODEL_LIST_MAX_PAGES,
  buildCodevalancheDesktopCodexCliAppServerArgs,
  buildCodevalancheDesktopCodexCliAppServerInitializeParams,
  CodevalancheDesktopCodexCliAppServerContractError,
  readCodevalancheDesktopCodexCliAccountState,
  readCodevalancheDesktopCodexModelListPage,
  readCodevalancheDesktopCodexPermissionProfileListPage,
} from "../lib/desktop/codevalancheDesktopCodexCliAppServerContract.ts"
import { CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION } from "../lib/desktop/codevalancheDesktopCodexCliCliPin.ts"
import { CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES } from "../lib/desktop/codevalancheDesktopCodexModelContract.ts"

test("Codex native execution starts only the official app-server stdio transport", () => {
  assert.deepEqual(buildCodevalancheDesktopCodexCliAppServerArgs(), ["app-server", "--stdio"])
})

test("Codex app-server account state preserves the exact native authentication mode", () => {
  assert.deepEqual(
    readCodevalancheDesktopCodexCliAccountState({ account: { type: "chatgpt" } }),
    { authenticated: true, authMode: "chatgpt" },
  )
  assert.deepEqual(
    readCodevalancheDesktopCodexCliAccountState({ account: { type: "apiKey" } }),
    { authenticated: true, authMode: "api_key" },
  )
  assert.deepEqual(
    readCodevalancheDesktopCodexCliAccountState({ account: null }),
    { authenticated: false, authMode: null },
  )
})

test("Codex app-server account state refuses every unrecognized protocol shape", () => {
  for (const value of [
    null,
    {},
    { account: "chatgpt" },
    { account: { type: "unknown" } },
  ]) {
    assert.throws(
      () => readCodevalancheDesktopCodexCliAccountState(value),
      (error: unknown) => (
        error instanceof CodevalancheDesktopCodexCliAppServerContractError
        && error.code === "invalid_protocol"
      ),
    )
  }
})


// ---------------------------------------------------------------------------
// THE CONTRACT MUST BE THE ONE PRODUCTION USES.
//
// `buildCodevalancheDesktopCodexCliAppServerArgs` existed and was pinned above, but
// the RUN path wrote `["app-server", "--stdio"]` inline while only the two
// discovery seams called the builder. A pinned function production does not
// call proves nothing, so these read the provider source and require the
// contract to be the single origin of the transport and the handshake.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(import.meta.dirname, "..")

const readSource = (relativePath: string) =>
  readFileSync(path.join(REPO_ROOT, relativePath), "utf8")

const APP_SERVER_CALL_SITES = [
  "lib/desktop/codevalancheDesktopCodexCliAppServer.ts",
] as const

test("every app-server call site takes its transport and handshake from this contract", () => {
  for (const relativePath of APP_SERVER_CALL_SITES) {
    const source = readSource(relativePath)
    assert.ok(
      source.includes("buildCodevalancheDesktopCodexCliAppServerInitializeParams()"),
      `${relativePath} must build initialize params from the contract, not a verbatim copy`,
    )
    // The literal client identity must exist in exactly one place: this module.
    assert.equal(
      source.includes('clientInfo: { name: "codevalanche"'),
      false,
      `${relativePath} still hardcodes clientInfo; the version silently goes stale on a release bump`,
    )
    assert.equal(
      source.includes('capabilities: { experimentalApi: true'),
      false,
      `${relativePath} still hardcodes capabilities`,
    )
    assert.equal(
      source.includes('"app-server", "--stdio"'),
      false,
      `${relativePath} still writes the app-server argv inline instead of calling the contract builder`,
    )
  }
})

test("Codex native execution is app-server JSON-RPC and never `codex exec`", () => {
  // The transport is the product decision this whole module exists to hold:
  // `codex exec` is a different, non-JSON-RPC surface with no approval frames.
  assert.deepEqual(buildCodevalancheDesktopCodexCliAppServerArgs(), ["app-server", "--stdio"])
  for (const relativePath of APP_SERVER_CALL_SITES) {
    const source = readSource(relativePath)
    assert.equal(
      /["'`]exec["'`]\s*,|\bcodex exec\b/.test(source),
      false,
      `${relativePath} must not reach for the \`codex exec\` surface`,
    )
  }
})

test("the client identity is read from package.json, so a version bump cannot strand it", () => {
  const declaredVersion = String(
    (JSON.parse(readSource("package.json")) as { version?: unknown }).version,
  )
  assert.equal(CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLIENT_INFO.version, declaredVersion)
  assert.deepEqual(CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLIENT_INFO, {
    name: "codevalanche",
    title: "Codevalanche",
    version: declaredVersion,
  })
  assert.deepEqual(buildCodevalancheDesktopCodexCliAppServerInitializeParams(), {
    clientInfo: CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLIENT_INFO,
    capabilities: CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CAPABILITIES,
  })
  assert.deepEqual({ ...CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CAPABILITIES }, {
    experimentalApi: true,
    requestAttestation: false,
  })
})

test("the app-server CLI version has ONE source: the binary pin that is actually enforced", () => {
  // Two names are allowed; two literals are not. The SHA-256 pin is the
  // enforcement, and this version string is only its label — a second literal
  // here could drift from the hash and make the pin a lie.
  assert.equal(
    CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLI_VERSION,
    CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION,
  )
  assert.match(CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLI_VERSION, /^\d+\.\d+\.\d+$/)
  assert.equal(
    readSource("lib/desktop/codevalancheDesktopCodexCliAppServerContract.ts")
      .includes(`"${CODEVALANCHE_DESKTOP_CODEX_CLI_APP_SERVER_CLI_VERSION}"`),
    false,
    "the contract must re-export the pin, never restate its value",
  )
})

// ---------------------------------------------------------------------------
// The model/list page reader — the function that decides which models exist.
//
// Brought here from the dark `codevalanche-desktop-codex-model-discovery.test.mts`,
// whose scripted-child harness makes the file unrunnable in a lane. These are
// its PURE cases, which need no harness, restated against the contract as it
// actually is today (the dark file predates reasoning-effort support). The run
// path calls this at `codexCliExternalAgentProvider.ts` inside
// `resolveExactNativeModelCapability`, which gates the whole turn.
// ---------------------------------------------------------------------------

test("the model/list page reader accepts every documented shape and stays tolerant", () => {
  assert.equal(CODEVALANCHE_DESKTOP_CODEX_MODEL_LIST_MAX_PAGES, 10)

  assert.deepEqual(
    readCodevalancheDesktopCodexModelListPage({
      models: [{ id: "gpt-5.4", displayName: "GPT-5.4", unknownField: true }],
      anotherUnknownField: 1,
    }),
    {
      entries: [{
        id: "gpt-5.4",
        displayName: "GPT-5.4",
        supportedReasoningEfforts: [],
        defaultReasoningEffort: null,
      }],
      droppedEntryCount: 0,
      nextCursor: null,
    },
  )

  // A bare array and a `data`-keyed object are the same catalog.
  assert.deepEqual(
    readCodevalancheDesktopCodexModelListPage([{ id: "gpt-5.5" }]).entries.map((e) => e.id),
    ["gpt-5.5"],
  )
  assert.deepEqual(
    readCodevalancheDesktopCodexModelListPage({ data: [{ id: "gpt-5.5" }] }).entries.map((e) => e.id),
    ["gpt-5.5"],
  )

  // snake_case and camelCase carry the same meaning.
  assert.deepEqual(
    readCodevalancheDesktopCodexModelListPage({
      models: [{
        id: "gpt-5.6",
        display_name: "GPT-5.6",
        supported_reasoning_efforts: ["low", { reasoningEffort: "high" }, "", 7],
        default_reasoning_effort: "high",
        native_fast_mode: {
          parameter_name: "service_tier",
          parameter_value: "priority",
          supported_efforts_when_enabled: ["low", "medium"],
          default_effort_when_enabled: "low",
        },
      }],
    }).entries,
    [{
      id: "gpt-5.6",
      displayName: "GPT-5.6",
      supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high",
      nativeFastMode: {
        parameterName: "service_tier",
        parameterValue: "priority",
        supportedEffortsWhenEnabled: ["low", "medium"],
        defaultEffortWhenEnabled: "low",
      },
    }],
  )

  // Malformed entries are DROPPED AND COUNTED, never invented.
  const dropped = readCodevalancheDesktopCodexModelListPage({
    models: [
      { id: "kept" }, {}, "junk", { id: 42 }, { id: "" }, { id: " padded " },
      { id: "blank-name", displayName: "   " },
    ],
  })
  assert.deepEqual(dropped.entries.map((entry) => entry.id), ["kept", "blank-name"])
  assert.equal(dropped.droppedEntryCount, 5)

  for (const [input, expected] of [
    [{ models: [], nextCursor: "cursor-1" }, "cursor-1"],
    [{ models: [], next_cursor: "cursor-2" }, "cursor-2"],
    [{ models: [], nextCursor: null }, null],
    [[{ id: "a" }], null],
  ] as const) {
    assert.equal(readCodevalancheDesktopCodexModelListPage(input).nextCursor, expected)
  }
})

test("the model/list page reader refuses every malformed and future root shape", () => {
  for (const invalid of [
    "nonsense", 42, null, undefined, true,
    { models: "not-an-array" },
    { data: "not-an-array" },
    { models: [], nextCursor: 42 },
    { models: [], nextCursor: "" },
    { models: [], next_cursor: {} },
    {},
  ]) {
    assert.throws(
      () => readCodevalancheDesktopCodexModelListPage(invalid),
      (error: unknown) => error instanceof CodevalancheDesktopCodexCliAppServerContractError
        && error.code === "invalid_protocol",
      `${JSON.stringify(invalid) ?? "undefined"} must be refused, not read as an empty catalog`,
    )
  }
})

test("the permissionProfile/list reader preserves opaque ids, allowed=false, and pagination", () => {
  assert.deepEqual(readCodevalancheDesktopCodexPermissionProfileListPage({
    data: [
      { id: ":read-only", description: "Ask before protected actions.", allowed: true },
      { id: "team-custom", description: null, allowed: false },
    ],
    nextCursor: "page-2",
  }), {
    entries: [
      { id: ":read-only", description: "Ask before protected actions.", allowed: true },
      { id: "team-custom", description: null, allowed: false },
    ],
    droppedEntryCount: 0,
    nextCursor: "page-2",
  })
})

test("the permissionProfile/list reader drops malformed entries and refuses malformed roots", () => {
  assert.deepEqual(readCodevalancheDesktopCodexPermissionProfileListPage({
    data: [
      { id: ":workspace", description: "Workspace", allowed: true },
      { id: " padded ", description: null, allowed: true },
      { id: ":full", description: 7, allowed: true },
      { id: ":disabled", description: null, allowed: "false" },
    ],
    nextCursor: null,
  }), {
    entries: [{ id: ":workspace", description: "Workspace", allowed: true }],
    droppedEntryCount: 3,
    nextCursor: null,
  })
  for (const invalid of [null, {}, { data: "wrong" }, { data: [], nextCursor: 7 }]) {
    assert.throws(
      () => readCodevalancheDesktopCodexPermissionProfileListPage(invalid),
      (error: unknown) => error instanceof CodevalancheDesktopCodexCliAppServerContractError
        && error.code === "invalid_protocol",
    )
  }
})

test("permission discovery awaits the native reply before disposing its app-server", () => {
  const source = readFileSync(
    path.join(process.cwd(), "lib/desktop/codevalancheDesktopCodexCliAppServer.ts"),
    "utf8",
  )
  assert.match(
    source,
    /return await requestPermissionProfileInventory\(/u,
    "finally must not dispose the session while permissionProfile/list is pending",
  )
})

/**
 * RECORDED FROM THE BUNDLED 0.154.0 BINARY, 2026-09-11.
 *
 * Not hand-written and not paraphrased: `bin/codex.exe` from
 * `@openai/codex-win32-x64@0.154.0` was started as `app-server --stdio` with a
 * throwaway `CODEX_HOME` and NO account (no ChatGPT login, no API key), and
 * these are its verbatim replies. Two model rows are kept out of the six — the
 * one that advertises a speed tier and the one that advertises none — because
 * those are the two branches the fast-mode reader has.
 *
 * WHY IT IS PINNED. The version bump re-verified the wire contract; without the
 * bytes it re-verified against, the next reader change could quietly stop
 * understanding the release that is actually shipped, and the only evidence
 * would be a sentence in a commit message.
 */
const CODEX_0_154_0_RECORDED_INITIALIZE = {
  userAgent: "codevalanche/0.154.0 (Windows 10.0.26200; x86_64) unknown (codevalanche; 0.0.0-probe)",
  codexHome: "C:\\Users\\dev\\AppData\\Local\\Temp\\codex-probe-v0154-E2mayd",
  platformFamily: "windows",
  platformOs: "windows",
} as const

const CODEX_0_154_0_RECORDED_ACCOUNT_READ = { account: null, requiresOpenaiAuth: true } as const

const CODEX_0_154_0_RECORDED_MODEL_LIST = {
  data: [
    {
      id: "gpt-6-astra",
      model: "gpt-6-astra",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: "GPT-6-Astra",
      description: "Our most capable model for complex, demanding work.",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      multiAgentVersion: "v2",
      additionalSpeedTiers: ["fast"],
      serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }],
      defaultServiceTier: null,
      isDefault: true,
    },
    {
      id: "gpt-5.2",
      model: "gpt-5.2",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: "GPT-5.2",
      description: "Optimized for professional work and long-running agents.",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Balances speed with some reasoning; useful for straightforward queries and short explanations" },
        { reasoningEffort: "medium", description: "Provides a solid balance of reasoning depth and latency for general-purpose tasks" },
        { reasoningEffort: "high", description: "Maximizes reasoning depth for complex or ambiguous problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning for complex problems" },
      ],
      defaultReasoningEffort: "medium",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      multiAgentVersion: null,
      additionalSpeedTiers: [],
      serviceTiers: [],
      defaultServiceTier: null,
      isDefault: false,
    },
  ],
  nextCursor: null,
} as const

const CODEX_0_154_0_RECORDED_PERMISSION_PROFILE_LIST = {
  data: [
    { id: ":read-only", description: null, allowed: true },
    { id: ":workspace", description: null, allowed: true },
    { id: ":danger-full-access", description: null, allowed: true },
  ],
  nextCursor: null,
} as const

test("the shipped 0.154.0 app-server is read by this contract exactly as 0.153.4 was", () => {
  // The handshake the provider actually asserts on: a `userAgent` string. It
  // still carries the CLI's own version. While 0.154.0 was the pinned build this
  // line compared the recording with CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION;
  // that pin assertion lives on the recording of the currently pinned build
  // below, and this one keeps proving the 0.154.0 recording names its own release.
  assert.equal(typeof CODEX_0_154_0_RECORDED_INITIALIZE.userAgent, "string")
  assert.match(CODEX_0_154_0_RECORDED_INITIALIZE.userAgent, /\/0\.154\.0 /u)

  // No account and no key: "not signed in", never an authenticated guess.
  assert.deepEqual(
    readCodevalancheDesktopCodexCliAccountState(CODEX_0_154_0_RECORDED_ACCOUNT_READ),
    { authenticated: false, authMode: null },
  )

  // The service-tier fast-mode relationship the reader depends on is still the
  // shape 0.152.1 introduced: `additionalSpeedTiers: ["fast"]` matched by a
  // `serviceTiers` row NAMED "Fast" whose `id` is the per-turn tier value in the captured TurnStartParams wire contract.
  const models = readCodevalancheDesktopCodexModelListPage(CODEX_0_154_0_RECORDED_MODEL_LIST)
  assert.equal(models.droppedEntryCount, 0)
  assert.equal(models.nextCursor, null)
  assert.deepEqual(models.entries, [
    {
      id: "gpt-6-astra",
      displayName: "GPT-6-Astra",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      nativeFastMode: {
        parameterName: CODEX_TURN_FAST_PARAMETER.name,
        parameterValue: "priority",
        description: "2x speed, increased usage",
        tiers: [{ value: "priority", name: "Fast", description: "2x speed, increased usage" }],
      },
    },
    // A model with empty tiers advertises NO fast mode — the absence has to
    // survive, or the composer would offer a tier the CLI never declared.
    {
      id: "gpt-5.2",
      displayName: "GPT-5.2",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "medium",
    },
  ])

  assert.deepEqual(
    readCodevalancheDesktopCodexPermissionProfileListPage(CODEX_0_154_0_RECORDED_PERMISSION_PROFILE_LIST),
    {
      entries: [
        { id: ":read-only", description: null, allowed: true },
        { id: ":workspace", description: null, allowed: true },
        { id: ":danger-full-access", description: null, allowed: true },
      ],
      droppedEntryCount: 0,
      nextCursor: null,
    },
  )
})

/**
 * RECORDED FROM THE BUNDLED 0.155.1 BINARY, 2026-09-22 (lane L2-F).
 *
 * `bin/codex.exe` from `@openai/codex-win32-x64@0.155.1` (npm integrity
 * sha512-MO+cCZrg…, verified before use) was started as `app-server --stdio`
 * through `CodevalancheDesktopCodexCliAppServerSession` with a throwaway
 * `CODEX_HOME` and NO account. `initialize`, `account/read` and
 * `permissionProfile/list` are verbatim from an EMPTY home (the only edit: the
 * throwaway home path is a placeholder). The two `model/list` rows are verbatim
 * from a home whose only configuration was the loopback provider entry; the id
 * list is the same from the empty home.
 *
 * WHAT MOVED against 0.154.0, measured on both binaries the same night: the
 * unauthenticated catalogue lost `gpt-5.2` (six ids -> five); every remaining
 * row is byte-identical. `gpt-5.2` was never in the static snapshot
 * (`CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES`), so nothing the product
 * offers disappeared. The two rows kept here are the fast-mode branches that
 * still exist: one advertised tier, and a model that lists TWO service tiers
 * (`priority` "Fast" and `ultrafast` "Ultrafast") while the
 * deprecated `additionalSpeedTiers` names only `fast`. Codex's own picker
 * reads `serviceTiers`, so both are offered.
 */
const CODEX_0_155_1_RECORDED_INITIALIZE = {
  userAgent: "codevalanche/0.155.1 (Windows 10.0.26200; x86_64) unknown (codevalanche; 0.2.0)",
  codexHome: "<throwaway CODEX_HOME>",
  platformFamily: "windows",
  platformOs: "windows",
} as const

const CODEX_0_155_1_RECORDED_ACCOUNT_READ = { account: null, requiresOpenaiAuth: true } as const

const CODEX_0_155_1_RECORDED_MODEL_IDS = ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"] as const

const CODEX_0_155_1_RECORDED_MODEL_LIST = {
  data: [
    {
      id: "gpt-6-astra",
      model: "gpt-6-astra",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: "GPT-6-Astra",
      description: "Our most capable model for complex, demanding work.",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      multiAgentVersion: "v2",
      additionalSpeedTiers: ["fast"],
      serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }],
      defaultServiceTier: null,
      isDefault: true,
    },
    {
      id: "gpt-5.6-sol",
      model: "gpt-5.6-sol",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: "GPT-5.6-Sol",
      description: "Latest frontier agentic coding model.",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      multiAgentVersion: "v2",
      additionalSpeedTiers: ["fast"],
      serviceTiers: [
        { id: "priority", name: "Fast", description: "1.5x speed, increased usage" },
        { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." },
      ],
      defaultServiceTier: null,
      isDefault: false,
    },
  ],
  nextCursor: null,
} as const

const CODEX_0_155_1_RECORDED_PERMISSION_PROFILE_LIST = {
  data: [
    { id: ":read-only", description: null, allowed: true },
    { id: ":workspace", description: null, allowed: true },
    { id: ":danger-full-access", description: null, allowed: true },
  ],
  nextCursor: null,
} as const

test("the shipped 0.155.1 app-server is read by this contract exactly as 0.154.0 was", () => {
  // While 0.155.1 was the pinned build this line compared the recording with
  // CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION; that pin check now lives on the
  // 0.156.0 recording below, and this one keeps proving the 0.155.1 recording
  // names its own release.
  assert.equal(typeof CODEX_0_155_1_RECORDED_INITIALIZE.userAgent, "string")
  assert.match(CODEX_0_155_1_RECORDED_INITIALIZE.userAgent, /\/0\.155\.1 /u)

  assert.deepEqual(
    readCodevalancheDesktopCodexCliAccountState(CODEX_0_155_1_RECORDED_ACCOUNT_READ),
    { authenticated: false, authMode: null },
  )

  const models = readCodevalancheDesktopCodexModelListPage(CODEX_0_155_1_RECORDED_MODEL_LIST)
  assert.equal(models.droppedEntryCount, 0)
  assert.equal(models.nextCursor, null)
  assert.deepEqual(models.entries, [
    {
      id: "gpt-6-astra",
      displayName: "GPT-6-Astra",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      nativeFastMode: {
        parameterName: CODEX_TURN_FAST_PARAMETER.name,
        parameterValue: "priority",
        description: "2x speed, increased usage",
        tiers: [{ value: "priority", name: "Fast", description: "2x speed, increased usage" }],
      },
    },
    // Two service tiers: "Fast" stays the primary speed and both declared
    // speeds are offered, as in Codex.
    {
      id: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      nativeFastMode: {
        parameterName: CODEX_TURN_FAST_PARAMETER.name,
        parameterValue: "priority",
        description: "1.5x speed, increased usage",
        tiers: [{ value: "priority", name: "Fast", description: "1.5x speed, increased usage" }, { value: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." }],
      },
    },
  ])

  // Every id the shipped CLI advertises without an account is still a row of
  // the static snapshot; the one 0.155.1 dropped (`gpt-5.2`) never was.
  const snapshot = new Set(CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES.map((row) => row.model))
  for (const id of CODEX_0_155_1_RECORDED_MODEL_IDS) assert.ok(snapshot.has(id), `${id} is missing from the static snapshot`)
  assert.equal(snapshot.has("gpt-5.2"), false)

  assert.deepEqual(
    readCodevalancheDesktopCodexPermissionProfileListPage(CODEX_0_155_1_RECORDED_PERMISSION_PROFILE_LIST),
    {
      entries: [
        { id: ":read-only", description: null, allowed: true },
        { id: ":workspace", description: null, allowed: true },
        { id: ":danger-full-access", description: null, allowed: true },
      ],
      droppedEntryCount: 0,
      nextCursor: null,
    },
  )
})

/**
 * RECORDED FROM THE BUNDLED 0.156.0 BINARY, 2026-09-23 (lane L2-F, round 2).
 *
 * `bin/codex.exe` from `@openai/codex-win32-x64@0.156.0` (npm integrity
 * sha512-9y+shxtH…, verified before use), started as `app-server --stdio`
 * through `CodevalancheDesktopCodexCliAppServerSession` with a throwaway
 * `CODEX_HOME` and NO account. Same capture method as 0.155.1 above:
 * `initialize`, `account/read` and `permissionProfile/list` verbatim from an
 * EMPTY home (home path replaced by a placeholder); the two `model/list` rows
 * verbatim from a home whose only configuration was the loopback provider.
 *
 * WHAT MOVED against 0.155.1, measured on both binaries the same night: the
 * schema is additive for everything the adapter reads. `account/read` gained
 * `workspaceRouting` (null without an account); every `model/list` row gained
 * `availableAccessPrograms` (null) and `supportsPersonality` is now always
 * false (deprecated upstream). The id list is unchanged (five ids).
 */
const CODEX_0_156_0_RECORDED_INITIALIZE = {
  userAgent: "codevalanche/0.156.0 (Windows 10.0.26200; x86_64) unknown (codevalanche; 0.2.0)",
  codexHome: "<throwaway CODEX_HOME>",
  platformFamily: "windows",
  platformOs: "windows",
} as const

const CODEX_0_156_0_RECORDED_ACCOUNT_READ = { account: null, requiresOpenaiAuth: true, workspaceRouting: null } as const

const CODEX_0_156_0_RECORDED_MODEL_IDS = ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"] as const

const CODEX_0_156_0_RECORDED_MODEL_LIST = {
  data: [
    {
      id: "gpt-6-astra",
      model: "gpt-6-astra",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: "GPT-6-Astra",
      description: "Our most capable model for complex, demanding work.",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      multiAgentVersion: "v2",
      additionalSpeedTiers: ["fast"],
      serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }],
      defaultServiceTier: null,
      availableAccessPrograms: null,
      isDefault: true,
    },
    {
      id: "gpt-5.6-sol",
      model: "gpt-5.6-sol",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: "GPT-5.6-Sol",
      description: "Latest frontier agentic coding model.",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      multiAgentVersion: "v2",
      additionalSpeedTiers: ["fast"],
      serviceTiers: [
        { id: "priority", name: "Fast", description: "1.5x speed, increased usage" },
        { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." },
      ],
      defaultServiceTier: null,
      availableAccessPrograms: null,
      isDefault: false,
    },
  ],
  nextCursor: null,
} as const

const CODEX_0_156_0_RECORDED_PERMISSION_PROFILE_LIST = {
  data: [
    { id: ":read-only", description: null, allowed: true },
    { id: ":workspace", description: null, allowed: true },
    { id: ":danger-full-access", description: null, allowed: true },
  ],
  nextCursor: null,
} as const

test("the shipped 0.156.0 app-server is read by this contract exactly as 0.155.1 was", () => {
  // While 0.156.0 was the pinned build this line compared the recording with
  // CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION; that pin check now lives on the
  // 0.156.1 recording below, and this one keeps proving the 0.156.0 recording
  // names its own release.
  assert.equal(typeof CODEX_0_156_0_RECORDED_INITIALIZE.userAgent, "string")
  assert.match(CODEX_0_156_0_RECORDED_INITIALIZE.userAgent, /\/0\.156\.0 /u)

  // A new optional field beside `account` changes nothing the reader decides.
  assert.deepEqual(
    readCodevalancheDesktopCodexCliAccountState(CODEX_0_156_0_RECORDED_ACCOUNT_READ),
    { authenticated: false, authMode: null },
  )

  const models = readCodevalancheDesktopCodexModelListPage(CODEX_0_156_0_RECORDED_MODEL_LIST)
  assert.equal(models.droppedEntryCount, 0)
  assert.equal(models.nextCursor, null)
  assert.deepEqual(models.entries, [
    {
      id: "gpt-6-astra",
      displayName: "GPT-6-Astra",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      nativeFastMode: {
        parameterName: CODEX_TURN_FAST_PARAMETER.name,
        parameterValue: "priority",
        description: "2x speed, increased usage",
        tiers: [{ value: "priority", name: "Fast", description: "2x speed, increased usage" }],
      },
    },
    // Still two service tiers: both are offered.
    {
      id: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      nativeFastMode: {
        parameterName: CODEX_TURN_FAST_PARAMETER.name,
        parameterValue: "priority",
        description: "1.5x speed, increased usage",
        tiers: [{ value: "priority", name: "Fast", description: "1.5x speed, increased usage" }, { value: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." }],
      },
    },
  ])

  const snapshot = new Set(CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES.map((row) => row.model))
  for (const id of CODEX_0_156_0_RECORDED_MODEL_IDS) assert.ok(snapshot.has(id), `${id} is missing from the static snapshot`)

  assert.deepEqual(
    readCodevalancheDesktopCodexPermissionProfileListPage(CODEX_0_156_0_RECORDED_PERMISSION_PROFILE_LIST),
    {
      entries: [
        { id: ":read-only", description: null, allowed: true },
        { id: ":workspace", description: null, allowed: true },
        { id: ":danger-full-access", description: null, allowed: true },
      ],
      droppedEntryCount: 0,
      nextCursor: null,
    },
  )
})

/**
 * RECORDED FROM THE BUNDLED 0.156.1 BINARY, 2026-09-24 (lane CX).
 *
 * `bin/codex.exe` from `@openai/codex-win32-x64@0.156.1` (npm integrity
 * sha512-MJyLxbBs…, verified against the downloaded bytes before use), started
 * as `app-server --stdio` through `CodevalancheDesktopCodexCliAppServerSession`
 * with a throwaway `CODEX_HOME` and NO account. Same capture method as 0.156.0
 * above: `initialize`, `account/read` and `permissionProfile/list` verbatim
 * from an EMPTY home (home path replaced by a placeholder); the `model/list`
 * rows verbatim from a home whose only configuration was the loopback provider.
 *
 * WHAT MOVED against 0.156.0, measured on both binaries the same night: the
 * generated app-server schema is byte-identical (stable 310 files, experimental
 * 436). The unauthenticated catalogue is additive: `gpt-6-sol` and
 * `gpt-6-luna` join the five ids (seven), with efforts equal to the static
 * snapshot rows. New VALUES in existing fields the reader never reads:
 * `defaultServiceTier: "priority"` on GPT-6 Sol/Luna, `upgrade`/`upgradeInfo`
 * on GPT-5.6 Sol/Terra pointing to `gpt-6-sol`, reworded descriptions. The
 * "Ultrafast" tier moved to GPT-5.6 Sol, whose row is kept here so
 * the reader is seen ignoring it.
 */
const CODEX_0_156_1_RECORDED_INITIALIZE = {
  userAgent: "codevalanche/0.156.1 (Windows 10.0.26200; x86_64) unknown (codevalanche; 0.2.0)",
  codexHome: "<throwaway CODEX_HOME>",
  platformFamily: "windows",
  platformOs: "windows",
} as const

const CODEX_0_156_1_RECORDED_ACCOUNT_READ = { account: null, requiresOpenaiAuth: true, workspaceRouting: null } as const

const CODEX_0_156_1_RECORDED_MODEL_IDS = [
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
] as const

const CODEX_0_156_1_EFFORTS = [
  { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
  { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
  { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
  { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
  { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
  { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
] as const

const CODEX_0_156_1_RECORDED_MODEL_LIST = {
  data: [
    {
      id: "gpt-6-astra",
      model: "gpt-6-astra",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: "GPT-6-Astra",
      description: "Frontier intelligence for the most demanding work.",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: CODEX_0_156_1_EFFORTS,
      defaultReasoningEffort: "low",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      multiAgentVersion: "v2",
      additionalSpeedTiers: ["fast"],
      serviceTiers: [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }],
      defaultServiceTier: null,
      availableAccessPrograms: null,
      isDefault: true,
    },
    {
      id: "gpt-6-sol",
      model: "gpt-6-sol",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: "GPT-6-Sol",
      description: "Workhorse model for coding and everyday work.",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: CODEX_0_156_1_EFFORTS,
      defaultReasoningEffort: "medium",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      multiAgentVersion: "v2",
      additionalSpeedTiers: ["fast"],
      serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
      defaultServiceTier: "priority",
      availableAccessPrograms: null,
      isDefault: false,
    },
    {
      id: "gpt-5.6-sol",
      model: "gpt-5.6-sol",
      upgrade: "gpt-6-sol",
      upgradeInfo: {
        model: "gpt-6-sol",
        upgradeCopy: null,
        modelLink: null,
        migrationMarkdown: "Meet GPT-6 Sol\n\nOur latest Sol is more intelligent and more efficient so your usage limits go further. This model is a great daily driver for complex tasks, especially coding.\n",
        retirementAt: null,
      },
      availabilityNux: null,
      displayName: "GPT-5.6-Sol",
      description: "Older coding model for complex work.",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: CODEX_0_156_1_EFFORTS,
      defaultReasoningEffort: "low",
      inputModalities: ["text", "image"],
      supportsPersonality: false,
      multiAgentVersion: "v2",
      additionalSpeedTiers: ["fast"],
      serviceTiers: [
        { id: "priority", name: "Fast", description: "1.5x speed, increased usage" },
        { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." },
      ],
      defaultServiceTier: null,
      availableAccessPrograms: null,
      isDefault: false,
    },
  ],
  nextCursor: null,
} as const

const CODEX_0_156_1_RECORDED_PERMISSION_PROFILE_LIST = {
  data: [
    { id: ":read-only", description: null, allowed: true },
    { id: ":workspace", description: null, allowed: true },
    { id: ":danger-full-access", description: null, allowed: true },
  ],
  nextCursor: null,
} as const

test("the shipped 0.156.1 app-server is read by this contract exactly as 0.156.0 was", () => {
  // While 0.156.1 was the pinned build this line compared the recording with
  // CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION; that pin check now lives on the
  // 0.179.0 recording below, and this one keeps proving the 0.156.1 recording
  // names its own release.
  assert.match(CODEX_0_156_1_RECORDED_INITIALIZE.userAgent, /\/0\.156\.1 /u)

  assert.deepEqual(
    readCodevalancheDesktopCodexCliAccountState(CODEX_0_156_1_RECORDED_ACCOUNT_READ),
    { authenticated: false, authMode: null },
  )

  const models = readCodevalancheDesktopCodexModelListPage(CODEX_0_156_1_RECORDED_MODEL_LIST)
  assert.equal(models.droppedEntryCount, 0)
  assert.equal(models.nextCursor, null)
  assert.deepEqual(models.entries, [
    {
      id: "gpt-6-astra",
      displayName: "GPT-6-Astra",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      nativeFastMode: {
        parameterName: CODEX_TURN_FAST_PARAMETER.name,
        parameterValue: "priority",
        description: "2x speed, increased usage",
        tiers: [{ value: "priority", name: "Fast", description: "2x speed, increased usage" }],
      },
    },
    // `defaultServiceTier` is new VALUE in an old field, and the reader does
    // not read it: Fast stays an explicit choice, never implied by the row.
    {
      id: "gpt-6-sol",
      displayName: "GPT-6-Sol",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "medium",
      nativeFastMode: {
        parameterName: CODEX_TURN_FAST_PARAMETER.name,
        parameterValue: "priority",
        description: "1.5x speed",
        tiers: [{ value: "priority", name: "Fast", description: "1.5x speed" }],
      },
    },
    // Two service tiers, both offered, and the
    // upgrade pointer changes nothing the reader decides.
    {
      id: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultReasoningEffort: "low",
      nativeFastMode: {
        parameterName: CODEX_TURN_FAST_PARAMETER.name,
        parameterValue: "priority",
        description: "1.5x speed, increased usage",
        tiers: [{ value: "priority", name: "Fast", description: "1.5x speed, increased usage" }, { value: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." }],
      },
    },
  ])

  // Every id the shipped CLI advertises without an account is a row of the
  // static snapshot, including the two GPT-6 ids 0.156.1 now lists itself.
  const snapshot = new Set(CODEVALANCHE_DESKTOP_CODEX_MODEL_CAPABILITIES.map((row) => row.model))
  for (const id of CODEX_0_156_1_RECORDED_MODEL_IDS) assert.ok(snapshot.has(id), `${id} is missing from the static snapshot`)

  assert.deepEqual(
    readCodevalancheDesktopCodexPermissionProfileListPage(CODEX_0_156_1_RECORDED_PERMISSION_PROFILE_LIST),
    {
      entries: [
        { id: ":read-only", description: null, allowed: true },
        { id: ":workspace", description: null, allowed: true },
        { id: ":danger-full-access", description: null, allowed: true },
      ],
      droppedEntryCount: 0,
      nextCursor: null,
    },
  )
})

/**
 * RECORDED FROM THE BUNDLED 0.179.0 BINARY, 2026-12-23: `bin/codex.exe` from
 * the public `@openai/codex@0.179.0-win32-x64` package, started as
 * `app-server --stdio` with an empty throwaway `CODEX_HOME` and NO account.
 *
 * WHAT MOVED against 0.156.1: `account/read` gained `userId`, GPT-6.3 Astra
 * advertises an audio input and a seventh effort (`persistent`), and five newer
 * model ids lead the unauthenticated catalogue.
 */
const CODEX_0_179_0_RECORDED_INITIALIZE = {
  "userAgent": "codevalanche/0.179.0 (Windows 10.0.26300; x86_64) unknown (codevalanche; 0.2.0)",
  "codexHome": "<throwaway CODEX_HOME>",
  "platformFamily": "windows",
  "platformOs": "windows"
} as const

const CODEX_0_179_0_RECORDED_ACCOUNT_READ = {"account":null,"userId":null,"requiresOpenaiAuth":true,"workspaceRouting":null} as const

const CODEX_0_179_0_RECORDED_MODEL_LIST = {
  "data": [
    {
      "id": "gpt-6.3-astra",
      "model": "gpt-6.3-astra",
      "upgrade": null,
      "upgradeInfo": null,
      "availabilityNux": null,
      "displayName": "GPT-6.3-Astra",
      "description": "Our most capable and intuitive model.",
      "modelSpecialty": null,
      "hidden": false,
      "supportedReasoningEfforts": [
        {
          "reasoningEffort": "low",
          "description": "Fast responses with lighter reasoning"
        },
        {
          "reasoningEffort": "medium",
          "description": "Balances speed and reasoning depth for everyday tasks"
        },
        {
          "reasoningEffort": "high",
          "description": "Greater reasoning depth for complex problems"
        },
        {
          "reasoningEffort": "xhigh",
          "description": "Extra high reasoning depth for complex problems"
        },
        {
          "reasoningEffort": "max",
          "description": "Maximum reasoning depth for the hardest problems"
        },
        {
          "reasoningEffort": "ultra",
          "description": "Maximum reasoning with automatic task delegation"
        },
        {
          "reasoningEffort": "persistent",
          "description": "Keep working on long-running tasks"
        }
      ],
      "defaultReasoningEffort": "low",
      "inputModalities": [
        "text",
        "image",
        "audio"
      ],
      "supportsPersonality": false,
      "multiAgentVersion": "v2",
      "additionalSpeedTiers": [
        "fast"
      ],
      "serviceTiers": [
        {
          "id": "priority",
          "name": "Fast",
          "description": "2x speed, increased usage"
        }
      ],
      "defaultServiceTier": null,
      "availableAccessPrograms": null,
      "isDefault": true
    },
    {
      "id": "gpt-5.5",
      "model": "gpt-5.5",
      "upgrade": "gpt-6-sol",
      "upgradeInfo": {
        "model": "gpt-6-sol",
        "upgradeCopy": null,
        "modelLink": null,
        "migrationMarkdown": "Meet GPT-6 Sol\n\nOur latest Sol is more intelligent and more efficient so your usage limits go further. This model is a great daily driver for complex tasks, especially coding.\n",
        "retirementAt": null
      },
      "availabilityNux": null,
      "displayName": "GPT-5.5",
      "description": "Legacy coding model.",
      "modelSpecialty": null,
      "hidden": false,
      "supportedReasoningEfforts": [
        {
          "reasoningEffort": "low",
          "description": "Fast responses with lighter reasoning"
        },
        {
          "reasoningEffort": "medium",
          "description": "Balances speed and reasoning depth for everyday tasks"
        },
        {
          "reasoningEffort": "high",
          "description": "Greater reasoning depth for complex problems"
        },
        {
          "reasoningEffort": "xhigh",
          "description": "Extra high reasoning depth for complex problems"
        }
      ],
      "defaultReasoningEffort": "medium",
      "inputModalities": [
        "text",
        "image"
      ],
      "supportsPersonality": false,
      "multiAgentVersion": null,
      "additionalSpeedTiers": [
        "fast"
      ],
      "serviceTiers": [
        {
          "id": "priority",
          "name": "Fast",
          "description": "1.5x speed, increased usage"
        }
      ],
      "defaultServiceTier": null,
      "availableAccessPrograms": null,
      "isDefault": false
    }
  ],
  "nextCursor": null
} as const

const CODEX_0_179_0_RECORDED_PERMISSION_PROFILE_LIST = {
  "data": [
    {
      "id": ":read-only",
      "description": null,
      "allowed": true
    },
    {
      "id": ":workspace",
      "description": null,
      "allowed": true
    },
    {
      "id": ":danger-full-access",
      "description": null,
      "allowed": true
    }
  ],
  "nextCursor": null
} as const

test("the shipped 0.179.0 app-server is read by this contract exactly as 0.156.1 was", () => {
  // The pinned build's own handshake must carry the pinned version, or the
  // recording is not of the shipped CLI.
  assert.match(
    CODEX_0_179_0_RECORDED_INITIALIZE.userAgent,
    new RegExp(`/${CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION.replaceAll(".", "\\.")} `, "u"),
  )
  assert.deepEqual(
    readCodevalancheDesktopCodexCliAccountState(CODEX_0_179_0_RECORDED_ACCOUNT_READ),
    { authenticated: false, authMode: null },
  )

  const models = readCodevalancheDesktopCodexModelListPage(CODEX_0_179_0_RECORDED_MODEL_LIST)
  assert.equal(models.droppedEntryCount, 0)
  assert.equal(models.nextCursor, null)
  assert.deepEqual(models.entries.map((entry) => [entry.id, entry.supportedReasoningEfforts, entry.defaultReasoningEffort]), [
    ["gpt-6.3-astra", ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"], "low"],
    ["gpt-5.5", ["low", "medium", "high", "xhigh"], "medium"],
  ])
  assert.equal(models.entries[0]?.nativeFastMode?.parameterValue, "priority")

  assert.deepEqual(
    readCodevalancheDesktopCodexPermissionProfileListPage(CODEX_0_179_0_RECORDED_PERMISSION_PROFILE_LIST),
    { entries: CODEX_0_179_0_RECORDED_PERMISSION_PROFILE_LIST.data, droppedEntryCount: 0, nextCursor: null },
  )
})
