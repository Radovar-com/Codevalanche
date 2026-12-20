import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import ts from "typescript"

export const STUDIO_WORKSPACE_RESOURCE_READS = "app/studio/_components/useStudioWorkspaceResourceReads.ts"

/** Extract the actual resource effect for fixtures with an inert React/transport port. */
export function readCodevalancheStudioResourceEffects(resource: "Files" | "Panels") {
  const file = STUDIO_WORKSPACE_RESOURCE_READS
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  const hook = tree.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === `useStudioWorkspace${resource}Read`)
  assert.ok(hook?.body, `${resource} read owner`)
  const [ref, effect] = hook.body.statements
  assert.ok(ref && ts.isVariableStatement(ref) && ref.getText(tree).includes(`${resource.toLowerCase()}InFlightRef`))
  assert.ok(effect && ts.isExpressionStatement(effect) && effect.getText(tree).startsWith("useEffect("))
  return { ref: ref.getText(tree), effect: effect.getText(tree) }
}
