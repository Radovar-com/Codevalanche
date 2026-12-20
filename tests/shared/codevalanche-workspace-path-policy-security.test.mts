import assert from "node:assert/strict"
import test from "node:test"

import {
  assertCodevalancheWorkspaceAgentWritablePath,
  assertCodevalancheWorkspaceBootstrapWritablePath,
  assertCodevalancheWorkspaceWritablePath,
  isCodevalancheWorkspaceAgentWritablePath,
  isCodevalancheWorkspaceBootstrapWritablePath,
  isCodevalancheWorkspaceWritablePath,
} from "../../lib/codevalanche/workspace/workspacePathPolicy.ts"

type PathCase = {
  path: string
  writable: boolean
  bootstrap: boolean
  agent: boolean
}

const PATH_CASES: PathCase[] = [
  { path: "app/page.tsx", writable: true, bootstrap: true, agent: true },
  { path: "components/Card.tsx", writable: true, bootstrap: true, agent: true },
  { path: "lib/contracts.ts", writable: true, bootstrap: true, agent: true },
  { path: "docs/specs/brief.md", writable: true, bootstrap: true, agent: false },
  { path: "README.md", writable: true, bootstrap: true, agent: true },
  { path: "package.json", writable: true, bootstrap: true, agent: true },
  { path: "tsconfig.json", writable: true, bootstrap: true, agent: true },
  { path: "docs/codevalanche-intake.md", writable: true, bootstrap: true, agent: true },
  { path: "../outside.ts", writable: false, bootstrap: false, agent: false },
  { path: "app/../outside.ts", writable: false, bootstrap: false, agent: false },
  { path: "app\\..\\outside.ts", writable: false, bootstrap: false, agent: false },
  { path: "C:\\secret\\file.ts", writable: false, bootstrap: false, agent: false },
  { path: "\\\\server\\share\\file.ts", writable: false, bootstrap: false, agent: false },
  { path: "app/%2e%2e/secret.ts", writable: false, bootstrap: false, agent: false },
  { path: "app/%2f/secret.ts", writable: false, bootstrap: false, agent: false },
  { path: "app/\0secret.ts", writable: false, bootstrap: false, agent: false },
  { path: "app/trailing-dot./page.tsx", writable: false, bootstrap: false, agent: false },
  { path: "app/trailing-space /page.tsx", writable: false, bootstrap: false, agent: false },
  { path: `${"app/"}${"a".repeat(260)}.tsx`, writable: false, bootstrap: false, agent: false },
  { path: ".creator/workspace.json", writable: true, bootstrap: false, agent: false },
  { path: ".git/config", writable: true, bootstrap: false, agent: false },
  { path: "components/ui/Button.tsx", writable: true, bootstrap: true, agent: true },
]

test("workspace path policy blocks adversarial Windows and traversal shapes", () => {
  for (const candidate of PATH_CASES) {
    assert.equal(isCodevalancheWorkspaceWritablePath(candidate.path), candidate.writable, `writable: ${candidate.path}`)
    assert.equal(isCodevalancheWorkspaceBootstrapWritablePath(candidate.path), candidate.bootstrap, `bootstrap: ${candidate.path}`)
    assert.equal(isCodevalancheWorkspaceAgentWritablePath(candidate.path), candidate.agent, `agent: ${candidate.path}`)

    assertPathAssert(candidate.path, candidate.writable, assertCodevalancheWorkspaceWritablePath, "writable")
    assertPathAssert(candidate.path, candidate.bootstrap, assertCodevalancheWorkspaceBootstrapWritablePath, "bootstrap")
    assertPathAssert(candidate.path, candidate.agent, assertCodevalancheWorkspaceAgentWritablePath, "agent")
  }
})

function assertPathAssert(
  candidate: string,
  allowed: boolean,
  assertion: (path: string) => string,
  label: string,
) {
  if (allowed) {
    assert.equal(typeof assertion(candidate), "string", `${label}: ${candidate}`)
    return
  }
  assert.throws(() => assertion(candidate), /outside|Path:/, `${label}: ${candidate}`)
}
