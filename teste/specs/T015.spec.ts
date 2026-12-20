import { test, expect } from "../fixtures/installed"
import { composerInput, health, ids, journey, openConversation, project, showFiles } from "../lib/user-journeys"

test("T015 @P1 — Rust este activ, serviciul Node retras este oprit", async ({ app }, info) => {
  await journey(info, "Pulsul confirmă Rust activ și serviciul Node retras oprit, iar proiectul este funcțional.", async () => {
    const pulse = await health(app)
    expect(pulse.rustActive).toBe(true)
    expect(pulse.nodeRunning).toBe(false)
    const workspace = await project(app)
    await openConversation(app, workspace); await showFiles(app)
    await expect(app.page.getByTestId(ids.file(workspace.markerPath))).toBeVisible()
    await expect(composerInput(app)).toBeEnabled()
    return "Pulsul aplicației instalate confirmă Rust activ și backend Node oprit; proiectul și fișierele sunt disponibile."
  })
})
