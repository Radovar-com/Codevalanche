/**
 * codevalanche-studio-first-run-walk.test.mts
 *
 * Lane B1 (25 Sep 2026): what a brand-new Windows user meets in the setup
 * guide and the first composer, fixed against the R3 read-only audit
 * (`_build/mandat-completion-20260916/lot-l3-20260924/R3/README.md`).
 *
 *   R3-1  the guide appears on a new install, and comes back after an early close
 *   R3-2  Claude Code is installed where the person is, and failures read plainly
 *   R3-3  a key gets a tick only when something here can run it
 *   R3-4  "no model" is said in the composer, and "Start this task" waits for one
 *   R3-6  a Codex sign-in that opened is not an error, and its page is opened
 *   R3-7  the start screen counts keys and local models, and one press sends
 *   R3-10 "Choose a folder" goes to the Project slide
 *   R3-11 other CLIs on this computer get a row, and rows are ordered by what works
 *   R3-12 one way back after "Set up later"
 *
 * Every case drives the real module the product runs; none stubs the rule it
 * is asserting.
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "../helpers/readCodevalancheStudioChatPanelSource.mts"
import { createElement, isValidElement, type ReactElement } from "react"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import {
  CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY,
  armCodevalancheStudioComposerSendOnOpen,
  decideCodevalancheStudioComposerSendOnOpen,
  pendingCodevalancheStudioComposerSendOnOpen,
  readCodevalancheStudioComposerSendOnOpenToken,
  resolveCodevalancheStudioComposerNoModelNotice,
} from "../../app/studio/_components/codevalancheStudioComposerFirstRun.ts"
import {
  describeCodevalancheStudioStartHarness,
  listCodevalancheStudioHarnessAvailability,
  selectCodevalancheStudioStartHarness,
} from "../../app/studio/_components/codevalancheStudioStartHarnessModel.ts"
import { mountConfiguredPresentation, PRIVATE_PRESENTATION_VALUES } from "../_helpers/codevalancheConfiguredPresentationFixture.mts"
import {
  createEmptyCodevalancheOnboardingEvidence,
  type CodevalancheOnboardingEvidence,
} from "../../lib/desktop/onboarding/codevalancheOnboardingEvidence.ts"
import {
  resolveCodevalancheOnboardingFirstTaskModelState,
  resolveCodevalancheOnboardingFirstTaskPlan,
} from "../../lib/desktop/onboarding/codevalancheOnboardingFirstTask.ts"
import {
  resolveCodevalancheOnboardingLaunch,
  shouldOfferCodevalancheOnboardingFinishSetup,
} from "../../lib/desktop/onboarding/codevalancheOnboardingLaunch.ts"
import {
  advanceCodevalancheOnboarding,
  beginCodevalancheOnboardingWalk,
} from "../../lib/desktop/onboarding/codevalancheOnboardingMachine.ts"
import {
  CODEVALANCHE_ONBOARDING_API_KEY_PROVIDERS,
  CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID,
  buildCodevalancheOnboardingModelPathRows,
  isCodevalancheOnboardingModelPathId,
  normalizeCodevalancheOnboardingApiKeyProviderId,
  resolveCodevalancheOnboardingApiKeyRunner,
  resolveCodevalancheOnboardingModelPathStatus,
  resolveCodevalancheOnboardingModelPathStatuses,
  resolveCodevalancheOnboardingVerification,
} from "../../lib/desktop/onboarding/codevalancheOnboardingModelPath.ts"
import {
  createCodevalancheOnboardingProgress,
  recordCodevalancheOnboardingDismissed,
  recordCodevalancheOnboardingFinished,
} from "../../lib/desktop/onboarding/codevalancheOnboardingProgress.ts"
import {
  readCodevalancheOnboardingDetectedClis,
  readCodevalancheOnboardingProjectEvidence,
  readCodevalancheOnboardingProvidersEvidence,
} from "../../lib/desktop/onboarding/codevalancheOnboardingSources.ts"
import { countCodevalancheOnboardingInstallWorkspaces } from "../../lib/desktop/onboarding/codevalancheOnboardingWorkspaces.ts"
import { CODEVALANCHE_ENGLISH_TEXTS, isCodevalancheStudioTextKey } from "../../lib/localization/codevalancheEnglishTexts.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"

import {
  REPO_ROOT,
  buildOnboardingCardProps,
  loadLocalModule,
  loadOnboardingCard,
} from "../components/codevalancheOnboardingCardFixture.mts"

const NOW = "2026-09-25T03:00:00.000Z"
const EN = createCodevalancheTranslator("en")
const en = (key: string, values?: Record<string, string | number>) => EN.t(key as never, values)
const KEYS = new Set<string>(Object.keys(CODEVALANCHE_ENGLISH_TEXTS).filter(isCodevalancheStudioTextKey))

// ---------------------------------------------------------------------------
// Fixtures: the runtime inventory the walk and the start screen both read
// ---------------------------------------------------------------------------

function inventoryRow(input: {
  providerId: string
  label?: string
  kind?: string
  readiness: string
  cli?: { cliId: string; label: string; state: string; detectedVersion?: string | null } | null
}) {
  return {
    providerId: input.providerId,
    label: input.label ?? input.providerId,
    kind: input.kind ?? "remote_api",
    connectionMethod: input.cli ? "cli_session" : "api_key",
    catalog: { secretRequired: !input.cli, apiKeyEnvironmentVariable: null, capabilities: [] },
    settings: { activation: "automatic", configured: true, effectiveEnabled: true, secretConfigured: !input.cli },
    effectiveReadiness: { providerId: input.providerId, label: input.label ?? input.providerId, status: input.readiness, isLocal: false, requiresSecret: !input.cli, message: "" },
    runtime: input.cli ? { providerId: input.providerId, status: input.readiness, message: "" } : null,
    cli: input.cli
      ? {
        cliId: input.cli.cliId,
        label: input.cli.label,
        state: input.cli.state,
        detectedVersion: input.cli.detectedVersion ?? null,
        executablePath: input.cli.state === "missing" ? null : `C:\\tools\\${input.cli.cliId}.exe`,
      }
      : null,
  }
}

function inventoryBody(providers: unknown[], source: "observed" | "startup_cache" = "observed") {
  return {
    ok: true,
    inventory: {
      schema: "codevalanche.desktop.runtime-inventory@2",
      observedAt: NOW,
      freshness: { source, ageMs: 0, ttlMs: 60_000 },
      settings: { source: "default", state: "missing_file", authority: { state: "first_run_defaults" } },
      providers,
    },
  }
}

/** A fresh Windows PC: Codex ships with the app and is not signed in; nothing else is here. */
const FRESH_PC = [
  inventoryRow({ providerId: "anthropic-cli", label: "Claude Code", kind: "remote_subscription", readiness: "unavailable", cli: { cliId: "claude", label: "Claude Code", state: "missing" } }),
  inventoryRow({ providerId: "codex", label: "Codex", kind: "remote_subscription", readiness: "not_signed_in", cli: { cliId: "codex", label: "Codex", state: "auth_required", detectedVersion: "0.150.0" } }),
  inventoryRow({ providerId: "openai", label: "OpenAI", readiness: "missing_secret" }),
  inventoryRow({ providerId: "gemini", label: "Google Gemini", readiness: "missing_secret", cli: { cliId: "gemini", label: "Gemini CLI", state: "missing" } }),
]

function evidenceFrom(providers: unknown[], source: "observed" | "startup_cache" = "observed"): CodevalancheOnboardingEvidence {
  return {
    ...createEmptyCodevalancheOnboardingEvidence(),
    providers: readCodevalancheOnboardingProvidersEvidence(inventoryBody(providers, source)),
  }
}

const context = (evidence: CodevalancheOnboardingEvidence, extra: { storedSecretProviderIds?: readonly string[] | null | "failed"; apiKeyProviderId?: string } = {}) => ({
  evidence,
  storedSecretProviderIds: extra.storedSecretProviderIds === undefined ? [] : extra.storedSecretProviderIds,
  apiKeyProviderId: extra.apiKeyProviderId ?? CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID,
  secureSecretsAvailable: true,
})

// ---------------------------------------------------------------------------
// R3-1 · the guide appears, and comes back
// ---------------------------------------------------------------------------

test("R3-1: the Tasks space the shell creates at first paint does not make a new install look used", () => {
  const tasksHome = { id: "ws_tasks", name: "Tasks", slug: "tasks", gitManagement: "codevalanche", reservedRole: "tasks_home" }
  const legacyTasksHome = { id: "ws_old", name: "Tasks", slug: "tasks", gitManagement: "codevalanche" }
  assert.equal(countCodevalancheOnboardingInstallWorkspaces([tasksHome]), 0)
  assert.equal(countCodevalancheOnboardingInstallWorkspaces([legacyTasksHome]), 0)
  // A user's own project called "Tasks", in a folder they chose, still counts.
  assert.equal(countCodevalancheOnboardingInstallWorkspaces([{ id: "p", name: "Tasks", slug: "tasks", gitManagement: "external_read_only" }]), 1)
  // A standalone task somebody sent is use.
  assert.equal(countCodevalancheOnboardingInstallWorkspaces([tasksHome, { id: "t1", reservedRole: "projectless_task" }]), 1)

  const decision = resolveCodevalancheOnboardingLaunch({
    progress: createCodevalancheOnboardingProgress(),
    settingsSource: "default",
    settingsAuthorityState: "first_run_defaults",
    workspaceCount: countCodevalancheOnboardingInstallWorkspaces([tasksHome]),
    configuredProviderCount: 0,
    isDesktop: true,
  })
  assert.deepEqual(decision, { kind: "launch", stepId: "welcome", resumed: false, reason: "first_run" })
})

test("a key list that could not be read is an error with Retry, not a missing key", () => {
  const evidence = evidenceFrom(FRESH_PC)
  const status = resolveCodevalancheOnboardingModelPathStatus("api_key", context(evidence, { storedSecretProviderIds: "failed", apiKeyProviderId: "anthropic" }))
  assert.deepEqual([status.state, status.lineKey, status.action], ["error", "studio.onboarding.models.status.readFailed", "retry"])
})

test("R3-1: the workspace list the walk reads carries the reserved role, and the Tasks space is never 'a project open'", () => {
  const studioContext = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/onboarding/useCodevalancheOnboardingStudioContext.ts")) as {
    readCodevalancheOnboardingWorkspaces: (payload: unknown) => readonly Record<string, unknown>[]
  }
  const workspaces = studioContext.readCodevalancheOnboardingWorkspaces({
    workspaces: [
      { id: "ws_tasks", name: "Tasks", slug: "tasks", rootDir: "C:\\Users\\ada\\AppData\\Roaming\\creator-desktop\\workspaces\\tasks", gitManagement: "codevalanche", reservedRole: "tasks_home" },
    ],
  })
  assert.equal(workspaces[0]?.reservedRole, "tasks_home")
  assert.equal(workspaces[0]?.gitManagement, "codevalanche")

  const project = readCodevalancheOnboardingProjectEvidence({
    workspaces: workspaces as never,
    selectedWorkspaceId: "ws_tasks",
    observedAt: NOW,
  })
  assert.equal(project.selectedPath, null, "Codevalanche's own storage is not a folder the user chose")
  assert.equal(project.workspaceCount, 0)
  // …so the first task asks for a folder instead of "explaining" the storage.
  assert.deepEqual(
    resolveCodevalancheOnboardingFirstTaskPlan({ selectedWorkspaceId: "ws_tasks", selectedPath: project.selectedPath, sampleProjectPath: null }),
    { ready: false, reasonKey: "studio.onboarding.task.needsProject" },
  )
})

test("R3-1: a first opening is written at once, so closing the app on slide 1 brings the walk back", () => {
  const opening = beginCodevalancheOnboardingWalk({ progress: createCodevalancheOnboardingProgress(), now: NOW })
  assert.equal(opening.persist, true)
  assert.equal(opening.progress.status, "in_progress")
  assert.equal(opening.progress.currentStepId, "welcome")
  assert.equal(opening.progress.startedAt, NOW)

  // The app is closed here, before any button. Next launch the install looks
  // used (a settings file now exists) — and the walk resumes anyway.
  const nextLaunch = resolveCodevalancheOnboardingLaunch({
    progress: opening.progress,
    settingsSource: "file",
    settingsAuthorityState: "settings_file",
    workspaceCount: 0,
    configuredProviderCount: 0,
    isDesktop: true,
  })
  assert.deepEqual(nextLaunch, { kind: "launch", stepId: "welcome", resumed: true, reason: "resumed" })

  // Reopening a walk the user set aside or finished changes nothing on disk.
  const dismissed = recordCodevalancheOnboardingDismissed(opening.progress, NOW)
  assert.equal(beginCodevalancheOnboardingWalk({ progress: dismissed, now: NOW }).persist, false)
  const finished = recordCodevalancheOnboardingFinished(opening.progress, NOW)
  const reopened = beginCodevalancheOnboardingWalk({ progress: finished, now: NOW })
  assert.equal(reopened.persist, false)
  assert.equal(reopened.progress.status, "not_started", "a finished walk reopened starts over, in memory")

  // An explicit door lands on the slide it asked for.
  const toModels = beginCodevalancheOnboardingWalk({ progress: dismissed, now: NOW, requestedSlideId: "models" })
  assert.equal(toModels.progress.currentStepId, "models")
  assert.equal(toModels.persist, false)
})

// ---------------------------------------------------------------------------
// R3-2 · Claude Code is installed where the person is
// ---------------------------------------------------------------------------

test("R3-2: on a fresh PC the Claude row offers to install Claude Code, not a trip to Settings", () => {
  const status = resolveCodevalancheOnboardingModelPathStatus("claude", context(evidenceFrom(FRESH_PC)))
  assert.equal(status.state, "needs_action")
  assert.equal(status.action, "install")
  assert.equal(status.installCliId, "claude")
  assert.equal(en(status.lineKey, status.values), "Claude Code isn't on this computer yet. Codevalanche can install it for you.")
  assert.equal(en("studio.onboarding.models.action.install", status.values), "Install Claude Code")
})

test("R3-2: a sign-in that could not start reads plainly — never a code", async () => {
  const actions = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/onboarding/codevalancheOnboardingActions.ts")) as {
    describeCodevalancheOnboardingSignInFailure: (tool: string, raw: string | null | undefined) => string
  }
  const describe = actions.describeCodevalancheOnboardingSignInFailure
  assert.equal(
    describe("Claude Code", "process_launch_executable_invalid"),
    "Claude Code isn't on this computer yet. Codevalanche can install it for you.",
  )
  assert.equal(describe("Codex", "codex_bundled_runtime_unavailable"), "Codex could not start its sign-in. Try again in a moment.")
  assert.equal(describe("Codex", null), "Codex could not start its sign-in. Try again in a moment.")
  // Since report #8 (8 Nov 2026, e214138e02) a sentence the route wrote is English whatever the reader's
  // language, so the walk shows its own translated sentence instead of it.
  const sentence = "The Codex runtime included with Codevalanche is unavailable. Update or reinstall Codevalanche."
  assert.equal(describe("Codex", sentence), "Codex could not start its sign-in. Try again in a moment.")
})

test("R3-2: exact connection failures are visible safe words and only qualified missing runtime evidence offers installation", async t => {
  const { page } = await mountConfiguredPresentation(t, { missingRuntime: true })
  await page.getByTestId("settings-ai-row-apps").click()
  await page.getByTestId("ai-runtime-install-claude").waitFor()
  assert.match(await page.getByTestId("ai-runtime-row-claude").innerText(), /Claude Code/u)
  await page.getByTestId("ai-runtime-install-claude").click()
  assert.deepEqual(await page.evaluate(() => (window as any).__installCalls), ["claude"])
  await page.getByRole("button", { name: "Manage Healthy Claude key", exact: true }).click()
  // Since Your AIs #10 (9 Nov 2026, 48817c2743) the saved key has one row with Replace and Remove; there is no
  // "More" step before it, and the confirmation is labelled with the action.
  for (const raw of ["process_launch_executable_invalid", "spawn claude.cmd ENOENT", "claude_auth_refresh_failed", "Claude sign-in is still pending.", PRIVATE_PRESENTATION_VALUES.join(" ")]) {
    await page.evaluate(value => { (window as any).__throw = value }, raw)
    await page.getByRole("button", { name: "Remove", exact: true }).click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click()
    const alert = page.getByRole("alert")
    await alert.waitFor()
    assert.equal(await alert.innerText(), "The action could not be completed. Try again from this connection.")
    assert.equal(await alert.isVisible(), true)
    assert.doesNotMatch(await alert.getAttribute("class") ?? "", /sr-only/u)
    assert.equal((await page.locator("#root").innerHTML()).includes(raw), false)
    for (const privateValue of PRIVATE_PRESENTATION_VALUES) assert.equal((await page.content()).includes(privateValue), false)
    assert.equal((await page.getByTestId("ai-connection-state").innerText()).includes("Agent is missing"), false,
      "a raw failure cannot invent installation evidence for this connection")
  }
})

// ---------------------------------------------------------------------------
// R3-3 · a key gets a tick only when something here can run it
// ---------------------------------------------------------------------------

test("R3-3: the walk offers only keys a program here can run, OpenAI first, and remembers no retired choice", () => {
  const offered = CODEVALANCHE_ONBOARDING_API_KEY_PROVIDERS.map((provider) => provider.providerId)
  assert.equal(offered.includes("openrouter"), true, "one OpenRouter key runs through the bundled Codex")
  assert.equal(offered.includes("groq"), false, "Groq (speech) is not a chat provider")
  assert.equal(offered[0], "openai")
  assert.equal(CODEVALANCHE_ONBOARDING_DEFAULT_API_KEY_PROVIDER_ID, "openai")
  assert.deepEqual(offered.slice(0, 4), ["openai", "openrouter", "grok", "meta"], "the keys the bundled Codex runs come first")
  assert.equal(normalizeCodevalancheOnboardingApiKeyProviderId("groq"), "openai")
  assert.equal(normalizeCodevalancheOnboardingApiKeyProviderId("anthropic"), "anthropic")

  assert.deepEqual(resolveCodevalancheOnboardingApiKeyRunner("anthropic"), { harnessId: "claude-code", label: "Claude Code", installCliId: "claude", bundled: false })
  assert.equal(resolveCodevalancheOnboardingApiKeyRunner("deepseek")?.harnessId, "claude-code")
  assert.equal(resolveCodevalancheOnboardingApiKeyRunner("moonshot")?.harnessId, "claude-code")
  assert.deepEqual(resolveCodevalancheOnboardingApiKeyRunner("gemini"), { harnessId: "gemini-cli", label: "Gemini CLI", installCliId: null, bundled: false })
  assert.equal(resolveCodevalancheOnboardingApiKeyRunner("openai")?.bundled, true)
  assert.equal(resolveCodevalancheOnboardingApiKeyRunner("openrouter")?.bundled, true)
})

test("R3-3: an Anthropic key on a PC without Claude Code is not a tick — it names the program and offers it", () => {
  const evidence = evidenceFrom(FRESH_PC)
  const stored = resolveCodevalancheOnboardingModelPathStatus("api_key", context(evidence, { storedSecretProviderIds: ["anthropic"], apiKeyProviderId: "anthropic" }))
  assert.notEqual(stored.state, "ready")
  assert.equal(stored.action, "install")
  assert.equal(stored.installCliId, "claude")
  assert.equal(en(stored.lineKey, stored.values), "Anthropic keys run through Claude Code, which isn't on this computer yet")

  // Said BEFORE the key is typed, too. Gemini CLI runs from the person's own install, so no Install is offered for it.
  const notYet = resolveCodevalancheOnboardingModelPathStatus("api_key", context(evidence, { apiKeyProviderId: "gemini" }))
  assert.notEqual(notYet.action, "install")
  assert.equal(notYet.installCliId, undefined)

  // An OpenAI key runs through the Codex that ships with the app: a tick.
  const openai = resolveCodevalancheOnboardingModelPathStatus("api_key", context(evidence, { storedSecretProviderIds: ["openai"] }))
  assert.equal(openai.state, "ready")

  // The live check agrees: "accepted" is not "can run".
  const verdict = resolveCodevalancheOnboardingVerification({
    pathId: "api_key",
    observedAt: NOW,
    apiKeyProviderId: "anthropic",
    apiKeyRunnerInstalled: false,
    providerStatus: { providers: [{ providerId: "anthropic", status: "ready", modelCount: 5 }] },
  })
  assert.equal(verdict.state, "failed")
  assert.equal(en(verdict.headlineKey, verdict.values), "Anthropic accepted the key, but Claude Code isn't on this computer to run it")
  assert.equal(
    resolveCodevalancheOnboardingVerification({ pathId: "api_key", observedAt: NOW, apiKeyProviderId: "groq", providerStatus: { providers: [{ providerId: "groq", status: "ready" }] } }).state,
    "failed",
  )
})

// ---------------------------------------------------------------------------
// R3-11 · other CLIs, and the order of the rows
// ---------------------------------------------------------------------------

test("R3-11: on a fresh PC, what is here and needs one step (ChatGPT) sits above what needs installing (Claude)", () => {
  const evidence = evidenceFrom(FRESH_PC)
  const statuses = resolveCodevalancheOnboardingModelPathStatuses(context(evidence))
  const rows = buildCodevalancheOnboardingModelPathRows({ evidence, statuses })
  assert.deepEqual(rows.map((row) => row.id), ["codex", "claude", "api_key", "local"])
})

test("R3-11: Gemini CLI, Kimi and ZCode get a row only when they are on this computer, ready ones first", () => {
  const providers = [
    ...FRESH_PC.filter((row) => row.providerId !== "gemini"),
    inventoryRow({ providerId: "gemini", label: "Google Gemini", readiness: "ready", cli: { cliId: "gemini", label: "Gemini CLI", state: "ready", detectedVersion: "0.61.0" } }),
    inventoryRow({ providerId: "moonshot", label: "Moonshot", readiness: "not_signed_in", cli: { cliId: "kimi", label: "Moonshot/Kimi CLI", state: "auth_required" } }),
    inventoryRow({ providerId: "zai-plan", label: "Z.ai plan", kind: "remote_subscription", readiness: "unavailable", cli: { cliId: "zcode", label: "ZCode", state: "missing" } }),
  ]
  assert.deepEqual(
    readCodevalancheOnboardingDetectedClis(inventoryBody(providers).inventory.providers).map((cli) => [cli.cliId, cli.installed, cli.ready]),
    [["gemini", true, true], ["kimi", true, false], ["zcode", false, false]],
  )
  const evidence = evidenceFrom(providers)
  const statuses = resolveCodevalancheOnboardingModelPathStatuses(context(evidence))
  assert.deepEqual(statuses.map((status) => status.pathId), ["claude", "codex", "api_key", "local", "gemini", "kimi"])
  assert.equal(statuses.find((status) => status.pathId === "gemini")?.state, "ready")
  assert.equal(statuses.find((status) => status.pathId === "kimi")?.action, "sign_in")

  const rows = buildCodevalancheOnboardingModelPathRows({ evidence, statuses })
  assert.equal(rows[0]?.id, "gemini", "the one that works now is first")
  assert.deepEqual(rows[0]?.title, { text: "Gemini CLI" })
  assert.equal(rows[0]?.iconProviderId, "gemini")
  assert.ok(rows.findIndex((row) => row.id === "kimi") < rows.findIndex((row) => row.id === "claude"))
  assert.equal(isCodevalancheOnboardingModelPathId("gemini"), true, "the choice survives a restart")

  // A cached reading is a memory, exactly as for Claude and ChatGPT.
  const cached = resolveCodevalancheOnboardingModelPathStatus("gemini", context(evidenceFrom(providers, "startup_cache")))
  assert.equal(cached.state, "needs_action")
  assert.equal(cached.action, "retry")
})

test("R3-11: a detected CLI verifies only from a live inventory read", () => {
  const providers = [inventoryRow({ providerId: "gemini", readiness: "ready", cli: { cliId: "gemini", label: "Gemini CLI", state: "ready" } })]
  assert.equal(resolveCodevalancheOnboardingVerification({ pathId: "gemini", observedAt: NOW, inventory: inventoryBody(providers) }).state, "verified")
  const cached = resolveCodevalancheOnboardingVerification({ pathId: "gemini", observedAt: NOW, inventory: inventoryBody(providers, "startup_cache") })
  assert.equal(cached.state, "failed")
  assert.equal(cached.headlineKey, "studio.onboarding.verify.failed.notSignedIn")
  assert.equal(
    resolveCodevalancheOnboardingVerification({ pathId: "zcode", observedAt: NOW, inventory: inventoryBody(providers) }).headlineKey,
    "studio.onboarding.verify.failed.notInstalled",
  )
})

// ---------------------------------------------------------------------------
// R3-4 · no model: say so, and do not hand over a task nothing can run
// ---------------------------------------------------------------------------

test("R3-4: 'Start this task' is offered only when something here can run it", () => {
  assert.equal(resolveCodevalancheOnboardingFirstTaskModelState({ statuses: [{ state: "needs_action" }, { state: "ready" }], verified: false }), "ready")
  assert.equal(resolveCodevalancheOnboardingFirstTaskModelState({ statuses: [{ state: "needs_action" }], verified: true }), "ready")
  assert.equal(resolveCodevalancheOnboardingFirstTaskModelState({ statuses: [{ state: "checking" }, { state: "needs_action" }], verified: false }), "checking")
  assert.equal(resolveCodevalancheOnboardingFirstTaskModelState({ statuses: [{ state: "needs_action" }, { state: "unavailable" }], verified: false }), "missing")

  // On a fresh PC nothing is ready: the card says so and goes to the fix.
  const project = { state: "read" as const, observedAt: NOW, error: null, workspaceCount: 1, selectedName: "shop", selectedPath: "D:\\code\\shop" }
  const localAi = {
    ...createEmptyCodevalancheOnboardingEvidence().localAi,
    state: "read" as const,
    observedAt: NOW,
    starterModelLabel: "Qwen3.8 27B",
    starterModelSizeBytes: 16_500_000_000,
    freeDiskBytes: 200_000_000_000,
    hardwareVerdict: "runnable" as const,
  }
  const freshPcWithProject = { ...evidenceFrom(FRESH_PC), project, localAi }
  const tree = renderCardTree({
    slideId: "task",
    selectedWorkspaceId: "ws_1",
    evidence: freshPcWithProject,
    storedSecretProviderIds: [],
  })
  assert.equal(findByTestId(tree, "codevalanche-onboarding-task-start"), null)
  const connect = findByTestId(tree, "codevalanche-onboarding-task-connect")
  assert.ok(connect, "the card offers the way to connect an AI")
  const jumps: string[] = []
  const withJump = renderCardTree({
    slideId: "task",
    selectedWorkspaceId: "ws_1",
    evidence: freshPcWithProject,
    storedSecretProviderIds: [],
    handlers: { onJump: (slideId: unknown) => { jumps.push(String(slideId)) } },
  })
  ;(findByTestId(withJump, "codevalanche-onboarding-task-connect")!.props as { onClick: () => void }).onClick()
  assert.deepEqual(jumps, ["models"])
})

test("R3-4: the composer explains a dead Send only when no listed model can run, and never while loading", () => {
  const notice = (patch: Partial<Parameters<typeof resolveCodevalancheStudioComposerNoModelNotice>[0]>) =>
    resolveCodevalancheStudioComposerNoModelNotice({ readOnly: false, loading: false, hasSelectedModel: false, anyRunnable: false, ...patch })
  assert.equal(notice({}), "connect")
  assert.equal(notice({ loading: true }), null)
  assert.equal(notice({ anyRunnable: true }), null)
  assert.equal(notice({ hasSelectedModel: true }), null, "a selected model carries its own reason")
  assert.equal(notice({ readOnly: true }), null)
  assert.ok(KEYS.has("studio.composer.noModel.notice"))

  const panel = readCodevalancheStudioChatPanelSource()
  assert.match(panel, /noModelNotice === "connect"/)
  assert.match(panel, /CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT, \{\s*detail: \{ slideId: "models" \}/)
})

test("first run: Auto alone is not a runnable model, and a fallback answer is an answer", () => {
  // The panel resolver is read as source: its extensionless imports do not load under node --test.
  const source = readFileSync(path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioComposerNoModelNotice.ts"), "utf8")
  assert.match(source, /loading: input\.chatModelsStatus === "loading" \|\| input\.chatModelsLoadFailed === true/u)
  assert.match(source, /option\.id !== CODEVALANCHE_CHAT_MODEL_AUTO_ID && resolveCodevalancheStudioModelSelection/u)
})

// ---------------------------------------------------------------------------
// R3-6 · the ChatGPT sign-in page, and plain Settings copy
// ---------------------------------------------------------------------------

test("the walk downloads the starter this computer was offered, not always the large one", async () => {
  const actions = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/onboarding/codevalancheOnboardingActions.ts")) as {
    startCodevalancheOnboardingLocalModelInstall: (fetchImpl: typeof fetch, options: { engineAvailable?: boolean; modelId?: string }) => Promise<{ ok: boolean }>
  }
  const pulled: unknown[] = []
  const fetchImpl = (async (_url: unknown, init: RequestInit) => {
    pulled.push(JSON.parse(String(init.body)).modelId)
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }) as unknown as typeof fetch
  await actions.startCodevalancheOnboardingLocalModelInstall(fetchImpl, { engineAvailable: true, modelId: "creator-local:qwen3.5:9b" })
  await actions.startCodevalancheOnboardingLocalModelInstall(fetchImpl, { engineAvailable: true })
  assert.deepEqual(pulled, ["creator-local:qwen3.5:9b", "creator-local:qwen3.8:27b"])
})

test("R3-6: the walk opens the ChatGPT sign-in page Codex returns, and only that page", async () => {
  const actions = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/onboarding/codevalancheOnboardingActions.ts")) as {
    startCodevalancheOnboardingHarnessSignIn: (harnessId: "codex", fetchImpl: typeof fetch) => Promise<{ ok: boolean; authUrl: string | null }>
  }
  const url = "https://auth.openai.com/oauth/authorize?client_id=x&state=y"
  const fetchImpl = (async () => ({ ok: true, status: 202, json: async () => ({ ok: true, authUrl: url, message: "Codex sign-in was opened." }) })) as unknown as typeof fetch
  assert.deepEqual(await actions.startCodevalancheOnboardingHarnessSignIn("codex", fetchImpl), { ok: true, message: null, authUrl: url })
  // One rule for the walk and Settings (lib/desktop/codevalancheCodexSignInLink.ts): the authorize page, whole, nothing else.
  const { readCodevalancheCodexSignInLink } = loadLocalModule(path.join(REPO_ROOT, "lib/desktop/codevalancheCodexSignInLink.ts")) as {
    readCodevalancheCodexSignInLink: (value: unknown) => string | null
  }
  assert.equal(readCodevalancheCodexSignInLink(url), url)
  assert.equal(readCodevalancheCodexSignInLink("https://evil.example/oauth/authorize?x"), null)
  assert.equal(readCodevalancheCodexSignInLink(`${url} https://evil.example`), null)
  assert.equal(readCodevalancheCodexSignInLink("https://auth.openai.com/oauth/authorize?"), null)
  for (const evil of ["https://evil.example/oauth/authorize?x", `${url}\nhttps://evil.example`]) {
    const answer = (async () => ({ ok: true, status: 202, json: async () => ({ ok: true, authUrl: evil }) })) as unknown as typeof fetch
    assert.equal((await actions.startCodevalancheOnboardingHarnessSignIn("codex", answer)).authUrl, null)
  }
  const linkReaders = ["app/studio/_components/onboarding/codevalancheOnboardingActions.ts", "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx", "app/studio/settings/_components/CodevalancheSignInLinkFallback.tsx"]
    .map((file) => readFileSync(path.join(REPO_ROOT, file), "utf8"))
  for (const source of linkReaders) assert.doesNotMatch(source, /auth\\\.openai\\\.com/u, "no second copy of the sign-in link rule")

  const dialog = readFileSync(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioSettingsDialog.tsx"), "utf8")
  assert.doesNotMatch(dialog, /setDesktopSettingsNotice\(technicalSettingsError\(payload\.message\)\)/, "a sign-in that opened is not 'Settings operation failed'")
  assert.match(dialog, /settingsMessage\("settings\.dialog\.codexFinishSigningInInBrowser"\)/)
  // The sentence is chosen by the route's code, in the reader's language, never copied from its English message.
  assert.match(dialog, /authRequestError = settingsT\(reasonKey \?\? "settings\.dialog\.couldNotUpdateCodexSignIn"\)/)

  const overlay = readFileSync(path.join(REPO_ROOT, "app/studio/_components/onboarding/CodevalancheOnboardingOverlay.tsx"), "utf8")
  // Through the coalesced wake signal (focus / back to visible), not raw
  // listeners: the product's wake rule (tests/codevalanche-wake-probe-burst).
  assert.match(overlay, /return subscribeToCodevalancheWake\(\(\) => \{[\s\S]{0,400}?refresh\(\)/, "the walk re-checks when the window regains focus")
  assert.doesNotMatch(overlay, /window\.addEventListener\("focus"/, "no raw focus listener")
  assert.match(overlay, /openCodevalancheOnboardingExternalPage\(result\.authUrl\)/)
})

// ---------------------------------------------------------------------------
// R3-7 · the start screen
// ---------------------------------------------------------------------------

test("R3-7: an OpenAI key with the bundled Codex can send from the start screen; nothing at all cannot", () => {
  const withKey = selectCodevalancheStudioStartHarness({
    loaded: true,
    inventory: inventoryBody([
      ...FRESH_PC.filter((row) => row.providerId !== "openai"),
      inventoryRow({ providerId: "openai", label: "OpenAI", readiness: "ready" }),
    ]).inventory as never,
  })
  assert.equal(withKey.state, "connection")
  if (withKey.state !== "connection") return
  assert.equal(withKey.selected.providerId, "openai")
  assert.equal(withKey.selected.harnessId, "codex")
  const described = describeCodevalancheStudioStartHarness(withKey, en)
  assert.equal(described.canSend, true)
  assert.equal(described.label, "OpenAI")
  // The composer's harness chips still read only CLIs that are themselves ready.
  assert.equal(listCodevalancheStudioHarnessAvailability(withKey).get("codex")?.ready, false)

  const fresh = describeCodevalancheStudioStartHarness(
    selectCodevalancheStudioStartHarness({ loaded: true, inventory: inventoryBody(FRESH_PC).inventory as never }),
    en,
  )
  assert.equal(fresh.canSend, false)
  assert.doesNotMatch(`${fresh.label} ${fresh.detail}`, /macOS/)
})

test("R3-7: one press sends — the seeded text is sent once, only as typed, only in its conversation, only while fresh", () => {
  const stored = new Map<string, string>()
  const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) }, removeItem: (key: string) => { stored.delete(key) } }
  const nowMs = Date.parse(NOW)
  assert.equal(armCodevalancheStudioComposerSendOnOpen({ storage, workspaceId: "ws_1", conversationId: "draft", prompt: "Explain this project", nowMs }), true)
  const token = readCodevalancheStudioComposerSendOnOpenToken(stored.get(CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY))
  assert.ok(token)
  const decide = (patch: Partial<Parameters<typeof decideCodevalancheStudioComposerSendOnOpen>[0]>) =>
    decideCodevalancheStudioComposerSendOnOpen({ token, workspaceId: "ws_1", conversationId: "draft", body: "Explain this project", canSubmit: true, nowMs, ...patch })

  assert.equal(decide({}), "send")
  assert.equal(decide({ canSubmit: false }), "wait", "the composer's own gate decides when")
  assert.equal(decide({ body: "" }), "wait", "the draft lands a beat after the composer mounts")
  assert.equal(decide({ body: "Explain this project, please" }), "discard", "edited text is the person's again")
  assert.equal(decide({ workspaceId: "ws_2" }), "ignore")
  assert.equal(decide({ conversationId: "c_other" }), "ignore")
  assert.equal(decide({ nowMs: nowMs + 10 * 60_000 }), "discard", "a send that could not happen then never fires later")

  // A workspace alone proves neither which words were sent nor which checkout was chosen.
  const legacy = readCodevalancheStudioComposerSendOnOpenToken("ws_9")
  assert.equal(legacy, null)
  for (const canSubmit of [false, true]) {
    assert.equal(decide({ token: legacy, workspaceId: "ws_9", conversationId: "x", body: "hi", canSubmit }), "ignore")
  }
  assert.equal(decide({ token: legacy, workspaceId: "ws_9", conversationId: "x", body: "  " }), "ignore")

  const pending = () => pendingCodevalancheStudioComposerSendOnOpen(storage, CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY)
  const first = pending()
  assert.ok(first)
  assert.equal(armCodevalancheStudioComposerSendOnOpen({ storage, workspaceId: "ws_1", conversationId: "draft", prompt: "Replacement", nowMs }), true)
  assert.equal(first.consume(), false, "an older observation cannot consume the replacement")
  const replacement = pending()
  assert.equal(replacement?.token.prompt, "Replacement")
  assert.equal(replacement?.consume(), true)
  assert.equal(replacement?.consume(), false)

  // One key, spelled the same in both places (the storage census reads the panel).
  const panel = readFileSync(path.join(REPO_ROOT, "app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts"), "utf8")
  assert.ok(panel.includes(`const COMPOSER_SUBMIT_AFTER_ADOPT_KEY = "${CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY}"`))
  // Both first-run doors arm it.
  assert.match(readFileSync(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioShell.tsx"), "utf8"), /sendOnOpen: true/)
  assert.match(readFileSync(path.join(REPO_ROOT, "app/studio/_components/onboarding/codevalancheOnboardingActions.ts"), "utf8"), /sendOnOpen: true/)
})

// ---------------------------------------------------------------------------
// R3-10 · "Choose a folder" goes to Project
// ---------------------------------------------------------------------------

test("R3-10: 'Choose a folder' on the last slide jumps to the Project slide, not one slide back", () => {
  const jumps: string[] = []
  let backs = 0
  const tree = renderCardTree({
    slideId: "task",
    handlers: { onJump: (slideId: unknown) => { jumps.push(String(slideId)) }, onBack: () => { backs += 1 } },
  })
  ;(findByTestId(tree, "codevalanche-onboarding-task-back")!.props as { onClick: () => void }).onClick()
  assert.deepEqual(jumps, ["project"])
  assert.equal(backs, 0)
  // And the machine lands there: from the task slide, a jump to project is the
  // Project slide, where "back" would have been Import.
  const onTask = advanceCodevalancheOnboarding({ progress: createCodevalancheOnboardingProgress(), action: "jump", targetSlideId: "task", now: NOW }).progress
  assert.equal(advanceCodevalancheOnboarding({ progress: onTask, action: "jump", targetSlideId: "project", now: NOW }).progress.currentStepId, "project")
  assert.equal(advanceCodevalancheOnboarding({ progress: onTask, action: "back", now: NOW }).progress.currentStepId, "import")
})

// ---------------------------------------------------------------------------
// R3-12 · one way back
// ---------------------------------------------------------------------------

test("R3-12: 'Finish setup' shows after 'Set up later' while nothing can run, and never nags a working setup", () => {
  const offer = (patch: Partial<Parameters<typeof shouldOfferCodevalancheOnboardingFinishSetup>[0]>) =>
    shouldOfferCodevalancheOnboardingFinishSetup({ isDesktop: true, walkOpen: false, status: "dismissed", aiReady: false, ...patch })
  assert.equal(offer({}), true)
  assert.equal(offer({ aiReady: true }), false, "an AI is connected")
  assert.equal(offer({ aiReady: null }), false, "unknown is not 'nothing works'")
  assert.equal(offer({ status: "completed" }), false)
  assert.equal(offer({ status: "not_started" }), false)
  assert.equal(offer({ walkOpen: true }), false)
  assert.equal(offer({ isDesktop: false }), false)

  const menu = readFileSync(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioSidebarAccountMenu.tsx"), "utf8")
  assert.match(menu, /<CodevalancheStudioSidebarSetupNotice \/>/)
  const entry = readFileSync(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioSidebarSetupNotice.tsx"), "utf8")
  assert.match(entry, /requestCodevalancheOnboardingWalkAt\("models"\)/)
})

test("every sentence this lane added is a declared key with a real value in English", () => {
  for (const key of [
    "studio.onboarding.models.status.toolNotInstalled",
    "studio.onboarding.models.action.install",
    "studio.onboarding.models.installFailed",
    "studio.onboarding.models.installedFinishSignIn",
    "studio.onboarding.models.installed",
    "studio.onboarding.models.signInFailed",
    "studio.onboarding.models.status.keyNeedsTool",
    "studio.onboarding.models.status.keyNotForChat",
    "studio.onboarding.verify.failed.needsTool",
    "studio.onboarding.models.detected.body",
    "studio.onboarding.task.needsModel",
    "studio.onboarding.connectAi",
    "studio.onboarding.finishSetup",
    "studio.onboarding.finishSetupHint",
    "studio.composer.noModel.notice",
    "studio.start.harness.checking",
    "studio.start.harness.notReady",
    "studio.start.harness.notReadyDetail",
    "studio.start.harness.none",
    "studio.start.harness.noneDetail",
  ]) {
    assert.ok(KEYS.has(key), `${key} is not declared`)
    assert.notEqual(en(key, { tool: "Claude Code", provider: "OpenAI", reason: "x", name: "Codex" }), key, `${key} has no English value`)
  }
})

// ---------------------------------------------------------------------------
// A tiny element walker: the REAL card, rendered to React elements, so a
// button's own onClick can be pressed without a DOM.
// ---------------------------------------------------------------------------

function renderCardTree(input: Parameters<typeof buildOnboardingCardProps>[0]): ReactElement {
  const Card = loadOnboardingCard() as unknown as (props: Record<string, unknown>) => ReactElement
  return expand(createElement(Card as never, buildOnboardingCardProps(input) as never))
}

/** Expands function components (the cards use no hooks on these paths). */
function expand(node: unknown): ReactElement {
  if (!isValidElement(node)) return node as ReactElement
  const element = node as ReactElement<Record<string, unknown>>
  if (typeof element.type === "function" && !isHookComponent(element.type)) {
    return expand((element.type as (props: unknown) => unknown)(element.props))
  }
  const children = element.props.children
  return {
    ...element,
    props: {
      ...element.props,
      children: Array.isArray(children) ? children.map(expand) : expand(children),
    },
  } as ReactElement
}

function isHookComponent(type: unknown): boolean {
  // The API-key form keeps its own input state; it is not on these paths.
  return typeof type === "function" && /useState|useEffect|useRef/.test(Function.prototype.toString.call(type))
}

function findByTestId(node: unknown, testId: string): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByTestId(child, testId)
      if (found) return found
    }
    return null
  }
  if (!isValidElement(node)) return null
  const element = node as ReactElement<Record<string, unknown>>
  if (element.props.testId === testId || element.props["data-testid"] === testId) return element
  return findByTestId(element.props.children, testId)
}
