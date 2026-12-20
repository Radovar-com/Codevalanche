import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T067 @P2 — Codex Acces complet execută comanda fără aprobări", async ({ app }, info) => {
  test.setTimeout(210_000)
  await journey(info, "Codex Acces complet execută comanda fără aprobări; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "codex", "T067")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "codex", "T067", ":danger-full-access", 1, false, false))
    expect((await persisted(app, workspace, runIds[0]!, "codex", ":danger-full-access")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t067_1.txt", "PLAYLIST_T067_1\n")
    return "Codex Acces complet execută comanda fără aprobări; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
