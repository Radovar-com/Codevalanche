import { test, expect } from "../fixtures/installed"
import { api, expectFile, ids, journey, readRun, send } from "../lib/user-journeys"
import { choose, commandPrompt, persisted, policy, prepare, write } from "./areas/b"
import { admittedPolicy } from "./areas/b-policy.mjs"

test("T077 @P2 — Claude Refuză păstrează fișierul și permite următorul mesaj", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Claude Refuză păstrează fișierul și permite următorul mesaj; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "claude-code", "T077")
    const value = "manual"
    const file = "t077-deny.txt"
    const original = "PLAYLIST_T077_UNCHANGED\n"
    await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/files`, "PUT", {
      path: file, content: original, expectedPreviousContentSha256: "absent",
    })
    await expectFile(app, workspace, file, original)
    await choose(app, value)
    const deniedId = await send(app, workspace,
      commandPrompt(file, "PLAYLIST_T077_FORBIDDEN\n") +
      "\nIf permission is denied, do not retry, use another tool, or change any file. End this turn.")
    await expect.poll(async () => (await readRun(app, deniedId)).state?.pendingApprovalIds.length,
      { timeout: 60_000, intervals: [250, 500] }).toBeGreaterThan(0)
    const waiting = await readRun(app, deniedId)
    expect(waiting.state?.status).toBe("waiting_approval")
    expect(admittedPolicy(waiting)).toEqual(policy("claude-code", value))
    const approvalId = waiting.state?.pendingApprovalIds[0]
    expect(approvalId).toBeTruthy()
    await expect(app.page.getByTestId(ids.approvalCard)).toBeVisible()
    // Actual Romanian/English control; this button has no data-testid yet.
    const deny = app.page.getByRole("button", { name: /^(?:Refuză|Deny)$/u }).filter({ visible: true })
    await expect(deny).toHaveCount(1)
    await deny.click()
    await expect.poll(async () => (await readRun(app, deniedId)).state?.status,
      { timeout: 150_000, intervals: [250, 500, 1000] }).toMatch(/^(finished|failed)$/)
    const denied = await persisted(app, workspace, deniedId, "claude-code", value)
    expect(denied.events?.some(event => event.kind === "approval.rejected" && !!event.payload
      && typeof event.payload === "object" && "approvalId" in event.payload && event.payload.approvalId === approvalId)).toBe(true)
    await expectFile(app, workspace, file, original)
    // Another manual approval must be possible; the denied child must release the conversation.
    const nextId = await write(app, workspace, "claude-code", "T077", value, 2, true)
    expect(nextId).not.toBe(deniedId)
    await expectFile(app, workspace, file, original)
    const savedDenied = await persisted(app, workspace, deniedId, "claude-code", value)
    expect(["finished", "failed"]).toContain(savedDenied.state?.status)
    return "Claude Refuză păstrează fișierul și permite următorul mesaj; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
