/**
 * W7-CONT-LOCAL (wave 7, stage 3): "Continue locally?" when the cloud provider
 * of this conversation fails.
 *
 * The offer is a QUESTION, never an action taken for the person:
 * - it appears only when the run's provider was down (an outage, a 5xx, an
 *   overloaded service, the network gone -- `isCodevalancheCloudProviderOutage`),
 *   or a typed subscription limit; never for a sign-in problem or the person's own stop;
 * - only when the failed model was a cloud one and a local model is configured
 *   AND runnable on this PC (the same "runnable" the composer's admission
 *   applies, `isCodevalancheDesktopRunnableLocalChatModel`), with a harness that
 *   can execute it; otherwise nothing is said;
 * - only while the signed remote kill switch has not turned `continueLocal` off.
 *
 * Accepting selects that local model for THIS conversation, through the same
 * selection the model picker makes. The next turn then runs on the local
 * engine and the existing handoff (`app/api/codevalanche-desktop/agent/_conversationHandoff.ts`)
 * carries the conversation's context to it -- the destination changed, so the
 * preparer builds the plan as for any other switch. The failed message is
 * already back in the composer; the person sends it when they choose.
 */

import { classifyCodevalancheModelSelection } from "../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheCloudProviderOutage } from "../../../lib/agent/codevalancheCloudProviderOutage.ts"
import { isCodevalancheUsageLimitFailureCode } from "../../../lib/agent/codevalancheUsageLimitFailureCodes.ts"
import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { isCodevalancheDesktopLocalAiProvider } from "../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"
import { isCodevalancheStudioModelHarnessExecutable } from "./codevalancheStudioModelPickerCatalog.ts"
import { isCodevalancheDesktopRunnableLocalChatModel } from "./containers/studioChatModelRouting.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

/** The desktop route that answers whether the offer may be shown. */
const CODEVALANCHE_CONTINUE_LOCAL_GATE_PATH = codevalancheRoutePath("/api/codevalanche-desktop/local-ai/continue")

export type CodevalancheContinueLocalFailure = Readonly<{
  workspaceId: string
  conversationId: string
  /** The model the failed turn ran on, as the draft named it. */
  failedModelId: string
  /** Exact failed run, when the server admitted it. */
  runId?: string | null
  failedReason?: string | null
  message?: string | null
}>

function isLocalModelId(modelId: string): boolean {
  const selection = classifyCodevalancheModelSelection(modelId)
  return selection.kind === "qualified" && isCodevalancheDesktopLocalAiProvider(selection.driverId)
}

function isCloudModelId(modelId: string): boolean {
  const selection = classifyCodevalancheModelSelection(modelId)
  return selection.kind === "qualified" && !isCodevalancheDesktopLocalAiProvider(selection.driverId)
}

/** Cloud outages and explicit quota failures qualify; prose alone never proves quota. */
export function isCodevalancheContinueLocalFailure(failure: Pick<CodevalancheContinueLocalFailure, "failedModelId" | "failedReason" | "message">): boolean {
  const selection = classifyCodevalancheModelSelection(failure.failedModelId)
  const quota = selection.kind === "qualified" && ["codex", "anthropic-cli"].includes(selection.driverId)
    && isCodevalancheUsageLimitFailureCode(failure.failedReason)
  return isCloudModelId(failure.failedModelId)
    && (quota || isCodevalancheCloudProviderOutage({ failedReason: failure.failedReason, message: failure.message }))
}

/**
 * The local model the offer names: the first option, in the picker's own
 * order, that is local, runnable on this PC and executable by a harness here.
 * Null when there is none -- and then nothing is offered.
 */
export function resolveCodevalancheContinueLocalCandidate(
  options: readonly CodevalancheChatModelOption[],
): CodevalancheChatModelOption | null {
  for (const option of options) {
    if (!option?.id || option.storedOnly || option.localLaunch === "not_admitted" || option.harnessBindingUnavailable) continue
    if (!isLocalModelId(option.id)) continue
    if (!isCodevalancheDesktopRunnableLocalChatModel(option, option.id)) continue
    if (!isCodevalancheStudioModelHarnessExecutable(option)) continue
    return option
  }
  return null
}

export type CodevalancheContinueLocalOffer = Readonly<{
  workspaceId: string
  conversationId: string
  failedModelId: string
  localModel: CodevalancheChatModelOption
}>

/** The whole decision, pure: what to offer for this failure, or null for silence. */
export function decideCodevalancheContinueLocalOffer(input: {
  failure: CodevalancheContinueLocalFailure
  options: readonly CodevalancheChatModelOption[]
  gateEnabled: boolean
}): CodevalancheContinueLocalOffer | null {
  if (!input.gateEnabled) return null
  if (!isCodevalancheContinueLocalFailure(input.failure)) return null
  const localModel = resolveCodevalancheContinueLocalCandidate(input.options)
  if (!localModel) return null
  return {
    workspaceId: input.failure.workspaceId,
    conversationId: input.failure.conversationId,
    failedModelId: input.failure.failedModelId,
    localModel,
  }
}

// The run lifecycle announces a qualifying failure; the chat panel of that
// conversation listens. A module-level channel: the lifecycle has no React
// tree of its own to put state in.
type Listener = (failure: CodevalancheContinueLocalFailure) => void
const listeners = new Set<Listener>()

/** Called by the run lifecycle when a turn failed; silent unless it is an outage on a cloud model. */
export function announceCodevalancheContinueLocalFailure(failure: CodevalancheContinueLocalFailure): boolean {
  if (!isCodevalancheContinueLocalFailure(failure)) return false
  for (const listener of [...listeners]) {
    try { listener(failure) } catch { /* a listener never breaks the run's failure path */ }
  }
  return true
}

export function subscribeCodevalancheContinueLocalFailure(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Asks the desktop server whether the offer may be shown (the signed remote
 * kill switch). Any failure to answer means no offer: it is a suggestion, and
 * staying silent is always safe.
 */
export async function readCodevalancheContinueLocalGate(fetchImpl: typeof fetch = codevalancheRouteFetch): Promise<boolean> {
  try {
    const response = await fetchImpl(CODEVALANCHE_CONTINUE_LOCAL_GATE_PATH, { method: "GET", cache: "no-store" })
    if (!response.ok) return false
    const payload = await response.json().catch(() => null) as { enabled?: unknown } | null
    return payload?.enabled === true
  } catch {
    return false
  }
}
