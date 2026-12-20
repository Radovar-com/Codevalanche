import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_HARNESS_EXECUTABILITY_REASONS,
  buildCodevalancheHarnessAvailability,
  isCodevalancheHarnessExecutable,
  listExecutableCodevalancheHarnesses,
  type CodevalancheHarnessAvailability,
} from "../../lib/ai/codevalancheHarnessExecutability.ts"
import {
  resolveCodevalancheDesktopHarnessExecutability,
} from "../../lib/desktop/codevalancheDesktopHarnessExecutabilityAuthority.ts"
import {
  resolveCodevalancheDesktopDeepseekHarnessEntry,
} from "../../lib/desktop/deepseekHarnessExternalAgentProvider.ts"
import {
  applyCodevalancheStudioModelHarnessSelections,
  listCodevalancheStudioModelHarnessChoices,
  resolveCodevalancheStudioModelBindingSelection,
} from "../../app/studio/_components/codevalancheStudioModelPickerCatalog.ts"

// ---------------------------------------------------------------------------
// LOCAL AI IS OFFERED ONLY WHEN IT CAN ACTUALLY EXECUTE.
//
// The previous change gave `listSelectableCodevalancheHarnessesForDriver` an
// `isHarnessExecutable` seam and pinned that the seam works. That proved a
// helper CAN accept a probe; it proved nothing about the product, because the
// real picker never passed one. The picker is a CLIENT component and must never
// touch the filesystem, so the answer has to be computed by the host and
// travel to the renderer as data — the same shape the account `connections`
// projection already uses.
//
// These tests pin the whole path: the host authority, the path-free projection,
// the pure reader, all three picker call sites, and the source of the real
// components — so a call site that forgets the authority fails here.
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), "utf8")

/** A qualification row shaped like the runtime inventory publishes it. */
const cli = (
  cliId: "claude" | "codex" | "zcode" | "gemini",
  state: "missing" | "installed" | "unsupported" | "auth_required" | "ready" | "error",
  overrides: {
    readonly executablePath?: string | null
    readonly compatibility?: { readonly kind: string } | null
  } = {},
) => ({
  cliId,
  state,
  executablePath: overrides.executablePath === undefined
    ? (state === "missing" ? null : `/usr/local/bin/${cliId}`)
    : overrides.executablePath,
  compatibility: overrides.compatibility === undefined ? { kind: "supported" } : overrides.compatibility,
})

const READY_CLIS = [cli("claude", "ready"), cli("codex", "ready")]

// ---------------------------------------------------------------------------
// 1. The host authority
// ---------------------------------------------------------------------------

test("the reason vocabulary is closed, and every reason is a real subtraction", () => {
  assert.deepEqual([...CODEVALANCHE_HARNESS_EXECUTABILITY_REASONS], [
    "absent",
    "not_executable",
    "unsupported_platform",
    "stale",
    "not_packaged",
    // H49. The first five are all about the BINARY. This one is about the
    // model: the harness is installed, signed in and runnable, and its own live
    // catalog for the connected identity does not name this row, so the run it
    // would start is already known to be refused. It is a real subtraction with
    // a real remedy (pick a model the harness has), which is why it belongs in
    // the same closed vocabulary rather than in a second field.
    "model_not_in_harness_catalog",
  ])
})

test("a ready CLI makes its harness executable; the projection is path-free", () => {
  const projection = resolveCodevalancheDesktopHarnessExecutability({
    packaged: true,
    cliQualifications: READY_CLIS,
    resolveDeepseekHarnessEntry: () => null,
  })
  assert.equal(isCodevalancheHarnessExecutable(projection, "claude-code"), true)
  assert.equal(isCodevalancheHarnessExecutable(projection, "codex"), true)

  // PATH-FREE. The renderer must never receive a filesystem path: it cannot use
  // one, and shipping it into the DOM leaks the user's home directory layout.
  const serialized = JSON.stringify(projection)
  assert.equal(serialized.includes("/usr/local/bin"), false, "no executable path may reach the renderer")
  assert.equal(/[A-Za-z]:\\\\|\/(usr|home|Users)\//.test(serialized), false, "no path-shaped value may reach the renderer")
  assert.deepEqual(JSON.parse(serialized), projection, "the projection must be plain serializable data")
})

test("absent, non-executable, wrong-platform and stale each SUBTRACT the harness", () => {
  const cases = [
    { name: "absent", qualification: cli("claude", "missing"), reason: "absent" },
    {
      name: "present but not executable",
      qualification: cli("claude", "installed", { executablePath: null }),
      reason: "not_executable",
    },
    { name: "wrong platform", qualification: cli("claude", "unsupported"), reason: "unsupported_platform" },
    {
      name: "stale build",
      qualification: cli("claude", "ready", { compatibility: { kind: "unsupported" } }),
      reason: "stale",
    },
    { name: "errored probe", qualification: cli("claude", "error"), reason: "not_executable" },
  ] as const

  for (const scenario of cases) {
    const projection = resolveCodevalancheDesktopHarnessExecutability({
      packaged: true,
      cliQualifications: [scenario.qualification, cli("codex", "ready")],
      resolveDeepseekHarnessEntry: () => null,
    })
    assert.equal(
      isCodevalancheHarnessExecutable(projection, "claude-code"),
      false,
      `${scenario.name} must subtract claude-code`,
    )
    const entry = projection.entries.find((candidate) => candidate.harnessId === "claude-code")
    assert.equal(entry?.reason, scenario.reason, `${scenario.name} must say WHY, by name`)
    // The subtraction must be exact: a neighbour harness is untouched.
    assert.equal(isCodevalancheHarnessExecutable(projection, "codex"), true, `${scenario.name} must not touch codex`)
  }
})

test("unreadable and unknown compatibility verdicts subtract rather than inventing executability", () => {
  for (const kind of ["version_unreadable", "future_compatibility_kind"] as const) {
    const projection = resolveCodevalancheDesktopHarnessExecutability({
      packaged: true,
      cliQualifications: [
        cli("claude", "ready", { compatibility: { kind } }),
        cli("codex", "ready"),
      ],
      resolveDeepseekHarnessEntry: () => null,
    })
    const entry = projection.entries.find((candidate) => candidate.harnessId === "claude-code")
    assert.equal(entry?.executable, false, `${kind} must not be treated as runnable`)
    assert.equal(entry?.reason, "not_executable", `${kind} has no compatibility admission`)
  }
})

test("an UNKNOWN qualification state fails closed rather than reading as executable", () => {
  const projection = resolveCodevalancheDesktopHarnessExecutability({
    packaged: true,
    // A future runtime inventory may grow a state this build has never seen.
    cliQualifications: [{ ...cli("claude", "ready"), state: "some_state_invented_later" as never }],
    resolveDeepseekHarnessEntry: () => null,
  })
  assert.equal(isCodevalancheHarnessExecutable(projection, "claude-code"), false)
})

test("a harness with NO qualification at all is not executable", () => {
  const projection = resolveCodevalancheDesktopHarnessExecutability({
    packaged: true,
    cliQualifications: [],
    resolveDeepseekHarnessEntry: () => null,
  })
  assert.equal(isCodevalancheHarnessExecutable(projection, "claude-code"), false)
  assert.equal(isCodevalancheHarnessExecutable(projection, "codex"), false)
})

test("the DEV-ONLY DeepSeek harness cannot appear in an INSTALLED build, whatever is on disk", () => {
  // Even with its checkout fully provisioned, an installed build must not offer
  // it: those ~1.6 GB are deliberately never staged into the installer, so a
  // packaged app that offered it would refuse every run it advertised.
  const installed = resolveCodevalancheDesktopHarnessExecutability({
    packaged: true,
    cliQualifications: READY_CLIS,
    resolveDeepseekHarnessEntry: () => ({ harnessRoot: "/anything" }),
  })
  assert.equal(isCodevalancheHarnessExecutable(installed, "deepseek-harness"), false)
  assert.equal(
    installed.entries.find((entry) => entry.harnessId === "deepseek-harness")?.reason,
    "not_packaged",
  )

  // In a development tree it is offered only when its checkout resolves.
  const devProvisioned = resolveCodevalancheDesktopHarnessExecutability({
    packaged: false,
    cliQualifications: READY_CLIS,
    resolveDeepseekHarnessEntry: () => ({ harnessRoot: "/checkout" }),
  })
  assert.equal(isCodevalancheHarnessExecutable(devProvisioned, "deepseek-harness"), true)

  const devUnprovisioned = resolveCodevalancheDesktopHarnessExecutability({
    packaged: false,
    cliQualifications: READY_CLIS,
    resolveDeepseekHarnessEntry: () => null,
  })
  assert.equal(isCodevalancheHarnessExecutable(devUnprovisioned, "deepseek-harness"), false)
  assert.equal(
    devUnprovisioned.entries.find((entry) => entry.harnessId === "deepseek-harness")?.reason,
    "absent",
  )
})

test("the DeepSeek entry requires an exact clean checkout attested to the registry pin", () => {
  const exact = "99f6f02fecdb7dff40c3fbc9470f5907c29f74ca"
  const shared = { repoRoot: "C:/repo", exists: () => true }
  assert.equal(
    resolveCodevalancheDesktopDeepseekHarnessEntry({
      ...shared,
      inspectCheckout: () => ({ commit: "not-the-registry-pin", clean: true }),
      verifyClosure: () => true,
    } as never),
    null,
    "a path-shaped unrelated checkout must not become executable",
  )
  assert.equal(
    resolveCodevalancheDesktopDeepseekHarnessEntry({
      ...shared,
      inspectCheckout: () => ({ commit: exact, clean: false }),
      verifyClosure: () => true,
    } as never),
    null,
    "a dirty checkout must not become executable",
  )
  assert.ok(
    resolveCodevalancheDesktopDeepseekHarnessEntry({
      ...shared,
      inspectCheckout: () => ({ commit: exact, clean: true }),
      verifyClosure: () => true,
    } as never),
    "only an exact clean checkout with the required artifacts is executable",
  )
})

test("the projection subtracts from the registry's offer and can never ADD to it", () => {
  const projection = resolveCodevalancheDesktopHarnessExecutability({
    packaged: false,
    cliQualifications: READY_CLIS,
    resolveDeepseekHarnessEntry: () => ({ harnessRoot: "/checkout" }),
  })
  // Everything executable, yet a driver the registry refuses stays refused.
  assert.deepEqual(listExecutableCodevalancheHarnesses(projection, "lmstudio"), ["claude-code", "codex"])
  assert.deepEqual(listExecutableCodevalancheHarnesses(projection, "openai-compatible-local"), ["claude-code", "codex"])
  assert.deepEqual(listExecutableCodevalancheHarnesses(projection, "openrouter"), [], "an executable native harness cannot add an undeclared driver")
  // `zai` (API key) is declared since the API-key gateway table bound it to Claude Code.
  assert.deepEqual(listExecutableCodevalancheHarnesses(projection, "zai"), ["claude-code"])
  // Both wired local harnesses, plus the dev-only one in a dev tree.
  assert.deepEqual(
    [...listExecutableCodevalancheHarnesses(projection, "creator-local")].sort(),
    ["claude-code", "codex", "deepseek-harness"],
  )
})

// ---------------------------------------------------------------------------
// 2. The picker call sites CONSUME it — this is the part that was missing
//
// The availability travels ON THE OPTION, beside the account `connections`
// projection. That is deliberate: there is no separate argument for a call site
// to forget, so "the picker consulted the authority" is not a discipline anyone
// has to remember.
// ---------------------------------------------------------------------------

const availability = (executable: readonly string[]): CodevalancheHarnessAvailability =>
  (["claude-code", "deepseek-harness"] as const).map((harnessId) => ({
    harnessId,
    executable: executable.includes(harnessId),
    reason: executable.includes(harnessId) ? null : "absent",
  })) as CodevalancheHarnessAvailability

const optionWith = (executable: readonly string[]) => ({
  id: "creator-local:qwen3.8:27b",
  modelChoice: {
    connectionId: "conn-local",
    driverId: "creator-local",
    modelId: "qwen3.8:27b",
    harnessId: "claude-code" as const,
  },
  harnessAvailability: availability(executable),
})

test("listCodevalancheStudioModelHarnessChoices offers only what the host says can execute", () => {
  assert.deepEqual(
    listCodevalancheStudioModelHarnessChoices(optionWith(["claude-code", "deepseek-harness"]))
      .map((choice) => choice.harnessId).sort(),
    ["claude-code", "deepseek-harness"],
  )
  assert.deepEqual(
    listCodevalancheStudioModelHarnessChoices(optionWith(["claude-code"])).map((choice) => choice.harnessId),
    ["claude-code"],
  )
  assert.deepEqual(
    listCodevalancheStudioModelHarnessChoices(optionWith(["deepseek-harness"])).map((choice) => choice.harnessId),
    ["deepseek-harness"],
  )
  assert.deepEqual(listCodevalancheStudioModelHarnessChoices(optionWith([])), [])
})

test("an unexecutable harness cannot be APPLIED, even if the user's stored choice names it", () => {
  // A stale stored selection is exactly how an impossible binding survives an
  // uninstall. It must leave the option untouched rather than write a binding
  // the execution authority would refuse (AGENTS.md rule 4: refuse, never reroute).
  const refused = applyCodevalancheStudioModelHarnessSelections(
    [optionWith(["claude-code"])],
    { "creator-local": "deepseek-harness" },
  )
  assert.equal(refused[0]?.modelChoice?.harnessId, "claude-code", "the stale choice must not be applied")

  const applied = applyCodevalancheStudioModelHarnessSelections(
    [optionWith(["claude-code", "deepseek-harness"])],
    { "creator-local": "deepseek-harness" },
  )
  assert.equal(applied[0]?.modelChoice?.harnessId, "deepseek-harness")
})

test("resolveCodevalancheStudioModelBindingSelection refuses an unexecutable harness from the wire", () => {
  const encoded = `creator-local:qwen3.8:27b\u001f\u001fdeepseek-harness`

  const refused = resolveCodevalancheStudioModelBindingSelection({
    rawSelection: encoded,
    options: [optionWith(["claude-code"])],
    accountSelections: {},
    harnessSelections: {},
  })
  assert.equal(refused.harnessSelections["creator-local"], undefined)
  assert.equal(refused.modelChoice?.harnessId, "claude-code")

  const admitted = resolveCodevalancheStudioModelBindingSelection({
    rawSelection: encoded,
    options: [optionWith(["claude-code", "deepseek-harness"])],
    accountSelections: {},
    harnessSelections: {},
  })
  assert.equal(admitted.harnessSelections["creator-local"], "deepseek-harness")
  assert.equal(admitted.modelChoice?.harnessId, "deepseek-harness")
})

test("a current or default harness the host withdrew cannot remain selectable or reach submission", () => {
  const unavailableCurrent = optionWith([])
  const [projected] = applyCodevalancheStudioModelHarnessSelections([unavailableCurrent], {})
  assert.equal(projected?.modelChoice, undefined, "the option must not retain a denied active binding")

  const resolved = resolveCodevalancheStudioModelBindingSelection({
    rawSelection: unavailableCurrent.id,
    options: [unavailableCurrent],
    accountSelections: {},
    harnessSelections: {},
  })
  assert.equal(resolved.modelChoice, null, "plain row selection must not submit the withdrawn default")
})

test("with NO availability the picker offers nothing — absence of proof is not proof", () => {
  // The dangerous default is "assume everything runs". A renderer that has not
  // yet received the host's answer must show no harness rather than offer one
  // the host is about to subtract.
  const bare = {
    id: "creator-local:qwen3.8:27b",
    modelChoice: {
      connectionId: "conn-local",
      driverId: "creator-local",
      modelId: "qwen3.8:27b",
      harnessId: "claude-code" as const,
    },
  }
  assert.deepEqual(listCodevalancheStudioModelHarnessChoices(bare), [])
  assert.deepEqual(
    applyCodevalancheStudioModelHarnessSelections([bare], { "creator-local": "deepseek-harness" })[0]
      ?.modelChoice?.harnessId,
    undefined,
  )
})

// ---------------------------------------------------------------------------
// 3. THE REAL PRODUCT PATH — the assertions that make the rest mean something
// ---------------------------------------------------------------------------

const PICKER_CALL_SITES = [
  "app/studio/_components/CodevalancheStudioModelPicker.tsx",
  "app/studio/_components/codevalancheStudioAutomationForm.tsx",
  "app/studio/_components/CodevalancheStudioAutomationsDialog.tsx",
] as const

test("no call site decides harness availability from a BUILD-time constant", () => {
  for (const relative of PICKER_CALL_SITES) {
    const source = read(relative)
    // NODE_ENV is replaced at build time. It is equally "production" for a
    // production build run out of a checkout, and it knows nothing about
    // whether the CLI this user has is installed, current, or runnable. It was
    // the whole reason an installed app could offer a development-only harness.
    assert.equal(
      /includeDevelopmentOnly/.test(source),
      false,
      `${relative} still decides harness availability for itself`,
    )
    assert.equal(
      /NODE_ENV[\s\S]{0,80}[Hh]arness|[Hh]arness[\s\S]{0,80}NODE_ENV/.test(source),
      false,
      `${relative} still ties harness availability to NODE_ENV`,
    )
  }
})

test("the catalog derives choices ONLY from what the host attached", () => {
  const catalog = read("app/studio/_components/codevalancheStudioModelPickerCatalog.ts")
  // The registry's raw lists would answer "may this driver use this harness",
  // which is a different and wider question. Calling them here is how the
  // executability verdict gets bypassed, so the catalog must not.
  for (const bypass of [
    "listSelectableCodevalancheHarnessesForDriver",
    "listPackagedSelectableCodevalancheHarnessesForDriver",
  ]) {
    assert.equal(
      catalog.includes(bypass),
      false,
      `the catalog calls ${bypass} directly, bypassing the host's executability verdict`,
    )
  }
  assert.ok(
    catalog.includes("listExecutableCodevalancheHarnessesForAvailability"),
    "the catalog must read the host-attached availability",
  )
})

test("the renderer never probes the filesystem for this answer", () => {
  const clientModules = [
    "app/studio/_components/codevalancheStudioModelPickerCatalog.ts",
    "lib/ai/codevalancheHarnessExecutability.ts",
    ...PICKER_CALL_SITES,
  ]
  for (const relative of clientModules) {
    const source = read(relative)
    for (const forbidden of ["node:fs", "node:child_process", "existsSync", "accessSync", "spawnSync"]) {
      assert.equal(
        source.includes(forbidden),
        false,
        `${relative} must not reach for ${forbidden}; the host computes executability and sends data`,
      )
    }
  }
})
test("an INSTALLED build offers no development-only harness, end to end", () => {
  // The host verdict and the per-option projection composed, which is the path
  // the product actually takes.
  const installed = resolveCodevalancheDesktopHarnessExecutability({
    packaged: true,
    cliQualifications: READY_CLIS,
    resolveDeepseekHarnessEntry: () => ({ harnessRoot: "/provisioned/anyway" }),
  })
  const option = {
    id: "creator-local:qwen3.8:27b",
    modelChoice: {
      connectionId: "conn-local",
      driverId: "creator-local",
      modelId: "qwen3.8:27b",
      harnessId: "claude-code" as const,
    },
    harnessAvailability: buildCodevalancheHarnessAvailability(installed, "creator-local"),
  }
  assert.deepEqual(
    [...listCodevalancheStudioModelHarnessChoices(option).map((choice) => choice.harnessId)].sort(),
    ["claude-code", "codex"],
    "a packaged build offers both SHIPPED local harnesses and never the development-only one",
  )
  assert.equal(
    option.harnessAvailability.some((entry) => entry.harnessId === "deepseek-harness"),
    false,
    "the packaged registry list must not even carry it",
  )
})

// ---------------------------------------------------------------------------
// 6. THE GEMINI CLI IS OFFERED ONLY WHERE THE BINARY IS.
//
// The `gemini` qualification row has existed for months and nothing consumed
// it, so before the harness binding the Gemini CLI could only ever have fallen
// through resolveHarnessReason to its final `return "absent"` — permanently
// unexecutable even on a machine with the CLI installed and signed in. These
// four rows are the whole gate: no row means absent, a ready row means
// executable, an old CLI means stale, and a driver's offer is subtracted
// accordingly.
// ---------------------------------------------------------------------------

test("the Gemini CLI harness follows the gemini qualification row, and nothing else", () => {
  const withoutGemini = resolveCodevalancheDesktopHarnessExecutability({
    packaged: true,
    cliQualifications: READY_CLIS,
    resolveDeepseekHarnessEntry: () => null,
  })
  assert.equal(isCodevalancheHarnessExecutable(withoutGemini, "gemini-cli"), false)
  assert.equal(
    withoutGemini.entries.find((entry) => entry.harnessId === "gemini-cli")?.reason,
    "absent",
    "no evidence about the binary is a refusal, never a default yes",
  )
  assert.deepEqual(
    listExecutableCodevalancheHarnesses(withoutGemini, "gemini"),
    [],
    "a machine without the CLI must be offered no Gemini harness at all",
  )

  const withGemini = resolveCodevalancheDesktopHarnessExecutability({
    packaged: true,
    cliQualifications: [...READY_CLIS, cli("gemini", "ready")],
    resolveDeepseekHarnessEntry: () => null,
  })
  assert.equal(isCodevalancheHarnessExecutable(withGemini, "gemini-cli"), true)
  assert.deepEqual(listExecutableCodevalancheHarnesses(withGemini, "gemini"), ["gemini-cli"])

  // Signed out still counts as executable: the harness EXISTS and can be
  // launched, and signing in is the user's next step inside it.
  const signedOut = resolveCodevalancheDesktopHarnessExecutability({
    packaged: true,
    cliQualifications: [...READY_CLIS, cli("gemini", "auth_required")],
    resolveDeepseekHarnessEntry: () => null,
  })
  assert.equal(isCodevalancheHarnessExecutable(signedOut, "gemini-cli"), true)

  for (const [name, qualification, reason] of [
    ["missing", cli("gemini", "missing"), "absent"],
    ["no resolved executable", cli("gemini", "installed", { executablePath: null }), "not_executable"],
    ["too old for the contract", cli("gemini", "ready", { compatibility: { kind: "unsupported" } }), "stale"],
    ["a verdict this build cannot read", cli("gemini", "ready", { compatibility: null }), "not_executable"],
  ] as const) {
    const projection = resolveCodevalancheDesktopHarnessExecutability({
      packaged: true,
      cliQualifications: [...READY_CLIS, qualification],
      resolveDeepseekHarnessEntry: () => null,
    })
    assert.equal(isCodevalancheHarnessExecutable(projection, "gemini-cli"), false, name)
    assert.equal(
      projection.entries.find((entry) => entry.harnessId === "gemini-cli")?.reason,
      reason,
      name,
    )
    assert.deepEqual(listExecutableCodevalancheHarnesses(projection, "gemini"), [], name)
  }
})

test("a Gemini model row carries the Gemini CLI chip only where the host says the binary is", () => {
  const present: CodevalancheHarnessAvailability = buildCodevalancheHarnessAvailability(
    resolveCodevalancheDesktopHarnessExecutability({
      packaged: true,
      cliQualifications: [...READY_CLIS, cli("gemini", "ready")],
      resolveDeepseekHarnessEntry: () => null,
    }),
    "gemini",
  )
  assert.deepEqual(
    present.map((entry) => [entry.harnessId, entry.executable]),
    [["gemini-cli", true]],
  )

  const absent: CodevalancheHarnessAvailability = buildCodevalancheHarnessAvailability(
    resolveCodevalancheDesktopHarnessExecutability({
      packaged: true,
      cliQualifications: READY_CLIS,
      resolveDeepseekHarnessEntry: () => null,
    }),
    "gemini",
  )
  assert.deepEqual(
    absent.map((entry) => [entry.harnessId, entry.executable, entry.reason]),
    [["gemini-cli", false, "absent"]],
    "the row still NAMES the harness and why it was subtracted — the user is told, not silently shown one option fewer",
  )
})
