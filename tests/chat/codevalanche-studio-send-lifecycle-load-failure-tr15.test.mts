/**
 * Audit TR-15 (26 Sep 2026): a Send whose run lifecycle cannot load says so.
 *
 * The submit reports the send accepted before the lifecycle module is loaded
 * (`void runCodevalancheDesktopAgentProtocolDraft(...)`), and that function
 * awaited `import("./agentChatDesktopProtocolRunLifecycle")` with no catch: a
 * chunk that failed to load was an unhandled rejection, and Send did nothing,
 * silently. The failed load now shows "Could not start the task" and gives the
 * words back to the composer (never for a queue drain, which owns its row).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import ts from "typescript"

const file = path.resolve(import.meta.dirname, "../..", "app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts")

test("the lifecycle import is caught, reports the failure and restores the words", () => {
  const source = readFileSync(file, "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let guarded = false
  const visit = (node: ts.Node) => {
    if (ts.isTryStatement(node) && node.catchClause) {
      const tryText = node.tryBlock.getText(tree)
      const catchText = node.catchClause.block.getText(tree)
      if (/await import\("\.\/agentChatDesktopProtocolRunLifecycle"\)/.test(tryText)
        && /presentation\.setError\(studioT\("studio\.start\.couldNotStartTask"\)\)/.test(catchText)
        && /if \(!options\.originatesFromQueueDrain\) restoreSubmittedDraftToComposer\(draft, runContext\)/.test(catchText)) {
        guarded = true
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(guarded, "the dynamic import of the run lifecycle must sit in a try whose catch reports and restores")
})
