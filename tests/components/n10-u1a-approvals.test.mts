// n10 U1a (K13, U1a.2 h): the card of an action nobody knows the outcome of, mounted in real Chromium,
// in Romanian. The data is what S3's read-only route `GET …/projects/approvals` gives (`openActions`); a
// card is built only from the recorded `action` (RV1 M3), never from the agent's words.
import test from "node:test"
import assert from "node:assert/strict"
import { mountU1a } from "../_helpers/n10U1aMount.mts"
import { codevalancheStudioOwnerApprovalCount } from "../../app/studio/_components/codevalancheStudioOwnerApprovalsModel.ts"

const posts = async (page: any, count = 1) => page.waitForFunction((n: number) => (window as any).__posts.length >= n, count, { timeout: 10_000 })
  .then(() => page.evaluate(() => (window as any).__posts))

// n10 NATIV / B2-curat 0003b (regula nativă): the app's own push card is deleted. A push on "ask" gets the
// CLI's own card in the conversation; a request row an older app's git guard left is never shown, and the
// route no longer sends any. Only the card of an action nobody knows the outcome of stays.
test("n10_nativ_regula_nativa_no_app_push_card_in_decisions", async t => {
  const old = { requestId: "r1", kind: "git_push", target: "https://github.com/radovar/magazin.git",
    action: { kind: "git_push", repository: "C:/magazin", push_url: "https://github.com/radovar/magazin.git", force: false,
      updates: [{ source: "3f2a9c1d7e4b5a6c8d9e0f1a2b3c4d5e6f7a8b9c", destination: "refs/heads/main", old: "" }] } }
  const { page } = await mountU1a(t, { tasks: [], approvals: { requests: [old], openActions: [] } as object })
  await page.getByTestId("decisions-empty").waitFor()
  assert.equal(await page.getByTestId("owner-approval").count(), 0, "regula nativă: niciun card de push al aplicației")
  assert.doesNotMatch(await page.getByTestId("sidebar-decisions").innerText(), /Agentul vrea să trimită cod/)
})

// RV1 A4: "Try again" did what "It didn't happen" does on the server, so it is no longer offered.
test("n10_u1a_07_unknown_action_card_two_choices", async t => {
  const unknown = (from: object | null) => ({ actionId: "x1", kind: "harness_command", target: "supabase.change", state: "unknown", from,
    action: { kind: "harness_command", repository: "", command: "supabase.change {\"commandPreview\":\"drop table x\",\"method\":\"supabase.change\"}", target: null } })
  for (const verdict of ["done", "not_done"]) {
    const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [unknown({ coordinator: false, title: "Baza de date" })] } })
    const card = page.getByTestId("owner-unknown-action")
    await card.waitFor()
    const text = await card.innerText()
    assert.match(text, /Nu se știe dacă s-a făcut/)
    assert.match(text, /De la agentul „Baza de date”\./)
    assert.match(text, /Aplicația nu o repetă singură\./)
    assert.equal(await card.getByTestId("owner-approval-command").innerText(), "supabase.change {\"commandPreview\":\"drop table x\",\"method\":\"supabase.change\"}")
    assert.deepEqual(await card.locator("[data-verdict]").evaluateAll(els => els.map(e => [e.getAttribute("data-verdict"), e.textContent])),
      [["done", "S-a făcut"], ["not_done", "Nu s-a făcut"]])
    assert.equal(await page.locator("[disabled], [aria-disabled=true]").count(), 0)
    await card.locator(`[data-verdict="${verdict}"]`).click()
    const sent = await posts(page)
    assert.deepEqual(sent.map((p: any) => p.body), [{ action: "external_action_settle", actionId: "x1", verdict }])
  }
  // Who it came from (RV1 r3-3), as the app has it; an action still running is not asked about.
  const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [
    { ...unknown({ coordinator: true, title: null }), actionId: "x2" }, { ...unknown(null), actionId: "x3" },
    { ...unknown({ coordinator: false, title: null }), actionId: "x4" }, { ...unknown(null), actionId: "x5", state: "pending" }] } })
  const cards = page.getByTestId("owner-unknown-action")
  await cards.first().waitFor()
  assert.equal(await cards.count(), 3)
  assert.match(await cards.nth(0).innerText(), /De la Coordonator\./)
  assert.match(await cards.nth(1).innerText(), /Dintr-o conversație fără proiect\./)
  assert.match(await cards.nth(2).innerText(), /De la un agent al proiectului\./)
})

// An update the Coordinator may not have got: opening "Waiting on you" or a new read of it tells nothing again; the press does, once.
test("an unconfirmed update is told again only when the owner presses", async t => {
  const card = (id: string, kind: string) => ({ id, kind, eventCount: 2, createdAt: "2026-12-22T10:00:00.000Z", from: ["Facturi"] })
  const approvals = { openActions: [], ownerCards: [card("1", "delivery_unconfirmed"), card("4", "delivery_unconfirmed")] }
  assert.equal(codevalancheStudioOwnerApprovalCount(approvals as never), 2, "the button says they wait before the list is opened")
  const { page, errors } = await mountU1a(t, { tasks: [], approvals, panel: true })
  const shown = page.getByTestId("owner-wake-card")
  const open = async () => { await page.getByTestId("coordinator-decisions-toggle").click(); await shown.first().waitFor() }
  await open()
  await page.evaluate(copy => (window as any).__setApprovals(copy), structuredClone(approvals))
  await page.keyboard.press("Escape")
  await shown.first().waitFor({ state: "detached" })
  await open()
  assert.equal(await shown.count(), 2)
  assert.deepEqual(await page.evaluate(() => (window as any).__posts), [], "opened twice and read again: nothing is sent")
  await shown.first().getByTestId("owner-wake-retry").click()
  assert.deepEqual((await posts(page)).map((post: any) => post.url), ["/api/codevalanche/workspaces/w1/projects/owner-cards/1/retry"])
  assert.deepEqual(errors, [])
})

// Each failed try makes a new card with a new id: the app's own try is once per update, not once per card.
test("the app tries a failed update again by itself once; the card its try leaves waits for the owner", async t => {
  const card = (id: string, extra: object = {}) => ({ id, kind: "wake_failed", eventCount: 2, createdAt: "2026-12-23T10:00:00.000Z", ...extra })
  const approvals = (...ownerCards: object[]) => ({ openActions: [], ownerCards })
  assert.equal(codevalancheStudioOwnerApprovalCount(approvals(card("1")) as never), 0)
  assert.equal(codevalancheStudioOwnerApprovalCount(approvals(card("2", { retried: true })) as never), 1, "the button says it waits")
  const { page, errors } = await mountU1a(t, { tasks: [], approvals: approvals(card("1")) })
  const url = (id: string) => `/api/codevalanche/workspaces/w1/projects/owner-cards/${id}/retry`
  assert.deepEqual((await posts(page)).map((post: any) => post.url), [url("1")])
  const shown = page.getByTestId("owner-wake-card")
  for (const id of ["2", "3"]) {
    await page.evaluate(copy => (window as any).__setApprovals(copy), approvals(card(id, { retried: true })))
    await shown.first().waitFor()
  }
  assert.equal(await shown.count(), 1)
  assert.deepEqual(await page.evaluate(() => (window as any).__posts.length), 1, "no try of the app's own on what it already tried")
  await shown.getByTestId("owner-wake-retry").click()
  assert.deepEqual((await posts(page, 2)).map((post: any) => post.url), [url("1"), url("3")])
  assert.deepEqual(errors, [])
})

// S3's reasons why Undo is withdrawn (0036, 0037) are said in words on the merge line.
test("n10_u1a_s3_undo_withdrawn_says_the_journal_reason", async t => {
  const { u1aTask } = await import("../_helpers/n10U1aMount.mts")
  const delivered = (reason: string) => ({ state: "delivered", branch: "b", target: "main", undo: { offered: false, reason } })
  const { page } = await mountU1a(t, { tasks: [u1aTask("a1", "Antetul", delivered("journal_unreadable"), null), u1aTask("a2", "Plata", delivered("maybe_pushed"), null)] })
  const first = page.getByTestId("agent-a1").getByTestId("agent-merge"), second = page.getByTestId("agent-a2").getByTestId("agent-merge")
  await first.waitFor(); await second.waitFor()
  assert.equal(await page.getByTestId("agent-merge-undo").count(), 0)
  assert.match(await first.innerText(), /lista push-urilor aprobate nu poate fi citită acum/)
  assert.match(await second.innerText(), /un push aprobat poate să fi trimis deja această unire/)
})

// RV1-U1a F2 and RV1-S3 D3 made S3's notices sentences. NATIVE RULE (Maintainer, 15 Nov 2026): the agent works
// as in its CLI and the app adds no approvals of its own. RETIRED HERE: the approval matrix's "not
// demonstrated", the git guard's blocked push and S3b's MCP notices as sentences in DECIDE.
test("n10_u1a_s3_notices_of_app_side_gates_are_not_shown", async t => {
  const ownerNotices = [
    { seq: 21, kind: "autonomy.profile_undemonstrated", atMs: 1, harnessId: "codex", cliVersion: "0.50.0", requestedMode: "autonomous", grantedMode: "controlled", reason: "profile_not_demonstrated_for_version" },
    { seq: 22, kind: "autonomy.agent_not_started_undemonstrated", atMs: 2, harnessId: "codex", cliVersion: null, requestedMode: "controlled", reason: "cli_version_unknown" },
    { seq: 23, kind: "autonomy.agent_push_blocked", atMs: 3, harnessId: "codex", reason: "guard_undelivered" },
    { seq: 24, kind: "autonomy.mcp_unguarded", atMs: 4, harnessId: "codex", grantedMode: "autonomous", reason: "mcp_tools_not_shown_to_ask", needsAnswer: false },
    { seq: 25, kind: "autonomy.mcp_unguarded", atMs: 5, harnessId: "codex", grantedMode: "autonomous", reason: "mcp_tools_ask_owner", needsAnswer: false },
    { seq: 26, kind: "autonomy.mcp_unguarded", atMs: 6, harnessId: "codex", grantedMode: "autonomous", reason: "something_newer", needsAnswer: false },
    // Integrator, 14 Nov: an agent started with its MCP off (Gemini `mcp: "off"`, S3b 0010).
    { seq: 27, kind: "autonomy.mcp_unguarded", atMs: 7, harnessId: "gemini-cli", grantedMode: "autonomous", reason: "mcp_tools_off", needsAnswer: false },
  ]
  const { page } = await mountU1a(t, { tasks: [], overview: { ownerNotices } })
  await page.getByTestId("decisions-empty").waitFor()
  assert.equal(await page.getByTestId("decision-notice").count(), 0, "no notice of a gate")
  const text = await page.getByTestId("sidebar-decisions").innerText()
  assert.doesNotMatch(text, /verificat|push-ul e oprit|MCP/)
})

test("n10_u1a_05_approval_keys_exist_in_17_locales", async () => {
  const { CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS } = await import("../../lib/localization/codevalancheStudioCoordinatorLocaleKeys.ts")
  const fresh = CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS.filter((key: string) => /^studio\.coordinator\.(approvalCard|unknownActionCard)\.|undoReason\.(journal_unreadable|maybe_pushed)$|notice\.(profileUndemonstrated|agentNotStartedUndemonstrated|agentPushBlocked|mcpUnguarded|mcpAskOwner|mcpOff)$/.test(key))
  assert.equal(fresh.length, 35) // B1-curat: the 5 read-only mark keys are deleted; + approvalCard.addressUnreadable (S30-UI 0002), prePushHook + prePushHookUnreadable (S30-UI 0003), checkTitle/checkRuns/checkOnce (n10 U1b.2 on "ask"); B2-curat 0003; setupTitle/setupNewCopies (U-2 p9, G3b-F1)
  for (const locale of ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ro", "ru", "ta", "tr", "vi", "zhHans", "zhHant"]) {
    const module = await import(`../../lib/localization/bundles/${locale}Coordinator.ts`)
    const messages = Object.values(module).find(value => value && typeof value === "object") as Record<string, unknown>
    assert.deepEqual(fresh.filter((key: string) => typeof messages[key] !== "string" || !(messages[key] as string).trim()), [], locale)
  }
})

// The read-only route, read strictly: only `openActions` of an `ok` answer (an older app's `requests`, the
// deleted push card's, are not read); an app without the route (before S3) or a refusal shows nothing, and
// nothing is ever posted.
test("n10_u1a_approvals_are_read_only_from_the_read_only_route", async () => {
  const { fetchCodevalancheStudioOwnerApprovals, readCodevalancheStudioOwnerApprovals } = await import("../../app/studio/_components/codevalancheStudioOwnerApprovalsModel.ts")
  assert.equal(readCodevalancheStudioOwnerApprovals({ requests: [] }), null)
  assert.deepEqual(readCodevalancheStudioOwnerApprovals({ ok: true, requests: [{ requestId: "r1" }, "x"], openActions: null, toolMarks: ["mcp__docs__read"] }),
    { openActions: [] }, "an older app's requests and toolMarks are not read")
  const calls: Array<[string, RequestInit | undefined]> = []
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async (url: string, init?: RequestInit) => { calls.push([url, init]); return new Response(JSON.stringify({ ok: true, openActions: [] }), { status: 200 }) }) as typeof fetch
    assert.deepEqual(await fetchCodevalancheStudioOwnerApprovals("w 1"), { openActions: [] })
    globalThis.fetch = (async (url: string, init?: RequestInit) => { calls.push([url, init]); return new Response("", { status: 405 }) }) as typeof fetch
    assert.equal(await fetchCodevalancheStudioOwnerApprovals("w 1"), null)
  } finally { globalThis.fetch = original }
  assert.deepEqual(calls.map(([url, init]) => [url, init?.method ?? "GET"]), [["/api/codevalanche/workspaces/w%201/projects/approvals", "GET"], ["/api/codevalanche/workspaces/w%201/projects/approvals", "GET"]])
})

// n10-NATIV B1-curat: the read-only mark is deleted with the runtime's own marks. A harness MCP tool's
// card is the harness's card as it came: no "It only reads" button, no mark word read from the runtime,
// no read-only list in the project settings, and none of the mark's words left in any locale.
test("n10_nativ_no_read_only_mark_on_a_harness_mcp_tool_card", async () => {
  const { findCodevalancheAgentStudioPendingApproval: find } = await import("../../lib/agent/codevalancheAgentStudioPendingApproval.ts")
  const card = find({ pendingApprovalIds: ["a1"], toolCalls: [] } as never,
    [{ kind: "approval.requested", payload: { approvalId: "a1", scope: "remote.execute", nativeRequest: { method: "mcp__docs__read_page", ownerApproval: true, readOnlyMarkWorks: true } } }] as never) as Record<string, unknown> | null
  assert.ok(card, "the harness's card is shown")
  assert.equal("harnessMcpTool" in card!, false, JSON.stringify(card))
  assert.equal("readOnlyMarkWorks" in card!, false, JSON.stringify(card))
  const { readFileSync, existsSync } = await import("node:fs")
  const decisions = readFileSync(new URL("../../app/studio/_components/CodevalancheStudioSidebarDecisions.tsx", import.meta.url), "utf8")
  for (const word of ["decision-mark-read-only", "tool_mark_read_only", "readOnlyMarkWorks"]) assert.equal(decisions.includes(word), false, word)
  assert.equal(existsSync(new URL("../../app/studio/_components/project-settings/ProjectSettingsReadOnlyTools.tsx", import.meta.url)), false)
  const gone = ["studio.coordinator.approvalCard.markReadOnly", "studio.coordinator.approvalCard.markedReadOnly", "studio.coordinator.approvalCard.markConfirmTitle",
    "studio.coordinator.approvalCard.markConfirmText", "studio.coordinator.approvalCard.markConfirmAction", "studio.projectSettings.window.readOnlyToolsTitle",
    "studio.projectSettings.window.readOnlyToolsHint", "studio.projectSettings.window.readOnlyToolsRemove", "studio.projectSettings.window.readOnlyToolsFailed"]
  for (const locale of ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ro", "ru", "ta", "tr", "vi", "zhHans", "zhHant"]) {
    for (const bundle of ["Coordinator", "ProjectSettingsWindow"]) {
      const module = await import(`../../lib/localization/bundles/${locale}${bundle}.ts`)
      const words = Object.values(module).find(value => value && typeof value === "object") as Record<string, unknown>
      assert.deepEqual(gone.filter(key => key in words), [], `${locale}${bundle}`)
    }
  }
})
