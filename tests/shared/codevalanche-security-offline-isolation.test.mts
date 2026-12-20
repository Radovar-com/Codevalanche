import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"
import test from "node:test"

test("offline native fixtures reject absent, outside and mismatched profiles before loading product code", () => {
  const root = path.join(process.cwd(), ".audit-offline-isolation-fixture")
  const env: NodeJS.ProcessEnv = Object.fromEntries(["SystemRoot", "SYSTEMROOT", "ComSpec", "PATH", "PATHEXT"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []))
  const privateEnv = {
    ...env, CODEVALANCHE_OFFLINE_READINESS_ROOT: root,
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "user-data"),
    CODEVALANCHE_WORKSPACE_ROOT: path.join(root, "workspaces"),
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(root, "agent-events"),
    CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(root, "usage.json"),
  }
  const run = (childEnv: NodeJS.ProcessEnv) => spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", 'await import("./tests/e2e/_helpers/offlineReleaseIsolation.ts")'], { env: childEnv, cwd: process.cwd(), encoding: "utf8", windowsHide: true, timeout: 10_000 })
  assert.equal(run(privateEnv).status, 0)
  for (const [childEnv, error] of [
    [env, "offline_readiness_private_root_required"],
    [{ ...privateEnv, CODEVALANCHE_OFFLINE_READINESS_ROOT: path.dirname(process.cwd()) }, "offline_readiness_root_outside_worktree"],
    [{ ...privateEnv, CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "unexpected") }, "offline_readiness_locator_mismatch"],
  ] as const) {
    const result = run(childEnv)
    assert.equal(result.status, 1)
    assert.ok(result.stderr.includes(error), result.stderr)
  }
})
