import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"

test("Shell preserves the registration order when delegating its two payload reads", () => {
  const file = "app/studio/_components/CodevalancheStudioShell.tsx"
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  const shell = tree.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "CodevalancheStudioShell")
  assert.ok(shell?.body)
  const statements = shell.body.statements.map(statement => statement.getText(tree))
  const order = [
    "subscribeCodevalancheStudioWorkspaceFilesChanged(",
    "[initialSelected])",
    'window.addEventListener("online", reconnect)',
    "const serverSelected = useMemo(",
    "useStudioConversationResourceOwner(",
    "useStudioWorkspaceFilesRead(",
    "useStudioWorkspacePanelsRead(",
    "useCodevalancheLocalization()",
  ].map(marker => {
    const matches = statements.flatMap((statement, index) => statement.includes(marker) ? [index] : [])
    assert.equal(matches.length, 1, marker)
    return matches[0]
  })
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
})
