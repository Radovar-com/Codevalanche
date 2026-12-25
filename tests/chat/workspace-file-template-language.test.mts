import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheWorkspaceFileTemplate } from "../../lib/codevalanche/workspace/workspaceFileTemplates.ts"

test("a new file holds a template only in the language of the template", () => {
  const made = (path: string, templateId: "route_page" | "component" | "contract") =>
    buildCodevalancheWorkspaceFileTemplate({ path, templateId, workspaceName: "Demo" })
  assert.equal(made("docs/notes.md", "route_page"), "")
  assert.equal(made("main.py", "component"), "")
  assert.equal(made("Makefile", "contract"), "")
  assert.equal(made("lib/util.ts", "route_page"), "")
  assert.match(made("app/a/page.tsx", "route_page"), /export default/)
  assert.match(made("lib/flow.ts", "contract"), /export const/)
})
