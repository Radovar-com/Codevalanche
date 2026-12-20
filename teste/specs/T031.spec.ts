import { test, expect } from "../fixtures/installed"
import { api, freshConversation, journey, prepareServerFixture } from "../lib/user-journeys"

test("T031 @P2 — Proiectul de server este pregătit fără a porni serverul", async ({ app }, info) => {
  await journey(info, "Fișierele minimale sunt pregătite determinist prin aplicație, fără instalări și fără pornirea serverului de către robot.", async () => {
    const workspace = await freshConversation(app, "codex", "T031")
    const route = `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/preview`
    const before = await api(app, route)
    expect(before.session?.status).not.toBe("running")
    const fixture = await prepareServerFixture(app, workspace, "T031")
    expect(fixture.dependencies.version).toBe("8.3.6")
    expect(fixture.dependencies.fileCount).toBeGreaterThan(0)
    expect(JSON.parse(fixture.files[0].content).scripts.dev).toBe("vite")
    expect(fixture.files[1].content).toContain("PLAYLIST_SERVER_T031")
    const after = await api(app, route)
    expect(after.session?.status).not.toBe("running")
    return "Proiectul Vite înghețat și markerul au fost scrise și recitite prin API-ul nativ; dependențele locale complete au fost copiate din cache, fără instalare sau pornire Preview."
  })
})
