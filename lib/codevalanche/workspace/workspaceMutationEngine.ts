import { getEnvironment } from '../../config/environment.ts'
/**
 * The durable half of a workspace mutation.
 *
 * # What the Rust engine actually does, and what it deliberately does not
 *
 * It performs the durable transaction: capture every pre-image into a
 * content-addressed blob store, record the intent in a CRC-framed append-only
 * journal, stage and `fsync` every replacement, then rename them into place and
 * record completion. On the next open, `recoverCodevalancheWorkspaceMutations` reads
 * that journal and either rolls the transaction forward or rolls it back from
 * the blobs.
 *
 * It does NOT decide whether a write is allowed. Path policy, agent-writable
 * path rules, the authority grant, the risk admission, the conformance gate,
 * the commit lease and the mutation receipt all still run in TypeScript, above
 * this module and unchanged. The Rust kernel executes a decision that was
 * already made; a mechanism that can be handed its own authorization is a
 * mechanism whose authorization can be forged.
 *
 * # Why this is worth having, measured rather than asserted
 *
 * The incumbent's failure mode is not corruption, it is an unrepaired mixed
 * state. Killed after one file of sixty (the incumbent's own `mid-content-loop`
 * failpoint), the tree is left at 59 original + 1 mutated, and the incumbent's
 * open-time inspection correctly reports `interruptedMutation: true` with
 * `recoveredMutation: "none"` — it classifies honestly and refuses to guess,
 * and the user is left holding a half-applied change.
 *
 * The same shape under Rust, with the host hard-killed by PID mid-transaction,
 * recovers to 60 original out of 60, `rolledBack: ["…"]`, staging removed,
 * zero temp debris. That is the single property this engine is for.
 *
 * # Measured boundary and owner decision
 *
 * The pooled host costs an accepted +1.98..2.56 ms median for one 4 KiB file
 * and +11.65..13.16 ms for ten. The owner approved that cost on 2026-08-17 in
 * exchange for the demonstrated 60/60 hard-kill recovery. There is no engine
 * selector and no TypeScript fallback: an unavailable native host refuses.
 * Workspace policy also refuses an entire batch containing a read-only target,
 * preserving the incumbent's protection without weakening the generic durable
 * file primitive for its other callers.
 */

import { createHash } from "node:crypto"
import path from "node:path"
import { CODEVALANCHE_WORKSPACE_OPERATION_UNDO_MAX_PATHS } from "./operations/undoLimits.ts"

import { resolveCodevalancheKernelHostPath } from "../../desktop/codevalancheKernelHostPath.ts"
import { requestFromKernelHost } from "../../desktop/codevalancheNativeKernelHostPool.ts"

/**
 * Where the Rust kernel keeps its journal, blobs and staging for a workspace.
 *
 * This mirrors `codevalanche-native-host`'s own choice exactly
 * (`root/.creator/mutations`). It is spelled here rather than inferred because
 * recovery has to look in the same place the apply wrote, and a recovery pass
 * pointed at the wrong directory reports a clean tree it never examined.
 */
export const CODEVALANCHE_WORKSPACE_RUST_MUTATION_STATE_DIR = path.join(/*turbopackIgnore: true*/ ".creator", "mutations")

export class CodevalancheWorkspaceMutationEngineError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "CodevalancheWorkspaceMutationEngineError"
    this.code = code
  }
}

/** Where the kernel host binary lives, or null when this build has none. */
function resolveCodevalancheWorkspaceMutationHostPath(
  env: NodeJS.ProcessEnv = getEnvironment(),
  repoRoot: string = process.cwd(),
): string | null {
  return resolveCodevalancheKernelHostPath({ env, repoRoot })
}

function requireHostPath(env: NodeJS.ProcessEnv, repoRoot: string): string {
  const hostPath = resolveCodevalancheWorkspaceMutationHostPath(env, repoRoot)
  if (!hostPath) {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_host_missing",
      "the Rust mutation engine was selected but no codevalanche-native-host binary was found; "
      + "build it or set CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH",
    )
  }
  return hostPath
}

export type CodevalancheWorkspaceRustMutationEntry = {
  readonly relativePath: string
  /** The bytes to land, or `null` to delete. */
  readonly content: string | null
  /**
   * What the caller read before proposing the change, or `null` if absent.
   *
   * A `Uint8Array` is THE BYTES ON DISK and is hashed as such. A `string` is
   * hashed as its UTF-8 encoding, which is the same digest only when the file
   * really is valid UTF-8 -- so a caller that read the file off disk must pass
   * the buffer, not the decoded text. See `baselineSha256` below for why.
   */
  readonly previousContent: string | Uint8Array | null
}

export type CodevalancheWorkspaceRustMutationResult = {
  readonly planSha256: string
  readonly receipt: Record<string, unknown>
}

/**
 * A batch id the Rust kernel will accept as a directory component.
 *
 * `TransactionId::parse` takes 1..=64 chars of `[A-Za-z0-9._-]` not starting
 * with a dot, because the id becomes a staging directory name. Turn ids in this
 * product are `cwmj_<uuid>` and `op_<uuid>` shapes that already fit, but a
 * summary-derived or user-derived id would not, so everything is folded here
 * rather than at the call site — an id that fails to parse is refused by the
 * host as a malformed payload, which reads like a protocol fault instead of
 * what it is.
 */
export function toCodevalancheWorkspaceRustBatchId(raw: string): string {
  const folded = raw.replace(/[^A-Za-z0-9._-]/gu, "-").replace(/^\.+/u, "")
  const bounded = folded.slice(0, 64)
  return bounded.length > 0 ? bounded : "codevalanche-mutation"
}

/**
 * The compare-and-swap digest, over the same bytes the kernel will hash.
 *
 * THE DEFECT THIS FIXES: this used to be `sha256(previousContent, "utf8")` on a
 * string the product had read with `readFile(.., "utf8")`, while the kernel
 * re-hashes the raw bytes
 * (`desktop/native/rust/kernel/codevalanche-workspace-kernel/src/patch.rs`,
 * `verify_baseline` -> `sha256_hex(&read_bytes(..))`). For any file that is not
 * valid UTF-8 the decode replaced each undecodable byte with U+FFFD, so the two
 * sides could never agree and the file failed its own baseline forever: save and
 * delete both died with the kernel's `stale_target` string at HTTP 500.
 */
function baselineSha256(content: string | Uint8Array): string {
  return typeof content === "string"
    ? createHash("sha256").update(content, "utf8").digest("hex")
    : createHash("sha256").update(content).digest("hex")
}

/**
 * Apply one all-or-nothing durable transaction through the Rust kernel.
 *
 * # Failure is a refusal, never a fallback
 *
 * Every path out of here that is not a completed transaction throws. It does
 * not quietly hand the work back to TypeScript. An engine that falls back on
 * error reports success while running the code the operator switched away from,
 * and the switch then proves nothing.
 *
 * # The baseline is sent even though TypeScript already checked it
 *
 * `assertWorkspaceMutationPreimagesFresh` runs above this call, so the digests
 * below are not the only staleness check — they are a second one, performed by
 * the process that is about to do the writing, against the bytes that are on
 * disk at that moment rather than the bytes TypeScript read earlier. The window
 * between those two moments is exactly where a concurrent editor lives.
 *
 * A `null` previous content is deliberately absent from the baseline rather
 * than present as some "absent" sentinel: the wire's baseline map is
 * path-to-digest, and inventing a sentinel digest would make a file that
 * appears in the window indistinguishable from one that never existed.
 */
export async function applyCodevalancheWorkspaceMutationWithRustKernel(input: {
  readonly workspaceRoot: string
  readonly batchId: string
  readonly summary: string
  readonly entries: readonly CodevalancheWorkspaceRustMutationEntry[]
  readonly env?: NodeJS.ProcessEnv
  readonly repoRoot?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  /** Product commit time persisted into the durable journal for crash repair. */
  readonly nowMs?: number
  readonly maxEdits?: number
}): Promise<CodevalancheWorkspaceRustMutationResult> {
  const hostPath = requireHostPath(input.env ?? getEnvironment(), input.repoRoot ?? process.cwd())

  if (input.entries.length === 0) {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_empty_batch",
      "the Rust mutation engine was handed a batch with no entries; an empty transaction "
      + "would produce a receipt for work that never happened",
    )
  }

  const baseline: Record<string, string> = {}
  if (input.maxEdits !== undefined && (!Number.isInteger(input.maxEdits) || input.maxEdits < 1 || input.maxEdits > CODEVALANCHE_WORKSPACE_OPERATION_UNDO_MAX_PATHS)) {
    throw new Error("Explicit workspace batch capacity must be between 1 and 2000 edits.")
  }
  const edits = input.entries.map((entry) => {
    const wirePath = entry.relativePath.replace(/\\/gu, "/")
    if (entry.previousContent !== null) {
      baseline[wirePath] = baselineSha256(entry.previousContent)
    }
    return entry.content === null
      ? { kind: "deleteFile" as const, path: wirePath }
      : { kind: "writeFile" as const, path: wirePath, content: entry.content }
  })

  let reply: Record<string, unknown>
  try {
    // Test-only pause at the last TS -> Rust boundary; the observer cannot alter the request or provide a fallback.
    await (getEnvironment().NODE_ENV === "test" ? (globalThis as Record<symbol, (() => void | Promise<void>) | undefined>)[Symbol.for("codevalanche.workspaceMutationKernelObserver")] : undefined)?.()
    reply = await requestFromKernelHost({
      executablePath: hostPath,
      capabilities: ["workspace_write"],
      timeoutMs: input.timeoutMs ?? 180_000,
      signal: input.signal,
      request: {
        type: "workspaceApply",
        // The root travels on the request envelope, not inside the batch: the
        // host overwrites `batch.root` with it, so a batch that disagreed would
        // be silently corrected rather than refused.
        root: input.workspaceRoot,
        nowMs: input.nowMs ?? Date.now(),
        batch: {
          batchId: toCodevalancheWorkspaceRustBatchId(input.batchId),
          root: ".",
          summary: input.summary,
          edits,
          baseline,
          ...(input.maxEdits === undefined ? {} : { options: {
            anchorTolerance: "exact", minRelocationScore: 0.72, minAnchorBytes: 3,
            maxEdits: input.maxEdits, maxFileBytes: 16 * 1024 * 1024, dryRun: false,
          } }),
        },
      },
    })
  } catch (error) {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_failed",
      `the Rust mutation engine refused the transaction: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (reply.result !== "applied") {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_unexpected_reply",
      `the Rust mutation engine answered ${String(reply.result)} instead of applied`,
    )
  }
  const planSha256 = reply.planSha256
  if (typeof planSha256 !== "string" || planSha256.length === 0) {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_unexpected_reply",
      "the Rust mutation engine returned no plan digest, so nothing identifies what it applied",
    )
  }
  const receipt = reply.receipt
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_unexpected_reply",
      "the Rust mutation engine returned no receipt for a transaction it says it applied",
    )
  }

  return { planSha256, receipt: receipt as Record<string, unknown> }
}

export type CodevalancheWorkspaceRustRecoveryReport = {
  readonly clean: boolean
  readonly rolledBack: readonly string[]
  readonly leftAlone: readonly string[]
  readonly completed: readonly {
    readonly id: string
    readonly committedAtMs: number
  }[]
  readonly failed: readonly unknown[]
  readonly stagingRemoved: number
  readonly blobsPruned: number
  readonly freedBytes: number
}

function parseCompletedTransactions(
  value: unknown,
): CodevalancheWorkspaceRustRecoveryReport["completed"] {
  if (!Array.isArray(value)) {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_unexpected_reply",
      "the Rust mutation engine recovery report omitted its completed transaction evidence",
    )
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new CodevalancheWorkspaceMutationEngineError(
        "mutation_engine_unexpected_reply",
        `the Rust recovery completed transaction at index ${index} is not an object`,
      )
    }
    const record = entry as Record<string, unknown>
    if (
      typeof record.id !== "string"
      || record.id.length === 0
      || !Number.isSafeInteger(record.committedAtMs)
      || (record.committedAtMs as number) < 0
      || (record.committedAtMs as number) > 8_640_000_000_000_000
    ) {
      throw new CodevalancheWorkspaceMutationEngineError(
        "mutation_engine_unexpected_reply",
        `the Rust recovery completed transaction at index ${index} has invalid commit evidence`,
      )
    }
    return {
      id: record.id,
      committedAtMs: record.committedAtMs as number,
    }
  })
}

/**
 * Roll every interrupted transaction in this workspace forward or back.
 *
 * # A partial recovery is never reported as a complete one
 *
 * `clean` comes from the kernel's own `is_clean()`, and `failed` is surfaced
 * verbatim rather than summarised away. A caller that renders "recovered"
 * without looking at `failed` is rendering a claim the kernel did not make;
 * the fields are separate here so that mistake has to be written on purpose.
 */
export async function recoverCodevalancheWorkspaceMutationsWithRustKernel(input: {
  readonly workspaceRoot: string
  readonly env?: NodeJS.ProcessEnv
  readonly repoRoot?: string
  readonly nowMs?: number
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}): Promise<CodevalancheWorkspaceRustRecoveryReport> {
  const env = input.env ?? getEnvironment()
  const hostPath = requireHostPath(env, input.repoRoot ?? process.cwd())

  let reply: Record<string, unknown>
  try {
    reply = await requestFromKernelHost({
      executablePath: hostPath,
      capabilities: ["workspace_write"],
      timeoutMs: input.timeoutMs ?? 180_000,
      signal: input.signal,
      request: {
        type: "workspaceRecover",
        root: input.workspaceRoot,
        stateDir: path.join(input.workspaceRoot, CODEVALANCHE_WORKSPACE_RUST_MUTATION_STATE_DIR),
        nowMs: input.nowMs ?? Date.now(),
      },
    })
  } catch (error) {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_recovery_failed",
      `the Rust mutation engine could not complete recovery: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (reply.result !== "recovered") {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_unexpected_reply",
      `the Rust mutation engine answered ${String(reply.result)} instead of recovered`,
    )
  }
  const report = reply.report as Record<string, unknown> | undefined
  if (!report || typeof report !== "object") {
    throw new CodevalancheWorkspaceMutationEngineError(
      "mutation_engine_unexpected_reply",
      "the Rust mutation engine reported recovery with no report to inspect",
    )
  }

  return {
    clean: reply.clean === true,
    rolledBack: (report.rolledBack ?? []) as readonly string[],
    leftAlone: (report.leftAlone ?? []) as readonly string[],
    completed: parseCompletedTransactions(report.completed),
    failed: (report.failed ?? []) as readonly unknown[],
    stagingRemoved: Number(report.stagingRemoved ?? 0),
    blobsPruned: Number(report.blobsPruned ?? 0),
    freedBytes: Number(report.freedBytes ?? 0),
  }
}
