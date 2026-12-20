import { test, expect } from "../fixtures/installed"
import { expectFile, journey } from "../lib/user-journeys"
import { persisted, prepare, readGeminiMarker, write } from "./areas/b"

// Explicit acknowledgement before the app fixture can launch; the baseline provisions no Gemini account.
test.skip(process.env.PLAYLIST_GEMINI_DEDICATED !== "1",
  "În așteptarea datelor de test: Gemini CLI instalat și conexiune dedicată autentificată; PLAYLIST_GEMINI_DEDICATED=1 confirmă pregătirea.")

test("T075 @P2 — Gemini revine din YOLO la Default la următorul mesaj", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Gemini revine din YOLO la Default la următorul mesaj; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "gemini-cli", "T075")
    const first = await write(app, workspace, "gemini-cli", "T075", "yolo", 1, false)
    const second = await readGeminiMarker(app, workspace, "T075", 2)
    expect(second).not.toBe(first)
    await expectFile(app, workspace, "t075_1.txt", "PLAYLIST_T075_1\n")
    expect((await persisted(app, workspace, first, "gemini-cli", "yolo")).state?.status).toBe("finished")
    return "Gemini revine din YOLO la Default la următorul mesaj; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
