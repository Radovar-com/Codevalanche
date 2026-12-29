import { test } from "node:test"
import assert from "node:assert/strict"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("cleanup confirmation uses the displayed revisions and refreshes blocked copies after refusal", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {ProjectSettingsWorktrees} from "@/app/studio/_components/project-settings/ProjectSettingsWorktrees"
      import {CodevalancheDiskSpaceSection} from "@/app/studio/settings/_components/storage/CodevalancheDiskSpaceSection"
      createRoot(document.getElementById("root")).render(<>
        <ProjectSettingsWorktrees workspaceId="ws" configuration={{}} pending={false} changeConfiguration={()=>undefined}/>
        <CodevalancheDiskSpaceSection/>
      </>)
      window.__ready = true
    `,
  })
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const id = "a".repeat(64), revision = "b".repeat(64)
  const requests: unknown[] = []
  const empty = ["undo", "journals"].map(id => ({ id, bytes: 0, reclaimableBytes: 0 }))
  let projectReads = 0, spaceReads = 0
  await page.route("**/*", async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.pathname.endsWith("/settings")) return route.fulfill({ json: { ok: true, settings: {} } })
    if (url.pathname.endsWith("/projects")) {
      const body = req.postDataJSON()
      if (body.action === "retained_worktrees") {
        const first = ++projectReads === 1
        return route.fulfill({ json: { ok: true, copies: [{
          id, path: "fixture/copy", createdAtMs: 1, bytes: 42, partial: false,
          removable: first, kept: first ? null : "local",
        }] } })
      }
      requests.push(body)
    } else if (url.pathname.endsWith("/storage/space")) {
      if (req.method() === "GET") {
        spaceReads++
        if (spaceReads === 3) {
          return route.fulfill({ json: { ok: true, rows: [
            ...empty, { id: "worktrees", bytes: 91, reclaimableBytes: 91 },
          ] } })
        }
        const first = spaceReads === 1
        return route.fulfill({ json: { ok: true, rows: [...empty, {
          id: "worktrees", bytes: first ? 42 : 87, reclaimableBytes: first ? 42 : 0, revision,
        }] } })
      }
      requests.push(req.postDataJSON())
    } else return route.abort()
    return route.fulfill({ status: 409, json: { ok: false } })
  })
  await openCodevalancheChromiumBundle(t, script, { page })
  const project = page.getByTestId("project-settings-worktrees")
  const total = project.getByTestId("copies-eligible")
  await total.filter({hasText: "1/1"}).waitFor({timeout: 5000})
  const remove = project.locator("li button").first()
  const clear = page.getByTestId("disk-space-delete")
  await remove.click()
  assert.deepEqual(requests, [])
  await remove.click()
  await clear.click()
  await clear.click()
  await clear.waitFor({state: "detached", timeout: 5000})
  assert.deepEqual(requests, [{ action: "remove_retained_worktree", copyId: id }, { row: "worktrees", revision }])
  await total.filter({hasText: "0/1"}).waitFor({timeout: 5000})
  assert.equal(await remove.count(), 0)
  assert.equal(projectReads, 2)
  await page.getByTestId("disk-space-size").filter({hasText: "87"}).waitFor({timeout: 5000})
  assert.equal(spaceReads, 2)

  // A host without revision support can still report usage, but cannot
  // authorize clearing a different set than the one the owner saw.
  await page.reload()
  await page.getByTestId("disk-space-size").filter({hasText: "91"}).waitFor({timeout: 5000})
  assert.equal(await clear.count(), 0)
  assert.equal(requests.length, 2)
})
