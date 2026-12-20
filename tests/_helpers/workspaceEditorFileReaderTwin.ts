// TEST TWIN (28 Nov 2026): the product's editor reads files in Rust (codevalanche-projects/src/files.rs) since the
// Node route layer left on 4 Nov (L9b). This is the former Node reader, kept unchanged as the fake server of the
// editor tests, the e2e seeder and the files oracle capture; nothing in the product imports it.
// Typed, bounded probe of a workspace file for the human editor surface.
// Read-only: this module never writes. The hash is computed over the RAW BYTES
// on disk -- the same bytes the Rust kernel re-hashes for the mutation CAS
// baseline (`codevalanche-workspace-kernel/src/patch.rs`, `verify_baseline`) --
// so the digest the watcher publishes is the digest the mutation door will
// accept. It used to be taken over the utf8-DECODED string, which agreed with
// the kernel only for files that are valid UTF-8 and disagreed forever for the
// rest.

import { createHash } from "node:crypto"
import fs from "node:fs/promises"

import { isLosslessUtf8WorkspaceFileContent } from "../../lib/codevalanche/workspace/workspaceTextEncoding.ts"
import { assertCodevalancheWorkspaceAgentReadablePath } from "../../lib/codevalanche/workspace/workspacePathPolicy.ts"
import { resolveWorkspaceFilePath } from "../../lib/codevalanche/workspace/workspaceStoreFileTree.ts"
import { getCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { assertCurrentCodevalancheBrowserWorkspaceRoot } from '../../lib/codevalanche/workspace/workspaceBrowserRootBoundary.ts'

// CodeMirror virtualizes the visible lines; file reads and reconciliation
// remain bounded. Bodies above 5 MiB are never read by the editor probe.
export const CODEVALANCHE_EDITOR_MAX_FILE_BYTES = 5 * 1024 * 1024

const EDITOR_FILE_READ_CHUNK_BYTES = 64 * 1024

type CodevalancheWorkspaceEditorFileSnapshot =
  | { state: "absent" }
  | { state: "present"; kind: "too_large"; sizeBytes: number }
  | { state: "present"; kind: "bytes"; buffer: Buffer }

/**
 * `not_utf8`: bytes with no NUL -- so not binary by the usual test -- that a
 * utf8 decode cannot round-trip. A CP-1252 .txt/.csv/.php is the common case.
 * They are typed apart from `binary` because the user needs to be told the
 * encoding is the problem, not the file, and because the fix is different.
 */
export type CodevalancheWorkspaceEditorFileProbe =
  | { state: "absent" }
  | { state: "present"; kind: "too_large"; sizeBytes: number; sha256: null }
  | { state: "present"; kind: "binary"; sizeBytes: number; sha256: string }
  | { state: "present"; kind: "not_utf8"; sizeBytes: number; sha256: string }
  | { state: "present"; kind: "text"; sizeBytes: number; sha256: string }

export type CodevalancheWorkspaceEditorFileRead =
  | { state: "absent" }
  | { state: "present"; kind: "too_large"; sizeBytes: number; content: null }
  | { state: "present"; kind: "binary"; sizeBytes: number; content: null }
  | { state: "present"; kind: "not_utf8"; sizeBytes: number; content: null }
  | { state: "present"; kind: "text"; sizeBytes: number; content: string }

export async function probeCodevalancheWorkspaceEditorFileAt(
  filePath: string,
): Promise<CodevalancheWorkspaceEditorFileProbe> {
  const snapshot = await readBoundedEditorFileSnapshot(filePath)
  if (snapshot.state === "absent") return snapshot
  if (snapshot.kind === "too_large") {
    return { ...snapshot, sha256: null }
  }
  const { buffer } = snapshot
  return {
    state: "present",
    kind: classifyEditorFileContent(buffer),
    sizeBytes: buffer.byteLength,
    sha256: createHash("sha256").update(buffer).digest("hex"),
  }
}

export async function readCodevalancheWorkspaceEditorFileAt(
  filePath: string,
): Promise<CodevalancheWorkspaceEditorFileRead> {
  const snapshot = await readBoundedEditorFileSnapshot(filePath)
  if (snapshot.state === "absent") return snapshot
  if (snapshot.kind === "too_large") {
    return { ...snapshot, content: null }
  }
  const kind = classifyEditorFileContent(snapshot.buffer)
  if (kind !== "text") {
    return {
      state: "present",
      kind,
      sizeBytes: snapshot.buffer.byteLength,
      content: null,
    }
  }
  return {
    state: "present",
    kind: "text",
    sizeBytes: snapshot.buffer.byteLength,
    content: snapshot.buffer.toString("utf8"),
  }
}

export async function readCodevalancheWorkspaceEditorFile(
  workspaceId: string,
  relativePath: string,
): Promise<CodevalancheWorkspaceEditorFileRead> {
  return readCodevalancheWorkspaceEditorFileAt(await resolveEditorFilePath(workspaceId, relativePath))
}

async function resolveEditorFilePath(workspaceId: string, relativePath: string) {
  const workspace = await getCodevalancheWorkspace(workspaceId)
  assertCurrentCodevalancheBrowserWorkspaceRoot(workspace.rootDir, { workspaceId: workspace.id, tenantId: workspace.tenantId })
  const readablePath = assertCodevalancheWorkspaceAgentReadablePath(relativePath)
  return resolveWorkspaceFilePath(workspace.rootDir, readablePath)
}

async function readBoundedEditorFileSnapshot(
  filePath: string,
): Promise<CodevalancheWorkspaceEditorFileSnapshot> {
  let handle
  try {
    handle = await fs.open(/*turbopackIgnore: true*/ filePath, "r")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { state: "absent" }
    throw error
  }

  try {
    const initialStats = await handle.stat()
    if (!initialStats.isFile()) return { state: "absent" }
    if (initialStats.size > CODEVALANCHE_EDITOR_MAX_FILE_BYTES) {
      return { state: "present", kind: "too_large", sizeBytes: initialStats.size }
    }

    const chunks: Buffer[] = []
    let totalBytes = 0
    while (totalBytes <= CODEVALANCHE_EDITOR_MAX_FILE_BYTES) {
      const remaining = CODEVALANCHE_EDITOR_MAX_FILE_BYTES + 1 - totalBytes
      const chunk = Buffer.allocUnsafe(Math.min(EDITOR_FILE_READ_CHUNK_BYTES, remaining))
      const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null)
      if (bytesRead === 0) break
      chunks.push(chunk.subarray(0, bytesRead))
      totalBytes += bytesRead
    }

    if (totalBytes > CODEVALANCHE_EDITOR_MAX_FILE_BYTES) {
      const finalStats = await handle.stat()
      return {
        state: "present",
        kind: "too_large",
        sizeBytes: Math.max(totalBytes, finalStats.size),
      }
    }
    return {
      state: "present",
      kind: "bytes",
      buffer: Buffer.concat(chunks, totalBytes),
    }
  } finally {
    await handle.close()
  }
}

/**
 * What the editor may do with these bytes.
 *
 * `not_utf8` is withheld for the same reason `binary` is: the editor can only
 * hand back a utf8 string, so presenting a lossy decode as the file means the
 * next save writes U+FFFD over bytes the user never saw.
 */
function classifyEditorFileContent(buffer: Buffer): "binary" | "not_utf8" | "text" {
  if (isBinaryEditorContent(buffer)) return "binary"
  if (!isLosslessUtf8WorkspaceFileContent(buffer)) return "not_utf8"
  return "text"
}

function isBinaryEditorContent(buffer: Buffer) {
  // The snapshot is already bounded to CODEVALANCHE_EDITOR_MAX_FILE_BYTES.
  // Scan the whole admitted body so a late NUL cannot be decoded and
  // exposed as editable text merely because it follows an arbitrary prefix.
  for (let index = 0; index < buffer.byteLength; index++) {
    if (buffer[index] === 0) return true
  }
  return false
}
