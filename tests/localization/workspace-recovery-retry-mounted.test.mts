import assert from "node:assert/strict"
import test from "node:test"
import { bundleGitPanel, gate, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"

const entry = `
  import React, { useMemo, useState } from "react"
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioShellChatBanners } from "./app/studio/_components/CodevalancheStudioShellChatHeader"
  import { useStudioWorkspacePanelsRead } from "./app/studio/_components/useStudioWorkspaceResourceReads"
  import { buildStudioWorkspacePanelsRequest } from "./app/studio/_components/containers/studioWorkspaceFilesRequest"

  function Project() {
    const [workspace, select] = useState("A")
    const [resolvedPanels, setResolvedPanels] = useState(null)
    const [restored, restore] = useState("")
    const panelsRequest = useMemo(() => buildStudioWorkspacePanelsRequest({
      workspace: { id: workspace }, panelsRequestUrl: "/api/codevalanche/workspaces/"+workspace+"/studio-panels",
    }), [workspace])
    const recovery = useStudioWorkspacePanelsRead({ panelsRequest, resolvedPanels, setResolvedPanels, getFetch: () => fetch })
    const seen = resolvedPanels?.resourceKey === panelsRequest.resourceKey ? resolvedPanels.panels : null
    return <>
      <button onClick={()=>select("B")}>Switch</button>
      <output>{seen ? workspace+":"+seen.workspaceDurability.journalStatus : "waiting"}</output>
      <span data-testid="restore">{restored}</span>
      <CodevalancheStudioShellChatBanners error={null}
        workspaceDurability={seen?.workspaceDurability ?? null} latestWorkspaceSnapshotId={seen?.latestWorkspaceSnapshotId ?? null}
        recovery={recovery} isRestoringSnapshot={false} onRestoreLatestSnapshot={id=>restore(workspace+":"+id)} />
    </>
  }
  createRoot(document.getElementById("root")).render(<Project />)
`

function panels(journalStatus: "present" | "clear" | "unavailable" | "corrupt", snapshot: string | null = "snap") {
  const files = journalStatus === "present" ? [{ relativePath: "source.txt", action: "write" }] : []
  return { body: { ok: true, panels: { latestWorkspaceSnapshotId: snapshot, workspaceDurability: {
    journalStatus, interruptedMutation: journalStatus !== "clear", runId: files.length ? "r" : null,
    files, fileCount: files.length,
  } } } }
}

const script = bundleGitPanel(entry)
async function mountRecovery(
  browser: Parameters<typeof mountGitPanel>[0],
  read: Parameters<typeof mountGitPanel>[2],
) {
  const panelReads: Parameters<typeof read>[0][] = []
  const result = await mountGitPanel(browser, await script, request => {
    assert.equal(request.method, "GET")
    if (request.path === "/api/codevalanche-desktop/settings") return { body: { ok: true, settings: {} } }
    assert.match(request.path, /^\/api\/codevalanche\/workspaces\/[AB]\/studio-panels$/)
    panelReads.push(request)
    return read(request)
  })
  return { ...result, calls: panelReads }
}

test("a blocked save offers a fresh read, never a restore until the same project is clear", async t => {
  const browser = await launchGitPanelBrowser(t)
  const hold = gate()
  let reads = 0
  const { page, calls, errors } = await mountRecovery(browser, async () => {
    reads++
    if (reads === 2) await hold.opened
    return panels(reads <= 2 ? "present" : "clear")
  })
  const banner = page.getByTestId("workspace-durability-warning")
  await banner.waitFor()
  assert.match(await banner.innerText(), /source\.txt/)
  const button = banner.getByRole("button")
  assert.equal(await button.innerText(), "Retry")
  await button.click()
  await page.waitForSelector('[data-testid="workspace-durability-warning"] button:disabled')
  hold.open()
  await page.waitForSelector('[data-testid="workspace-durability-warning"] button:enabled')
  assert.equal(await button.innerText(), "Retry")
  assert.equal(await page.getByTestId("restore").textContent(), "")
  await button.click()
  await page.getByText("A:clear").waitFor()
  await banner.waitFor({ state: "detached" })
  const restore = page.getByTestId("workspace-recovery-restore")
  assert.equal(await page.getByTestId("restore").textContent(), "")
  await restore.click()
  assert.equal(await page.getByTestId("restore").textContent(), "A:snap")
  assert.deepEqual(calls.map(r => [r.method, r.path]), Array(3).fill(["GET", "/api/codevalanche/workspaces/A/studio-panels"]))
  assert.deepEqual(errors, [])
})

test("a native verification outage clears after retry without recommending a snapshot", async t => {
  const browser = await launchGitPanelBrowser(t)
  let reads = 0
  const { page, calls, errors } = await mountRecovery(browser, () => panels(++reads === 1 ? "unavailable" : "clear"))
  await page.getByText("A:unavailable").waitFor()
  const banner = page.getByTestId("workspace-durability-warning")
  assert.match(await banner.innerText(), /cannot check/i)
  assert.doesNotMatch(await banner.innerText(), /restore|interrupted/i)
  await banner.getByRole("button", { name: "Retry" }).click()
  await page.getByText("A:clear").waitFor()
  assert.equal(await banner.count(), 0)
  assert.equal(await page.getByTestId("workspace-recovery-restore").count(), 0)
  assert.equal(await page.getByTestId("restore").textContent(), "")
  assert.deepEqual(calls.map(r => r.method), ["GET", "GET"])
  assert.deepEqual(errors, [])
})

test("an old retry never grants restore on another project with the same snapshot id", async t => {
  const browser = await launchGitPanelBrowser(t)
  const hold = gate()
  let reads = 0
  const { page, calls, errors } = await mountRecovery(browser, async () => {
    reads++
    if (reads === 2) await hold.opened
    return panels(reads === 1 ? "corrupt" : "clear")
  })
  const banner = page.getByTestId("workspace-durability-warning")
  await banner.waitFor()
  assert.doesNotMatch(await banner.innerText(), /restor/i)
  await banner.getByRole("button", { name: "Retry" }).click()
  await page.waitForSelector('[data-testid="workspace-durability-warning"] button:disabled')
  await page.getByText("Switch").click()
  await page.getByText("B:clear").waitFor()
  hold.open()
  assert.equal(await banner.count(), 0)
  assert.equal(await page.getByTestId("workspace-recovery-restore").count(), 0)
  assert.equal(await page.getByTestId("restore").textContent(), "")
  assert.deepEqual(calls.map(r => r.path.split("/")[4]), ["A", "A", "B"])
  assert.deepEqual(errors, [])
})

test("incomplete verification retains the warning and a replacement snapshot cannot inherit restore", async t => {
  const browser = await launchGitPanelBrowser(t)
  const hold = gate()
  let reads = 0
  const { page, calls, errors } = await mountRecovery(browser, async () => {
    reads++
    if (reads === 2) {
      await hold.opened
      return { body: { ok: true, panels: {} } }
    }
    return reads === 1 ? panels("present") : panels("clear", "different")
  })
  const banner = page.getByTestId("workspace-durability-warning")
  await banner.waitFor()
  await banner.getByRole("button", { name: "Retry" }).click()
  await page.waitForSelector('[data-testid="workspace-durability-warning"] button:disabled')
  hold.open()
  await page.waitForSelector('[data-testid="workspace-durability-warning"] button:enabled')
  assert.match(await banner.innerText(), /source\.txt/)
  assert.equal(await page.getByTestId("workspace-recovery-restore").count(), 0)
  await banner.getByRole("button", { name: "Retry" }).click()
  await page.getByText("A:clear").waitFor()
  assert.equal(await banner.count(), 0)
  assert.equal(await page.getByTestId("workspace-recovery-restore").count(), 0)
  assert.deepEqual(calls.map(r => r.method), ["GET", "GET", "GET"])
  assert.deepEqual(errors, [])
})
