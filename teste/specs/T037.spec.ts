import { test } from "../fixtures/installed"
import { expectFile, journey, writeTask } from "../lib/user-journeys"
import { captureRestorationProof, expectRestoredConversation } from "../lib/restored-conversation"

test("T037 @P2 — Răspunsul exact și unic este păstrat după restart", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "Aceeași conversație păstrează promptul unic și exact un răspuns vizibil cu textul salvat, inclusiv când ID-ul optimist al mesajului se schimbă.", async () => {
    const saved = await writeTask(app, "codex", "T037", "restore-reply.txt")
    const proof = await captureRestorationProof(app, saved)
    await app.stop(); await app.waitForExit(30_000); await app.restart()
    await expectRestoredConversation(app, proof)
    await expectFile(app, saved.workspace, "restore-reply.txt", saved.content)
    return "Același proiect și aceeași conversație au restaurat automat promptul și unicul răspuns exact, fără navigare sau recreare."
  })
})
