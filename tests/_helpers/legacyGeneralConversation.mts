/**
 * THE "GENERAL" ROW A PROJECT MADE BEFORE 11 OCT 2026 STILL CARRIES ON DISK.
 *
 * Nothing creates a `default` conversation any more (owner, 11 Oct 2026): a
 * project holds zero conversations or several independent ones. A project made
 * earlier still has the row the old code wrote, `{ id: "default", title:
 * "General" }`, and it is an ordinary conversation now: messages land in it,
 * it is renamed, archived and deleted like any other.
 *
 * Tests that exercise a transcript, a queue or a run in such a project seed
 * that row here, exactly as it sits in the owner's `conversations.json`, where
 * the old code used to create it on first touch. The write is a plain file
 * write into the project's metadata folder (resolved by the same resolver the
 * ledger uses, under the caller's tenant context), never through product code
 * that could create it.
 */
import fs from "node:fs/promises"
import path from "node:path"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { createCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"

export const LEGACY_GENERAL_CONVERSATION_ID = "default"

export async function seedLegacyGeneralConversation(
  workspace: { id: string; rootDir: string; createdAt?: string },
  row: { title?: string; archived?: boolean; createdAt?: string; updatedAt?: string } = {},
): Promise<void> {
  const ledgerPath = resolveCodevalancheWorkspaceInternalMetadataPath(workspace.rootDir, ".creator/conversations.json")
  const existing = await fs.readFile(ledgerPath, "utf8").then(
    (source) => JSON.parse(source) as { workspaceId?: string; conversations?: Array<{ id: string }> },
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null
      throw error
    },
  )
  const conversations: Array<{ id: string }> = (existing?.conversations ?? [])
    .filter((entry) => entry.id !== LEGACY_GENERAL_CONVERSATION_ID)
  const createdAt = row.createdAt ?? workspace.createdAt ?? new Date().toISOString()
  conversations.unshift({
    id: LEGACY_GENERAL_CONVERSATION_ID,
    workspaceId: workspace.id,
    title: row.title ?? "General",
    pinned: false,
    archived: row.archived ?? false,
    createdAt,
    updatedAt: row.updatedAt ?? createdAt,
  } as { id: string })
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
  await fs.writeFile(ledgerPath, JSON.stringify({ workspaceId: existing?.workspaceId ?? workspace.id, conversations }), "utf8")
}

/** `createCodevalancheWorkspace`, for a project that still carries its legacy General row. */
export async function createCodevalancheWorkspaceWithLegacyGeneral(
  ...args: Parameters<typeof createCodevalancheWorkspace>
): ReturnType<typeof createCodevalancheWorkspace> {
  const workspace = await createCodevalancheWorkspace(...args)
  await seedLegacyGeneralConversation(workspace)
  return workspace
}
