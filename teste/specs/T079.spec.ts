import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T079 @P2 — Codex Approve for me revine după o tură Întreabă", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Codex Approve for me revine după o tură Întreabă; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "codex", "T079")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "codex", "T079", ":workspace", 1, false, false))
    runIds.push(await write(app, workspace, "codex", "T079", ":read-only", 2, true, false))
    runIds.push(await write(app, workspace, "codex", "T079", ":workspace", 3, false, false))
    expect(new Set(runIds).size).toBe(3)
    expect((await persisted(app, workspace, runIds[0]!, "codex", ":workspace")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t079_1.txt", "PLAYLIST_T079_1\n")
    expect((await persisted(app, workspace, runIds[1]!, "codex", ":read-only")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t079_2.txt", "PLAYLIST_T079_2\n")
    expect((await persisted(app, workspace, runIds[2]!, "codex", ":workspace")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t079_3.txt", "PLAYLIST_T079_3\n")
    return "Codex Approve for me revine după o tură Întreabă; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
