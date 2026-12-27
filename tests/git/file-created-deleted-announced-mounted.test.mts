import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { build } from "esbuild"

const entry = `
  import { createRoot } from "react-dom/client"
  import { useFileEditorController } from "@/app/studio/_components/containers/FileEditorContainer"
  import { subscribeCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
  window.changed = []
  subscribeCodevalancheStudioWorkspaceFilesChanged(id => window.changed.push(id))
  window.fetch = async (_url, init) => Response.json(JSON.parse(init?.body ?? "{}").operation === "delete"
    ? { ok: true, workspace: { id: "demo" }, path: "a.txt", operation: "delete", content: null }
    : { ok: true, workspace: { id: "demo" }, path: "new.txt", content: "created" })
  const workspace = { id: "demo" }, setError = error => { window.failure = error }
  function Editor() {
    window.editor = useFileEditorController({ selectedWorkspace: workspace, conversationId: null, selectedPath: "a.txt",
      selectedFileContent: "a", selectedFileUnsupported: null, setError })
    return null
  }
  createRoot(document.getElementById("root")).render(<Editor />)
`

test("a file created or deleted in Files is announced, so Changes counts it", async t => {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, charset: "utf8", define: { "process.env": "{}" }, jsx: "automatic", write: false,
    plugins: [{ name: "next", setup(builder) {
      builder.onResolve({ filter: /^next\/(navigation|dynamic)$/ }, args => ({ path: args.path, namespace: "next" }))
      builder.onLoad({ filter: /.*/, namespace: "next" }, () => ({ contents: "const router = { push() {}, replace() {}, refresh() {} }; export const useRouter = () => router; export default () => () => null" }))
    } }],
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/test")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  await page.waitForFunction("window.editor?.state")

  await page.evaluate(`window.editor.dispatch({ type: "fileEditor/setNewFilePath", path: "new.txt" })`)
  await page.waitForFunction(`window.editor.state.newFilePath === "new.txt"`)
  assert.equal(await page.evaluate("window.changed.length = 0, window.editor.onCreateFile({ preventDefault() {} })"), true)
  assert.deepEqual(await page.evaluate("window.changed"), ["demo"], "created")

  await page.evaluate(`window.editor.dispatch({ type: "fileEditor/setDeleteConfirmation", value: "a.txt" })`)
  await page.waitForFunction(`window.editor.state.deleteConfirmation === "a.txt"`)
  assert.equal(await page.evaluate("window.changed.length = 0, window.editor.onDeleteSelectedFile()"), true)
  assert.deepEqual(await page.evaluate("window.changed"), ["demo"], "deleted")
})
