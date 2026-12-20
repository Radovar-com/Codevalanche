/**
 * A SAVED MODEL THE PROVIDER NO LONGER LISTS (owner, 2026-10-20).
 *
 * Measured on the installed 0.2.10026: a New task opened on the saved
 * `claude:claude-sonnet-5` while Claude Code, connected and signed in, listed
 * `claude:claude-sonnet-5-5`. The composer showed a yellow "is no longer in the
 * model list" box while the picker under it still read the raw id as if it
 * were selected — two answers to one question, and neither one useful.
 *
 * This answers it once: when the saved model's row is gone and the SAME
 * provider lists a runnable row of the SAME family, that row is its successor.
 * The newest one wins (`claude-sonnet-5` → `claude-sonnet-5-5`, never
 * `claude-opus-5-5` and never another provider's model). The switch is a
 * visible act — the caller selects it the way a pick would and says so once —
 * so the resolver's "no silent substitution" rule still holds: routing never
 * substitutes, only this deliberate step does, and only within a family.
 *
 * Nothing here invents a model: every candidate is a row the live catalog
 * already holds, and "runnable" is the default resolver's own strict standard.
 * When no such row exists (provider not connected, nothing of that family) the
 * answer is `null` and the existing notice stays — that IS a real problem.
 */
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog.ts"
import { resolveCodevalancheStudioDefaultRunnableModelId } from "./codevalancheStudioComposerModelReadiness.ts"
import type { CodevalancheProviderConnectionEntry } from "../../../lib/ai/codevalancheProviderConnections.ts"

type ModelIdShape = {
  /** Route namespace plus the model's word tokens: what makes two ids one family. */
  readonly family: string
  /** The model's numeric tokens in order, compared position by position. */
  readonly version: readonly number[]
}

/**
 * `claude:claude-sonnet-5-5` → family `claude|claude-sonnet`, version [5, 5].
 * A token with any letter in it (`mini`, `27b`, `1m`, `qwen3`) is part of the
 * family, so a size or a context variant never crosses to another one.
 * Exported for tests.
 */
export function readCodevalancheStudioModelIdShape(modelId: string): ModelIdShape | null {
  const trimmed = modelId.trim().toLowerCase()
  const colon = trimmed.indexOf(":")
  const namespace = colon > 0 ? trimmed.slice(0, colon) : ""
  const tokens = (colon > 0 ? trimmed.slice(colon + 1) : trimmed).split(/[^a-z0-9]+/).filter(Boolean)
  const words = tokens.filter((token) => !/^\d+$/.test(token))
  if (words.length === 0) return null
  return {
    family: `${namespace}|${words.join("-")}`,
    version: tokens.filter((token) => /^\d+$/.test(token)).map(Number),
  }
}

function compareVersionsDescending(left: readonly number[], right: readonly number[]): number {
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (right[index] ?? -1) - (left[index] ?? -1)
    if (difference !== 0) return difference
  }
  return 0
}

export function resolveCodevalancheStudioRetiredModelSuccessor(input: {
  readonly requestedModelId: string | null | undefined
  readonly options: readonly CodevalancheChatModelOption[]
  readonly connections?: readonly CodevalancheProviderConnectionEntry[] | null
}): CodevalancheChatModelOption | null {
  const requestedModelId = input.requestedModelId?.trim() ?? ""
  if (!requestedModelId) return null
  // Still listed (a stored-only row included): nothing went missing.
  if (input.options.some((option) => option.id === requestedModelId)) return null
  const requested = readCodevalancheStudioModelIdShape(requestedModelId)
  if (!requested) return null
  const family = input.options
    .map((option) => ({ option, shape: readCodevalancheStudioModelIdShape(option.id) }))
    .filter((entry) => entry.shape?.family === requested.family)
    // Owner, 8 Nov 2026 (1.1.36): a saved GPT-6-Luna missing from a list that
    // answered only in part moved to the OLDER GPT-5.6-Luna with "GPT-6-Luna is
    // no longer offered". A successor is newer by definition; an older sibling
    // only says the list is incomplete, so the saved model stays.
    .filter((entry) => compareVersionsDescending(requested.version, entry.shape!.version) > 0)
    .sort((left, right) => compareVersionsDescending(left.shape!.version, right.shape!.version))
    .map((entry) => entry.option)
  if (family.length === 0) return null
  // Newest first, and the first one that can ACTUALLY run here.
  const successorId = resolveCodevalancheStudioDefaultRunnableModelId({ options: family, connections: input.connections })
  return family.find((option) => option.id === successorId) ?? null
}
