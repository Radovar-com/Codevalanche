import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, write } from "./areas/b"

// Explicit acknowledgement before the app fixture can launch; the baseline provisions no Gemini account.
test.skip(process.env.PLAYLIST_GEMINI_DEDICATED !== "1",
  "În așteptarea datelor de test: Gemini CLI instalat și conexiune dedicată autentificată; PLAYLIST_GEMINI_DEDICATED=1 confirmă pregătirea.")

test("T069 @P2 — Gemini YOLO execută comanda fără aprobări", async ({ app }, info) => {
  test.setTimeout(210_000)
  await journey(info, "Gemini YOLO execută comanda fără aprobări; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "gemini-cli", "T069")
    const runIds: string[] = []
    runIds.push(await write(app, workspace, "gemini-cli", "T069", "yolo", 1, false, false))
    expect((await persisted(app, workspace, runIds[0]!, "gemini-cli", "yolo")).state?.status).toBe("finished")
    await expectFile(app, workspace, "t069_1.txt", "PLAYLIST_T069_1\n")
    return "Gemini YOLO execută comanda fără aprobări; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
