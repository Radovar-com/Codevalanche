import { test } from "../fixtures/installed"
import { journey } from "../lib/user-journeys"
import { prepare, readGeminiMarker } from "./areas/b"

// Explicit acknowledgement before the app fixture can launch; the baseline provisions no Gemini account.
test.skip(process.env.PLAYLIST_GEMINI_DEDICATED !== "1",
  "În așteptarea datelor de test: Gemini CLI instalat și conexiune dedicată autentificată; PLAYLIST_GEMINI_DEDICATED=1 confirmă pregătirea.")

test("T063 @P2 — Gemini Default citește fără modificări și păstrează politica nativă", async ({ app }, info) => {
  test.setTimeout(210_000)
  await journey(info, "Gemini Default citește fără modificări și păstrează politica nativă; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "gemini-cli", "T063")
    await readGeminiMarker(app, workspace, "T063", 1)
    return "Gemini Default citește fără modificări și păstrează politica nativă; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
