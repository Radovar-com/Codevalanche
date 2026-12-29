import { resolveCodevalancheKernelHostPath } from "../../desktop/codevalancheKernelHostPath.ts"
import { requestFromKernelHost } from "../../desktop/codevalancheNativeKernelHostPool.ts"

import {
  isWorkspaceDurabilityFailpointEnabled,
  maybeTriggerWorkspaceDurabilityFailpoint,
  type WorkspaceDurabilityFailpoint,
} from "./workspaceDurabilityFailpoints.ts"

export type AtomicWriteOptions = {
  beforeRenameFailpoint?: WorkspaceDurabilityFailpoint
  /** Private synchronous fence at actual native request dispatch, including a cold host. */
  assertBeforePublish?: () => void
}

type WorkspaceFileOperation = Extract<
  Parameters<typeof requestFromKernelHost>[0]["request"],
  { type: "fsWriteAtomic" | "fsSweepAtomicTemps" }
>

function workspaceFileAuthority(unavailable: string) {
  const executablePath = resolveCodevalancheKernelHostPath()
  if (!executablePath) throw new Error(unavailable)
  return (request: WorkspaceFileOperation, assertBeforeSend?: () => void) => requestFromKernelHost({
    executablePath,
    capabilities: ["workspace_write"],
    ...(assertBeforeSend ? { assertBeforeSend } : {}),
    request,
  })
}

/**
 * Lane C8 (idle load): a process-wide count of durable writes, bumped when one
 * STARTS and again when it ENDS, whatever its outcome.
 *
 * A reader that derives an answer from many workspace files (the unread badge
 * reads every project's registry entry and conversation ledger) can keep that
 * answer for as long as this count has not moved: every ledger, manifest and
 * registry marker this process writes goes through `writeFileAtomic`. A reader
 * that captured the count before it read and finds it changed afterwards knows
 * a write overlapped it, and must not keep what it read.
 *
 * On `globalThis` because Next can give each route its own copy of this
 * module: the conversation routes write, the badge route reads.
 */
type WorkspaceStoreWriteGenerationGlobal = typeof globalThis & {
  __codevalancheWorkspaceStoreWriteGeneration?: number
}

function bumpCodevalancheWorkspaceStoreWriteGeneration(): void {
  const cell = globalThis as WorkspaceStoreWriteGenerationGlobal
  cell.__codevalancheWorkspaceStoreWriteGeneration = (cell.__codevalancheWorkspaceStoreWriteGeneration ?? 0) + 1
}

export { publishWorkspaceRecord as writeFileAtomic }

async function publishWorkspaceRecord(
  filePath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
) {
  bumpCodevalancheWorkspaceStoreWriteGeneration()
  try {
    const retainStaging = options.beforeRenameFailpoint !== undefined
      && isWorkspaceDurabilityFailpointEnabled(options.beforeRenameFailpoint)

    const requestFile = workspaceFileAuthority("Workspace atomic-write Rust authority is unavailable.")
    const binary = typeof content === "string" ? null : Buffer.from(content)
    const expectedBytes = binary?.byteLength ?? Buffer.byteLength(content as string, "utf8")
    const reply = await requestFile({
      type: "fsWriteAtomic",
      path: filePath,
      content: binary ? binary.toString("base64") : content as string,
      encoding: binary ? "base64" : "utf8",
      ...(retainStaging ? { retainStaging: true } : {}),
    }, options.assertBeforePublish)
    if (retainStaging && reply.result === "atomicStaged" && reply.bytes === expectedBytes) {
      await maybeTriggerWorkspaceDurabilityFailpoint(options.beforeRenameFailpoint!)
      throw new Error("Workspace durability failpoint returned after staging instead of exiting.")
    }
    if (reply.result !== "atomicWritten" || reply.bytes !== expectedBytes) {
      throw new Error("Workspace atomic-write Rust authority returned an uncorroborated receipt.")
    }
  } finally {
    bumpCodevalancheWorkspaceStoreWriteGeneration()
  }
}

export async function writeJsonFileAtomic(
  filePath: string,
  value: unknown,
  options: AtomicWriteOptions = {},
) {
  await publishWorkspaceRecord(filePath, `${JSON.stringify(value, null, 2)}\n`, options)
}

