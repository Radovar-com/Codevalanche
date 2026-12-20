// Rapid source check. Follow Playlist imports and compare selector uses with
// renderer attributes. For open-ended runtime values (for example file names),
// check the emitted ID family. Only finite string types can prove the suffix.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { parsePlaylist } from './lib/playlist.mjs'

const ts = createRequire(import.meta.url)('typescript')
const HOLE = '\0'
const EACH = Symbol('array element')
const selectorCalls = new Set(['locator', 'frameLocator', 'querySelector', 'querySelectorAll', 'closest', 'matches', 'waitForSelector'])
const extensions = /\.(?:[cm]?[jt]s|[jt]sx)$/
const portable = file => file.replaceAll('\\', '/')
const distinct = values => [...new Set(values)]
const nameOf = node => node && (ts.isIdentifier(node) || ts.isStringLiteral(node)) ? node.text : undefined
const memberName = node => ts.isPropertyAccessExpression(node) ? node.name.text
  : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : undefined

function walk(node, visit) {
  visit(node)
  ts.forEachChild(node, child => walk(child, visit))
}

function sourceFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = join(dir, entry.name)
    if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', '__tests__', '__fixtures__'].includes(entry.name)) {
      return sourceFiles(file)
    }
    return entry.isFile() && extensions.test(entry.name) && !/\.(?:d|test|spec)\.[^.]+$/.test(entry.name) ? [file] : []
  })
}

function selection(root) {
  const specs = join(root, 'teste/specs')
  const rows = parsePlaylist(readFileSync(join(root, 'teste/PLAYLIST.md'), 'utf8'))
  return rows.map(({ id }) => join(specs, id + '.spec.ts'))
}

function createSourceProgram(root, ui, specs) {
  const options = {
    allowJs: true, noLib: true, noEmit: true, types: [],
    jsx: ts.JsxEmit.Preserve, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    paths: { '@/*': [portable(join(root, '*'))] },
  }
  const host = ts.createCompilerHost(options)
  const withinRepo = file => {
    const path = portable(relative(root, file))
    return !isAbsolute(path) && !path.startsWith('../') && !path.split('/').includes('node_modules')
  }
  host.fileExists = file => withinRepo(file) && ts.sys.fileExists(file)
  host.directoryExists = dir => withinRepo(dir) && ts.sys.directoryExists(dir)
  return {
    program: ts.createProgram([...ui, ...specs], options, host),
    resolveImport: (file, name) => ts.resolveModuleName(name, file, options, host).resolvedModule?.resolvedFileName,
  }
}

function playlistSources(program, resolveImport, specs, root) {
  const selected = new Set()
  const visit = source => {
    if (selected.has(source)) return
    selected.add(source)
    if (source.parseDiagnostics.length) throw new Error('Sintaxă invalidă în ' + relative(root, source.fileName))
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
      if (statement.importClause?.isTypeOnly || statement.isTypeOnly) continue
      const name = nameOf(statement.moduleSpecifier)
      const file = name && resolveImport(source.fileName, name)
      if (file && portable(relative(root, file)).startsWith('teste/')) {
        const target = program.getSourceFile(file)
        if (target) visit(target)
      }
    }
  }
  for (const file of specs) {
    const source = program.getSourceFile(file)
    if (!source) throw new Error('Lipsește proba din Playlist ' + relative(root, file))
    visit(source)
  }
  return selected
}

function jsxValue(attribute) {
  const value = attribute.initializer
  return value && (ts.isJsxExpression(value) ? value.expression : value)
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression
  return node
}

function indexRenderer(sources, declaration) {
  const props = new Map()
  const sinks = []
  for (const source of sources) {
    if (!source) continue
    walk(source, node => {
      if (ts.isJsxAttribute(node)) {
        const value = jsxValue(node)
        if (!value) return
        if (node.name.text === 'data-testid') sinks.push({ value })
        const component = declaration(node.parent.parent.tagName)
        if (!component) return
        if (!props.has(component)) props.set(component, new Map())
        const attributes = props.get(component)
        if (!attributes.has(node.name.text)) attributes.set(node.name.text, [])
        attributes.get(node.name.text).push(value)
      }
      if (ts.isJsxSpreadAttribute(node)) sinks.push({ value: node.expression, spread: true })
      if (ts.isCallExpression(node) && node.arguments[1]
        && (memberName(node.expression) ?? nameOf(node.expression)) === 'createElement') {
        sinks.push({ value: node.arguments[1], spread: true })
      }
      if (ts.isCallExpression(node) && memberName(node.expression) === 'setAttribute'
        && nameOf(node.arguments[0]) === 'data-testid' && node.arguments[1]) sinks.push({ value: node.arguments[1] })
    })
  }
  return { props, sinks }
}

function valueReader(checker, declaration, props) {
  function attribute(parameter, key) {
    const fn = parameter.parent
    if (fn.parameters?.[0] !== parameter) return []
    const owner = ts.isVariableDeclaration(fn.parent) ? fn.parent : fn
    return props.get(owner)?.get(key) ?? []
  }

  // Follow a member through object literals, destructured props and the element
  // of an options.map callback. JSX inputs are tied to their component symbol.
  function origins(raw, keys, bindings, budget) {
    const node = unwrap(raw)
    if (!node || budget <= 0) return []
    const next = (value, remaining = keys) => origins(value, remaining, bindings, budget - 1)
    const member = memberName(node)
    if (member !== undefined) return next(node.expression, [member, ...keys])
    if (ts.isIdentifier(node)) {
      const decl = declaration(node)
      if (!decl) return []
      if (bindings.has(decl)) return next(bindings.get(decl))
      if (ts.isVariableDeclaration(decl)) return next(decl.initializer)
      if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
        const key = nameOf(decl.propertyName ?? decl.name)
        const target = decl.parent.parent
        if (ts.isParameter(target)) return attribute(target, key).flatMap(value => next(value))
        if (ts.isVariableDeclaration(target)) return next(target.initializer, [key, ...keys])
      }
      if (ts.isParameter(decl)) {
        const caller = decl.parent.parent
        if (decl.parent.parameters[0] === decl && ts.isCallExpression(caller)
          && caller.arguments[0] === decl.parent && memberName(caller.expression) === 'map') {
          return next(caller.expression.expression, [EACH, ...keys])
        }
        const [key, ...rest] = keys
        return attribute(decl, key).flatMap(value => next(value, rest))
      }
      return []
    }
    if (!keys.length) return [node]
    if (ts.isConditionalExpression(node)) return [...next(node.whenTrue), ...next(node.whenFalse)]
    const [key, ...rest] = keys
    if (key === EACH && ts.isArrayLiteralExpression(node)) {
      return node.elements.flatMap(value => ts.isSpreadElement(value) ? next(value.expression) : next(value, rest))
    }
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.flatMap(property => {
        if (ts.isSpreadAssignment(property)) return next(property.expression)
        if (ts.isPropertyAssignment(property) && nameOf(property.name) === key) return next(property.initializer, rest)
        if (ts.isShorthandPropertyAssignment(property) && property.name.text === key) {
          return next(checker.getShorthandAssignmentValueSymbol(property)?.valueDeclaration?.initializer, rest)
        }
        return []
      })
    }
    return []
  }

  function finiteValues(node) {
    const type = checker.getTypeAtLocation(node)
    const members = (type.isUnion() ? type.types : [type]).filter(item => !(item.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)))
    return members.length <= 24 && members.every(item => item.isStringLiteral()) ? members.map(item => item.value) : []
  }

  function read(raw, bindings = new Map(), budget = 18) {
    const node = unwrap(raw)
    if (!node || budget <= 0) return []
    const sub = value => read(value, bindings, budget - 1)
    const fragment = value => {
      const resolved = sub(value)
      return resolved.length ? resolved : [HOLE]
    }
    const append = (left, right) => left.flatMap(a => right.map(b => a + b))
    if (ts.isStringLiteralLike(node)) return [node.text]
    if (ts.isTemplateExpression(node)) {
      return node.templateSpans.reduce((values, span) =>
        append(values, fragment(span.expression).map(value => value + span.literal.text)), [node.head.text])
    }
    if (ts.isConditionalExpression(node)) return distinct([...sub(node.whenTrue), ...sub(node.whenFalse)])
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return append(fragment(node.left), fragment(node.right))
      if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
        return distinct([...fragment(node.left), ...fragment(node.right)])
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      const decl = declaration(callee)
      const functions = decl && ts.isFunctionDeclaration(decl) ? [decl] : origins(callee, [], bindings, budget - 1)
      return distinct(functions.flatMap(fn => {
        if (!ts.isFunctionLike(fn) || !fn.body) return []
        const args = new Map(bindings)
        fn.parameters.forEach((parameter, i) => { if (node.arguments[i]) args.set(parameter, node.arguments[i]) })
        const returns = ts.isBlock(fn.body)
          ? fn.body.statements.filter(ts.isReturnStatement).map(statement => statement.expression)
          : [fn.body]
        return returns.flatMap(value => read(value, args, budget - 1))
      }))
    }
    if (ts.isIdentifier(node) || memberName(node) !== undefined) {
      const resolved = origins(node, [], bindings, budget - 1).flatMap(value => sub(value))
      if (resolved.length) return distinct(resolved)
    }
    return finiteValues(node)
  }
  return {
    read,
    readSpread: node => origins(node, ['data-testid'], new Map(), 18).flatMap(value => read(value)),
  }
}

function audit(root) {
  const ui = ['app', 'components', 'lib', 'hooks', 'desktop/studio-static/app'].flatMap(dir => sourceFiles(join(root, dir)))
  const specs = selection(root)
  const { program, resolveImport } = createSourceProgram(root, ui, specs)
  const checker = program.getTypeChecker()
  const declaration = node => {
    let symbol = checker.getSymbolAtLocation(node)
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    return symbol?.valueDeclaration
  }
  const { props, sinks } = indexRenderer(ui.map(file => program.getSourceFile(file)), declaration)
  const { read, readSpread } = valueReader(checker, declaration, props)
  const meaningful = value => value.replaceAll(HOLE, '') !== ''
  const emitted = new Set(sinks.flatMap(({ value, spread }) => spread ? readSpread(value) : read(value)).filter(meaningful))
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const families = [...emitted].filter(id => id.includes(HOLE))
  const familyMatchers = families.map(id => new RegExp('^' + id.split(HOLE).map(escape).join('.+') + '$', 'u'))
  const issues = []
  const used = new Set()
  let references = 0
  const check = (source, node, id, operator = '=') => {
    references++
    if (id) used.add(id)
    if (id && operator === '=' && (emitted.has(id) || familyMatchers.some(pattern => pattern.test(id)))) return
    if (id && operator !== '=' && [...emitted].some(value => {
      const head = value.split(HOLE)[0]
      const tail = value.slice(value.lastIndexOf(HOLE) + 1)
      return operator === '^=' ? head.startsWith(id) : operator === '$=' ? tail.endsWith(id) : value.split(HOLE).some(part => part.includes(id))
    })) return
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    issues.push({
      kind: id ? 'missing' : 'unresolved',
      id: id ? id.replaceAll(HOLE, '${…}') : node.getText(source),
      file: portable(relative(root, source.fileName)),
      line: line + 1,
      operator,
    })
  }
  for (const source of playlistSources(program, resolveImport, specs, root)) {
    walk(source, node => {
      if (!ts.isCallExpression(node)) return
      const name = memberName(node.expression) ?? nameOf(node.expression)
      if (name === 'getByTestId' || (name === 'toHaveAttribute' && nameOf(node.arguments[0]) === 'data-testid' && node.arguments.length > 1)) {
        const values = distinct(read(node.arguments[name === 'getByTestId' ? 0 : 1])).filter(meaningful)
        for (const value of values.length ? values : [null]) check(source, node, value)
      } else if (selectorCalls.has(name)) {
        for (const value of distinct(read(node.arguments[0]))) {
          for (const match of value.matchAll(/\[\s*data-testid\s*(\^=|\$=|\*=|=)\s*(?:"([^"]+)"|'([^']+)'|([^\]\s]+))\s*\]/g)) {
            const id = match[2] ?? match[3] ?? match[4]
            check(source, node, meaningful(id) ? id : null, match[1])
          }
        }
      }
    })
  }
  issues.sort((a, b) => a.file.localeCompare(b.file, 'en') || a.line - b.line || a.id.localeCompare(b.id, 'en'))
  return { specs: specs.length, references, distinctIds: used.size, issues }
}

const { values } = parseArgs({ options: { root: { type: 'string' }, json: { type: 'boolean' } } })
const report = audit(resolve(values.root ?? join(import.meta.dirname, '..')))
if (values.json) console.log(JSON.stringify(report, null, 2))
else {
  for (const issue of report.issues) {
    console.log(issue.file + ':' + issue.line + ' ' + (issue.kind === 'missing' ? 'ID fără emitent UI ' : 'ID nedeterminabil ') + issue.id)
  }
  console.log('Playlist data-testid: ' + report.specs + ' probe, ' + report.references + ' referințe, ' + report.issues.length + ' discrepanțe.')
}
if (report.issues.length) process.exitCode = 1
