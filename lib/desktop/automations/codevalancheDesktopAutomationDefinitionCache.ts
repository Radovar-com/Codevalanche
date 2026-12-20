import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { createBoundedJsonLedger } from "../../codevalanche/workspace/workspaceLedger.ts"
import type { CodevalancheDesktopAutomationNativeDefinitionRecord } from "./codevalancheDesktopAutomationNativeDefinitionRetention.ts"

/** Each configured store has its existing bound; unknown legacy stays separate. */
export function createAutomationDefinitionCache(schema: z.ZodType<CodevalancheDesktopAutomationNativeDefinitionRecord>, max: number) {
  const parsed = new Map<string, ReturnType<typeof makeLedger>>()
  function makeLedger(storeId?: string) {
    if (storeId && !/^[a-f0-9]{24}$/.test(storeId)) throw new Error("automation_definition_store_identity_invalid")
    const entrySchema = storeId ? schema.refine(record => record.nativeStoreId === storeId, "definition custody disagrees with its store") : schema
    return createBoundedJsonLedger<CodevalancheDesktopAutomationNativeDefinitionRecord>({
      relativePath: `automations/native-definitions${storeId ? `-${storeId}` : ""}.json`, entrySchema,
      document: { schema: z.array(entrySchema), getEntries: entries => entries, build: input => input.entries },
      max, dedupKey: record => `${record.authorityId}:${record.definitionFingerprint}`,
      retainEntries: (entries, bound) => {
        if (entries.length > bound) throw new Error("codevalanche_desktop_automation_native_definition_capacity_exhausted")
        return entries
      },
    })
  }
  const legacy = makeLedger()
  const ledger = (storeId?: string) => {
    if (!storeId) return legacy
    let result = parsed.get(storeId)
    if (!result) {
      result = makeLedger(storeId)
      // This only bounds disposable parse caches, never configured stores/data.
      if (parsed.size >= 64) parsed.delete(parsed.keys().next().value!)
      parsed.set(storeId, result)
    }
    return result
  }
  return {
    ledger,
    legacy,
    async allLedgers(workspaceRoot: string) {
      const names = await fs.readdir(path.dirname(legacy.resolvePath(workspaceRoot))).catch(error => {
        if (error.code === "ENOENT") return []
        throw error
      })
      return [legacy, ...names.map(name => /^native-definitions-([a-f0-9]{24})\.json$/.exec(name)?.[1])
        .filter((id): id is string => Boolean(id)).map(id => ledger(id))]
    },
  }
}
