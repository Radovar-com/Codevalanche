import { getEnvironment } from '../../config/environment.ts'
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

type AtomicWriteTestObserver = (receipt: Readonly<{ path: string; bytes: number }>) => void | Promise<void>

let activeTestObserver: { observer: AtomicWriteTestObserver; phase: "before" | "after" } | null = null
const WORKSPACE_PROCESS_STARTED_AT_MS = Date.now()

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

export function readCodevalancheWorkspaceStoreWriteGeneration(): number {
  return (globalThis as WorkspaceStoreWriteGenerationGlobal).__codevalancheWorkspaceStoreWriteGeneration ?? 0
}

function bumpCodevalancheWorkspaceStoreWriteGeneration(): void {
  const cell = globalThis as WorkspaceStoreWriteGenerationGlobal
  cell.__codevalancheWorkspaceStoreWriteGeneration = (cell.__codevalancheWorkspaceStoreWriteGeneration ?? 0) + 1
}

/**
 * Deterministic test instrumentation at the native publication boundary.
 *
 * This is deliberately not an option on `writeFileAtomic`: callers cannot
 * forge or suppress it per write. It is inert outside NODE_ENV=test. The
 * default observes Rust's corroborated receipt; the explicit `before` phase
 * lets transaction tests inject a pre-publication refusal without replacing
 * the native authority. Neither phase grants a path or changes containment.
 */
export async function withWorkspaceAtomicWriteTestObserver<T>(
  observer: AtomicWriteTestObserver,
  run: () => Promise<T>,
  phase: "before" | "after" = "after",
): Promise<T> {
  if (getEnvironment().NODE_ENV !== "test") throw new Error("Workspace atomic-write test observation is unavailable outside test mode.")
  if (activeTestObserver !== null) throw new Error("Workspace atomic-write test observation cannot be nested or overlapped.")
  activeTestObserver = { observer, phase }
  try {
    return await run()
  } finally {
    activeTestObserver = null
  }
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
    if (getEnvironment().NODE_ENV === "test" && activeTestObserver?.phase === "before") {
      await activeTestObserver.observer({ path: filePath, bytes: expectedBytes })
    }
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
    if (getEnvironment().NODE_ENV === "test" && activeTestObserver?.phase === "after") {
      await activeTestObserver.observer({ path: filePath, bytes: expectedBytes })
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

export async function sweepWorkspaceAtomicWriteTempFiles(
  workspaceRoot: string,
  input: { staleBeforeMs?: number } = {},
) {
  const requestFile = workspaceFileAuthority("Workspace atomic-temp Rust authority is unavailable.")
  const reply = await requestFile({
    type: "fsSweepAtomicTemps",
    root: workspaceRoot,
    staleBeforeMs: input.staleBeforeMs ?? WORKSPACE_PROCESS_STARTED_AT_MS,
  })
  if (reply.result !== "atomicTempsSwept" || !Array.isArray(reply.removedPaths)
    || reply.removedPaths.some((item) => typeof item !== "string")) {
    throw new Error("Workspace atomic-temp Rust authority returned an uncorroborated receipt.")
  }
  return { removedCount: reply.removedPaths.length, removedPaths: reply.removedPaths as string[] }
}
