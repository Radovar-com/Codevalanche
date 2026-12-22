/**
 * Exact model-routing helpers for Codevalanche Studio chat.
 *
 * These helpers classify the model the user selected; they never replace it
 * with a different provider merely because that provider is currently ready.
 */

import { classifyCodevalancheModelSelection } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { CODEVALANCHE_CHAT_MODEL_AUTO_ID } from "../codevalancheChatModelPolicy.ts"
// Preserve initialization of the shared desktop models authority at import time.
import "../../../../lib/desktop/codevalancheDesktopModelPickerUiBridge.ts"
import { isCodevalancheDesktopLocalAiProvider } from "../../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import type { CodevalancheChatModelOption } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { resolveTextModelCapabilityProfile } from "../../../../lib/ai/providers/capabilities.ts"

export function supportsStudioChatAttachmentsModel(
  modelId: string,
  route?: {
    desktopModeEnabled: boolean
  },
) {
  if (modelId === CODEVALANCHE_CHAT_MODEL_AUTO_ID) return true
  // Desktop agent models read attachments from disk with their own file tools
  // rather than over a multipart wire. LM-F: that argument was already true of
  // the LOCAL code agent — same route, same kernel tools, same materializer —
  // and naming only the two subscription providers here was the UI half of the
  // asymmetry the provider itself carried. W3 pass-through removed the last
  // mode gate: every mode routes these models to their own runtime, and the
  // materializer serves the files identically there, so the offer follows the
  // route, not the permission mode.
  // 1.1.37 (Maintainer, 8 Nov 2026: "no agent may have a limit on sending files and
  // images"): in the desktop app every model takes files and pictures. Each
  // route delivers them its own way (an image part, a localImage, an `@` path,
  // or the path in the prompt), and a model that cannot see pictures gets them
  // as files and says so. Nothing is refused, so the button is always there.
  if (route?.desktopModeEnabled) return true
  try {
    // A local text model still accepts attachments: its bridge flattens them
    // (documents inlined, unreadable ones named) exactly as a CLI harness would.
    if (isLocalStudioChatModelId(modelId)) return true
    return resolveTextModelCapabilityProfile(modelId).nativeMultipartInput
  } catch {
    return false
  }
}

function isLocalStudioChatModelId(modelId: string): boolean {
  const selection = classifyCodevalancheModelSelection(modelId)
  return selection.kind === "qualified" && isCodevalancheDesktopLocalAiProvider(selection.driverId)
}

export function isCodevalancheDesktopRunnableLocalChatModel(
  model: CodevalancheChatModelOption | null,
  modelId: string,
) {
  const selection = classifyCodevalancheModelSelection(modelId)
  // Catalog-sourced, not a hand-written trio. "Runs on this machine" is already
  // a declared fact — `kind: "local_http" | "local_process"` on the provider
  // catalog row — and the three literals this replaced were that fact copied by
  // hand. The copy is what drifts: a fourth local family added to the catalog
  // used to be silently unrunnable here while the picker offered it.
  //
  // Not a capability question and deliberately not routed through the kernel:
  // the capability vocabulary has no term for "local runtime", and the nearest
  // ones (`chat`, `streaming`, `model_discovery`) are declared by every family.
  const isLocalDriver = selection.kind === "qualified"
    && isCodevalancheDesktopLocalAiProvider(selection.driverId)
  if (!isLocalDriver) {
    return false
  }
  return Boolean(
    model?.isLocalOfflineCapable
      && !model.isStaticPlaceholder
      && model.providerStatus === "ready",
  )
}
