import { z } from "zod"

import { createBoundedJsonLedger } from "./workspaceLedger.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"

const CodevalancheWorkspacePeerRunSchema = z.object({
  workspaceId: z.string().min(1),
  conversationId: z.string().min(1).max(160),
  runId: z.string().min(1).max(160),
  parentRunId: z.string().min(1).max(160).nullable(),
  provider: z.preprocess(
    (value) => value === "creator" ? "codevalanche" : value,
    z.enum(["codex", "claude", "codevalanche"]),
  ),
  modelId: z.string().min(1).max(160),
  registeredAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
})

export type CodevalancheWorkspacePeerRun = z.infer<typeof CodevalancheWorkspacePeerRunSchema>

const codevalancheWorkspacePeerRunLedger = createBoundedJsonLedger<CodevalancheWorkspacePeerRun>({
  relativePath: ".creator/agent-peer-runs.json",
  // The ledger helper's Zod input generic assumes input === output. This schema
  // deliberately widens only its persisted input, then always emits the
  // canonical provider union represented by CodevalancheWorkspacePeerRun.
  entrySchema: CodevalancheWorkspacePeerRunSchema as z.ZodType<CodevalancheWorkspacePeerRun>,
  max: Number.MAX_SAFE_INTEGER,
  dedupKey: (entry) => entry.runId,
})

const CODEVALANCHE_PEER_RUN_TTL_MS = 2 * 60 * 60 * 1_000

export async function registerCodevalancheWorkspacePeerRun(input: {
  workspaceId: string
  conversationId: string
  runId: string
  parentRunId?: string | null
  provider: CodevalancheWorkspacePeerRun["provider"]
  modelId: string
  now?: Date
}): Promise<CodevalancheWorkspacePeerRun> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const now = input.now ?? new Date()
  const nowIso = now.toISOString()
  const run: CodevalancheWorkspacePeerRun = CodevalancheWorkspacePeerRunSchema.parse({
    workspaceId: workspace.id,
    conversationId: input.conversationId.trim(),
    runId: input.runId.trim(),
    parentRunId: input.parentRunId?.trim() || null,
    provider: input.provider,
    modelId: input.modelId.trim(),
    registeredAt: nowIso,
    updatedAt: nowIso,
    expiresAt: new Date(now.getTime() + CODEVALANCHE_PEER_RUN_TTL_MS).toISOString(),
  })
  let persisted = run
  await codevalancheWorkspacePeerRunLedger.update({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    updater: (entries) => {
      const liveEntries = entries.filter((entry) => Date.parse(entry.expiresAt) > now.getTime())
      const existing = liveEntries.find((entry) => entry.runId === run.runId)
      persisted = existing
        ? {
            ...run,
            registeredAt: existing.registeredAt,
          }
        : run
      return [...liveEntries.filter((entry) => entry.runId !== run.runId), persisted]
    },
  })
  return persisted
}

export async function completeCodevalancheWorkspacePeerRun(input: {
  workspaceId: string
  runId: string
}): Promise<void> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const runId = input.runId.trim()
  if (!runId) return
  await codevalancheWorkspacePeerRunLedger.update({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    updater: (entries) => entries.filter((entry) => entry.runId !== runId),
  })
}

export async function listCodevalancheWorkspacePeerRuns(input: {
  workspaceId: string
  excludeRunId?: string | null
  now?: Date
}): Promise<CodevalancheWorkspacePeerRun[]> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const excludeRunId = input.excludeRunId?.trim() || null
  const now = (input.now ?? new Date()).getTime()
  return (await codevalancheWorkspacePeerRunLedger.read({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
  }))
    .filter((entry) =>
      entry.runId !== excludeRunId
      && Date.parse(entry.expiresAt) > now)
    .sort((left, right) =>
      left.registeredAt.localeCompare(right.registeredAt)
      || left.runId.localeCompare(right.runId))
}
