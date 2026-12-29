"use client"

import { readCodevalancheDesktopLocalAiReply } from "@/lib/ui/settings/codevalancheDesktopLocalAiReply.ts"
import { readCreatedProject, readSampleProject, sampleProjectRequest } from "../../../../lib/generated/contracts/workspace-routes/project-reads.ts"
import {
  CODEVALANCHE_ONBOARDING_INVENTORY_DEADLINE_MS,
  CODEVALANCHE_ONBOARDING_READ_DEADLINE_MS,
  CODEVALANCHE_ONBOARDING_USAGE_BUDGET_MS,
  readCodevalancheOnboardingJsonWithin,
} from "@/lib/desktop/onboarding/codevalancheOnboardingDeadline"
import { codevalancheWorkspaceNameFromFolder } from "@/lib/codevalanche/workspace/workspaceFolderName"
import type { CodevalancheOnboardingTarget } from "@/lib/desktop/onboarding/codevalancheOnboardingTargets"
import { CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT } from "../codevalancheStudioNavigationEvents"
import { CODEVALANCHE_DESKTOP_FIRST_RUN_STARTER_MODEL_ID } from "@/lib/desktop/codevalancheDesktopFirstRunPath"
import {
  CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN,
  CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN,
} from "@/lib/desktop/local-models/codevalancheDesktopLocalAiRouteAction"
import {
  pickCodevalancheDesktopWorkspaceFolderFromGlobal,
  type CodevalancheDesktopWorkspacePickerResult,
} from "@/lib/desktop/codevalancheDesktopModeClient"
import {
  isCodevalancheDesktopSecureSecretsAvailable,
  listCodevalancheDesktopSecretRefsFromGlobal,
  setCodevalancheDesktopSecretFromGlobal,
} from "@/lib/desktop/codevalancheDesktopSecretsClient"
import {
  createEmptyCodevalancheOnboardingImportEvidence,
  type CodevalancheOnboardingImportEvidence,
} from "@/lib/desktop/onboarding/codevalancheOnboardingImport"
import {
  CODEVALANCHE_DESKTOP_IMPORT_AUTOSYNC_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_RUN_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT,
  CODEVALANCHE_DESKTOP_IMPORT_STATUS_ENDPOINT,
  normalizeCodevalancheDesktopImportAutosyncResponse,
  normalizeCodevalancheDesktopImportRunResponse,
  normalizeCodevalancheDesktopImportSourcesPayload,
  normalizeCodevalancheDesktopImportStatusPayload,
  readImportOverview,
} from "@/app/studio/settings/_components/codevalancheDesktopImportSectionModel"
import { withCodevalancheLinkedClaudeSignIn, withCodevalancheLinkedCodexSignIn } from "@/lib/desktop/onboarding/codevalancheOnboardingLinkedAccounts"
import type {
  CodevalancheOnboardingModelPathId,
  CodevalancheOnboardingVerificationReading,
} from "@/lib/desktop/onboarding/codevalancheOnboardingModelPath"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "@/lib/codevalanche/workspace/workspaceConversationTypes"
import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { readCodevalancheCodexSignInLink } from "@/lib/desktop/codevalancheCodexSignInLink"
import { readCodevalancheServiceFailureKey } from "@/lib/localization/codevalancheLocalizedFailure.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { presentCodevalancheDesktopLocalAiError } from "../../../../lib/ui/settings/codevalancheDesktopLocalAiErrorPresentation.ts"

import { seedCodevalancheStudioFirstRunComposerDraft } from "../codevalancheStudioFirstRunPromptSeed"
import { fetchStudioWorkspaceComposerDraft } from "../containers/studioDurableUiStateClient.ts"
import { isEmptyStudioUiComposerDraft } from "../../../../lib/codevalanche/studio/studioUiStateDocument.ts"
import type { CodevalancheStudioFirstRunModelBinding } from "../codevalancheStudioComposerFirstRun.ts"
import type { StudioComposerDraftStorageSubject } from "../containers/studioComposerDraftStorage"
import { readSignInCommand } from "../../../../lib/generated/contracts/cli-account-display.ts"
import { codevalancheDesktopLocalAiRequests, codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * What each target actually does, expressed as calls to Codevalanche's OWN doors.
 *
 * Nothing in this file implements a feature. Sign-in is the harness auth route
 * the settings panel already posts to; the model install is the Local AI
 * route's `pull` action; opening Settings is the `codevalanche-studio-open-settings`
 * event the Studio shell already listens for; pairing is the mobile bridge's
 * own `openPairing`. If a door did not already exist, the corresponding target
 * would not exist either — that is the rule that keeps this feature from
 * growing a second implementation of anything.
 *
 * EVERY ACTION RETURNS A TYPED RESULT rather than throwing. A sign-in that
 * fails during onboarding is a sentence on the step, not an error boundary over
 * the whole walk: the user is nine steps into meeting the product and the worst
 * possible answer is a blank panel.
 */

export type CodevalancheOnboardingActionResult = {
  readonly ok: boolean
  readonly message: string | null
}

const FAILED = (message: string): CodevalancheOnboardingActionResult => ({ ok: false, message })
const DONE: CodevalancheOnboardingActionResult = { ok: true, message: null }

/**
 * Opens Settings at an exact section and, when the target names one, scrolls to
 * an exact element.
 *
 * The scroll is deferred by two animation frames rather than run immediately:
 * the settings section it targets is lazily mounted, so a synchronous
 * `scrollIntoView` would run against a DOM that does not contain the element
 * yet and would silently do nothing — the failure the targets test exists to
 * prevent, reintroduced at the last possible moment.
 */
export function openCodevalancheOnboardingSettingsTarget(target: CodevalancheOnboardingTarget): void {
  if (typeof window === "undefined" || !target.settingsSection) return
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, {
    detail: { section: target.settingsSection },
  }))
  const anchor = target.settingsAnchorTestId
  if (!anchor) return
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      document.querySelector(`[data-testid="${anchor}"]`)
        ?.scrollIntoView({ block: "start", behavior: "smooth" })
    })
  })
}

/**
 * Starts the harness's own sign-in.
 *
 * Codevalanche posts `action: "login"` and the harness takes it from there — a
 * browser flow for Claude Code, the app-server's flow for Codex. Codevalanche never
 * sees the credential, which is why this function has no success payload to
 * inspect: the answer arrives later, as a changed inventory row, and the step
 * re-reads for it rather than believing this response.
 */
export async function startCodevalancheOnboardingHarnessSignIn(
  harnessId: "claude-code" | "codex",
  fetchImpl: typeof fetch = codevalancheRouteFetch,
): Promise<CodevalancheOnboardingActionResult & { readonly authUrl: string | null }> {
  const path = harnessId === "claude-code"
    ? codevalancheRoutePath("/api/codevalanche-desktop/claude/auth")
    : codevalancheRoutePath("/api/codevalanche-desktop/codex/auth")
  const tool = harnessId === "claude-code" ? "Claude Code" : "Codex"
  try {
    const response = await fetchImpl(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "login" }),
    })
    const body = readSignInCommand(await response.json().catch(() => null))
    if (!response.ok || body.ok === false) {
      return { ...FAILED(describeCodevalancheOnboardingSignInFailure(tool, body.message || body.error)), authUrl: null }
    }
    // Codex answers with the ChatGPT sign-in page it opened. The walk used to
    // drop it and rely on a hidden, detached process opening the browser by
    // itself (R3 F6); Settings has always opened it. Only the OpenAI authorize
    // page is accepted — the one guard Settings applies too.
    return { ...DONE, authUrl: readCodevalancheCodexSignInLink(body.authUrl) }
  } catch {
    return { ...FAILED(studioT("studio.remaining.onboarding.actionFailedWithoutReason")), authUrl: null }
  }
}

/**
 * A sign-in that did not start, in plain words (R3 F2). The routes answer with
 * a sentence when they have one and a code when they do not —
 * `process_launch_executable_invalid` is what a new user met for "Claude Code
 * is not installed". A code never reaches the walk: the one Codevalanche can
 * explain becomes that explanation, and the rest a sentence naming the tool.
 */
export function describeCodevalancheOnboardingSignInFailure(tool: string, raw: string | null | undefined): string {
  const text = raw?.trim() ?? ""
  if (/process_launch_executable_invalid|ENOENT|executable_not_found|not[_ ]installed/iu.test(text)) {
    return studioT("studio.onboarding.models.status.toolNotInstalled", { tool })
  }
  // Report #8: the tool's own sentence is English whatever the reader's
  // language, so it never becomes the sentence the walk shows.
  return studioT("studio.onboarding.models.signInFailed", { tool })
}

/**
 * Starts the starter model download through the canonical Local AI action.
 *
 * `pull` is the same action the Local Models settings section posts, against
 * the same model id the canonical first-run path names — so a download started
 * here is the job Settings ▸ Local Models lists under "Downloading", with its
 * progress, Pause and Cancel. One download, one owner.
 *
 * THE SAME CONSENT AS SETTINGS (R3 F5, lot C · C2). The route refuses a
 * download that does not carry the download confirmation, and an engine start
 * that does not carry the engine confirmation. The Settings row has always sent
 * both on the press of its Download button; the walk sent neither, so its
 * Download answered 400 and put `missing_local_ai_model_download_confirmation`
 * on the card, and no download ever started from here. The walk's press is the
 * same explicit act — the row names the size and the RAM beside the button — so
 * it carries the same tokens, and like the Settings row it starts the engine
 * first unless the last reading said it was already answering.
 */
export async function startCodevalancheOnboardingLocalModelInstall(
  fetchImpl: typeof fetch = codevalancheRouteFetch,
  options: { readonly engineAvailable?: boolean; readonly modelId?: string } = {},
): Promise<CodevalancheOnboardingActionResult> {
  try {
    if (options.engineAvailable !== true) {
      const engine = await postCodevalancheOnboardingLocalAiAction(fetchImpl, {
        action: "install_engine",
        confirmationToken: CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN,
      })
      if (!engine.ok) return FAILED(describeCodevalancheOnboardingLocalAiRefusal(engine.body))
    }
    const pull = await postCodevalancheOnboardingLocalAiAction(fetchImpl, {
      action: "pull",
      modelId: options.modelId ?? CODEVALANCHE_DESKTOP_FIRST_RUN_STARTER_MODEL_ID,
      confirmationToken: CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN,
    })
    if (!pull.ok) return FAILED(describeCodevalancheOnboardingLocalAiRefusal(pull.body))
    return DONE
  } catch (error) {
    return FAILED(presentCodevalancheDesktopLocalAiError(error))
  }
}

/**
 * What the walk says once the download is under way: that it continues, and
 * where it can be followed (and paused or cancelled) once the walk is closed —
 * Settings › Local Models, under its own name in the person's language.
 */
export function describeCodevalancheOnboardingDownloadStarted(): string {
  return studioT("studio.onboarding.models.downloadStartedFollow", {
    section: settingsT("settings.localModels.title"),
  })
}

type CodevalancheOnboardingLocalAiBody = ReturnType<typeof readCodevalancheDesktopLocalAiReply>

async function postCodevalancheOnboardingLocalAiAction(
  fetchImpl: typeof fetch,
  body: Record<string, string>,
): Promise<{ readonly ok: boolean; readonly body: CodevalancheOnboardingLocalAiBody }> {
  const { path, method } = codevalancheDesktopLocalAiRequests.POST()
  const response = await fetchImpl(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const parsed = readCodevalancheDesktopLocalAiReply(await response.json().catch(() => null))
  return { ok: response.ok && parsed.ok !== false && parsed.action?.ok !== false, body: parsed }
}

/** The same localized refusal as the Local Models settings surface. */
function describeCodevalancheOnboardingLocalAiRefusal(body: CodevalancheOnboardingLocalAiBody): string {
  return presentCodevalancheDesktopLocalAiError(body)
}

/**
 * Opens the system folder picker through Codevalanche's OWN bridge helper.
 *
 * `pickCodevalancheDesktopWorkspaceFolderFromGlobal` is the same call the rest of the
 * Studio uses, and it returns the picker's signed result rather than a bare
 * string — which matters because the folder eventually reaches a route that
 * verifies the native picker chose it. Rolling a `window.codevalancheDesktop` read
 * here would have produced a path with no proof attached.
 *
 * A cancelled pick and an absent bridge are the same outcome from the step's
 * point of view: no folder was chosen, and the live check still says so.
 */
export async function pickCodevalancheOnboardingProjectFolder(): Promise<CodevalancheDesktopWorkspacePickerResult> {
  return pickCodevalancheDesktopWorkspaceFolderFromGlobal()
}

// ---------------------------------------------------------------------------
// The verify slide's probe
// ---------------------------------------------------------------------------

/**
 * Asks the chosen path for a LIVE answer and hands the raw bodies to
 * `resolveCodevalancheOnboardingVerification`, which decides what they mean.
 *
 * Each path reads the same route Settings reads to say "connected", after the
 * same `refresh` that Settings posts for its own re-check — so the walk's tick
 * and the Settings tick can never disagree about the same machine. Usage is a
 * bonus line: a usage route that fails costs the quota sentence, never the
 * verdict.
 *
 * THE VERDICT NEVER WAITS FOR THE BONUS LINE (14 Nov 2026). The usage route
 * was awaited beside the sign-in read, and on the reference system it answers
 * in 2 s typically and in minutes at worst, while the sign-in read answers
 * under a second: the tick sat on "Checking" for as long as the quota took.
 * The reading now returns the moment the sign-in answers. A quota that has
 * already arrived rides along; one that has not is handed over later through
 * `onUsage`, and is dropped after `usageBudgetMs`.
 *
 * EVERY READ HAS A DEADLINE. A route that never answers used to leave the
 * slide on "Checking" for ever; now it is a timed-out reading, which the slide
 * already tells as "the answer took too long" beside "Check again".
 */
export async function probeCodevalancheOnboardingModelPath(input: {
  readonly pathId: CodevalancheOnboardingModelPathId
  readonly apiKeyProviderId: string
  /**
   * Whether the program that runs this key is installed, as the walk's
   * inventory read it. Carried into the reading so a key nothing here can run
   * is never ticked (R3 F3). Not a request: the inventory was already read.
   */
  readonly apiKeyRunnerInstalled?: boolean
  readonly fetchImpl?: typeof fetch
  /** Called at most once, with a quota that arrived after the verdict. */
  readonly onUsage?: (usage: unknown) => void
  readonly deadlineMs?: number
  readonly inventoryDeadlineMs?: number
  readonly usageBudgetMs?: number
}): Promise<CodevalancheOnboardingVerificationReading> {
  const fetchImpl = input.fetchImpl ?? codevalancheRouteFetch
  const observedAt = new Date().toISOString()
  const deadlineMs = input.deadlineMs ?? CODEVALANCHE_ONBOARDING_READ_DEADLINE_MS
  const inventoryDeadlineMs = input.inventoryDeadlineMs ?? CODEVALANCHE_ONBOARDING_INVENTORY_DEADLINE_MS
  const usageBudgetMs = input.usageBudgetMs ?? CODEVALANCHE_ONBOARDING_USAGE_BUDGET_MS
  const readJson = (path: string, init?: RequestInit, limitMs: number = deadlineMs): Promise<unknown> =>
    readCodevalancheOnboardingJsonWithin(fetchImpl, path, { cache: "no-store", ...init }, limitMs)
  /**
   * The quota, without making anyone wait for it: whatever has arrived by the
   * time the sign-in read settles is returned with the reading, and a later
   * answer goes to `onUsage`.
   */
  const withUsage = async <T,>(verdict: Promise<T>): Promise<{ readonly value: T; readonly usage: unknown }> => {
    const pending = Symbol("pending")
    let settled: unknown = pending
    const usage = readJson(codevalancheRoutePath("/api/codevalanche-desktop/usage"), undefined, usageBudgetMs)
      .catch(() => null)
      .then((body) => { settled = body; return body })
    const value = await verdict
    // One turn of the queue, so a quota that answered in the same breath as
    // the sign-in read is part of the reading rather than a second render.
    await Promise.resolve()
    if (settled !== pending) return { value, usage: settled }
    if (input.onUsage) void usage.then((body) => { if (body !== null) input.onUsage?.(body) })
    return { value, usage: null }
  }
  try {
    switch (input.pathId) {
      case "claude": {
        const { value: claudeAuth, usage } = await withUsage(readJson(codevalancheRoutePath("/api/codevalanche-desktop/claude/auth"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "refresh" }),
        }).then((body) => withCodevalancheLinkedClaudeSignIn(body, readJson)))
        return { pathId: "claude", observedAt, claudeAuth, usage }
      }
      case "codex": {
        const { value: codexAuth, usage } = await withUsage(readJson(codevalancheRoutePath("/api/codevalanche-desktop/codex/auth"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "refresh" }),
        }).then((body) => withCodevalancheLinkedCodexSignIn(body, readJson)))
        return { pathId: "codex", observedAt, codexAuth, usage }
      }
      case "api_key": {
        const providerStatus = await readJson(`${codevalancheRoutePath("/api/codevalanche-desktop/providers/status")}?providerId=${encodeURIComponent(input.apiKeyProviderId)}`)
        return {
          pathId: "api_key",
          observedAt,
          providerStatus,
          apiKeyProviderId: input.apiKeyProviderId,
          ...(typeof input.apiKeyRunnerInstalled === "boolean" ? { apiKeyRunnerInstalled: input.apiKeyRunnerInstalled } : {}),
        }
      }
      case "local": {
        const localAi = await readJson(codevalancheDesktopLocalAiRequests.GET().path)
        return { pathId: "local", observedAt, localAi }
      }
      case "gemini":
      case "kimi":
      case "zcode": {
        // A CLI Codevalanche does not sign in itself is proven by a LIVE
        // inventory read — the same rows Settings › AI Providers lists.
        const inventory = await readJson(`${codevalancheRoutePath("/api/codevalanche-desktop/providers/inventory")}?fresh=1`, undefined, inventoryDeadlineMs)
        return { pathId: input.pathId, observedAt, inventory }
      }
    }
  } catch (error) {
    return { pathId: input.pathId, observedAt, transportError: describeError(error), transportCause: describeCodevalancheOnboardingCause(error) }
  }
}

// ---------------------------------------------------------------------------
// The API-key path
// ---------------------------------------------------------------------------

/** Provider ids with a key in the keychain, null when there is no keychain to ask, "failed" when it could not be read. */
export async function readCodevalancheOnboardingStoredSecretProviderIds(): Promise<readonly string[] | null | "failed"> {
  if (!isCodevalancheDesktopSecureSecretsAvailable()) return null
  const result = await listCodevalancheDesktopSecretRefsFromGlobal()
  return result.ok ? result.secrets.map((secret) => secret.providerId) : "failed"
}

/**
 * Stores the key through the same encrypted bridge the Settings provider card
 * uses. The value is handed to the bridge and dropped; nothing here keeps it.
 */
export async function saveCodevalancheOnboardingApiKey(
  providerId: string,
  value: string,
): Promise<CodevalancheOnboardingActionResult> {
  const trimmed = value.trim()
  if (!trimmed) return FAILED(studioT("studio.onboarding.models.apiKey.saveEmpty"))
  const result = await setCodevalancheDesktopSecretFromGlobal(providerId, trimmed)
  return result.ok
    ? DONE
    : FAILED(studioT("studio.onboarding.models.apiKey.saveFailed", {
      reason: describeCodevalancheOnboardingSecretFailure(result.error),
    }))
}

/**
 * The secrets bridge answers refusals with machine tokens (`secure_secrets_unavailable`
 * and friends), not sentences. Interpolating one straight into "The key could not be
 * stored: {reason}" produced a half-Romanian sentence for a Romanian user, which is the
 * exact defect this function exists to prevent. Tokens the bridge itself defines get a
 * declared key; anything else is the host's own message and is shown as it arrived,
 * because inventing a translation for text we did not author would be worse.
 */
function describeCodevalancheOnboardingSecretFailure(error: string | null | undefined): string {
  switch (error) {
    case "secure_secrets_unavailable":
      return studioT("studio.onboarding.models.apiKey.reason.noKeychain")
    case "secret_bridge_failed":
      return studioT("studio.onboarding.models.apiKey.reason.bridgeFailed")
    case "secret_set_failed":
      return studioT("studio.onboarding.models.apiKey.reason.writeFailed")
    default:
      return describeCodevalancheOnboardingCause(error)
  }
}

// ---------------------------------------------------------------------------
// The project slide
// ---------------------------------------------------------------------------

export type CodevalancheOnboardingWorkspaceRegistration =
  | { readonly ok: true; readonly workspaceId: string; readonly name: string; readonly rootDir: string }
  | { readonly ok: false; readonly message: string }

/**
 * Registers a folder as a project through the SAME door the Studio's own
 * "Open folder" uses, with the same body. The workspace list is the Studio's;
 * onboarding only adds a row to it.
 */
export async function registerCodevalancheOnboardingWorkspace(
  rootDir: string,
  fetchImpl: typeof fetch = codevalancheRouteFetch,
): Promise<CodevalancheOnboardingWorkspaceRegistration> {
  const name = codevalancheWorkspaceNameFromFolder(rootDir) || studioT("studio.onboarding.project.defaultWorkspaceName")
  try {
    const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche/workspaces"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        templateId: "general_code_project",
        fidelityMode: "close",
        primarySource: "src_prompt",
        brief: "",
        rootDir,
      }),
    })
    const payload = await readCreatedProject(response)
    if (!payload.ok) {
      // R3-9 (lane B4): with no reason from the server this read "The folder
      // could not be added: HTTP 500". A status code is not a reason.
      return {
        ok: false,
        // Report #8: the server's reason is English text; the reader gets a
        // sentence in their language and the reason stays in the server log.
        message: studioT(readCodevalancheServiceFailureKey(payload.error) ?? "studio.onboarding.project.registerFailedNoReason"),
      }
    }
    return { ok: true, workspaceId: payload.workspace.id, name, rootDir }
  } catch (error) {
    return { ok: false, message: studioT("studio.onboarding.project.registerFailed", { reason: describeCodevalancheOnboardingCause(error) }) }
  }
}

export type CodevalancheOnboardingSampleProjectResult =
  | { readonly ok: true; readonly path: string; readonly created: boolean }
  | { readonly ok: false; readonly kind: "refused" | "unavailable" | "invalid"; readonly message: string }

/**
 * The writer runs on the server, where there is no user language, so it names
 * its refusals (`parent_not_absolute`, `path_not_a_folder`, `write_failed`)
 * instead of writing sentences. The names become declared, translated
 * sentences here — the one place that knows what language the user reads.
 * A `detail` is the host's own filesystem message in English; report #8 keeps
 * it out of the sentence, which stays in the reader's language.
 */
function describeCodevalancheOnboardingSampleFailure(
  body: { reason?: unknown; path?: unknown; detail?: unknown } | null,
): string {
  switch (body?.reason) {
    case "parent_not_absolute":
      return studioT("studio.onboarding.project.sampleFailed.parentUnknown")
    case "path_not_a_folder":
      return studioT("studio.onboarding.project.sampleFailed.pathTaken", {
        path: typeof body.path === "string" ? body.path : "",
      })
    case "write_failed":
      // Report #8: the writer's detail is the host's English; it is not spliced in.
      return studioT("studio.onboarding.project.sampleFailed.writeFailed")
    default:
      return studioT("studio.remaining.onboarding.actionFailedWithoutReason")
  }
}

/** Creates (or finds) the sample project through the onboarding route. */
export async function createCodevalancheOnboardingSampleProject(
  fetchImpl: typeof fetch = codevalancheRouteFetch,
): Promise<CodevalancheOnboardingSampleProjectResult> {
  try {
    const response = await fetchImpl(codevalancheRoutePath(sampleProjectRequest.path), {
      method: sampleProjectRequest.method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sampleProjectRequest.body),
    })
    const body = await readSampleProject(response)
    if (!body.ok) {
      return {
        ok: false,
        kind: body.kind,
        message: describeCodevalancheOnboardingSampleFailure("reason" in body ? body : null),
      }
    }
    return body
  } catch {
    return { ok: false, kind: "unavailable", message: studioT("studio.remaining.onboarding.actionFailedWithoutReason") }
  }
}

// ---------------------------------------------------------------------------
// Import — the conversations other apps left on this computer
// ---------------------------------------------------------------------------

/**
 * Reads the two import routes the Settings › Import section reads, and folds
 * them into one evidence value for the import slide. A route that fails
 * reports as `failed` with the route's own reason; nothing is invented.
 */
export async function readCodevalancheOnboardingImportEvidence(
  fetchImpl: typeof fetch = codevalancheRouteFetch,
): Promise<CodevalancheOnboardingImportEvidence> {
  try {
    const [sourcesResponse, statusResponse] = await Promise.all([
      fetchImpl(CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT, { cache: "no-store" }),
      fetchImpl(CODEVALANCHE_DESKTOP_IMPORT_STATUS_ENDPOINT, { cache: "no-store" }),
    ])
    // One unreadable app or past run hides only itself; a refusal keeps its own reason.
    const read = async (response: Response, operation: "ImportSources" | "ImportStatus") => {
      const body: unknown = await response.json().catch(() => null)
      const overview = await readImportOverview({ ok: response.ok, status: response.status, json: async () => body }, operation)
      return overview?.data ?? body
    }
    const sources = normalizeCodevalancheDesktopImportSourcesPayload(await read(sourcesResponse, "ImportSources"))
    if (!sources.ok) return { ...createEmptyCodevalancheOnboardingImportEvidence(), state: "failed", error: describeCodevalancheOnboardingCause(sources.error) }
    const status = normalizeCodevalancheDesktopImportStatusPayload(await read(statusResponse, "ImportStatus"))
    return {
      state: "read",
      error: null,
      sources: sources.sources.map((source) => ({
        sourceId: source.sourceId,
        label: source.label,
        installed: source.installed,
        available: source.available,
        unavailableReason: source.unavailableReason,
        conversationCount: source.conversationCount,
      })),
      autosyncEnabled: status.ok ? status.status.autosyncEnabled : null,
      lastSyncBySource: status.ok ? status.status.lastSyncBySource : {},
    }
  } catch (error) {
    return { ...createEmptyCodevalancheOnboardingImportEvidence(), state: "failed", error: describeCodevalancheOnboardingCause(error) }
  }
}

/**
 * Runs an import for one source, or for every source when `sourceId` is
 * null. The message is one translated sentence built from the run summaries
 * the route returned — the counts are the route's, the words are ours.
 */
export async function runCodevalancheOnboardingImport(
  sourceId: string | null,
  sourceLabel: string | null,
  fetchImpl: typeof fetch = codevalancheRouteFetch,
): Promise<CodevalancheOnboardingActionResult> {
  try {
    const response = await fetchImpl(CODEVALANCHE_DESKTOP_IMPORT_RUN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sourceId ? { sourceId } : {}),
      cache: "no-store",
    })
    const normalized = normalizeCodevalancheDesktopImportRunResponse(await response.json().catch(() => null))
    if (!normalized.ok) return FAILED(studioT("studio.onboarding.import.failed", { reason: describeCodevalancheOnboardingCause(normalized.error) }))
    const failed = normalized.runs.find((run) => run.error)
    if (failed) return FAILED(studioT("studio.onboarding.import.failed", { reason: describeCodevalancheOnboardingCause(failed.error) }))
    const imported = normalized.runs.reduce((sum, run) => sum + run.conversationsImported + run.conversationsUpdated, 0)
    const source = sourceLabel ?? normalized.runs.map((run) => run.sourceId).join(", ")
    return { ok: true, message: studioT("studio.onboarding.import.imported", { imported, source }) }
  } catch (error) {
    return FAILED(studioT("studio.onboarding.import.failed", { reason: describeCodevalancheOnboardingCause(error) }))
  }
}

/** Turns background re-import on or off through the same route Settings uses. */
export async function setCodevalancheOnboardingImportAutosync(
  enabled: boolean,
  fetchImpl: typeof fetch = codevalancheRouteFetch,
): Promise<CodevalancheOnboardingActionResult> {
  try {
    const response = await fetchImpl(CODEVALANCHE_DESKTOP_IMPORT_AUTOSYNC_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
      cache: "no-store",
    })
    const normalized = normalizeCodevalancheDesktopImportAutosyncResponse(await response.json().catch(() => null), enabled)
    return normalized.ok ? DONE : FAILED(studioT("studio.onboarding.import.syncFailed", { reason: describeCodevalancheOnboardingCause(normalized.error) }))
  } catch (error) {
    return FAILED(studioT("studio.onboarding.import.syncFailed", { reason: describeCodevalancheOnboardingCause(error) }))
  }
}

// ---------------------------------------------------------------------------
// The first task
// ---------------------------------------------------------------------------

/**
 * Hands the prompt to the composer through the channel it already restores
 * from, then reports whether it was actually kept. Navigation is the host's.
 *
 * "Start this task" means start it: the composer sends the prompt once its
 * own gate opens, rather than waiting for a second press (R3 F7). The walk
 * only offers the button when a model can run (R3 F4).
 */
export async function seedCodevalancheOnboardingFirstTask(input: {
  readonly subject: StudioComposerDraftStorageSubject
  readonly workspaceId: string
  readonly prompt: string
  readonly modelBinding: CodevalancheStudioFirstRunModelBinding
  readonly isCurrent: () => boolean
}): Promise<CodevalancheOnboardingActionResult> {
  if (typeof input.modelBinding?.catalogGeneration !== "string" || !input.modelBinding.catalogGeneration) return FAILED(studioT("studio.composer.submit.chooseModelAgain"))
  // After restart the project's saved New task may not have reached this window yet.
  // The reader also returns null on failure. Only a confirmed empty slot is free.
  let confirmed = false
  const saved = await fetchStudioWorkspaceComposerDraft({
    workspaceId: input.workspaceId, conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
  }, () => { confirmed = true })
  if (!confirmed || (saved && !isEmptyStudioUiComposerDraft(saved)) || !input.isCurrent()) return FAILED(studioT("studio.onboarding.task.seedFailed"))
  const seeded = seedCodevalancheStudioFirstRunComposerDraft({
    subject: input.subject,
    workspaceId: input.workspaceId,
    conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
    prompt: input.prompt,
    sendOnOpen: true,
    modelBinding: input.modelBinding,
  })
  return seeded.ok ? DONE : FAILED(studioT("studio.onboarding.task.seedFailed"))
}

/**
 * The raw message of a thrown error. Only code reads it (the local model path
 * maps it to a known failure); it is never shown as a sentence.
 */
function describeError(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? error.message.trim()
    : studioT("studio.remaining.onboarding.actionFailedWithoutReason")
}

/**
 * Report #8 (new user): a failure in the walk reads in the reader's language.
 * Servers, tools and the browser answer in English, so their text is never
 * spliced into "The import failed: {reason}". The cause is told by the
 * failure's type instead: Codevalanche could not be reached, the answer took
 * too long, or something else went wrong on this computer.
 */
function describeCodevalancheOnboardingCause(failure: unknown): string {
  const name = failure instanceof Error ? failure.name : ""
  if (name === "TypeError") return studioT("studio.onboarding.cause.unreachable")
  if (name === "AbortError" || name === "TimeoutError") return studioT("studio.onboarding.cause.timedOut")
  return studioT("studio.onboarding.cause.unknown")
}
