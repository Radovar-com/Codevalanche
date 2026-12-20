import { z } from "zod"

export function createConversationImportRecordSchemas<SourceId extends string>(sourceIds: readonly SourceId[]) {
  const sourceId = z.enum(sourceIds)
  return {
    runSummary: z.object({
      id: z.string().min(1),
      sourceId,
      mode: z.enum(["manual", "autosync"]),
      startedAt: z.string(),
      finishedAt: z.string(),
      conversationsImported: z.number().int().nonnegative(),
      conversationsUpdated: z.number().int().nonnegative(),
      messagesImported: z.number().int().nonnegative(),
      // Diverged upstream continuations landed in a new conversation.
      conversationsForked: z.number().int().nonnegative().optional(),
      error: z.string().nullable(),
    }),
    conversationRecord: z.object({
      sourceId,
      externalId: z.string().min(1),
      workspaceId: z.string().min(1),
      // The tracking branch that currently mirrors upstream.
      conversationId: z.string().min(1),
      projectDir: z.string().nullable(),
      // Materialized message ids, bounded to the most recent ones by the writer.
      importedExternalIds: z.array(z.string()),
      updatedAt: z.string(),
      // Older state files must parse before any divergence metadata was written.
      // A backing file lets force sync avoid scanning the whole source store.
      sourcePath: z.string().nullable().optional(),
      // A new mirror generation namespaces ids after divergence.
      generation: z.number().int().positive().optional(),
      // Previous mirrors keep their content and stop following upstream.
      releasedConversationIds: z.array(z.string()).optional(),
      // Ambiguous identities use tuple encoding in version 2.
      identityVersion: z.literal(2).optional(),
    }),
  }
}
