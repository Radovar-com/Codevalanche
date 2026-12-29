/**
 * Strict readers for the owner constants of scripts/contracts/generate-wire-constants.mjs.
 *
 * A wire constant is read from the SYNTAX of its owner, never guessed:
 *
 *   Rust        `[pub[(crate|super)]] const NAME: TYPE = EXPR;` declared exactly
 *               once in the file (comments removed first), TYPE an integer type
 *               or `&str` / `&'static str`, EXPR an integer literal, a product or
 *               sum of integer literals, or one plain string literal.
 *   Duration    literal Duration::from_secs or Duration::from_millis, in milliseconds.
 *   TypeScript  a top-level `[export] const NAME = EXPR` (optionally `as const`),
 *               EXPR a string literal or an integer expression as above (AST).
 *
 * A VOCABULARY is a third kind, `string-list`: a closed list of plain string
 * literals, read in the owner's order. Rust `const NAME: &[&str] = &[..];` (also
 * `&'static [&'static str]`) or `const NAME: [&str; N] = [..];` (N must equal the
 * element count); TypeScript `[export] const NAME = [..] as const`. The order is part
 * of the contract and is kept; an empty list and a repeated member are refusals; so
 * are a spread, a reference, a macro, a non-string element and a type annotation.
 *
 * Anything else -- a reference to another constant, a raw string, a suffixed or
 * float literal, a cfg-split declaration, an escape the reader does not know --
 * is a refusal. A refusal fails the generator; it never becomes a default.
 */

import ts from "typescript"

export class WireConstantRefusal extends Error {
  constructor(message) {
    super(message)
    this.name = "WireConstantRefusal"
  }
}

const RUST_INTEGER_TYPES = new Set(["u8", "u16", "u32", "u64", "usize", "i8", "i16", "i32", "i64", "isize"])

/** Removes `//` and `/* *\/` comments (nested), leaving string and char literals intact. */
export function stripRustComments(source) {
  let out = ""
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") index += 1
      continue
    }
    if (char === "/" && next === "*") {
      let depth = 1
      index += 2
      while (index < source.length && depth > 0) {
        if (source[index] === "/" && source[index + 1] === "*") { depth += 1; index += 2 }
        else if (source[index] === "*" && source[index + 1] === "/") { depth -= 1; index += 2 }
        else index += 1
      }
      out += " "
      continue
    }
    // Raw strings (r"..", r#".."#, br#".."#) may hold quotes and slashes; copy them whole.
    if (char === "r" && (next === "\"" || next === "#") && !/[A-Za-z0-9_]/u.test(source[index - 1] === "b" ? (source[index - 2] ?? "") : (source[index - 1] ?? ""))) {
      const hashes = /^r(#*)"/u.exec(source.slice(index, index + 260))?.[1]
      if (hashes !== undefined) {
        const close = source.indexOf(`"${hashes}`, index + 2 + hashes.length)
        const end = close < 0 ? source.length : close + 1 + hashes.length
        out += source.slice(index, end)
        index = end
        continue
      }
    }
    if (char === "\"") {
      const start = index
      index += 1
      while (index < source.length && source[index] !== "\"") index += source[index] === "\\" ? 2 : 1
      index += 1
      out += source.slice(start, index)
      continue
    }
    // A char literal ('"' or '\'') would otherwise open a string. Lifetimes ('a) are left alone.
    if (char === "'" && (source[index + 2] === "'" || (next === "\\" && source.indexOf("'", index + 2) <= index + 10))) {
      const end = next === "\\" ? source.indexOf("'", index + 3) : index + 2
      out += source.slice(index, end + 1)
      index = end + 1
      continue
    }
    out += char
    index += 1
  }
  return out
}

function evaluateIntegerTerms(expression, where) {
  const text = expression.trim()
  if (!/^[0-9_]+(?:\s*[*+]\s*[0-9_]+)*$/u.test(text)) {
    throw new WireConstantRefusal(`${where}: ${JSON.stringify(text)} is not an integer literal expression`)
  }
  // Products bind tighter than sums; integer literals only.
  let total = 0n
  for (const sum of text.split("+")) {
    let product = 1n
    for (const factor of sum.split("*")) {
      const digits = factor.trim().replaceAll("_", "")
      if (!/^[0-9]+$/u.test(digits)) throw new WireConstantRefusal(`${where}: ${JSON.stringify(factor.trim())} is not an integer literal`)
      product *= BigInt(digits)
    }
    total += product
  }
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new WireConstantRefusal(`${where}: ${total} is not exactly representable on the JavaScript channel`)
  }
  return Number(total)
}

const RUST_ESCAPES = new Map([["\\\"", "\""], ["\\\\", "\\"], ["\\n", "\n"], ["\\t", "\t"], ["\\r", "\r"], ["\\0", "\0"]])

function evaluateRustString(literal, where) {
  const body = /^"((?:[^"\\]|\\.)*)"$/su.exec(literal.trim())?.[1]
  if (body === undefined) throw new WireConstantRefusal(`${where}: ${JSON.stringify(literal.trim())} is not one plain string literal`)
  return body.replace(/\\./gsu, (escape) => {
    const value = RUST_ESCAPES.get(escape)
    if (value === undefined) throw new WireConstantRefusal(`${where}: unsupported escape ${escape}`)
    return value
  })
}

/** A vocabulary is closed and ordered: at least one member, each member once. */
function checkVocabulary(items, where) {
  if (items.length === 0) throw new WireConstantRefusal(`${where}: a vocabulary has at least one member`)
  const repeated = items.find((item, index) => items.indexOf(item) !== index)
  if (repeated !== undefined) throw new WireConstantRefusal(`${where}: ${JSON.stringify(repeated)} is listed more than once`)
  return items
}

const RUST_STRING_LIST_TYPE = /^(?:&(?:'static )?\[&(?:'static )?str\]|\[&(?:'static )?str; ([0-9_]+)\])$/u

/** `&["a", "b",]` for a slice type, `["a", "b"]` for `[&str; N]`: plain string literals only. */
function evaluateRustStringList(expression, type, declaredLength, where) {
  const body = /^(&?)\[([\s\S]*)\]$/u.exec(expression.trim())
  if (body === null) throw new WireConstantRefusal(`${where}: ${JSON.stringify(expression.trim().slice(0, 60))} is not an array literal`)
  if ((body[1] === "&") !== (declaredLength === undefined)) {
    throw new WireConstantRefusal(`${where}: ${type} is initialised with ${body[1] === "&" ? "&[..]" : "[..]"}, which is not the form of its type`)
  }
  const items = []
  let rest = body[2].trim()
  while (rest.length > 0) {
    const element = /^("(?:[^"\\]|\\.)*")\s*(?:,\s*|$)/su.exec(rest)
    if (element === null) throw new WireConstantRefusal(`${where}: ${JSON.stringify(rest.slice(0, 40))} is not a plain string literal element`)
    items.push(evaluateRustString(element[1], where))
    rest = rest.slice(element[0].length)
  }
  if (declaredLength !== undefined && Number(declaredLength.replaceAll("_", "")) !== items.length) {
    throw new WireConstantRefusal(`${where}: the type says ${declaredLength} elements and the literal has ${items.length}`)
  }
  return checkVocabulary(items, where)
}

/**
 * The value of a Rust constant, by name, from source text.
 * @returns {{ kind: "integer" | "string", type: string, value: number | string } | { kind: "string-list", type: string, value: string[] }}
 */
export function readRustConstant(source, name, where = name) {
  if (!/^[A-Z][A-Z0-9_]*$/u.test(name)) throw new WireConstantRefusal(`${where}: ${name} is not a constant name`)
  const code = stripRustComments(source)
  const pattern = new RegExp(`(?:^|[;{}\\n])\\s*(?:#\\[[^\\]]*\\]\\s*)*(?:pub(?:\\s*\\((?:crate|super)\\))?\\s+)?const\\s+${name}\\s*:\\s*((?:[^=;\\[]|\\[[^\\]]*\\])+?)\\s*=\\s*((?:"(?:[^"\\\\]|\\\\.)*"|[^;"])+);`, "gu")
  const matches = [...code.matchAll(pattern)]
  if (matches.length === 0) throw new WireConstantRefusal(`${where}: no \`const ${name}\` is declared`)
  if (matches.length > 1) throw new WireConstantRefusal(`${where}: \`const ${name}\` is declared ${matches.length} times`)
  const type = matches[0][1].replace(/\s+/gu, " ").trim()
  const expression = matches[0][2]
  if (type === "Duration") {
    const call = /^Duration::from_(secs|millis)\(\s*([0-9][0-9_]*)\s*\)$/u.exec(expression.trim())
    if (!call) throw new WireConstantRefusal(where + ": expected a literal duration")
    const value = evaluateIntegerTerms(call[2] + (call[1] === "secs" ? "*1000" : ""), where)
    return { kind: "integer", type: "Duration (ms)", value }
  }
  if (RUST_INTEGER_TYPES.has(type)) {
    const value = evaluateIntegerTerms(expression, where)
    if (type.startsWith("u") && value < 0) throw new WireConstantRefusal(`${where}: negative ${type}`)
    return { kind: "integer", type, value }
  }
  if (type === "&str" || type === "&'static str") return { kind: "string", type: "&str", value: evaluateRustString(expression, where) }
  const list = RUST_STRING_LIST_TYPE.exec(type)
  if (list !== null) {
    const value = evaluateRustStringList(expression, type, list[1], where)
    return { kind: "string-list", type: list[1] === undefined ? "&[&str]" : `[&str; ${value.length}]`, value }
  }
  throw new WireConstantRefusal(`${where}: type ${JSON.stringify(type)} is outside the wire-constant subset`)
}

function evaluateTypeScript(node, where) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    if (ts.isAsExpression(node) && !(ts.isTypeReferenceNode(node.type) && node.type.typeName.getText() === "const")) {
      throw new WireConstantRefusal(`${where}: a type assertion other than \`as const\``)
    }
    node = node.expression
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { kind: "string", value: node.text }
  // A route typed through the generated route catalog: `codevalancheRoutePath("/api/...")`
  // with no parameters returns that literal path, unchanged.
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "codevalancheRoutePath"
    && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) && !node.arguments[0].text.includes(":")) {
    return { kind: "string", value: node.arguments[0].text }
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items = node.elements.map((element) => {
      if (!ts.isStringLiteral(element) && !ts.isNoSubstitutionTemplateLiteral(element)) {
        throw new WireConstantRefusal(`${where}: ${element.getText()} is not a plain string literal element`)
      }
      return element.text
    })
    return { kind: "string-list", value: checkVocabulary(items, where) }
  }
  const integer = (expression) => {
    while (ts.isParenthesizedExpression(expression)) expression = expression.expression
    if (ts.isNumericLiteral(expression)) {
      if (!/^[0-9][0-9_]*$/u.test(expression.getText())) throw new WireConstantRefusal(`${where}: ${expression.getText()} is not a decimal integer literal`)
      return BigInt(expression.getText().replaceAll("_", ""))
    }
    if (ts.isBinaryExpression(expression)) {
      const left = integer(expression.left)
      const right = integer(expression.right)
      if (expression.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return left * right
      if (expression.operatorToken.kind === ts.SyntaxKind.PlusToken) return left + right
    }
    throw new WireConstantRefusal(`${where}: ${expression.getText()} is not an integer literal expression`)
  }
  const value = integer(node)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new WireConstantRefusal(`${where}: ${value} is not a safe integer`)
  return { kind: "integer", value: Number(value) }
}

/**
 * The value of a top-level TypeScript constant, by name, from source text.
 * @returns {{ kind: "integer" | "string", value: number | string } | { kind: "string-list", value: string[] }}
 */
export function readTypeScriptConstant(source, name, where = name) {
  const tree = ts.createSourceFile("owner.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const found = []
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) found.push(declaration)
    }
  }
  if (found.length !== 1) throw new WireConstantRefusal(`${where}: ${found.length === 0 ? "no" : found.length} top-level \`const ${name}\``)
  if (!found[0].initializer) throw new WireConstantRefusal(`${where}: \`const ${name}\` has no initializer`)
  if (found[0].type) throw new WireConstantRefusal(`${where}: \`const ${name}\` carries a type annotation; the owner is its literal`)
  return evaluateTypeScript(found[0].initializer, where)
}

/** Reads `file:NAME` from text according to the file's language. */
export function readOwnerConstant(file, source, name) {
  const where = `${file}:${name}`
  if (file.endsWith(".rs")) return readRustConstant(source, name, where)
  if (/\.(?:m?ts|tsx)$/u.test(file)) return readTypeScriptConstant(source, name, where)
  throw new WireConstantRefusal(`${where}: an owner must be a Rust or TypeScript source file`)
}
