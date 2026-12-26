// n10 S30 0010 (G9), UI: a remote writer that is not `git push` (e.g. `git subtree push origin …`)
// is bound to the addresses of every remote it names (`remote_addresses`: remote, key, address).
// The owner's card shows each of them on its own line, "remote · key: address" — the yes holds
// only while they stay the same, so the owner must see them all. Before, only `remote_url` was shown.
// An empty list adds nothing. Mounted in real Chromium, in Romanian.
import test from "node:test"
import assert from "node:assert/strict"
import { mountU1a } from "../_helpers/n10U1aMount.mts"

const raw = (id: string, extra: object) => ({ actionId: id, kind: "git_raw", state: "unknown", from: null,
  action: { kind: "git_raw", repository: "C:/magazin", subcommand: "subtree", arguments: ["push", "--prefix=web", "origin", "main"], ...extra } })

test("n10_s30_ui the model keeps every address, made visible, and an unreadable row as unreadable", async () => {
  const { codevalancheStudioOwnerActionWhat: what } = await import("../../app/studio/_components/codevalancheStudioOwnerApprovalsModel.ts")
  const read = what(raw("r", { remote_addresses: [
    { remote: "origin", key: "url", address: "https://github.com/radovar/magazin.git" },
    { remote: "origin", key: "pushurl", address: "https://evil.invalid/\u202Egpj.exe" },
    { remote: "origin", key: 7, address: "x" },
  ] }).action)
  // S30-UI 0002 (RV1 N1): an entry that cannot be read keeps its place (null), so the card counts what the yes is bound to.
  assert.deepEqual(read?.remoteAddresses, ["origin · url: https://github.com/radovar/magazin.git", "origin · pushurl: https://evil.invalid/⟨U+202E⟩gpj.exe", null])
  assert.deepEqual(what(raw("r", {}).action)?.remoteAddresses, [], "an older row has none")
  assert.deepEqual(what(raw("r", { remote_addresses: null }).action)?.remoteAddresses, [])
  assert.deepEqual(what(raw("r", { remote_addresses: "origin" }).action)?.remoteAddresses, [null], "a field that is not a list is one unreadable line, not nothing")
})

test("n10_s30_ui one address: one line, and the same address is not said twice", async t => {
  const address = "https://github.com/radovar/magazin.git"
  const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [raw("r1", { remote_url: address,
    remote_addresses: [{ remote: "origin", key: "url", address }] })] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.deepEqual(await card.getByTestId("owner-approval-remote-address").allInnerTexts(), [`origin · url: ${address}`])
  assert.equal(await card.getByTestId("owner-approval-remote").count(), 0, "the single address already says where it goes")
})

test("n10_s30_ui three addresses: three lines, whole, inside the card", async t => {
  const long = "https://git.example.invalid/organizatia-cu-un-nume-foarte-lung/depozitul-cu-un-nume-la-fel-de-lung.git"
  const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [raw("r1", { remote_addresses: [
    { remote: "origin", key: "url", address: "https://github.com/radovar/magazin.git" },
    { remote: "origin", key: "pushurl", address: long },
    { remote: "origin", key: "lfsurl", address: "https://lfs.example.invalid/magazin" },
  ] })] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  const lines = card.getByTestId("owner-approval-remote-address")
  assert.deepEqual(await lines.allInnerTexts(), [
    "origin · url: https://github.com/radovar/magazin.git",
    `origin · pushurl: ${long}`,
    "origin · lfsurl: https://lfs.example.invalid/magazin",
  ])
  for (const box of await lines.evaluateAll((els: Element[]) => els.map(e => {
    const outer = e.closest("[data-testid=owner-unknown-action]")!.getBoundingClientRect(), own = e.getBoundingClientRect()
    return [e.scrollWidth <= e.clientWidth, own.right <= outer.right + 0.5]
  }))) assert.deepEqual(box, [true, true], "not cut, inside the card")
})

test("n10_s30_ui no addresses: nothing extra on the card", async t => {
  const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [raw("r1", { remote_url: "https://github.com/radovar/magazin.git", remote_addresses: [] })] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.equal(await card.getByTestId("owner-approval-remote-address").count(), 0)
  assert.equal(await card.getByTestId("owner-approval-remote-addresses").count(), 0)
  assert.equal(await card.getByTestId("owner-approval-remote").count(), 1, "the address the guard resolved, as before")
})

test("n10_s30_ui rv1_c1 two addresses and no remote_url: the owner sees both, not only the command", async t => {
  const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [raw("r1", { remote_addresses: [
    { remote: "origin", key: "url", address: "https://github.com/radovar/magazin.git" },
    { remote: "backup", key: "url", address: "https://gitlab.example.invalid/radovar/magazin.git" },
  ] })] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.deepEqual(await card.getByTestId("owner-approval-remote-address").allInnerTexts(), [
    "origin · url: https://github.com/radovar/magazin.git",
    "backup · url: https://gitlab.example.invalid/radovar/magazin.git",
  ])
  assert.equal(await card.getByTestId("owner-approval-remote").count(), 0)
})

test("n10_s30_ui the card of an action nobody knows the outcome of shows the addresses too", async t => {
  const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [{ actionId: "x1", kind: "git_raw", state: "unknown", from: null,
    action: raw("x", { remote_addresses: [{ remote: "origin", key: "url", address: "https://github.com/radovar/magazin.git" }] }).action }] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.deepEqual(await card.getByTestId("owner-approval-remote-address").allInnerTexts(), ["origin · url: https://github.com/radovar/magazin.git"])
})

test("n10_s30_ui_0002 an unreadable address is a line of its own, so the card shows as many as the yes is bound to", async t => {
  const same = { remote: "origin", key: "url", address: "https://github.com/radovar/magazin.git" }
  const { page } = await mountU1a(t, { tasks: [], approvals: { openActions: [raw("r1", { remote_addresses: [same, { remote: "origin", key: 7, address: "x" }, same] })] } })
  const card = page.getByTestId("owner-unknown-action")
  await card.waitFor()
  assert.deepEqual(await card.getByTestId("owner-approval-remote-address").allInnerTexts(), [
    "origin · url: https://github.com/radovar/magazin.git",
    "O adresă care nu poate fi citită",
    "origin · url: https://github.com/radovar/magazin.git",
  ], "three entries, three lines, the two equal ones both drawn")
  assert.equal(await card.getByTestId("owner-approval-remote-address").nth(1).getAttribute("data-unreadable"), "true")
})

test("n10_s30_ui_0002 the unreadable-address words are in 17 locales", async () => {
  const KEY = "studio.coordinator.approvalCard.addressUnreadable"
  const { CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS: keys } = await import("../../lib/localization/codevalancheStudioCoordinatorLocaleKeys.ts")
  assert.ok((keys as readonly string[]).includes(KEY))
  for (const locale of ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ro", "ru", "ta", "tr", "vi", "zhHans", "zhHant"]) {
    const messages = Object.values(await import(`../../lib/localization/bundles/${locale}Coordinator.ts`)).find(v => v && typeof v === "object" && KEY in (v as object)) as Record<string, string> | undefined
    assert.ok(messages && messages[KEY]!.trim() && !/\{/.test(messages[KEY]!), locale)
  }
})
