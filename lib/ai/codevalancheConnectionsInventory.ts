import { z } from "zod"
import { CodevalancheConnectionPublicDtoSchema } from "./codevalancheConnectionsContracts.ts"

/** Native configured metadata only; possession never grants execution authority. */
export const CodevalancheConnectionsInventorySnapshotSchema = z.object({
  storeEpoch: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/u),
  storeRevision: z.number().int().nonnegative().safe(),
  metadataRevision: z.number().int().nonnegative().safe(),
  connections: z.array(CodevalancheConnectionPublicDtoSchema).readonly(),
}).strict().superRefine((snapshot, context) => {
  const ids = new Set<string>()
  for (const row of snapshot.connections) {
    if (ids.has(row.connectionId) || (row.activation && row.activation.storeEpoch !== snapshot.storeEpoch)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "connection_inventory_incoherent" })
    }
    ids.add(row.connectionId)
  }
  if (snapshot.metadataRevision < snapshot.storeRevision) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "connection_inventory_revision_invalid" })
  }
})
export type CodevalancheConnectionsInventorySnapshot = z.infer<typeof CodevalancheConnectionsInventorySnapshotSchema>

export type CodevalancheConnectionsPublicInventory = {
  readonly state: "cold" | "current" | "stale"
  readonly snapshot: CodevalancheConnectionsInventorySnapshot | null
}
