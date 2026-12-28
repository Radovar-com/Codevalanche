// The engine lists at most 400 entries of a folder and marks that folder alone as cut. A search dropped
// the marked folder when nothing listed matched, so a file that exists was reported as not there at all.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L2/_loader/register.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { CodevalancheWorkspaceTreeEntry } from "../../lib/codevalanche/workspace/workspaceSchemas.ts"

const { CodeWorkspace } = await import("../../app/studio/_components/CodevalancheStudioCodeWorkspace.tsx")

const part = (index: number): CodevalancheWorkspaceTreeEntry => {
  const name = `part-${String(index).padStart(3, "0")}.ts`
  return { path: `src/${name}`, name, kind: "file", size: 1 }
}
/** What files_tree.rs answers for a `src` of 450 files, or of 400. */
const tree = (files: number): CodevalancheWorkspaceTreeEntry[] => [{
  path: "src", name: "src", kind: "directory", children: Array.from({ length: Math.min(files, 400) }, (_, index) => part(index)),
  ...(files > 400 ? { truncated: true } : {}),
}]
const none = () => {}
const shown = (files: number, fileSearch: string) => renderToStaticMarkup(createElement(CodeWorkspace, {
  tree: tree(files), treeTruncated: false, fileSearch, selectedPath: null, codeContent: "", workspaceId: "w",
  newFilePath: "", newFileTitle: "", newFileTemplate: "component", fileOperationTargetPath: "", deleteConfirmation: "",
  onChangeFileSearch: none, onSelectPath: none,
} as unknown as Parameters<typeof CodeWorkspace>[0]))

test("a search that finds nothing in a cut list says that more files exist", () => {
  const page = shown(450, "part-449")
  assert.match(page, /code-tree-empty/)
  assert.match(page, /code-tree-root-truncated/)
})

test("a search over the whole list does not, and a list without a search marks the folder alone", () => {
  assert.doesNotMatch(shown(400, "part-449"), /truncated/)
  const page = shown(450, "")
  assert.match(page, /"code-tree-truncated"/)
  assert.doesNotMatch(page, /code-tree-root-truncated/)
})

test("retained_bytes_19 a partial tree makes no empty claim or exact count", () => {
  const page = shown(450, "part-449")
  assert.match(page, /≥\s*(?:<bdi>)?400/)
  assert.match(page, /code-tree-root-truncated/)
  assert.doesNotMatch(page, /No files match|part-449.*not found/i)
  assert.doesNotMatch(shown(400, "part-449"), /≥|code-tree-root-truncated/)
})
