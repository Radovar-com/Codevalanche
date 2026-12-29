import { z } from "zod"
import { CodevalancheConnectionInstanceIdSchema } from "../../ai/codevalancheConnectionsContracts.ts"
import type { DeclaredModel } from "../../generated/contracts/workspace-routes/settings-reads.ts"
import { CodevalancheModelPreferenceSchema, serializeCodevalancheModelPreference } from "../../ai/codevalancheModelPreference.ts"

const modelId = z.string().min(1).max(1024).refine(value => value === value.trim() && !value.includes(String.fromCharCode(0)) && !/[\r\n]/u.test(value))
const modelIds = z.array(modelId).max(256).refine(values => new Set(values).size === values.length)
/** The existing exact ModelChoice wire schema accepts at most 256 raw model characters. */
export const CODEVALANCHE_CUSTOM_MODEL_ID_MAX_LENGTH = 256
const declaredModel = z.object({
  rawModelId: modelId.refine(value => value.length <= CODEVALANCHE_CUSTOM_MODEL_ID_MAX_LENGTH), label: z.string().trim().min(1).max(256).optional(),
} satisfies { [K in keyof DeclaredModel]-?: z.ZodType<DeclaredModel[K]> }).strict()
const row = z.object({
  connectionId: CodevalancheConnectionInstanceIdSchema,
  selection: CodevalancheModelPreferenceSchema.nullable().optional(),
  modelOrder: modelIds.optional(),
  hiddenModelIds: modelIds.optional(),
  userDeclaredModels: z.array(declaredModel).max(256).refine(models => new Set(models.map(model => model.rawModelId)).size === models.length).optional(),
}).strict()
const rows = z.array(row).max(256).refine(values => new Set(values.map(value => value.connectionId)).size === values.length)

/** Presentation preferences and next-run intent; none of these fields grants a run. */
export type CodevalancheConnectionModelSettings = z.infer<typeof row>
export const CodevalancheConnectionModelSettingsChangeSchema = z.discriminatedUnion("kind", [
  z.object({ connectionId: CodevalancheConnectionInstanceIdSchema, kind: z.literal("selection"), selection: CodevalancheModelPreferenceSchema.nullable() }).strict(),
  z.object({ connectionId: CodevalancheConnectionInstanceIdSchema, kind: z.literal("order"), modelOrder: modelIds }).strict(),
  z.object({ connectionId: CodevalancheConnectionInstanceIdSchema, kind: z.literal("visibility"), modelId, visible: z.boolean() }).strict(),
  z.object({ connectionId: CodevalancheConnectionInstanceIdSchema, kind: z.literal("custom_add"), model: declaredModel }).strict(),
  z.object({ connectionId: CodevalancheConnectionInstanceIdSchema, kind: z.literal("custom_remove"), rawModelId: modelId }).strict(),
])
export type CodevalancheConnectionModelSettingsChange = z.infer<typeof CodevalancheConnectionModelSettingsChangeSchema>

export function normalizeCodevalancheConnectionModelSettings(value: unknown, providerId?: string): CodevalancheConnectionModelSettings[] {
  return rows.parse(value ?? []).map(entry => {
    if (entry.selection) {
      const selection = serializeCodevalancheModelPreference(entry.selection)
      if (selection.modelChoice.connectionId !== entry.connectionId || providerId && selection.modelChoice.driverId !== providerId) throw new Error("connection_model_selection_target_mismatch")
      return { ...entry, selection }
    }
    return entry
  })
}

export function isValidCodevalancheConnectionModelSettings(value: unknown, providerId?: string): boolean {
  try { normalizeCodevalancheConnectionModelSettings(value, providerId); return true } catch { return false }
}

/** Apply a single gesture to the fresh Settings field, retaining unknown IDs and peer rows. */
export function applyCodevalancheConnectionModelSettingsChange(
  current: readonly CodevalancheConnectionModelSettings[] | undefined,
  input: CodevalancheConnectionModelSettingsChange,
  legacyHiddenModelIds: readonly string[] = [],
): CodevalancheConnectionModelSettings[] {
  const values = normalizeCodevalancheConnectionModelSettings(current)
  const change = CodevalancheConnectionModelSettingsChangeSchema.parse(input)
  const index = values.findIndex(value => value.connectionId === change.connectionId)
  const previous: CodevalancheConnectionModelSettings = values[index] ?? { connectionId: change.connectionId }
  let next = previous
  switch (change.kind) {
    case "selection": next = { ...previous, selection: change.selection }; break
    case "order": next = { ...previous, modelOrder: [...change.modelOrder, ...(previous.modelOrder ?? []).filter(id => !change.modelOrder.includes(id))] }; break
    case "visibility": {
      const hidden = new Set(previous.hiddenModelIds ?? legacyHiddenModelIds)
      if (change.visible) hidden.delete(change.modelId); else hidden.add(change.modelId)
      next = { ...previous, hiddenModelIds: [...hidden] }
      break
    }
    case "custom_add": next = { ...previous, userDeclaredModels: [...(previous.userDeclaredModels ?? []).filter(model => model.rawModelId !== change.model.rawModelId), change.model] }; break
    case "custom_remove": next = { ...previous, userDeclaredModels: (previous.userDeclaredModels ?? []).filter(model => model.rawModelId !== change.rawModelId) }; break
  }
  return normalizeCodevalancheConnectionModelSettings(index < 0 ? [...values, next] : values.map((value, at) => at === index ? next : value))
}
