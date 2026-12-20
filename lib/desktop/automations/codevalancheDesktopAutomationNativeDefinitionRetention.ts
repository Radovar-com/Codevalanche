import { CodevalancheDesktopAutomationDeliveryClientError, type CodevalancheDesktopAutomationNativeDefinitionReferencesReader } from "../codevalancheDesktopAutomationDeliveryClient.ts"
import type { CodevalancheDesktopAutomationRunDefinition } from "../codevalancheDesktopAutomationTypes.ts"

export interface CodevalancheDesktopAutomationNativeDefinitionRecord {
  readonly nativeStoreId?: string
  readonly authorityId: string
  readonly definitionFingerprint: string
  readonly definition: CodevalancheDesktopAutomationRunDefinition
}

function key(record: CodevalancheDesktopAutomationNativeDefinitionRecord): string {
  return `${record.authorityId}:${record.definitionFingerprint}`
}

async function referencedKeys(entries: readonly CodevalancheDesktopAutomationNativeDefinitionRecord[], read: CodevalancheDesktopAutomationNativeDefinitionReferencesReader,
  savedCurrent?: ReadonlyMap<string, string>, nativeStoreId?: string): Promise<Set<string>> {
  const groups = new Map<string, CodevalancheDesktopAutomationNativeDefinitionRecord[]>()
  for (const entry of entries) {
    const group = groups.get(entry.authorityId) ?? []
    group.push(entry)
    groups.set(entry.authorityId, group)
  }
  const keep = new Set<string>()
  for (const [authorityId, records] of groups) {
    let minRevision: number | null = null
    let unknownAuthority = false
    let knownAuthority = false
    const savedAuthority = savedCurrent === undefined || savedCurrent.has(authorityId)
    for (let offset = 0; offset < records.length; offset += 256) {
      const batch = records.slice(offset, offset + 256)
      const result = await read({ authorityId, definitionFingerprints: batch.map((record) => record.definitionFingerprint) })
      if (result.authorityId !== authorityId) throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "definition_references_identity_mismatch")
      if (!nativeStoreId || result.storeId !== nativeStoreId) throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "definition_store_identity_mismatch")
      if (result.currentRevision === null) unknownAuthority = true
      else { knownAuthority = true; minRevision = minRevision === null ? result.currentRevision : Math.min(minRevision, result.currentRevision) }
      for (const fingerprint of result.referencedFingerprints) keep.add(`${authorityId}:${fingerprint}`)
      if (savedAuthority && result.currentDefinitionFingerprint) keep.add(`${authorityId}:${result.currentDefinitionFingerprint}`)
    }
    // An admission can yield between persist and upsert. Equal/future revisions
    // may still be staged, so only native-proven past revisions are evictable.
    // Native upsert can never accept an evicted past revision later.
    for (const record of records) {
      if (savedAuthority && ((unknownAuthority && (savedCurrent === undefined || knownAuthority))
        || (minRevision !== null && record.definition.revision >= minRevision))) keep.add(key(record))
    }
  }
  for (const [authorityId, fingerprint] of savedCurrent ?? []) keep.add(`${authorityId}:${fingerprint}`)
  return keep
}

export function nativeDefinitionEntriesUpdater(input: {
  added: CodevalancheDesktopAutomationNativeDefinitionRecord
  max: number
  parse: (definition: CodevalancheDesktopAutomationRunDefinition) => CodevalancheDesktopAutomationRunDefinition
  read?: CodevalancheDesktopAutomationNativeDefinitionReferencesReader
  /** Supplied only under the cross-process admission/GC barrier. */
  savedCurrent?: ReadonlyMap<string, string>
}) {
  return async (existing: CodevalancheDesktopAutomationNativeDefinitionRecord[]) => {
    const namespace = input.added.nativeStoreId ?? "legacy"
    const previous = existing.find((record) => key(record) === key(input.added) && (record.nativeStoreId ?? "legacy") === namespace)
    if (previous) {
      if (JSON.stringify(input.parse(previous.definition)) !== JSON.stringify(input.added.definition)) {
        throw new Error("codevalanche_desktop_automation_native_definition_fingerprint_collision")
      }
      return existing
    }
    const own = existing.filter(record => (record.nativeStoreId ?? "legacy") === namespace)
    const entries = [...own, input.added]
    if (entries.length <= input.max) return [...existing, input.added]
    if (!input.read || !input.added.nativeStoreId) throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "native_definition_capacity_exhausted")
    const keep = await referencedKeys(entries, input.read, input.savedCurrent, input.added.nativeStoreId)
    keep.add(key(input.added))
    let excess = entries.length - input.max
    const retained = entries.filter((record) => {
      if (excess > 0 && !keep.has(key(record))) { excess -= 1; return false }
      return true
    })
    if (excess > 0) throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "native_definition_capacity_exhausted")
    return [...existing.filter(record => (record.nativeStoreId ?? "legacy") !== namespace), ...retained]
  }
}

export async function pruneDeletedNativeDefinitionEntries(
  existing: CodevalancheDesktopAutomationNativeDefinitionRecord[],
  automationId: string,
  read: CodevalancheDesktopAutomationNativeDefinitionReferencesReader,
) {
  const own = existing.filter((record) => record.definition.automationId === automationId)
  if (own.length === 0) return existing
  const identity = await read({ authorityId: own[0]!.authorityId, definitionFingerprints: [] })
  const local = own.filter(record => record.nativeStoreId === identity.storeId)
  // Deletion is serialized against admission: only actual native references
  // can keep a definition after its saved automation has disappeared.
  const keep = await referencedKeys(local, read, new Map(), identity.storeId)
  return existing.filter((record) => record.definition.automationId !== automationId || record.nativeStoreId !== identity.storeId || keep.has(key(record)))
}
