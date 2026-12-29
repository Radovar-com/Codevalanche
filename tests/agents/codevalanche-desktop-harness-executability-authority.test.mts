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
  type CodevalancheHarnessExecutabilityProjection,
} from "../../lib/ai/codevalancheHarnessExecutability.ts"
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
// These tests pin the screen's half: the pure reader, all three picker call sites, and the source of the real
// components — so a call site that forgets the authority fails here.
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), "utf8")

/** The host's answer as the shell sends it: which harness runs, and why another does not. */
const hostAnswer = (
  packaged: boolean,
  executable: readonly string[],
  reasons: Readonly<Record<string, string>> = {},
): CodevalancheHarnessExecutabilityProjection => ({
  packaged,
  entries: (["claude-code", "codex", "deepseek-harness", "gemini-cli", "zcode"] as const).map((harnessId) => ({
    harnessId,
    executable: executable.includes(harnessId),
    reason: executable.includes(harnessId) ? null : reasons[harnessId] ?? "absent",
  })) as CodevalancheHarnessExecutabilityProjection["entries"],
})

// ---------------------------------------------------------------------------
// 1. The host's answer, as the screen reads it. What the host answers for each
// app it finds is proven in codevalanche-ai-connections/src/models/harness_proof_tests.rs.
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

test("the reader offers a harness only on the host's yes", () => {
  const projection = hostAnswer(true, ["claude-code"], { codex: "stale" })
  assert.equal(isCodevalancheHarnessExecutable(projection, "claude-code"), true)
  assert.equal(isCodevalancheHarnessExecutable(projection, "codex"), false)
  assert.equal(isCodevalancheHarnessExecutable(projection, "never-heard-of"), false)
  assert.equal(isCodevalancheHarnessExecutable(null, "claude-code"), false)
})

test("the projection subtracts from the registry's offer and can never ADD to it", () => {
  const projection = hostAnswer(false, ["claude-code", "codex", "deepseek-harness"])
  // Everything executable, yet a driver the registry refuses stays refused.
  assert.deepEqual(listExecutableCodevalancheHarnesses(projection, "lmstudio"), ["claude-code", "codex"])
  assert.deepEqual(listExecutableCodevalancheHarnesses(projection, "openai-compatible-local"), ["claude-code", "codex"])
  assert.deepEqual(listExecutableCodevalancheHarnesses(projection, "groq"), [], "an executable native harness cannot add an undeclared driver")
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
  const installed = hostAnswer(true, ["claude-code", "codex", "deepseek-harness"])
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

test("a Gemini model row carries the Gemini CLI chip only where the host says the binary is", () => {
  const present: CodevalancheHarnessAvailability = buildCodevalancheHarnessAvailability(
    hostAnswer(true, ["claude-code", "codex", "gemini-cli"]),
    "gemini",
  )
  assert.deepEqual(
    present.map((entry) => [entry.harnessId, entry.executable]),
    [["gemini-cli", true]],
  )

  const absent: CodevalancheHarnessAvailability = buildCodevalancheHarnessAvailability(
    hostAnswer(true, ["claude-code", "codex"]),
    "gemini",
  )
  assert.deepEqual(
    absent.map((entry) => [entry.harnessId, entry.executable, entry.reason]),
    [["gemini-cli", false, "absent"]],
    "the row still NAMES the harness and why it was subtracted — the user is told, not silently shown one option fewer",
  )
})
