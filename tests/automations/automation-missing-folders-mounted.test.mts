import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

type Fixture = { reads: string[]; writes: { url: string; body: Record<string, unknown> }[]; answering: boolean; lose(id: string): void }

/** The board with the given projects. Those in `gone` have no folder; the engine refuses those in `closed` until `answering`. */
async function openBoard(t: Parameters<Parameters<typeof test>[1] & object>[0], input: { names: string[]; gone: string[]; closed: string[]; dialog?: boolean }) {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import { automationReply as saved, automationRowReply as row } from "@/tests/_helpers/automationReplies"
    import { CodevalancheStudioAutomationsBoard, CodevalancheStudioAutomationsDialog } from "@/app/studio/_components/CodevalancheStudioAutomationsDialog"
    import { TooltipProvider } from "@/components/ui/tooltip"
    const { names, gone, closed, dialog } = ${JSON.stringify(input)}
    const at = "2026-01-01T00:00:00Z"
    window.reads = []
    window.writes = []
    window.answering = false
    window.fetch = async (url, init) => {
      const { pathname, searchParams } = new URL(url, location.href)
      if (init?.method && init.method !== "GET") {
        window.writes.push({ url: pathname, body: JSON.parse(init.body) })
        return Response.json({ ok: false, error: "workspace_root_not_authorized" }, { status: 403 })
      }
      if (!pathname.endsWith("/automations")) return Response.json({ ok: true, models: [], runs: [], occurrences: [] })
      const id = searchParams.get("workspaceId")
      window.reads.push(id)
      if (gone.includes(id) || (closed.includes(id) && !window.answering))
        return Response.json({ ok: false, error: "workspace_root_not_authorized" }, { status: 403 })
      return Response.json({ ok: true, items: id === "North"
        ? [row(saved({ id: "a", name: "Daily review", modelId: "auto", enabled: true, trigger: { type: "manual" }, revision: 1 }), {})] : [] })
    }
    function App() {
      const [lost, setLost] = React.useState(gone)
      window.lose = id => setLost(current => [...current, id])
      const workspaces = React.useMemo(() => names.map(id => ({ id, name: "Atlas " + id, slug: id.toLowerCase(), rootDir: "/" + id, createdAt: at, updatedAt: at,
        ...(lost.includes(id) ? { folderProblem: "folder_unavailable" } : {}) })), [lost])
      if (dialog) return <CodevalancheStudioAutomationsDialog open onOpenChange={() => {}} workspaces={workspaces} selectedWorkspaceId={names[0]} />
      return <CodevalancheStudioAutomationsBoard workspaces={workspaces} selectedWorkspaceId={names[0]} onClose={() => {}} />
    }
    document.body.insertAdjacentHTML("beforeend", '<div id="codevalanche-studio-board-slot"></div>')
    createRoot(document.getElementById("root")).render(<TooltipProvider><App /></TooltipProvider>)
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), viewport: { width: 1400, height: 900 }, theme: "dark", language: "en",
  })
  page.setDefaultTimeout(6000)
  const shot = async (name: string) => { if (shotsFolder) await page.screenshot({ path: `${shotsFolder}/automation-folders-${name}.png`, animations: "disabled" }) }
  const reads = () => page.evaluate(() => (window as unknown as Fixture).reads)
  return { page, errors, shot, reads, board: page.getByTestId("board-automations") }
}

test("Automations: a project whose folder is gone is neither read nor told as an error", async t => {
  const { page, errors, shot, reads, board } = await openBoard(t, { names: ["Old", "North", "Older"], gone: ["Old", "Older"], closed: [] })
  await board.getByText("Daily review", { exact: true }).waitFor()
  await page.getByTestId("automation-ideas").waitFor()
  await shot("gone")
  assert.equal(await board.getByRole("button", { name: "Retry" }).count(), 0)
  assert.equal(await board.getByText("Could not load automations.").count(), 0)
  assert.deepEqual([...new Set(await reads())], ["North"])
  assert.deepEqual(errors, [])
})

test("Automations: with every folder gone the section offers to open one", async t => {
  const { page, errors, reads, board } = await openBoard(t, { names: ["Old", "Older"], gone: ["Old", "Older"], closed: [] })
  await page.getByTestId("automations-needs-folder").waitFor()
  assert.equal(await board.getByRole("button", { name: "Retry" }).count(), 0)
  assert.deepEqual(await reads(), [])
  assert.deepEqual(errors, [])
})

test("Automations: several projects that could not be read share one message and one Retry", async t => {
  const { page, errors, shot, board } = await openBoard(t, { names: ["North", "A", "B", "C", "D", "E"], gone: [], closed: ["A", "B", "C", "D", "E"] })
  const retry = board.getByRole("button", { name: "Retry" })
  await board.getByText("Daily review", { exact: true }).waitFor()
  await board.getByText(/Atlas C.*\+2/u).waitFor()
  await shot("unread")
  assert.equal(await retry.count(), 1)
  assert.match(await board.getByRole("alert").innerText(), /Couldn't read: .*Atlas A.*Atlas B.*Atlas C.*\+2/u)
  await page.evaluate(() => { (window as unknown as Fixture).answering = true })
  await retry.click()
  await retry.waitFor({ state: "detached" })
  await page.getByTestId("automation-ideas").waitFor()
  assert.deepEqual(errors, [])
})

test("Automations: a folder lost while its form is open never moves the draft to another project", async t => {
  const { page, errors, board } = await openBoard(t, { names: ["North", "South"], gone: [], closed: [] })
  await page.getByTestId("automation-idea").first().click()
  await page.getByRole("combobox", { name: "Runs in" }).click()
  await page.getByRole("option", { name: "Atlas South" }).click()
  const preview = page.getByTestId("automation-preview")
  assert.match(await preview.innerText(), /Atlas South/u)
  await page.evaluate(() => (window as unknown as Fixture).lose("South"))
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  assert.match(await preview.innerText(), /Atlas South/u)
  assert.match(await board.getByRole("combobox", { name: "Runs in" }).innerText(), /Atlas South/u)
  assert.deepEqual(errors, [])
})

test("Automations dialog: a folder lost while its form is open never moves the draft to another project", async t => {
  const { page, errors } = await openBoard(t, { names: ["North", "South"], gone: [], closed: [], dialog: true })
  const picker = page.getByRole("combobox", { name: "Runs in" })
  await picker.click()
  await page.getByRole("option", { name: "Atlas South" }).click()
  await page.getByRole("button", { name: "New automation" }).first().click()
  assert.match(await picker.innerText(), /Atlas South/u)
  await page.evaluate(() => (window as unknown as Fixture).lose("South"))
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  assert.match(await picker.innerText(), /Atlas South/u)
  assert.deepEqual(errors, [])
})
