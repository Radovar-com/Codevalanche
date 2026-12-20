#!/usr/bin/env node
import ts from 'typescript'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

const compact = text => text.replace(/\s+/g, '')
const camel = text => text.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
const normalized = text => compact(text).replace(/\b(?:String|str)\b/g, 'string').replace(/\bbool\b/g, 'boolean').replace(/\b(?:u8|u16|u32|u64|usize|i8|i16|i32|i64|f32|f64)\b/g, 'number')
const lineAt = (text, pos) => text.slice(0, pos).split('\n').length

export function trackedSources(root = process.cwd()) {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, maxBuffer: 32 * 1024 * 1024 }).toString().split('\0')
    .filter(f => /\.(?:ts|tsx|mts|js|mjs|cjs|rs)$/.test(f) && !/^(?:node_modules|test-results|scratchpad|audit|docs|wiki)\//.test(f))
    .flatMap(file => {
      try { return [{ file, text: readFileSync(`${root}/${file}`, 'utf8') }] }
      catch (error) { if (error.code === 'ENOENT') return []; throw error }
    })
}

export function scanSources(sources) {
  const definitions = [], literals = []
  for (const { file, text } of sources) {
    const add = (name, kind, body, pos, fields = []) => definitions.push({ file, line: lineAt(text, pos), name, kind, body, fields })
    if (file.endsWith('.rs')) {
      // Conservative declaration inventory, not a Serde validator: generic and tagged enum equivalence needs review.
      const clean = text.replace(/r#+"[\s\S]*?"#+|"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, match => match.startsWith('//') || match.startsWith('/*') ? match.replace(/[^\n]/g, ' ') : match)
      for (const m of clean.matchAll(/\bpub\s+(struct|enum)\s+(\w+)[^{;]*\{/g)) {
        let end = m.index + m[0].length, depth = 1
        for (; end < clean.length && depth; end++) { if (clean[end] === '{') depth++; if (clean[end] === '}') depth-- }
        const body = clean.slice(m.index + m[0].length, end - 1)
        const attrs = clean.slice(Math.max(0, m.index - 350), m.index).split(/\n\s*\n/).at(-1)
        const fields = [...body.matchAll(/pub\s+(\w+)\s*:\s*([^,]+),?/g)].map(f => {
          const optional = /^Option\s*</.test(f[2]); const type = optional ? f[2].replace(/^Option\s*<([\s\S]*)>\s*$/, '$1') : f[2]
          return `${/rename_all\s*=\s*"camelCase"/.test(attrs) ? camel(f[1]) : f[1]}${optional ? '?' : ''}:${normalized(type)}`
        }).sort()
        add(m[2], m[1], compact(body), m.index, fields)
      }
      for (const m of clean.matchAll(/\bpub\s+const\s+(\w+)\s*:[^=]+?=\s*([^;]+);/g)) add(m[1], 'constant', compact(m[2]), m.index)
      for (const m of clean.matchAll(/"((?:\\.|[^"\\])*)"/g)) if (/^\/api\/|^(?:creator|codevalanche)[.:]/.test(m[1])) literals.push({ file, line: lineAt(text, m.index), name: m[1], body: m[1] })
      continue
    }
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const visit = node => {
      if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        const members = ts.isInterfaceDeclaration(node) ? node.members : ts.isTypeLiteralNode(node.type) ? node.type.members : []
        const fields = members.filter(ts.isPropertySignature).map(p => `${p.name.getText(ast).replace(/^['"]|['"]$/g, '')}${p.questionToken ? '?' : ''}:${normalized(p.type?.getText(ast) ?? 'unknown')}`).sort()
        add(node.name.text, 'type', compact(ts.isInterfaceDeclaration(node) ? members.map(m => m.getText(ast)).join(';') : node.type.getText(ast)), node.getStart(ast), fields)
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const body = node.initializer.getText(ast)
        if (/^z\.(?:object|enum|union|discriminatedUnion|record|array|literal)\s*\(/.test(body)) {
          let expression = node.initializer
          while (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) && ts.isCallExpression(expression.expression.expression)) expression = expression.expression.expression
          const object = ts.isCallExpression(expression) && expression.expression.getText(ast) === 'z.object' ? expression.arguments[0] : null
          const fields = object && ts.isObjectLiteralExpression(object) ? object.properties.filter(ts.isPropertyAssignment).map(p => {
            const value = p.initializer.getText(ast), primitive = /^z\.(string|number|boolean)\(/.exec(value)?.[1]
            return `${p.name.getText(ast)}${/\.optional\(/.test(value) ? '?' : ''}:${primitive ?? compact(value)}${/\.nullable\(/.test(value) ? '|null' : ''}`
          }).sort() : []
          add(node.name.text, 'schema', compact(body), node.getStart(ast), fields)
        }
        else if (/^[A-Z][A-Z0-9_]+$/.test(node.name.text) && !/^(?:require|Object\.freeze|new |[A-Z_]+$)/.test(body)) add(node.name.text, 'constant', compact(body), node.getStart(ast))
      }
      if (ts.isStringLiteralLike(node) && (/^\/api\//.test(node.text) || /(?:event|channel|topic)/i.test(node.parent?.name?.getText(ast) ?? '') || /^(?:addEventListener|removeEventListener|dispatchEvent|CustomEvent|Event|emit|on|once|off)$/.test(node.parent?.expression?.name?.getText(ast) ?? (node.parent?.expression && ts.isIdentifier(node.parent.expression) ? node.parent.expression.text : '')))) literals.push({ file, line: lineAt(text, node.getStart(ast)), name: node.text, body: node.text })
      ts.forEachChild(node, visit)
    }
    visit(ast)
  }
  const groups = []
  const groupBy = (items, keyFor, kind) => {
    const buckets = new Map()
    for (const item of items) { const key = keyFor(item); if (!key) continue; if (!buckets.has(key)) buckets.set(key, []); buckets.get(key).push(item) }
    for (const [key, locations] of buckets) {
      if (new Set(locations.map(l => l.file)).size < 2) continue
      const variants = [...new Set(locations.map(l => l.kind === 'schema' ? l.body : l.fields?.length ? l.fields.join(';') : l.body))]
      groups.push({ kind, key, certainty: 'BĂNUIALĂ', locations: locations.map(({ body: _body, ...l }) => l), differences: variants.length > 1 ? variants : [] })
    }
  }
  groupBy(definitions.filter(d => d.kind !== 'constant'), d => d.name, 'name')
  groupBy(definitions.filter(d => d.kind !== 'constant'), d => {
    const words = d.name.replace(/(?:Schema|V\d+)$/, '').match(/[A-Z][a-z0-9]*/g) ?? []
    return words.length >= 2 ? words.slice(-2).join('') : null
  }, 'name-suffix')
  groupBy(definitions.filter(d => d.fields.length >= 2), d => d.fields.join(';'), 'shape')
  groupBy(definitions.filter(d => d.kind === 'schema'), d => d.body, 'schema-shape')
  groupBy(definitions.filter(d => d.kind === 'constant'), d => d.name, 'constant')
  groupBy(literals, d => d.name, 'literal')
  return { version: 1, definitions, groups: groups.sort((a, b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key)) }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const report = scanSources(trackedSources())
  const out = process.argv.find(a => a.startsWith('--out='))?.slice(6)
  if (out) {
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(report, null, 2) + '\n')
  } else console.log(JSON.stringify(report, null, 2))
}
