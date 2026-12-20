import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

// Explicit acknowledgement before the app fixture can launch; the baseline provisions no Gemini account.
test.skip(process.env.PLAYLIST_GEMINI_DEDICATED !== "1",
  "În așteptarea datelor de test: Gemini CLI instalat și conexiune dedicată autentificată; PLAYLIST_GEMINI_DEDICATED=1 confirmă pregătirea.")

test("T066 @P2 — Gemini Auto-edit scrie prin editor și păstrează modul nativ", async ({ app }, info) => {
  test.setTimeout(210_000)
  await journey(info, "Gemini Auto-edit scrie prin editor și păstrează modul nativ; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "gemini-cli", "T066")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "gemini-cli", "T066", "auto_edit", 1, false, true))
    expect((await persisted(app, workspace, runIds[0]!, "gemini-cli", "auto_edit")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t066_1.txt", "PLAYLIST_T066_1\n")
    return "Gemini Auto-edit scrie prin editor și păstrează modul nativ; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
