import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { checkGenerated, compiledOutputs, generatorPlan, unownedFiles } from "../../scripts/contracts/check-generated.mjs"

const shell = "desktop/src-tauri/src/commands/", native = "desktop/native/rust/", output = "lib/generated/contracts/"
const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8")
// One Rust declaration at a time. The checked-in contract is never regenerated.
const changes = [
  ["field", "device-receipts", native + "codevalanche-phone-bridge/src/registry/host.rs", "pub push_token_removed:", "pub push_token_cleared:"],
  ["value", "cli-command-replies", shell + "authorities/cli_update/reply.rs", '"installed"', '"installed_v2"'],
  ["field", "desktop-host", "desktop/src-tauri/src/real_browser.rs", "image_id: Option", "picture_id: Option"],
  ["code", "reload-view", shell + "authorities/security_state/reload_view.rs", '"secret_runtime_reload_failed"', '"secret_reload_failed"'],
  ["limit", "pc-receipts", shell + "remote_pcs.rs", "2_000_000", "2_000_001"],
  ["field", "consent-views", native + "browser-consent/src/views.rs", "requests:", "prompts:"],
]

test("one changed Rust declaration makes its frozen contract stale", async () => {
  await Promise.all(changes.map(async ([kind, generator, file, from, to]) => {
    const source = read(file), changed = source.replace(from, to)
    assert.notEqual(changed, source, kind + " is still declared in " + file)
    const { problems } = await checkGenerated({ names: ["generate-" + generator + ".mjs"], changed: { [file]: changed } })
    assert.ok(problems.some(({ reason }) => reason === "differs from its Rust owner"), kind + ": " + generator)
  }))
})

test("unchanged declarations match and the checkout is not written", async () => {
  const names = changes.map(([, generator]) => "generate-" + generator + ".mjs")
  const { problems, produced } = await checkGenerated({ names })
  assert.deepEqual(problems, [])
  const [file] = produced, saved = read(file)
  const stale = await checkGenerated({ names, changed: { [file]: saved + "// edited by hand\n" } })
  assert.deepEqual(stale.problems, [], "the comparison reads the real checkout, not the replacement")
  assert.equal(read(file), saved)
})

test("a refused generator and a new generator cannot be skipped", async () => {
  const [, generator, file] = changes[0]
  const { problems } = await checkGenerated({ names: ["generate-" + generator + ".mjs"], changed: { [file]: "" } })
  assert.equal(problems.length, 1)
  assert.equal(problems[0].file, null)
  const names = generatorPlan()
  assert.ok(names.length > 100)
  const listed = ["generate-host-api-contracts.mjs", "generate-rust-boundaries.mjs", "generate-artifact-replies.mjs",
    "generate-composer-prediction.mjs", "generate-conversation-http.mjs", "generate-desktop-information.mjs",
    "generate-message-reactions.mjs", "generate-page-owner-replies.mjs", "generate-panel-reads.mjs",
    "generate-preview-replies.mjs", "generate-project-results.mjs", "generate-review-replies.mjs",
    "generate-studio-configuration.mjs", "generate-tab-replies.mjs"]
  assert.ok(generatorPlan([...names, ...listed, "generate-new-owner.mjs"]).includes("generate-new-owner.mjs"))
  assert.throws(() => generatorPlan(names), /listed generator no longer exists/u)
})

test("every generated file needs a comparison that is really linked", () => {
  const files = ["new-owner.ts", "native-voice.ts"]
  assert.deepEqual(unownedFiles(new Set(), { files, read: () => "" }).map(({ file, reason }) => [file, reason]), [
    [output + "new-owner.ts", "no generator"],
    [output + "native-voice.ts", "its compiled export is not compared in " + compiledOutputs["native-voice.ts"].file],
  ])
  assert.deepEqual(unownedFiles(new Set([output + files[0]]), { files, read: () => compiledOutputs["native-voice.ts"].marker }), [])
})
