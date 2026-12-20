/**
 * THE selected model, resolved ONCE — Lot 4 / 4B.3.
 *
 * WHY THIS EXISTS. The submit gate and the picker row already shared one
 * readiness answer (`codevalancheStudioComposerModelReadiness.ts`), but execution
 * routing derived its own binding from `selectedChatModel?.modelChoice?.harnessId`
 * — a separation that module's own comment declares. Three readers, two
 * derivations, and nothing structural stopping them from disagreeing about which
 * model, which harness and which account a prompt is about to run on.
 *
 * TWO HARD RULES.
 *
 * 1. NO SILENT SUBSTITUTION. A requested model that is not in the CURRENT option
 *    list resolves to "unavailable" — never to the first runnable row. Falling
 *    back would mean a user who selected B, watched B disappear when a credential
 *    was revoked or a provider disabled, and was silently returned to A without
 *    being told; and in the worst case a prompt dispatched to a model and an
 *    account they never chose. Choosing on the user's behalf is a separate,
 *    deliberate act with a stricter standard
 *    (`resolveCodevalancheStudioDefaultRunnableModelId`) and it fires only into an
 *    EMPTY selection. The one other deliberate act is a retired model's own
 *    newer sibling from the same provider, selected visibly and announced
 *    (`codevalancheStudioRetiredModelSuccessor.ts`); routing here never does it.
 *
 * 2. THE ROUTING FIELDS COME FROM THE RESOLVED OPTION ONLY. A selection that is
 *    not runnable carries no harness and no connection, so a refused selection
 *    cannot be dispatched with a binding scavenged from somewhere else. That is
 *    what makes a revoked credential BLOCK Send instead of routing around it.
 *
 * Pure, and it delegates the runnable verdict rather than re-deciding it: a second
 * copy of that rule is exactly the divergence this module removes.
 */
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"
import { getCodevalancheStudioModelDriverId } from "./codevalancheStudioModelPickerGroups.ts"
import {
  resolveCodevalancheStudioComposerModelReadiness,
  type CodevalancheStudioComposerModelReason,
} from "./codevalancheStudioComposerModelReadiness.ts"
import type { CodevalancheProviderConnectionEntry } from "../../../lib/ai/codevalancheProviderConnections.ts"

export type CodevalancheStudioResolvedModelSelection = {
  /** Exactly what was asked for, so a caller can report what went missing. */
  readonly requestedModelId: string
  /** The row the current catalog holds for it, or `null` when it holds none. */
  readonly option: CodevalancheChatModelOption | null
  /** Routing: present only for a runnable selection. */
  readonly modelId: string | null
  readonly driverId: string | null
  readonly harnessId: string | null
  readonly connectionId: string | null
  readonly runnable: boolean
  readonly reason: CodevalancheStudioComposerModelReason | null
}

export function resolveCodevalancheStudioModelSelection(input: {
  readonly requestedModelId: string | null | undefined
  readonly options: readonly CodevalancheChatModelOption[]
  readonly connections?: readonly CodevalancheProviderConnectionEntry[] | null
}): CodevalancheStudioResolvedModelSelection {
  const requestedModelId = input.requestedModelId?.trim() ?? ""
  const option = requestedModelId
    ? input.options.find((candidate) => candidate.id === requestedModelId) ?? null
    : null

  if (!option) {
    // An empty selection and a selection whose row is gone are both "nothing to
    // route". Neither is filled in from the list: see rule 1.
    return {
      requestedModelId,
      option: null,
      modelId: null,
      driverId: null,
      harnessId: null,
      connectionId: null,
      runnable: false,
      reason: requestedModelId
        ? buildUnavailableSelectionReason(requestedModelId)
        : null,
    }
  }

  const readiness = resolveCodevalancheStudioComposerModelReadiness({
    option,
    connections: input.connections ?? null,
  })
  const binding = readiness.runnable ? option.modelChoice ?? null : null

  return {
    requestedModelId,
    option,
    modelId: binding?.modelId ?? null,
    driverId: getCodevalancheStudioModelDriverId(option) || null,
    harnessId: binding?.harnessId ?? null,
    connectionId: binding?.connectionId ?? null,
    runnable: readiness.runnable,
    reason: readiness.reason,
  }
}

/**
 * A selection whose row the catalog no longer holds.
 *
 * Reported as its own reason rather than folded into the readiness vocabulary:
 * "the model you selected is not in the list any more" is a different fact from
 * "the model you selected cannot run here", and the repair is different too —
 * the first is answered by choosing again, the second by fixing a connection.
 */
/**
 * A model id, written for the notice a person reads when that model is no
 * longer in the list.
 *
 * Ids are Codevalanche's routing (`creator-local:qwen3.8:27b`,
 * `openai:gpt-5-mini`): the namespace before the first colon names the route,
 * not the model, and the colons and underscores after it are separators, not
 * words. The catalog row that carried the model's real label is exactly what
 * is missing here, so this is the best a notice can do without inventing one:
 * drop the route, turn separators into spaces, start with a capital.
 * `creator-local:qwen3.8:27b` reads "Qwen3.8 27b"; an id with no namespace is
 * left as it is apart from the separators. Never used for routing or matching.
 */
export function humanizeCodevalancheStudioModelIdForNotice(modelId: string): string {
  const bare = modelId.replace(/^[a-z0-9-]+:(?=.)/i, "")
  const spaced = bare.replace(/[:_]+/g, " ").replace(/\s+/g, " ").trim()
  if (spaced.length === 0) return modelId
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

/**
 * A model id written as a NAME, for the picker's trigger when the catalog has
 * no row (and so no label) for the saved selection (owner, 2026-10-20: the
 * trigger read `claude:claude-sonnet-5`). Every word starts with a capital,
 * short version numbers join with dots: `claude:claude-sonnet-5-5` reads
 * "Claude Sonnet 5.5", `openai:gpt-5-mini` reads "GPT 5 Mini". Display only.
 */
export function formatCodevalancheStudioModelIdAsName(modelId: string): string {
  const bare = modelId.trim().replace(/^[a-z0-9-]+:(?=.)/i, "")
  const words: string[] = []
  for (const token of bare.split(/[-_:\s]+/).filter(Boolean)) {
    const previous = words[words.length - 1]
    if (/^\d{1,2}$/.test(token) && previous !== undefined && /^\d{1,2}(\.\d{1,2})*$/.test(previous)) {
      words[words.length - 1] = `${previous}.${token}`
      continue
    }
    words.push(/^gpt$/i.test(token) ? "GPT" : token.charAt(0).toUpperCase() + token.slice(1))
  }
  return words.length > 0 ? words.join(" ") : modelId
}

function buildUnavailableSelectionReason(requestedModelId: string): CodevalancheStudioComposerModelReason {
  return {
    message: {
      key: "studio.composer.modelReason.notInCatalog",
      // The notice is read by a person, so the id is written for one (H90,
      // owner 2026-09-21: "no super-technical errors for future users").
      // Owner, 30 Oct 2026: the notice read "Gpt-6.1-sol" while the picker
      // beside it read "GPT 6.1 Sol"; both now write the same name.
      values: { model: formatCodevalancheStudioModelIdAsName(requestedModelId) },
    },
    // The id is Codevalanche's own, not a sentence a provider published, so
    // there is no verbatim detail to carry.
    detail: null,
    fix: "providers",
  }
}
