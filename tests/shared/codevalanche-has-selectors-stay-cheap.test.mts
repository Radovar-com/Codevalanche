// One `:not()` or `*` inside a `:has()` tells Chromium that any element may matter to it. From then on every
// element added anywhere (each piece of a streamed answer) restyles all ancestors that some `:has()` rule looks
// at, up to <html>: 2.2 ms a piece instead of 0.1 ms (22 Dec 2026). The same condition can stand outside:
// `a:has(> b:focus):not(:has(> b:disabled))` instead of `a:has(> b:focus:not(:disabled))`.
import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))

/** What stands inside each `:has(...)` of a style sheet or of a class name (`_` is a space there). */
function hasArguments(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(/:has\(/gu)) {
    let depth = 1
    let end = match.index + match[0].length
    const start = end
    for (; depth > 0 && end < text.length; end++) depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0
    found.push(text.slice(start, end - 1))
  }
  // Tailwind's short form: has-[...], group-has-[...], not-has-[...].
  for (const match of text.matchAll(/\bhas-\[((?:[^[\]\s]|\[[^\]\s]*\])+)\]/gu)) found.push(match[1])
  return found
}
const matchesAnyElement = (argument: string) => /:not\(/u.test(argument) || /(?:^|[\s>+~,(_])\*/u.test(argument)

test("the reader of :has() arguments sees both spellings and only the costly ones", () => {
  assert.deepEqual(hasArguments("a:has(> b:is(c, d)):not(:has(e)) { }"), ["> b:is(c, d)", "e"])
  assert.deepEqual(hasArguments(`className="has-[>svg]:px-1 group-has-[[data-open]:not(:disabled)]:p-2"`), [">svg", "[data-open]:not(:disabled)"])
  for (const costly of ["> input:not(:disabled)", "> *", "*", "a > *:hover", ">_*"]) assert.ok(matchesAnyElement(costly), costly)
  for (const cheap of ["> svg", "[data-label*='x']", ":focus-visible", "> button:first-child + button"]) assert.ok(!matchesAnyElement(cheap), cheap)
})

test("no :has() of the app can match just any element", () => {
  const files = globSync(["app/**/*.{css,tsx,ts}", "components/**/*.{css,tsx,ts}", "lib/**/*.{css,tsx,ts}"], { cwd: root })
  const read = files.map(file => ({ file, found: hasArguments(readFileSync(path.join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "")) }))
  assert.ok(read.some(({ file, found }) => file.endsWith("studio-presentation.css") && found.length > 0), "the style sheets were read")
  const costly = read.flatMap(({ file, found }) => found.filter(matchesAnyElement).map(argument => `${file}: :has(${argument})`))
  assert.deepEqual(costly, [])
})
