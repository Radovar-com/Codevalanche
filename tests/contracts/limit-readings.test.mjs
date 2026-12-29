import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { collect, compare, gone, unnamed, wrongUnit } from "../../scripts/contracts/limit-readings.mjs"

const file = "desktop/native/rust/demo/src/ask.rs"
const rust = `
const MAX_TEXT_UTF16: usize = 400;
const MAX_ROWS_PAGE: usize = 50;
const NOT_FOUND: &str = "not_found";
fn missing() -> Reply { refuse(NOT_FOUND) }
fn utf16_len(text: &str) -> usize { text.encode_utf16().count() }
fn valid(o: &Value) -> bool { !o.id.is_empty() && utf16_len(text(&o["description"])) <= MAX_TEXT_UTF16 }
fn stored(r: &Row) -> bool { r.id.encode_utf16().count() > 96 || r.id.is_empty() }
fn listed(r: &Row) -> bool { (1..=MAX_ROWS_PAGE).contains(&r.rows.len()) }
fn long(name: &str) -> bool { let units = name.encode_utf16().count(); units > MAX_TEXT_UTF16 }
fn cut(text: &str) -> &str { limits::shorten(text, MAX_TEXT_UTF16) }
fn plain(list: Vec<String>) -> Option<Arc<Mutex<u8>>> { None }
#[cfg(test)]
mod tests { fn only_here(a: &str) -> bool { a.len() <= MAX_TEXT_UTF16 } }
`
const read = text => collect([{ file, text }])
const base = read(rust)

test("every way of counting, comparing and cutting is on the list, tests are not", () => {
  assert.deepEqual(base[file], [
    "(1..=MAX_ROWS_PAGE).contains(&r.rows.len())",
    "fn utf16_len(text:&str)->usize{text.encode_utf16().count()}",
    "let units=name.encode_utf16().count()",
    "limits::shorten(text,MAX_TEXT_UTF16)",
    "name.encode_utf16().count()",
    "r.id.encode_utf16().count()",
    "r.id.encode_utf16().count()>96",
    "text.encode_utf16().count()",
    "units>MAX_TEXT_UTF16",
    "utf16_len(text(&o[\"description\"]))<=MAX_TEXT_UTF16",
  ])
})

test("a limit read in another unit, doubled, or by one more is seen before and after a refresh", () => {
  for (const [from, to] of [
    ['utf16_len(text(&o["description"]))', 'text(&o["description"]).len()'],
    ["r.id.encode_utf16().count() > 96", "r.id.encode_utf16().count() * 2 > 96"],
    ["r.id.encode_utf16().count() > 96", "r.id.encode_utf16().count() >= 96"],
    ["r.id.encode_utf16().count() > 96", "r.id.chars().count() > 96"],
    ["{ text.encode_utf16().count() }", "{ text.len() }"],
    ["let units = name.encode_utf16().count()", "let units = name.len()"],
    ["(text, MAX_TEXT_UTF16)", "(text, MAX_TEXT_UTF16 / 2)"],
    ["1..=MAX_ROWS_PAGE", "1..MAX_ROWS_PAGE"],
    ["r.id.encode_utf16().count() > 96 || ", ""],
  ]) {
    const changed = rust.replace(from, to)
    assert.notEqual(changed, rust, from)
    const now = read(changed)
    assert.ok(compare(base, now).length, to)
    assert.ok(unnamed(gone(base, now), new Set()).length, to + " is refused by a refresh that names nothing")
  }
})

test("a refresh takes a moved reading and one whose limit is named", () => {
  const moved = collect([{ file: file.replace("ask", "asked"), text: rust }])
  assert.ok(compare(base, moved).length)
  assert.deepEqual(gone(base, moved), [])
  const lost = gone(base, read(rust.replace("(text, MAX_TEXT_UTF16)", "(text, 9)")))
  assert.deepEqual(unnamed(lost, new Set(["MAX_TEXT_UTF16"])), [])
})

test("the unit in a limit's name is the unit it is counted in", () => {
  assert.equal(wrongUnit("text.len()<=MAX_TEXT_UTF16")?.unit, "UTF-16")
  assert.equal(wrongUnit("text.encode_utf16().count()>wire::NAME_SCALARS")?.unit, "characters")
  assert.equal(wrongUnit("text.encode_utf16().count()<=MAX_TEXT_UTF16"), null)
  assert.equal(wrongUnit("text.chars().count()>NAME_SCALARS"), null)
})

test("the two readings that once passed every check are frozen as they are", () => {
  const list = JSON.parse(readFileSync(new URL("../../contracts/limit-readings.json", import.meta.url), "utf8"))
  assert.ok(list["desktop/native/rust/codevalanche-agent-control/src/questions.rs"].includes('utf16_len(text(&o["description"]))<=MAX_DESCRIPTION_UTF16'))
  assert.ok(list["desktop/native/rust/codevalanche-conversations/src/archive/deletion.rs"].includes("r.conversation_id.encode_utf16().count()<=wire::CHAT_UTF16"))
})
