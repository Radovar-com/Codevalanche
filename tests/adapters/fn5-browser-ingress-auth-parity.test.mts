import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import path from "node:path"
import test from "node:test"
import { AuthorizationService } from "../../lib/codevalanche/authorization/AuthorizationService.ts"

test("FN5 native browser RBAC preserves actual Node AuthorizationService", () => {
  const operations: object[] = [], expected: unknown[] = []
  for (const roles of [[], ["owner"], ["editor"], ["viewer"], ["auditor"], ["owner", "auditor"], ["tenant_admin", "auditor"]]) {
    for (const [method, leaf, action] of [["GET", "history", "workspace.read"], ["HEAD", "consent", "workspace.read"], ["POST", "history", "desktop.settings_write"], ["POST", "consent", "desktop.settings_write"], ["DELETE", "downloads", "desktop.settings_write"], ["POST", "screenshot", "tool.invoke"]] as const) {
      const subject = { tenantId: "fixture", userId: "fixture-user", roles, disabledActions: [] }
      const session = { claims: { tenantId: subject.tenantId, userId: subject.userId }, entitlements: { tenantId: subject.tenantId, userId: subject.userId, globalRoles: roles, projectRoles: {}, constraints: { localDisabledActions: [] } } }
      const resource = { kind: action === "desktop.settings_write" ? "admin" : "tenant", tenantId: subject.tenantId }
      const decision = new AuthorizationService().decide(session as never, action, resource as never)
      operations.push({ op: "authorize", subject, method, path: `/api/codevalanche-desktop/browser/${leaf}` })
      expected.push(decision.allowed ? { allowed: true } : decision)
    }
  }
  const target = process.env.CARGO_TARGET_DIR ?? path.resolve(process.cwd(), "../../_cargo-target-fn")
  execFileSync("cargo", ["+1.100.1", "build", "--manifest-path", "tests/adapters/fn5-browser-ingress/auth-harness/Cargo.toml", "--bin", "auth-probe"], { env: { ...process.env, CARGO_TARGET_DIR: target }, stdio: "pipe" })
  const output = execFileSync(path.join(target, "debug", process.platform === "win32" ? "auth-probe.exe" : "auth-probe"), [], { input: operations.map(v => JSON.stringify(v)).join("\n") + "\n", encoding: "utf8" }).trim().split(/\r?\n/).map(v => JSON.parse(v))
  for (let i = 0; i < operations.length; i++) assert.deepEqual(output[i], expected[i], `Node/Rust RBAC parity case ${i}`)
})
