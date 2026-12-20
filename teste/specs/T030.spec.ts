import { test } from "../fixtures/installed"
import { expectFile, journey, writeTask } from "../lib/user-journeys"
import { captureRestorationProof, expectRestoredConversation } from "../lib/restored-conversation"

test("T030 @P2 — Restaurarea reală este verificată fără a cere un redirect în URL", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "După restart, proiectul și aceeași conversație sunt afișate automat, cu mesajele, răspunsul exact și fișierul păstrate, indiferent de query-ul URL.", async () => {
    const saved = await writeTask(app, "codex", "T030", "restore-props.txt")
    const proof = await captureRestorationProof(app, saved)
    await app.stop(); await app.waitForExit(30_000); await app.restart()
    await expectRestoredConversation(app, proof)
    await expectFile(app, saved.workspace, "restore-props.txt", saved.content)
    return "Proiectul, conversația selectată, mesajul și răspunsul salvat au fost restaurate automat; robotul nu a navigat și nu a recreat conversația."
  })
})
