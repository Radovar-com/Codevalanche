/**
 * The workspace file index and its text search: plain file reads, no parser.
 *
 * They live apart from `services.ts` because that module imports ts-morph,
 * which carries the whole TypeScript compiler. Workspace compare reads the
 * index on every conversation open, so reaching it through the full services
 * loaded the compiler into the server the first time a conversation was
 * opened (Astra 101: ~22 MB of compiler source strings alone). Callers that
 * need only the index or the search import this module directly.
 */
import crypto from "node:crypto"
import path from "node:path"

import { collectWorkspaceInventoryFiles } from "../workspaceInventory.ts"
import { isCodevalancheWorkspaceAgentReadablePath } from "../workspacePathPolicy.ts"
import {
  WORKSPACE_IGNORE_STACK_CONTRACT,
  type WorkspaceIndexedFile,
  type WorkspaceIndexService,
  type WorkspaceIndexSnapshot,
  type WorkspaceSearchReport,
  type WorkspaceSearchResult,
  type WorkspaceSearchService,
} from "./types.ts"

export function createWorkspaceIndexService(): WorkspaceIndexService {
  return {
    async indexWorkspace(input) {
      const files = (await collectWorkspaceInventoryFiles(input.workspaceRoot))
        .filter((file) => isCodevalancheWorkspaceAgentReadablePath(file.path))
        .map((file): WorkspaceIndexedFile => {
          const contentHash = file.content === null ? null : sha256(file.content)
          return {
            path: normalizeRelativePath(file.path),
            content: file.content,
            contentHash,
            sizeBytes: file.sizeBytes,
            skipReason: file.skipReason,
          }
        })

      return {
        workspaceRoot: path.resolve(input.workspaceRoot),
        rootHash: buildIndexRootHash(files),
        files,
        ignoreStack: WORKSPACE_IGNORE_STACK_CONTRACT,
        generatedAt: new Date().toISOString(),
        implementation: "inventory_facade",
      }
    },
  }
}

export function createWorkspaceSearchService(): WorkspaceSearchService {
  return {
    async search(input) {
      const query = input.query.trim()
      if (!query) {
        return searchReport(input.index, query, [])
      }

      const lowerQuery = query.toLowerCase()
      const maxResults = Math.max(1, Math.min(input.maxResults ?? 60, 120))
      const includePathMatches = input.includePathMatches ?? true
      const candidates: Array<{
        result: WorkspaceSearchResult
        occurrenceRank: number
      }> = []

      for (const file of input.index.files) {
        if (includePathMatches && file.path.toLowerCase().includes(lowerQuery)) {
          candidates.push({
            occurrenceRank: 0,
            result: {
              path: file.path,
              lineNumber: 1,
              linePreview: `Path match: ${file.path}`,
              matchType: "path",
              score: 90,
              reason: "path_substring",
            },
          })
        }

        if (file.content === null) continue

        const lines = file.content.replace(/\r\n/g, "\n").split("\n")
        let occurrenceRank = 0
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index] ?? ""
          if (line.toLowerCase().includes(lowerQuery)) {
            candidates.push({
              occurrenceRank,
              result: {
                path: file.path,
                lineNumber: index + 1,
                linePreview: line.trim().slice(0, 240),
                matchType: "content",
                score: 70,
                reason: "content_substring",
              },
            })
            occurrenceRank += 1
            if (occurrenceRank >= maxResults) break
          }
        }
      }

      const results = candidates
        .sort((left, right) =>
          right.result.score - left.result.score ||
          left.occurrenceRank - right.occurrenceRank ||
          compareText(left.result.path, right.result.path) ||
          left.result.lineNumber - right.result.lineNumber
        )
        .slice(0, maxResults)
        .map(({ result }) => result)

      return searchReport(input.index, query, results)
    },
  }
}

function searchReport(
  index: WorkspaceIndexSnapshot,
  query: string,
  results: WorkspaceSearchResult[],
): WorkspaceSearchReport {
  return {
    query,
    resultCount: results.length,
    results,
    indexRootHash: index.rootHash,
    generatedAt: new Date().toISOString(),
  }
}

function buildIndexRootHash(files: WorkspaceIndexedFile[]) {
  const material = files
    .map((file) => [
      file.path,
      file.sizeBytes,
      file.contentHash ?? "null",
      file.skipReason ?? "included",
    ].join("\0"))
    .sort()
    .join("\n")
  return sha256(material)
}

export function normalizeRelativePath(value: string) {
  return value.replace(/\\/g, "/")
}

export function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0
}

function sha256(value: string) {
  return crypto.createHash("sha256").update(value).digest("hex")
}
