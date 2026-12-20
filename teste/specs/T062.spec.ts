import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

test("T062 @P2 — Claude Manual păstrează politica și continuă după Permite", async ({ app }, info) => {
  test.setTimeout(210_000)
  await journey(info, "Claude Manual păstrează politica și continuă după Permite; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "claude-code", "T062")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "claude-code", "T062", "manual", 1, true, false))
    expect((await persisted(app, workspace, runIds[0]!, "claude-code", "manual")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t062_1.txt", "PLAYLIST_T062_1\n")
    return "Claude Manual păstrează politica și continuă după Permite; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
