import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import { getWorkspaceMutationJournalPath } from "../../lib/codevalanche/workspace/workspaceMutationJournal.ts"

function sha256(content: string) {
  return createHash("sha256").update(content, "utf8").digest("hex")
}

/** Plant a version-1 journal produced by Codevalanche builds before the Rust flip. */
export async function plantLegacyWorkspaceMutationJournal(input: {
  workspaceId: string
  workspaceRoot: string
  source: string
  actor: string
  summary: string
  turnId?: string | null
  createdAt: string
  files: readonly {
    relativePath: string
    content: string | null
    previousContent: string | null
  }[]
}) {
  const journalPath = getWorkspaceMutationJournalPath(input.workspaceRoot)
  await fs.mkdir(path.dirname(journalPath), { recursive: true })
  await fs.writeFile(journalPath, `${JSON.stringify({
    version: 1,
    workspaceId: input.workspaceId,
    runId: input.turnId ?? "legacy-fixture",
    source: input.source,
    actor: input.actor,
    summary: input.summary,
    turnId: input.turnId ?? null,
    createdAt: input.createdAt,
    files: input.files.map((file) => ({
      relativePath: file.relativePath,
      action: file.content === null ? "delete" : "write",
      contentSha256: file.content === null ? null : sha256(file.content),
      previousContentSha256: file.previousContent === null ? null : sha256(file.previousContent),
    })),
  })}\n`, "utf8")
}
