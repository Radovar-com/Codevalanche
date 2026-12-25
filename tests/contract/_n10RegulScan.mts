// Shared by the n10_reguli guards: walk the shipped sources and drop Rust test-only code.
import { readdirSync, readFileSync, statSync } from "node:fs"

export const ROOT = new URL("../../", import.meta.url)

const TEST_PATH = /(\.test\.|\.spec\.|_tests?\.rs$|_tests?\/|\/tests?\.rs$|\/tests?\/|\/__tests__\/|\/examples\/|\/benches\/|\/node_modules\/|\/target\/)/

/** Source files under `dir` (repo-relative), test files left out. */
export function sourceFiles(dir: string, extensions: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(new URL(dir, ROOT))) {
    const path = `${dir}/${name}`
    if (TEST_PATH.test(`${path}/`) && statSync(new URL(path, ROOT)).isDirectory()) continue
    if (statSync(new URL(path, ROOT)).isDirectory()) sourceFiles(path, extensions, out)
    else if (extensions.test(name) && !TEST_PATH.test(path)) out.push(path)
  }
  return out
}

/** The file's text without `#[cfg(test)] mod name { ... }` blocks (the shipped code only). */
export function shippedText(path: string): string {
  const text = readFileSync(new URL(path, ROOT), "utf8")
  if (!path.endsWith(".rs")) return text
  let out = "", from = 0
  const opener = /#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/g
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    out += text.slice(from, match.index)
    let depth = 1, at = match.index + match[0].length
    while (at < text.length && depth > 0) {
      const c = text[at]
      if (c === "{") depth++
      else if (c === "}") depth--
      at++
    }
    from = at
    opener.lastIndex = at
  }
  return out + text.slice(from)
}
