import assert from "node:assert/strict"
import test from "node:test"
import { clearCodevalancheDiskSpaceRow } from "../../lib/desktop/storage/codevalancheDiskSpaceClient.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_RO } from "../helpers/localizedTexts.mts"
import { find, HookFixture, nodes, settle } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"

const revision = "a".repeat(64)
const refusal = (body: unknown, status = 409) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("the client tells a kept working copy apart from any other failed delete", async () => {
  assert.deepEqual(await clearCodevalancheDiskSpaceRow("worktrees", refusal({ ok: false, error: "missions_copy_kept" }), revision), { kind: "refused", kept: true })
  assert.deepEqual(await clearCodevalancheDiskSpaceRow("worktrees", refusal({ ok: false }), revision), { kind: "invalid" })
  assert.deepEqual(await clearCodevalancheDiskSpaceRow("worktrees", refusal({ ok: false, error: "disk_space_row_unknown" }, 400), revision), { kind: "refused", error: "disk_space_row_unknown" })
})

test("Settings says the copies were kept in the person's language, then offers Delete again", async () => {
  const t = (key: string) => String(CODEVALANCHE_SETTINGS_MESSAGES_RO[key] ?? key)
  const report = { rows: [{ id: "worktrees", bytes: 90, reclaimableBytes: 40, revision }] }
  const fixture = new HookFixture().load("app/studio/settings/_components/storage/CodevalancheDiskSpaceSection.tsx", ["CodevalancheDiskSpaceSection"], {
    Button: "button", Trash2: "trash", SETTINGS_ROW_DESCRIPTION_CLASS: "", SETTINGS_ROW_LABEL_CLASS: "",
    settingsT: t, text: (row: string, part: string) => t(`settings.diskSpace.${row}.${part}`), bytes: (n: number) => `${n} B`,
    readCodevalancheDiskSpace: async () => structuredClone(report), clearCodevalancheDiskSpaceRow: async () => ({ kept: true }),
  })
  fixture.render({}); await settle(); fixture.render()
  const press = () => find(fixture.tree, node => node.props["data-testid"] === "disk-space-delete").props.onClick()
  press(); fixture.render()
  press(); await settle(); fixture.render(); await settle(); fixture.render()
  const status = find(fixture.tree, node => node.props["data-testid"] === "disk-space-size")
  assert.equal(status.props.children.props.children, CODEVALANCHE_SETTINGS_MESSAGES_RO["settings.diskSpace.copiesKept"])
  assert.ok(nodes(fixture.tree).some(node => node.props["data-testid"] === "disk-space-delete"), "the fresh list keeps Delete available")
  fixture.unmount()
})

test("a later failed delete no longer says the copies were kept, and asking again clears the note", async () => {
  const t = (key: string) => String(CODEVALANCHE_SETTINGS_MESSAGES_RO[key] ?? key)
  const report = { rows: [{ id: "caches", bytes: 90, reclaimableBytes: 40, revision }] }
  const answers: unknown[] = [{ kept: true }, null]
  const fixture = new HookFixture().load("app/studio/settings/_components/storage/CodevalancheDiskSpaceSection.tsx", ["CodevalancheDiskSpaceSection"], {
    Button: "button", Trash2: "trash", SETTINGS_ROW_DESCRIPTION_CLASS: "", SETTINGS_ROW_LABEL_CLASS: "",
    settingsT: t, text: (row: string, part: string) => t(`settings.diskSpace.${row}.${part}`), bytes: (n: number) => `${n} B`,
    readCodevalancheDiskSpace: async () => structuredClone(report), clearCodevalancheDiskSpaceRow: async () => answers.shift(),
  })
  fixture.render({}); await settle(); fixture.render()
  const press = () => find(fixture.tree, node => node.props["data-testid"] === "disk-space-delete").props.onClick()
  const status = () => find(fixture.tree, node => node.props["data-testid"] === "disk-space-size").props.children.props.children
  const deleteTwice = async () => { press(); fixture.render(); press(); await settle(); fixture.render(); await settle(); fixture.render() }
  await deleteTwice()
  assert.equal(status(), CODEVALANCHE_SETTINGS_MESSAGES_RO["settings.diskSpace.copiesKept"])
  press(); fixture.render()
  assert.notEqual(status(), CODEVALANCHE_SETTINGS_MESSAGES_RO["settings.diskSpace.copiesKept"], "asking again clears the note")
  press(); await settle(); fixture.render(); await settle(); fixture.render()
  assert.equal(status(), CODEVALANCHE_SETTINGS_MESSAGES_RO["settings.diskSpace.failed"])
  fixture.unmount()
})
