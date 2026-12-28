/** Only Studio can admit a game through its own selected conversation.
 * Never grant tools, pick a model or change permissions from Arcade. */
export type ArcadeAdmission = "accepted" | "busy" | "refused"
type ArcadeMaterialization = { workspaceId: string; fromConversationId: string; toConversationId: string }
export type ArcadeNativeGameRequest = {
  isCurrent: () => boolean
  workspaceId: string
  conversationId: string
  prompt: string
  onConversationMaterialized: (transfer: ArcadeMaterialization) => void
}
type ArcadeGameRequest = {
  agentConversationId: string
  prompt: string
  onMaterialized?: (agentConversationId: string) => void
}
export interface ArcadeHostContract {
  subscribeAgentState: (listener: () => void) => () => void
  generateGame: (request: ArcadeGameRequest) => Promise<ArcadeAdmission>
}
