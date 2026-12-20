import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T080 @P2 — Claude Auto revine după o tură Manual în aceeași conversație", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Claude Auto revine după o tură Manual în aceeași conversație; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "claude-code", "T080")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "claude-code", "T080", "auto", 1, false, true))
    runIds.push(await write(app, workspace, "claude-code", "T080", "manual", 2, true, false))
    runIds.push(await write(app, workspace, "claude-code", "T080", "auto", 3, false, true))
    expect(new Set(runIds).size).toBe(3)
    expect((await persisted(app, workspace, runIds[0]!, "claude-code", "auto")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t080_1.txt", "PLAYLIST_T080_1\n")
    expect((await persisted(app, workspace, runIds[1]!, "claude-code", "manual")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t080_2.txt", "PLAYLIST_T080_2\n")
    expect((await persisted(app, workspace, runIds[2]!, "claude-code", "auto")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t080_3.txt", "PLAYLIST_T080_3\n")
    return "Claude Auto revine după o tură Manual în aceeași conversație; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
