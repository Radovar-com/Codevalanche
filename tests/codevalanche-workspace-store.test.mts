// FIRST, and it must stay first: these cases drive the real workspace path, which
// resolves a tenant through the identity adapter. `node --test` sets no NODE_ENV,
// and an unset NODE_ENV is no longer a fence (PLB-2), so without this the adapter
// refuses with "tenant context is missing outside the request boundary".
// Uses ??=, so a case that deliberately sets NODE_ENV — including for a child
// process — keeps exactly what it chose.
import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  assertCodevalancheWorkspaceLegacyRootMigrationPreflight,
  createCodevalancheWorkspace,
  duplicateCodevalancheWorkspace,
  findCodevalancheWorkspaceByRootDir,
  getCodevalancheWorkspace,
  getCodevalancheWorkspaceTree,
  getCodevalancheWorkspaceTreeSnapshot,
  getWorkspaceStorageRoot,
  listCodevalancheWorkspaces,
  readCodevalancheWorkspaceFile,
  renameCodevalancheWorkspace,
  restoreCodevalancheWorkspaceByRootDir,
  setCodevalancheWorkspaceProjectContextId,
  writeCodevalancheWorkspaceFile,
} from "../lib/codevalanche/workspace/workspaceStore.ts"
import {
  CODEVALANCHE_LOCAL_TENANT_ID,
  CODEVALANCHE_LOCAL_USER_ID,
  runWithCodevalancheWorkspaceTenantContext,
  type CodevalancheWorkspaceTenantContext,
} from "../lib/codevalanche/workspace/workspaceTenantContext.ts"
import { withCodevalancheWorkspaceFileLease } from "../lib/agent/codevalancheAgentRunLease.ts"
import { recordWorkspaceActivity } from "../lib/codevalanche/workspace/workspaceActivity.ts"
import {
  ensureCodevalancheWorkspaceInternalMetadataDirectory,
  registerCodevalancheWorkspaceInternalMetadataSidecar,
  resolveCodevalancheWorkspaceInternalMetadataPath,
  resolveCodevalancheWorkspaceMetadataStorageRoot,
  unregisterCodevalancheWorkspaceInternalMetadataSidecar,
} from "../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import {
  buildCodevalancheWorkspaceRegistryRemovalMarkerPath,
  markCodevalancheWorkspaceRemovedFromRegistry,
} from "../lib/codevalanche/workspace/workspaceRegistryRemoval.ts"
import { plantLegacyWorkspaceMutationJournal } from "./_helpers/workspaceMutationJournalFixture.mts"
import { recordWorkspaceSnapshot } from "../lib/codevalanche/workspace/workspaceSnapshots.ts"
import {
  assertExistingCodevalancheWorkspaceDirectory,
  migrateLegacyExternalWorkspaceMetadataToSidecar,
  normalizeCodevalancheWorkspaceExternalRootDir,
} from "../lib/codevalanche/workspace/workspaceExternalMetadataSidecar.ts"
import {
  WORKSPACE_DURABILITY_FAILPOINT_ENV,
  WORKSPACE_DURABILITY_FAILPOINT_EXIT_CODE,
  WORKSPACE_MIGRATION_SIMULATED_FREE_SPACE_ENV,
} from "../lib/codevalanche/workspace/workspaceDurabilityFailpoints.ts"
import {
  resolveContainedNearestExistingAncestorDirectory,
} from "../lib/codevalanche/workspace/workspaceMigrationPreflight.ts"

const PROJECT_CONTEXT_ID = "codevalanche-sample-workspace"
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SIDECAR_MODULE_URL = pathToFileURL(
  path.join(REPO_ROOT, "lib/codevalanche/workspace/workspaceExternalMetadataSidecar.ts"),
).href

test("codevalanche workspace store creates a general code project without Next or UI scaffold", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-general-code-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Core Banking Service",
      templateId: "general_code_project",
      brief: "Build a ledger-backed core banking service.",
    })

    assert.equal(workspace.templateId, "general_code_project")
    const readme = await readCodevalancheWorkspaceFile(workspace.id, "README.md")
    assert.match(readme, /General code project/)
    assert.match(readme, /Add the stack, package manager, build scripts, and tests/)
    const intakeDoc = await readCodevalancheWorkspaceFile(workspace.id, "docs/codevalanche-intake.md")
    assert.match(intakeDoc, /General-purpose codebase/)
    assert.match(intakeDoc, /Choose the stack and project structure that fit the requested product/)
    assert.doesNotMatch(`${readme}\n${intakeDoc}`, /design.?system|component.?library/i)

    await assert.rejects(readCodevalancheWorkspaceFile(workspace.id, "package.json"))
    await assert.rejects(readCodevalancheWorkspaceFile(workspace.id, "app/page.tsx"))
    await assert.rejects(readCodevalancheWorkspaceFile(workspace.id, "components/ui/Button.tsx"))

    const tree = await getCodevalancheWorkspaceTree(workspace.id)
    assert.ok(tree.some((entry) => entry.path === "README.md" && entry.kind === "file"))
    assert.equal(tree.some((entry) => entry.path === "app"), false)
    assert.equal(tree.some((entry) => entry.path === "components"), false)

    await writeCodevalancheWorkspaceFile({
      workspaceId: workspace.id,
      relativePath: "src/index.ts",
      content: "export const ready = true\n",
      recordActivity: false,
    })
    const treeAfterMutation = await getCodevalancheWorkspaceTree(workspace.id)
    const srcDirectory = treeAfterMutation.find((entry) => entry.path === "src")
    assert.equal(srcDirectory?.kind, "directory")
    assert.ok(srcDirectory?.children?.some((entry) => entry.path === "src/index.ts"))

    // External editors and terminal tools can create authored files without
    // touching Codevalanche's manifest. The cached tree must still see the change,
    // including legitimate nested names that resemble root build directories.
    await fs.mkdir(path.join(workspace.rootDir, "app", "target"), { recursive: true })
    await fs.writeFile(
      path.join(workspace.rootDir, "app", "target", "page.tsx"),
      "export const externallyCreated = true\n",
      "utf8",
    )
    const treeAfterExternalWrite = await getCodevalancheWorkspaceTree(workspace.id)
    const appDirectory = treeAfterExternalWrite.find((entry) => entry.path === "app")
    const targetDirectory = appDirectory?.children?.find((entry) => entry.path === "app/target")
    assert.equal(targetDirectory?.kind, "directory")
    assert.ok(targetDirectory?.children?.some((entry) => entry.path === "app/target/page.tsx"))

    const deepDirectory = path.join(workspace.rootDir, "src", "a", "b", "c", "d")
    await fs.mkdir(deepDirectory, { recursive: true })
    const beforeDeepExternalWrite = await getCodevalancheWorkspaceTree(workspace.id)
    await fs.writeFile(path.join(deepDirectory, "external.ts"), "export const fresh = true\n")
    const afterDeepExternalWrite = await getCodevalancheWorkspaceTree(workspace.id)
    assert.notEqual(afterDeepExternalWrite, beforeDeepExternalWrite)
    assert.ok(JSON.stringify(afterDeepExternalWrite).includes("src/a/b/c/d/external.ts"))
    await fs.unlink(path.join(deepDirectory, "external.ts"))
    assert.equal(JSON.stringify(await getCodevalancheWorkspaceTree(workspace.id)).includes("external.ts"), false)

    // Root incompleteness must survive the store cache, rather than being
    // dropped when the entries-only compatibility wrapper is used first.
    for (let index = 0; index < 401; index += 1) {
      await fs.writeFile(path.join(workspace.rootDir, `root-${index}.txt`), "x")
    }
    const boundedTree = await getCodevalancheWorkspaceTree(workspace.id)
    const treeSnapshot = await getCodevalancheWorkspaceTreeSnapshot(workspace.id)
    assert.equal(treeSnapshot.entries, boundedTree)
    assert.equal(treeSnapshot.truncated, true)
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
test("codevalanche workspace store can adopt an existing local workspace root without overwriting files", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-external-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-workspace-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.writeFile(path.join(externalRoot, "README.md"), "existing local repo\n", "utf8")

    const workspace = await createCodevalancheWorkspace({
      name: "Existing Local Repo",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })

    assert.equal(workspace.rootDir, externalRoot)
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "existing local repo\n")
    const persisted = await getCodevalancheWorkspace(workspace.id)
    assert.equal(persisted.rootDir, externalRoot)
    assert.equal(await readCodevalancheWorkspaceFile(workspace.id, "README.md"), "existing local repo\n")

    const listed = await listCodevalancheWorkspaces()
    assert.ok(listed.some((summary) => summary.id === workspace.id && summary.name === "Existing Local Repo"))
    const summary = listed.find((candidate) => candidate.id === workspace.id)
    assert.equal(summary?.rootDir, externalRoot)
    await fs.access(path.join(
      tempRoot,
      CODEVALANCHE_LOCAL_TENANT_ID,
      workspace.id,
      ".creator",
      "workspace-root.json",
    ))
    await assert.rejects(
      () => fs.access(path.join(
        tempRoot,
        CODEVALANCHE_LOCAL_TENANT_ID,
        workspace.id,
        ".creator",
        "snapshots",
        "index.json",
      )),
      /ENOENT/,
    )
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})
test("existing-folder adoption finds the tenant's registered project instead of rebinding its sidecar", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-existing-root-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-existing-root-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  const tenantA: CodevalancheWorkspaceTenantContext = {
    tenantId: "existing-root-a",
    userId: "alice",
    roles: ["owner"],
  }
  const tenantB: CodevalancheWorkspaceTenantContext = {
    tenantId: "existing-root-b",
    userId: "bob",
    roles: ["owner"],
  }

  try {
    const created = await createCodevalancheWorkspace({
      name: "New project",
      templateId: "general_code_project",
      tenantContext: tenantA,
      rootDir: externalRoot,
    })

    const sameTenantMatch = await findCodevalancheWorkspaceByRootDir({
      rootDir: `${externalRoot}${path.sep}`,
      tenantContext: tenantA,
    })
    assert.equal(sameTenantMatch?.id, created.id)
    assert.equal(sameTenantMatch?.rootDir, externalRoot)

    const otherTenantMatch = await findCodevalancheWorkspaceByRootDir({
      rootDir: externalRoot,
      tenantContext: tenantB,
    })
    assert.equal(otherTenantMatch, null, "a folder lookup must not cross the tenant registry boundary")
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})

test("selecting a moved adopted folder reuses its account sidecar instead of creating a duplicate", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-moved-root-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-moved-root-"))
  const movedRoot = `${externalRoot}-moved`
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const tenant: CodevalancheWorkspaceTenantContext = {
    tenantId: "moved-root-tenant",
    userId: "moved-root-owner",
    roles: ["owner"],
  }

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Moved project",
      templateId: "general_code_project",
      tenantContext: tenant,
      rootDir: externalRoot,
    })
    await fs.rename(externalRoot, movedRoot)

    const restored = await restoreCodevalancheWorkspaceByRootDir({
      rootDir: movedRoot,
      tenantContext: tenant,
    })

    assert.equal(restored?.id, workspace.id)
    assert.equal(restored?.rootDir, movedRoot)
    const listed = await listCodevalancheWorkspaces({ tenantContext: tenant })
    assert.deepEqual(listed.map((candidate) => candidate.id), [workspace.id])
    assert.equal(listed[0]?.rootDir, movedRoot)
    assert.deepEqual(
      (await fs.readdir(path.join(tempRoot, tenant.tenantId)))
        .filter((entry) => entry.startsWith("cws_")),
      [workspace.id],
    )
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
    await fs.rm(movedRoot, { recursive: true, force: true })
  }
})

test("a replacement directory at a deleted adopted root is refused before a duplicate sidecar can be created", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-replaced-root-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-replaced-root-"))
  const deletedRootBackup = `${externalRoot}-deleted`
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const tenant: CodevalancheWorkspaceTenantContext = {
    tenantId: "replaced-root-tenant",
    userId: "replaced-root-owner",
    roles: ["owner"],
  }

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Unavailable project",
      templateId: "general_code_project",
      tenantContext: tenant,
      rootDir: externalRoot,
    })
    const sidecarRoot = path.join(tempRoot, tenant.tenantId, workspace.id)
    await fs.rename(externalRoot, deletedRootBackup)
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({
      workspaceRoot: externalRoot,
      sidecarRoot,
      tenantId: tenant.tenantId,
    })
    await fs.mkdir(externalRoot)

    await assert.rejects(
      () => restoreCodevalancheWorkspaceByRootDir({ rootDir: externalRoot, tenantContext: tenant }),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "folder_replaced")
        assert.equal(
          (error as Error).message,
          "This location now contains a different folder. Choose the moved project folder or remove the unavailable project first.",
        )
        assert.doesNotMatch((error as Error).message, new RegExp(externalRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
        return true
      },
    )
    assert.deepEqual(
      (await fs.readdir(path.join(tempRoot, tenant.tenantId)))
        .filter((entry) => entry.startsWith("cws_")),
      [workspace.id],
    )
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
    await fs.rm(deletedRootBackup, { recursive: true, force: true })
  }
})

test("a locked selected root reports product copy without leaking the filesystem error", async (context) => {
  const lockedRoot = path.resolve(os.tmpdir(), "codevalanche-private-locked-root")
  const originalLstat = fs.lstat.bind(fs)
  context.mock.method(fs, "lstat", async (...args: Parameters<typeof fs.lstat>) => {
    if (path.resolve(String(args[0])) === lockedRoot) {
      throw Object.assign(
        new Error(`EACCES: permission denied, lstat '${lockedRoot}'`),
        { code: "EACCES" },
      )
    }
    return originalLstat(...args)
  })

  await assert.rejects(
    () => assertExistingCodevalancheWorkspaceDirectory(lockedRoot),
    (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, "folder_access_denied")
      assert.equal(
        (error as Error).message,
        "Codevalanche can't access this folder. Check its permissions or close apps locking it, then try again.",
      )
      assert.doesNotMatch((error as Error).message, /EACCES|codevalanche-private-locked-root/i)
      return true
    },
  )
})

test("a deleted selected root reports recovery copy without leaking its former path", async () => {
  const deletedRoot = path.resolve(
    os.tmpdir(),
    `codevalanche-private-deleted-root-${crypto.randomUUID()}`,
  )

  await assert.rejects(
    () => assertExistingCodevalancheWorkspaceDirectory(deletedRoot),
    (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, "folder_unavailable")
      assert.equal(
        (error as Error).message,
        "This folder is no longer available. Restore it or choose its new location and try again.",
      )
      assert.doesNotMatch((error as Error).message, /ENOENT|codevalanche-private-deleted-root/i)
      return true
    },
  )
})

test("the same physical project stays visible through independent account-scoped sidecars", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-account-sidecars-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-account-sidecars-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  const tenantA: CodevalancheWorkspaceTenantContext = {
    tenantId: "account-sidecar-a",
    userId: "alice",
    roles: ["owner"],
  }
  const tenantB: CodevalancheWorkspaceTenantContext = {
    tenantId: "account-sidecar-b",
    userId: "bob",
    roles: ["owner"],
  }

  try {
    const workspaceA = await runWithCodevalancheWorkspaceTenantContext(tenantA, () =>
      createCodevalancheWorkspace({
        name: "Shared Repo A",
        templateId: "general_code_project",
        tenantContext: tenantA,
        rootDir: externalRoot,
      }))
    const workspaceB = await runWithCodevalancheWorkspaceTenantContext(tenantB, () =>
      createCodevalancheWorkspace({
        name: "Shared Repo B",
        templateId: "general_code_project",
        tenantContext: tenantB,
        rootDir: externalRoot,
      }))

    const listedA = await runWithCodevalancheWorkspaceTenantContext(tenantA, () =>
      listCodevalancheWorkspaces({ tenantContext: tenantA }))
    const listedB = await runWithCodevalancheWorkspaceTenantContext(tenantB, () =>
      listCodevalancheWorkspaces({ tenantContext: tenantB }))
    assert.deepEqual(listedA.map((workspace) => workspace.id), [workspaceA.id])
    assert.deepEqual(listedB.map((workspace) => workspace.id), [workspaceB.id])

    const reopenedA = await runWithCodevalancheWorkspaceTenantContext(tenantA, () =>
      getCodevalancheWorkspace(workspaceA.id, { tenantContext: tenantA }))
    const reopenedB = await runWithCodevalancheWorkspaceTenantContext(tenantB, () =>
      getCodevalancheWorkspace(workspaceB.id, { tenantContext: tenantB }))
    assert.equal(reopenedA.name, "Shared Repo A")
    assert.equal(reopenedB.name, "Shared Repo B")
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})

test("an active tenant never falls back to another tenant's only sidecar binding", async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-sidecar-active-tenant-root-"))
  const foreignSidecarRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-sidecar-active-tenant-foreign-"))
  const tenantB: CodevalancheWorkspaceTenantContext = {
    tenantId: "active-tenant-b",
    userId: "bob",
    roles: ["owner"],
  }

  try {
    registerCodevalancheWorkspaceInternalMetadataSidecar({
      workspaceRoot,
      sidecarRoot: foreignSidecarRoot,
      tenantId: "foreign-tenant-a",
    })

    assert.equal(
      resolveCodevalancheWorkspaceMetadataStorageRoot(workspaceRoot),
      foreignSidecarRoot,
      "the legacy no-context path may use one unambiguous binding",
    )
    assert.throws(
      () => runWithCodevalancheWorkspaceTenantContext(tenantB, () =>
        resolveCodevalancheWorkspaceMetadataStorageRoot(workspaceRoot)),
      /not bound for the active account|requires an active account context/i,
    )
  } finally {
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({
      workspaceRoot,
      sidecarRoot: foreignSidecarRoot,
      tenantId: "foreign-tenant-a",
    })
    await fs.rm(workspaceRoot, { recursive: true, force: true })
    await fs.rm(foreignSidecarRoot, { recursive: true, force: true })
  }
})

test("explicit tenant context selects the matching sidecar without ambient AsyncLocalStorage", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-explicit-sidecars-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-explicit-sidecars-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const tenantA: CodevalancheWorkspaceTenantContext = {
    tenantId: "explicit-sidecar-a",
    userId: "alice",
    roles: ["owner"],
  }
  const tenantB: CodevalancheWorkspaceTenantContext = {
    tenantId: "explicit-sidecar-b",
    userId: "bob",
    roles: ["owner"],
  }

  try {
    const workspaceA = await createCodevalancheWorkspace({
      name: "Explicit Shared A",
      templateId: "general_code_project",
      tenantContext: tenantA,
      rootDir: externalRoot,
    })
    const workspaceB = await createCodevalancheWorkspace({
      name: "Explicit Shared B",
      templateId: "general_code_project",
      tenantContext: tenantB,
      rootDir: externalRoot,
    })

    assert.equal((await getCodevalancheWorkspace(workspaceA.id, { tenantContext: tenantA })).id, workspaceA.id)
    assert.equal((await getCodevalancheWorkspace(workspaceB.id, { tenantContext: tenantB })).id, workspaceB.id)
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})

test("remove then reselect restores the same adopted workspace and preserves its sidecar metadata", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-restore-sidecar-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-restore-sidecar-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const tenant: CodevalancheWorkspaceTenantContext = {
    tenantId: "restore-sidecar-tenant",
    userId: "restorer",
    roles: ["owner"],
  }

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Restorable project",
      templateId: "general_code_project",
      tenantContext: tenant,
      rootDir: externalRoot,
    })
    const metadataSentinel = resolveCodevalancheWorkspaceInternalMetadataPath(
      externalRoot,
      "restore-sentinel.json",
    )
    await fs.writeFile(metadataSentinel, "{\"preserved\":true}\n", "utf8")
    await markCodevalancheWorkspaceRemovedFromRegistry({
      tenantId: tenant.tenantId,
      workspaceId: workspace.id,
      removedBy: tenant.userId,
    })
    assert.equal((await listCodevalancheWorkspaces({ tenantContext: tenant })).length, 0)

    const restored = await restoreCodevalancheWorkspaceByRootDir({
      rootDir: `${externalRoot}${path.sep}.`,
      tenantContext: tenant,
    })

    assert.equal(restored?.id, workspace.id)
    assert.equal((await listCodevalancheWorkspaces({ tenantContext: tenant }))[0]?.id, workspace.id)
    assert.equal(await fs.readFile(metadataSentinel, "utf8"), "{\"preserved\":true}\n")
    await assert.rejects(
      () => fs.access(buildCodevalancheWorkspaceRegistryRemovalMarkerPath({
        tenantId: tenant.tenantId,
        workspaceId: workspace.id,
      })),
      /ENOENT/,
    )
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})

test("failed duplicate adoption removes only its new sidecar and leaves the original binding intact", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-adoption-rollback-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-adoption-rollback-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const tenant: CodevalancheWorkspaceTenantContext = {
    tenantId: "adoption-rollback-tenant",
    userId: "owner",
    roles: ["owner"],
  }

  try {
    const original = await createCodevalancheWorkspace({
      name: "Original binding",
      templateId: "general_code_project",
      tenantContext: tenant,
      rootDir: externalRoot,
    })
    const tenantRoot = path.join(tempRoot, tenant.tenantId)
    assert.deepEqual((await fs.readdir(tenantRoot)).filter((entry) => entry.startsWith("cws_")), [original.id])

    await assert.rejects(
      () => createCodevalancheWorkspace({
        name: "Conflicting binding",
        templateId: "general_code_project",
        tenantContext: tenant,
        rootDir: externalRoot,
      }),
      /already bound to a different registry root/,
    )

    assert.deepEqual((await fs.readdir(tenantRoot)).filter((entry) => entry.startsWith("cws_")), [original.id])
    assert.equal((await getCodevalancheWorkspace(original.id, { tenantContext: tenant })).id, original.id)
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})

test("an adoption UUID collision never deletes the pre-existing registry directory", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-adoption-collision-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-adoption-collision-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  const originalRandomUUID = crypto.randomUUID
  const fixedUuid = "00000000-0000-4000-8000-000000000001"
  const tenant: CodevalancheWorkspaceTenantContext = {
    tenantId: "adoption-collision-tenant",
    userId: "owner",
    roles: ["owner"],
  }
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const collisionRoot = path.join(tempRoot, tenant.tenantId, `cws_${fixedUuid}`)
    await fs.mkdir(collisionRoot, { recursive: true })
    const sentinelPath = path.join(collisionRoot, "pre-existing.txt")
    await fs.writeFile(sentinelPath, "must survive\n", "utf8")
    crypto.randomUUID = () => fixedUuid
    syncBuiltinESMExports()

    await assert.rejects(
      () => createCodevalancheWorkspace({
        name: "Collision attempt",
        templateId: "general_code_project",
        tenantContext: tenant,
        rootDir: externalRoot,
      }),
      /EEXIST|already exists/i,
    )
    assert.equal(await fs.readFile(sentinelPath, "utf8"), "must survive\n")
  } finally {
    crypto.randomUUID = originalRandomUUID
    syncBuiltinESMExports()
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})

test("adoption rollback refuses to delete a sidecar replaced after exclusive creation", async (context) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-adoption-swap-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-adoption-swap-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  const originalRandomUUID = crypto.randomUUID
  const originalMkdir = fs.mkdir.bind(fs)
  const originalRename = fs.rename.bind(fs)
  const originalWriteFile = fs.writeFile.bind(fs)
  const fixedUuid = "00000000-0000-4000-8000-000000000002"
  const tenant: CodevalancheWorkspaceTenantContext = {
    tenantId: "adoption-swap-tenant",
    userId: "owner",
    roles: ["owner"],
  }
  const sidecarRoot = path.join(tempRoot, tenant.tenantId, `cws_${fixedUuid}`)
  const originalSidecarBackup = `${sidecarRoot}.original-owned`
  const metadataRoot = path.join(sidecarRoot, ".creator")
  const replacementSentinel = path.join(sidecarRoot, "replacement-sentinel.txt")
  let swapped = false
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    crypto.randomUUID = () => fixedUuid
    syncBuiltinESMExports()
    context.mock.method(fs, "mkdir", async (...args: Parameters<typeof fs.mkdir>) => {
      const result = await originalMkdir(...args)
      if (!swapped && path.resolve(String(args[0])) === path.resolve(metadataRoot)) {
        swapped = true
        await originalRename(sidecarRoot, originalSidecarBackup)
        await originalMkdir(sidecarRoot)
        await originalWriteFile(replacementSentinel, "replacement must survive\n", "utf8")
        throw new Error("simulated post-helper sidecar swap")
      }
      return result
    })

    await assert.rejects(
      () => createCodevalancheWorkspace({
        name: "Swapped adoption",
        templateId: "general_code_project",
        tenantContext: tenant,
        rootDir: externalRoot,
      }),
      /identity changed|refus(?:e|ing).*remove|simulated post-helper sidecar swap/i,
    )
    assert.equal(swapped, true, "the regression must replace the directory after helper creation")
    assert.equal(await fs.readFile(replacementSentinel, "utf8"), "replacement must survive\n")
    await fs.access(path.join(originalSidecarBackup, ".creator"))
  } finally {
    context.mock.restoreAll()
    crypto.randomUUID = originalRandomUUID
    syncBuiltinESMExports()
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})
test("legacy adopted .creator metadata is copied into the registry sidecar without rewriting the project", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-external-legacy-metadata-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-workspace-legacy-metadata-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  let workspaceId: string | null = null
  let sidecarRoot: string | null = null

  try {
    await fs.writeFile(path.join(externalRoot, "README.md"), "legacy adopted project\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Legacy External Metadata",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    workspaceId = workspace.id
    sidecarRoot = path.join(tempRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspace.id)
    const sidecarCodevalancheRoot = path.join(sidecarRoot, ".creator")
    const legacyCodevalancheRoot = path.join(externalRoot, ".creator")
    await fs.cp(sidecarCodevalancheRoot, legacyCodevalancheRoot, { recursive: true })
    const legacyManifestPath = path.join(legacyCodevalancheRoot, "workspace.json")
    const attackerControlledLegacyManifest = JSON.parse(
      await fs.readFile(legacyManifestPath, "utf8"),
    ) as Record<string, unknown>
    await fs.writeFile(
      legacyManifestPath,
      `${JSON.stringify({ ...attackerControlledLegacyManifest, gitManagement: "codevalanche" }, null, 2)}\n`,
      "utf8",
    )
    for (const entry of await fs.readdir(sidecarCodevalancheRoot)) {
      if (entry === "workspace-root.json") continue
      await fs.rm(path.join(sidecarCodevalancheRoot, entry), { recursive: true, force: true })
    }
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({
      workspaceRoot: externalRoot,
      sidecarRoot,
    })

    const reopened = await getCodevalancheWorkspace(workspace.id)
    assert.equal(reopened.rootDir, externalRoot)
    assert.equal(reopened.gitManagement, "external_read_only")
    await fs.access(path.join(sidecarCodevalancheRoot, "workspace.json"))
    await fs.access(path.join(sidecarCodevalancheRoot, "activity.json"))
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "legacy adopted project\n")
    await fs.access(path.join(legacyCodevalancheRoot, "workspace.json"))
  } finally {
    if (workspaceId && sidecarRoot) {
      unregisterCodevalancheWorkspaceInternalMetadataSidecar({
        workspaceRoot: externalRoot,
        sidecarRoot,
      })
    }
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store keeps adopted metadata in its registry sidecar when project .creator is linked", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-external-metadata-link-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const outsideRoot = path.join(tempRoot, "outside")
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(externalRoot, { recursive: true })
    await fs.mkdir(outsideRoot, { recursive: true })
    await fs.writeFile(path.join(externalRoot, "README.md"), "existing local repo\n", "utf8")
    await fs.symlink(
      outsideRoot,
      path.join(externalRoot, ".creator"),
      process.platform === "win32" ? "junction" : "dir",
    )

    const workspace = await createCodevalancheWorkspace({
      name: "Linked Metadata Repo",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    const registryRoot = path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspace.id)
    await fs.access(path.join(registryRoot, ".creator", "workspace.json"))
    assert.equal((await fs.lstat(path.join(externalRoot, ".creator"))).isSymbolicLink(), true)
    assert.deepEqual(await fs.readdir(outsideRoot), [])
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "existing local repo\n")
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("workspace metadata readers and writers stay in the sidecar after project .creator becomes a junction", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-metadata-swap-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const outsideRoot = path.join(tempRoot, "outside")
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(externalRoot, { recursive: true })
    await fs.mkdir(outsideRoot, { recursive: true })
    await fs.mkdir(path.join(externalRoot, ".creator"), { recursive: true })
    await fs.writeFile(path.join(externalRoot, ".creator", "user-state.txt"), "user owned\n", "utf8")
    await fs.writeFile(path.join(externalRoot, "README.md"), "existing local repo\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Metadata Swap Repo",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    await fs.rename(path.join(externalRoot, ".creator"), path.join(externalRoot, ".creator-original"))
    await fs.symlink(
      outsideRoot,
      path.join(externalRoot, ".creator"),
      process.platform === "win32" ? "junction" : "dir",
    )

    assert.equal((await getCodevalancheWorkspace(workspace.id)).rootDir, externalRoot)
    await recordWorkspaceActivity({
      workspaceId: workspace.id,
      workspaceRoot: externalRoot,
      source: "workspace_create",
      actor: "system",
      summary: "must stay in sidecar",
      fileChanges: [],
    })
    await recordWorkspaceSnapshot({
      workspaceId: workspace.id,
      workspaceRoot: externalRoot,
      source: "workspace_create",
      actor: "system",
      summary: "must stay in sidecar",
      files: [{
        path: "README.md",
        changeType: "updated",
        previousLineCount: 1,
        nextLineCount: 1,
        lineDelta: 0,
        content: "existing local repo\n",
      }],
    })
    await plantLegacyWorkspaceMutationJournal({
      workspaceId: workspace.id,
      workspaceRoot: externalRoot,
      source: "workspace_create",
      actor: "system",
      summary: "must stay in sidecar",
      createdAt: new Date().toISOString(),
      files: [{
        relativePath: "README.md",
        content: "changed\n",
        previousContent: "existing local repo\n",
      }],
    })
    await withCodevalancheWorkspaceFileLease({
      workspaceRoot: externalRoot,
      fn: async () => undefined,
    })

    assert.deepEqual(await fs.readdir(outsideRoot), [])
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "existing local repo\n")
    const registryRoot = path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspace.id)
    await fs.access(path.join(registryRoot, ".creator", "activity.json"))
    await fs.access(path.join(registryRoot, ".creator", "snapshots", "index.json"))
    await fs.access(path.join(registryRoot, ".creator", "mutation-journal.json"))
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("external workspace pointer reads reject a linked internal registry", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-pointer-link-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const outsideRoot = path.join(tempRoot, "outside")
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(externalRoot, { recursive: true })
    await fs.mkdir(outsideRoot, { recursive: true })
    await fs.writeFile(path.join(externalRoot, "README.md"), "existing local repo\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Pointer Link Repo",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    const internalRoot = path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspace.id)
    await fs.rename(path.join(internalRoot, ".creator"), path.join(internalRoot, ".creator-original"))
    await fs.symlink(
      outsideRoot,
      path.join(internalRoot, ".creator"),
      process.platform === "win32" ? "junction" : "dir",
    )

    await assert.rejects(() => getCodevalancheWorkspace(workspace.id), /symlink or junction traversal/i)
    assert.deepEqual(await fs.readdir(outsideRoot), [])
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("a corrupt external workspace pointer fails closed without reclassifying or rewriting the project", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-pointer-corrupt-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(externalRoot, { recursive: true })
    await fs.writeFile(path.join(externalRoot, "README.md"), "user project sentinel\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Corrupt Pointer Repo",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    const sidecarRoot = path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspace.id)
    const pointerPath = path.join(sidecarRoot, ".creator", "workspace-root.json")
    const manifestPath = path.join(sidecarRoot, ".creator", "workspace.json")
    const manifestBefore = await fs.readFile(manifestPath, "utf8")
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot })
    await fs.writeFile(pointerPath, "{broken json", "utf8")

    await assert.rejects(
      () => getCodevalancheWorkspace(workspace.id),
      /external workspace pointer is present but contains invalid JSON/i,
    )
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "user project sentinel\n")
    assert.equal(await fs.readFile(manifestPath, "utf8"), manifestBefore)
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("a missing external workspace pointer fails closed without reclassifying the registry sidecar", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-pointer-missing-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(externalRoot, { recursive: true })
    await fs.writeFile(path.join(externalRoot, "README.md"), "user project sentinel\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Missing Pointer Repo",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    const sidecarRoot = path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspace.id)
    const pointerPath = path.join(sidecarRoot, ".creator", "workspace-root.json")
    const manifestPath = path.join(sidecarRoot, ".creator", "workspace.json")
    const manifestBefore = await fs.readFile(manifestPath, "utf8")
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot })
    await fs.rm(pointerPath)

    await assert.rejects(
      () => getCodevalancheWorkspace(workspace.id),
      /external workspace pointer is missing/i,
    )
    const downgradedManifest = JSON.parse(manifestBefore) as Record<string, unknown>
    await fs.writeFile(
      manifestPath,
      `${JSON.stringify({ ...downgradedManifest, gitManagement: "codevalanche" }, null, 2)}\n`,
      "utf8",
    )
    await assert.rejects(
      () => getCodevalancheWorkspace(workspace.id),
      /external workspace pointer is missing/i,
      "an attacker cannot reclassify an adopted sidecar by changing only gitManagement",
    )
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "user project sentinel\n")
    assert.equal(
      (JSON.parse(await fs.readFile(manifestPath, "utf8")) as { gitManagement?: unknown }).gitManagement,
      "codevalanche",
      "the failed read does not rewrite attacker-controlled metadata",
    )
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("a modern external workspace pointer cannot be downgraded to a schema-less identity", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-pointer-downgrade-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(externalRoot, { recursive: true })
    await fs.writeFile(path.join(externalRoot, "README.md"), "original project\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Pointer Downgrade Repo",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    const sidecarRoot = path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspace.id)
    const pointerPath = path.join(sidecarRoot, ".creator", "workspace-root.json")
    const manifestPath = path.join(sidecarRoot, ".creator", "workspace.json")
    const manifestBefore = await fs.readFile(manifestPath, "utf8")
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot })
    await fs.writeFile(pointerPath, `${JSON.stringify({ rootDir: externalRoot })}\n`, "utf8")

    await assert.rejects(
      () => getCodevalancheWorkspace(workspace.id),
      /legacy.*explicit workspace re-binding is required/i,
    )
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "original project\n")
    assert.equal(await fs.readFile(manifestPath, "utf8"), manifestBefore)
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("a genuine schema-less legacy pointer upgrades only when the sidecar manifest is absent", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-pointer-legacy-upgrade-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const workspaceId = "cws_legacy_external_pointer"
  const sidecarRoot = path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspaceId)
  const sidecarCodevalancheRoot = path.join(sidecarRoot, ".creator")
  const externalCodevalancheRoot = path.join(externalRoot, ".creator")
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(sidecarCodevalancheRoot, { recursive: true })
    await fs.mkdir(externalCodevalancheRoot, { recursive: true })
    await fs.writeFile(path.join(externalRoot, "README.md"), "legacy external project\n", "utf8")
    await fs.writeFile(
      path.join(sidecarCodevalancheRoot, "workspace-root.json"),
      `${JSON.stringify({ rootDir: externalRoot })}\n`,
      "utf8",
    )
    await fs.writeFile(
      path.join(externalCodevalancheRoot, "workspace.json"),
      `${JSON.stringify({
        id: workspaceId,
        tenantId: CODEVALANCHE_LOCAL_TENANT_ID,
        ownerId: CODEVALANCHE_LOCAL_USER_ID,
        name: "Legacy External Pointer",
        slug: "legacy-external-pointer",
        templateId: "general_code_project",
        brief: null,
        fidelityMode: "close",
        intakeCreatedAt: "2026-07-04T00:00:00.000Z",
        createdAt: "2026-07-04T00:00:00.000Z",
        updatedAt: "2026-07-04T00:00:00.000Z",
        rootDir: externalRoot,
        gitInitialized: false,
        gitManagement: "codevalanche",
        latestCommitSha: null,
        projectContextId: null,
        primarySource: "src_prompt",
        selectedDemoReference: null,
        imageReference: null,
        figmaReference: null,
      }, null, 2)}\n`,
      "utf8",
    )

    const reopened = await getCodevalancheWorkspace(workspaceId)
    assert.equal(reopened.rootDir, externalRoot)
    assert.equal(reopened.gitManagement, "external_read_only")
    const upgradedPointer = JSON.parse(
      await fs.readFile(path.join(sidecarCodevalancheRoot, "workspace-root.json"), "utf8"),
    ) as { schemaVersion?: unknown; rootIdentity?: unknown }
    assert.equal(upgradedPointer.schemaVersion, 2)
    assert.ok(upgradedPointer.rootIdentity)
    await fs.access(path.join(sidecarCodevalancheRoot, "workspace.json"))
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "legacy external project\n")
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration rejects a mismatched workspace id before copying any metadata", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-legacy-id-mismatch-"))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  try {
    await fs.mkdir(path.join(externalRoot, ".creator"), { recursive: true })
    await fs.mkdir(sidecarRoot)
    await fs.writeFile(
      path.join(externalRoot, ".creator", "workspace.json"),
      `${JSON.stringify({ id: "cws_forged" })}\n`,
      "utf8",
    )
    await fs.writeFile(path.join(externalRoot, ".creator", "activity.json"), "[]\n", "utf8")

    await assert.rejects(
      () => migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: externalRoot,
        sidecarRoot,
        expectedWorkspaceId: "cws_requested",
      }),
      /manifest id does not match the requested workspace id/i,
    )
    await assert.rejects(
      fs.access(path.join(sidecarRoot, ".creator", "workspace.json")),
      /ENOENT/,
    )
    await assert.rejects(
      fs.access(path.join(sidecarRoot, ".creator", "activity.json")),
      /ENOENT/,
    )

    await fs.writeFile(
      path.join(externalRoot, ".creator", "workspace.json"),
      `${JSON.stringify({ id: "cws_requested" })}\n`,
      "utf8",
    )
    await assert.rejects(
      () => migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: externalRoot,
        sidecarRoot,
        expectedWorkspaceId: "cws_requested",
      }),
      /does not satisfy the current manifest schema/i,
    )
    await assert.rejects(
      fs.access(path.join(sidecarRoot, ".creator", "workspace.json")),
      /ENOENT/,
    )
    await assert.rejects(
      fs.access(path.join(sidecarRoot, ".creator", "activity.json")),
      /ENOENT/,
    )
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration preflight refuses before writing anything when a destination path is already occupied", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-migration-preflight-occupied-"))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  const workspaceId = "cws_preflight_occupied"
  try {
    await fs.mkdir(path.join(externalRoot, ".creator"), { recursive: true })
    await fs.mkdir(sidecarRoot, { recursive: true })
    await fs.writeFile(
      path.join(externalRoot, ".creator", "workspace.json"),
      `${JSON.stringify(buildValidLegacyWorkspaceManifest(workspaceId, externalRoot))}\n`,
      "utf8",
    )
    await fs.writeFile(path.join(externalRoot, ".creator", "activity.json"), "[]\n", "utf8")

    // A prior, unrelated write left a directory where "activity.json" must land.
    await fs.mkdir(path.join(sidecarRoot, ".creator", "activity.json"), { recursive: true })

    await assert.rejects(
      () => migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: externalRoot,
        sidecarRoot,
        expectedWorkspaceId: workspaceId,
      }),
      /preflight refused.*already occupied/i,
    )

    // Denied before the destructive step: the conflicting directory is
    // untouched and the legitimate manifest was never copied in.
    assert.equal(
      (await fs.stat(path.join(sidecarRoot, ".creator", "activity.json"))).isDirectory(),
      true,
    )
    await assert.rejects(
      fs.access(path.join(sidecarRoot, ".creator", "workspace.json")),
      /ENOENT/,
    )
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

async function buildNestedLegacyMetadataFixture(input: {
  prefix: string
  workspaceId: string
}) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), input.prefix))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  await fs.mkdir(path.join(externalRoot, ".creator", "sub"), { recursive: true })
  await fs.mkdir(sidecarRoot, { recursive: true })
  await fs.writeFile(
    path.join(externalRoot, ".creator", "workspace.json"),
    `${JSON.stringify(buildValidLegacyWorkspaceManifest(input.workspaceId, externalRoot))}\n`,
    "utf8",
  )
  await fs.writeFile(path.join(externalRoot, ".creator", "activity.json"), "[\"REAL-DATA\"]\n", "utf8")
  await fs.writeFile(path.join(externalRoot, ".creator", "sub", "nested.json"), "[\"NESTED\"]\n", "utf8")
  return { tempRoot, externalRoot, sidecarRoot }
}

test("legacy sidecar migration preflight refuses before writing anything when an intermediate directory component is blocked", async () => {
  const workspaceId = "cws_preflight_intermediate"
  const { tempRoot, externalRoot, sidecarRoot } = await buildNestedLegacyMetadataFixture({
    prefix: "codevalanche-workspaces-migration-preflight-intermediate-",
    workspaceId,
  })
  try {
    // A stale plain FILE sits where the copy loop must create the "sub"
    // DIRECTORY. lstat of "<a-plain-file>/nested.json" reports ENOENT on
    // win32, so a leaf-only preflight reads this as "absent, safe to write"
    // and the copy loop writes activity.json before dying on a raw EEXIST.
    await fs.mkdir(path.join(sidecarRoot, ".creator"), { recursive: true })
    await fs.writeFile(path.join(sidecarRoot, ".creator", "sub"), "stale\n", "utf8")

    await assert.rejects(
      () => migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: externalRoot,
        sidecarRoot,
        expectedWorkspaceId: workspaceId,
      }),
      /preflight refused.*directory component is already occupied/i,
    )

    // Denied BEFORE the destructive step: the sidecar received nothing at
    // all, and the blocking file is byte-for-byte untouched.
    assert.deepEqual(await fs.readdir(path.join(sidecarRoot, ".creator")), ["sub"])
    assert.equal(await fs.readFile(path.join(sidecarRoot, ".creator", "sub"), "utf8"), "stale\n")
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration preflight refuses before writing anything when the .creator root itself is blocked", async () => {
  const workspaceId = "cws_preflight_codevalanche_root"
  const { tempRoot, externalRoot, sidecarRoot } = await buildNestedLegacyMetadataFixture({
    prefix: "codevalanche-workspaces-migration-preflight-codevalanche-root-",
    workspaceId,
  })
  try {
    // The same hole one level higher: ".creator" itself occupied by a file.
    await fs.writeFile(path.join(sidecarRoot, ".creator"), "stale root\n", "utf8")

    await assert.rejects(
      () => migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: externalRoot,
        sidecarRoot,
        expectedWorkspaceId: workspaceId,
      }),
      /preflight refused.*directory component is already occupied/i,
    )

    assert.deepEqual(await fs.readdir(sidecarRoot), [".creator"])
    assert.equal(await fs.readFile(path.join(sidecarRoot, ".creator"), "utf8"), "stale root\n")
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration preflight refuses a junction planted at an intermediate directory component", {
  skip: process.platform === "win32" ? false : "directory junctions are a win32 primitive",
}, async () => {
  const workspaceId = "cws_preflight_junction"
  const { tempRoot, externalRoot, sidecarRoot } = await buildNestedLegacyMetadataFixture({
    prefix: "codevalanche-workspaces-migration-preflight-junction-",
    workspaceId,
  })
  try {
    const escapeTarget = path.join(tempRoot, "escaped")
    await fs.mkdir(escapeTarget, { recursive: true })
    await fs.mkdir(path.join(sidecarRoot, ".creator"), { recursive: true })
    const link = spawnSync(
      "cmd.exe",
      ["/c", "mklink", "/J", path.join(sidecarRoot, ".creator", "sub"), escapeTarget],
      { encoding: "utf8" },
    )
    assert.equal(link.status, 0, `${link.stdout}\n${link.stderr}`)

    await assert.rejects(
      () => migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: externalRoot,
        sidecarRoot,
        expectedWorkspaceId: workspaceId,
      }),
      /preflight refused/i,
    )

    // Containment: not one byte of the copy plan landed through the junction.
    assert.deepEqual(await fs.readdir(escapeTarget), [])
    assert.deepEqual(await fs.readdir(path.join(sidecarRoot, ".creator")), ["sub"])
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration preflight refuses rather than probing above a missing sidecar root", async () => {
  const workspaceId = "cws_preflight_missing_sidecar"
  const { tempRoot, externalRoot } = await buildNestedLegacyMetadataFixture({
    prefix: "codevalanche-workspaces-migration-preflight-missing-sidecar-",
    workspaceId,
  })
  try {
    // Five levels that do not exist. The ancestor walk must NOT climb out to
    // tempRoot and probe-write there; the sidecar root is its own bound.
    const missingSidecarRoot = path.join(tempRoot, "a", "b", "c", "d", "sidecar")

    await assert.rejects(
      () => migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: externalRoot,
        sidecarRoot: missingSidecarRoot,
        expectedWorkspaceId: workspaceId,
      }),
      /preflight refused.*at or below the containment root/i,
    )

    // Nothing was created on the way up, and no probe file was written into
    // the enclosing directory the unbounded walk used to land on.
    await assert.rejects(fs.access(path.join(tempRoot, "a")), /ENOENT/)
    assert.deepEqual(
      (await fs.readdir(tempRoot)).filter((entry) => entry.includes("preflight-probe")),
      [],
    )
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("migration preflight ancestor walk is bounded by its containment root", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-preflight-containment-"))
  try {
    const containmentRoot = path.join(tempRoot, "storage")
    await fs.mkdir(containmentRoot, { recursive: true })

    // Deep missing chain INSIDE the bound: stops exactly at the bound.
    assert.equal(
      await resolveContainedNearestExistingAncestorDirectory({
        targetPath: path.join(containmentRoot, "a", "b", "c", "d"),
        containmentRoot,
        refusalPrefix: "preflight refused",
      }),
      containmentRoot,
    )

    // A target outside the bound is refused outright, never walked.
    await assert.rejects(
      () => resolveContainedNearestExistingAncestorDirectory({
        targetPath: path.join(tempRoot, "elsewhere", "deep"),
        containmentRoot,
        refusalPrefix: "preflight refused",
      }),
      /preflight refused.*is outside the containment root/i,
    )

    // A link/junction standing in for a directory is refused, not traversed.
    if (process.platform === "win32") {
      const outside = path.join(tempRoot, "outside")
      await fs.mkdir(outside, { recursive: true })
      const linked = path.join(containmentRoot, "linked")
      const link = spawnSync("cmd.exe", ["/c", "mklink", "/J", linked, outside], { encoding: "utf8" })
      assert.equal(link.status, 0, `${link.stdout}\n${link.stderr}`)
      await assert.rejects(
        () => resolveContainedNearestExistingAncestorDirectory({
          targetPath: linked,
          containmentRoot,
          refusalPrefix: "preflight refused",
        }),
        /preflight refused.*is not a physical directory/i,
      )
    }
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test(
  "migration preflight containment comparison is case-insensitive on win32",
  // The bound is compared through a process.platform branch that lowercases
  // both sides on win32 and nowhere else, and it had no test at all. Measured
  // while writing this: path.win32.relative already ignores case, so the
  // branch does NOT decide the "is the target below the bound" question - it
  // decides the STOP condition of the upward walk, which is a strict string
  // equality. On win32 the storage root may reach this code spelled
  // differently from the way dirname() spells it (env override vs
  // app.getPath, an 8.3-era uppercase segment, a user-typed drive letter).
  // With the branch removed the walk fails to recognise it has reached the
  // bound, climbs straight past it and probe-writes in the directory ABOVE
  // Codevalanche's storage - the exact escape the bound exists to prevent.
  { skip: process.platform === "win32" ? false : "win32-only path-comparison branch" },
  async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-preflight-case-"))
    try {
      // Neither spelling exists yet: this is the ordinary state of a tenant
      // storage root that the migration is about to create.
      const storageRoot = path.join(tempRoot, "Storage")
      const differentlySpelledRoot = path.join(tempRoot, "STORAGE")
      assert.notEqual(differentlySpelledRoot, storageRoot, "the two spellings must actually differ")

      await assert.rejects(
        () => resolveContainedNearestExistingAncestorDirectory({
          targetPath: path.join(storageRoot, "tenant", "workspace"),
          containmentRoot: differentlySpelledRoot,
          refusalPrefix: "preflight refused",
        }),
        /preflight refused.*at or below the containment root/i,
      )

      // And the enclosing directory is what the escape would have landed on,
      // so this is not a hypothetical difference.
      await fs.access(tempRoot)

      // The bound still bounds in the ordinary direction too.
      await assert.rejects(
        () => resolveContainedNearestExistingAncestorDirectory({
          targetPath: path.join(tempRoot, "STORAGE-SIBLING", "deep"),
          containmentRoot: differentlySpelledRoot,
          refusalPrefix: "preflight refused",
        }),
        /preflight refused.*is outside the containment root/i,
      )
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true })
    }
  },
)

test("legacy sidecar migration preflight refuses before writing anything when free space is insufficient", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-migration-preflight-space-"))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  const workspaceId = "cws_preflight_space"
  try {
    await fs.mkdir(path.join(externalRoot, ".creator"), { recursive: true })
    await fs.mkdir(sidecarRoot, { recursive: true })
    await fs.writeFile(
      path.join(externalRoot, ".creator", "workspace.json"),
      `${JSON.stringify(buildValidLegacyWorkspaceManifest(workspaceId, externalRoot))}\n`,
      "utf8",
    )
    await fs.writeFile(path.join(externalRoot, ".creator", "activity.json"), "[]\n", "utf8")

    const child = runLegacySidecarMigration({
      externalRoot,
      sidecarRoot,
      workspaceId,
      env: {
        NODE_ENV: "test",
        [WORKSPACE_MIGRATION_SIMULATED_FREE_SPACE_ENV]: "1",
      },
    })
    assert.notEqual(child.status, 0, "the migration must fail closed when free space is short")
    assert.match(child.stderr, /preflight refused.*insufficient free space/i)

    // Denied before the destructive step: the pre-created, still-empty
    // sidecar root received nothing at all — not even a leftover probe file.
    assert.deepEqual(await fs.readdir(sidecarRoot), [])
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration free-space gate cannot be disabled by a caller-supplied override (F-W8-3b class)", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-migration-forged-override-"))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  const workspaceId = "cws_forged_override"
  try {
    await fs.mkdir(path.join(externalRoot, ".creator"), { recursive: true })
    await fs.mkdir(sidecarRoot, { recursive: true })
    await fs.writeFile(
      path.join(externalRoot, ".creator", "workspace.json"),
      `${JSON.stringify(buildValidLegacyWorkspaceManifest(workspaceId, externalRoot))}\n`,
      "utf8",
    )
    await fs.writeFile(path.join(externalRoot, ".creator", "activity.json"), "[]\n", "utf8")

    // Every shape a caller could use to steer the free-space gate: a second
    // positional dependency bag, and the same keys smuggled onto the public
    // input object. A liar claiming zero free space must change NOTHING —
    // if any of these is honoured the migration refuses and this test fails.
    const forgedLiar = async () => BigInt(0)
    const forgedOverrides = {
      getAvailableDiskBytes: forgedLiar,
      getCodevalancheWorkspaceMetadataMigrationAvailableDiskBytes: forgedLiar,
      getFreeDiskBytes: forgedLiar,
      availableDiskBytes: BigInt(0),
      statfs: async () => ({ bavail: BigInt(0), bsize: BigInt(0) }),
      skipPreflight: true,
      preflight: false,
      dependencies: { getAvailableDiskBytes: forgedLiar },
    }
    const migrate = migrateLegacyExternalWorkspaceMetadataToSidecar as unknown as (
      input: unknown,
      dependencies?: unknown,
    ) => Promise<boolean>

    const migrated = await migrate(
      {
        externalWorkspaceRoot: externalRoot,
        sidecarRoot,
        expectedWorkspaceId: workspaceId,
        ...forgedOverrides,
      },
      forgedOverrides,
    )

    assert.equal(migrated, true, "a forged free-space override must not be able to refuse or steer the gate")
    assert.equal(await fs.readFile(path.join(sidecarRoot, ".creator", "activity.json"), "utf8"), "[]\n")
    await fs.access(path.join(sidecarRoot, ".creator", "workspace.json"))
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration free-space gate really reads the destination filesystem", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-migration-statfs-witness-"))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  const workspaceId = "cws_statfs_witness"
  const originalStatfs = fs.statfs
  const observedStatfsTargets: string[] = []
  try {
    await fs.mkdir(path.join(externalRoot, ".creator"), { recursive: true })
    await fs.mkdir(sidecarRoot, { recursive: true })
    await fs.writeFile(
      path.join(externalRoot, ".creator", "workspace.json"),
      `${JSON.stringify(buildValidLegacyWorkspaceManifest(workspaceId, externalRoot))}\n`,
      "utf8",
    )
    await fs.writeFile(path.join(externalRoot, ".creator", "activity.json"), "[]\n", "utf8")

    // Spelling-independent witness. Whatever shape a capacity backdoor takes —
    // an injected dependency, an env hook, an ambient globalThis value, or a
    // dead-coded gate — it short-circuits before the real statfs, and this
    // assertion then fails. Nothing here matches source text.
    const patchable = fs as { statfs: typeof fs.statfs }
    patchable.statfs = (async (target: Parameters<typeof originalStatfs>[0], options?: unknown) => {
      observedStatfsTargets.push(String(target))
      return (originalStatfs as (t: unknown, o?: unknown) => Promise<unknown>)(target, options)
    }) as unknown as typeof fs.statfs

    const migrated = await migrateLegacyExternalWorkspaceMetadataToSidecar({
      externalWorkspaceRoot: externalRoot,
      sidecarRoot,
      expectedWorkspaceId: workspaceId,
    })
    assert.equal(migrated, true)
  } finally {
    ;(fs as { statfs: typeof fs.statfs }).statfs = originalStatfs
    await fs.rm(tempRoot, { recursive: true, force: true })
  }

  assert.deepEqual(
    observedStatfsTargets.map((target) => path.resolve(target)),
    [path.resolve(sidecarRoot)],
    "the free-space gate must consult the real filesystem for the destination directory exactly once",
  )
})

// The three tests below drive the PRODUCTION capacity path end to end: no
// NODE_ENV simulation is set, so resolveWorkspaceMigrationSimulatedFreeSpaceBytes()
// returns null and the gate really runs statfs -> validate -> bavail * bsize ->
// compare -> refuse. Only the raw block count the kernel reports is substituted,
// and it is derived from the destination's OWN real statfs result, lowered to
// the exact boundary the copy plan sits on.
//
// This is what round 2 caught missing: the previous witness proved statfs was
// CALLED, and every refusal test returned from the env simulation before the
// arithmetic, so the gate could be made to fail open after the read with the
// whole suite green. A refusal test that asserts the DECISION cannot be
// satisfied by a backdoor placed anywhere after the read.

test("legacy sidecar migration refuses when the destination volume is one block short of the copy plan", async () => {
  const workspaceId = "cws_capacity_one_block_short"
  const fixture = await buildLegacySidecarCapacityFixture(
    "codevalanche-workspaces-migration-capacity-short-",
    workspaceId,
  )
  const originalStatfs = fs.statfs
  try {
    const real = await originalStatfs(fixture.sidecarRoot, { bigint: true })
    const blockSize = real.bsize
    assert.ok(blockSize > BigInt(0), "the destination filesystem must report a real block size")
    const blocksNeeded = (fixture.requiredBytes + blockSize - BigInt(1)) / blockSize
    assert.ok(
      blocksNeeded > BigInt(1),
      `the fixture must span more than one block (needs ${fixture.requiredBytes} bytes, block ${blockSize})`,
    )

    ;(fs as { statfs: typeof fs.statfs }).statfs = (async () => ({
      ...real,
      bavail: blocksNeeded - BigInt(1),
      bsize: blockSize,
    })) as unknown as typeof fs.statfs

    await assert.rejects(
      () => migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: fixture.externalRoot,
        sidecarRoot: fixture.sidecarRoot,
        expectedWorkspaceId: workspaceId,
      }),
      /preflight refused.*insufficient free space/i,
    )
    assert.deepEqual(
      await fs.readdir(fixture.sidecarRoot),
      [],
      "the capacity refusal must land before the destination is touched at all",
    )
  } finally {
    ;(fs as { statfs: typeof fs.statfs }).statfs = originalStatfs
    await fs.rm(fixture.tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration proceeds on exactly the block count the copy plan needs", async () => {
  // The other half of the boundary. Together with the test above this pins the
  // arithmetic itself, not merely "some number was produced": with the same
  // fixture, blocksNeeded - 1 must refuse and blocksNeeded must pass, which is
  // only true if the gate multiplies the two statfs numbers and compares the
  // product against the summed copy plan.
  const workspaceId = "cws_capacity_exact_fit"
  const fixture = await buildLegacySidecarCapacityFixture(
    "codevalanche-workspaces-migration-capacity-fit-",
    workspaceId,
  )
  const originalStatfs = fs.statfs
  try {
    const real = await originalStatfs(fixture.sidecarRoot, { bigint: true })
    const blockSize = real.bsize
    const blocksNeeded = (fixture.requiredBytes + blockSize - BigInt(1)) / blockSize

    ;(fs as { statfs: typeof fs.statfs }).statfs = (async () => ({
      ...real,
      bavail: blocksNeeded,
      bsize: blockSize,
    })) as unknown as typeof fs.statfs

    const migrated = await migrateLegacyExternalWorkspaceMetadataToSidecar({
      externalWorkspaceRoot: fixture.externalRoot,
      sidecarRoot: fixture.sidecarRoot,
      expectedWorkspaceId: workspaceId,
    })
    assert.equal(migrated, true)
    assert.equal(
      await fs.readFile(path.join(fixture.sidecarRoot, ".creator", "activity.json"), "utf8"),
      await fs.readFile(path.join(fixture.externalRoot, ".creator", "activity.json"), "utf8"),
    )
  } finally {
    ;(fs as { statfs: typeof fs.statfs }).statfs = originalStatfs
    await fs.rm(fixture.tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration refuses when the destination filesystem reports an unusable capacity", async () => {
  const workspaceId = "cws_capacity_unusable"
  const fixture = await buildLegacySidecarCapacityFixture(
    "codevalanche-workspaces-migration-capacity-invalid-",
    workspaceId,
  )
  const originalStatfs = fs.statfs
  try {
    const real = await originalStatfs(fixture.sidecarRoot, { bigint: true })
    // A zero block size makes the product meaningless. Uncertainty about the
    // destination's capacity is a deny, never a "proceed and hope".
    ;(fs as { statfs: typeof fs.statfs }).statfs = (async () => ({
      ...real,
      bsize: BigInt(0),
    })) as unknown as typeof fs.statfs

    await assert.rejects(
      () => migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: fixture.externalRoot,
        sidecarRoot: fixture.sidecarRoot,
        expectedWorkspaceId: workspaceId,
      }),
      /preflight refused.*could not determine free space/i,
    )
    assert.deepEqual(await fs.readdir(fixture.sidecarRoot), [])
  } finally {
    ;(fs as { statfs: typeof fs.statfs }).statfs = originalStatfs
    await fs.rm(fixture.tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration free-space simulation is inert outside NODE_ENV=test", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-migration-simulation-gate-"))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  const workspaceId = "cws_simulation_gate"
  try {
    await fs.mkdir(path.join(externalRoot, ".creator"), { recursive: true })
    await fs.mkdir(sidecarRoot, { recursive: true })
    await fs.writeFile(
      path.join(externalRoot, ".creator", "workspace.json"),
      `${JSON.stringify(buildValidLegacyWorkspaceManifest(workspaceId, externalRoot))}\n`,
      "utf8",
    )
    await fs.writeFile(path.join(externalRoot, ".creator", "activity.json"), "[]\n", "utf8")

    // Same starvation value as the refusal test above, but in a production
    // NODE_ENV: the test hook must not be reachable, so the real statfs runs
    // and the migration completes.
    const child = runLegacySidecarMigration({
      externalRoot,
      sidecarRoot,
      workspaceId,
      env: {
        NODE_ENV: "production",
        [WORKSPACE_MIGRATION_SIMULATED_FREE_SPACE_ENV]: "1",
      },
    })
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`)
    assert.equal(await fs.readFile(path.join(sidecarRoot, ".creator", "activity.json"), "utf8"), "[]\n")
    await fs.access(path.join(sidecarRoot, ".creator", "workspace.json"))
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration interrupted after the first file resumes to a complete sidecar on retry", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-migration-recovery-"))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  const workspaceId = "cws_migration_recovery"
  try {
    await fs.mkdir(path.join(externalRoot, ".creator"), { recursive: true })
    await fs.mkdir(sidecarRoot, { recursive: true })
    await fs.writeFile(
      path.join(externalRoot, ".creator", "workspace.json"),
      `${JSON.stringify(buildValidLegacyWorkspaceManifest(workspaceId, externalRoot), null, 2)}\n`,
      "utf8",
    )
    await fs.writeFile(path.join(externalRoot, ".creator", "activity.json"), "[\"activity-a\"]\n", "utf8")
    await fs.writeFile(
      path.join(externalRoot, ".creator", "operation-history.json"),
      "[\"history-a\"]\n",
      "utf8",
    )

    const crash = runLegacySidecarMigrationCrash({ externalRoot, sidecarRoot, workspaceId })
    assert.equal(crash.status, WORKSPACE_DURABILITY_FAILPOINT_EXIT_CODE, crash.stderr)

    // Mid-flight state proven: the alphabetically-first non-manifest file
    // landed; the other file and the manifest (always copied last) did not.
    assert.equal(
      await fs.readFile(path.join(sidecarRoot, ".creator", "activity.json"), "utf8"),
      "[\"activity-a\"]\n",
    )
    await assert.rejects(
      fs.access(path.join(sidecarRoot, ".creator", "operation-history.json")),
      /ENOENT/,
    )
    await assert.rejects(
      fs.access(path.join(sidecarRoot, ".creator", "workspace.json")),
      /ENOENT/,
    )

    // Recovery path: call the same function again. It resumes from the
    // partial state left behind and completes without any special-cased
    // "repair" step, because every write is atomic and idempotent.
    const recovered = await migrateLegacyExternalWorkspaceMetadataToSidecar({
      externalWorkspaceRoot: externalRoot,
      sidecarRoot,
      expectedWorkspaceId: workspaceId,
    })
    assert.equal(recovered, true)

    assert.equal(
      await fs.readFile(path.join(sidecarRoot, ".creator", "activity.json"), "utf8"),
      "[\"activity-a\"]\n",
    )
    assert.equal(
      await fs.readFile(path.join(sidecarRoot, ".creator", "operation-history.json"), "utf8"),
      "[\"history-a\"]\n",
    )
    const recoveredManifest = JSON.parse(
      await fs.readFile(path.join(sidecarRoot, ".creator", "workspace.json"), "utf8"),
    ) as { id?: unknown }
    assert.equal(recoveredManifest.id, workspaceId)

    // The untouched legacy source is unaffected throughout: this module only
    // ever reads it.
    assert.equal(
      await fs.readFile(path.join(externalRoot, ".creator", "activity.json"), "utf8"),
      "[\"activity-a\"]\n",
    )
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy sidecar migration preflight refuses before writing anything when a source file is locked", {
  skip: process.platform === "win32" ? false : "mandatory whole-file locks are a win32 primitive",
}, async () => {
  const workspaceId = "cws_preflight_locked_source"
  const { tempRoot, externalRoot, sidecarRoot } = await buildNestedLegacyMetadataFixture({
    prefix: "codevalanche-workspaces-migration-preflight-locked-",
    workspaceId,
  })
  try {
    // A REAL second process holds a real mandatory lock (FileShare.None) on a
    // legacy metadata file — the everyday Windows situation of an open editor,
    // a file-sync client or an antivirus scan. Not a mocked fs, not an injected
    // error: the errno below is the one the kernel produces.
    //
    // The locked file is deliberately NOT the first entry in the copy plan
    // (plan order is activity.json, sub/nested.json, then workspace.json last),
    // so passing this test requires the preflight to check the WHOLE plan. A
    // check that only looked at the first file would still let the copy loop
    // write activity.json before dying, which is the exact defect being closed.
    const lockedSource = path.join(externalRoot, ".creator", "sub", "nested.json")
    await withWin32ExclusiveFileLock(tempRoot, lockedSource, async () => {
      await assert.rejects(
        () => migrateLegacyExternalWorkspaceMetadataToSidecar({
          externalWorkspaceRoot: externalRoot,
          sidecarRoot,
          expectedWorkspaceId: workspaceId,
        }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          assert.match(message, /preflight refused/i)
          assert.match(message, /cannot\s+be read/i)
          // Names the offending file and quotes the real platform errno.
          assert.ok(message.includes(lockedSource), message)
          assert.match(message, /EBUSY/)
          // Tells the user the truth about blast radius and the way out.
          assert.match(message, /Nothing has been migrated and your project was not changed/i)
          assert.match(message, /Close whatever is holding that file/i)
          return true
        },
      )
    })

    // THE POINT: refused before a single byte was written. Measured against
    // origin/main this directory contained "activity.json" at this instant —
    // the migration had already started something it could not finish.
    assert.deepEqual(await fs.readdir(sidecarRoot), [])

    // Once the lock is gone the same call completes; the refusal was about the
    // lock, not about the fixture.
    assert.equal(
      await migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: externalRoot,
        sidecarRoot,
        expectedWorkspaceId: workspaceId,
      }),
      true,
    )
    assert.equal(
      await fs.readFile(path.join(sidecarRoot, ".creator", "sub", "nested.json"), "utf8"),
      "[\"NESTED\"]\n",
    )
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("a legacy sidecar migration that fails in flight reports what was copied, what was not, and what to do", async () => {
  const workspaceId = "cws_migration_partial_report"
  const { tempRoot, externalRoot, sidecarRoot } = await buildNestedLegacyMetadataFixture({
    prefix: "codevalanche-workspaces-migration-partial-report-",
    workspaceId,
  })
  try {
    // The residual window the preflight cannot close: the file was readable
    // when the preflight proved it readable, and is not readable when the copy
    // loop reaches it. Driven at the seam inside the process because that race
    // cannot be scheduled from outside one.
    const failure = runLegacySidecarMigrationCapturingFailure({
      externalRoot,
      sidecarRoot,
      workspaceId,
      env: {
        NODE_ENV: "test",
        [WORKSPACE_DURABILITY_FAILPOINT_ENV]: "mid-legacy-metadata-copy-error",
      },
    })

    assert.equal(failure.outcome, "THREW", `${failure.stdout}\n${failure.stderr}`)
    const message = failure.message

    // 1. How far it got, and where it stopped.
    assert.match(message, /did not complete/i)
    assert.match(message, /copied 1 of 3 metadata files/i)
    assert.ok(message.includes(path.join(externalRoot, ".creator", "sub", "nested.json")), message)
    // 2. Blast radius, stated plainly.
    assert.match(message, /project files were not changed and nothing was lost/i)
    // 3. Why the workspace is not being presented as migrated.
    assert.match(message, /NOT been recorded as migrated/)
    assert.match(message, /finish the remaining files automatically/i)
    // 4. What to actually do.
    assert.match(message, /What to do: close whatever is holding/i)
    // The raw errno survives for logs without being the whole user-facing story.
    assert.match(message, /EBUSY/)

    // The state the report describes is the state on disk: one file copied, the
    // manifest (always last) absent, so nothing downstream can read this
    // half-migrated sidecar as a healthy workspace.
    assert.deepEqual(await fs.readdir(path.join(sidecarRoot, ".creator")), ["activity.json"])

    // And the source is exactly as it was: this module only ever reads it.
    assert.deepEqual(
      (await fs.readdir(path.join(externalRoot, ".creator"))).sort(),
      ["activity.json", "sub", "workspace.json"],
    )
    assert.equal(
      await fs.readFile(path.join(externalRoot, ".creator", "sub", "nested.json"), "utf8"),
      "[\"NESTED\"]\n",
    )
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("a workspace killed mid-migration is never opened as healthy, and the shipped read path completes the recovery", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-migration-entrypoint-recovery-"))
  const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-local-workspace-recovery-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  let workspaceId: string | undefined
  let sidecarRoot: string | undefined
  try {
    await fs.writeFile(path.join(externalRoot, "README.md"), "the user's actual work\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Interrupted Migration Recovery",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    workspaceId = workspace.id
    sidecarRoot = path.join(tempRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspace.id)
    const sidecarCodevalancheRoot = path.join(sidecarRoot, ".creator")
    const legacyCodevalancheRoot = path.join(externalRoot, ".creator")

    // Put the workspace back into the pre-migration shape: Codevalanche metadata
    // lives inside the user's project, the registry sidecar holds only the
    // pointer. This is the state a user upgrading from an older Codevalanche is in.
    await fs.cp(sidecarCodevalancheRoot, legacyCodevalancheRoot, { recursive: true })
    await fs.writeFile(
      path.join(legacyCodevalancheRoot, "operation-history.json"),
      "[\"history-that-must-survive\"]\n",
      "utf8",
    )
    for (const entry of await fs.readdir(sidecarCodevalancheRoot)) {
      if (entry === "workspace-root.json") continue
      await fs.rm(path.join(sidecarCodevalancheRoot, entry), { recursive: true, force: true })
    }
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot })

    // Kill the process part-way through the copy. A killed process runs no
    // catch and no finally, so whatever is on disk now is what a real crash,
    // power cut or Task Manager "End task" leaves behind.
    const crash = runLegacySidecarMigrationCrash({ externalRoot, sidecarRoot, workspaceId: workspace.id })
    assert.equal(crash.status, WORKSPACE_DURABILITY_FAILPOINT_EXIT_CODE, crash.stderr)

    // Half-migrated on disk: some metadata copied, the manifest (last) absent.
    const halfMigrated = await fs.readdir(sidecarCodevalancheRoot)
    assert.ok(halfMigrated.length > 0, "the crash must land at least one file")
    assert.equal(halfMigrated.includes("workspace.json"), false, halfMigrated.join(","))

    // NEVER PRESENTED AS HEALTHY: the shipped read path must not mistake a
    // manifest-less sidecar for a migrated workspace. It keeps reading the
    // user's real project.
    const reopened = await getCodevalancheWorkspace(workspace.id)
    assert.equal(reopened.rootDir, externalRoot)
    assert.equal(reopened.id, workspace.id)

    // RECOVERY EXERCISED THROUGH THE SHIPPED ENTRY POINT, not by calling the
    // migration helper by hand: opening the workspace is what finishes the job.
    await fs.access(path.join(sidecarCodevalancheRoot, "workspace.json"))
    assert.equal(
      await fs.readFile(path.join(sidecarCodevalancheRoot, "operation-history.json"), "utf8"),
      "[\"history-that-must-survive\"]\n",
    )

    // Nothing of the user's was touched at any point.
    assert.equal(
      await fs.readFile(path.join(externalRoot, "README.md"), "utf8"),
      "the user's actual work\n",
    )
    assert.equal(
      await fs.readFile(path.join(legacyCodevalancheRoot, "operation-history.json"), "utf8"),
      "[\"history-that-must-survive\"]\n",
    )
  } finally {
    if (workspaceId && sidecarRoot) {
      unregisterCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot })
    }
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
    await fs.rm(externalRoot, { recursive: true, force: true })
  }
})

test("the in-flight migration failpoint is inert outside NODE_ENV=test", async () => {
  const workspaceId = "cws_migration_failpoint_inert"
  const { tempRoot, externalRoot, sidecarRoot } = await buildNestedLegacyMetadataFixture({
    prefix: "codevalanche-workspaces-migration-failpoint-inert-",
    workspaceId,
  })
  try {
    // Same env that makes the migration fail above, in a production NODE_ENV.
    // A test hook that survives into a user's install is not a test hook.
    const failure = runLegacySidecarMigrationCapturingFailure({
      externalRoot,
      sidecarRoot,
      workspaceId,
      env: {
        NODE_ENV: "production",
        [WORKSPACE_DURABILITY_FAILPOINT_ENV]: "mid-legacy-metadata-copy-error",
      },
    })
    assert.equal(failure.outcome, "COMPLETED", `${failure.message}\n${failure.stderr}`)
    await fs.access(path.join(sidecarRoot, ".creator", "workspace.json"))
    await fs.access(path.join(sidecarRoot, ".creator", "sub", "nested.json"))
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("workspace reads reject a manifest whose id differs from the requested registry directory", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-manifest-id-mismatch-"))
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Manifest Identity",
      templateId: "general_code_project",
    })
    const manifestPath = path.join(workspace.rootDir, ".creator", "workspace.json")
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as Record<string, unknown>
    await fs.writeFile(
      manifestPath,
      `${JSON.stringify({ ...manifest, id: "cws_forged" }, null, 2)}\n`,
      "utf8",
    )
    await assert.rejects(
      () => getCodevalancheWorkspace(workspace.id),
      /manifest id does not match the requested workspace id/i,
    )
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("external workspace roots must be absolute before normalization", () => {
  assert.throws(
    () => normalizeCodevalancheWorkspaceExternalRootDir("relative/project"),
    /must be an absolute path/i,
  )
  assert.throws(
    () => normalizeCodevalancheWorkspaceExternalRootDir("."),
    /must be an absolute path/i,
  )
})

test("an adopted project root cannot be replaced by another physical directory after binding", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-root-identity-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const originalRoot = path.join(tempRoot, "external-original")
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(externalRoot)
    await fs.writeFile(path.join(externalRoot, "README.md"), "original project\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Pinned External Root",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    const sidecarRoot = path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspace.id)
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot })
    await fs.rename(externalRoot, originalRoot)
    await fs.mkdir(externalRoot)
    await fs.writeFile(path.join(externalRoot, "README.md"), "replacement project\n", "utf8")

    await assert.rejects(
      () => getCodevalancheWorkspace(workspace.id),
      /root identity changed/i,
    )
    await assert.rejects(
      () => readCodevalancheWorkspaceFile(workspace.id, "README.md"),
      /root identity changed/i,
    )
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "replacement project\n")
    assert.equal(await fs.readFile(path.join(originalRoot, "README.md"), "utf8"), "original project\n")
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("an adopted project root swapped to a junction is rejected before reading the replacement", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-root-junction-swap-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const originalRoot = path.join(tempRoot, "external-original")
  const replacementRoot = path.join(tempRoot, "replacement")
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(externalRoot)
    await fs.mkdir(replacementRoot)
    await fs.writeFile(path.join(externalRoot, "README.md"), "original project\n", "utf8")
    await fs.writeFile(path.join(replacementRoot, "README.md"), "replacement project\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Junction Swap External Root",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    await fs.rename(externalRoot, originalRoot)
    await fs.symlink(
      replacementRoot,
      externalRoot,
      process.platform === "win32" ? "junction" : "dir",
    )

    await assert.rejects(
      () => getCodevalancheWorkspace(workspace.id),
      /physical directory|symlink or junction|root identity changed/i,
    )
    assert.equal(await fs.readFile(path.join(replacementRoot, "README.md"), "utf8"), "replacement project\n")
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("external metadata sidecars reject a junction root and a root swapped after registration", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspace-sidecar-root-link-"))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  const outsideRoot = path.join(tempRoot, "outside")
  await fs.mkdir(externalRoot)
  await fs.mkdir(sidecarRoot)
  await fs.mkdir(outsideRoot)

  try {
    registerCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot })
    await fs.rm(sidecarRoot, { recursive: true })
    await fs.symlink(
      outsideRoot,
      sidecarRoot,
      process.platform === "win32" ? "junction" : "dir",
    )
    assert.throws(
      () => resolveCodevalancheWorkspaceInternalMetadataPath(externalRoot, "workspace.json"),
      /physical directory/i,
    )
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot })
    assert.throws(
      () => registerCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot }),
      /physical directory/i,
    )
    assert.deepEqual(await fs.readdir(outsideRoot), [])
  } finally {
    unregisterCodevalancheWorkspaceInternalMetadataSidecar({ workspaceRoot: externalRoot, sidecarRoot })
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("a registered sidecar rejects an ancestor junction swap before any outside write", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspace-sidecar-ancestor-swap-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const tenantRoot = path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID)
  const originalTenantRoot = path.join(storageRoot, `${CODEVALANCHE_LOCAL_TENANT_ID}-original`)
  const outsideTenantRoot = path.join(tempRoot, "outside-registry")
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    await fs.mkdir(externalRoot, { recursive: true })
    await fs.writeFile(path.join(externalRoot, "README.md"), "user project\n", "utf8")
    const workspace = await createCodevalancheWorkspace({
      name: "Sidecar Ancestor Swap",
      templateId: "general_code_project",
      rootDir: externalRoot,
    })
    const sidecarRelative = path.join(workspace.id, ".creator")
    await fs.mkdir(path.join(outsideTenantRoot, sidecarRelative), { recursive: true })
    await fs.rename(tenantRoot, originalTenantRoot)
    await fs.symlink(
      outsideTenantRoot,
      tenantRoot,
      process.platform === "win32" ? "junction" : "dir",
    )

    await assert.rejects(
      () => recordWorkspaceActivity({
        workspaceId: workspace.id,
        workspaceRoot: externalRoot,
        source: "workspace_create",
        actor: "system",
        summary: "must not escape",
        fileChanges: [],
      }),
      /root identity changed|traverses a symlink or junction/i,
    )
    assert.deepEqual(await fs.readdir(path.join(outsideTenantRoot, sidecarRelative)), [])
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    if (previousGitInit === undefined) delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    else process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = previousGitInit
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("external adoption rejects a linked registry tenant root before any outside sidecar write", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspace-sidecar-parent-link-"))
  const storageRoot = path.join(tempRoot, "storage")
  const externalRoot = path.join(tempRoot, "external")
  const outsideRoot = path.join(tempRoot, "outside")
  const previousWorkspaceRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot

  try {
    await fs.mkdir(storageRoot)
    await fs.mkdir(externalRoot)
    await fs.mkdir(outsideRoot)
    await fs.writeFile(path.join(externalRoot, "README.md"), "user project\n", "utf8")
    await fs.symlink(
      outsideRoot,
      path.join(storageRoot, CODEVALANCHE_LOCAL_TENANT_ID),
      process.platform === "win32" ? "junction" : "dir",
    )

    await assert.rejects(
      () => createCodevalancheWorkspace({
        name: "Linked Registry Parent",
        templateId: "general_code_project",
        rootDir: externalRoot,
      }),
      /registry parent must be a physical directory/i,
    )
    assert.deepEqual(await fs.readdir(outsideRoot), [])
    assert.equal(await fs.readFile(path.join(externalRoot, "README.md"), "utf8"), "user project\n")
  } finally {
    if (previousWorkspaceRoot === undefined) delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    else process.env.CODEVALANCHE_WORKSPACE_ROOT = previousWorkspaceRoot
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store does not double-append local tenant when storage root is tenant-scoped", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-tenant-root-"))
  const tenantScopedRoot = path.join(tempRoot, CODEVALANCHE_LOCAL_TENANT_ID)
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tenantScopedRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Tenant Scoped Root Project",
      templateId: "general_code_project",
    })

    assert.equal(path.dirname(workspace.rootDir), tenantScopedRoot)
    assert.equal(workspace.rootDir.includes(`${CODEVALANCHE_LOCAL_TENANT_ID}${path.sep}${CODEVALANCHE_LOCAL_TENANT_ID}`), false)

    const listed = await listCodevalancheWorkspaces()
    assert.ok(listed.some((summary) => summary.id === workspace.id && summary.name === "Tenant Scoped Root Project"))
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store lists legacy workspaces written under a nested local tenant root", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-nested-tenant-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  const workspaceId = "cws_00000000-0000-4000-8000-000000000001"
  const nestedRoot = path.join(tempRoot, CODEVALANCHE_LOCAL_TENANT_ID, CODEVALANCHE_LOCAL_TENANT_ID, workspaceId)

  try {
    await fs.mkdir(path.join(nestedRoot, ".creator"), { recursive: true })
    await fs.writeFile(path.join(nestedRoot, ".creator", "workspace.json"), `${JSON.stringify({
      id: workspaceId,
      tenantId: CODEVALANCHE_LOCAL_TENANT_ID,
      ownerId: CODEVALANCHE_LOCAL_USER_ID,
      name: "Nested Tenant Project",
      slug: "nested-tenant-project",
      templateId: "general_code_project",
      brief: null,
      fidelityMode: "close",
      intakeCreatedAt: "2026-07-04T00:00:00.000Z",
      createdAt: "2026-07-04T00:00:00.000Z",
      updatedAt: "2026-07-04T00:00:00.000Z",
      rootDir: nestedRoot,
      gitInitialized: false,
      latestCommitSha: null,
      projectContextId: null,
      primarySource: "src_prompt",
      selectedDemoReference: null,
      imageReference: null,
      figmaReference: null,
    }, null, 2)}\n`, "utf8")

    const listed = await listCodevalancheWorkspaces()
    const summary = listed.find((candidate) => candidate.id === workspaceId)
    assert.equal(summary?.name, "Nested Tenant Project")
    assert.equal(summary?.rootDir, nestedRoot)

    const workspace = await getCodevalancheWorkspace(workspaceId)
    const canonicalRoot = path.join(tempRoot, CODEVALANCHE_LOCAL_TENANT_ID, workspaceId)
    assert.equal(workspace.rootDir, canonicalRoot)
    await fs.access(path.join(canonicalRoot, ".creator", "workspace.json"))
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store renames and duplicates workspaces", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-copy-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Original Project",
      templateId: "general_code_project",
    })
    await writeCodevalancheWorkspaceFile({
      workspaceId: workspace.id,
      relativePath: "app/custom/page.tsx",
      content: "export default function CustomPage() { return <main>Copied</main> }\n",
    })
    await fs.mkdir(path.join(workspace.rootDir, "app", "custom", ".creator"), { recursive: true })
    await fs.writeFile(
      path.join(workspace.rootDir, "app", "custom", ".creator", "private-state.json"),
      "internal-duplicate-marker\n",
      "utf8",
    )
    await setCodevalancheWorkspaceProjectContextId({
      workspaceId: workspace.id,
      projectContextId: PROJECT_CONTEXT_ID,
    })

    const renamed = await renameCodevalancheWorkspace({
      workspaceId: workspace.id,
      name: "Renamed Project",
    })
    assert.equal(renamed.id, workspace.id)
    assert.equal(renamed.name, "Renamed Project")
    assert.equal(renamed.slug, "renamed-project")

    const duplicate = await duplicateCodevalancheWorkspace({
      workspaceId: workspace.id,
      name: "Duplicated Project",
    })
    assert.notEqual(duplicate.id, workspace.id)
    assert.equal(duplicate.name, "Duplicated Project")
    assert.equal(duplicate.slug, "duplicated-project")
    assert.equal(duplicate.tenantId, CODEVALANCHE_LOCAL_TENANT_ID)
    assert.equal(duplicate.ownerId, CODEVALANCHE_LOCAL_USER_ID)
    assert.equal(duplicate.gitInitialized, false)
    assert.equal(duplicate.projectContextId, null)

    const duplicatedCustomPage = await readCodevalancheWorkspaceFile(duplicate.id, "app/custom/page.tsx")
    assert.match(duplicatedCustomPage, /Copied/)
    await assert.rejects(
      () => fs.stat(path.join(duplicate.rootDir, "app", "custom", ".creator", "private-state.json")),
      /ENOENT|not found|no such file/i,
    )
    assert.equal((await getCodevalancheWorkspace(workspace.id)).projectContextId, PROJECT_CONTEXT_ID)
    assert.equal((await getCodevalancheWorkspace(duplicate.id)).projectContextId, null)

    const listed = await listCodevalancheWorkspaces()
    assert.ok(listed.some((summary) => summary.id === workspace.id && summary.name === "Renamed Project"))
    assert.ok(listed.some((summary) => summary.id === duplicate.id && summary.name === "Duplicated Project"))
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store preserves binary bytes when duplicating workspaces", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-binary-copy-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Binary Original",
      templateId: "general_code_project",
    })
    const binaryAsset = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0xff, 0x80, 0xc3, 0x28, 0xfe, 0x7f, 0x01,
    ])
    const sourceAssetPath = path.join(workspace.rootDir, "public", "logo.png")
    await fs.mkdir(path.dirname(sourceAssetPath), { recursive: true })
    await fs.writeFile(sourceAssetPath, binaryAsset)

    const duplicate = await duplicateCodevalancheWorkspace({
      workspaceId: workspace.id,
      name: "Binary Duplicate",
    })

    assert.deepEqual(
      await fs.readFile(path.join(duplicate.rootDir, "public", "logo.png")),
      binaryAsset,
    )
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store persists prompt brief and fidelity for ProjectIntake", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-intake-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Template Intake MVP",
      templateId: "general_code_project",
      brief: "Build a mobile onboarding flow with one task per screen and a bottom CTA.",
      fidelityMode: "exact",
    })

    assert.equal(workspace.brief, "Build a mobile onboarding flow with one task per screen and a bottom CTA.")
    assert.equal(workspace.fidelityMode, "exact")

    const persisted = await getCodevalancheWorkspace(workspace.id)
    assert.equal(persisted.fidelityMode, "exact")

    const intakeDoc = await readCodevalancheWorkspaceFile(workspace.id, "docs/codevalanche-intake.md")
    assert.match(intakeDoc, /Build a mobile onboarding flow/)
    assert.match(intakeDoc, /Template: `general_code_project`/)
    assert.match(intakeDoc, /Fidelity mode: `exact`/)
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store rejects path traversal and keeps file writes inside the workspace root", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Workspace Safety",
      templateId: "general_code_project",
    })

    await assert.rejects(
      () => writeCodevalancheWorkspaceFile({
        workspaceId: workspace.id,
        relativePath: "../escape.txt",
        content: "nope",
      }),
      /Unsafe workspace path|escapes root|outside the agent writable surface/,
    )

    for (const internalPath of [
      ".creator/agent-overwrite.json",
      "nested/.creator/state.json",
      ".codex-run/external-agent/leases.jsonl",
      ".git/config",
    ]) {
      await assert.rejects(
        () => writeCodevalancheWorkspaceFile({
          workspaceId: workspace.id,
          relativePath: internalPath,
          content: "must-not-write\n",
        }),
        /protected from agent access|cannot be mutated as project files/i,
      )
    }

    const updated = await writeCodevalancheWorkspaceFile({
      workspaceId: workspace.id,
      relativePath: "app/routes/review/page.tsx",
      content: "export default function ReviewPage() { return null }\n",
    })

    assert.equal(updated.workspace.id, workspace.id)

    const content = await readCodevalancheWorkspaceFile(workspace.id, "app/routes/review/page.tsx")
    assert.match(content, /ReviewPage/)
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("internal metadata paths stay under .creator and reject traversal or linked roots", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-internal-metadata-path-"))
  const workspaceRoot = path.join(tempRoot, "workspace")
  const linkedWorkspaceRoot = path.join(tempRoot, "linked-workspace")
  const outsideRoot = path.join(tempRoot, "outside")
  await fs.mkdir(workspaceRoot, { recursive: true })
  await fs.mkdir(linkedWorkspaceRoot, { recursive: true })
  await fs.mkdir(outsideRoot, { recursive: true })

  try {
    const expectedSnapshotPath = path.join(workspaceRoot, ".creator", "snapshots", "index.json")
    assert.equal(
      resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, "snapshots", "index.json"),
      expectedSnapshotPath,
    )
    assert.equal(
      resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, ".creator/snapshots/index.json"),
      expectedSnapshotPath,
    )
    const snapshotsDir = await ensureCodevalancheWorkspaceInternalMetadataDirectory(workspaceRoot, "snapshots")
    assert.equal(snapshotsDir, path.join(workspaceRoot, ".creator", "snapshots"))
    assert.equal((await fs.stat(snapshotsDir)).isDirectory(), true)

    for (const unsafePath of ["../escape.json", ".creator/../escape.json", "snapshots/../../escape.json"]) {
      assert.throws(
        () => resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, unsafePath),
      /outside the agent writable surface|Unsafe workspace path|escapes root/,
      )
    }

    await fs.symlink(
      outsideRoot,
      path.join(linkedWorkspaceRoot, ".creator"),
      process.platform === "win32" ? "junction" : "dir",
    )
    assert.throws(
      () => resolveCodevalancheWorkspaceInternalMetadataPath(linkedWorkspaceRoot, "workspace.json"),
      /symlink or junction traversal/i,
    )
    await assert.rejects(
      () => ensureCodevalancheWorkspaceInternalMetadataDirectory(linkedWorkspaceRoot, "snapshots"),
      /symlink or junction traversal/i,
    )
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store rejects reads and writes through every symlink or junction", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-link-containment-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = path.join(tempRoot, "workspaces")
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Workspace Link Containment",
      templateId: "general_code_project",
    })
    const outsideRoot = path.join(tempRoot, "outside")
    await fs.mkdir(outsideRoot, { recursive: true })
    await fs.writeFile(path.join(outsideRoot, "host-secret.txt"), "outside-host-secret\n", "utf8")
    await fs.symlink(
      outsideRoot,
      path.join(workspace.rootDir, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    )
    const secretsRoot = path.join(workspace.rootDir, "secrets")
    const envRoot = path.join(workspace.rootDir, "private-env")
    await fs.mkdir(secretsRoot, { recursive: true })
    await fs.mkdir(envRoot, { recursive: true })
    await fs.writeFile(path.join(secretsRoot, "token.txt"), "inside-secret\n", "utf8")
    await fs.writeFile(path.join(envRoot, ".env"), "TOKEN=inside-env\n", "utf8")
    await fs.symlink(
      secretsRoot,
      path.join(workspace.rootDir, "public-data"),
      process.platform === "win32" ? "junction" : "dir",
    )
    await fs.symlink(
      envRoot,
      path.join(workspace.rootDir, "public-env"),
      process.platform === "win32" ? "junction" : "dir",
    )

    for (const protectedPath of [
      "linked/host-secret.txt",
      "public-data/token.txt",
      "public-env/.env",
    ]) {
      const expectedDenial = protectedPath.endsWith("/.env")
        ? /protected from agent access|symlink or junction traversal/i
        : /symlink or junction traversal/i
      await assert.rejects(
        () => readCodevalancheWorkspaceFile(workspace.id, protectedPath),
        expectedDenial,
      )
      await assert.rejects(
        () => writeCodevalancheWorkspaceFile({
          workspaceId: workspace.id,
          relativePath: protectedPath,
          content: "must-not-write\n",
        }),
        expectedDenial,
      )
    }
    assert.equal(await fs.readFile(path.join(outsideRoot, "host-secret.txt"), "utf8"), "outside-host-secret\n")
    assert.equal(await fs.readFile(path.join(secretsRoot, "token.txt"), "utf8"), "inside-secret\n")
    assert.equal(await fs.readFile(path.join(envRoot, ".env"), "utf8"), "TOKEN=inside-env\n")
    await assert.rejects(() => fs.stat(path.join(outsideRoot, "created-outside.txt")), /ENOENT/)
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store scopes manifests and reads by tenant context", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-tenant-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  const tenantA: CodevalancheWorkspaceTenantContext = {
    tenantId: "bank-a",
    userId: "alice",
    roles: ["owner"],
  }
  const tenantB: CodevalancheWorkspaceTenantContext = {
    tenantId: "bank-b",
    userId: "bob",
    roles: ["owner"],
  }

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Tenant Scoped Workspace",
      templateId: "general_code_project",
      tenantContext: tenantA,
    })

    assert.equal(workspace.tenantId, "bank-a")
    assert.equal(workspace.ownerId, "alice")
    assert.match(workspace.rootDir.replace(/\\/g, "/"), /\/bank-a\/cws_/)

    const sameTenant = await getCodevalancheWorkspace(workspace.id, { tenantContext: tenantA })
    assert.equal(sameTenant.id, workspace.id)

    // fd87aed1e: a manifest missing from tenant B's own storage now surfaces as a
    // plain 404 instead of the raw ENOENT it used to leak. Tenant B still cannot
    // read tenant A's workspace, and the refusal names no path.
    await assert.rejects(
      () => getCodevalancheWorkspace(workspace.id, { tenantContext: tenantB }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /^Workspace not found(?: for current tenant)?\.$/)
        assert.equal((error as { status?: unknown }).status, 404)
        return true
      },
    )

    const tenantAWorkspaces = await listCodevalancheWorkspaces({ tenantContext: tenantA })
    const tenantBWorkspaces = await listCodevalancheWorkspaces({ tenantContext: tenantB })

    assert.ok(tenantAWorkspaces.some((summary) => summary.id === workspace.id))
    assert.ok(tenantAWorkspaces.every((summary) => summary.tenantId === "bank-a"))
    assert.ok(!tenantBWorkspaces.some((summary) => summary.id === workspace.id))
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("codevalanche workspace store migrates legacy local manifests into the local-dev tenant scope", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-legacy-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const legacyWorkspaceId = "cws_legacy_local"
  const legacyRoot = path.join(tempRoot, legacyWorkspaceId)

  try {
    await fs.mkdir(path.join(legacyRoot, ".creator"), { recursive: true })
    await fs.writeFile(path.join(legacyRoot, "README.md"), "legacy workspace\n", "utf8")
    await fs.writeFile(
      path.join(legacyRoot, ".creator", "workspace.json"),
      `${JSON.stringify({
        id: legacyWorkspaceId,
        name: "Legacy Local Workspace",
        slug: "legacy-local-workspace",
        templateId: "general_code_project",
        brief: null,
        intakeCreatedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        rootDir: legacyRoot,
        gitInitialized: false,
        latestCommitSha: null,
      }, null, 2)}\n`,
      "utf8",
    )

    const migrated = await getCodevalancheWorkspace(legacyWorkspaceId)
    assert.equal(migrated.tenantId, CODEVALANCHE_LOCAL_TENANT_ID)
    assert.equal(migrated.ownerId, CODEVALANCHE_LOCAL_USER_ID)
    assert.equal(migrated.rootDir, path.join(tempRoot, CODEVALANCHE_LOCAL_TENANT_ID, legacyWorkspaceId))
    await assert.rejects(() => fs.stat(legacyRoot), /ENOENT/)

    const readme = await readCodevalancheWorkspaceFile(legacyWorkspaceId, "README.md")
    assert.match(readme, /legacy workspace/)
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy workspace root migration preflight refuses before renaming when the destination already exists", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-legacy-root-preflight-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const legacyWorkspaceId = "cws_legacy_conflict"
  const legacyRoot = path.join(tempRoot, legacyWorkspaceId)
  const tenantRoot = path.join(tempRoot, CODEVALANCHE_LOCAL_TENANT_ID, legacyWorkspaceId)

  try {
    await fs.mkdir(path.join(legacyRoot, ".creator"), { recursive: true })
    await fs.writeFile(path.join(legacyRoot, "README.md"), "legacy workspace\n", "utf8")
    await fs.writeFile(
      path.join(legacyRoot, ".creator", "workspace.json"),
      `${JSON.stringify({
        id: legacyWorkspaceId,
        name: "Legacy Conflict Workspace",
        slug: "legacy-conflict-workspace",
        templateId: "general_code_project",
        brief: null,
        intakeCreatedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        rootDir: legacyRoot,
        gitInitialized: false,
        latestCommitSha: null,
      }, null, 2)}\n`,
      "utf8",
    )

    // Something else is already sitting at the migration destination.
    await fs.mkdir(tenantRoot, { recursive: true })
    await fs.writeFile(path.join(tenantRoot, "interloper.txt"), "already here\n", "utf8")
    const destinationBefore = (await fs.readdir(tenantRoot, { recursive: true })).sort()

    await assert.rejects(
      () => getCodevalancheWorkspace(legacyWorkspaceId),
      /preflight refused.*destination already exists/i,
    )

    // Recovery property for a single atomic rename: a refusal leaves the
    // legacy root completely untouched and the pre-existing destination
    // unclobbered — there is no half-migrated state to repair.
    assert.equal(await fs.readFile(path.join(legacyRoot, "README.md"), "utf8"), "legacy workspace\n")
    await fs.access(path.join(legacyRoot, ".creator", "workspace.json"))
    assert.equal(await fs.readFile(path.join(tenantRoot, "interloper.txt"), "utf8"), "already here\n")
    // "The source is intact and the interloper is unclobbered" is satisfied by
    // a copy-then-check reordering that has already written the payload into
    // the destination. The destination must also have GAINED nothing.
    assert.deepEqual(
      (await fs.readdir(tenantRoot, { recursive: true })).sort(),
      destinationBefore,
      "a refusal must not add anything to the destination directory",
    )
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test(
  "win32 raises EPERM, not EEXIST, for the legacy-root rename the preflight must deny first",
  // Runs on the shipping platform. The errno below is a win32 fact; POSIX
  // reports something else entirely, so asserting it there would be asserting
  // a different operating system's behaviour, not skipping coverage.
  { skip: process.platform === "win32" ? false : "win32-only platform errno" },
  async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-legacy-root-errno-"))
    process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
    process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
    const legacyWorkspaceId = "cws_legacy_errno"
    const legacyRoot = path.join(tempRoot, legacyWorkspaceId)
    const tenantRoot = path.join(tempRoot, CODEVALANCHE_LOCAL_TENANT_ID, legacyWorkspaceId)

    try {
      // 1. What the shipping platform ACTUALLY raises when a directory is
      //    renamed onto an existing directory. The pre-preflight code caught
      //    only EEXIST and then continued, so on win32 the guard never fired
      //    at all - the defect this whole preflight exists to close.
      const probeSource = path.join(tempRoot, "errno-source")
      await fs.mkdir(probeSource, { recursive: true })
      const observed: Array<string | null> = []
      for (const [name, populate] of [["errno-empty", false], ["errno-full", true]] as const) {
        const destination = path.join(tempRoot, name)
        await fs.mkdir(destination, { recursive: true })
        if (populate) await fs.writeFile(path.join(destination, "occupant.txt"), "x\n", "utf8")
        try {
          await fs.rename(probeSource, destination)
          observed.push(null)
        } catch (error) {
          observed.push((error as NodeJS.ErrnoException).code ?? null)
        }
        await fs.rm(destination, { recursive: true, force: true })
      }
      assert.deepEqual(
        observed.filter((code) => code === "EEXIST"),
        [],
        `an EEXIST-only guard would never fire on win32; observed ${JSON.stringify(observed)}`,
      )
      assert.deepEqual(observed, ["EPERM", "EPERM"], "measured on win32: empty and non-empty alike")
      await fs.rm(probeSource, { recursive: true, force: true })

      // 2. Therefore the denial has to happen BEFORE the rename is attempted,
      //    on this platform, through the real store entry point.
      await fs.mkdir(path.join(legacyRoot, ".creator"), { recursive: true })
      await fs.writeFile(path.join(legacyRoot, "README.md"), "legacy workspace\n", "utf8")
      await fs.writeFile(
        path.join(legacyRoot, ".creator", "workspace.json"),
        `${JSON.stringify(buildValidLegacyWorkspaceManifest(legacyWorkspaceId, legacyRoot), null, 2)}\n`,
        "utf8",
      )
      await fs.mkdir(tenantRoot, { recursive: true })
      await fs.writeFile(path.join(tenantRoot, "occupant.txt"), "already here\n", "utf8")
      const destinationBefore = (await fs.readdir(tenantRoot, { recursive: true })).sort()

      await assert.rejects(
        () => getCodevalancheWorkspace(legacyWorkspaceId),
        /preflight refused.*destination already exists/i,
      )
      assert.equal(await fs.readFile(path.join(tenantRoot, "occupant.txt"), "utf8"), "already here\n")
      assert.equal(await fs.readFile(path.join(legacyRoot, "README.md"), "utf8"), "legacy workspace\n")
      // Denied BEFORE the rename, not merely defeated by it: on win32 the
      // rename fails EPERM anyway, so an unmoved source proves nothing on its
      // own. What proves the ordering is that the destination gained nothing.
      assert.deepEqual(
        (await fs.readdir(tenantRoot, { recursive: true })).sort(),
        destinationBefore,
        "a refusal must not add anything to the destination directory",
      )
    } finally {
      delete process.env.CODEVALANCHE_WORKSPACE_ROOT
      delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
      await fs.rm(tempRoot, { recursive: true, force: true })
    }
  },
)

test("legacy workspace root migration preflight bounds its probe walk to Codevalanche's storage root", async () => {
  // The legacy-root preflight writes a probe file into whatever its ancestor
  // walk lands on, so the bound it passes IS the blast radius of that write.
  // Round 2 widened that bound from Codevalanche's storage root to the whole volume
  // root and every suite stayed green, because through the public path the
  // walk never has to climb. Point the destination outside the storage root
  // and the bound has to decide: a narrow bound refuses, a volume-wide bound
  // walks out of Codevalanche's storage entirely and probes there.
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-legacy-root-containment-"))
  const storageRoot = path.join(tempRoot, "storage")
  process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const legacyWorkspaceId = "cws_legacy_containment"
  const legacyRoot = path.join(storageRoot, legacyWorkspaceId)
  // Outside Codevalanche's storage root, but on the same volume and under an
  // existing ancestor, so nothing except the bound can stop the walk.
  const outsideRoot = path.join(tempRoot, "outside")
  const outsideTenantRoot = path.join(outsideRoot, legacyWorkspaceId)

  try {
    await fs.mkdir(path.join(legacyRoot, ".creator"), { recursive: true })
    await fs.writeFile(path.join(legacyRoot, "README.md"), "legacy workspace\n", "utf8")
    await fs.writeFile(
      path.join(legacyRoot, ".creator", "workspace.json"),
      `${JSON.stringify(buildValidLegacyWorkspaceManifest(legacyWorkspaceId, legacyRoot), null, 2)}\n`,
      "utf8",
    )
    assert.equal(getWorkspaceStorageRoot(), path.resolve(storageRoot))

    await assert.rejects(
      () => assertCodevalancheWorkspaceLegacyRootMigrationPreflight({
        legacyRoot,
        tenantRoot: outsideTenantRoot,
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(
          error.message,
          /Legacy workspace root migration preflight refused.*is outside the containment root/i,
        )
        // The bound is asserted by VALUE, read from the storage-path module in
        // this test, not by matching the argument's spelling in the source.
        assert.ok(
          error.message.includes(path.resolve(storageRoot)),
          `the refusal must name Codevalanche's storage root as the bound; got: ${error.message}`,
        )
        return true
      },
    )

    // Refused before anything was created on the way out, and the legacy root
    // is untouched: there is nothing to recover from.
    await assert.rejects(fs.access(outsideRoot), /ENOENT/)
    assert.deepEqual(
      (await fs.readdir(tempRoot)).sort(),
      ["storage"],
      "no probe file and no directory may appear outside Codevalanche's storage root",
    )
    assert.equal(await fs.readFile(path.join(legacyRoot, "README.md"), "utf8"), "legacy workspace\n")
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy workspace root migration preflight refuses before renaming when the legacy manifest id does not match the directory", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspaces-legacy-root-id-mismatch-"))
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const legacyWorkspaceId = "cws_legacy_id_mismatch"
  const legacyRoot = path.join(tempRoot, legacyWorkspaceId)
  const tenantRoot = path.join(tempRoot, CODEVALANCHE_LOCAL_TENANT_ID, legacyWorkspaceId)

  try {
    await fs.mkdir(path.join(legacyRoot, ".creator"), { recursive: true })
    await fs.writeFile(path.join(legacyRoot, "README.md"), "legacy workspace\n", "utf8")
    // The manifest's id does not match the directory it lives in.
    await fs.writeFile(
      path.join(legacyRoot, ".creator", "workspace.json"),
      `${JSON.stringify({
        id: "cws_someone_elses_workspace",
        name: "Legacy Id Mismatch Workspace",
        slug: "legacy-id-mismatch-workspace",
        templateId: "general_code_project",
        brief: null,
        intakeCreatedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        rootDir: legacyRoot,
        gitInitialized: false,
        latestCommitSha: null,
      }, null, 2)}\n`,
      "utf8",
    )

    await assert.rejects(
      () => getCodevalancheWorkspace(legacyWorkspaceId),
      /preflight refused.*does not match the requested workspace id/i,
    )

    // Denied before the rename: the legacy root is untouched and nothing
    // landed at the destination.
    assert.equal(await fs.readFile(path.join(legacyRoot, "README.md"), "utf8"), "legacy workspace\n")
    await assert.rejects(fs.access(tenantRoot), /ENOENT/)
  } finally {
    delete process.env.CODEVALANCHE_WORKSPACE_ROOT
    delete process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

function buildValidLegacyWorkspaceManifest(workspaceId: string, externalRoot: string) {
  return {
    id: workspaceId,
    tenantId: CODEVALANCHE_LOCAL_TENANT_ID,
    ownerId: CODEVALANCHE_LOCAL_USER_ID,
    name: "Legacy Migration Fixture",
    slug: "legacy-migration-fixture",
    templateId: "general_code_project",
    brief: null,
    fidelityMode: "close",
    intakeCreatedAt: "2026-07-04T00:00:00.000Z",
    createdAt: "2026-07-04T00:00:00.000Z",
    updatedAt: "2026-07-04T00:00:00.000Z",
    rootDir: externalRoot,
    gitInitialized: false,
    gitManagement: "codevalanche",
    latestCommitSha: null,
    projectContextId: null,
    primarySource: "src_prompt",
    selectedDemoReference: null,
    imageReference: null,
    figmaReference: null,
  }
}

/**
 * A legacy metadata fixture whose copy plan deliberately spans several
 * filesystem blocks, plus the byte total the production preflight will compute
 * for it — read back off the real filesystem with the same `size` field the
 * copy-plan builder uses, never hardcoded.
 */
async function buildLegacySidecarCapacityFixture(prefix: string, workspaceId: string) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const externalRoot = path.join(tempRoot, "external")
  const sidecarRoot = path.join(tempRoot, "sidecar")
  await fs.mkdir(path.join(externalRoot, ".creator"), { recursive: true })
  await fs.mkdir(sidecarRoot, { recursive: true })
  await fs.writeFile(
    path.join(externalRoot, ".creator", "workspace.json"),
    `${JSON.stringify(buildValidLegacyWorkspaceManifest(workspaceId, externalRoot))}\n`,
    "utf8",
  )
  await fs.writeFile(
    path.join(externalRoot, ".creator", "activity.json"),
    `${JSON.stringify(Array.from({ length: 400 }, (_, index) => `legacy-activity-entry-${index}`))}\n`,
    "utf8",
  )
  const sizes = await Promise.all(
    ["workspace.json", "activity.json"].map(async (name) =>
      (await fs.stat(path.join(externalRoot, ".creator", name), { bigint: true })).size),
  )
  return {
    tempRoot,
    externalRoot,
    sidecarRoot,
    requiredBytes: sizes.reduce((total, size) => total + size, BigInt(0)),
  }
}

function runLegacySidecarMigration(input: {
  externalRoot: string
  sidecarRoot: string
  workspaceId: string
  env: NodeJS.ProcessEnv
}) {
  const script = `
const sidecar = await import(${JSON.stringify(SIDECAR_MODULE_URL)});
await sidecar.migrateLegacyExternalWorkspaceMetadataToSidecar({
  externalWorkspaceRoot: process.env.MIGRATION_EXTERNAL_ROOT,
  sidecarRoot: process.env.MIGRATION_SIDECAR_ROOT,
  expectedWorkspaceId: process.env.MIGRATION_WORKSPACE_ID,
});
`
  return spawnSync(process.execPath, [
    "--experimental-strip-types",
    "--experimental-specifier-resolution=node",
    "--input-type=module",
    "-e",
    script,
  ], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      MIGRATION_EXTERNAL_ROOT: input.externalRoot,
      MIGRATION_SIDECAR_ROOT: input.sidecarRoot,
      MIGRATION_WORKSPACE_ID: input.workspaceId,
      ...input.env,
    },
  })
}

/**
 * Runs the migration in a child process and reports the failure as data instead
 * of as a stack trace, so the assertions can read the user-facing text.
 */
function runLegacySidecarMigrationCapturingFailure(input: {
  externalRoot: string
  sidecarRoot: string
  workspaceId: string
  env: NodeJS.ProcessEnv
}) {
  const script = `
const sidecar = await import(${JSON.stringify(SIDECAR_MODULE_URL)});
let result = { outcome: "COMPLETED", message: "" };
try {
  await sidecar.migrateLegacyExternalWorkspaceMetadataToSidecar({
    externalWorkspaceRoot: process.env.MIGRATION_EXTERNAL_ROOT,
    sidecarRoot: process.env.MIGRATION_SIDECAR_ROOT,
    expectedWorkspaceId: process.env.MIGRATION_WORKSPACE_ID,
  });
} catch (error) {
  result = { outcome: "THREW", message: error instanceof Error ? error.message : String(error) };
}
process.stdout.write("MIGRATION_RESULT:" + JSON.stringify(result));
`
  const child = spawnSync(process.execPath, [
    "--experimental-strip-types",
    "--experimental-specifier-resolution=node",
    "--input-type=module",
    "-e",
    script,
  ], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      MIGRATION_EXTERNAL_ROOT: input.externalRoot,
      MIGRATION_SIDECAR_ROOT: input.sidecarRoot,
      MIGRATION_WORKSPACE_ID: input.workspaceId,
      ...input.env,
    },
  })
  const marker = child.stdout?.indexOf("MIGRATION_RESULT:") ?? -1
  assert.notEqual(marker, -1, `child produced no result: ${child.stdout}\n${child.stderr}`)
  const parsed = JSON.parse(child.stdout.slice(marker + "MIGRATION_RESULT:".length)) as {
    outcome: string
    message: string
  }
  return { ...parsed, stdout: child.stdout, stderr: child.stderr }
}

/**
 * Holds a real win32 mandatory lock (FileShare.None) on `filePath` from a real
 * second process for the duration of `run`.
 *
 * A lock taken inside this process would prove nothing: node opens files with
 * FILE_SHARE_READ|WRITE|DELETE, so its own handles never exclude anything. The
 * lock has to come from a process that asked for exclusivity, which is exactly
 * what an editor, a sync client or an antivirus scanner does.
 */
async function withWin32ExclusiveFileLock(
  scratchDirectory: string,
  filePath: string,
  run: () => Promise<void>,
) {
  const scriptPath = path.join(scratchDirectory, "hold-exclusive-lock.ps1")
  await fs.writeFile(
    scriptPath,
    [
      "param([string]$Path)",
      "$stream = [System.IO.File]::Open($Path, 'Open', 'Read', 'None')",
      "Write-Output 'LOCK-HELD'",
      // Blocks until the parent closes stdin, which is the release signal.
      "[void][Console]::In.ReadLine()",
      "$stream.Close()",
    ].join("\n"),
    "utf8",
  )

  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, filePath],
    { stdio: ["pipe", "pipe", "pipe"] },
  )
  try {
    await new Promise<void>((resolve, reject) => {
      let seen = ""
      const onData = (chunk: Buffer) => {
        seen += chunk.toString("utf8")
        if (seen.includes("LOCK-HELD")) {
          child.stdout.off("data", onData)
          resolve()
        }
      }
      child.stdout.on("data", onData)
      child.once("error", reject)
      child.once("exit", (code) => reject(new Error(`lock holder exited early with ${code}: ${seen}`)))
    })
    await run()
  } finally {
    child.stdin.end("\n")
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve())
      setTimeout(() => {
        child.kill()
        resolve()
      }, 5_000).unref()
    })
  }
}

function runLegacySidecarMigrationCrash(input: {
  externalRoot: string
  sidecarRoot: string
  workspaceId: string
}) {
  return runLegacySidecarMigration({
    ...input,
    env: {
      NODE_ENV: "test",
      CODEVALANCHE_WORKSPACE_DURABILITY_FAILPOINT: "mid-legacy-metadata-copy",
    },
  })
}
