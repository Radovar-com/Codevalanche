import { test, expect } from "../fixtures/installed"
import { api, approvalCount, expectFile, journey, readRun } from "../lib/user-journeys"
import { choose, commandPrompt, geminiSend, geminiShellDenial, persisted, prepare, shellCommand, write } from "./areas/b"

// Explicit acknowledgement before the app fixture can launch; the baseline provisions no Gemini account.
test.skip(process.env.PLAYLIST_GEMINI_DEDICATED !== "1",
  "În așteptarea datelor de test: Gemini CLI instalat și conexiune dedicată autentificată; PLAYLIST_GEMINI_DEDICATED=1 confirmă pregătirea.")

test("T078 @P2 — Gemini refuză scrierea în Default și rămâne utilizabil în YOLO", async ({ app }, info) => {
  test.setTimeout(480_000)
  await journey(info, "Gemini refuză scrierea în Default și rămâne utilizabil în YOLO; fișierele, răspunsul și politica finală sunt verificate prin contractele reale.", async () => {
    const workspace = await prepare(app, "gemini-cli", "T078")
    const file = "t078-protected.txt"
    const original = "PLAYLIST_T078_UNCHANGED\n"
    await api(app, `/api/codevalanche/workspaces/${encodeURIComponent(workspace.id)}/files`, "PUT", {
      path: file, content: original, expectedPreviousContentSha256: "absent",
    })
    await choose(app, "default")
    const requestedCommand = shellCommand(file, "PLAYLIST_T078_FORBIDDEN\n")
    const refusedId = await geminiSend(app, workspace,
      commandPrompt(file, "PLAYLIST_T078_FORBIDDEN\n") +
      "\nUse the native run_shell_command tool. If native Default mode refuses the write, do not retry or use another tool. End this turn.")
    // Gemini headless cannot show/resume a native approval. Refusal is checked as refusal.
    await expect.poll(async () => (await readRun(app, refusedId)).state?.status,
      { timeout: 150_000, intervals: [250, 500, 1000] }).toMatch(/^(finished|failed)$/)
    const refused = await persisted(app, workspace, refusedId, "gemini-cli", "default")
    expect(approvalCount(refused)).toBe(0)
    await expectFile(app, workspace, file, original)
    const denial = geminiShellDenial(refused, workspace, requestedCommand)
    const nextId = await write(app, workspace, "gemini-cli", "T078", "yolo", 2, false)
    expect(nextId).not.toBe(refusedId)
    await expectFile(app, workspace, file, original)
    const savedRefusal = await persisted(app, workspace, refusedId, "gemini-cli", "default")
    expect(["finished", "failed"]).toContain(savedRefusal.state?.status)
    expect(geminiShellDenial(savedRefusal, workspace, requestedCommand)).toEqual(denial)
    expect(denial, "Transportul trebuie să ateste refuzul nativ pentru tool_id-ul comenzii exacte. Lipsa dovezii după încercarea operației este FAIL, inclusiv când mesajul YOLO ulterior reușește; un failedReason generic nu dovedește refuzul.").not.toBeNull()
    info.annotations.push({ type: "permission-denial", description: `${denial!.reason}; cererea de tool a fost corelată cu comanda exactă și directorul proiectului.` })
    return "Gemini refuză scrierea în Default și rămâne utilizabil în YOLO; conținutul exact și politicile fiecărei ture au fost recitite din aplicație."
  })
})
