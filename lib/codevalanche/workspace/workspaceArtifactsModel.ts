import { isCodevalancheWorkspaceCredentialOrInternalPath } from "./workspacePathPolicyShared.ts"

export type ArtifactKind = "markdown" | "html" | "image" | "table" | "text" | "external"
export type WorkspaceArtifactRecord = { path: string; conversationId: string; agent: string; createdAt: string; fromAgentCopy?: boolean }
export type WorkspaceArtifact = WorkspaceArtifactRecord & { missing: boolean; modifiedAt: string | null; size: number }
export type WorkspaceArtifactDocument = { path: string; kind: ArtifactKind; title: string; missing: boolean; modifiedAt: string | null; content: string | null; html?: string }

export function safeArtifactPath(path: string): string | null {
  const value = path.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "")
  if (!value || value.length > 4096 || value.startsWith("/") || /[:%<>"|?*]/u.test(value)
    || Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    || value.split("/").some(part => !part || part === "." || part === "..")
    || isCodevalancheWorkspaceCredentialOrInternalPath(value)) return null
  return value
}
export function artifactKind(path: string): ArtifactKind | null {
  const ext = path.toLowerCase().split(".").pop()
  if (ext === "md" || ext === "markdown") return "markdown"
  if (ext === "html" || ext === "htm") return "html"
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext ?? "")) return "image"
  if (ext === "csv" || ext === "tsv") return "table"
  if (ext === "txt") return "text"
  if (["pdf", "docx", "xlsx", "pptx"].includes(ext ?? "")) return "external"
  return null
}
/**
 * Which file a result is: the project's own (its path), or the one in an agent's copy of the project
 * (that conversation and the path). Two agents' `report.html` are two results; the path alone is not one.
 */
export function workspaceArtifactKey(path: string, copyConversationId?: string | null): string {
  return copyConversationId ? JSON.stringify([copyConversationId, path]) : path
}
export const workspaceArtifactRecordKey = (record: Pick<WorkspaceArtifactRecord, "path" | "conversationId" | "fromAgentCopy">) =>
  workspaceArtifactKey(record.path, record.fromAgentCopy ? record.conversationId : null)

export function projectWorkspaceArtifacts<T extends WorkspaceArtifactRecord>(records: readonly T[], conversation: string): T[] {
  const documents = new Map<string, T>()
  for (const record of records) {
    const path = safeArtifactPath(record.path)
    if (!path || !artifactKind(path)) continue
    const key = workspaceArtifactRecordKey({ ...record, path })
    const previous = documents.get(key)
    if (!previous || previous.createdAt <= record.createdAt) documents.set(key, { ...record, path, agent: record.agent || previous?.agent || "" })
  }
  return [...documents.values()].sort((a, b) => Number(b.conversationId === conversation) - Number(a.conversationId === conversation)
    || b.createdAt.localeCompare(a.createdAt) || a.path.localeCompare(b.path) || a.conversationId.localeCompare(b.conversationId))
}
export function artifactTableRows(source: string, separator = ",", maxRows = Infinity, maxColumns = Infinity): string[][] {
  if (maxRows <= 0 || maxColumns <= 0) return []
  const rows: string[][] = []
  let row: string[] = [], cell = "", quoted = false
  function endCell() {
    if (row.length < maxColumns) row.push(cell)
    cell = ""
  }
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (char === '"') {
      if (quoted && source[index + 1] === '"') { cell += '"'; index++ }
      else if (quoted || cell === "") quoted = !quoted
      else cell += char
    } else if (!quoted && char === separator) endCell()
    else if (!quoted && (char === "\r" || char === "\n")) {
      endCell(); rows.push(row); row = []
      if (rows.length >= maxRows) return rows
      if (char === "\r" && source[index + 1] === "\n") index++
    } else cell += char
  }
  if (cell || row.length) { endCell(); rows.push(row) }
  return rows
}
