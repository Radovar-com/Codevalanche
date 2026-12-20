import { test } from "../fixtures/installed"
import { expectFile, journey, writeTask } from "../lib/user-journeys"
import { captureRestorationProof, expectRestoredConversation } from "../lib/restored-conversation"

test("T012 @P1 — Redeschiderea păstrează conversația și proiectul ales", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "După oprire completă și redeschidere, proiectul ales și mesajele conversației sunt păstrate.", async () => {
    const saved = await writeTask(app, "codex", "T012", "restart.txt")
    const proof = await captureRestorationProof(app, saved)
    await app.stop(); await app.waitForExit(30_000); await app.restart()
    await expectRestoredConversation(app, proof)
    await expectFile(app, saved.workspace, "restart.txt", saved.content)
    return "După redeschiderea EXE-ului, același proiect, conversația, mesajul și fișierul sunt păstrate."
  })
})
