import assert from "node:assert/strict"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import { readAgentTurnJournal } from "../../app/studio/_components/agentTurnJournalClient.ts"

const files = (count: number) => Array.from({ length: count }, (_, i) => `notes/${i}.md`)
const summary = (status: string, kept?: unknown, modified = 1) => ({ ok: true, summary: { status, kept,
  counts: { created: 0, modified, deleted: 0, renamed: 0 } } })

// 25 Dec 2026: the app stops while an agent works, the person writes in the same folder, then asks for
// the files back. What may be theirs stays, and the row says which files those are.
test("after an Undo the row names the files it left as they are", async t => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import {createRoot} from "react-dom/client"
      import {flushSync} from "react-dom"
      import {CodevalancheStudioAgentTurnJournalRow as Row} from "./app/studio/_components/CodevalancheStudioAgentTurnJournalRow.tsx"
      const root=createRoot(document.getElementById("root"))
      window.show=id=>flushSync(()=>root.render(<Row key={id} workspaceId="test" runId={id}/>))
    ` },
    bundle: true, charset: "utf8", write: false, format: "iife", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "fixture-localization", setup(builder) {
      builder.onResolve({ filter: /codevalancheStudioLocalization/ }, () => ({ path: "strings", namespace: "fixture" }))
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `
        export const translateCodevalancheStudio=key=>key
        export const useCodevalancheStudioLocalization=()=>({translator:{formattingLocale:'en'},t:translateCodevalancheStudio})
      ` }))
    } }],
  })
  const turn = (id: string, status: string, kept: string[], changes: unknown[]) =>
    ({ ok: true, turn: { id, status, createdAtMs: 1, updatedAtMs: 2, changes, kept } })
  const change = [{ path: "agent.txt", kind: "modified" }]
  const answers: Record<string, { get: unknown; post?: unknown }> = {
    undone: { get: summary("undone", { files: files(20), total: 1022 }) },
    // Closed on its own by a later message: nothing was asked for, so nothing is said yet.
    closed: { get: summary("complete", { files: ["mine.txt"], total: 1 }), post: turn("closed", "undone", ["mine.txt"], change) },
    // Every changed file may be the person's: Restore gives nothing back.
    stopped: { get: { ...summary("active", undefined, 0), needsRestore: true }, post: turn("stopped", "complete", files(21), []) },
    ordinary: { get: summary("undone", { files: [], total: 0 }) },
    // The person saved mine.txt while the Undo ran: the others went back, and the row says so.
    meanwhile: { get: summary("complete"), post: { ...turn("meanwhile", "undone", [], change), conflicts: ["mine.txt"] } },
  }
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const posts: string[] = []
  await page.route("**/*", route => {
    const request = route.request()
    if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
    const posted = request.method() === "POST"
    const id = posted ? request.postDataJSON().runId : new URL(request.url()).searchParams.get("runId")
    if (posted) posts.push(id)
    return route.fulfill({ json: posted ? answers[id]!.post : answers[id]!.get })
  })
  await page.goto("http://127.0.0.1/fixture")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  const row = page.getByTestId("agent-turn-journal")
  const show = async (id: string) => {
    await page.evaluate(value => (window as any).show(value), id)
    await row.waitFor()
  }
  const note = row.getByText("studio.turnJournal.kept")

  await show("undone")
  assert.equal(await note.count(), 1)
  assert.deepEqual(await row.getByRole("listitem").allTextContents(), [...files(20), "+1,002"])

  await show("closed")
  assert.equal(await note.count(), 0)
  await row.getByRole("button").click()
  await note.waitFor()
  assert.deepEqual(await row.getByRole("listitem").allTextContents(), ["mine.txt"])

  await show("stopped")
  assert.equal(await note.count(), 0)
  await row.getByRole("button").click()
  await note.waitFor()
  assert.deepEqual(await row.getByRole("listitem").allTextContents(), [...files(20), "+1"])

  await show("ordinary")
  assert.equal(await note.count(), 0)

  await show("meanwhile")
  await row.getByRole("button").click()
  await row.getByText("studio.turnJournal.conflict").waitFor({ timeout: 5000 })
  assert.deepEqual(await row.getByRole("listitem").allTextContents(), ["mine.txt"])
  assert.match((await row.textContent())!, /studio\.turnJournal\.(undone|partial)/)
  assert.deepEqual(posts.filter(id => id === "meanwhile"), ["meanwhile"], "a partial Undo is never asked again by itself")
})

test("a list of files left as they are is refused when it names one outside the folder", async () => {
  const read = (kept: unknown) => readAgentTurnJournal("w", "r", async () => Response.json(summary("undone", kept)), undefined, "summary")
  assert.deepEqual((await read({ files: ["a.txt"], total: 1 }))?.kept, { files: ["a.txt"], total: 1 })
  assert.equal((await read(undefined))?.kept, undefined, "older engines do not send it")
  for (const kept of [{ files: ["../a.txt"], total: 1 }, { files: ["a.txt", "b.txt"], total: 1 }, { total: 1 }]) await assert.rejects(read(kept))
})
