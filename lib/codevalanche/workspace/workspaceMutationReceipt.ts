import { createHash } from "node:crypto"
import fs from "node:fs/promises"

export type CodevalancheWorkspaceMutationReceipt = {
  version: 1
  createdAt: string
  runId: string | null
  files: Array<{
    relativePath: string
    action: "write" | "delete"
    expectedContentSha256: string | null
    actualContentSha256: string | null
    previousContentSha256: string | null
    verified: boolean
  }>
  verified: boolean
}

export async function buildWorkspaceMutationReceipt(input: {
  createdAt: string
  runId: string | null
  entries: Array<{
    filePath: string
    relativePath: string
    content: string | null
    previousContent: string | null
  }>
}): Promise<CodevalancheWorkspaceMutationReceipt> {
  const files = await Promise.all(input.entries.map(async (entry) => {
    const expectedContentSha256 = entry.content === null ? null : hashWorkspaceReceiptContent(entry.content)
    const actualContent = await readWorkspaceReceiptFileIfExists(entry.filePath)
    const actualContentSha256 = actualContent === null ? null : hashWorkspaceReceiptContent(actualContent)
    const previousContentSha256 = entry.previousContent === null ? null : hashWorkspaceReceiptContent(entry.previousContent)
    return {
      relativePath: entry.relativePath,
      action: entry.content === null ? "delete" as const : "write" as const,
      expectedContentSha256,
      actualContentSha256,
      previousContentSha256,
      verified: actualContentSha256 === expectedContentSha256,
    }
  }))
  return { version: 1, createdAt: input.createdAt, runId: input.runId, files, verified: files.every((file) => file.verified) }
}

async function readWorkspaceReceiptFileIfExists(filePath: string) {
  try {
    return await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
}

function hashWorkspaceReceiptContent(content: string) {
  return createHash("sha256").update(content, "utf8").digest("hex")
}
