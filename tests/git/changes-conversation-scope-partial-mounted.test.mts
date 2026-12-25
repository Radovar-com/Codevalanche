import assert from "node:assert/strict"
import test from "node:test"
import { changesAnswer } from "../_helpers/gitChangesPanelFixture.mts"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"

test("This conversation says when earlier messages are not in it yet", async t => {
  const script = await bundleGitPanel(`
    import { useEffect, useState } from "react"
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
    import { collectCodevalancheStudioConversationTouchedFiles, publishCodevalancheStudioConversationTouchedFiles } from "@/app/studio/_components/codevalancheStudioConversationTouchedFiles"
    const turn = path => ({ kind: "assistant", changedPaths: [path] })
    // A conversation opens with its latest 120 entries; the older ones are read on request.
    const pages = { latest: [[turn("done.txt")], 240], some: [[turn("done.txt"), turn("one.txt")], 120], all: [[turn("done.txt"), turn("one.txt"), turn("two.txt")], 0] }
    function Studio() {
      const [page, setPage] = useState("latest")
      window.load = setPage
      const [entries, olderRemaining] = pages[page]
      useEffect(() => publishCodevalancheStudioConversationTouchedFiles("demo", "chat", collectCodevalancheStudioConversationTouchedFiles(entries), olderRemaining), [entries, olderRemaining])
      return <CodevalancheStudioGitChangesPanel workspaceId="demo" conversationId="chat"/>
    }
    createRoot(document.getElementById("root")).render(<Studio/>)
  `)
  const { page, errors } = await mountGitPanel(await launchGitPanelBrowser(t), script, changesAnswer)
  const load = (next: string) => page.evaluate(value => (globalThis as any).load(value), next)
  const row = (file: string) => page.getByTestId(`git-change-open-unstaged:${file}`)
  await page.getByText("240 earlier messages are not loaded yet.").waitFor()
  assert.equal(await page.getByText("Nothing uncommitted from this conversation").count(), 0)
  await load("some")
  await row("one.txt").waitFor()
  await page.getByText("120 earlier messages are not loaded yet.").waitFor()
  await load("all")
  await row("two.txt").waitFor()
  assert.equal(await page.getByText("earlier messages are not loaded yet.").count(), 0)
  await load("latest")
  await page.getByTestId("git-changes-scope-folder").click()
  await row("two.txt").waitFor()
  assert.equal(await page.getByText("earlier messages are not loaded yet.").count(), 0, "the whole folder is complete")
  assert.deepEqual(errors, [])
})
