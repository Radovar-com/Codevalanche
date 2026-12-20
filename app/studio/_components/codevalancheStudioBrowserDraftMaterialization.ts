/**
 * Accepted draft creation is delivered to the existing Browser scope owner.
 * This port stores no tab/scopes/history copy and never infers creation from
 * a filtered conversation list. A captured receipt is valid for one draft scope.
 */
type MaterializedReceipt = (conversationId: string) => void
type ScopeOwner = (workspaceId: string, draftConversationId: string) => MaterializedReceipt | null
const owners = new Set<ScopeOwner>()

export function registerCodevalancheBrowserDraftMaterializationOwner(owner: ScopeOwner): () => void {
  owners.add(owner)
  return () => { owners.delete(owner) }
}
export function captureCodevalancheBrowserDraftMaterialization(workspaceId: string, draftConversationId: string): MaterializedReceipt | null {
  for (const owner of Array.from(owners).reverse()) {
    const receipt = owner(workspaceId, draftConversationId)
    if (receipt) return receipt
  }
  return null
}
/** Only called with the queue authority's validated materialization transfer. */
export function acceptCodevalancheBrowserDraftMaterialization(transfer: { workspaceId: string; fromConversationId: string; toConversationId: string }): void {
  captureCodevalancheBrowserDraftMaterialization(transfer.workspaceId, transfer.fromConversationId)?.(transfer.toConversationId)
}
