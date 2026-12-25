// n10 S30 0013 (RV2 N3), UI: a push approval is bound to the pre-push hook it runs (`pre_push_hook`:
// path and a hash of its content and `hook.*` config), so a hook written after the yes asks again.
// S30 0014: the approved push always runs with --no-verify, so the card says a hook was found and
// that it will NOT run for this push, with its whole path. The hash binds the yes and is not shown
// (owner rule: no raw ids on screen; B-1's CHEI-A1.md).
// No hook: nothing extra. A hook the card cannot read is said, never left out. Chromium, Romanian.
import test from "node:test"
import assert from "node:assert/strict"
import { mountU1a } from "../_helpers/n10U1aMount.mts"

const HASH = "9f2c4e1ab37d5f60c8e2a4b6d8f01234567890abcdef1234567890abcdef1234"
const push = (id: string, extra: object) => ({ actionId: id, kind: "git_push", state: "unknown", from: null,
  action: { kind: "git_push", repository: "C:/magazin", push_url: "https://github.com/radovar/magazin.git", force: false,
    updates: [{ source: "abc1234", destination: "refs/heads/main", old: "def5678" }], ...extra } })

test("n10_s30_ui_0003 the model reads the hook's whole path, made visible, and keeps its hash off the card", async () => {
  const { codevalancheStudioOwnerActionWhat: what } = await import("../../app/studio/_components/codevalancheStudioOwnerApprovalsModel.ts")
  assert.deepEqual(what(push("r", { pre_push_hook: { path: "C:/magazin/.git/hooks/pre\u202Epush", hash: HASH } }).action)?.hook,
    { path: "C:/magazin/.git/hooks/pre⟨U+202E⟩push" })
  assert.equal(what(push("r", {}).action)?.hook, null, "no hook, or an older row")
  assert.equal(what(push("r", { pre_push_hook: null }).action)?.hook, null)
  for (const bad of ["x", { path: "" , hash: HASH }, { path: "C:/h", hash: 7 }])
    assert.equal(what(push("r", { pre_push_hook: bad }).action)?.hook, "unreadable", JSON.stringify(bad))
})

test("n10_s30_ui_0003 a push in a repo with a pre-push hook says the hook will not run, with the whole path and no hash", async t => {
  const path = "C:/Users/dev/Desktop/SampleApp/un-depozit-cu-un-nume-foarte-lung/.git/hooks/pre-push"
  const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [push("r1", { pre_push_hook: { path, hash: HASH } })] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  const line = card.getByTestId("owner-approval-hook")
  const said = (await line.innerText()).replace(/\s+/g, "")
  // S30-UI 0004 (RV1 T1): plain words, no "hook" or "pre-push" for the owner.
  assert.ok(said.startsWith(`Proiectulareunprogramcareverificăînaintedetrimitere(${path}).Laaceastătrimiterenuvarula.`.replace(/\s+/g, "")), said)
  assert.doesNotMatch(await card.innerText(), /9f2c4e1ab37d/, "no raw hash on screen")
  for (const box of await card.getByTestId("owner-approval-hook").evaluateAll((els: Element[]) => els.map(e => {
    const outer = e.closest("[data-testid=owner-unknown-action]")!.getBoundingClientRect(), own = e.getBoundingClientRect()
    return [e.scrollWidth <= e.clientWidth, own.right <= outer.right + 0.5]
  }))) assert.deepEqual(box, [true, true], "the whole path, inside the card")
})

test("n10_s30_ui_0003 no hook: nothing extra; an unreadable hook is said", async t => {
  const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [push("r1", {}), push("r2", { pre_push_hook: { path: 7 } })] } })
  const cards = page.getByTestId("owner-unknown-action")
  await cards.first().waitFor()
  assert.equal(await cards.count(), 2)
  assert.equal(await cards.nth(0).getByTestId("owner-approval-hook").count(), 0)
  assert.match(await cards.nth(1).getByTestId("owner-approval-hook").innerText(), /Proiectul are un program care verifică înainte de trimitere, dar nu poate fi citit\. La această trimitere nu va rula\./)
})

test("n10_s30_ui_0003 the hook words are in 18 locales", async () => {
  const keys = ["studio.coordinator.approvalCard.prePushHook", "studio.coordinator.approvalCard.prePushHookUnreadable"]
  const inventory = await import("../../lib/localization/codevalancheStudioCoordinatorLocaleKeys.ts")
  for (const key of keys) assert.ok((inventory.CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS as readonly string[]).includes(key), key)
  const { CODEVALANCHE_STUDIO_COORDINATOR_PLACEHOLDERS } = await import("../../lib/localization/codevalancheStudioCoordinatorPlaceholders.ts")
  assert.deepEqual((CODEVALANCHE_STUDIO_COORDINATOR_PLACEHOLDERS as Record<string, readonly string[]>)[keys[0]!], ["path"])
  for (const locale of ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ro", "ru", "ta", "tr", "vi", "zhHans", "zhHant"]) {
    const messages = Object.values(await import(`../../lib/localization/bundles/${locale}Coordinator.ts`)).find(v => v && typeof v === "object" && keys[0]! in (v as object)) as Record<string, string> | undefined
    assert.ok(messages, locale)
    assert.match(messages[keys[0]!]!, /\{path\}/, locale)
    for (const key of keys) assert.doesNotMatch(messages[key]!, /hook|pre-push/i, `${locale} ${key}: plain words (RV1 T1)`)
    assert.ok(messages[keys[1]!]!.trim() && !/\{/.test(messages[keys[1]!]!), locale)
  }
})
