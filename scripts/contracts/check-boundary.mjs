#!/usr/bin/env node
// Run from the checkout. The default verdict is global. --pilot additionally
// requires real users of every generated action and is scoped to those actions.
// Pair it with the generator's --check and the project typecheck in the gate.
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { performance } from "node:perf_hooks"
import { ts, access, cast, unwrap, parentFunction, boundaryModel, clientFile, pilot, routesFile, repliesFile, digest } from "./boundary-program.mjs"
import { boundarySymbols } from "./boundary-symbols.mjs"
import { classifyRead, followReads } from "./boundary-flow.mjs"
import { boundaryShapes } from "./boundary-shapes.mjs"
import { API_PREFIX } from "./workspace-routes-gen.mjs"

const keys = Object.keys(pilot)
const selected = id => Object.hasOwn(pilot, id)
const unique = array => [...new Set(array)].sort()
const summary = records => Object.fromEntries(unique(records).map(key => [key, records.filter(item => item === key).length]))
const counts = items => ({ sites: items.length, files: new Set(items.map(item => item.file)).size })
const status = (reason, count) => count ? [{ reason, count }] : []
const generatedIds = labels => labels.filter(label => label.startsWith("generated:")).map(label => label.slice(10))

function observe(model, api) {
  const { pos, path, symbol } = model
  const actions = [], manual = [], reads = [], routes = [], ambiguities = [], rawCasts = []
  function catalogLiteral(n) {
    if (!ts.isArrayLiteralExpression(n.parent)) return false
    const owner = ts.isAsExpression(n.parent.parent) ? n.parent.parent.parent : n.parent.parent
    return ts.isVariableDeclaration(owner) && owner.name.getText() === "CODEVALANCHE_ROUTES"
      && path(n) === "lib/generated/contracts/workspace-routes/index.ts"
  }
  const registered = (node, kind, ids) => routes.push({ ...pos(node), kind,
    ids: ids.some(id => !id || id.includes(api.unknown)) ? keys : unique(ids) })
  for (const n of model.uses) {
    if (path(n) === clientFile) continue
    const object = ts.isBindingElement(n) ? n.parent.parent.initializer : n.expression
    if (!object) continue
    const base = api.roles(object)
    if (!base.includes("table")) {
      if (base.some(tag => tag.startsWith("contract:")) && ["path", "method"].includes(api.property(n))) {
        const ids = base.filter(tag => tag.startsWith("contract:")).map(tag => tag.slice(9))
        if (ids.length) registered(n, "operation-metadata", ids)
      }
      continue
    }
    const ids = ts.isBindingElement(n) ? [api.property(n)] : api.operationKeys(n.argumentExpression)
    if (ids.some(id => !id || id.includes(api.unknown))) registered(n, "dynamic-route-selection", keys)
    else registered(n, "route-selection", ids)
  }
  for (const name of ["path", "method"]) for (const n of model.identifiers.get(name) || []) {
    if (!ts.isPropertyAccessExpression(n.parent) || n.parent.name !== n || path(n) === clientFile) continue
    const ids = api.roles(n.parent.expression).filter(tag => tag.startsWith("contract:")).map(tag => tag.slice(9))
    if (ids.length) registered(n, "operation-metadata", ids)
  }
  for (const n of model.keys) {
    if (path(n) === routesFile || path(n) === clientFile || catalogLiteral(n) || ts.isLiteralTypeNode(n.parent)) continue
    if (ts.isTemplateExpression(n) && !n.head.text.includes(API_PREFIX)) continue
    const ids = api.addresses(n)
    if (ids.some(selected)) registered(n, "route-literal", ids)
  }
  const wireMaps = new Set([model.exported(routesFile, "AgentMessageRequests"),
    model.exported(repliesFile, "AgentMessageResponses"), model.exported(clientFile, "AgentActionResponses"),
    model.exported("lib/generated/contracts/agent-screen/index.ts", "AgentScreenData")].filter(Boolean))
  for (const n of model.casts) {
    if (ts.isSatisfiesExpression(n)) continue
    const ids = new Set(), seen = new Set()
    function inspect(part) {
      if (seen.has(part)) return
      seen.add(part)
      if (ts.isTypeReferenceNode(part)) {
        const type = symbol(part.typeName)
        if (wireMaps.has(type)) {
          const key = ts.isIndexedAccessTypeNode(part.parent) ? part.parent.indexType : part.typeArguments?.[0]
          if (key && ts.isLiteralTypeNode(key) && ts.isStringLiteralLike(key.literal) && selected(key.literal.text)) ids.add(key.literal.text)
        }
        for (const def of type?.declarations || []) {
          if (ts.isTypeAliasDeclaration(def) && !def.getSourceFile().isDeclarationFile && !wireMaps.has(type)
            && (ts.isIndexedAccessTypeNode(def.type) || ts.isTypeReferenceNode(def.type) || ts.isUnionTypeNode(def.type))) inspect(def.type)
        }
      }
      ts.forEachChild(part, inspect)
    }
    inspect(n.type)
    if (ids.size) rawCasts.push({ ...pos(n), kind: "wire-assertion", ids: [...ids] })
  }
  for (const node of model.imports) {
    if (!node.moduleSpecifier || !ts.isStringLiteralLike(node.moduleSpecifier)) continue
    if (/agent-(?:actions|message|screen)(?:\/|$)/.test(node.moduleSpecifier.text) && !symbol(node.moduleSpecifier)) {
      model.issues.push({ ...pos(node), detail: "unresolved contract import" })
    }
  }
  for (const call of model.calls) {
    const callee = unwrap(call.expression)
    // A bound function has not been called yet.
    if (access(callee) && api.property(callee) === "bind") continue
    const tags = api.roles(callee)
    const active = generatedIds(tags)
    if (active.length && path(call) !== clientFile) {
      const flow = followReads(model, api, call, true)
      const phase = api.phases.get(callee) ?? "call"
      const input = call.arguments?.[1]
      if (phase !== "read" && input) {
        const seen = new Set()
        function checkBody(item) {
          if (seen.has(item)) return
          seen.add(item)
          if (cast(item) && item.type.getText() !== "const") flow.findings.push({ kind: "request-assertion", ...pos(item) })
          else if (ts.isIdentifier(item)) {
            for (const source of api.initializers(item)) checkBody(source)
          } else if (ts.isParenthesizedExpression(item) || ts.isSatisfiesExpression(item)) checkBody(item.expression)
          else if (ts.isConditionalExpression(item)) { checkBody(item.whenTrue); checkBody(item.whenFalse) }
        }
        checkBody(input)
      }
      actions.push({ ...pos(call), ids: active, phase, findings: flow.findings })
      if (tags.some(tag => !tag.startsWith("generated:")) || active.length > 1) {
        ambiguities.push({ ...pos(call), kind: "ambiguous-generated-call", ids: active })
      }
    }
    const offset = access(callee) && ["call", "apply"].includes(api.property(callee)) ? 1 : 0
    const arg = call.arguments?.[offset]
    const first = arg && access(callee) && api.property(callee) === "apply" && ts.isArrayLiteralExpression(arg) ? arg.elements[0] : arg
    const direct = tags.includes("fetch"), transport = tags.includes("transport")
    const label = ts.isIdentifier(callee) ? callee.text : access(callee) ? api.property(callee) : ""
    const channel = ["invoke", "WebSocket", "EventSource", "sendBeacon"].includes(label)
    if (direct || transport || channel) {
      const urls = label === "sendDecision" ? [first, call.arguments?.[1]] : [first]
      const ids = unique(urls.flatMap(url => api.addresses(url)))
      const kind = direct && !transport ? "fetch" : channel ? label : "transport"
      manual.push({ ...pos(call), ids, kind, unresolved: !ids.length && (!first || api.strings(first).some(v => v.includes(api.unknown))) })
    }
    if (!tags.includes("json") && !tags.includes("parse")) continue
    const viaJSON = tags.includes("parse")
    const base = viaJSON ? [first] : api.receivers(callee)
    const ids = path(call) === clientFile ? keys : unique(base.flatMap(arg => api.addresses(arg)).map(id => id.replace(/^prepared:/, "")))
    const flow = followReads(model, api, call)
    const classification = classifyRead(flow.findings)
    reads.push({ ...pos(call), ids, source: viaJSON ? "JSON.parse" : "json", classification, ...flow })
  }
  return { actions, manual, reads, routes, ambiguities, rawCasts }
}

// Keep the direct budget independent of symbol resolution. The inventory
// supplies its existing symbols for local aliases. Flow owns read totals.
function jsonRead(node, model) {
  if (!cast(node) && !(model && ts.isSatisfiesExpression(node))) return
  if (node.type.kind === ts.SyntaxKind.UnknownKeyword) return
  let alias = false
  let value = unwrap(node.expression)
  for (;;) {
    if (model && ts.isIdentifier(value)) {
      const key = model.symbol(value)
      const decl = key?.valueDeclaration
      if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)
        || key.declarations?.length !== 1 || decl.getSourceFile() !== node.getSourceFile()) return
      const writes = model.writes.get(key) ?? []
      const source = writes.length === 0 ? decl.initializer :
        !decl.initializer && writes.length === 1 ? writes[0] : undefined
      // Moving strictly backwards also terminates cycles and skips later writes.
      if (!source || source.end > value.pos) return
      alias = true
      value = unwrap(source)
      continue
    }
    if (!ts.isCallExpression(value)) return
    const callee = unwrap(value.expression)
    if (!access(callee)) return
    if (alias && ts.isElementAccessExpression(callee) && !ts.isStringLiteralLike(callee.argumentExpression)) return
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.argumentExpression.text
    if (name === "json") {
      if (value.arguments.length || (!alias && !cast(node))) return
      return { read: value, alias }
    }
    if (name !== "catch" && name !== "finally") return
    value = unwrap(callee.expression)
  }
}

export function directJsonCast(node) {
  return !!jsonRead(node)
}

// Count a typed destination even when the source has type any and there is no
// explicit assertion. Stop at a decoder call or a cast already counted above.
function jsonDestination(call, model) {
  if (!ts.isCallExpression(call) || call.arguments.length) return false
  const property = node => ts.isPropertyAccessExpression(node) ? node.name.text :
    ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null
  if (property(unwrap(call.expression)) !== "json") return false
  let value = call
  while (value.parent) {
    const owner = value.parent
    if (ts.isParenthesizedExpression(owner) || ts.isAwaitExpression(owner) || ts.isNonNullExpression(owner)) {
      value = owner
      continue
    }
    if (access(owner) && owner.expression === value && ["catch", "finally"].includes(property(owner))
      && ts.isCallExpression(owner.parent) && owner.parent.expression === owner) {
      value = owner.parent
      continue
    }
    if (model) {
      // A raw value can reach the same destination through either branch.
      if ((ts.isConditionalExpression(owner) && owner.condition !== value) ||
        (ts.isBinaryExpression(owner) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(owner.operatorToken.kind))) {
        value = owner
        continue
      }
      if (!ts.isBinaryExpression(owner) || owner.right !== value ||
          owner.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false
      const type = model.checker.getTypeAtLocation(owner.left)
      if (type.flags & ts.TypeFlags.Unknown) return false
      const result = model.checker.getPromisedTypeOfPromise(type)
      return !result || !(result.flags & ts.TypeFlags.Unknown)
    }
    const type = ts.isReturnStatement(owner) ? parentFunction(owner)?.type :
      ts.isVariableDeclaration(owner) && owner.initializer === value || ts.isSatisfiesExpression(owner) ||
      ts.isArrowFunction(owner) && owner.body === value ? owner.type : undefined
    if (!type || type.kind === ts.SyntaxKind.UnknownKeyword) return false
    return !(ts.isTypeReferenceNode(type) && type.typeName.getText() === "Promise" &&
      type.typeArguments?.length === 1 && type.typeArguments[0].kind === ts.SyntaxKind.UnknownKeyword)
  }
  return false
}

function typedJsonRead(call) {
  return jsonDestination(call)
}

function reportFor(model) {
  const assignedJsonReads = model.calls.filter(call => jsonDestination(call, model)).map(model.pos)
  const typedJsonReads = model.calls.filter(typedJsonRead).map(model.pos)
  const directJsonAssertions = [], aliasedJsonAssertions = []
  for (const node of model.casts) {
    const origin = jsonRead(node, model)
    if (!origin) continue
    if (!origin.alias) {
      directJsonAssertions.push(model.pos(node))
      continue
    }
    // A type guard may have narrowed this particular use. An unchecked any
    // would also be assignable to the target, so never accept it as proof.
    const actual = model.checker.getTypeAtLocation(node.expression)
    const expected = model.checker.getTypeFromTypeNode(node.type)
    if (expected.flags & ts.TypeFlags.Unknown) continue
    if (!((actual.flags | expected.flags) & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))
      && model.checker.isTypeAssignableTo(actual, expected)) continue
    aliasedJsonAssertions.push({ ...model.pos(node), read: model.pos(origin.read) })
  }
  const api = boundarySymbols(model)
  const observed = observe(model, api)
  const { actions, manual, routes, reads, ambiguities, rawCasts } = observed
  const { copies, unresolved, knownShapes } = boundaryShapes(model)
  const contract = []
  for (const [file, name] of [[routesFile, "agentMessageRoutes"], [routesFile, "AgentMessageRequests"],
    [repliesFile, "AgentMessageResponses"], [clientFile, "operationContracts"], ...Object.values(pilot).map(name => [clientFile, name])]) {
    const value = model.exported(file, name)
    const defined = value?.declarations?.some(decl => model.path(decl) === file &&
      (ts.isVariableDeclaration(decl) && decl.initializer || ts.isFunctionDeclaration(decl) && decl.body || ts.isTypeAliasDeclaration(decl) || ts.isInterfaceDeclaration(decl)))
    if (!defined) contract.push({ file, name, reason: "missing-definition" })
  }
  if (model.byName.has(clientFile) && !reads.some(row => row.file === clientFile && row.source === "json" && row.classification === "validated")) {
    contract.push({ file: clientFile, reason: "missing-validated-json" })
  }
  const actionStats = {}
  for (const id of keys) {
    for (const [file, name] of [[routesFile, "agentMessageRoutes"], [routesFile, "AgentMessageRequests"], [repliesFile, "AgentMessageResponses"], [clientFile, "operationContracts"]]) {
      const entry = model.exported(file, name)
      if (!entry || !entry.declarations?.length) continue
      const type = name === "agentMessageRoutes" || name === "operationContracts" ? model.checker.getTypeOfSymbolAtLocation(entry, entry.declarations[0])
        : model.checker.getDeclaredTypeOfSymbol(entry)
      if (!type.getProperty(id)) contract.push({ file, name, id, reason: "missing-operation" })
    }
    const calls = actions.filter(item => item.ids.includes(id))
    if (calls.some(item => item.phase !== "call") && !["prepare", "read"].every(phase => calls.some(item => item.phase === phase))) {
      contract.push({ file: clientFile, name: pilot[id], id, reason: "incomplete-split" })
    }
    if (!calls.length) contract.push({ file: clientFile, name: pilot[id], id, reason: "unused-operation" })
    actionStats[id] = counts(calls)
  }
  const relevant = row => row.ids.some(selected)
  const unsafe = reads.filter(row => row.classification !== "validated")
  const assumptions = reads.filter(row => row.classification === "assumption")
  const pilotProblems = [
    ...status("contract", contract.length),
    ...status("compiler", model.issues.length),
    ...status("manual-route", routes.filter(relevant).length),
    ...status("manual-transport", manual.filter(relevant).length),
    ...status("raw-read", unsafe.filter(relevant).length),
    ...status("wire-assertion", rawCasts.length),
    ...status("generated-recast", actions.filter(item => item.findings.length).length),
    ...status("ambiguous", ambiguities.length),
    ...status("duplicate", copies.filter(item => item.owners.some(owner => selected(owner.id))).length),
    ...status("unknown-type", unresolved.filter(item => selected(item.id)).length),
  ]
  const allProblems = [
    ...pilotProblems,
    ...status("json-alias-assertion", aliasedJsonAssertions.length),
    ...status("json-typed-read", typedJsonReads.length),
    ...status("json-assigned-read", assignedJsonReads.length),
    ...status("all-reads", unsafe.length), ...status("all-manual", manual.length), ...status("all-shapes", copies.length),
    ...status("all-unknown-types", unresolved.length), ...status("all-routes", routes.length),
  ]
  const direct = assumptions.filter(item => item.source === "json" && item.findings[0]?.kind === "assertion")
  const candidates = copies.filter(item => item.owners.some(owner => owner.comparison === "same-fields-assignable"))
  const sourceHashes = [...model.byName].map(([file, source]) => [file, digest(source.text)]).sort((a, b) => a[0].localeCompare(b[0], "en"))
  const files = new Set([...Object.values(observed).flat(), ...copies, ...unresolved].flatMap(row => [
    row.file, ...(row.owners || []).map(item => item.file), ...(row.findings || []).map(item => item.file),
  ]))
  return {
    format: "boundary-inventory-v1", compiler: ts.version, sourceFiles: model.files.length,
    inventoryHash: digest(JSON.stringify(sourceHashes)), hashes: Object.fromEntries(sourceHashes.filter(([file]) => files.has(file))),
    global: {
      problems: allProblems, readers: counts(reads), bySource: summary(reads.map(item => item.source)),
      byVerdict: summary(reads.map(item => item.classification)), assumptions: counts(assumptions),
      jsonAssumptions: counts(assumptions.filter(item => item.source === "json")),
      typedJsonReads: counts(typedJsonReads), assignedJsonReads: counts(assignedJsonReads),
      directJsonAssertions: counts(directJsonAssertions), aliasedJsonAssertions: counts(aliasedJsonAssertions),
      firstUseAssertion: counts(direct), assignableDuplicates: counts(candidates),
      unassignedReads: counts(unsafe.filter(item => !item.ids.length)), transport: counts(manual),
      unresolvedTransport: counts(manual.filter(item => item.unresolved)), byTransport: summary(manual.map(item => item.kind)),
      duplicateCandidates: counts(copies), distinctShapes: knownShapes, unresolvedTypes: unresolved.length,
    },
    pilot: { operations: actionStats, problems: pilotProblems },
    ...observed, typedJsonReads, assignedJsonReads, directJsonAssertions, aliasedJsonAssertions, contract, compilerIssues: model.issues, duplicateCandidates: copies, unresolvedTypes: unresolved,
  }
}

function inspectBoundary() {
  return reportFor(boundaryModel(process.cwd()))
}
// Pure in-memory sources for mutation tests. The CLI has no alternative root,
// subset selection, baseline, ignored file list or exception input.
export function inspectBoundaryFixture(sources) {
  return reportFor(boundaryModel(resolve(".boundary-virtual"), sources))
}

function main(argv) {
  if (argv.some(arg => !["--pilot", "--all", "--json"].includes(arg)) || argv.includes("--pilot") && argv.includes("--all")) {
    throw Error("Usage: node scripts/contracts/check-boundary.mjs [--pilot|--all] [--json]")
  }
  const start = performance.now()
  const report = inspectBoundary()
  const scope = argv.includes("--pilot") ? "pilot" : "global"
  const problems = report[scope].problems
  report.ok = !problems.length
  report.scope = scope
  report.elapsedMs = Math.round(performance.now() - start)
  console.log(JSON.stringify(argv.includes("--json") ? report : {
    scope, ok: report.ok, format: report.format, sourceFiles: report.sourceFiles, inventoryHash: report.inventoryHash,
    elapsedMs: report.elapsedMs, global: report.global, pilot: report.pilot,
    compilerIssues: report.compilerIssues.slice(0, 10), contract: report.contract,
  }, null, argv.includes("--json") ? 0 : 2))
  if (problems.length) process.exitCode = 1
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main(process.argv.slice(2)) } catch (error) {
    console.error(error.stack || error.message)
    process.exitCode = 2
  }
}
