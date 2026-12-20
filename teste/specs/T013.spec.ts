import { test, expect } from "../fixtures/installed"
import { closeIsGone, expectFile, ids, journey, writeTask } from "../lib/user-journeys"
import { captureRestorationProof, expectRestoredConversation } from "../lib/restored-conversation"

test("T013 @P1 — Close dispare stabil în mai puțin de 0,3 secunde", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "Close ascunde stabil fereastra în sub 300 ms, procesul încheie salvarea și conversația reapare după redeschidere.", async () => {
    const saved = await writeTask(app, "codex", "T013", "close.txt")
    const proof = await captureRestorationProof(app, saved)
    const started = Date.now()
    await app.page.getByTestId(ids.windowButton("close")).filter({ visible: true }).click({ noWaitAfter: true })
    await expect.poll(() => closeIsGone(app), { timeout: 300, intervals: [10] }).toBe(true)
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(300)
    const stableUntil = Date.now() + 500
    while (Date.now() < stableUntil && app.isRunning()) {
      expect(await closeIsGone(app)).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await app.waitForExit(30_000)
    expect(app.isRunning()).toBe(false)
    await app.restart()
    await expectRestoredConversation(app, proof)
    await expectFile(app, saved.workspace, "close.txt", saved.content)
    return `Close a dispărut stabil în ${elapsed} ms; procesul s-a închis și conversația/fișierul au fost restaurate.`
  })
})
