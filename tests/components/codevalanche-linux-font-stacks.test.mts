// Linux UI (17 Dec 2026): WebKitGTK resolves none of system-ui, "Segoe UI", ui-monospace or Consolas, so the
// interface and code stacks carry Linux names. Those names must come AFTER the Windows/macOS ones (Windows and
// macOS never reach them: pixel-identical there), and the size-matched faces may only point at installed fonts.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { deriveCodevalancheFontStacks } from "../../lib/ui/theme-derivation.ts"
import { DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT } from "../../lib/ui/theme-state.ts"

const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8")
const families = (stack: string) => stack.split(",").map(name => name.trim().replace(/^["']|["']$/g, ""))
const before = (stack: string[], first: string, then: string) => {
  assert.ok(stack.includes(first), `${first} in ${stack.join(", ")}`)
  assert.ok(stack.includes(then), `${then} in ${stack.join(", ")}`)
  assert.ok(stack.indexOf(first) < stack.indexOf(then), `${first} before ${then}`)
}

test("the interface stack keeps system-ui and Segoe UI first and adds the Linux faces after them", () => {
  const match = css.match(/\.font-codevalanche-system\s*\{\s*--font-codevalanche:\s*([^;]+);/u)
  assert.ok(match, "the .font-codevalanche-system stack")
  const stack = families(match[1])
  assert.equal(stack[0], "system-ui")
  for (const linux of ["Codevalanche Linux UI", "Ubuntu Sans", "Cantarell", "Noto Sans"]) before(stack, "Segoe UI", linux)
  assert.equal(stack.at(-1), "sans-serif")
})

test("the code stacks stop at Consolas on Windows and reach the Linux mono after it", () => {
  const code = families(deriveCodevalancheFontStacks(DEFAULT_CODEVALANCHE_THEME_SEEDS_BY_VARIANT.light).code)
  assert.equal(code[0], "ui-monospace")
  for (const linux of ["Codevalanche Linux Mono", "Ubuntu Sans Mono"]) before(code, "Consolas", linux)
  const tailwind = css.match(/@theme\s*\{\s*--font-mono:\s*([^;]+);/u)
  assert.ok(tailwind, "the @theme --font-mono override")
  before(families(tailwind[1]), "Consolas", "Codevalanche Linux Mono")
})

test("the Linux faces only alias installed fonts: no file ships and nothing is fetched", () => {
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/gu)].map(face => face[1])
  const linux = faces.filter(face => /font-family:\s*"Codevalanche Linux (UI|Mono)"/u.test(face))
  assert.equal(linux.length, 3)
  for (const face of linux) {
    assert.match(face, /src:\s*local\("Ubuntu Sans( Italic| Mono)?"\);/u)
    assert.doesNotMatch(face, /url\(/u)
    assert.match(face, /size-adjust:\s*\d+(\.\d+)?%;/u)
  }
})

test("WebKit-only search-field rule stays behind a feature WebView2 does not support", () => {
  assert.match(css, /@supports \(hanging-punctuation: first\) \{\s*\[data-slot="search-field"\] input\[type="search"\]::-webkit-search-cancel-button \{\s*display: none;/u)
})
