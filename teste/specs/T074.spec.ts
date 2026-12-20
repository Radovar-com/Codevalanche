import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T074 @P2 — Claude revine din Bypass la Manual fără permisii vechi", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Claude revine din Bypass la Manual fără permisii vechi; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "claude-code", "T074")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "claude-code", "T074", "bypassPermissions", 1, false, false))
    runIds.push(await write(app, workspace, "claude-code", "T074", "manual", 2, true, false))
    expect(new Set(runIds).size).toBe(2)
    expect((await persisted(app, workspace, runIds[0]!, "claude-code", "bypassPermissions")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t074_1.txt", "PLAYLIST_T074_1\n")
    expect((await persisted(app, workspace, runIds[1]!, "claude-code", "manual")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t074_2.txt", "PLAYLIST_T074_2\n")
    return "Claude revine din Bypass la Manual fără permisii vechi; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
