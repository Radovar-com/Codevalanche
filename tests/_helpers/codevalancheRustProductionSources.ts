import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"

/** Preserve offsets and Rust syntax while masking comments and quoted data. */
function syntaxOnly(source: string): string {
  const chars = source.split("")
  const blank = (start: number, end: number) => {
    for (let i = start; i < end; i += 1) if (chars[i] !== "\n") chars[i] = " "
  }
  for (let i = 0; i < source.length;) {
    const start = i
    if (source.startsWith("//", i)) {
      const end = source.indexOf("\n", i)
      i = end < 0 ? source.length : end
    } else if (source.startsWith("/*", i)) {
      i += 2
      let depth = 1
      while (i < source.length && depth) {
        if (source.startsWith("/*", i)) { depth += 1; i += 2 }
        else if (source.startsWith("*/", i)) { depth -= 1; i += 2 }
        else i += 1
      }
      assert.equal(depth, 0, "unterminated Rust block comment")
    } else {
      const raw = /^(?:br|r)(#*)"/u.exec(source.slice(i))
      if (raw) {
        const end = source.indexOf(`"${raw[1]}`, i + raw[0].length)
        assert.ok(end >= 0, "unterminated Rust raw string")
        i = end + 1 + raw[1]!.length
      } else if (source[i] === '"') {
        i += 1
        while (i < source.length && source[i] !== '"') i += source[i] === "\\" ? 2 : 1
        assert.ok(i < source.length, "unterminated Rust string")
        i += 1
      } else {
        // Lifetimes such as 'a are syntax; only complete character literals are data.
        const character = /^'(?:\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\r\n])'/u.exec(source.slice(i))
        if (character) i += character[0].length
        else { i += 1; continue }
      }
    }
    blank(start, i)
  }
  return chars.join("")
}

/** Exclude each test-only item, including a test module before later production items. */
export function codevalancheRustProductionSource(source: string): string {
  const syntax = syntaxOnly(source)
  const chars = source.split("")
  for (const match of syntax.matchAll(/#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/gu)) {
    const start = match.index
    let i = start + match[0].length
    let brackets = 0
    for (; i < syntax.length; i += 1) {
      if (syntax[i] === "[") brackets += 1
      else if (syntax[i] === "]") brackets -= 1
      else if (!brackets && syntax[i] === ";") { i += 1; break }
      else if (!brackets && syntax[i] === "{") {
        let braces = 1
        for (i += 1; i < syntax.length && braces; i += 1) {
          if (syntax[i] === "{") braces += 1
          else if (syntax[i] === "}") braces -= 1
        }
        assert.equal(braces, 0, "unterminated test-only Rust item")
        break
      }
    }
    for (let j = start; j < i; j += 1) if (chars[j] !== "\n") chars[j] = " "
  }
  return chars.join("")
}

/** Follow declared production file modules, including explicit #[path] owners; each source comes with its repository-relative path. */
export function codevalancheRustProductionSourceFiles(root: string, entry: string): Array<{ file: string; source: string }> {
  const seen = new Set<string>()
  const sources: Array<{ file: string; source: string }> = []
  function visit(file: string, moduleDirectory: string): void {
    const absolute = path.resolve(root, file)
    if (seen.has(absolute)) return
    const relative = path.relative(root, absolute)
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "Rust module escaped repository")
    seen.add(absolute)
    const source = codevalancheRustProductionSource(readFileSync(absolute, "utf8"))
    sources.push({ file: relative.split(path.sep).join("/"), source })
    const syntax = syntaxOnly(source)
    for (const match of syntax.matchAll(/\bmod\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/gu)) {
      const name = match[1]!
      const prefix = source.slice(0, match.index)
      const explicit = /#\s*\[\s*path\s*=\s*"([^"]+)"\s*\]\s*(?:pub(?:\([^)]*\))?\s*)?$/u.exec(prefix)
      let target = explicit ? path.resolve(path.dirname(absolute), explicit[1]!) : path.resolve(moduleDirectory, `${name}.rs`)
      if (!explicit) {
        try { readFileSync(target, "utf8") }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
          target = path.resolve(moduleDirectory, name, "mod.rs")
        }
      }
      const nextDirectory = path.basename(target) === "mod.rs" ? path.dirname(target) : path.join(path.dirname(target), path.basename(target, ".rs"))
      visit(target, nextDirectory)
    }
  }
  const absolute = path.resolve(root, entry)
  const entryName = path.basename(absolute)
  const moduleDirectory = ["main.rs", "lib.rs", "mod.rs"].includes(entryName)
    ? path.dirname(absolute)
    : path.join(path.dirname(absolute), path.basename(absolute, ".rs"))
  visit(absolute, moduleDirectory)
  return sources
}

/** Follow declared production file modules, including explicit #[path] owners. */
export function codevalancheRustProductionSources(root: string, entry: string): string[] {
  return codevalancheRustProductionSourceFiles(root, entry).map((entry) => entry.source)
}
