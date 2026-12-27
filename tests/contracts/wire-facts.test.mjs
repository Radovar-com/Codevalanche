import test from "node:test"
import assert from "node:assert/strict"
import { broken, collect, compare } from "../../scripts/contracts/wire-facts.mjs"

const engine = "desktop/native/rust/demo/src/reply.rs", panel = "components/panel.tsx", contract = "lib/generated/demo.ts"
const rust = `
const LIMIT: usize = 4_096;
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply { last_seen: String }
#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum State { WaitingForYou }
fn send() { reply(json!({"ok": false, "projectPath": path, "error": "project_missing"})) }
fn text() -> &'static str { "Choose a folder first." }
#[cfg(test)]
mod tests { fn only_here() { check("projectPath") } }
`
const studio = `
if (!reply.ok && reply.error === "project_missing") open(reply.projectPath)
if (state === "waiting_for_you") show(reply.lastSeen, text.slice(0, 4096))
if (message === "Choose a folder first.") pick()
`
const facts = (changes = {}) => collect(Object.entries({ [engine]: rust, [panel]: studio, ...changes }).map(([file, text]) => ({ file, text })))
const base = facts()

test("one name, code, limit or sentence changed in Rust alone is seen before and after a refresh", () => {
  for (const [from, to] of [
    ['"projectPath": path', '"folderPath": path'], ['"error": "project_missing"', '"error": "project_gone"'],
    ["last_seen", "seen_last"], ["WaitingForYou", "WaitingForOwner"], ["4_096", "4_097"], ["a folder first", "a project first"],
  ]) {
    const changed = rust.replace(from, to)
    assert.notEqual(changed, rust, from)
    const changes = compare(base.list, facts({ [engine]: changed }).list)
    assert.ok(changes.some(({ file, change }) => file === engine && change < 0), from + " leaves the frozen list")
    const [lost] = broken(changes, base.handwritten)
    assert.equal(lost?.reader, panel, from + " is still read by the screen")
  }
})

test("a status written as a bare number is one fact, not its digits", () => {
  const answers = status => facts({ [engine]: rust + `enum Refusal { TooLarge = ${status} }`, [panel]: studio + "if (status === 413) shorten()" })
  const changes = compare(answers(413).list, answers(414).list)
  assert.deepEqual(changes.map(({ name, change }) => [name, change]), [["#413", -1]])
})

test("a code changed in Studio alone is seen", () => {
  const changes = compare(base.list, facts({ [panel]: studio.replace("project_missing", "project_lost") }).list)
  assert.ok(changes.some(({ side, file }) => side === "studio" && file === panel))
})

test("both sides changed together can be recorded, and nothing else moves", () => {
  const next = facts({ [engine]: rust.replace("project_missing", "project_gone"), [panel]: studio.replace("project_missing", "project_gone") })
  assert.deepEqual(broken(compare(base.list, next.list), next.handwritten), [])
  assert.deepEqual(compare(base.list, facts().list), [])
})

test("test-only Rust and generated contracts are not the expectation", () => {
  assert.deepEqual(compare(base.list, facts({ [engine]: rust.replace('check("projectPath")', 'check("other")') }).list), [])
  const probe = engine.replace("reply.rs", "probe.rs"), hidden = { [engine]: rust + "#[cfg(test)]\nmod inner;\n", [engine.replace(".rs", "/inner.rs")]: 'const A: &str = "projectPath";' }
  assert.deepEqual(Object.keys(facts(hidden).list.rust), [engine])
  assert.deepEqual(Object.keys(facts({ [probe]: 'const A: &str = "projectPath";' }).list.rust).sort(), [probe, engine])
  const generated = facts({ [contract]: "export const code = 'project_missing'", [panel]: "" })
  assert.equal(generated.handwritten.has("project_missing"), false)
})
