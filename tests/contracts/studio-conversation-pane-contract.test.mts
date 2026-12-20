import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const components = new URL("../../app/studio/_components/", import.meta.url)
const paneStore = readFileSync(new URL("codevalancheStudioConversationPanes.ts", components), "utf8")
const paneHook = readFileSync(new URL("useCodevalancheStudioPanes.ts", components), "utf8")

test("the pane layout key uses the storage scope in both the store and the Studio hook", () => {
  assert.doesNotMatch(paneStore, /type CodevalancheStudioConversationPaneScope\s*=/)
  assert.match(paneStore, /const keyOf = \(scope: CodevalancheStudioPaneLayoutScope\)/)
  assert.match(paneHook, /import type \{ CodevalancheStudioPaneLayoutScope as Scope \} from "\.\/codevalancheStudioPaneLayoutStorage\.ts"/)
})

test("the pane hook takes the store produced by its own factory", () => {
  assert.doesNotMatch(paneStore, /type CodevalancheStudioConversationPaneStore\s*=/)
  assert.match(paneHook, /store\?: ReturnType<typeof createCodevalancheStudioConversationPaneStore>/)
})
