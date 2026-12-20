import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T064 @P2 — Codex Approve for me execută operația sigură fără card", async ({ app }, info) => {
  test.setTimeout(210_000)
  await journey(info, "Codex Approve for me execută operația sigură fără card; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "codex", "T064")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "codex", "T064", ":workspace", 1, false, false))
    expect((await persisted(app, workspace, runIds[0]!, "codex", ":workspace")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t064_1.txt", "PLAYLIST_T064_1\n")
    return "Codex Approve for me execută operația sigură fără card; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
