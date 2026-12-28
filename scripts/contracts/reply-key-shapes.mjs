// The key sets both languages write by hand: JSON objects and serde types in
// Rust, object types, schemas, key lists and reads in TypeScript.
import { readFileSync, readdirSync } from "node:fs"
import ts from "typescript"

const NAME = /^[A-Za-z_]\w*$/u
const SKIPPED = new Set(["node_modules", "target", "tests", "generated", "benches", "examples"])

function files(root, folder, pattern, found = []) {
  for (const entry of readdirSync(new URL(folder, root), { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED.has(entry.name)) files(root, folder + entry.name + "/", pattern, found)
    } else if (pattern.test(entry.name)) found.push(folder + entry.name)
  }
  return found
}
const read = (root, file) => readFileSync(new URL(file, root), "utf8").replaceAll("\r\n", "\n")
// These describe a contract to its generator; their keys never reach the screen.
const DESCRIBES = /(?:^|_)(?:contract|schema|export|samples)$/u
const isTest = file => /(?:^|[/_])tests?\.rs$|_tests?\.rs$|\/tests\//u.test(file)

/** Same length as the source: comments become spaces, string bodies underscores. */
function maskRust(source) {
  const code = source.split(""), strings = []
  const blank = (from, to, mark) => { for (let i = from; i < to; i++) if (code[i] !== "\n") code[i] = mark }
  for (let i = 0; i < source.length;) {
    const start = i, char = source[i]
    if (source.startsWith("//", i)) {
      while (i < source.length && source[i] !== "\n") i++
      blank(start, i, " ")
    } else if (source.startsWith("/*", i)) {
      let depth = 0
      do {
        if (source.startsWith("/*", i)) { depth++; i += 2 }
        else if (source.startsWith("*/", i)) { depth--; i += 2 }
        else i++
      } while (depth && i < source.length)
      blank(start, i, " ")
    } else if (/[br]/u.test(char) && !/\w/u.test(source[i - 1] ?? "") && /^b?r#*"/u.test(source.slice(i, i + 12))) {
      const open = /^b?r(#*)"/u.exec(source.slice(i, i + 12))
      const end = source.indexOf('"' + open[1], i + open[0].length)
      i = end < 0 ? source.length : end + 1 + open[1].length
      blank(start, i, " ")
    } else if (char === '"') {
      for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++
      i++
      blank(start + 1, i - 1, "_")
      strings.push([start, i])
    } else if (char === "'") {
      const literal = /^'(?:\\.[^']*|[^\\'])'/u.exec(source.slice(i, i + 14))
      i += literal ? literal[0].length : 1
      if (literal) blank(start, i, " ")
    } else i++
  }
  return { code: code.join(""), strings }
}

const camel = name => name.replace(/_([a-z0-9])/gu, (_, letter) => letter.toUpperCase())

/** Every keyed object of one Rust source, with the function or type that owns it. */
export function rustObjects(source, file) {
  const { code, strings } = maskRust(source), objects = [], textAt = new Map(strings)
  const stack = []
  let head = 0, pending = null
  const token = /[{}"]|\b(?:fn|struct|enum|mod|impl)\b/gu
  const owner = () => stack.findLast(frame => frame.name)?.name ?? "file"
  const close = frame => { if (frame.keys.size && !DESCRIBES.test(frame.owner)) objects.push({ file, owner: frame.owner, keys: [...frame.keys] }) }
  for (let hit; (hit = token.exec(code));) {
    const at = hit.index
    if (hit[0] === "{") {
      const own = pending && !/;/u.test(code.slice(pending.at, at)) ? pending : null
      const frame = { name: own?.kind === "impl" ? null : own?.name, keys: new Set(), test: stack.at(-1)?.test || own?.test }
      stack.push(frame)
      frame.owner = owner()
      if (own && /struct|enum/u.test(own.kind) && /\b(?:Serialize|Deserialize)\b/u.test(own.attributes)) frame.serde = own
      pending = null
      if (frame.serde?.kind === "struct") for (const key of serdeKeys(code, source, at, frame.serde.attributes)) frame.keys.add(key)
      head = at + 1
    } else if (hit[0] === "}") {
      const frame = stack.pop()
      if (frame && !frame.test) close(frame)
      head = at + 1
    } else if (hit[0] === '"') {
      const end = textAt.get(at)
      if (!end) continue
      token.lastIndex = end
      const text = source.slice(at + 1, end - 1)
      if (stack.length && NAME.test(text) && /^\s*:(?!:)/u.test(code.slice(end, end + 40))) stack.at(-1).keys.add(text)
    } else {
      const name = /^\w+\s+(\w+)/u.exec(code.slice(at, at + 160))?.[1]
      const attributes = source.slice(Math.max(head, code.lastIndexOf(";", at) + 1), at)
      pending = { at, kind: hit[0], name, attributes, test: /#\[(?:cfg\((?:all\()?test|(?:tokio::)?test\b)/u.test(attributes) }
    }
  }
  return objects
}

function serdeKeys(code, source, open, attributes) {
  const keys = [], rename = /rename_all\s*=\s*"(\w+)"/u.exec(attributes)?.[1]
  let depth = 0, start = open + 1
  for (let i = open; i < code.length; i++) {
    if ("{([<".includes(code[i])) depth++
    if ("})]".includes(code[i]) || (code[i] === ">" && !"-=".includes(code[i - 1]))) depth--
    if (depth && !(depth === 1 && code[i] === ",")) continue
    const name = /(?:^|\s)(?:pub(?:\([^)]*\))?\s+)?(?:r#)?([a-z_]\w*)\s*:(?!:)/u.exec(code.slice(start, i).replace(/#\[[\s\S]*?\]\s/gu, text => " ".repeat(text.length)))
    const field = source.slice(start, i), serde = [...field.matchAll(/#\[serde\(([^\]]*)\)\]/gu)].map(match => match[1]).join()
    if (name && !/\bflatten\b|\bskip\b(?!_)/u.test(serde)) {
      keys.push(/rename\s*=\s*"([^"]+)"/u.exec(serde)?.[1] ?? (rename === "camelCase" ? camel(name[1]) : name[1]))
    }
    start = i + 1
    if (!depth) break
  }
  return keys.filter(key => NAME.test(key))
}

const named = node => node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) ? node.name.text : null

/** Every key set of one TypeScript source, with the declaration that owns it. */
export function screenShapes(source, file) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const shapes = []
  const add = (owner, kind, keys) => {
    const own = [...new Set(keys)].filter(key => key && NAME.test(key))
    if (own.length) shapes.push({ file, owner, kind, keys: own })
  }
  const visit = (node, owner, reads) => {
    const isFunction = ts.isFunctionLike(node)
    const own = (isFunction || ts.isVariableDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && named(node)
    if (own) owner = own
    const inner = isFunction ? new Map() : reads
    if (ts.isTypeLiteralNode(node) || ts.isInterfaceDeclaration(node)) add(owner, "type", node.members.map(named))
    if (ts.isObjectLiteralExpression(node)) {
      const schema = ts.isCallExpression(node.parent) && /(?:object|extend)$/iu.test(node.parent.expression.getText(tree))
      add(owner, schema ? "schema" : "written", node.properties.map(named))
    }
    if (ts.isArrayLiteralExpression(node) && node.elements.length > 1 && node.elements.every(ts.isStringLiteral)) {
      add(owner, "list", node.elements.map(element => element.text))
    }
    if (ts.isObjectBindingPattern(node)) add(owner, "read", node.elements.map(element => (element.propertyName ?? element.name).text))
    const access = ts.isPropertyAccessExpression(node) ? node.name
      : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression : null
    if (access && ts.isIdentifier(node.expression) && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) {
      const base = node.expression.text
      inner.set(base, [...(inner.get(base) ?? []), access.text])
    }
    ts.forEachChild(node, child => visit(child, owner, inner))
    if (isFunction || node === tree) for (const keys of inner.values()) add(owner, "read", keys)
  }
  visit(tree, "file", new Map())
  return shapes
}

export function readShapes(root) {
  const rust = ["desktop/native/rust/", "desktop/src-tauri/src/", "desktop/domains/"]
    .flatMap(folder => files(root, folder, /\.rs$/u)).filter(file => !isTest(file) && !/contract\.rs$/u.test(file))
    .flatMap(file => rustObjects(read(root, file), file))
  const screen = ["lib/", "app/"].flatMap(folder => files(root, folder, /(?<!\.d)\.tsx?$/u))
    .flatMap(file => screenShapes(read(root, file), file))
  return { rust, screen }
}
