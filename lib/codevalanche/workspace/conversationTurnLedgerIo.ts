import { randomUUID } from "node:crypto"
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs"
import path from "node:path"
import { openLockFileSync, openScratchFileSync, renameWithTransientRetrySync, writeToDescriptorSync } from "../../../desktop/bridge/durable-file-io.mjs"

import {
  assertCodevalancheConversationTurnIdentity,
  buildCodevalancheConversationTurnIdentityHash,
  hashCodevalancheConversationTurnValue,
  CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS,
  type CodevalancheConversationTurnHashDomains,
  type CodevalancheConversationTurnIdentity,
} from "./conversationTurnLedgerContract.ts"

export type CodevalancheConversationTurnLedgerPaths = {
  rootDir: string
  storageRoot: string
  ledgerDir: string
  ledgerFile: string
  identityHash: string
  /** The domain set this location's directory names and records are built from. */
  domains: CodevalancheConversationTurnHashDomains
}

export function resolveCodevalancheConversationTurnLedgerPaths(input: {
  rootDir: string
  identity: CodevalancheConversationTurnIdentity
  /** Defaults to the current domains; the legacy set locates a pre-rename ledger. */
  domains?: CodevalancheConversationTurnHashDomains
}): CodevalancheConversationTurnLedgerPaths {
  const domains = input.domains ?? CODEVALANCHE_CONVERSATION_TURN_HASH_DOMAINS
  const rootDir = path.resolve(input.rootDir)
  const identity = assertCodevalancheConversationTurnIdentity(input.identity)
  const identityHash = buildCodevalancheConversationTurnIdentityHash(identity, domains)
  const storageRoot = path.join(rootDir, "conversation-turn-ledgers-v1")
  const tenantDir = path.join(storageRoot, hashSegment(domains.tenant, identity.tenantId))
  const workspaceDir = path.join(tenantDir, hashSegment(domains.workspace, identity.workspaceId))
  const ledgerDir = path.join(workspaceDir, hashSegment(domains.conversation, identity.conversationId))
  return {
    rootDir,
    storageRoot,
    ledgerDir,
    ledgerFile: path.join(ledgerDir, "turns.jsonl"),
    identityHash,
    domains,
  }
}

export function ensureCodevalancheConversationTurnLedgerFile(paths: CodevalancheConversationTurnLedgerPaths): void {
  const tenantDir = path.dirname(path.dirname(paths.ledgerDir))
  const workspaceDir = path.dirname(paths.ledgerDir)
  for (const directory of [paths.storageRoot, tenantDir, workspaceDir, paths.ledgerDir]) {
    mkdirSync(/*turbopackIgnore: true*/ directory, { recursive: true, mode: 0o700 })
    chmodBestEffort(directory, 0o700)
  }
  // Creates the ledger when missing; nothing is written here.
  const fd = openLockFileSync(/*turbopackIgnore: true*/ paths.ledgerFile, "a", 0o600)
  try {
    chmodBestEffort(paths.ledgerFile, 0o600)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function readCodevalancheConversationTurnLedgerBytes(file: string): Buffer {
  try {
    return readFileSync(/*turbopackIgnore: true*/ file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return Buffer.alloc(0)
    throw error
  }
}

export function replaceCodevalancheConversationTurnLedgerAtomically(file: string, bytes: Buffer): void {
  const tempFile = `${file}.${process.pid}.${randomUUID()}.tmp`
  let fd: number | null = null
  try {
    fd = openScratchFileSync(/*turbopackIgnore: true*/ tempFile, "wx", 0o600)
    chmodBestEffort(tempFile, 0o600)
    writeCodevalancheConversationTurnBufferAll(fd, bytes)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameWithRetry(tempFile, file)
    chmodBestEffort(file, 0o600)
    fsyncParentDirectoryBestEffort(file)
  } finally {
    if (fd !== null) closeSync(fd)
    try { rmSync(/*turbopackIgnore: true*/ tempFile, { force: true }) } catch { /* best effort after a successful rename */ }
  }
}

export function writeCodevalancheConversationTurnBufferAll(
  fd: number,
  bytes: Buffer,
  writer: (fd: number, buffer: Buffer, offset: number, length: number) => number =
    (target, buffer, offset, length) => writeToDescriptorSync(target, buffer, offset, length),
): void {
  let offset = 0
  while (offset < bytes.byteLength) {
    const written = writer(fd, bytes, offset, bytes.byteLength - offset)
    if (!Number.isInteger(written) || written <= 0 || written > bytes.byteLength - offset) {
      throw new Error("Conversation turn ledger write made no valid forward progress.")
    }
    offset += written
  }
}

/**
 * One directory name of the ledger tree. Exported so profile adoption can move
 * a workspace's ledger subtree between tenant directories with the exact same
 * spelling this module reads back.
 */
function hashCodevalancheConversationTurnLedgerSegment(domain: string, value: string): string {
  return hashCodevalancheConversationTurnValue(`${domain}:${value}`)
}

function hashSegment(domain: string, value: string): string {
  return hashCodevalancheConversationTurnLedgerSegment(domain, value)
}

function renameWithRetry(from: string, to: string): void {
  renameWithTransientRetrySync(from, to)
}

function fsyncParentDirectoryBestEffort(file: string): void {
  let fd: number | null = null
  try {
    fd = openSync(/*turbopackIgnore: true*/ path.dirname(file), "r")
    fsyncSync(fd)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!["EINVAL", "EPERM", "EACCES", "EBADF"].includes(code || "")) throw error
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function chmodBestEffort(target: string, mode: number): void {
  try { chmodSync(target, mode) } catch { /* Windows permissions remain ACL-owned. */ }
}
