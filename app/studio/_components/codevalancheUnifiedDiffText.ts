/** Reading the header lines of a unified diff, for the change cards of the response timeline. */
import { decodeGitCQuotedPath } from "../../../lib/agent/codevalancheAgentUnifiedDiffPaths.ts"

export function parseVisibleUnifiedDiffHunkCounts(
  line: string,
): { oldRemaining: number; newRemaining: number } | null {
  const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line)
  if (!match) return null
  return {
    oldRemaining: match[1] === undefined ? 1 : Number(match[1]),
    newRemaining: match[2] === undefined ? 1 : Number(match[2]),
  }
}

export function normalizeUnifiedDiffPath(value: string) {
  const raw = value.trim()
  const trimmed = decodeGitCQuotedPath(raw) ?? raw.replace(/^"|"$/g, "")
  if (trimmed === "/dev/null") return trimmed
  return trimmed.replace(/^[ab]\//, "")
}
