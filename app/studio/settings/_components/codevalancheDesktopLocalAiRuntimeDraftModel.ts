import type { CodevalancheDesktopLocalAiRuntimeSettingsClient } from "./CodevalancheDesktopLocalAiRuntimePane"

export type CodevalancheDesktopLocalAiRuntimeField = keyof CodevalancheDesktopLocalAiRuntimeSettingsClient

/**
 * The Runtime pane's editing state, split into the three things it actually is.
 *
 * WHY A BASELINE AND DIRTY FIELDS.
 *
 * The pane used to hold one `draft` object and initialise it once: after that,
 * `current ?? runtimeSettings` meant a draft never learned anything new, and
 * Save submitted the WHOLE draft as a patch. So a pane opened while the default
 * context was 8K, left open while something else raised it to 32K, then used to
 * change only the idle timer, wrote 8K back over the 32K on Save — a setting
 * the user never touched, silently reverted by a save of a different one.
 *
 * Three fields, three different jobs:
 *
 *   - `baseline` is the last authoritative snapshot this pane was shown.
 *   - `values` is what is on screen.
 *   - `dirtyFields` is what the USER changed, which is the only thing Save is
 *     entitled to send, and the only thing a new snapshot may not overwrite.
 *
 * That is the whole rule: untouched fields follow the authority, touched fields
 * are the user's until they are saved or discarded.
 */
export type CodevalancheDesktopLocalAiRuntimeDraft = {
  readonly baseline: CodevalancheDesktopLocalAiRuntimeSettingsClient
  readonly values: CodevalancheDesktopLocalAiRuntimeSettingsClient
  readonly dirtyFields: readonly CodevalancheDesktopLocalAiRuntimeField[]
}

export function createCodevalancheDesktopLocalAiRuntimeDraft(
  snapshot: CodevalancheDesktopLocalAiRuntimeSettingsClient,
): CodevalancheDesktopLocalAiRuntimeDraft {
  return { baseline: snapshot, values: snapshot, dirtyFields: [] }
}

/**
 * A newer authoritative snapshot.
 *
 * Pristine fields adopt it. A field the user is editing keeps their value —
 * replacing every field on each status poll would throw away unsaved work,
 * which is the opposite mistake and just as visible.
 */
export function adoptCodevalancheDesktopLocalAiRuntimeSnapshot(
  draft: CodevalancheDesktopLocalAiRuntimeDraft | null,
  snapshot: CodevalancheDesktopLocalAiRuntimeSettingsClient,
): CodevalancheDesktopLocalAiRuntimeDraft {
  if (!draft) return createCodevalancheDesktopLocalAiRuntimeDraft(snapshot)
  const values = { ...snapshot } as Record<string, unknown>
  for (const field of draft.dirtyFields) {
    values[field] = (draft.values as Record<string, unknown>)[field]
  }
  return {
    baseline: snapshot,
    values: values as unknown as CodevalancheDesktopLocalAiRuntimeSettingsClient,
    dirtyFields: draft.dirtyFields,
  }
}

/**
 * One field the user typed.
 *
 * Editing a field back to the authoritative value clears its dirty mark, so a
 * change made and undone does not keep a value pinned against later snapshots
 * and does not travel in the next Save.
 */
export function editCodevalancheDesktopLocalAiRuntimeField<
  Field extends CodevalancheDesktopLocalAiRuntimeField,
>(
  draft: CodevalancheDesktopLocalAiRuntimeDraft,
  field: Field,
  value: CodevalancheDesktopLocalAiRuntimeSettingsClient[Field],
): CodevalancheDesktopLocalAiRuntimeDraft {
  const values = { ...draft.values, [field]: value }
  const stillDirty = draft.dirtyFields.filter((entry) => entry !== field)
  return {
    baseline: draft.baseline,
    values,
    dirtyFields: value === draft.baseline[field] && draft.baseline.unavailableField !== field ? stillDirty : [...stillDirty, field],
  }
}

/** Only the edited intent. An untouched field is never restated. */
export function buildCodevalancheDesktopLocalAiRuntimeSavePatch(
  draft: CodevalancheDesktopLocalAiRuntimeDraft,
): Partial<CodevalancheDesktopLocalAiRuntimeSettingsClient> {
  const patch: Record<string, unknown> = {}
  for (const field of draft.dirtyFields) patch[field] = draft.values[field]
  return patch as Partial<CodevalancheDesktopLocalAiRuntimeSettingsClient>
}

/**
 * The result of a save, normalized by the authority.
 *
 * Adopted rather than assumed: the writer clamps and defaults, so the pane
 * shows the value that was actually stored. A field edited after `sent` left
 * was not in that save and stays dirty.
 */
export function adoptCodevalancheDesktopLocalAiRuntimeSaveResult(
  draft: CodevalancheDesktopLocalAiRuntimeDraft,
  saved: CodevalancheDesktopLocalAiRuntimeSettingsClient | null,
  sent: CodevalancheDesktopLocalAiRuntimeDraft = draft,
): CodevalancheDesktopLocalAiRuntimeDraft {
  const dirtyFields = draft.dirtyFields.filter((field) => draft.values[field] !== sent.values[field])
  const baseline = { ...(saved ?? draft.values) } as Record<string, unknown>
  const values = { ...baseline }
  for (const field of dirtyFields) {
    if (!saved) baseline[field] = sent.values[field]
    values[field] = draft.values[field]
  }
  return {
    baseline: baseline as unknown as CodevalancheDesktopLocalAiRuntimeSettingsClient,
    values: values as unknown as CodevalancheDesktopLocalAiRuntimeSettingsClient,
    dirtyFields,
  }
}

/**
 * Choosing a guardrail mode.
 *
 * R2-12: the displayed limit must be the saved limit. Seed from the current
 * observed budget; unknown leaves the input blank so Save asks for a number.
 */
export function selectCodevalancheDesktopLocalAiGuardrails(
  draft: CodevalancheDesktopLocalAiRuntimeDraft,
  mode: CodevalancheDesktopLocalAiRuntimeSettingsClient["loadGuardrails"],
  relaxedBudgetBytes: number | null = null,
): CodevalancheDesktopLocalAiRuntimeDraft {
  const next = editCodevalancheDesktopLocalAiRuntimeField(draft, "loadGuardrails", mode)
  if (mode !== "custom" || next.values.customMaxModelBytes) return next
  return relaxedBudgetBytes !== null && Number.isSafeInteger(relaxedBudgetBytes) && relaxedBudgetBytes > 0
    ? editCodevalancheDesktopLocalAiRuntimeField(next, "customMaxModelBytes", relaxedBudgetBytes)
    : next
}
