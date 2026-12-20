import ts from 'typescript'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const codeExtension = /\.[cm]?[jt]sx?$/u
const envName = /^(?:[A-Z][A-Z0-9]*_)+[A-Z0-9_]+$/u
const osNames = new Set(['AppData', 'LocalAppData', 'ProgramFiles', 'ProgramFiles(x86)', 'ComSpec', 'Path', 'path', 'pathext', 'PathExt', 'SystemRoot', 'systemroot', 'sYsTeMrOoT', 'windir', 'NoDefaultCurrentDirectoryInExePath', 'npm_execpath', 'npm_package_version', 'npm_config_prefix'])
export const isTest = file => /(?:^|\/)(?:tests?|__tests__|_helpers|fixtures)(?:\/|\.)|\.spec\./u.test(file)
export const isSecret = key => /SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY|CREDENTIAL/iu.test(key)

export function repositoryFiles(root) {
  const output = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  })
  return [...new Set(output.split('\0').filter(Boolean))].sort()
}

function tree(file, source) { return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true) }
function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression
  return node
}
function property(node) {
  return ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null
}

function provenance(ast) {
  const processes = new Set(['process']), environments = new Set(), bindings = new Set(), declarations = []
  const walk = (node, fn) => { fn(node); ts.forEachChild(node, child => walk(child, fn)) }
  const processObject = input => {
    const node = unwrap(input)
    return node && (ts.isIdentifier(node) && processes.has(node.text)
      || (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && property(node) === 'process' && ts.isIdentifier(node.expression) && ['globalThis', 'global'].includes(node.expression.text)
      || ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]) && ['node:process', 'process'].includes(node.arguments[0].text))
  }
  const direct = input => {
    const node = unwrap(input)
    return node && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && property(node) === 'env' && processObject(node.expression)
  }
  walk(ast, node => {
    if (ts.isVariableDeclaration(node)) declarations.push(node)
    if (!ts.isImportDeclaration(node) || !['node:process', 'process'].includes(node.moduleSpecifier.text)) return
    const clause = node.importClause
    if (clause?.name) processes.add(clause.name.text)
    const named = clause?.namedBindings
    if (named && ts.isNamespaceImport(named)) processes.add(named.name.text)
    if (named && ts.isNamedImports(named)) for (const specifier of named.elements) {
      if ((specifier.propertyName?.text ?? specifier.name.text) === 'env') { environments.add(specifier.name.text); bindings.add(specifier) }
      if ((specifier.propertyName?.text ?? specifier.name.text) === 'default') processes.add(specifier.name.text)
    }
  })
  for (let pass = 0; pass < 4; pass++) for (const node of declarations) {
    if (ts.isIdentifier(node.name) && processObject(node.initializer)) processes.add(node.name.text)
    if (ts.isIdentifier(node.name) && (direct(node.initializer) || ts.isIdentifier(node.initializer ?? {}) && environments.has(node.initializer.text))) environments.add(node.name.text)
    if (ts.isObjectBindingPattern(node.name) && processObject(node.initializer)) for (const binding of node.name.elements) {
      if ((binding.propertyName?.text ?? binding.name.text) === 'env' && ts.isIdentifier(binding.name)) {
        environments.add(binding.name.text)
        bindings.add(node)
      }
    }
  }
  return { processes, environments, bindings, direct, processObject }
}

export function scanEnvironment(file, source, externalConstants = new Map()) {
  const ast = tree(file, source), origin = provenance(ast), aliases = new Set(origin.environments), constants = new Map(externalConstants), processes = origin.processes
  function visitAll(node, fn) { fn(node); ts.forEachChild(node, child => visitAll(child, fn)) }
  visitAll(ast, node => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier.text === 'node:process' && node.importClause?.name) processes.add(node.importClause.name.text)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer)) constants.set(node.name.text, node.initializer.text)
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && /(?:^env$|Env$|^environment$)/u.test(node.name.text)) aliases.add(node.name.text)
  })
  function direct(node) {
    return origin.direct(node)
  }
  function environment(node) {
    node = unwrap(node)
    if (!node) return false
    if (direct(node)) return true
    if (ts.isIdentifier(node)) return aliases.has(node.text)
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && property(node) === 'env') return true
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['getEnvironment', 'validateEnvironment'].includes(node.expression.text)) return true
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) return environment(node.left) || environment(node.right)
    return false
  }
  // Resolve local chains without depending on declaration order.
  for (let pass = 0; pass < 3; pass++) visitAll(ast, node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && environment(node.initializer)) aliases.add(node.name.text)
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && ts.isIdentifier(node.initializer) && processes.has(node.initializer.text)) {
      for (const binding of node.name.elements) if ((binding.propertyName?.text ?? binding.name.text) === 'env' && ts.isIdentifier(binding.name)) aliases.add(binding.name.text)
    }
  })
  const reads = []
  function writes(node) {
    const parent = node.parent
    return ts.isDeleteExpression(parent) || ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  }
  function add(node, key, kind, fallback = null) {
    const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
    reads.push({ file, line, key, kind, fallback })
  }
  function fallback(node, key) {
    let p = node.parent
    while (p && (ts.isParenthesizedExpression(p) || ts.isCallExpression(p) && p.arguments.includes(node))) { node = p; p = p.parent }
    if (p && ts.isBinaryExpression(p) && p.left === node && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind)) {
      if (isSecret(key ?? '')) return '[redactat]'
      if (ts.isStringLiteralLike(p.right) || ts.isNumericLiteral(p.right)) return p.right.text
      return '[contextual; vezi sursa]'
    }
    return null
  }
  visitAll(ast, node => {
    if (ts.isCallExpression(node) && node.arguments.some(environment) && /env/iu.test(node.expression.getText(ast))) {
      const argumentsWithKeys = node.arguments.filter(argument => !environment(argument))
      for (const argument of argumentsWithKeys) {
        const key = ts.isStringLiteralLike(argument) ? argument.text : ts.isIdentifier(argument) ? constants.get(argument.text) : null
        if (key && /^[A-Z][A-Z0-9_]*$/u.test(key)) add(node, key, 'helper-read')
        else if (argumentsWithKeys.length === 1) add(node, null, 'dynamic')
      }
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && environment(node.expression)) {
      const key = property(node) ?? (ts.isElementAccessExpression(node) && ts.isIdentifier(node.argumentExpression) ? constants.get(node.argumentExpression.text) : null) ?? null
      if (key && !direct(node.expression) && !/^[A-Z][A-Z0-9_]*$/u.test(key) && !osNames.has(key)) return
      add(node, key, writes(node) ? 'write' : key ? 'read' : 'dynamic', fallback(node, key))
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && environment(node.initializer)) {
      for (const binding of node.name.elements) if (!binding.dotDotDotToken) add(binding, binding.propertyName?.text ?? binding.name.text, 'read')
    }
    if (direct(node)) {
      const p = node.parent
      if (!((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === node)) add(node, null, 'object')
    }
  })
  return reads
}

export function directEnvironmentOccurrences(file, source) {
  if (!/\bprocess\b/u.test(source)) return []
  const ast = tree(file, source), found = [], origin = provenance(ast)
  function visit(node) {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && origin.direct(node)) {
      let target = node
      if ((ts.isPropertyAccessExpression(target.parent) || ts.isElementAccessExpression(target.parent)) && target.parent.expression === target) target = target.parent
      const parent = target.parent
      const write = ts.isDeleteExpression(parent) || ts.isBinaryExpression(parent) && parent.left === target && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      found.push({ file, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1, start: node.getStart(ast), end: node.end, access: write ? 'write' : 'read' })
    }
    if (origin.bindings.has(node)) found.push({ file, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1, start: node.getStart(ast), end: node.end, access: 'read' })
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return found
}

export function scanNativeEnvironment(file, source) {
  if (!/\.(?:rs|ps1|sh|cmd|bat)$/u.test(file)) return []
  const clean = file.endsWith('.rs')
    ? source.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, match => match.startsWith('//') || match.startsWith('/*') ? match.replace(/[^\n]/gu, ' ') : match)
    : source.replace(/^[ \t]*(?:#|rem\s).*$/gimu, '')
  const pattern = file.endsWith('.rs') ? /\benv::(?:var|var_os)\s*\(\s*"([\w]+)"/gu
    : file.endsWith('.ps1') ? /\$env:([\w]+)|\[Environment\]::GetEnvironmentVariable\(\s*["']([\w]+)["']/giu
      : file.endsWith('.sh') ? /\$\{([A-Z][A-Z0-9_]*)(?::-[^}]*)?\}|\$([A-Z][A-Z0-9_]*)\b/gu : /%([\w]+)%/gu
  return [...clean.matchAll(pattern)].map(match => ({ file, line: clean.slice(0, match.index).split('\n').length, key: match[1] ?? match[2], kind: file.endsWith('.sh') ? 'shell-read-unverified' : 'native-read', fallback: null }))
}

function purpose(name) {
  if (isSecret(name)) return 'Credențială sau dovadă de autorizare; valoarea nu se documentează.'
  if (/^(NEXT_PUBLIC_)/u.test(name)) return 'Configurație publică înlocuită de Next la build.'
  if (/TEST|FIXTURE|PROBE|ASSERTION/u.test(name)) return 'Control al testelor sau al calificării; vezi cititorii.'
  if (/PATH|ROOT|DIR|HOME|EXE/u.test(name)) return 'Locator de fișier, director sau executabil; vezi cititorii.'
  if (/PORT|URL|ORIGIN|HOST|ENDPOINT/u.test(name)) return 'Adresă sau port de serviciu; vezi cititorii.'
  return 'Opțiune de execuție; semantica exactă este definită de cititorii indicați.'
}
export function collectInventory(root, files = repositoryFiles(root)) {
  const sources = new Map(), constants = new Map(), conflicts = new Set()
  for (const file of files) {
    if (/^(?:audit\/|docs\/configurare\.md$|lib\/config\/environmentKeys\.ts$)/u.test(file)) continue
    if (!/\.(?:[cm]?[jt]sx?|json|ya?ml|sh|ps1|md|toml|rs|cmd|bat|nsh|nsi)$/u.test(file)) continue
    try { sources.set(file, readFileSync(path.join(root, file), 'utf8')) } catch { /* deleted tracked files */ }
  }
  for (const [file, source] of sources) if (codeExtension.test(file) && /["'][A-Z][A-Z0-9]*_[A-Z0-9_]+["']/u.test(source)) {
    const ast = tree(file, source)
    function visit(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer) && envName.test(node.initializer.text)) {
        if (constants.has(node.name.text) && constants.get(node.name.text) !== node.initializer.text) conflicts.add(node.name.text)
        else constants.set(node.name.text, node.initializer.text)
      }
      ts.forEachChild(node, visit)
    }
    visit(ast)
  }
  for (const key of conflicts) constants.delete(key)
  const reads = [...sources].flatMap(([file, source]) => codeExtension.test(file) && /\bprocess\b|\benv\b|Env\b|\benvironment\b|\bgetEnvironment\b|\bvalidateEnvironment\b/u.test(source) ? scanEnvironment(file, source, constants) : scanNativeEnvironment(file, source))
  const grouped = new Map()
  for (const read of reads) if (read.key) {
    if (!grouped.has(read.key)) grouped.set(read.key, [])
    grouped.get(read.key).push(read)
  }
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  const commands = Object.entries(pkg.scripts).map(([name, command]) => ({ name, command, references: [] }))
  const scripts = files.filter(file => file.startsWith('scripts/')).map(file => ({ file, references: [] }))
  const scriptNames = new Map()
  for (const script of scripts) {
    const base = path.posix.basename(script.file)
    if (!scriptNames.has(base)) scriptNames.set(base, [])
    scriptNames.get(base).push(script)
  }
  for (const [file, source] of sources) {
    if (file.startsWith('scripts/configuration/') || file.startsWith('tests/astra114-')) continue
    for (const [i, line] of source.split('\n').entries()) {
      const reference = { file, line: i + 1, usage: file.startsWith('.github/') ? 'CI' : /build|tauri|installer|release|stage/u.test(file) ? 'EXE/build' : isTest(file) || /harness/u.test(file) ? 'harness/test' : /\.md$/u.test(file) ? 'oameni/documentație' : 'cod' }
      for (const match of line.matchAll(/(?<![\w.-])[\w.-]+\.(?:[cm]?[jt]s|json|sh|ps1|cmd|bat|nsh|nsi|md)\b/gu)) {
        for (const script of scriptNames.get(match[0]) ?? []) if (script.file !== file) script.references.push(reference)
      }
      for (const match of line.matchAll(/\bnpm\s+(?:run\s+(?:--\s+)?([\w:-]+)|(test|start|install|ci))\b/gu)) {
        const command = commands.find(item => item.name === (match[1] ?? match[2]))
        if (command && file !== 'package.json') command.references.push(reference)
      }
    }
  }
  for (const script of scripts) {
    script.references = [...new Map(script.references.map(ref => [`${ref.file}:${ref.line}`, ref])).values()]
    script.status = script.references.length ? 'referințe găsite' : 'BĂNUIALĂ: fără referințe statice; păstrat pentru oameni/consumatori externi'
    script.purpose = script.file.endsWith('.md') ? 'Documentație pentru oameni' : /test|verify|check|audit/u.test(script.file) ? 'Verificare sau calificare; vezi referințele' : /build|prepare|stage|ensure/u.test(script.file) ? 'Pregătire/build; vezi referințele' : 'Utilitar; vezi referințele și sursa'
  }
  for (const command of commands) {
    if (['prebuild', 'postbuild', 'pretest', 'pretest:local-engine-facade-repairs'].includes(command.name)) command.references.push({ file: 'package.json', line: 1, usage: 'lifecycle npm automat' })
    if (['build', 'dev', 'start', 'test'].includes(command.name)) command.references.push({ file: 'package.json', line: 1, usage: 'interfață npm pentru oameni/build' })
  }
  return {
    variables: [...grouped].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([name, entries]) => ({ name, purpose: purpose(name), secret: isSecret(name), testOnly: entries.every(read => isTest(read.file)), status: entries.every(read => read.kind === 'write') ? 'BĂNUIALĂ: numai scrieri găsite; nu dovedește că procesul copil nu o citește' : entries.some(read => !isTest(read.file)) ? 'citită în cod; accesibilitatea depinde de consumator' : 'numai în teste', reads: entries })),
    dynamic: reads.filter(read => !read.key), commands, scripts,
  }
}
