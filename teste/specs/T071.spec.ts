import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T071 @P2 — Claude schimbă Manual în Bypass la următorul mesaj", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Claude schimbă Manual în Bypass la următorul mesaj; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "claude-code", "T071")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "claude-code", "T071", "manual", 1, true, false))
    runIds.push(await write(app, workspace, "claude-code", "T071", "bypassPermissions", 2, false, false))
    expect(new Set(runIds).size).toBe(2)
    expect((await persisted(app, workspace, runIds[0]!, "claude-code", "manual")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t071_1.txt", "PLAYLIST_T071_1\n")
    expect((await persisted(app, workspace, runIds[1]!, "claude-code", "bypassPermissions")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t071_2.txt", "PLAYLIST_T071_2\n")
    return "Claude schimbă Manual în Bypass la următorul mesaj; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
