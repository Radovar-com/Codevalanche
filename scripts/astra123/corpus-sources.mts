import { createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

export type CorpusSource = {
  source: string; sha256: string; fixture: boolean; excludedReason?: string
  frames: { line: number; value: Record<string, unknown> }[]
  unresolved: { line: number; reason: string }[]
  reconstructed: { line: number; value: Record<string, unknown> }[]
}
const CLAUDE_TYPES = new Set(["assistant", "user", "system", "result", "stream_event", "rate_limit_event"])
const CODEX_TYPES = new Set(["thread.started", "turn.started", "turn.completed", "turn.failed", "item.started", "item.updated", "item.completed", "error", "session_meta", "event_msg", "response_item", "world_state", "turn_context", "token_usage_record"])
export function isWireFrame(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const frame = value as Record<string, unknown>
  return typeof frame.method === "string" && /^(?:thread|turn|item|account|server|session|error)(?:[/.]|$)/u.test(frame.method)
    || typeof frame.type === "string" && (CLAUDE_TYPES.has(frame.type) || CODEX_TYPES.has(frame.type) || /^(?:thread|turn|item|account)[/.]/u.test(frame.type))
    || frame.format === "codevalanche.assistant_delta.v1"
    || frame.schema === "codevalanche.harness_semantic_event.v1" || frame.schema === "creator.harness_semantic_event.v1"
}
function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.posix.join(directory, entry.name)
    return entry.isDirectory() ? files(file) : entry.isFile() ? [file] : []
  })
}
/** Static extraction only. Test children, imports, shell snippets and providers are never executed. */
export function collectCorpusSources(root = process.cwd()): CorpusSource[] {
  const output: CorpusSource[] = []
  for (const file of files(path.join(root, "tests")).sort()) {
    const source = path.relative(root, file).split(path.sep).join("/")
    if (source.includes("astra123") || !/\.(?:m?[jt]s|jsonl?)$/u.test(source)) continue
    const text = readFileSync(file, "utf8")
    const fixture = /tests\/(?:_fixtures|fixtures)\/.*(?:claude|codex|local[-_]?engine)/iu.test(source)
    if (!fixture && !/(?:codex|claude|local[-_ ](?:model|engine))/iu.test(text)) continue
    if (!fixture && !/(?:method|stream_event|assistant_delta|harness_semantic_event|this\.send)/u.test(text)) continue
    const row: CorpusSource = { source, sha256: createHash("sha256").update(text).digest("hex"), fixture, frames: [], unresolved: [], reconstructed: [] }
    if (/\.jsonl?$/u.test(file)) {
      const values = file.endsWith(".jsonl") ? text.split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line)) : [JSON.parse(text)]
      values.forEach((value, index) => {
        if (isWireFrame(value)) row.frames.push({ line: index + 1, value })
        else if (source.includes("local-engine-facade/captured/") && Array.isArray(value.messages)) {
          value.messages.forEach((message: Record<string, unknown>) => {
            // A facade request is not a native CLI frame. Reconstruct its message/tool structure.
            const sanitized = replaceFixtureText(message) as Record<string, unknown>
            row.frames.push({ line: index + 1, value: { type: sanitized.role === "assistant" ? "assistant" : "user", message: sanitized, fixtureDerivation: "semi-synthetic facade request message" } })
          })
        }
      })
    } else {
      const ast = ts.createSourceFile(source, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
      const visit = (node: ts.Node) => {
        if (ts.isObjectLiteralExpression(node)) {
          const names = node.properties.flatMap(property => ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? [property.name.text] : [])
          if (names.some(name => ["type", "method", "format", "schema"].includes(name))) {
            const value = literal(node)
            if (isWireFrame(value)) row.frames.push({ line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1, value })
            else {
              const marker = node.properties.find(property => ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && ["method", "type", "format", "schema"].includes(property.name.text))
              if (marker && ts.isPropertyAssignment(marker)) {
                const candidate = literal(marker.initializer)
                if (typeof candidate === "string" && isWireFrame({ [(marker.name as ts.Identifier | ts.StringLiteral).text]: candidate })) {
                  const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
                  row.unresolved.push({ line, reason: "Dynamic leaves replaced with deterministic schema placeholders; never executed or claimed as original values." })
                  row.reconstructed.push({ line, value: reconstruct(node) as Record<string, unknown> })
                }
              }
            }
          }
        }
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          const text = node.text.trim()
          if (text.startsWith("{")) { try { const value = JSON.parse(text); if (isWireFrame(value)) row.frames.push({ line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1, value }) } catch { /* shell snippets are not JSON */ } }
        }
        ts.forEachChild(node, visit)
      }
      visit(ast)
    }
    if (!row.frames.length && !row.reconstructed.length && fixture) row.excludedReason = /(?:PROVENANCE|census|schema|wire-|compaction|calibration)/iu.test(source) ? "Non-stream schema, provenance or calibration metadata; inventoried but not counted as a replayed flow." : "Helper/data fixture without native wire frames; inventoried but not counted as a replayed flow."
    if (row.frames.length || row.unresolved.length || fixture) output.push(row)
  }
  // Preserve the wire examples of the removed Node tests under their original
  // source labels. The remaining deadline test still contributes its own frames.
  const legacy = path.join(root, "scripts/astra123/retired-node-frames.jsonl")
  const bySource = new Map(output.map(row => [row.source, row]))
  for (const line of readFileSync(legacy, "utf8").trimEnd().split(/\r?\n/u)) {
    const row: CorpusSource = JSON.parse(line)
    const current = bySource.get(row.source)
    if (current) current.frames.unshift(...row.frames)
    else bySource.set(row.source, row)
  }
  return [...bySource.values()].sort((a, b) => a.source < b.source ? -1 : a.source > b.source ? 1 : 0)
}
function literal(node: ts.Node): unknown {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (node.kind === ts.SyntaxKind.NullKeyword) return null
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) return -Number(node.operand.text)
  if (ts.isArrayLiteralExpression(node)) { const values = node.elements.map(literal); return values.includes(undefined) ? undefined : values }
  if (ts.isObjectLiteralExpression(node)) {
    const value: Record<string, unknown> = Object.create(null)
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) return undefined
      const field = literal(property.initializer)
      if (field === undefined) return undefined
      value[property.name.text] = field
    }
    return value
  }
  return undefined
}

/** Rebuilds a protocol shape, retaining literal fields and replacing executable expressions. */
function reconstruct(node: ts.Node, key = "", seen = new Set<ts.Node>()): unknown {
  if (seen.has(node)) return placeholder(key)
  const nextSeen = new Set(seen).add(node)
  if (ts.isIdentifier(node)) {
    const binding = findBinding(node)
    if (binding) return reconstruct(binding, key, nextSeen)
  }
  if (ts.isPropertyAccessExpression(node)) {
    const owner = reconstruct(node.expression, "", nextSeen)
    if (owner && typeof owner === "object" && node.name.text in owner) return (owner as Record<string, unknown>)[node.name.text]
  }
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) return reconstruct(node.expression, key, nextSeen)
  const value = literal(node)
  if (value !== undefined) return value
  if (ts.isObjectLiteralExpression(node)) {
    const output: Record<string, unknown> = Object.create(null)
    for (const property of node.properties) {
      if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) output[property.name.text] = reconstruct(property.initializer, property.name.text, nextSeen)
      else if (ts.isShorthandPropertyAssignment(property)) {
        const binding = findBinding(property.name)
        output[property.name.text] = binding ? reconstruct(binding, property.name.text, nextSeen) : placeholder(property.name.text)
      } else if (ts.isSpreadAssignment(property)) {
        const spread = reconstruct(property.expression, "", nextSeen)
        if (spread && typeof spread === "object" && !Array.isArray(spread)) Object.assign(output, spread)
      }
    }
    return output
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(element => reconstruct(element, key, nextSeen))
  return placeholder(key)
}
function placeholder(key: string): unknown {
  if (/^(?:id|.*Id|.*_id)$/u.test(key)) return `fixture-${key}`
  if (/^(?:params|raw|item|message|event|usage|input|output|result|error|metadata|rateLimits|rate_limit_info)$/u.test(key)) return {}
  if (/^(?:content|tools|permissions|items|actions|commandActions)$/u.test(key)) return []
  if (/(?:Code|_code|tokens|Tokens|duration|percent|Percent|index)$/u.test(key)) return 0
  if (/^(?:done|is_error|isError|retryable)$/u.test(key)) return false
  if (/(?:timestamp|At|_at)$/u.test(key)) return "2026-10-01T00:00:00.000Z"
  return "Fixture dynamic value."
}

function replaceFixtureText(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map(item => replaceFixtureText(item, key))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, replaceFixtureText(item, field)]))
  if (typeof value !== "string") return value
  if (["type", "role", "name", "id", "tool_use_id", "tool_call_id"].includes(key)) return value
  return `Fixture ${key || "content"} (${Buffer.byteLength(value)} bytes).`
}

function findBinding(identifier: ts.Identifier): ts.Expression | null {
  for (let scope: ts.Node | undefined = identifier.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue
    for (const statement of [...scope.statements].reverse()) {
      if (!ts.isVariableStatement(statement) || statement.getStart() >= identifier.getStart()) continue
      for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.name.text === identifier.text && declaration.initializer) return declaration.initializer
    }
  }
  return null
}
