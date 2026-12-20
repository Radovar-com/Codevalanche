import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T061 @P2 — Codex Întreabă păstrează politica și continuă după Permite", async ({ app }, info) => {
  test.setTimeout(210_000)
  await journey(info, "Codex Întreabă păstrează politica și continuă după Permite; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "codex", "T061")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "codex", "T061", ":read-only", 1, true, false))
    expect((await persisted(app, workspace, runIds[0]!, "codex", ":read-only")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t061_1.txt", "PLAYLIST_T061_1\n")
    return "Codex Întreabă păstrează politica și continuă după Permite; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
