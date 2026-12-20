/**
 * Whether hands-free voice mode is offered for the selected model.
 *
 * Hands-free needs exactly two things of a route: it takes a turn, and it
 * writes text back. What the voice says is drawn from that text — the route's
 * `<voice>` sentence, or its first sentences when it ignores the instruction —
 * so no route is special: Claude, Codex, Gemini, Kimi, DeepSeek, Grok through a
 * harness and local models all qualify on the same terms. Where the answer is
 * no, the entry is not shown at all (never a disabled control).
 */
import type { CodevalancheProviderConnectionCapabilities } from "../../ai/codevalancheProviderConnectionStatus.ts"

export type CodevalancheVoiceHandsFreeModel = {
  readonly id: string
  readonly isStaticPlaceholder?: boolean
  readonly providerStatus?: "ready" | "missing_secret" | "not_signed_in" | "disabled" | "mode_excluded" | "degraded"
  readonly capabilities?: CodevalancheProviderConnectionCapabilities
  readonly localLaunch?: "not_admitted"
}

export function isCodevalancheVoiceHandsFreeSupported(model: CodevalancheVoiceHandsFreeModel | null | undefined): boolean {
  if (!model || !model.id.trim() || model.isStaticPlaceholder) return false
  // A route that cannot start a turn right now: no key, signed out, turned off,
  // or a local model this computer's engine refuses to start. `degraded` still
  // answers.
  if (model.providerStatus && model.providerStatus !== "ready" && model.providerStatus !== "degraded") return false
  if (model.localLaunch === "not_admitted") return false
  // Attested capabilities are believed; their absence claims nothing either way.
  if (model.capabilities && !model.capabilities.textChat && !model.capabilities.externalAgent) return false
  return true
}
