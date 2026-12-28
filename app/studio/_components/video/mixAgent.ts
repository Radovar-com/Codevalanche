import { cleanup } from "../../../../lib/desktop/video/cleanup.ts"
import {
  MixAgentError, mixErrorCodes,
  type MixAgentBridge, type MixAgentOptions, type MixPreview, type MixText, type MixStudioChoice,
} from "../../../../lib/contracts/mix/agent.ts"
import { isMixCancelled, isMixText } from "../../../../lib/generated/contracts/mix-replies.ts"
import { isCodevalancheConnectionInstanceId } from "../../../../lib/ai/codevalancheConnectionIdentity.ts"
import { readCodevalancheDesktopModelsAuthoritySnapshot } from "../../../../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"

type DesktopHost = { codevalancheDesktop?: { windowControls?: Partial<MixAgentBridge> } }

function checkedInput(input: MixText): MixText {
  if (!input || typeof input !== "object" || Reflect.ownKeys(input).some(k =>
    k !== "kind" && k !== "prompt")) throw new MixAgentError("mix_post_invalid")
  const { kind, prompt } = input
  const limit = kind === "post" ? 3800 : 49_152
  if ((kind !== "montage" && kind !== "post") ||
      typeof prompt !== "string" || prompt.length > limit * 2 || Array.from(prompt).length > limit ||
      !prompt.trim() || /[\0\p{Cs}]|;base64,/iu.test(prompt)) {
    throw new MixAgentError("mix_post_invalid")
  }
  return { kind, prompt }
}

function checkedReply(kind: MixText["kind"], raw: unknown): string {
  const invalid = new MixAgentError("mix_post_invalid_reply")
  if (!isMixText(raw) || raw.length > 32_768 || raw.includes("\0")) throw invalid
  const text = raw.trim()
  let value
  try { value = JSON.parse(text) } catch { throw invalid }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid
  const keys = Object.keys(value).length
  if (kind === "montage") {
    if (keys !== 1 || !Array.isArray(value.operations) || value.operations.length > 64) throw invalid
  } else {
    const field = (s: unknown, limit: number) => typeof s === "string" && s.trim() &&
      !/[\0\p{Cs}]/u.test(s) && Array.from(s).length <= limit
    if (keys !== 2 || !field(value.title, 60) || !field(value.post, 1800)) throw invalid
  }
  // The caller must pass the unmodified JSON through parsePlan against its snapshot.
  return text
}

function failure(error: unknown) {
  const reason = error instanceof Error ? error.message : error
  const code = mixErrorCodes.find(code => code === reason)
  return new MixAgentError(code ?? "mix_post_unavailable")
}

// Studio publishes this presentation after its normal model discovery. Do not
// start a read, derive the account type from the driver, or forward the entry.
export function isMixApiChoice(choice: MixStudioChoice | null): boolean {
  if (!choice || (choice.driverId !== "anthropic" && choice.driverId !== "gemini")) return false
  const snapshot = readCodevalancheDesktopModelsAuthoritySnapshot()
  const response = snapshot?.presentation
  if (!snapshot || snapshot.answerError !== null || !response || response.configuredConnectionInventoryError) return false
  const inventory = response.configuredConnectionInventory
  if (inventory?.sources.apiKeys !== "current") return false
  const entry = inventory.entries.find(row => row.connectionId === choice.connectionId)
  return entry?.kind === "api_key" && entry.method === "api_key" && entry.harnessId === null &&
    entry.driverId === choice.driverId && entry.stateVector.freshness === "current" &&
    entry.stateVector.auth?.state !== "missing" && entry.stateVector.auth?.state !== "expired" &&
    entry.stateVector.auth?.state !== "pending" && entry.stateVector.credential?.saved?.state !== "missing" &&
    entry.stateVector.mutationState === "idle" && entry.stateVector.policy.state === "allowed" &&
    entry.modelReferences.some(({ modelId }) => modelId === choice.driverId + ":" + choice.modelId)
}

/** Project only the selected driver, concrete model and connection. Never send
 * the whole account, choice, project or retained agent session to the host. */
export async function requestStudioMixAgent(
  input: MixText, choice: MixStudioChoice, options: MixAgentOptions,
): Promise<string> {
  const { driverId, modelId, connectionId } = choice ?? {}
  if (driverId !== "anthropic" && driverId !== "gemini") throw new MixAgentError("mix_post_unavailable")
  if (!isCodevalancheConnectionInstanceId(connectionId) || typeof modelId !== "string" ||
      !/^[a-zA-Z0-9._-]{1,192}$/.test(modelId) || /^(auto|codevalanche-auto)$/i.test(modelId)) {
    throw new MixAgentError("mix_post_invalid")
  }
  const selected = { driverId, modelId, connectionId }
  if (!isMixApiChoice(selected)) throw new MixAgentError("mix_post_unavailable")
  return requestMixAgent(input, options, { provider: driverId, modelId, connectionId })
}

/** One approval for one immutable text and one destination: this computer, or
 * the connection that `requestStudioMixAgent` checked. No implicit fallback. */
export async function requestMixAgent(
  input: MixText, { signal, confirmText }: MixAgentOptions, connected?: Pick<Extract<MixPreview, { modelId: string }>, "provider" | "modelId" | "connectionId">,
): Promise<string> {
  const text = checkedInput(input)
  const preview: MixPreview = Object.freeze(connected
    ? { ...text, ...connected }
    : { ...text, provider: "creator-local" as const })
  const { provider, kind, prompt } = preview
  if (signal.aborted) throw new MixAgentError("mix_post_cancelled")
  if (typeof confirmText !== "function") throw new MixAgentError("mix_post_consent_required")
  const bridge = typeof window !== "undefined" ? (window as DesktopHost).codevalancheDesktop?.windowControls : undefined
  if (typeof bridge?.mixPostCancel !== "function" ||
      typeof bridge[provider === "creator-local" ? "mixPost" : "mixStudioText"] !== "function") {
    throw new MixAgentError("mix_post_unavailable")
  }

  let stopping = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let jobId: string | undefined
  let rejectStop: (error: MixAgentError) => void
  const stopped = new Promise<never>((_, reject) => { rejectStop = reject })
  const stop = (code: "mix_post_timeout" | "mix_post_cancelled") => {
    if (stopping) return
    stopping = true
    rejectStop(new MixAgentError(code))
    const id = jobId
    if (id) {
      void cleanup("text-cancel", () => bridge.mixPostCancel!({ jobId: id }).then(isMixCancelled))
    }
  }
  const abort = () => stop("mix_post_cancelled")
  signal.addEventListener("abort", abort, { once: true })
  try {
    const approved = await Promise.race([stopped, Promise.resolve().then(() =>
      !signal.aborted && confirmText(preview))])
    if (signal.aborted) throw new MixAgentError("mix_post_cancelled")
    if (approved !== true) throw new MixAgentError("mix_post_consent_required")
    timer = setTimeout(() => stop("mix_post_timeout"), 60_000)
    const send = () => {
      if (stopping) throw new MixAgentError("mix_post_cancelled")
      if (preview.provider === "creator-local") {
        jobId = crypto.randomUUID()
        return bridge.mixPost!({ jobId, kind, prompt })
      }
      // The selected connection can be revoked while the preview is open.
      if (!isMixApiChoice({ driverId: preview.provider, modelId: preview.modelId, connectionId: preview.connectionId })) {
        throw new MixAgentError("mix_post_unavailable")
      }
      jobId = crypto.randomUUID()
      return bridge.mixStudioText!({
        jobId, kind, prompt, driverId: preview.provider,
        modelId: preview.modelId, connectionId: preview.connectionId, textOnlyConfirmed: true,
      })
    }
    const reply = await Promise.race([stopped, Promise.resolve().then(send)])
    if (signal.aborted) throw new MixAgentError("mix_post_cancelled")
    return checkedReply(kind, reply)
  } catch (error) {
    throw failure(error)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal.removeEventListener("abort", abort)
  }
}
