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
