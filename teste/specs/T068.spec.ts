import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T068 @P2 — Claude Bypass permissions execută comanda fără aprobări", async ({ app }, info) => {
  test.setTimeout(210_000)
  await journey(info, "Claude Bypass permissions execută comanda fără aprobări; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "claude-code", "T068")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "claude-code", "T068", "bypassPermissions", 1, false, false))
    expect((await persisted(app, workspace, runIds[0]!, "claude-code", "bypassPermissions")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t068_1.txt", "PLAYLIST_T068_1\n")
    return "Claude Bypass permissions execută comanda fără aprobări; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
