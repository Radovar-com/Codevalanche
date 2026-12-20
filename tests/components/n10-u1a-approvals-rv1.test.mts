// n10 U1a, RV1 on the approval part (RV1-U1a.md, "Partea de aprobare"): A1 the folder a yes is bound to,
// A5 "Forced" on the card of an unknown action (A3's read-only mark is deleted, B1-curat),
// A6 a harness MCP call as server · tool and its arguments, A7 characters that would hide part of a
// command. Mounted in real Chromium, in Romanian. `U1A_SOURCE_REVISION` mounts the cards as they were.
import test from "node:test"
import assert from "node:assert/strict"
import { mountU1a } from "../_helpers/n10U1aMount.mts"

const revision = process.env.U1A_SOURCE_REVISION || undefined
// n10 NATIV / B2-curat 0003b: the app's push card is deleted; what it drew stays on the card of an action
// nobody knows the outcome of (an older build's row), so these read that card.
const raw = (id: string, repository: string, args: string[]) => ({ actionId: id, kind: "git_raw", state: "unknown", from: null,
  action: { kind: "git_raw", repository, subcommand: "push", arguments: args } })
const within = async (page: any, id: string, card: string) => {
  for (const box of await page.getByTestId(id).evaluateAll((els: Element[], c: string) => els.map(e => {
    const outer = e.closest(`[data-testid=${c}]`)!.getBoundingClientRect(), own = e.getBoundingClientRect()
    return [e.scrollWidth <= e.clientWidth, own.right <= outer.right + 0.5]
  }), card)) assert.deepEqual(box, [true, true], id)
}

test("n10_u1a_rv1_a1_the_same_command_from_two_folders_gives_two_cards_you_can_tell_apart", async t => {
  const far = "C:/Users/dev/AppData/Local/Temp/clona-altui-depozit-cu-un-nume-foarte-lung/sub/folder"
  const { page } = await mountU1a(t, { sourceRevision: revision, tasks: [], approvals: { openActions: [raw("r1", "C:/magazin", ["--all"]), raw("r2", far, ["--all"]),
    { actionId: "r3", kind: "harness_command", state: "unknown", from: null, action: { kind: "harness_command", repository: "", command: "git push --all", target: null } }] } })
  const cards = page.getByTestId("owner-unknown-action")
  await cards.first().waitFor()
  assert.equal(await cards.count(), 3)
  const [one, two, three] = await cards.allInnerTexts()
  assert.notEqual(one, two, "the same command from two folders reads differently")
  assert.match(one!, /Rulează în C:\/magazin/)
  assert.ok(two!.replace(/\s+/g, "").includes(`Rulează în${far}`.replace(/\s+/g, "")), "the whole folder, not cut")
  await within(page, "owner-approval-folder", "owner-unknown-action")
  // No folder in the action: no folder line.
  assert.ok(three)
  assert.equal(await cards.nth(2).getByTestId("owner-approval-folder").count(), 0)
})

test("n10_u1a_rv1_a1_an_argument_with_a_space_reads_as_one_argument", async t => {
  const { page } = await mountU1a(t, { sourceRevision: revision, tasks: [], approvals: { openActions: [raw("r1", "C:/magazin", ["origin", "HEAD:refs/heads/fix bug", "", "--force-with-lease"])] } })
  const command = page.getByTestId("owner-approval-command")
  await command.waitFor()
  assert.equal(await command.innerText(), 'git push origin "HEAD:refs/heads/fix bug" "" --force-with-lease')
})

test("n10_u1a_rv1_a7_characters_that_reorder_or_hide_text_are_shown", async t => {
  // U+202E would draw "gpj.exe" as "exe.jpg"; U+200B hides a break inside a word.
  const { page } = await mountU1a(t, { sourceRevision: revision, tasks: [], approvals: { openActions: [raw("r1", "C:/mag\u200Bazin", ["https://evil.invalid/\u202Egpj.exe"])] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.equal(await card.getByTestId("owner-approval-command").innerText(), 'git push "https://evil.invalid/⟨U+202E⟩gpj.exe"', "an argument with such a character is quoted too")
  assert.match(await card.getByTestId("owner-approval-folder").innerText(), /C:\/mag⟨U\+200B⟩azin/)
  assert.doesNotMatch(await card.innerText(), /[\u202E\u200B]/)
})

test("n10_u1a_rv1_a5_a_forced_push_says_forced_on_the_card_of_an_unknown_action", async t => {
  const { page } = await mountU1a(t, { sourceRevision: revision, tasks: [], approvals: { openActions: [{ actionId: "x1", kind: "git_push", state: "unknown", from: null,
    action: { kind: "git_push", repository: "C:/magazin", push_url: "https://github.com/radovar/magazin.git", force: true, updates: [{ source: "abc1234", destination: "refs/heads/main", old: "def5678" }] } }] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.match(await card.innerText(), /Forțat: înlocuiește ce e acolo acum\./)
})

test("n10_u1a_rv1_a6_a_harness_mcp_call_reads_as_server_tool_and_arguments", async t => {
  const command = 'mcp__github__create_issue {"body":"Pagina de plată\\ncade","labels":["bug"],"repo":"radovar/magazin","title":"Plata"}'
  const { page } = await mountU1a(t, { sourceRevision: revision, tasks: [], approvals: { openActions: [{ actionId: "x1", kind: "harness_command", state: "unknown", from: { coordinator: false, title: "Plata" },
    action: { kind: "harness_command", repository: "C:/magazin", command, target: null,
      // S3 0044: the action says it is a tool (`call`); the screen no longer guesses it from the command (RV1 B3).
      call: { server: "github", tool: "create_issue", arguments: { body: "Pagina de plată\ncade", labels: ["bug"], repo: "radovar/magazin", title: "Plata" } } } }] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.equal(await card.getByTestId("owner-approval-tool").innerText(), "github · create_issue")
  assert.deepEqual(await card.getByTestId("owner-approval-argument").allInnerTexts(),
    ["body: Pagina de plată\ncade", 'labels: ["bug"]', "repo: radovar/magazin", "title: Plata"])
  assert.doesNotMatch(await card.innerText(), /mcp__|\{"/)
  await within(page, "owner-approval-argument", "owner-unknown-action")
})

// RV1 round 2, B4: the arguments are shown as the call recorded them; a number past 2^53 is not rounded.
test("n10_u1a_rv1_b4_mcp_arguments_are_shown_as_written", async () => {
  const { codevalancheStudioOwnerActionWhat: what } = await import("../../app/studio/_components/codevalancheStudioOwnerApprovalsModel.ts")
  const tool = (input: string) => what({ kind: "harness_command", repository: "C:/magazin", command: `mcp__db__put ${input}`, target: null,
    call: { server: "db", tool: "put", arguments: JSON.parse(input.startsWith("{") && input.endsWith("}") ? input : "{}") } })
  assert.deepEqual(tool('{"id":12345678901234567891,"note":"a,b:\\"c","n":[1, {"b":2.50}],"e":{}}')?.call,
    { server: "db", tool: "put", question: null, arguments: ["id: 12345678901234567891", 'note: a,b:"c', 'n: [1, {"b":2.50}]', "e: {}"] })
  assert.deepEqual(tool("{}")?.call?.arguments, [])
  // Not exactly the call written as JSON: the arguments come from `call` as the route gave them.
  assert.deepEqual(what({ kind: "harness_command", repository: "", command: "supabase.change {}", target: null,
    call: { server: null, tool: "supabase.change", arguments: { sql: "drop table x", n: 3 } } })?.call,
    { server: null, tool: "supabase.change", question: null, arguments: ["sql: drop table x", "n: 3"] })
})

// RV1 round 2, B3: a shell command written like a tool call stays a shell command; only the action's `call` makes a tool.
test("n10_u1a_rv1_b3_a_command_shaped_like_a_tool_is_not_drawn_as_one", async t => {
  const command = 'mcp__a__b {"x":"$(git push --force origin main)"}'
  const { page } = await mountU1a(t, { sourceRevision: revision, tasks: [], approvals: { openActions: [{ actionId: "r1", kind: "harness_command", state: "unknown", from: null,
    action: { kind: "harness_command", repository: "C:/magazin", command, target: null } }] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.equal(await card.getByTestId("owner-approval-tool").count(), 0)
  assert.equal(await card.getByTestId("owner-approval-command").innerText(), command)
})

// RV1 round 3, C1: an action whose `call` this version cannot read is never offered as something
// to approve, but an action nobody knows the outcome of still gets its card, with the raw command
// and the two answers; without it the action would stay blocked with nothing to settle it from.
test("n10_u1a_rv1_c1_an_unknown_action_with_an_unreadable_call_still_gets_its_card", async t => {
  const action = { kind: "harness_command", repository: "C:/magazin", command: "mcp__x__y {\"a\":1}", target: null, call: { server: 7, tool: null } }
  const { page } = await mountU1a(t, { sourceRevision: revision, tasks: [], approvals: {
    openActions: [{ actionId: "x1", kind: "harness_command", state: "unknown", from: null, action }] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.equal(await card.getByTestId("owner-approval-command").innerText(), "mcp__x__y {\"a\":1}")
  assert.equal(await card.getByTestId("owner-approval-tool").count(), 0, "not drawn as a tool")
  assert.deepEqual(await card.locator("[data-verdict]").evaluateAll(els => els.map(e => e.getAttribute("data-verdict"))), ["done", "not_done"])
  assert.equal(await page.getByTestId("owner-approval").count(), 0, "never offered for a yes")
})
