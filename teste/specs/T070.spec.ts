import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T070 @P2 — Codex schimbă Întreabă în Acces complet la următorul mesaj", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Codex schimbă Întreabă în Acces complet la următorul mesaj; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "codex", "T070")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "codex", "T070", ":read-only", 1, true, false))
    runIds.push(await write(app, workspace, "codex", "T070", ":danger-full-access", 2, false, false))
    expect(new Set(runIds).size).toBe(2)
    expect((await persisted(app, workspace, runIds[0]!, "codex", ":read-only")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t070_1.txt", "PLAYLIST_T070_1\n")
    expect((await persisted(app, workspace, runIds[1]!, "codex", ":danger-full-access")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t070_2.txt", "PLAYLIST_T070_2\n")
    return "Codex schimbă Întreabă în Acces complet la următorul mesaj; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
