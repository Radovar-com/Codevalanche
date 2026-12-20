import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { resolveCodevalancheAgentDurableEventLogAnchorPath } from "../../lib/agent/codevalancheAgentDurableEventLogAnchor.ts"

function expectedAnchor(rootDir: string, existingAncestor: string, missing: string[]): string {
  let identity = path.join(fs.realpathSync.native(existingAncestor), ...missing)
  if (process.platform === "win32") identity = identity.toLowerCase()
  const rootId = createHash("sha256").update(identity).digest("hex")
  return path.join(path.dirname(path.resolve(rootDir)), ".creator-agent-log-anchors", `${rootId}.head.json`)
}

test("an existing root anchors on its own real path", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-log-anchor-"))
  try {
    const root = path.join(base, "workspace")
    fs.mkdirSync(root)
    assert.equal(resolveCodevalancheAgentDurableEventLogAnchorPath(root), expectedAnchor(root, root, []))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("a root that does not exist yet anchors on its deepest existing ancestor, and keeps that anchor once created", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-log-anchor-missing-"))
  try {
    const root = path.join(base, "tenant", "cws_new")
    const before = resolveCodevalancheAgentDurableEventLogAnchorPath(root)
    assert.equal(before, expectedAnchor(root, base, ["tenant", "cws_new"]))
    fs.mkdirSync(root, { recursive: true })
    assert.equal(resolveCodevalancheAgentDurableEventLogAnchorPath(root), before,
      "creating the directory must not move the anchor: the durability contract hashes the same identity")
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("a file in the way of an ancestor counts as missing, as it always did", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-log-anchor-notdir-"))
  try {
    fs.writeFileSync(path.join(base, "blocker"), "not a directory")
    const root = path.join(base, "blocker", "cws_under_a_file")
    assert.equal(resolveCodevalancheAgentDurableEventLogAnchorPath(root), expectedAnchor(root, path.join(base, "blocker"), ["cws_under_a_file"]))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("a stat failure that is not ENOENT fails loudly at that path instead of anchoring higher up", () => {
  // 2026-09-11T07:01:46Z, owner's sidecar: a transient Windows UNKNOWN lstat on
  // the tenant root made the walk climb out of the profile up to AppData\Roaming,
  // throw from there, and quarantine the registry entry.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-log-anchor-unknown-"))
  try {
    const tenantRoot = path.join(base, "acct-tenant")
    fs.mkdirSync(tenantRoot)
    const root = path.join(tenantRoot, "cws_project")
    fs.mkdirSync(root)
    const visited: string[] = []
    const statSync = (candidate: string) => {
      visited.push(candidate)
      if (path.resolve(candidate) === path.resolve(tenantRoot)) {
        const error = new Error(`UNKNOWN: unknown error, lstat '${candidate}'`) as NodeJS.ErrnoException
        error.code = "UNKNOWN"
        error.errno = -4094
        error.syscall = "lstat"
        error.path = candidate
        throw error
      }
      if (path.resolve(candidate) === path.resolve(root)) {
        const missing = new Error(`ENOENT: no such file or directory, stat '${candidate}'`) as NodeJS.ErrnoException
        missing.code = "ENOENT"
        return undefined
      }
      return fs.statSync(candidate)
    }
    assert.throws(
      () => resolveCodevalancheAgentDurableEventLogAnchorPath(root, { statSync }),
      (error: NodeJS.ErrnoException) => error.code === "UNKNOWN" && error.message.includes(tenantRoot),
    )
    assert.deepEqual(visited, [path.resolve(root), path.resolve(tenantRoot)],
      "the walk stops at the ancestor that refused to answer; it never looks at the profile root")
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})
