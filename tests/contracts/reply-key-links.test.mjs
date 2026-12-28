import assert from "node:assert/strict"
import test from "node:test"
import { brokenLinks, forgottenKeys, linkShapes, screenLosses } from "../../scripts/contracts/reply-key-links.mjs"
import { rustObjects, screenShapes } from "../../scripts/contracts/reply-key-shapes.mjs"

const RUST = `
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedOut { pub ok: bool, pub revoked_session: bool, #[serde(skip)] secret: String }
fn queue(row: &Row) -> Value {
    // json!({ "commented": 1 })
    if row.held { return json!({ "rowIdentity": row.id, "snapshotSha256": row.hash, "heldSince": '"' }); }
    json!({ "rowIdentity": row.id, "snapshotSha256": row.hash, "heldSince": null, "nested": { "innerKey": 1 } })
}
#[cfg(test)]
mod tests { fn sample() -> Value { json!({ "testOnly": 1 }) } }
`
const SCREEN = `
export type SignedOutReply = { ok: boolean; revokedSession: boolean }
function readRow(value: Record<string, unknown>) {
  return typeof value.rowIdentity === "string" && value["snapshotSha256"] && value.heldSince
}
const filler = z.object({ unrelated: z.string(), other: z.number() })
`
const shapes = (rust = RUST, screen = SCREEN) => ({
  rust: rustObjects(rust, "owner.rs"),
  screen: [...screenShapes(screen, "reader.ts"), ...Array.from({ length: 4000 }, (_, i) => ({ file: "f" + i, owner: "o", kind: "type", keys: ["k" + i] }))],
})

test("Rust objects keep wire names and leave out comments, skipped fields and tests", () => {
  const { rust } = shapes()
  assert.deepEqual(rust.map(object => [object.owner, object.keys]), [
    ["SignedOut", ["ok", "revokedSession"]],
    ["queue", ["rowIdentity", "snapshotSha256", "heldSince"]],
    ["queue", ["innerKey"]],
    ["queue", ["rowIdentity", "snapshotSha256", "heldSince", "nested"]],
  ])
})

test("unchanged sources keep every link", () => {
  const now = shapes(), links = linkShapes(now)
  assert.deepEqual(links.map(link => [link.rust, link.screen, link.keys, link.full]), [
    ["owner.rs::SignedOut", "reader.ts::SignedOutReply", ["ok", "revokedSession"], 1],
    ["owner.rs::queue", "reader.ts::readRow", ["heldSince", "rowIdentity", "snapshotSha256"], 2],
  ])
  assert.deepEqual(brokenLinks(links, now), [])
})

for (const [name, from, to, key] of [
  ["a serde field", "revoked_session", "ended_session", "revokedSession"],
  ["one of two equal replies", '"snapshotSha256": row.hash, "heldSince": null', '"snapshotHash": row.hash, "heldSince": null', "snapshotSha256"],
]) test("renaming " + name + " only in Rust fails, also after a refresh", () => {
  const before = linkShapes(shapes()), now = shapes(RUST.replace(from, to))
  assert.equal(brokenLinks(before, now)[0]?.lost, "rust")
  assert.deepEqual(forgottenKeys(before, linkShapes(now), now).map(entry => entry.key), [key])
})

test("renaming only on the screen fails, also after a refresh", () => {
  const before = linkShapes(shapes()), now = shapes(RUST, SCREEN.replace("revokedSession", "endedSession"))
  assert.equal(brokenLinks(before, now)[0]?.lost, "screen")
  assert.deepEqual(screenLosses(before, now).map(entry => entry.key), ["revokedSession"])
})

test("one of two equal readers renamed on the screen fails, also after a refresh", () => {
  const twice = SCREEN.replace(/function readRow[\s\S]*?\n\}/u, `function readRow() {
  return z.union([
    z.object({ rowIdentity: z.string(), snapshotSha256: z.string(), heldSince: z.string() }),
    z.object({ rowIdentity: z.string(), snapshotSha256: z.string(), heldSince: z.string() }),
  ])
}`)
  const before = linkShapes(shapes(RUST, twice))
  const now = shapes(RUST, twice.replace(/([\s\S]*)snapshotSha256/u, "$1snapshotHash"))
  assert.equal(brokenLinks(before, now)[0]?.lost, "screen")
  assert.deepEqual(screenLosses(before, now).map(entry => entry.key), ["snapshotSha256"])
})

test("a reader moved to another place needs only a refresh", () => {
  const before = linkShapes(shapes()), now = shapes(RUST, SCREEN.replace("type SignedOutReply", "type ClosedSession"))
  assert.deepEqual(screenLosses(before, now), [])
})

test("renaming both sides needs only a refresh", () => {
  const before = linkShapes(shapes())
  const now = shapes(RUST.replace("revoked_session", "ended_session"), SCREEN.replace("revokedSession", "endedSession"))
  assert.equal(brokenLinks(before, now).length, 1)
  assert.deepEqual(forgottenKeys(before, linkShapes(now), now), [])
})
