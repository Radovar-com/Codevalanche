import fs from "node:fs/promises"
import path from "node:path"

import { isCodevalancheWorkspaceGeneratedDirectoryName } from "./workspaceGeneratedArtifactPolicy.ts"
import {
  DEFAULT_WORKSPACE_INVENTORY_OPTIONS,
  type CodevalancheWorkspaceInventoryFile,
  type CodevalancheWorkspaceInventoryOptions,
  type CodevalancheWorkspaceInventorySkipReason,
} from "./workspaceInventoryContract.ts"
import { resolveWorkspaceFilePath } from "./workspaceStoreFileTree.ts"

/**
 * The options after defaults are applied.
 *
 * Everything is required EXCEPT `contentOnlyFor`, which has no sensible default:
 * absent means "read every file", and an empty set would mean "read none".
 */
type ResolvedInventoryOptions =
  & Required<Omit<CodevalancheWorkspaceInventoryOptions, "contentOnlyFor" | "sniffBinaryContent">>
  & Pick<CodevalancheWorkspaceInventoryOptions, "contentOnlyFor" | "sniffBinaryContent">

const BINARY_EXTENSION_BLOCKLIST = new Set([
  ".bin", ".class", ".dll", ".dylib", ".exe", ".gif", ".gz", ".ico",
  ".jar", ".jpeg", ".jpg", ".mp3", ".mp4", ".otf", ".pdf", ".png",
  ".so", ".tar", ".ttf", ".wav", ".webp", ".woff", ".woff2", ".zip",
])
const BINARY_SNIFF_BYTES = 1024

type InventoryReadState = {
  totalBytes: number
}

export async function collectWorkspaceInventoryFilesImpl(
  workspaceRoot: string,
  options: CodevalancheWorkspaceInventoryOptions,
) {
  const resolvedOptions = { ...DEFAULT_WORKSPACE_INVENTORY_OPTIONS, ...options }
  const state: InventoryReadState = {
    totalBytes: 0,
  }
  const files = await readInventoryDirectory(workspaceRoot, "", 0, resolvedOptions, state)
  return files.sort((left, right) => left.path.localeCompare(right.path))
}

export async function collectWorkspaceInventoryFilePathsImpl(
  workspaceRoot: string,
) {
  const paths = await readPathDirectory(workspaceRoot, "")
  return paths.sort((left, right) => left.localeCompare(right))
}

async function readInventoryDirectory(
  workspaceRoot: string,
  relativePath: string,
  depth: number,
  options: ResolvedInventoryOptions,
  state: InventoryReadState,
): Promise<CodevalancheWorkspaceInventoryFile[]> {
  const directoryPath = relativePath
    ? resolveWorkspaceFilePath(workspaceRoot, relativePath)
    : path.resolve(workspaceRoot)
  const visibleEntries = await readVisibleEntries(directoryPath, relativePath)
  const files: CodevalancheWorkspaceInventoryFile[] = []
  for (const entry of visibleEntries) {
    const nextPath = relativePath
      ? `${relativePath.replace(/\\/g, "/")}/${entry.name}`
      : entry.name
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      files.push(...await readInventoryDirectory(workspaceRoot, nextPath, depth + 1, options, state))
      continue
    }
    files.push(await readInventoryFile({
      absolutePath: resolveWorkspaceFilePath(workspaceRoot, nextPath),
      depth,
      options,
      relativePath: nextPath,
      state,
    }))
  }
  return files
}

async function readPathDirectory(
  workspaceRoot: string,
  relativePath: string,
): Promise<string[]> {
  const directoryPath = relativePath
    ? resolveWorkspaceFilePath(workspaceRoot, relativePath)
    : path.resolve(workspaceRoot)
  const visibleEntries = await readVisibleEntries(directoryPath, relativePath)
  const paths: string[] = []
  for (const entry of visibleEntries) {
    const nextPath = relativePath
      ? `${relativePath.replace(/\\/g, "/")}/${entry.name}`
      : entry.name
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      paths.push(...await readPathDirectory(workspaceRoot, nextPath))
      continue
    }
    paths.push(nextPath)
  }
  return paths
}

async function readVisibleEntries(directoryPath: string, relativePath: string) {
  const entries = await fs.readdir(/*turbopackIgnore: true*/ directoryPath, { withFileTypes: true })
  return entries
    .filter((entry) => !entry.isDirectory() ||
      !isCodevalancheWorkspaceGeneratedDirectoryName(entry.name, relativePath))
    .sort((left, right) => left.name.localeCompare(right.name))
}

async function readInventoryFile(input: {
  absolutePath: string
  depth: number
  options: ResolvedInventoryOptions
  relativePath: string
  state: InventoryReadState
}): Promise<CodevalancheWorkspaceInventoryFile> {
  const sizeBytes = (await fs.stat(/*turbopackIgnore: true*/ input.absolutePath)).size
  if (input.depth > input.options.maxDepth) {
    return skippedFile(input.relativePath, sizeBytes, "depth_cap")
  }
  const normalizedPath = input.relativePath.replace(/\\/gu, "/")
  const isCandidate = !input.options.contentOnlyFor
    || input.options.contentOnlyFor.has(normalizedPath)
  const sniff = input.options.sniffBinaryContent ?? true
  const shouldSniff = sniff === true || (sniff === "candidatesOnly" && isCandidate)
  if (input.options.skipBinary && (
    BINARY_EXTENSION_BLOCKLIST.has(path.extname(input.relativePath).toLowerCase()) ||
    // The sniff is separable from the blocklist because it is the expensive
    // half: a file handle and a read for every entry in the tree, against a
    // string comparison for the other. Measured on this repository's `lib/`,
    // classifying 1,502 files costs 507 ms and 491 ms of that is this line.
    (shouldSniff && await hasBinaryNullByte(input.absolutePath, sizeBytes))
  )) {
    return skippedFile(input.relativePath, sizeBytes, "binary")
  }
  if (sizeBytes > input.options.maxBytesPerFile) {
    return skippedFile(input.relativePath, sizeBytes, "size_cap")
  }
  if (input.state.totalBytes + sizeBytes > input.options.maxTotalBytes) {
    return skippedFile(input.relativePath, sizeBytes, "total_cap")
  }
  // The candidate check goes here — AFTER every classification and every cap,
  // immediately before the only thing it is allowed to skip, which is the read.
  //
  // It was originally placed above the binary sniff, which looked like an
  // obvious saving and quietly changed the report: a binary file that was not a
  // candidate stopped appearing in `skippedFiles` with reason `binary`, because
  // it was never classified. The incumbent's own suite caught it; the parity
  // fixture written alongside this feature did not, because it contained no
  // binary files.
  //
  // The budget is charged for a non-candidate as though it had been read, for
  // the same reason: `total_cap` depends on accumulated bytes, and a pre-pass
  // that spends less budget would push the cap onto different files and change
  // which ones are reported as skipped. The saving here is I/O, and nothing else
  // may move.
  if (!isCandidate) {
    input.state.totalBytes += sizeBytes
    return { path: input.relativePath, content: "", sizeBytes }
  }
  const content = await fs.readFile(/*turbopackIgnore: true*/ input.absolutePath, "utf8")
  input.state.totalBytes += sizeBytes
  return { path: input.relativePath, content, sizeBytes }
}

function skippedFile(
  relativePath: string,
  sizeBytes: number,
  skipReason: CodevalancheWorkspaceInventorySkipReason,
): CodevalancheWorkspaceInventoryFile {
  return { path: relativePath, content: null, sizeBytes, skipReason }
}

async function hasBinaryNullByte(absolutePath: string, sizeBytes: number) {
  if (sizeBytes === 0) return false
  const file = await fs.open(/*turbopackIgnore: true*/ absolutePath, "r")
  try {
    const buffer = Buffer.alloc(Math.min(BINARY_SNIFF_BYTES, sizeBytes))
    const result = await file.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, result.bytesRead).includes(0)
  } finally {
    await file.close()
  }
}
