// Check the actual call expressions in the consumer. Imports, comments,
// type names and calls inside an unrelated helper do not qualify.
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { need } from "./operation-inventory-http.mjs"

export function verifyActionConsumer(text, root = process.cwd()) {
  const ts = createRequire(resolve(root, "package.json"))("typescript")
  const syntax = ts.createSourceFile("ProtocolClient.ts", text, ts.ScriptTarget.Latest, true)
  need(!syntax.parseDiagnostics.length, "Unparseable agent client")
  const imports = new Set(), methods = new Map()
  for (const statement of syntax.statements) {
    if (ts.isImportDeclaration(statement) && statement.moduleSpecifier.text === "../generated/contracts/agent-actions/index.ts") {
      const clause = statement.importClause
      if (!clause?.isTypeOnly) for (const name of clause?.namedBindings?.elements ?? []) {
        if (!name.isTypeOnly && !name.propertyName) imports.add(name.name.text)
      }
    }
    if (ts.isFunctionDeclaration(statement) && statement.body && statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      methods.set(statement.name?.text, statement.body)
    }
  }
  for (const name of ["approveRun", "answerQuestion", "cancelRun"]) need(imports.has(name), "Missing client import " + name)
  const trace = []
  function nodes(name) {
    const body = need(methods.get(name), "Missing consumer " + name), result = []
    function visit(node) {
      if (ts.isFunctionLike(node)) return
      result.push(node)
      ts.forEachChild(node, visit)
    }
    visit(body)
    return result
  }
  function textOf(node) {
    return node?.getText(syntax).replace(/\s/g, "")
  }
  function check(name, symbol, args, shape) {
    const body = nodes(name)
    const calls = body.filter(node => ts.isCallExpression(node) && textOf(node.expression) === symbol)
    need(calls.length === 1, "Expected one call to " + symbol + " in " + name)
    const [call] = calls
    need(call.arguments.length === args.length && args.every((value, i) => value === null || textOf(call.arguments[i]) === value),
      "Unexpected arguments to " + symbol)
    const returns = body.filter(node => ts.isReturnStatement(node))
    if (shape === "return") need(returns.length === 1 && returns[0].expression === call, "Result not returned from " + symbol)
    if (shape === "await") {
      const awaited = call.parent, declaration = awaited.parent
      need(ts.isAwaitExpression(awaited) && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)
        && returns.length === 1 && textOf(returns[0].expression) === declaration.name.text
        && returns[0].pos > declaration.end && declaration.parent.parent.parent === returns[0].parent,
      "The validated Stop receipt must be returned")
    }
    if (shape === "prepare") {
      need(ts.isVariableDeclaration(call.parent) && ts.isIdentifier(call.parent.name), "Missing prepared Stop")
      const prepared = call.parent.name.text
      for (const field of ["path", "method", "body"]) {
        need(body.some(n => ts.isPropertyAccessExpression(n) && textOf(n) === prepared + "." + field), "Unused prepared Stop " + field)
      }
    }
    trace.push({ name, symbol, line: syntax.getLineAndCharacterOfPosition(call.getStart()).line + 1 })
  }
  for (const name of ["approveCodevalancheAgentRun", "rejectCodevalancheAgentRunApproval"]) check(name, "approveRun", ["input.runId", null, null], "return")
  for (const name of ["answerCodevalancheAgentUserQuestion", "answerCodevalancheAgentElicitation"]) check(name, "answerQuestion", ["input.runId", null, null], "return")
  check("prepareCodevalancheAgentRunCancel", "cancelRun.prepare", ["input.runId", null], "prepare")
  check("requestCodevalancheAgentRunCancel", "cancelRun.read", ["request.runId", "response"], "await")
  check("isAgentRunCancelReceiptConsistent", "cancelRun.accepts", ["runId", "value"], "return")
  return trace
}

export function verifyActionProjection(generated, actions) {
  const embedded = need(/export const operationContracts = (\{[\s\S]*?\}) as const/.exec(generated), "Missing embedded operation contracts")
  need(isDeepStrictEqual(JSON.parse(embedded[1]), actions), "Generated action data differs from native document")
}
