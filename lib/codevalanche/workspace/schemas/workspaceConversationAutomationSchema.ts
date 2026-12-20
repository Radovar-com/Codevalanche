import { z } from "zod"

export const CodevalancheWorkspaceConversationAutomationProvenanceSchema = z.object({
  version: z.literal(1),
  automationId: z.string().trim().min(1).max(256),
  kind: z.enum(["standalone", "dedicated", "heartbeat"]),
})

/**
 * Durable ownership of a conversation created or associated by an automation.
 *
 * The automation id is the stable identity. A run id is deliberately absent:
 * run history is bounded evidence and cannot remain the owner after eviction.
 * Versioning keeps future migrations explicit instead of guessing from shape.
 */
type CodevalancheWorkspaceConversationAutomationProvenance = Readonly<z.output<typeof CodevalancheWorkspaceConversationAutomationProvenanceSchema>>
type CodevalancheWorkspaceConversationAutomationOwnershipKind = CodevalancheWorkspaceConversationAutomationProvenance["kind"]

export type {
  CodevalancheWorkspaceConversationAutomationOwnershipKind,
  CodevalancheWorkspaceConversationAutomationProvenance,
}
