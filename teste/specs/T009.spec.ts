import { test, expect } from "../fixtures/installed"
import { approveOnce, approvalCount, commandPrompt, expectFile, finish, freshConversation, journey, openConversation, selectHarness, selectPermission, send } from "../lib/user-journeys"

test("T009 @P1 — Întreabă afișează aprobarea și Permite reia agentul", async ({ app }, info) => {
  test.setTimeout(180_000)
  await journey(info, "Apare o aprobare reală pentru comandă; Permite o rezolvă și Codex încheie operația.", async () => {
    const workspace = await freshConversation(app, "codex", "T009")
    await openConversation(app, workspace); await selectHarness(app, "codex"); await selectPermission(app, "codex", "ask")
    const content = "PLAYLIST_T009_APPROVED\n"
    const runId = await send(app, workspace, commandPrompt("approval.txt", content))
    await approveOnce(app, runId)
    const result = await finish(app, runId, "codex")
    expect(approvalCount(result)).toBeGreaterThan(0)
    expect(result.state!.pendingApprovalIds).toHaveLength(0)
    await expectFile(app, workspace, "approval.txt", content)
    return "Cardul de aprobare real a apărut; după Permite, comanda a scris fișierul și tura s-a încheiat."
  })
})
