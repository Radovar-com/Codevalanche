type DraftStorage = Pick<Storage, 'length' | 'key' | 'getItem'>
const editors = new Map<symbol, { workspaceId: string; isDirty: () => boolean }>()
export function registerAgentHandoffDirtyEditor(workspaceId: string, isDirty: () => boolean) {
  const owner = Symbol()
  editors.set(owner, { workspaceId, isDirty })
  return () => { editors.delete(owner) }
}
export function hasAgentHandoffDirtyEditors(workspaceId: string, storage?: DraftStorage): boolean {
  if ([...editors.values()].some(editor => editor.workspaceId === workspaceId && editor.isDirty())) return true
  if (!storage) return false
  try {
    const prefix = `codevalanche:editor-draft:v1:${workspaceId}:`
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (!key?.startsWith(prefix)) continue
      const draft = JSON.parse(storage.getItem(key) ?? 'null')
      if (draft?.version === 1 && typeof draft.content === 'string' && draft.content !== draft.baseline) return true
    }
  } catch { return true }
  return false
}
