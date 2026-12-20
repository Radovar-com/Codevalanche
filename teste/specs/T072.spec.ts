import { test, expect } from "../fixtures/installed"
import { journey } from "../lib/user-journeys"
import { persisted, prepare, readGeminiMarker, write } from "./areas/b"

// Explicit acknowledgement before the app fixture can launch; the baseline provisions no Gemini account.
test.skip(process.env.PLAYLIST_GEMINI_DEDICATED !== "1",
  "În așteptarea datelor de test: Gemini CLI instalat și conexiune dedicată autentificată; PLAYLIST_GEMINI_DEDICATED=1 confirmă pregătirea.")

test("T072 @P2 — Gemini schimbă Default în YOLO în aceeași conversație", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Gemini schimbă Default în YOLO în aceeași conversație; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "gemini-cli", "T072")
    const first = await readGeminiMarker(app, workspace, "T072", 1)
    const second = await write(app, workspace, "gemini-cli", "T072", "yolo", 2, false)
    expect(second).not.toBe(first)
    expect((await persisted(app, workspace, first, "gemini-cli", "default")).state?.status).toBe("finished")
    return "Gemini schimbă Default în YOLO în aceeași conversație; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
