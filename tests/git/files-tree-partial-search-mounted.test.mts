import assert from "node:assert/strict"
import test from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"

test("a search over a list cut inside a folder says files are missing", async t => {
  // files_tree.rs `walk`: 400 entries a folder, then `truncated` on that folder only.
  const script = await bundleGitPanel(`
    import { useState } from "react"
    import { createRoot } from "react-dom/client"
    import { CodeWorkspace } from "@/app/studio/_components/CodevalancheStudioCodeWorkspace"
    import { TooltipProvider } from "@/components/ui/tooltip"
    const file = (folder, index) => ({ path: folder + "/icon-" + index + ".svg", name: "icon-" + index + ".svg", kind: "file", size: 1 })
    const folder = (name, count, rest) => ({ path: name, name, kind: "directory", children: Array.from({ length: count }, (_, index) => file(name, index)), ...rest })
    const trees = {
      cut: [folder("icons", 400, { truncated: true }), folder("src", 2)],
      whole: [folder("src", 2), folder("node_modules", 0, { ignored: true })],
    }
    const nothing = () => {}
    function Files() {
      const [search, setSearch] = useState(""), [tree, setTree] = useState("cut")
      window.showTree = setTree
      return <TooltipProvider><CodeWorkspace workspaceId="demo" tree={trees[tree]} treeTruncated={false} selectedPath={null} codeContent="" conflict={null} onResolveConflict={nothing}
        draftRestored={false} draftPersistenceFailed={false} onDismissDraftNotice={nothing} selectedFileUnsupported={null} isDirty={false} isSaving={false} isCreatingFile={false}
        fileSearch={search} onChangeFileSearch={setSearch} fileOperationTargetPath="" deleteConfirmation="" isRunningFileOperation={false} newFilePath="" newFileTemplate="component" newFileTitle=""
        onSelectPath={nothing} onChangeContent={nothing} onSave={nothing} onCreateFile={async () => false} onChangeFileOperationTargetPath={nothing} onChangeDeleteConfirmation={nothing}
        onRunFileOperation={async () => false} onDeleteSelectedFile={async () => false} onChangeNewFilePath={nothing} onChangeNewFileTemplate={nothing} onChangeNewFileTitle={nothing}/></TooltipProvider>
    }
    createRoot(document.getElementById("root")).render(<Files/>)
  `)
  const { page, errors } = await mountGitPanel(await launchGitPanelBrowser(t), script, () => ({ status: 404, body: { ok: false } }))
  const search = page.locator("input").first()
  await search.fill("icon-900")
  await page.getByTestId("code-tree-empty").waitFor()
  assert.equal(await page.getByText("More files are not shown.").count(), 1, "icon-900.svg may be among the files the list does not hold")
  await search.fill("src")
  await page.getByText("icon-1.svg", { exact: true }).first().waitFor()
  assert.equal(await page.getByText("More files are not shown.").count(), 1)
  await page.evaluate(() => (globalThis as any).showTree("whole"))
  await search.fill("icon-900")
  await page.getByTestId("code-tree-empty").waitFor()
  assert.equal(await page.getByText("More files are not shown.").count(), 0)
  assert.deepEqual(errors, [])
})
