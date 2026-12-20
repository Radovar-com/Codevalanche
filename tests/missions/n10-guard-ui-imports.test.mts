// n10_guard_ui_imports (MANDAT-FINAL T0.8, owner rule: new UI uses components/ui).
// In the .tsx files under components/ and app/, outside components/ui/, raw HTML
// controls (<button, <input, <select, <textarea) are counted. A new file with one,
// or an old file with more than tests/missions/n10-ui-raw-controls-allow.json
// allows (made on base 87376c610), is red. The allow file may only shrink.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

const ALLOW = "tests/missions/n10-ui-raw-controls-allow.json"
const RAW = /<(button|input|select|textarea)(?=[\s>/]|$)/gmu

type Allow = { files: Record<string, { count: number; motiv: string; pachet: string }> }

export function rawControls(source: string): number {
  return [...source.matchAll(RAW)].length
}

function tsxFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.posix.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || full === "components/ui") continue
      out.push(...tsxFiles(full))
    } else if (entry.name.endsWith(".tsx")) out.push(full)
  }
  return out
}

test("n10_guard_ui_imports: no new raw HTML controls outside components/ui", () => {
  const allow = JSON.parse(fs.readFileSync(ALLOW, "utf8")) as Allow
  const misses: string[] = []
  for (const [file, row] of Object.entries(allow.files)) {
    if (!row.motiv?.trim() || !row.pachet?.trim()) misses.push(`${file}: allow row without motiv or pachet`)
  }
  for (const file of [...tsxFiles("components"), ...tsxFiles("app")].sort()) {
    const count = rawControls(fs.readFileSync(file, "utf8"))
    const allowed = allow.files[file]?.count ?? 0
    if (count > allowed) misses.push(`${file}: ${count} raw controls, ${allowed} allowed (use components/ui)`)
  }
  assert.deepEqual(misses, [])
})

test("n10_guard_ui_imports: the counter sees raw controls and nothing else", () => {
  assert.equal(rawControls(`<button onClick={x}>a</button>\n<input\n  value="1" />`), 2)
  assert.equal(rawControls(`<select>\n<textarea/>`), 2)
  assert.equal(rawControls(`<Button>a</Button> <ButtonGroup/> <inputs/> <Input/>`), 0)
})
