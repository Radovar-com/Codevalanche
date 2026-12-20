// Emit only counts and config lifetimes for comparing MCP launchers.
// No CLI or tool is launched. The only server is the temporary loopback bridge.
import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../../tests/_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import {
  getCodevalancheDesktopClaudePermissionBridgeHostStats,
  prepareCodevalancheDesktopClaudePermissionBridge,
  type CodevalancheDesktopClaudePermissionBridgePlan,
} from "../../lib/desktop/codevalancheDesktopClaudePermissionBridge.ts"

function verifyLaunch(plan: CodevalancheDesktopClaudePermissionBridgePlan) {
  const file = JSON.parse(readFileSync(plan.mcpConfigPath, "utf8"))
  const server = plan.mcpServer
  assert.ok(server && server.env.CODEVALANCHE_PERMISSION_TOKEN, "missing run binding")
  // The actual and expected objects include a per-run token. Never print either.
  assert.ok(isDeepStrictEqual(file.mcpServers.codevalanche_permission, server), "file and direct MCP launch differ")
  return server.env.CODEVALANCHE_PERMISSION_TOKEN
}

export async function captureClaudeBridgeIsolation() {
  const open = (runId: string) => prepareCodevalancheDesktopClaudePermissionBridge({
    runId, workspaceRoot: CODEVALANCHE_TEST_ISOLATED_ROOT, emit: {} as never,
  })
  const a = await open("fixture-a")
  let b: CodevalancheDesktopClaudePermissionBridgePlan | undefined
  let closedA = false
  try {
    b = await open("fixture-b")
    const paths = [a.mcpConfigPath, b.mcpConfigPath]
    const snapshot = () => ({
      ...getCodevalancheDesktopClaudePermissionBridgeHostStats(),
      configs: paths.map(file => existsSync(file)),
    })
    const tokenB = verifyLaunch(b)
    assert.ok(verifyLaunch(a) !== tokenB, "two runs shared a binding")
    const together = snapshot()
    await a.cleanup()
    closedA = true
    assert.ok(verifyLaunch(b) === tokenB, "surviving run changed binding")
    const one = snapshot()
    await b.cleanup()
    b = undefined
    return [together, one, snapshot()]
  } finally {
    try {
      if (!closedA) await a.cleanup()
    } finally {
      await b?.cleanup()
    }
  }
}

if (import.meta.main) console.log(JSON.stringify(await captureClaudeBridgeIsolation()))
