import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import path from "node:path"
import test from "node:test"

// Who may do what, as the account rules have it: reading is open to every role, changing the
// desktop's settings is for its owner or tenant admin, using a tool also for an editor, and an
// auditor changes nothing whatever other role it has.
const SETTINGS = "desktop.settings_write requires owner or tenant_admin role."
const TOOLS = "Tenant scope tool.invoke requires editor/owner/tenant_admin."
const AUDITOR = { "desktop.settings_write": "Auditor role may not change desktop settings.", "tool.invoke": "Auditor role may not write, export, or invoke tools." }
const ROLES: ReadonlyArray<{ roles: string[]; refused: Partial<Record<string, string>> }> = [
  { roles: [], refused: { "desktop.settings_write": SETTINGS, "tool.invoke": TOOLS } },
  { roles: ["owner"], refused: {} },
  { roles: ["editor"], refused: { "desktop.settings_write": SETTINGS } },
  { roles: ["viewer"], refused: { "desktop.settings_write": SETTINGS, "tool.invoke": TOOLS } },
  { roles: ["auditor"], refused: AUDITOR },
  { roles: ["owner", "auditor"], refused: AUDITOR },
  { roles: ["tenant_admin", "auditor"], refused: AUDITOR },
]

test("FN5 native browser RBAC keeps the rule of every role", () => {
  const operations: object[] = [], expected: unknown[] = []
  for (const { roles, refused } of ROLES) {
    for (const [method, leaf, action] of [["GET", "history", "workspace.read"], ["HEAD", "consent", "workspace.read"], ["POST", "history", "desktop.settings_write"], ["POST", "consent", "desktop.settings_write"], ["DELETE", "downloads", "desktop.settings_write"], ["POST", "screenshot", "tool.invoke"]] as const) {
      const subject = { tenantId: "fixture", userId: "fixture-user", roles, disabledActions: [] }
      operations.push({ op: "authorize", subject, method, path: `/api/codevalanche-desktop/browser/${leaf}` })
      expected.push(refused[action] ? { allowed: false, status: 403, reason: "insufficient-rights", detail: refused[action] } : { allowed: true })
    }
  }
  const target = process.env.CARGO_TARGET_DIR ?? path.resolve(process.cwd(), "../../_cargo-target-fn")
  execFileSync("cargo", ["+1.100.1", "build", "--manifest-path", "tests/adapters/fn5-browser-ingress/auth-harness/Cargo.toml", "--bin", "auth-probe"], { env: { ...process.env, CARGO_TARGET_DIR: target }, stdio: "pipe" })
  const output = execFileSync(path.join(target, "debug", process.platform === "win32" ? "auth-probe.exe" : "auth-probe"), [], { input: operations.map(v => JSON.stringify(v)).join("\n") + "\n", encoding: "utf8" }).trim().split(/\r?\n/).map(v => JSON.parse(v))
  for (let i = 0; i < operations.length; i++) assert.deepEqual(output[i], expected[i], JSON.stringify(operations[i]))
})
