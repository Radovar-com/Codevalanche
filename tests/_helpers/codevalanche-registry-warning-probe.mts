import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { captureCodevalancheWorkspaceRootIdentity } from "../../lib/codevalanche/workspace/workspaceRootIdentity.ts"

const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-registry-warning-"))
const storageRoot = path.join(sandbox, "registry")
const externalRoot = path.join(sandbox, "project")
const workspaceId = "cws_warning_probe"
const sidecarRoot = path.join(storageRoot, "local-dev", workspaceId)
process.env.CODEVALANCHE_WORKSPACE_ROOT = storageRoot
try {
  await fs.mkdir(path.join(sidecarRoot, ".creator"), { recursive: true })
  await fs.mkdir(externalRoot)
  const rootIdentity = captureCodevalancheWorkspaceRootIdentity(externalRoot)
  await fs.writeFile(path.join(sidecarRoot, ".creator", "workspace-root.json"), `${JSON.stringify({
    schemaVersion: 2,
    rootDir: externalRoot,
    rootIdentity,
  })}\n`, "utf8")
  await fs.rm(externalRoot, { recursive: true })
  const { listCodevalancheWorkspaces } = await import("../../lib/codevalanche/workspace/workspaceStore.ts")
  const tenantContext = { tenantId: "local-dev", userId: "local-user", roles: ["owner"] }
  await listCodevalancheWorkspaces({ tenantContext })
  await listCodevalancheWorkspaces({ tenantContext })
} finally {
  await fs.rm(sandbox, { recursive: true, force: true })
}
