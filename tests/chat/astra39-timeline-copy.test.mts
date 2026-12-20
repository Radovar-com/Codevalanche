import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import ts from "typescript"

test("saved timeline supplies its exact raw patch as copy authority instead of the lossy projected hunk", async () => {
  const source = await fs.readFile(
    "app/studio/_components/CodevalancheResponseTimelineRunRows.tsx",
    "utf8"
  )
  const tree = ts.createSourceFile(
    "timeline.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  let expression: string | undefined
  function visit(node: ts.Node) {
    if (
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText(tree) === "CodevalancheStudioDiff" &&
      node.attributes.properties.some(
        (p) => ts.isJsxAttribute(p) && p.name.getText(tree) === "lines"
      )
    ) {
      const copy = node.attributes.properties.find(
        (p) => ts.isJsxAttribute(p) && p.name.getText(tree) === "copyText"
      )
      if (
        copy &&
        ts.isJsxAttribute(copy) &&
        copy.initializer &&
        ts.isJsxExpression(copy.initializer)
      )
        expression = copy.initializer.expression?.getText(tree)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  // Evaluate the actual production prop expression with source/projection disagreement.
  const evaluate = new Function("part", `return (${expression ?? "undefined"})`)
  const raw =
    "--- a/a.ts\r\n+++ b/a.ts\r\n@@ -1 +1 @@\r\n-old\r\n\\ No newline at end of file\r\n+مرحبا\r\n\\ No newline at end of file"
  assert.equal(evaluate({ diffPreview: raw, truncationNotice: null }), raw)
  assert.equal(
    evaluate({ diffPreview: raw, truncationNotice: "partial" }),
    null
  )
})
