import { z } from "zod"

export const CodevalancheWorkspaceArchivedConversationProvenanceSchema = z.object({
  archivedAt: z.string().datetime(),
  reason: z.enum(["manual", "auto_inactive"]),
  /** The threshold that made it eligible. Null for a manual archive. */
  inactiveDays: z.number().int().positive().nullable().prefault(null),
  /** The only field a restore may act on. */
  originWorkspaceId: z.string().min(1).max(128),
  /** Snapshot, for honest display when the project is gone. */
  originWorkspaceName: z.string().max(200).prefault(""),
  /** Snapshot, for honest display when the project has moved. */
  originWorkspaceRootDir: z.string().max(4_096).prefault(""),
  /** True when this lived in an app-managed projectless-task workspace. */
  originProjectless: z.boolean().prefault(false),
})

type ArchivedConversationProvenance = Readonly<z.output<typeof CodevalancheWorkspaceArchivedConversationProvenanceSchema>>
type ArchiveReason = ArchivedConversationProvenance["reason"]

export type {
  ArchiveReason as CodevalancheWorkspaceConversationArchiveReason,
  ArchivedConversationProvenance as CodevalancheWorkspaceConversationArchiveRecord,
}
