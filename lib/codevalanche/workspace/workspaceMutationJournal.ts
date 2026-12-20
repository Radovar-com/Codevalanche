import {
  countCodevalancheStartupWork,
  measureCodevalancheStartupWorkAsync,
} from "../../observability/codevalancheStartupWork.ts"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"

import {
  prepareContainedCodevalancheMetadataWritePath,
  resolveCodevalancheWorkspaceInternalMetadataPath,
  resolveCodevalancheWorkspaceMetadataStorageRoot,
} from "./workspaceInternalMetadataPath.ts"
import { createLogger } from "../../observability/logger.ts"
import { resolveWorkspaceFilePath } from "./workspaceStoreFileTree.ts"
import { sweepWorkspaceAtomicWriteTempFiles } from "./workspaceAtomicWrite.ts"
import {
  CODEVALANCHE_WORKSPACE_RUST_MUTATION_STATE_DIR,
  recoverCodevalancheWorkspaceMutationsWithRustKernel,
  type CodevalancheWorkspaceRustRecoveryReport,
} from "./workspaceMutationEngine.ts"

const MUTATION_JOURNAL_FILENAME = "mutation-journal.json"

const WorkspaceMutationJournalFileSchema = z.object({
  relativePath: z.string().min(1),
  action: z.enum(["write", "delete"]),
  contentSha256: z.string().nullable(),
  previousContentSha256: z.string().nullable(),
}).strict()

const WorkspaceMutationJournalSchema = z.object({
  version: z.literal(1),
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
  source: z.string().min(1),
  actor: z.string().min(1),
  summary: z.string().min(1),
  turnId: z.string().nullable(),
  createdAt: z.string().min(1),
  files: z.array(WorkspaceMutationJournalFileSchema).min(1),
}).strict()

export type WorkspaceMutationJournal = z.infer<typeof WorkspaceMutationJournalSchema>

export type WorkspaceMutationJournalReadResult =
  | {
    status: "clear"
    journal: null
    error: null
  }
  | {
    status: "present"
    journal: WorkspaceMutationJournal
    error: null
  }
  | {
    status: "corrupt"
    journal: null
    error: string
  }

export type WorkspaceDurabilityStatus = {
  journal: WorkspaceMutationJournalReadResult
  interruptedMutation: boolean
  recoveredMutation: "none" | "completed" | "rolled_back"
  staleTempFilesRemoved: number
  staleTempFilePaths: string[]
  checkedAt: string
  /**
   * What the Rust kernel's own recovery pass did.
   *
   * Deliberately a SEPARATE field from the legacy `recoveredMutation` rather than folded
   * into it. The two describe different journals with different contents, and a
   * reader that saw one value could not tell which mechanism produced it — nor
   * that a Rust rollback of an interrupted transaction says nothing about the
   * TypeScript journal sitting beside it, or the reverse.
   */
  rustRecovery: CodevalancheWorkspaceRustRecoveryReport
}

const workspaceMutationJournalLogger = createLogger("codevalanche.workspace.mutation-journal")

const latestDurabilityStatusByRoot = new Map<string, { status: WorkspaceDurabilityStatus; evidence: string }>()

/**
 * A cheap fingerprint of everything a durability inspection is an answer ABOUT.
 *
 * Sharing one inspection per root for the life of the process removed a real
 * cost — every manifest read used to run a full kernel recovery, so a sidebar of
 * fourteen projects meant fourteen host round-trips per page. What it also did,
 * unintentionally, was turn "opening a workspace runs recovery" into "the FIRST
 * open in this process ran recovery": a journal that appears afterwards — left
 * by a crashed child process, or by a pre-Rust build whose workspace this
 * process had already read once — was never looked at again until restart.
 *
 * This is the difference between caching the ANSWER and caching the QUESTION.
 * The three paths below are the entire input: the legacy TypeScript journal
 * file, the Rust kernel's journal directory, and its staging area. Re-deriving
 * the fingerprint costs one `stat` plus two small directory listings — a few
 * syscalls against a process launch and a lock file — and it is exact rather
 * than clock-based, so a change landing inside one filesystem timestamp tick
 * still invalidates.
 *
 * Unreadable is its own value, not a throw: a root that has been removed under
 * us must re-inspect (and report), never serve a stale "healthy".
 *
 * THE THREE READS ARE ASKED TOGETHER (N22, 13 Oct). This runs on every
 * workspace read that opens a project — 227 times in the owner's first fifteen
 * seconds (0.2.9284, `startup event loop observed`) — and it used to be one
 * `stat`, then one listing, then the other, then one `stat` per entry, each
 * waiting for the last. None of them depends on another, so they now go out at
 * once and the entries of a listing are stat'ed together. The fingerprint is
 * assembled in the same fixed order from the same facts, so it is the same
 * string, byte for byte; only the number of round trips a caller waits for
 * changes (three plus one per entry, down to two).
 */
async function readWorkspaceDurabilityEvidence(workspaceRoot: string): Promise<string> {
  countCodevalancheStartupWork("workspaceDurabilityEvidence")
  const parts = await Promise.all([
    fs.stat(/*turbopackIgnore: true*/ getWorkspaceMutationJournalPath(workspaceRoot)).then(
      (journalStat) => `journal:${journalStat.size}:${journalStat.mtimeMs}`,
      () => "journal:absent",
    ),
    describeWorkspaceDurabilityDirectory(workspaceRoot, "journal"),
    describeWorkspaceDurabilityDirectory(workspaceRoot, "staging"),
  ])
  return parts.join("|")
}

async function describeWorkspaceDurabilityDirectory(workspaceRoot: string, name: "journal" | "staging"): Promise<string> {
  const directory = path.join(/*turbopackIgnore: true*/ workspaceRoot, CODEVALANCHE_WORKSPACE_RUST_MUTATION_STATE_DIR, name)
  let entryNames: string[]
  try {
    entryNames = (await fs.readdir(/*turbopackIgnore: true*/ directory, { withFileTypes: true })).map((entry) => entry.name)
  } catch (error) {
    // ENOTDIR is the case the durability suite plants deliberately: a FILE
    // where the kernel's journal directory must be. It is a change of shape,
    // and it has to invalidate rather than read as "no directory yet".
    return `${name}:${(error as NodeJS.ErrnoException)?.code ?? "unreadable"}`
  }
  const described = await Promise.all(entryNames.sort((left, right) => left.localeCompare(right)).map(async (entryName) => {
    try {
      const entryStat = await fs.stat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ directory, entryName))
      return `${entryName}:${entryStat.isDirectory() ? "d" : entryStat.size}:${entryStat.mtimeMs}`
    } catch {
      return `${entryName}:gone`
    }
  }))
  return `${name}:[${described.join(",")}]`
}
const clearWorkspaceMutationJournalReadResult: WorkspaceMutationJournalReadResult = {
  status: "clear",
  journal: null,
  error: null,
}

async function clearWorkspaceMutationJournal(workspaceRoot: string) {
  try {
    await fs.rm(/*turbopackIgnore: true*/ await prepareContainedCodevalancheMetadataWritePath({
      workspaceRoot, relativeSegments: [MUTATION_JOURNAL_FILENAME], refusalLabel: "Workspace mutation journal",
    }), { force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
  }
}

async function readWorkspaceMutationJournal(workspaceRoot: string): Promise<WorkspaceMutationJournalReadResult> {
  try {
    const source = await fs.readFile(/*turbopackIgnore: true*/ getWorkspaceMutationJournalPath(workspaceRoot), "utf8")
    return {
      status: "present",
      journal: WorkspaceMutationJournalSchema.parse(JSON.parse(source)),
      error: null,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        status: "clear",
        journal: null,
        error: null,
      }
    }
    return {
      status: "corrupt",
      journal: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * How a failed kernel recovery pass reaches the caller.
 *
 * `throw` is for a caller about to MUTATE: it must not touch a tree whose last
 * transaction may be half-applied. `report` is for a caller that only wants to
 * LOOK — the Studio page, an editor read. There the throw turned a transient
 * condition (two renders of the same project racing for the kernel's lock
 * file, which "Remove project" produces by design with its push-then-refresh)
 * into a dead "Studio recovery" screen for the whole app. A look-only caller
 * gets the failure inside `rustRecovery.failed`, and the status is not cached,
 * so the next open tries the recovery again.
 */
export type WorkspaceDurabilityRecoveryFailurePolicy = "throw" | "report"

const RECOVERY_RETRY_DELAY_MS = 150

async function recoverWithOneRetry(workspaceRoot: string) {
  try {
    return await measureCodevalancheStartupWorkAsync("workspaceRecovery", () => recoverCodevalancheWorkspaceMutationsWithRustKernel({ workspaceRoot }))
  } catch (firstError) {
    // Lock contention between two concurrent opens of the same project clears
    // in milliseconds; a real recovery failure does not. One retry separates
    // them without hiding the second.
    await measureCodevalancheStartupWorkAsync("workspaceRecoveryRetry", () => new Promise((resolve) => setTimeout(resolve, RECOVERY_RETRY_DELAY_MS)))
    try {
      return await measureCodevalancheStartupWorkAsync("workspaceRecovery", () => recoverCodevalancheWorkspaceMutationsWithRustKernel({ workspaceRoot }))
    } catch {
      throw firstError
    }
  }
}

function buildFailedRustRecoveryReport(error: unknown): CodevalancheWorkspaceRustRecoveryReport {
  return {
    clean: false,
    rolledBack: [],
    leftAlone: [],
    completed: [],
    failed: [error instanceof Error ? error.message : String(error)],
    stagingRemoved: 0,
    blobsPruned: 0,
    freedBytes: 0,
  }
}

export async function inspectWorkspaceDurabilityOnOpen(
  workspaceRoot: string,
  input: {
    completeRecoveredMutation?: (journal: WorkspaceMutationJournal) => Promise<boolean>
    completeRecoveredRustMutations?: (
      completed: CodevalancheWorkspaceRustRecoveryReport["completed"],
    ) => Promise<void>
    recoveryFailure?: WorkspaceDurabilityRecoveryFailurePolicy
  } = {},
) {
  let sweep: Awaited<ReturnType<typeof sweepWorkspaceAtomicWriteTempFiles>> = { removedCount: 0, removedPaths: [] }
  // With the Rust engine selected, an interrupted transaction is rolled back
  // from its durable pre-images before anything else looks at the tree — the
  // incumbent below can only classify a mixed state, never repair one, so the
  // repair has to happen first or it never happens at all.
  //
  // A recovery failure throws for a mutating caller. Opening a workspace whose
  // last transaction is half-applied, and saying nothing, is the exact outcome
  // this engine exists to remove. A look-only caller receives the failure as
  // part of the status instead; see WorkspaceDurabilityRecoveryFailurePolicy.
  let rustRecovery: CodevalancheWorkspaceRustRecoveryReport
  let recoveryFailed = false
  try {
    sweep = await sweepWorkspaceAtomicWriteTempFiles(resolveCodevalancheWorkspaceMetadataStorageRoot(workspaceRoot))
    rustRecovery = await recoverWithOneRetry(workspaceRoot)
    // A turn surrounds app-owned transactions: their intermediate pre-images
    // must be restored first so they cannot overwrite the turn's older baseline.
    const { recoverAgentTurnsOnWorkspaceOpen } = await import("./workspaceAgentTurnRecovery.ts")
    await recoverAgentTurnsOnWorkspaceOpen(workspaceRoot)
  } catch (error) {
    if ((input.recoveryFailure ?? "throw") === "throw") throw error
    recoveryFailed = true
    rustRecovery = buildFailedRustRecoveryReport(error)
    workspaceMutationJournalLogger.warn(
      { err: error, workspaceRoot },
      "Kernel recovery could not run while opening a workspace for reading; opened without it.",
    )
  }
  if (rustRecovery.completed.length > 0) {
    await input.completeRecoveredRustMutations?.(rustRecovery.completed)
  }
  let journal = await readWorkspaceMutationJournal(workspaceRoot)
  let recoveredMutation: WorkspaceDurabilityStatus["recoveredMutation"] = "none"
  if (journal.status === "present") {
    recoveredMutation = await recoverWorkspaceMutationJournalIfSafe(workspaceRoot, journal.journal, input)
    if (recoveredMutation !== "none") {
      journal = clearWorkspaceMutationJournalReadResult
    }
  }
  const status: WorkspaceDurabilityStatus = {
    journal,
    interruptedMutation: journal.status !== "clear",
    recoveredMutation,
    staleTempFilesRemoved: sweep.removedCount,
    staleTempFilePaths: sweep.removedPaths,
    checkedAt: new Date().toISOString(),
    rustRecovery,
  }
  // A status whose recovery did not run is not a fact about the tree; caching
  // it would make one contended open a permanent answer.
  //
  // The evidence is read AFTER the pass, so what is remembered is the state the
  // inspection left behind — a recovery that swept staging and cleared the
  // journal must not be invalidated by its own work on the very next read.
  if (!recoveryFailed) {
    latestDurabilityStatusByRoot.set(path.resolve(workspaceRoot), {
      status,
      evidence: await readWorkspaceDurabilityEvidence(workspaceRoot),
    })
  }
  return status
}

const inFlightDurabilityInspections = new Map<string, Promise<WorkspaceDurabilityStatus>>()

/**
 * The Studio page's view of a project's durability. Look-only: a recovery that
 * cannot run is reported, not thrown, and two renders that ask at the same
 * time (push, then refresh) share one inspection instead of racing the kernel
 * for its lock file.
 */
export async function getLatestWorkspaceDurabilityStatus(
  workspaceRoot: string,
  input: {
    completeRecoveredMutation?: (journal: WorkspaceMutationJournal) => Promise<boolean>
    completeRecoveredRustMutations?: (
      completed: CodevalancheWorkspaceRustRecoveryReport["completed"],
    ) => Promise<void>
  } = {},
) {
  const key = path.resolve(workspaceRoot)
  // THE IN-FLIGHT CHECK COMES FIRST, BEFORE THE AWAIT.
  //
  // It used to come after `await readWorkspaceDurabilityEvidence`, which made
  // the sharing hold on a COLD cache (that path never awaits) and fail on a warm
  // one. Every caller that found the cache warm and the evidence moved — which
  // is every caller in the window after ANY workspace write, and every caller at
  // once when a listing fans out over the registry — resumed from the same await
  // with the map still empty, and each started its own inspection. N concurrent
  // readers of one root then raced the kernel for its lock file: N host round
  // trips, and the retry in `recoverWithOneRetry` exists precisely because that
  // contention is what it looks like from the inside.
  //
  // Reading the map before any await makes one inspection per root per moment
  // unconditional. It shares nothing else: the inspection they now share is the
  // SAME inspection each of them would have started, taken with the same
  // recovery, and the evidence check below is unchanged.
  const shared = inFlightDurabilityInspections.get(key)
  if (shared) {
    countCodevalancheStartupWork("workspaceDurabilityShared")
    return shared
  }
  const cached = latestDurabilityStatusByRoot.get(key)
  // Serve the cached answer only while the question has not changed. See
  // `readWorkspaceDurabilityEvidence`: this keeps the round-trip the cache was
  // added to remove, and gives back the guarantee it removed with it.
  if (cached && cached.evidence === await readWorkspaceDurabilityEvidence(workspaceRoot)) {
    countCodevalancheStartupWork("workspaceDurabilityShared")
    return cached.status
  }
  if (cached) latestDurabilityStatusByRoot.delete(key)
  // Re-checked after the await above: another caller may have registered its
  // inspection while this one was reading the evidence.
  const inFlight = inFlightDurabilityInspections.get(key)
  if (inFlight) {
    countCodevalancheStartupWork("workspaceDurabilityShared")
    return inFlight
  }
  const inspection = inspectWorkspaceDurabilityOnOpen(workspaceRoot, { ...input, recoveryFailure: "report" })
    .finally(() => {
      inFlightDurabilityInspections.delete(key)
    })
  inFlightDurabilityInspections.set(key, inspection)
  return inspection
}

export function getWorkspaceMutationJournalPath(workspaceRoot: string) {
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, MUTATION_JOURNAL_FILENAME)
}

function hashWorkspaceMutationContent(content: string) {
  return createHash("sha256").update(content, "utf8").digest("hex")
}

async function recoverWorkspaceMutationJournalIfSafe(
  workspaceRoot: string,
  journal: WorkspaceMutationJournal,
  input: {
    completeRecoveredMutation?: (journal: WorkspaceMutationJournal) => Promise<boolean>
  },
): Promise<WorkspaceDurabilityStatus["recoveredMutation"]> {
  const state = await classifyWorkspaceMutationJournalDiskState(workspaceRoot, journal)
  if (state === "rolled_back") {
    await clearWorkspaceMutationJournal(workspaceRoot)
    return "rolled_back"
  }
  if (state !== "completed") {
    return "none"
  }
  if (!input.completeRecoveredMutation) {
    return "none"
  }

  let completed = false
  try {
    completed = await input.completeRecoveredMutation(journal)
  } catch {
    completed = false
  }
  if (!completed) {
    return "none"
  }
  await clearWorkspaceMutationJournal(workspaceRoot)
  return "completed"
}

async function classifyWorkspaceMutationJournalDiskState(
  workspaceRoot: string,
  journal: WorkspaceMutationJournal,
) {
  try {
    if (journal.files.some((file) => file.action === "write" && file.contentSha256 === null)) {
      return "mixed"
    }
    const currentHashes = await Promise.all(journal.files.map((file) =>
      readWorkspaceJournalFileContentSha256(workspaceRoot, file.relativePath),
    ))
    const allCompleted = journal.files.every((file, index) => {
      const expectedHash = file.action === "delete" ? null : file.contentSha256
      return currentHashes[index] === expectedHash
    })
    if (allCompleted) return "completed"

    const allRolledBack = journal.files.every((file, index) =>
      currentHashes[index] === file.previousContentSha256,
    )
    if (allRolledBack) return "rolled_back"
  } catch {
    return "mixed"
  }

  return "mixed"
}

async function readWorkspaceJournalFileContentSha256(workspaceRoot: string, relativePath: string) {
  const filePath = resolveWorkspaceJournalFilePath(workspaceRoot, relativePath)
  try {
    const content = await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8")
    return hashWorkspaceMutationContent(content)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null
    }
    throw error
  }
}

function resolveWorkspaceJournalFilePath(workspaceRoot: string, relativePath: string) {
  return resolveWorkspaceFilePath(workspaceRoot, relativePath)
}
