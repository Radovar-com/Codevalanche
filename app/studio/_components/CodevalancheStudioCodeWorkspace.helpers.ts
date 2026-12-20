import { translateCodevalancheStudio as studioT, type CodevalancheStudioMessage } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"

const FILE_TEMPLATE_OPTIONS = [
  {
    id: "route_page",
    defaultPath: "app/new-flow/page.tsx",
  },
  {
    id: "component",
    defaultPath: "components/generated/FeatureCard.tsx",
  },
  {
    id: "contract",
    defaultPath: "lib/contracts/generatedFlow.ts",
  },
] as const

export type FileTemplateId = (typeof FILE_TEMPLATE_OPTIONS)[number]["id"]
export type FileOperationKind = "duplicate" | "rename"

export function normalizeCodevalancheStudioEditorLineEndings(content: string) {
  return content.replace(/\r\n?/g, "\n")
}

export async function digestCodevalancheStudioFileContentSha256(content: string) {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.sha256Unavailable, studioT("studio.files.sha256Unavailable"))
  }
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(content))
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("")
}

export function preserveCodevalancheStudioFileLineEndings(content: string, baseline: string) {
  const normalized = normalizeCodevalancheStudioEditorLineEndings(content)
  const baselineSeparators = baseline.match(/\r\n|\r|\n/g) || []
  if (baselineSeparators.length === 0) return normalized
  const fallbackSeparator = resolveDominantLineSeparator(baselineSeparators)
  const lines = normalized.split("\n")
  const baselineLines = normalizeCodevalancheStudioEditorLineEndings(baseline).split("\n")

  // Retain the incumbent prefix/suffix anchors and align unique interior
  // lines, so separated edits do not send unchanged lines to the fallback.
  const maxShared = Math.min(lines.length, baselineLines.length)
  let prefixLength = 0
  while (prefixLength < maxShared && lines[prefixLength] === baselineLines[prefixLength]) {
    prefixLength++
  }
  let suffixLength = 0
  while (
    suffixLength < maxShared - prefixLength
    && lines[lines.length - 1 - suffixLength] === baselineLines[baselineLines.length - 1 - suffixLength]
  ) {
    suffixLength++
  }

  const separators = new Array<string>(lines.length).fill(fallbackSeparator)
  for (let index = 0; index < prefixLength; index++) {
    separators[index] = baselineSeparators[index] || fallbackSeparator
  }
  for (let index = lines.length - suffixLength; index < lines.length; index++) {
    const baselineIndex = baselineLines.length - (lines.length - index)
    separators[index] = baselineSeparators[baselineIndex] || fallbackSeparator
  }

  const baselineEnd = baselineLines.length - suffixLength
  const editedEnd = lines.length - suffixLength
  const anchors = findUniqueEditorLineAnchors(baselineLines, lines, prefixLength, baselineEnd, editedEnd)
  // A sentinel closes the last gap; it does not identify another output line.
  anchors.push({ baselineIndex: baselineEnd, editedIndex: editedEnd })
  let baselineCursor = prefixLength
  let editedCursor = prefixLength
  for (const anchor of anchors) {
    // Equal-size local gaps retain positional replacement semantics. Ambiguous
    // unequal gaps keep the existing dominant-separator fallback.
    if (anchor.baselineIndex - baselineCursor === anchor.editedIndex - editedCursor) {
      for (let index = editedCursor; index < anchor.editedIndex; index++) {
        separators[index] = baselineSeparators[baselineCursor + index - editedCursor] || fallbackSeparator
      }
    }
    if (anchor.editedIndex < editedEnd) {
      separators[anchor.editedIndex] = baselineSeparators[anchor.baselineIndex] || fallbackSeparator
    }
    baselineCursor = anchor.baselineIndex + 1
    editedCursor = anchor.editedIndex + 1
  }

  return lines.map((line, index) => {
    if (index === lines.length - 1) return line
    return `${line}${separators[index]}`
  }).join("")
}

type EditorLineAnchor = { baselineIndex: number; editedIndex: number }

function uniqueEditorLinePositions(lines: string[], start: number, end: number) {
  const positions = new Map<string, number>()
  for (let index = start; index < end; index++) {
    const text = lines[index]!
    positions.set(text, positions.has(text) ? -1 : index)
  }
  return positions
}

function findUniqueEditorLineAnchors(
  baseline: string[],
  edited: string[],
  start: number,
  baselineEnd: number,
  editedEnd: number,
): EditorLineAnchor[] {
  const baselinePositions = uniqueEditorLinePositions(baseline, start, baselineEnd)
  const editedPositions = uniqueEditorLinePositions(edited, start, editedEnd)
  const candidates: EditorLineAnchor[] = []
  for (let index = start; index < editedEnd; index++) {
    const text = edited[index]!
    const baselineIndex = baselinePositions.get(text)
    if (baselineIndex !== undefined && baselineIndex >= 0 && editedPositions.get(text) === index) {
      candidates.push({ baselineIndex, editedIndex: index })
    }
  }

  // One LIS pass selects deterministic non-crossing anchors; no gap recurses
  // into another diff or allocates a pairwise line matrix.
  const tails: number[] = []
  const previous = new Int32Array(candidates.length).fill(-1)
  for (let index = 0; index < candidates.length; index++) {
    const baselineIndex = candidates[index]!.baselineIndex
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (candidates[tails[middle]!]!.baselineIndex < baselineIndex) low = middle + 1
      else high = middle
    }
    if (low > 0) previous[index] = tails[low - 1]!
    tails[low] = index
  }
  const anchors: EditorLineAnchor[] = []
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]!) {
    anchors.push(candidates[index]!)
  }
  return anchors.reverse()
}

function resolveDominantLineSeparator(separators: string[]) {
  let crLfCount = 0
  let lfCount = 0
  let crCount = 0
  for (const separator of separators) {
    if (separator === "\r\n") crLfCount++
    else if (separator === "\n") lfCount++
    else crCount++
  }
  if (crLfCount > lfCount && crLfCount >= crCount) return "\r\n"
  if (crCount > lfCount && crCount > crLfCount) return "\r"
  return "\n"
}

// Sibling path for "save copy" conflict resolution, e.g.
// app/page.tsx -> app/page.conflict-20260716-213005.tsx
export function buildConflictCopyPath(originalPath: string, at: Date) {
  const stamp = [
    at.getUTCFullYear(),
    String(at.getUTCMonth() + 1).padStart(2, "0"),
    String(at.getUTCDate()).padStart(2, "0"),
  ].join("") + "-" + [
    String(at.getUTCHours()).padStart(2, "0"),
    String(at.getUTCMinutes()).padStart(2, "0"),
    String(at.getUTCSeconds()).padStart(2, "0"),
  ].join("")
  const separatorIndex = originalPath.lastIndexOf("/")
  const directory = separatorIndex === -1 ? "" : originalPath.slice(0, separatorIndex + 1)
  const fileName = separatorIndex === -1 ? originalPath : originalPath.slice(separatorIndex + 1)
  const dotIndex = fileName.lastIndexOf(".")
  const stem = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName
  const extension = dotIndex > 0 ? fileName.slice(dotIndex) : ""
  return `${directory}${stem}.conflict-${stamp}${extension}`
}

export function getFileTemplateOptions() {
  return FILE_TEMPLATE_OPTIONS
}

export function getDefaultNewFilePath(templateId: FileTemplateId) {
  return FILE_TEMPLATE_OPTIONS.find((template) => template.id === templateId)?.defaultPath || "app/new-flow/page.tsx"
}

export function isDefaultNewFilePath(path: string) {
  return FILE_TEMPLATE_OPTIONS.some((template) => template.defaultPath === path)
}

export function suggestDuplicatedFilePath(path: string) {
  const normalized = path.replace(/\\/g, "/")
  const lastSlash = normalized.lastIndexOf("/")
  const directory = lastSlash >= 0 ? normalized.slice(0, lastSlash + 1) : ""
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
  const lastDot = fileName.lastIndexOf(".")
  if (lastDot <= 0) {
    return `${directory}${fileName}.copy`
  }
  return `${directory}${fileName.slice(0, lastDot)}.copy${fileName.slice(lastDot)}`
}

// Only allowlisted causes cross the file editor's presentation boundary.
// Requests, conflict handling and navigation keep their existing owners.
const FILE_ACTION_FAILURES = {
  save: ["studio.files.saveFailed", "CV-FILE-001"],
  saveCopy: ["studio.files.saveCopyFailed", "CV-FILE-002"],
  create: ["studio.files.createFailed", "CV-FILE-003"],
  rename: ["studio.files.renameFailed", "CV-FILE-004"],
  duplicate: ["studio.files.duplicateFailed", "CV-FILE-005"],
  delete: ["studio.files.deleteFailed", "CV-FILE-006"],
  reveal: ["studio.files.revealFailedWithError", "CV-FILE-007"],
  vscode: ["studio.files.openVsCodeFailedWithError", "CV-FILE-008"],
} as const

type FileActionFailureKind = keyof typeof FILE_ACTION_FAILURES
type FileActionFailureCause = "protected" | "session" | "permission" | "missing" | "exists" | "storageFull" | "notText" | "changed" | "invalidPath" | "connection" | "unknown"

function classifyFileActionFailure(failure: unknown, status?: number): FileActionFailureCause {
  if (status === 401) return "session"
  if (failure instanceof CodevalancheStudioFileActionError) return failure.fileActionCause
  const record = failure !== null && typeof failure === "object" ? failure as Record<string, unknown> : null
  const code = typeof record?.code === "string" ? record.code : ""
  const text = typeof failure === "string" ? failure
    : typeof record?.error === "string" ? record.error
      : typeof record?.message === "string" ? record.message : ""
  // Structured codes win over legacy text. A filesystem code is recognized
  // only at the start; words inside filenames never identify the cause.
  const knownCode = [
    "protected_workspace_path", "workspace_file_conflict", "workspace_file_not_utf8",
    "workspace_file_not_found", "ENOSPC", "EACCES", "EPERM", "ENOENT", "EEXIST",
  ].includes(code) ? code : /^(ENOSPC|EACCES|EPERM|ENOENT|EEXIST)(?=[:\s]|$)/.exec(text)?.[1]
  switch (knownCode) {
    case "protected_workspace_path": return "protected"
    case "workspace_file_conflict": return "changed"
    case "workspace_file_not_utf8": return "notText"
    case "ENOSPC": return "storageFull"
    case "EACCES":
    case "EPERM": return "permission"
    case "workspace_file_not_found":
    case "ENOENT": return "missing"
    case "EEXIST": return "exists"
  }
  // These are the exact refusal reasons authored by workspaceStoreEditor,
  // workspaceStoreFileTree and workspacePathPolicy, before any path suffix.
  const separator = text.indexOf(":")
  const reason = separator < 0 ? text : text.slice(0, separator)
  if (reason === "Workspace file already exists") return "exists"
  if (reason === "Workspace file not found" || reason === "Workspace file does not exist") return "missing"
  if ([
    "Workspace path escapes root",
    "Workspace symlink escapes root",
    "Unsafe Windows short-name alias; use the full path",
    "Unsafe workspace path",
    "Workspace path is outside the agent writable surface",
    "Workspace path must not be empty",
    "Duplicate target path must be different from source path.",
    "Rename target path must be different from source path.",
  ].includes(reason)) return "invalidPath"
  if (text === "Secret/credential and internal workspace state files (.env*, secrets/, credential dotfiles, private keys, cloud/SSH config, .git/, .creator/, .codex-run/) are protected from agent access."
    || text === "Secret, credential, and internal workspace state files cannot be edited from Files.") return "protected"
  if (status === 403) return "permission"
  if (status === 404) return "missing"
  if (["Failed to fetch", "NetworkError when attempting to fetch resource.", "Network request failed", "Load failed"].includes(text)) return "connection"
  return "unknown"
}

// Keep only the reason, never a path or a raw exception, while a dialog stays open.
export type FileActionNotice = CodevalancheStudioMessage | { action: FileActionFailureKind; cause: FileActionFailureCause }

export function fileActionFailureNotice(action: FileActionFailureKind, failure?: unknown, status?: number): FileActionNotice {
  return { action, cause: classifyFileActionFailure(failure, status) }
}

export function formatFileActionNotice(notice: FileActionNotice): string {
  if ("key" in notice) return studioT(notice.key, notice.values)
  const { action, cause } = notice
  const [key, supportCode] = FILE_ACTION_FAILURES[action]
  const advice = cause === "unknown" && (action === "reveal" || action === "vscode") ? action : cause
  return `${studioT(`studio.files.error.${advice}`)} ${studioT(key)} [${supportCode}-${cause.toUpperCase()}]`
}

export class CodevalancheStudioFileActionError extends Error {
  readonly fileActionCause: FileActionFailureCause

  constructor(action: FileActionFailureKind, failure?: unknown, status?: number) {
    const cause = classifyFileActionFailure(failure, status)
    super(formatFileActionNotice({ action, cause }))
    this.fileActionCause = cause
  }
}

export function presentCodevalancheStudioFileActionError(action: FileActionFailureKind, failure?: unknown, status?: number): string {
  return new CodevalancheStudioFileActionError(action, failure, status).message
}
