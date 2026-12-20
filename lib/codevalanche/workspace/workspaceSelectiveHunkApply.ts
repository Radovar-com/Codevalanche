import { buildCodevalancheWorkspaceDiffReadModel } from "./workspaceDiffReadModel.ts"
import type { CodevalancheWorkspaceFileDiffHunk } from "./workspaceSchemas.ts"

const SHA256_PATTERN = /^[a-f0-9]{64}$/
const HUNK_ID_PATTERN = /^hunk_[a-f0-9]{32}$/

export type CodevalancheWorkspaceHunkChoice = {
  hunkId: string
  decision: "accepted" | "rejected"
}

export type CodevalancheWorkspaceWholeFileSelectiveAction = {
  action: "none" | "create" | "delete"
  diffSha256: string
  beforeSha256: string | null
  afterSha256: string | null
  hunkIds: string[]
  // Exact bytes to restore for a "create"; null otherwise.
  content: string | null
  // Exact current-content hash a "delete" must match; null otherwise.
  expectedContentSha256: string | null
}

export type CodevalancheWorkspaceSelectiveHunkMaterialization = {
  content: string
  expectedPreviousContentSha256: string
  diffSha256: string
  beforeSha256: string | null
  afterSha256: string | null
  hunkIds: string[]
}

export function materializeCodevalancheWorkspaceSelectiveHunks(input: {
  path: string
  beforeContent: string
  afterContent: string
  expectedDiffSha256: string
  choices: readonly CodevalancheWorkspaceHunkChoice[]
}): CodevalancheWorkspaceSelectiveHunkMaterialization {
  if (
    typeof input.path !== "string" ||
    !input.path ||
    typeof input.beforeContent !== "string" ||
    typeof input.afterContent !== "string" ||
    !SHA256_PATTERN.test(input.expectedDiffSha256)
  ) {
    throw new Error("Invalid selective hunk materialization input.")
  }
  if (hasLoneCarriageReturn(input.beforeContent) || hasLoneCarriageReturn(input.afterContent)) {
    throw new Error("Selective hunk apply does not support lone CR line endings.")
  }

  const diff = buildCodevalancheWorkspaceDiffReadModel({
    path: input.path,
    beforeContent: input.beforeContent,
    afterContent: input.afterContent,
  })
  if (diff.diffSha256 !== input.expectedDiffSha256) {
    throw new Error("Selective hunk apply refused a stale diff generation.")
  }
  if (diff.status !== "modified" || diff.hunks.length === 0) {
    throw new Error("The byte change is not represented by complete hunks.")
  }
  if (diff.hunks.some((hunk) => hunk.truncated)) {
    throw new Error("Selective hunk apply refused a truncated hunk.")
  }
  if (!diff.afterSha256) {
    throw new Error("Selective hunk apply requires a current text preimage.")
  }

  const decisions = validateExactChoices(diff.hunks, input.choices)
  const beforeRecords = splitContentIntoLogicalRecords(input.beforeContent)
  const afterRecords = splitContentIntoLogicalRecords(input.afterContent)
  const materialize = (choiceByHunk: ReadonlyMap<string, "accepted" | "rejected">) =>
    materializeFromRecords({
      hunks: diff.hunks,
      choiceByHunk,
      beforeRecords,
      afterRecords,
    })

  const allAccepted = new Map(diff.hunks.map((hunk) => [hunk.id, "accepted" as const]))
  const allRejected = new Map(diff.hunks.map((hunk) => [hunk.id, "rejected" as const]))
  if (
    materialize(allAccepted) !== input.afterContent ||
    materialize(allRejected) !== input.beforeContent
  ) {
    throw new Error("The byte change is not represented by complete hunks.")
  }

  return {
    content: materialize(decisions),
    expectedPreviousContentSha256: diff.afterSha256,
    diffSha256: diff.diffSha256,
    beforeSha256: diff.beforeSha256,
    afterSha256: diff.afterSha256,
    hunkIds: diff.hunks.map((hunk) => hunk.id),
  }
}

export function materializeCodevalancheWorkspaceWholeFileSelectiveAction(input: {
  path: string
  beforeContent: string | null
  afterContent: string | null
  expectedDiffSha256: string
  choices: readonly CodevalancheWorkspaceHunkChoice[]
}): CodevalancheWorkspaceWholeFileSelectiveAction {
  if (
    typeof input.path !== "string" ||
    !input.path ||
    !SHA256_PATTERN.test(input.expectedDiffSha256) ||
    (input.beforeContent === null) === (input.afterContent === null)
  ) {
    throw new Error("Invalid whole-file selective apply input.")
  }
  const presentContent = input.beforeContent ?? input.afterContent ?? ""
  if (presentContent.includes(String.fromCharCode(0))) {
    throw new Error("Selective apply refused a binary file representation.")
  }
  if (hasLoneCarriageReturn(presentContent)) {
    throw new Error("Selective hunk apply does not support lone CR line endings.")
  }

  const diff = buildCodevalancheWorkspaceDiffReadModel({
    path: input.path,
    beforeContent: input.beforeContent,
    afterContent: input.afterContent,
  })
  if (diff.diffSha256 !== input.expectedDiffSha256) {
    throw new Error("Selective hunk apply refused a stale diff generation.")
  }
  if ((diff.status !== "added" && diff.status !== "removed") || diff.hunks.length !== 1) {
    throw new Error("The byte change is not represented by complete hunks.")
  }
  if (diff.hunks.some((hunk) => hunk.truncated)) {
    throw new Error("Selective hunk apply refused a truncated hunk.")
  }

  const decisions = validateExactChoices(diff.hunks, input.choices)
  const decision = decisions.get(diff.hunks[0]!.id)!
  const hunkIds = diff.hunks.map((hunk) => hunk.id)

  if (decision === "accepted") {
    return {
      action: "none",
      diffSha256: diff.diffSha256,
      beforeSha256: diff.beforeSha256,
      afterSha256: diff.afterSha256,
      hunkIds,
      content: null,
      expectedContentSha256: null,
    }
  }

  if (diff.status === "added") {
    // Reverting an added file removes it, guarded by the exact current bytes.
    if (!diff.afterSha256) {
      throw new Error("Selective hunk apply requires a current text preimage.")
    }
    return {
      action: "delete",
      diffSha256: diff.diffSha256,
      beforeSha256: diff.beforeSha256,
      afterSha256: diff.afterSha256,
      hunkIds,
      content: null,
      expectedContentSha256: diff.afterSha256,
    }
  }

  // Reverting a removed file restores the exact snapshot bytes; the file must
  // still be absent when the write happens (CAS "absent").
  return {
    action: "create",
    diffSha256: diff.diffSha256,
    beforeSha256: diff.beforeSha256,
    afterSha256: diff.afterSha256,
    hunkIds,
    content: input.beforeContent,
    expectedContentSha256: null,
  }
}

function validateExactChoices(
  hunks: readonly CodevalancheWorkspaceFileDiffHunk[],
  choices: readonly CodevalancheWorkspaceHunkChoice[],
): ReadonlyMap<string, "accepted" | "rejected"> {
  if (!Array.isArray(choices)) {
    throw new Error("Selective hunk apply requires exactly one decision for every hunk.")
  }
  const knownIds = new Set(hunks.map((hunk) => hunk.id))
  const decisions = new Map<string, "accepted" | "rejected">()
  for (const choice of choices) {
    if (
      !choice ||
      typeof choice.hunkId !== "string" ||
      !HUNK_ID_PATTERN.test(choice.hunkId) ||
      (choice.decision !== "accepted" && choice.decision !== "rejected")
    ) {
      throw new Error("Invalid selective hunk decision.")
    }
    if (decisions.has(choice.hunkId)) {
      throw new Error("Selective hunk apply refused a duplicate hunk decision.")
    }
    if (!knownIds.has(choice.hunkId)) {
      throw new Error("Selective hunk apply refused an unknown hunk.")
    }
    decisions.set(choice.hunkId, choice.decision)
  }
  if (decisions.size !== hunks.length) {
    throw new Error("Selective hunk apply requires exactly one decision for every hunk.")
  }
  return decisions
}

function materializeFromRecords(input: {
  hunks: readonly CodevalancheWorkspaceFileDiffHunk[]
  choiceByHunk: ReadonlyMap<string, "accepted" | "rejected">
  beforeRecords: readonly string[]
  afterRecords: readonly string[]
}): string {
  const output: string[] = []
  let oldCursor = 0

  for (const hunk of input.hunks) {
    const oldIndex = hunk.oldCount === 0 ? hunk.oldStart : Math.max(0, hunk.oldStart - 1)
    const newIndex = hunk.newCount === 0 ? hunk.newStart : Math.max(0, hunk.newStart - 1)
    if (
      oldIndex < oldCursor ||
      oldIndex + hunk.oldCount > input.beforeRecords.length ||
      newIndex + hunk.newCount > input.afterRecords.length
    ) {
      throw new Error("Selective hunk ranges do not match the exact file bytes.")
    }

    output.push(...input.beforeRecords.slice(oldCursor, oldIndex))
    if (input.choiceByHunk.get(hunk.id) === "accepted") {
      output.push(...input.afterRecords.slice(newIndex, newIndex + hunk.newCount))
    } else {
      output.push(...input.beforeRecords.slice(oldIndex, oldIndex + hunk.oldCount))
    }
    oldCursor = oldIndex + hunk.oldCount
  }

  output.push(...input.beforeRecords.slice(oldCursor))
  return output.join("")
}

function splitContentIntoLogicalRecords(content: string): string[] {
  const logicalLines = content.split(/\r?\n/)
  const records: string[] = []
  let cursor = 0
  for (const line of logicalLines) {
    const start = cursor
    cursor += line.length
    if (content.startsWith("\r\n", cursor)) {
      cursor += 2
    } else if (content.startsWith("\n", cursor)) {
      cursor += 1
    }
    records.push(content.slice(start, cursor))
  }
  if (cursor !== content.length) {
    throw new Error("Selective hunk ranges do not match the exact file bytes.")
  }
  return records
}

function hasLoneCarriageReturn(content: string) {
  return /\r(?!\n)/.test(content)
}
