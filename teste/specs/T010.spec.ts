import { test, expect } from "../fixtures/installed"
import { approveOnce, approvalCount, commandPrompt, expectFile, finish, freshConversation, journey, openConversation, permissionId, recordedPermission, selectHarness, selectPermission, send } from "../lib/user-journeys"
import { withPermissionsWitness } from "./helpers/permissions-witness"

test("T010 @P1 — Schimbarea permisiunii se aplică următorului mesaj", async ({ app }, info) => {
  test.setTimeout(180_000)
  await withPermissionsWitness(app.page, info, () => journey(info, "În aceeași conversație, Întreabă cere aprobare, iar mesajul de după Acces complet folosește modul nou fără aprobare.", async () => {
    const workspace = await freshConversation(app, "codex", "T010")
    await openConversation(app, workspace); await selectHarness(app, "codex"); await selectPermission(app, "codex", "ask")
    const first = await send(app, workspace, commandPrompt("mode-ask.txt", "PLAYLIST_T010_ASK\n"))
    await approveOnce(app, first)
    const asked = await finish(app, first, "codex")
    expect(recordedPermission(asked)).toBe(permissionId("codex", "ask"))
    await selectPermission(app, "codex", "full")
    const second = await send(app, workspace, commandPrompt("mode-full.txt", "PLAYLIST_T010_FULL\n"))
    const full = await finish(app, second, "codex")
    expect(full.state!.workspace?.conversationId).toBe(workspace.conversationId)
    expect(recordedPermission(full)).toBe(permissionId("codex", "full"))
    expect(approvalCount(full)).toBe(0)
    await expectFile(app, workspace, "mode-full.txt", "PLAYLIST_T010_FULL\n")
    return "Ambele ture aparțin aceleiași conversații; a doua a primit Acces complet și s-a încheiat fără aprobare."
  }))
})
