import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T065 @P2 — Claude Auto scrie prin editor fără aprobare manuală", async ({ app }, info) => {
  test.setTimeout(210_000)
  await journey(info, "Claude Auto scrie prin editor fără aprobare manuală; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "claude-code", "T065")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "claude-code", "T065", "auto", 1, false, true))
    expect((await persisted(app, workspace, runIds[0]!, "claude-code", "auto")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t065_1.txt", "PLAYLIST_T065_1\n")
    return "Claude Auto scrie prin editor fără aprobare manuală; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
