// FIRST, and it must stay first: these cases drive the real workspace path, which
// resolves a tenant through the identity adapter. `node --test` sets no NODE_ENV,
// and an unset NODE_ENV is no longer a fence (PLB-2), so without this the adapter
// refuses with "tenant context is missing outside the request boundary".
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  createCodevalancheWorkspace,
  getCodevalancheWorkspace,
  setCodevalancheWorkspaceProjectContextId,
} from "../../lib/codevalanche/workspace/workspaceStore.ts"
import type { CodevalancheWorkspaceTenantContext } from "../../lib/codevalanche/workspace/workspaceTenantContext.ts"

const tenantContext: CodevalancheWorkspaceTenantContext = {
  tenantId: "bank-a",
  userId: "alice",
  roles: ["tenant_admin"],
}

test("manifest write is durable", async () => {
  await withWorkspaceFixture(async ({ manifestPath, workspaceId }) => {
    await setCodevalancheWorkspaceProjectContextId({
      workspaceId,
      projectContextId: "project-a",
      tenantContext,
    })

    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
      projectContextId: string | null
    }
    assert.equal(manifest.projectContextId, "project-a")
  })
})

test("manifest write is idempotent for unchanged updates", async () => {
  await withWorkspaceFixture(async ({ manifestPath, workspaceId }) => {
    await setCodevalancheWorkspaceProjectContextId({
      workspaceId,
      projectContextId: "project-a",
      tenantContext,
    })
    const first = await fs.readFile(manifestPath, "utf8")

    await setCodevalancheWorkspaceProjectContextId({
      workspaceId,
      projectContextId: "project-a",
      tenantContext,
    })

    assert.equal(await fs.readFile(manifestPath, "utf8"), first)
  })
})

test("concurrent readers only observe complete manifest JSON", async () => {
  await withWorkspaceFixture(async ({ manifestPath, workspaceId }) => {
    const allowedProjectIds = new Set<string | null>([null])
    const writer = async () => {
      for (let index = 0; index < 30; index += 1) {
        const projectContextId = `project-${index}-${"x".repeat(50_000)}`
        allowedProjectIds.add(projectContextId)
        await setCodevalancheWorkspaceProjectContextId({
          workspaceId,
          projectContextId,
          tenantContext,
        })
        await tick()
      }
    }

    const reader = async () => {
      for (let index = 0; index < 200; index += 1) {
        const source = await fs.readFile(manifestPath, "utf8")
        const manifest = JSON.parse(source) as {
          id: string
          projectContextId: string | null
        }
        assert.equal(manifest.id, workspaceId)
        assert.equal(allowedProjectIds.has(manifest.projectContextId), true)
        await tick()
      }
    }

    await Promise.all([writer(), reader()])
  })
})

test("manifest tmp file is cleaned after successful rename", async () => {
  await withWorkspaceFixture(async ({ codevalancheDir, workspaceId }) => {
    await setCodevalancheWorkspaceProjectContextId({
      workspaceId,
      projectContextId: "project-a",
      tenantContext,
    })

    const entries = await fs.readdir(codevalancheDir)
    assert.deepEqual(entries.filter((entry) => /^workspace\.json\.tmp\./.test(entry)), [])
  })
})

test("manifest write does not modify other workspace files", async () => {
  await withWorkspaceFixture(async ({ workspaceRoot, workspaceId }) => {
    const sourcePath = path.join(workspaceRoot, "README.md")
    const beforeContent = await fs.readFile(sourcePath, "utf8")
    const beforeStat = await fs.stat(sourcePath)

    await setCodevalancheWorkspaceProjectContextId({
      workspaceId,
      projectContextId: "project-a",
      tenantContext,
    })

    assert.equal(await fs.readFile(sourcePath, "utf8"), beforeContent)
    assert.equal((await fs.stat(sourcePath)).mtimeMs, beforeStat.mtimeMs)
  })
})

test("workspace brief above the former 5K boundary persists and reloads exactly", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspace-long-brief-"))
  const previousRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"
  const brief = `Long semantic workspace brief\n${"preserve-this-requirement-exactly\n".repeat(300)}`

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Long Brief Workspace",
      templateId: "general_code_project",
      tenantContext,
      brief,
    })
    assert.equal(workspace.brief, brief)

    const manifestPath = path.join(workspace.rootDir, ".creator", "workspace.json")
    const persisted = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { brief: string }
    assert.equal(persisted.brief, brief)
    assert.equal((await getCodevalancheWorkspace(workspace.id, { tenantContext })).brief, brief)
  } finally {
    restoreEnv("CODEVALANCHE_WORKSPACE_ROOT", previousRoot)
    restoreEnv("CODEVALANCHE_WORKSPACE_GIT_INIT", previousGitInit)
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

async function withWorkspaceFixture(
  run: (fixture: {
    codevalancheDir: string
    manifestPath: string
    workspaceId: string
    workspaceRoot: string
  }) => Promise<void>,
) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-workspace-manifest-atomic-"))
  const previousRoot = process.env.CODEVALANCHE_WORKSPACE_ROOT
  const previousGitInit = process.env.CODEVALANCHE_WORKSPACE_GIT_INIT
  process.env.CODEVALANCHE_WORKSPACE_ROOT = tempRoot
  process.env.CODEVALANCHE_WORKSPACE_GIT_INIT = "0"

  try {
    const workspace = await createCodevalancheWorkspace({
      name: "Manifest Atomic Write",
      templateId: "general_code_project",
      tenantContext,
    })
    const codevalancheDir = path.join(workspace.rootDir, ".creator")
    await run({
      codevalancheDir,
      manifestPath: path.join(codevalancheDir, "workspace.json"),
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    })
  } finally {
    restoreEnv("CODEVALANCHE_WORKSPACE_ROOT", previousRoot)
    restoreEnv("CODEVALANCHE_WORKSPACE_GIT_INIT", previousGitInit)
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
}

function tick() {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
}

function restoreEnv(key: string, previousValue: string | undefined) {
  if (previousValue === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = previousValue
  }
}
