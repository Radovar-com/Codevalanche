import { test, expect } from "../fixtures/installed"
import { api, expectFile, freshConversation, journey } from "../lib/user-journeys"

test("T025 @P2 — Scenariile independente primesc conversații reale distincte", async ({ app }, info) => {
  await journey(info, "Două pregătiri independente creează conversații diferite în același proiect de probă, fără resetarea fișierelor.", async () => {
    const first = await freshConversation(app, "codex", "T025")
    const marker = "T025_EXISTING_FILE_MUST_SURVIVE\n"
    await api(app, `/api/codevalanche/workspaces/${first.id}/files`, "PUT", {
      path: "isolation-T025.txt", content: marker, expectedPreviousContentSha256: "absent",
    })
    const second = await freshConversation(app, "codex", "T025")
    expect(first.id).toBe(second.id)
    expect(first.rootDir).toBe(second.rootDir)
    expect(first.conversationId).not.toBe(second.conversationId)
    await expectFile(app, first, "isolation-T025.txt", marker)
    await expectFile(app, second, "isolation-T025.txt", marker)
    const listed = await api(app, `/api/codevalanche/workspaces/${first.id}/conversations`)
    expect(listed.conversations.some((row: { id: string }) => row.id === first.conversationId)).toBe(true)
    expect(listed.conversations.some((row: { id: string }) => row.id === second.conversationId)).toBe(true)
    return "Aplicația a confirmat două conversații reale distincte în același proiect; nu a fost pornit un agent pentru această verificare de izolare."
  })
})
