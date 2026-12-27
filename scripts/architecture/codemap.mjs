#!/usr/bin/env node
// Harta codului pentru agenți (docs/codemap): ține-o adevărată.
//
//   node scripts/architecture/codemap.mjs            verifică harta față de HEAD (ieșire 1 la o minciună)
//   node scripts/architecture/codemap.mjs --scrie    reface numerele (fișiere, tree), data și baza; rescrie lock-ul și pagina
//
// De ce există (28 nov 2026): harta era scrisă de mână pe 8 nov și nimic nu o verifica. Un agent care o citește
// trebuie să găsească ce scrie acolo. Aici se verifică:
//   - fiecare modul există la calea lui;
//   - fiecare legătură TypeScript → TypeScript desenată există în cod (un import la rulare, în sensul desenat);
//   - fiecare legătură între crate-uri Rust desenată există în manifestul crate-ului (Cargo.toml);
//   - fiecare nume de fișier sau de funcție pomenit în rezumate și în fluxuri există în depozit.
// Numerele (fișiere, tree) se schimbă la fiecare commit; ele se reîmprospătează cu --scrie și nu opresc nimic.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parse as parseToml } from 'smol-toml'
import { cereri, rezolva } from '../testing/doar-schimbarea.mjs'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
const DOSAR = path.join(repo, 'docs/codemap')
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
const TS = /\.(?:[cm]?[jt]sx?)$/u
const RUST = /^(?:Rust)/u

/** Numele pomenite într-un text care pot fi verificate: fișiere (x.rs, y.ts, a/b.rs) și identificatori lungi în CamelCase. */
export function numePomenite(text) {
  const fisiere = [...text.matchAll(/[A-Za-z0-9_./-]*[A-Za-z0-9_-]+\.(?:rs|tsx?|mts|mjs|json|toml)\b/gu)].map(m => m[0].replace(/^\.?\//u, ''))
  const functii = [...text.matchAll(/\b(?:[a-z]+[A-Z][A-Za-z0-9]{6,}|Codevalanche[A-Z][A-Za-z0-9]+|[A-Z][a-z]+[A-Z][A-Za-z0-9]{8,})\b/gu)].map(m => m[0])
  return { fisiere: [...new Set(fisiere)], functii: [...new Set(functii)] }
}

/** Modulul unui fișier: calea cea mai lungă care îl conține. */
export function modulDe(moduleCai, fisier) {
  let ales = null
  for (const [id, cale] of moduleCai) if ((fisier === cale || fisier.startsWith(cale + '/')) && (!ales || cale.length > ales[1].length)) ales = [id, cale]
  return ales?.[0] ?? null
}

/** The Send label must resolve to a call from the Studio send operation. */
export function verificaIntrareaTrimite(harta) {
  const sumar = harta.modules.find(modul => modul.id === 'agentjs')?.summary ?? ''
  const pas = harta.flows.find(flux => flux.id === 'send')?.steps.find(([modul]) => modul === 'agentjs')?.[1]
  const nume = pas?.match(/^([\w$]+):/u)?.[1]
  if (!nume || !numePomenite(sumar).functii.includes(nume)) {
    return 'Intrarea Trimite trebuie numită în rezumatul agentului și în flux'
  }
  const protocol = path.join(repo, 'lib/agent/codevalancheAgentProtocolClient.ts')
  const client = path.join(repo, 'lib/agent/codevalancheAgentStudioClient.ts')
  const program = ts.createProgram([protocol, client], {
    module: ts.ModuleKind.NodeNext, noLib: true, noResolve: true, types: [],
  })
  const functieExportata = (fisier, numeFunctie) => program.getSourceFile(fisier)?.statements.find(
    nod => ts.isFunctionDeclaration(nod) && nod.name?.text === numeFunctie
      && nod.modifiers?.some(modificator => modificator.kind === ts.SyntaxKind.ExportKeyword),
  )
  const declaratie = functieExportata(protocol, nume)
  const apelant = functieExportata(client, 'startCodevalancheAgentStudioExternalRun')
  const tipuri = program.getTypeChecker()
  const definitie = declaratie && tipuri.getSymbolAtLocation(declaratie.name)

  function apeleaza(nod) {
    if (ts.isCallExpression(nod)) {
      const simbol = tipuri.getSymbolAtLocation(nod.expression)
      if (simbol && (simbol.flags & ts.SymbolFlags.Alias ? tipuri.getAliasedSymbol(simbol) : simbol) === definitie) return true
    }
    return ts.forEachChild(nod, apeleaza)
  }
  return definitie && apelant?.body && apeleaza(apelant.body)
    ? null
    : `Intrarea Trimite „${nume}” nu este apelată din clientul Studio`
}

// The crossing needs an imported binding, a live call expression and the
// generated route itself. Quoted examples and commented code are not calls.
function importedCall(file, text, specifier, name, matches) {
  const source = ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true)
  const declaration = source.statements.find(s => ts.isImportDeclaration(s)
    && s.moduleSpecifier.text === specifier && !s.importClause?.isTypeOnly)
  const bindings = declaration?.importClause?.namedBindings
  if (!bindings || !ts.isNamedImports(bindings)) return false
  const binding = bindings.elements.find(e => !e.isTypeOnly && (e.propertyName ?? e.name).text === name)
  if (!binding) return false
  const options = { noResolve:true, noLib:true, types:[] }
  const host = ts.createCompilerHost(options)
  host.getSourceFile = name => name === file ? source : undefined
  const checker = ts.createProgram([file], options, host).getTypeChecker()
  const imported = checker.getSymbolAtLocation(binding.name)
  if (!imported) return false
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const reference = matches(node,binding.name.text,checker)
      if (reference && checker.getSymbolAtLocation(reference) === imported) return true
    }
    return ts.forEachChild(node,visit)
  }
  return Boolean(visit(source))
}

function constValue(id, checker) {
  if (!ts.isIdentifier(id)) return
  const decl = checker.getSymbolAtLocation(id)?.valueDeclaration
  if (decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)
      && (decl.parent.flags & ts.NodeFlags.Const)) return decl.initializer
}

// A Stop witness must reach the returned receipt through the live transport.
// Resolve symbols, not identifier spellings. Nested functions cannot supply a return.
function sameBinding(a, b, checker) {
  if (!a || !b || !ts.isIdentifier(a) || !ts.isIdentifier(b)) return false
  const symbol = checker.getSymbolAtLocation(a)
  return Boolean(symbol && symbol === checker.getSymbolAtLocation(b))
}

function receiver(node, key) {
  if (node && ts.isPropertyAccessExpression(node) && !node.questionDotToken && node.name.text === key) return node.expression
}

function field(object, key) {
  if (!object || !ts.isObjectLiteralExpression(object)
      || object.properties.some(p => !p.name || ts.isComputedPropertyName(p.name))) return
  const matches = object.properties.filter(p => p.name.text === key)
  if (matches.length === 1 && ts.isPropertyAssignment(matches[0])) return matches[0].initializer
}

function onlyReturn(fn) {
  const returns = []
  function collect(node) {
    if (ts.isFunctionLike(node)) return
    if (ts.isReturnStatement(node)) returns.push(node.expression)
    else ts.forEachChild(node, collect)
  }
  if (fn?.body) collect(fn.body)
  return returns.length === 1 ? returns[0] : undefined
}

function exported(node) {
  return node && ts.isSourceFile(node.parent) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
}

function localFunction(id, name, checker) {
  if (!id || !ts.isIdentifier(id)) return
  const fn = checker.getSymbolAtLocation(id)?.valueDeclaration
  if (fn && ts.isFunctionDeclaration(fn) && fn.body && fn.name?.text === name && ts.isSourceFile(fn.parent)) return fn
}

function called(expr, count) {
  return expr && ts.isCallExpression(expr) && !expr.questionDotToken && expr.arguments.length === count
}

function hasRunId(condition, input, checker) {
  return ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.InKeyword
    && ts.isStringLiteralLike(condition.left) && condition.left.text === 'runId'
    && sameBinding(condition.right, input, checker)
}

function preparedCancel(call, name, checker) {
  const action = receiver(call.expression, 'read')
  if (!action || !ts.isIdentifier(action) || action.text !== name || !called(call, 2)) return false
  const same = (a, b) => sameBinding(a, b, checker)
  const fn = ts.findAncestor(call, ts.isFunctionLike)
  if (!fn || !ts.isFunctionDeclaration(fn) || !exported(fn)
      || fn.name?.text !== 'requestCodevalancheAgentRunCancel') return false
  const result = onlyReturn(fn)
  const read = result && constValue(result, checker)
  if (!read || !ts.isAwaitExpression(read) || read.expression !== call) return false
  const request = receiver(call.arguments[0], 'runId')
  const response = constValue(call.arguments[1], checker)
  if (!request || !ts.isIdentifier(request) || !response || !ts.isAwaitExpression(response)
      || !called(response.expression, 1)) return false
  const recover = response.expression.arguments[0]
  if (!ts.isArrowFunction(recover) || !ts.isBlock(recover.body) || recover.body.statements.length !== 2) return false
  const [check, rethrow] = recover.body.statements
  if (!ts.isExpressionStatement(check) || !called(check.expression, 0)
      || !receiver(check.expression.expression, 'throwIfAborted')
      || !ts.isThrowStatement(rethrow) || !same(rethrow.expression, recover.parameters[0]?.name)) return false
  const pendingId = receiver(response.expression.expression, 'catch')
  const pending = pendingId && constValue(pendingId, checker)
  if (!pending || !ts.isConditionalExpression(pending)) return false
  const input = fn.parameters[0]?.name
  const { condition, whenTrue, whenFalse: send } = pending
  if (!ts.isBinaryExpression(condition) || condition.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken
      || !ts.isBinaryExpression(condition.left) || condition.left.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken
      || !ts.isNumericLiteral(condition.left.right) || condition.left.right.text !== '1'
      || !ts.isPrefixUnaryExpression(condition.right) || condition.right.operator !== ts.SyntaxKind.ExclamationToken
      || !hasRunId(ts.skipOuterExpressions(condition.right.operand), input, checker)
      || !same(receiver(whenTrue, 'pending'), input)) return false
  const loop = ts.findAncestor(call, ts.isForStatement)
  if (!loop || !loop.initializer || !ts.isVariableDeclarationList(loop.initializer)
      || !same(condition.left.left, loop.initializer.declarations[0]?.name)) return false
  const outer = fn.body.statements.at(-1)
  if (fn.body.statements.length !== 2 || !ts.isTryStatement(outer)
      || outer.tryBlock.statements.length !== 1 || outer.tryBlock.statements[0] !== loop
      || loop.condition || loop.initializer.declarations[0]?.initializer?.text !== '1') return false
  const block = result.parent.parent
  if (!ts.isBlock(block) || block.statements.at(-1) !== result.parent
      || !ts.isTryStatement(block.parent) || block.parent.tryBlock !== block
      || block.parent.parent !== loop.statement
      || ![pending, response, read].every((expr, i) => ts.findAncestor(expr, ts.isVariableStatement) === block.statements[i])) return false
  if (!called(send, 2) || !same(send.expression, fn.parameters[1]?.name)
      || !same(receiver(send.arguments[0], 'path'), request) || !ts.isObjectLiteralExpression(send.arguments[1])) return false
  const props = send.arguments[1].properties
  if (props.length !== 2 || !ts.isSpreadAssignment(props[0]) || !same(receiver(props[0].expression, 'init'), request)
      || !ts.isShorthandPropertyAssignment(props[1]) || props[1].name.text !== 'signal') return false
  const choice = constValue(request, checker)
  if (!choice || !ts.isConditionalExpression(choice) || !hasRunId(choice.condition, input, checker)
      || ts.findAncestor(choice, ts.isVariableStatement) !== fn.body.statements[0]
      || !same(receiver(choice.whenFalse, 'started'), input) || !called(choice.whenTrue, 3)
      || !choice.whenTrue.arguments.every((arg, i) => same(arg, fn.parameters[[0, 2, 3][i]]?.name))) return false
  const prepare = localFunction(choice.whenTrue.expression, 'prepareCodevalancheAgentRunCancel', checker)
  if (!exported(prepare)) return false
  const ready = onlyReturn(prepare)
  const original = prepare.parameters[0]?.name
  const value = receiver(field(ready, 'path'), 'path')
  const init = field(ready, 'init')
  if (!same(receiver(field(ready, 'runId'), 'runId'), original)
      || !same(receiver(field(init, 'method'), 'method'), value)
      || !same(receiver(field(init, 'body'), 'body'), value)) return false
  const built = constValue(value, checker)
  return called(built, 2) && same(receiver(built.expression, 'prepare'), action)
    && same(receiver(built.arguments[0], 'runId'), original)
    && ts.isObjectLiteralExpression(built.arguments[1]) && action
}

// Require the two live HTTP refusal paths. A decoder name alone cannot prove
// that a failed transport cannot attest to a run or queue effect.
function binary(node, operator) {
  return node && ts.isBinaryExpression(node) && node.operatorToken.kind === operator
}

function singleVariable(statement) {
  if (!ts.isVariableStatement(statement)) return
  const declarations = statement.declarationList.declarations
  if (declarations.length === 1 && ts.isIdentifier(declarations[0].name)) return declarations[0].name
}

function missing(node, value, checker) {
  return ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken
    && sameBinding(node.operand, value, checker)
}

function refusalMatch(call, values, receipt, key, checker) {
  if (!called(call, 1) || !sameBinding(receiver(receiver(call.expression, 'some'), key), values, checker)) return false
  const fn = call.arguments[0]
  if (!ts.isArrowFunction(fn) || fn.parameters.length !== 1 || fn.modifiers?.length) return false
  const test = fn.body
  const parameter = fn.parameters[0].name
  if (key === 'terminalErrorPrefix') {
    return called(test, 1) && ts.isPropertyAccessExpression(test.expression)
      && test.expression.questionDotToken && test.expression.name.text === 'startsWith'
      && sameBinding(receiver(test.expression.expression, 'error'), receipt, checker)
      && sameBinding(test.arguments[0], parameter, checker)
  }
  return binary(test, ts.SyntaxKind.EqualsEqualsEqualsToken)
    && sameBinding(receiver(test.left, 'error'), receipt, checker) && sameBinding(test.right, parameter, checker)
}

function refusedEffects(condition, values, receipt, checker) {
  const tests = []
  while (binary(condition, ts.SyntaxKind.BarBarToken)) {
    tests.unshift(condition.right)
    condition = condition.left
  }
  const fields = ['state', 'queuePause', 'answerKept', 'stoppedRunId', 'successorKept']
  return sameBinding(receiver(condition, 'ok'), receipt, checker) && tests.length === fields.length + 2
    && fields.every((key, i) => binary(tests[i], ts.SyntaxKind.ExclamationEqualsEqualsToken)
      && sameBinding(receiver(tests[i].left, key), receipt, checker)
      && ts.isIdentifier(tests[i].right) && tests[i].right.text === 'undefined')
    && refusalMatch(tests.at(-2), values, receipt, 'terminalErrorPrefix', checker)
    && refusalMatch(tests.at(-1), values, receipt, 'targetStartedAfterPress', checker)
}

function cancelResponse(fn, checker) {
  if (!fn || fn.parameters.length !== 3 || fn.body.statements.length !== 5 || fn.modifiers?.length
      || fn.asteriskToken || fn.parameters.some(p => p.dotDotDotToken || p.initializer)) return false
  const [decoded, guard, policy, refusal, end] = fn.body.statements
  const receipt = singleVariable(decoded)
  const inner = receipt && constValue(receipt, checker)
  const returnsReceipt = node => ts.isReturnStatement(node) && sameBinding(node.expression, receipt, checker)
  if (!called(inner, 2) || !localFunction(inner.expression, 'inspectCancel', checker)
      || !inner.arguments.every((arg, i) => sameBinding(arg, fn.parameters[i].name, checker))
      || !ts.isIfStatement(guard) || guard.elseStatement || !returnsReceipt(guard.thenStatement)
      || !binary(guard.expression, ts.SyntaxKind.BarBarToken) || !missing(guard.expression.left, receipt, checker)
      || !sameBinding(guard.expression.right, fn.parameters[2].name, checker) || !returnsReceipt(end)) return false
  const values = singleVariable(policy)
  const table = values && receiver(receiver(constValue(values, checker), 'values'), 'policy')
  if (!table || !ts.isElementAccessExpression(table) || table.questionDotToken
      || !ts.isStringLiteralLike(table.argumentExpression) || table.argumentExpression.text !== 'runs.cancel'
      || !ts.isIdentifier(table.expression) || table.expression.text !== 'operationContracts'
      || !constValue(table.expression, checker)) return false
  return ts.isIfStatement(refusal) && !refusal.elseStatement && ts.isReturnStatement(refusal.thenStatement)
    && refusal.thenStatement.expression?.kind === ts.SyntaxKind.NullKeyword
    && refusedEffects(refusal.expression, values, receipt, checker)
}

// A 2xx that is not the operation's own final status cannot confirm it.
function finalStatus(statement, condition, response, id, checker) {
  const settled = singleVariable(statement)
  const known = settled && constValue(settled, checker)
  const status = node => sameBinding(receiver(node, 'status'), response, checker)
  if (!binary(known, ts.SyntaxKind.BarBarToken)
      || !binary(known.left, ts.SyntaxKind.EqualsEqualsEqualsToken) || !status(known.left.left)
      || !ts.isIdentifier(known.left.right) || known.left.right.text !== 'undefined'
      || !binary(known.right, ts.SyntaxKind.EqualsEqualsEqualsToken) || !status(known.right.left)) return false
  const table = receiver(receiver(known.right.right, 'successStatus'), 'policy')
  if (!table || !ts.isElementAccessExpression(table) || !ts.isIdentifier(table.expression)
      || table.expression.text !== 'operationContracts' || !sameBinding(table.argumentExpression, id, checker)) return false
  const test = ts.isParenthesizedExpression(condition) && condition.expression
  return binary(test, ts.SyntaxKind.AmpersandAmpersandToken)
    && sameBinding(receiver(test.left, 'ok'), response, checker) && missing(test.right, settled, checker)
}

function readsResponse(fn, checker) {
  if (!fn || fn.parameters.length !== 3 || fn.body.statements.length !== 6 || fn.asteriskToken
      || fn.parameters.some(p => p.dotDotDotToken || p.initializer)) return false
  const [payload, parse, decoded, settled, guard, end] = fn.body.statements
  const response = fn.parameters[1].name
  const value = singleVariable(payload)
  if (!value || !ts.isTryStatement(parse) || parse.finallyBlock || parse.tryBlock.statements.length !== 1
      || parse.catchClause?.block.statements.length !== 2) return false
  const reset = parse.catchClause.block.statements[1]
  if (!ts.isExpressionStatement(reset) || !binary(reset.expression, ts.SyntaxKind.EqualsToken)
      || !sameBinding(reset.expression.left, value, checker) || reset.expression.right.kind !== ts.SyntaxKind.NullKeyword) return false
  const read = parse.tryBlock.statements[0]
  const assign = ts.isExpressionStatement(read) && read.expression
  if (!binary(assign, ts.SyntaxKind.EqualsToken) || !sameBinding(assign.left, value, checker)
      || !ts.isAwaitExpression(assign.right) || !called(assign.right.expression, 0)
      || !sameBinding(receiver(assign.right.expression.expression, 'json'), response, checker)) return false
  const receipt = singleVariable(decoded)
  const decode = receipt && constValue(receipt, checker)
  if (!called(decode, 1) || !sameBinding(decode.expression, fn.parameters[2].name, checker)
      || !sameBinding(decode.arguments[0], value, checker)
      || !ts.isReturnStatement(end) || !sameBinding(end.expression, receipt, checker)
      || !ts.isIfStatement(guard) || guard.elseStatement || !ts.isBlock(guard.thenStatement)
      || guard.thenStatement.statements.length !== 1 || !binary(guard.expression, ts.SyntaxKind.BarBarToken)
      || !binary(guard.expression.left, ts.SyntaxKind.BarBarToken)
      || !missing(guard.expression.left.left, receipt, checker)
      || !finalStatus(settled, guard.expression.left.right, response, fn.parameters[0].name, checker)) return false
  if (!ts.isParenthesizedExpression(guard.expression.right)) return false
  const test = guard.expression.right.expression
  const reject = guard.thenStatement.statements[0]
  if (!ts.isReturnStatement(reject) || !reject.expression || !ts.isAsExpression(reject.expression)) return false
  const fallback = reject.expression.expression
  return binary(test, ts.SyntaxKind.AmpersandAmpersandToken) && sameBinding(receiver(test.left, 'ok'), receipt, checker)
    && binary(test.right, ts.SyntaxKind.ExclamationEqualsEqualsToken)
    && sameBinding(receiver(test.right.left, 'ok'), response, checker) && test.right.right.kind === ts.SyntaxKind.TrueKeyword
    && field(fallback, 'ok')?.kind === ts.SyntaxKind.FalseKeyword
    && field(fallback, 'error')?.text === 'invalid_agent_protocol_response'
}

// Follow the generated operation through its actual route table and decoder.
function generatedCancel(call, name, checker) {
  if (!called(call, 2) || receiver(call.expression, 'assign')?.text !== 'Object') return false
  const decl = call.parent
  if (!ts.isVariableDeclaration(decl) || decl.name.text !== 'cancelRun' || !exported(decl.parent.parent)
      || constValue(decl.name, checker) !== call) return false
  const same = (a, b) => sameBinding(a, b, checker)
  const prepare = field(call.arguments[1], 'prepare')
  const read = localFunction(field(call.arguments[1], 'read'), 'readCancelRun', checker)
  if (!prepare || !ts.isArrowFunction(prepare) || !called(prepare.body, 3) || !read) return false
  const [id, run, input] = prepare.body.arguments
  if (!ts.isStringLiteralLike(id) || id.text !== 'runs.cancel' || !same(run, prepare.parameters[0]?.name)
      || !same(input, prepare.parameters[1]?.name)) return false
  const builder = localFunction(prepare.body.expression, 'prepare', checker)
  const output = onlyReturn(builder)
  const path = field(output, 'path')
  if (!builder || !called(path, 1) || !same(path.arguments[0], builder.parameters[1]?.name)) return false
  const body = output.properties.filter(p => p.name?.text === 'body')
  if (body.length !== 1 || !ts.isShorthandPropertyAssignment(body[0])) return false
  const bodyBinding = checker.getShorthandAssignmentValueSymbol(body[0])?.valueDeclaration
  const encoded = bodyBinding && ts.isVariableDeclaration(bodyBinding) && constValue(bodyBinding.name, checker)
  if (!called(encoded, 1) || receiver(encoded.expression, 'stringify')?.text !== 'JSON'
      || !same(encoded.arguments[0], builder.parameters[2]?.name)) return false
  const routeId = receiver(path.expression, 'path')
  if (!same(routeId, receiver(field(output, 'method'), 'method'))) return false
  const route = constValue(routeId, checker)
  if (!route || !ts.isElementAccessExpression(route) || !ts.isIdentifier(route.expression)
      || route.expression.text !== name || !same(route.argumentExpression, builder.parameters[0]?.name)) return false
  const receipt = onlyReturn(read)
  if (!called(receipt, 3) || !ts.isStringLiteralLike(receipt.arguments[0]) || receipt.arguments[0].text !== 'runs.cancel'
      || !same(receipt.arguments[1], read.parameters[1]?.name)) return false
  const reader = localFunction(receipt.expression, 'read', checker)
  const decode = receipt.arguments[2]
  if (read.parameters.length !== 2 || read.body.statements.length !== 1 || read.asteriskToken
      || read.parameters.some(p => p.dotDotDotToken || p.initializer)
      || !readsResponse(reader, checker)
      || !ts.isArrowFunction(decode) || decode.modifiers?.length || decode.parameters.length !== 1
      || decode.parameters[0].dotDotDotToken || decode.parameters[0].initializer || !called(decode.body, 3)) return false
  const [runId, payload, status] = decode.body.arguments
  return same(runId, read.parameters[0].name) && same(payload, decode.parameters[0].name)
    && binary(status, ts.SyntaxKind.EqualsEqualsEqualsToken) && status.right.kind === ts.SyntaxKind.TrueKeyword
    && same(receiver(status.left, 'ok'), receipt.arguments[1])
    && cancelResponse(localFunction(decode.body.expression, 'inspectCancelResponse', checker), checker)
    && route.expression
}

function cancelDefinition(file, text) {
  const source = ts.createSourceFile(file,text,ts.ScriptTarget.Latest)
  const exported = source.statements.filter(s => ts.isVariableStatement(s)
    && s.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
  const declaration = exported.flatMap(s => [...s.declarationList.declarations])
    .find(d => d.name.text === 'agentMessageRoutes')
  const route = field(declaration?.initializer && ts.skipOuterExpressions(declaration.initializer), 'runs.cancel')
  const fn = field(route, 'path')
  const method = field(route, 'method')
  if (!method || !ts.isStringLiteralLike(method) || method.text !== 'POST'
      || !fn || !ts.isArrowFunction(fn) || fn.parameters.length !== 1) return false
  const plus = node => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
  if (!plus(fn.body) || !plus(fn.body.left)) return false
  const encode = fn.body.left.right
  return fn.body.left.left.text === '/api/codevalanche-desktop/agent/runs/'
    && called(encode, 1) && ts.isIdentifier(encode.expression) && encode.expression.text === 'encodeURIComponent'
    && ts.isIdentifier(encode.arguments[0])
    && encode.arguments[0]?.text === fn.parameters[0]?.name.text && fn.body.right.text === '/cancel'
}

// A witness names both files, in source → target order. Unknown kinds fail closed.
function referinteNative(a, b, citeste, testOnly) {
  const din = f => a.path + '/' + f
  const la = f => b.path + '/' + f
  const rust = f => citeste(f).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, '')
  const manifest = f => parseToml(citeste(f))
  const depinde = (cargo, tinta) => {
    const nume = manifest(tinta).package?.name
    return nume && Object.entries(manifest(cargo)[testOnly ? "dev-dependencies" : "dependencies"] ?? {}).some(([alias, dep]) =>
      (dep.package ?? alias) === nume && typeof dep.path === 'string'
      && path.posix.join(path.posix.dirname(cargo), dep.path, 'Cargo.toml') === tinta)
  }
  if (a.layer === 'Rust crate' && b.layer === 'Rust crate') {
    const pereche = [din('Cargo.toml'), la('Cargo.toml')]
    return depinde(...pereche) && pereche
  }
  const cheie = a.id + '>' + b.id
  if (cheie === 'shell>comp') {
    const src = din('bootstrap.rs'), dst = la('mod.rs')
    return /\bcrate::native_composition::compose_at_boot\s*\(/u.test(rust(src))
      && /\bfn compose_at_boot\s*\(/u.test(rust(dst)) && [src, dst]
  }
  if (a.id === 'comp' && b.layer === 'Rust crate') {
    const cargo = la('Cargo.toml')
    const src = din(({ rt: 'agents', projc: 'projects', miss: 'missions' })[b.id] + '.rs')
    const name = manifest(cargo).package.name.replaceAll('-', '_')
    return depinde(path.posix.join(a.path, '../../Cargo.toml'), cargo)
      && rust(src).includes('use ' + name + '::') && [src, cargo]
  }
  if (cheie === 'shell>host' || cheie === 'shell>updv') {
    const host = b.id === 'host'
    const src = din(host ? 'sidecar.rs' : 'commands/authorities/update_handoff.rs')
    const cargo = la(host ? 'Cargo.toml' : 'codevalanche-updater-verification/Cargo.toml')
    const target = manifest(cargo)
    const name = target.package.name
    const binary = target.bin?.find(x => x.name === name)
    const main = path.posix.join(path.posix.dirname(cargo), binary?.path ?? 'src/main.rs')
    const ref = host ? 'segments: &["runtime", "kernel-host", "' + name + '"]' : 'VERIFIER_EXE_STEM: &str = "' + name + '"'
    return rust(src).includes(ref) && /\bfn main\s*\(/u.test(rust(main)) && [src, main]
  }
  if (cheie === 'agentjs>shell') {
    const src = din('codevalancheAgentProtocolClient.ts'), dst = la('proxy/http_ingress/mod.rs')
    const route = 'lib/generated/contracts/agent-message/index.ts'
    const actions = 'lib/generated/contracts/agent-actions/index.ts'
    return importedCall(src, citeste(src), '../generated/contracts/agent-actions/index.ts', 'cancelRun', preparedCancel)
      && importedCall(actions, citeste(actions), '../agent-message/index.ts', 'agentMessageRoutes', generatedCancel)
      && cancelDefinition(route, citeste(route))
      && rust(dst).includes('AGENT_STOP: &str = "/api/codevalanche-desktop/agent/runs/[runId]/cancel"')
      && rust(dst).includes('matched.definition.path != AGENT_STOP') && [src, dst, route, actions]
  }
  if (cheie === 'lproj>shell') {
    const src = din('codevalancheProjectsAttentionView.ts'), dst = la('native_route_extensions/missions.rs')
    const route = 'lib/generated/contracts/workspace-routes/index.ts'
    const template = '/api/codevalanche/workspaces/:param/projects/attention'
    if (!importedCall(src, citeste(src), '../generated/contracts/workspace-routes/index.ts', 'codevalancheRoutePath',
      (call,name) => ts.isIdentifier(call.expression) && call.expression.text === name
        && call.arguments[0]?.text === template && call.expression)) return false
    const source = ts.createSourceFile(route,citeste(route),ts.ScriptTarget.Latest)
    const catalog = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
      .find(d => d.name.text === 'CODEVALANCHE_ROUTES')?.initializer
    const routes = catalog && ts.skipOuterExpressions(catalog)
    return routes && ts.isArrayLiteralExpression(routes) && routes.elements.some(e => ts.isStringLiteralLike(e) && e.text === template)
      && source.statements.some(s => ts.isFunctionDeclaration(s) && s.name?.text === 'codevalancheRoutePath'
        && s.body && s.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
      && rust(dst).includes('path.strip_prefix("/api/codevalanche/workspaces/")')
      && rust(dst).includes('"projects/attention" => Kind::Attention') && [src, dst, route]
  }
}

export function trackedPaths(run = git) {
  const removed = new Set(run('ls-files', '--deleted', '-z').split('\0'))
  return run('ls-files', '-z').split('\0').filter(file => file && !removed.has(file))
}

export function verificaLegaturi(harta, urmarite, citeste) {
  const probleme = [], dovezi = new Map()
  const byId = new Map(harta.modules.map(m => [m.id, m]))
  const caiTs = harta.modules.filter(m => !RUST.test(m.layer)).map(m => [m.id, m.path])
  const tsIds = new Set(caiTs.map(([id]) => id))
  const pending = new Map()
  for (const {from,to} of harta.edges) {
    if (!tsIds.has(from) || !tsIds.has(to)) continue
    if (!pending.has(from)) pending.set(from,new Set())
    pending.get(from).add(to)
  }
  const set = new Set(urmarite)
  const exista = f => set.has(f)
  for (const f of urmarite) {
    if (!pending.size) break
    if (!TS.test(f) || /\.d\.[cm]?ts$|\.test\.|\/__tests__\//u.test(f)) continue
    const din = modulDe(caiTs, f)
    if (!pending.has(din)) continue
    for (const c of cereri(citeste(f), f, { modulesOnly:true })) {
      const t = rezolva(f, c, exista)
      const la = t && modulDe(caiTs, t)
      const k = din + '>' + la
      if (la && la !== din && pending.get(din).delete(la)) dovezi.set(k, [f, t])
      if (!pending.get(din).size) { pending.delete(din); break }
    }
  }
  for (const e of harta.edges) {
    const a = byId.get(e.from), b = byId.get(e.to)
    const k = e.from + '>' + e.to
    try {
      if (!a || !b) throw new Error('modul necunoscut')
      if (RUST.test(a.layer) || RUST.test(b.layer)) {
        const pereche = referinteNative(a, b, citeste, e.testOnly)
        if (pereche && pereche.every(exista)) dovezi.set(k, pereche)
      }
      if (!dovezi.has(k)) throw new Error('lipsește referința în sensul desenat')
    } catch (error) { probleme.push('legătura ' + k + ': ' + error.message) }
  }
  return { probleme, dovezi }
}

function verifica(harta, urmarite) {
  const probleme = []
  const intrare = verificaIntrareaTrimite(harta)
  if (intrare) probleme.push(intrare)
  probleme.push(...verificaLegaturi(harta, urmarite, f => readFileSync(path.join(repo, f), 'utf8')).probleme)
  // Numele pomenite.
  const baze = new Set(urmarite.map(f => path.posix.basename(f)))
  const texte = [...harta.modules.map(m => [`modulul ${m.id}`, m.summary ?? '']), ...harta.flows.flatMap(fl => fl.steps.map(([id, t]) => [`fluxul „${fl.title}” (${id})`, t]))]
  const functii = new Map()
  for (const [unde, text] of texte) {
    const { fisiere, functii: f } = numePomenite(text)
    for (const n of fisiere) if (!baze.has(path.posix.basename(n)) && !urmarite.some(u => u.endsWith('/' + n) || u === n)) probleme.push(`${unde}: fișierul „${n}” nu există`)
    for (const n of f) { if (!functii.has(n)) functii.set(n, []); functii.get(n).push(unde) }
  }
  if (functii.size) {
    const cuvinte = new Set()
    const gasite = git('grep', '-o', '-h', '-w', '-I', '-E', [...functii.keys()].join('|'), '--', 'app', 'components', 'lib', 'hooks', 'desktop').split('\n')
    for (const g of gasite) if (g) cuvinte.add(g.trim())
    for (const [n, unde] of functii) if (!cuvinte.has(n) && !baze.has(n + '.ts') && !baze.has(n + '.tsx')) probleme.push(`${unde[0]}: „${n}” nu există în cod`)
  }
  return probleme
}

function improspateaza(harta, urmarite) {
  const head = git('rev-parse', '--short=9', 'HEAD').trim()
  for (const m of harta.modules) {
    m.files = urmarite.filter(f => f.startsWith(m.path + '/')).length
    try { m.tree = git('rev-parse', `HEAD:${m.path}`).trim() } catch { m.tree = null }
  }
  harta.base = head
  harta.generated = new Date().toISOString().slice(0, 10)
  return harta
}

function scrie(harta) {
  const json = JSON.stringify(harta, null, 1) + '\n'
  writeFileSync(path.join(DOSAR, 'codemap.json'), json)
  const lock = [`# codemap.lock: git tree hash per module at base ${harta.base}`, '# Regenerate: node scripts/architecture/codemap.mjs --scrie', `base ${harta.base}`,
    ...harta.modules.map(m => `${m.tree ?? '-'.repeat(40)}  ${String(m.files).padStart(5)}  ${m.path}`)].join('\n') + '\n'
  writeFileSync(path.join(DOSAR, 'codemap.lock'), lock)
  const pagina = path.join(DOSAR, 'codemap.html')
  const html = readFileSync(pagina, 'utf8')
  const nou = html.replace(/^const D=.*$/mu, () => `const D=${JSON.stringify(harta)};`)
  if (nou === html && !html.includes(`const D=${JSON.stringify(harta)};`)) throw new Error('codemap.html: rândul „const D=” nu a fost găsit')
  writeFileSync(pagina, nou)
}

function main(argv) {
  const harta = JSON.parse(readFileSync(path.join(DOSAR, 'codemap.json'), 'utf8'))
  const urmarite = trackedPaths()
  if (argv.includes('--scrie')) { scrie(improspateaza(harta, urmarite)); console.log(`Harta: numere refăcute la ${harta.base}.`) }
  const probleme = verifica(harta, urmarite)
  const html = readFileSync(path.join(DOSAR, 'codemap.html'), 'utf8')
  if (!html.includes(`const D=${JSON.stringify(harta)};`)) probleme.push('codemap.html nu afișează datele din codemap.json')
  for (const p of probleme) console.error(`OPRIT: ${p}`)
  console.log(`Harta codului: ${harta.modules.length} module, ${harta.edges.length} legături, ${harta.flows.length} fluxuri; ${probleme.length} lucruri care nu mai sunt adevărate.`)
  return probleme.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
