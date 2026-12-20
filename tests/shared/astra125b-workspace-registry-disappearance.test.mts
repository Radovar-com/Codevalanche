import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  readExternalWorkspaceRootPointer,
  readExternalWorkspaceRootPointerForRegistryInspection,
} from "../../lib/codevalanche/workspace/workspaceExternalMetadataSidecar.ts"
import {
  assertCodevalancheWorkspaceRootIdentity,
  captureCodevalancheWorkspaceRootIdentity,
  registerCodevalancheWorkspaceRootIdentity,
  unregisterCodevalancheWorkspaceRootIdentity,
} from "../../lib/codevalanche/workspace/workspaceRootIdentity.ts"
import { runWithCodevalancheWorkspacePhysicalFactMemo } from "../../lib/codevalanche/workspace/workspaceRequestReadMemo.ts"
import { markMissingWorkspaceFromRegistryListing } from "../../lib/codevalanche/workspace/workspaceRegistryMaintenance.ts"
import { resolveWorkspaceFilePath } from "../../lib/codevalanche/workspace/workspaceStoreFileTree.ts"

async function withPhysicalRoots(run: (fixture: { root: string; outside: string }) => Promise<void>) {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "astra125b-registry-disappearance-"))
  const root = path.join(sandbox, "registry-entry")
  const outside = path.join(sandbox, "external-project")
  await fs.mkdir(path.join(root, ".creator"), { recursive: true })
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, "keep.txt"), "original project bytes\n")
  try {
    await run({ root, outside })
  } finally {
    unregisterCodevalancheWorkspaceRootIdentity({ workspaceRoot: root })
    unregisterCodevalancheWorkspaceRootIdentity({ workspaceRoot: outside })
    await fs.rm(sandbox, { recursive: true, force: true })
  }
}

// Preservation: missing descendants remain valid prospective paths while the
// physical root exists. Refusing all ENOENTs would break ordinary file creation.
test("registry containment preserves paths with missing descendants under an existing physical root", async () => {
  await withPhysicalRoots(async ({ root }) => {
    assert.equal(
      resolveWorkspaceFilePath(root, ".creator/new/deep/file.json"),
      path.join(root, ".creator", "new", "deep", "file.json"),
    )
  })
})

// Preservation: a physical pointer file to an absent external root is an
// unavailable project, while the registry-only reader can still inspect it.
test("an absent external project preserves its physical registry pointer for maintenance", async () => {
  await withPhysicalRoots(async ({ root, outside }) => {
    const pointerPath = path.join(root, ".creator", "workspace-root.json")
    const pointerBytes = `${JSON.stringify({
      schemaVersion: 2,
      rootDir: outside,
      rootIdentity: captureCodevalancheWorkspaceRootIdentity(outside),
    })}\n`
    await fs.writeFile(pointerPath, pointerBytes)
    await fs.rm(outside, { recursive: true })

    assert.equal(await readExternalWorkspaceRootPointerForRegistryInspection(root), outside)
    await assert.rejects(readExternalWorkspaceRootPointer(root), { code: "ENOENT" })
    assert.equal(await fs.readFile(pointerPath, "utf8"), pointerBytes)
  })
})

// Preservation: memoizing a root does not authorize a later descendant link.
test("registry containment still rejects a descendant symlink after a root was memoized", async () => {
  await withPhysicalRoots(async ({ root, outside }) => {
    registerCodevalancheWorkspaceRootIdentity({ workspaceRoot: root })
    await runWithCodevalancheWorkspacePhysicalFactMemo(async () => {
      assertCodevalancheWorkspaceRootIdentity(root)
      await fs.symlink(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir")
      assert.throws(() => resolveWorkspaceFilePath(root, "linked/keep.txt"), /symlink|junction/u)
      assert.equal(await fs.readFile(path.join(outside, "keep.txt"), "utf8"), "original project bytes\n")
    })
  })
})

test("a memoized registry root that disappears reports ENOENT instead of a symlink escape", async () => {
  await withPhysicalRoots(async ({ root }) => {
    registerCodevalancheWorkspaceRootIdentity({ workspaceRoot: root })
    await runWithCodevalancheWorkspacePhysicalFactMemo(async () => {
      assertCodevalancheWorkspaceRootIdentity(root)
      await fs.rm(root, { recursive: true })
      assert.throws(() => resolveWorkspaceFilePath(root, ".creator/workspace-root.json"), { code: "ENOENT" })
    })
  })
})

test("registry pointer inspection treats a disappearing memoized sidecar as absent", async () => {
  await withPhysicalRoots(async ({ root }) => {
    registerCodevalancheWorkspaceRootIdentity({ workspaceRoot: root })
    await runWithCodevalancheWorkspacePhysicalFactMemo(async () => {
      assertCodevalancheWorkspaceRootIdentity(root)
      await fs.rm(root, { recursive: true })
      assert.equal(await readExternalWorkspaceRootPointerForRegistryInspection(root), null)
    })
  })
})

test("the listing missing-root handler survives a sidecar removed after the external-root failure", async () => {
  await withPhysicalRoots(async ({ root, outside }) => {
    await fs.writeFile(path.join(root, ".creator", "workspace-root.json"), JSON.stringify({
      schemaVersion: 2,
      rootDir: outside,
      rootIdentity: captureCodevalancheWorkspaceRootIdentity(outside),
    }))
    await fs.rm(outside, { recursive: true })
    registerCodevalancheWorkspaceRootIdentity({ workspaceRoot: root })

    const storageRoot = path.dirname(root)
    const previousStorageRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
    process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
    try {
      await runWithCodevalancheWorkspacePhysicalFactMemo(async () => {
        assertCodevalancheWorkspaceRootIdentity(root)
        let missingExternalRootError: unknown
        await assert.rejects(readExternalWorkspaceRootPointer(root), error => {
          missingExternalRootError = error
          return (error as NodeJS.ErrnoException).code === "ENOENT"
        })
        // Delete project can finish after the first pointer read and before
        // the listing's per-entry catch inspects that pointer for maintenance.
        await fs.rm(root, { recursive: true })
        assert.equal(await markMissingWorkspaceFromRegistryListing({
          tenantId: path.basename(storageRoot),
          workspaceId: "registry-entry",
          error: missingExternalRootError,
        }), "not-a-missing-root")
      })
    } finally {
      if (previousStorageRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
      else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousStorageRoot
    }
  })
})
