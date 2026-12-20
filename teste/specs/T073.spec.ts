import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T073 @P2 — Codex revine din Acces complet la Întreabă fără permisii vechi", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Codex revine din Acces complet la Întreabă fără permisii vechi; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "codex", "T073")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "codex", "T073", ":danger-full-access", 1, false, false))
    runIds.push(await write(app, workspace, "codex", "T073", ":read-only", 2, true, false))
    expect(new Set(runIds).size).toBe(2)
    expect((await persisted(app, workspace, runIds[0]!, "codex", ":danger-full-access")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t073_1.txt", "PLAYLIST_T073_1\n")
    expect((await persisted(app, workspace, runIds[1]!, "codex", ":read-only")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t073_2.txt", "PLAYLIST_T073_2\n")
    return "Codex revine din Acces complet la Întreabă fără permisii vechi; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
