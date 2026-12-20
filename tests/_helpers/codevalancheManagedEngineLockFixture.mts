import { mkdir, rename, stat, writeFile } from "node:fs/promises"

import { CODEVALANCHE_MANAGED_ENGINE_NAME } from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts"
import { resolveCodevalancheManagedLocalEngineLockPath } from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineTrust.ts"
import type { CodevalancheManagedEnginePaths } from "../../lib/desktop/codevalancheDesktopManagedLocalEngineTypes.ts"

/**
 * Publishes a strict engine.lock fixture without restoring the retired Node
 * control-plane writer to product code. Production lock identity and entropy
 * are owned and conformance-tested in codevalanche-engine-control.
 */
export async function writeCodevalancheManagedLocalEngineLockFixture(
  paths: CodevalancheManagedEnginePaths,
  port: number,
  token: string,
): Promise<string> {
  await mkdir(paths.engineRoot, { recursive: true })
  const executable = process.execPath
  const executableStats = await stat(executable).catch(() => null)
  const lockPath = resolveCodevalancheManagedLocalEngineLockPath(paths)
  const tempPath = `${lockPath}.${process.pid}.fixture.tmp`
  await writeFile(tempPath, `${JSON.stringify({
    pid: process.pid,
    port,
    token,
    startedAt: new Date().toISOString(),
    engineName: CODEVALANCHE_MANAGED_ENGINE_NAME,
    script: process.argv[1] || "test-fixture",
    generation: 1,
    processStartedAtMs: Math.round(Date.now() - process.uptime() * 1000),
    executable,
    executableIdentity: executableStats
      ? `${executableStats.size}:${Math.round(executableStats.mtimeMs)}`
      : "unavailable",
  }, null, 2)}\n`, "utf8")
  await rename(tempPath, lockPath)
  return lockPath
}
