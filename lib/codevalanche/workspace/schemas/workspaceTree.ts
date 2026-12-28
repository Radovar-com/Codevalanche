import { z } from "zod"
import { fileReply } from "../../../generated/contracts/workspace-routes/file-snapshot-replies.ts"
import { workspaceTreeDepth } from "../../../generated/contracts/workspace-routes/workspace-tree-limits.ts"
import { unknownRows } from "../../../core/replyRows.ts"

const folder = fileReply.Listing.body.shape.folder
const entryFields = folder.shape.entries.element
const leafFields = entryFields.omit({ children: true }).strip()
type TreeFields = z.infer<typeof leafFields>
export type CodevalancheWorkspaceTreeEntry = TreeFields & { children?: CodevalancheWorkspaceTreeEntry[] }

const entryReply = entryFields.extend({
  path: entryFields.shape.path.min(1),
  name: entryFields.shape.name.min(1),
  size: entryFields.shape.size.unwrap().nonnegative().optional(),
})

const folderReply = fileReply.Listing.body.extend({
  error: z.never().optional(), code: z.never().optional(), errorCode: z.never().optional(),
  errorInfo: z.never().optional(), status: z.never().optional(), statusCode: z.never().optional(),
  folder: folder.extend({
    entries: unknownRows,
    path: folder.shape.path.optional(),
    truncated: folder.shape.truncated.optional().catch(true),
  }),
})

// A partially readable folder is incomplete. Never show an entirely unreadable
// non-empty result as an empty folder. Preserve additional native diagnostics.
export function readWorkspaceTreeEntries(rows: unknown[], parent: string, depth = 1): { entries: CodevalancheWorkspaceTreeEntry[]; truncated: boolean } {
  const entries: CodevalancheWorkspaceTreeEntry[] = []
  const seen = new Set<string>()
  let truncated = false
  for (const raw of rows) {
    const { data } = entryReply.safeParse(raw)
    if (!data || data.name.includes("/") || data.name === "." || data.name === ".." || seen.has(data.path) ||
        data.path !== (parent ? parent + "/" : "") + data.name ||
        (data.kind === "file" && data.children !== undefined)) {
      truncated = true
      continue
    }
    seen.add(data.path)
    const { children, ...fields } = data
    const entry: CodevalancheWorkspaceTreeEntry = fields
    if (children) {
      const result = depth < workspaceTreeDepth ? readWorkspaceTreeEntries(children, entry.path, depth + 1)
        : { entries: [], truncated: children.length > 0 }
      entry.children = result.entries
      if (result.truncated) entry.truncated = true
    }
    if (entry.truncated) truncated = true
    entries.push(entry)
  }
  return { entries, truncated }
}

export function readIgnoredFolderReply(raw: unknown, folderPath: string) {
  const { data } = folderReply.safeParse(raw)
  if (!data || (data.folder.path !== undefined && data.folder.path !== folderPath)) return null
  const { entries, truncated } = readWorkspaceTreeEntries(data.folder.entries, folderPath)
  if (data.folder.entries.length && !entries.length) return null
  return { ...data, folder: { ...data.folder, entries, truncated: truncated || data.folder.truncated === true } }
}
