import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { mutateDeclaration, planMutations } from "./agent-action-mutation-plan.mjs"

const root = new URL("../../", import.meta.url)
const source = "contracts/agent-actions.json"
const artifact = "lib/generated/contracts/agent-actions/index.ts"
const operations = ["runs.approve", "runs.cancel", "runs.question"]
const object = value => value !== null && typeof value === "object" && !Array.isArray(value)
const nonempty = value => object(value) && Object.keys(value).length > 0
const strings = value => Array.isArray(value) && value.length > 0 &&
  value.every(item => typeof item === "string" && item.trim()) && new Set(value).size === value.length

function inventory(document) {
  if (!object(document?.operations) || !isDeepStrictEqual(Object.keys(document.operations).sort(), operations)) {
    throw new Error("Missing or unexpected agent action")
  }
  return operations.flatMap(id => {
    const op = document.operations[id]
    const policy = op?.policy
    if (![op?.method, op?.path, op?.action].every(value => typeof value === "string" && value.trim()) ||
        !nonempty(op.request) || !nonempty(op.response) || !strings(policy?.errors) ||
        !nonempty(policy.schemas?.request) || !nonempty(policy.schemas?.response) ||
        !nonempty(policy.limits) || !nonempty(policy.deadlines?.engine) ||
        !nonempty(policy.deadlines?.clientAttempt) || !object(policy.values) ||
        !Object.values(policy.values).every(strings)) throw new Error("Incomplete contract: " + id)
    for (const group of ["limits", "deadlines"]) {
      for (const entry of Object.values(policy[group])) {
        if (!object(entry) || typeof entry.unit !== "string" || !entry.unit.trim() ||
            (group === "deadlines" && entry.unit !== "ms") ||
            !(Number.isSafeInteger(entry.value) && entry.value >= 0 || (group === "deadlines" && entry.value === null))) {
          throw new Error("Invalid " + group + " entry: " + id)
        }
      }
    }
    const plan = planMutations(id, op)
    // Account for every vocabulary independently of the recursive planner.
    const expected = Object.entries(policy.values).flatMap(([name, entries]) => [
      ["field", ["policy", "values", name], name, true],
      ...entries.map((value, index) => ["value", ["policy", "values", name, String(index)], value, false]),
    ])
    const actual = plan.filter(item => item.parts[0] === "policy" && item.parts[1] === "values")
      .map(item => [item.kind, item.parts, item.before, item.rename])
    if (!isDeepStrictEqual(actual, expected)) throw new Error("Incomplete vocabulary mutations: " + id)
    for (const section of ["request", "response", "policy.schemas.request", "policy.schemas.response"]) {
      if (!plan.some(item => item.parts.join(".").startsWith(section + ".") && item.kind === "field")) {
        throw new Error("Missing fields: " + id + "." + section)
      }
    }
    if (!plan.some(item => item.kind === "type")) throw new Error("Missing types: " + id)
    return plan
  })
}

// Inspect only the declared export. Never execute generated TypeScript.
function projection(ts, text) {
  const tree = ts.createSourceFile(artifact, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
  if (tree.parseDiagnostics.length) throw new Error("Malformed TypeScript")
  const exports = tree.statements.filter(statement =>
    ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) &&
    statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
    .flatMap(statement => [...statement.declarationList.declarations])
    .filter(decl => ts.isIdentifier(decl.name) && decl.name.text === "operationContracts")
  if (exports.length !== 1 || !exports[0].initializer) throw new Error("Expected one operationContracts export")
  let node = exports[0].initializer
  while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression
  if (!ts.isObjectLiteralExpression(node)) throw new Error("Expected operationContracts data")
  return { data: parseDocument(ts, node.getText(tree)), node, tree }
}

// Edit exactly one token of the checked-in module. Changing the export before
// rendering could violate the renderer's input rules, e.g. a deadline unit.
export function editProjection(ts, text, baseline, item) {
  let node = baseline.node
  const path = [item.operation, ...item.parts]
  for (const [index, key] of path.entries()) {
    if (ts.isArrayLiteralExpression(node)) {
      node = node.elements[Number(key)]
    } else {
      const property = node.properties.find(prop => prop.name.text === key)
      node = item.rename && index === path.length - 1 ? property.name : property.initializer
    }
  }
  const start = node.getStart(baseline.tree)
  if (!isDeepStrictEqual(JSON.parse(text.slice(start, node.end)), item.before)) {
    throw new Error("Mutation token is stale")
  }
  return text.slice(0, start) + JSON.stringify(item.after) + text.slice(node.end)
}

function parseDocument(ts, text) {
  if (typeof text !== "string") throw new Error("Missing JSON input")
  const parsed = JSON.parse(text)
  const tree = ts.parseJsonText("data.json", text)
  if (tree.parseDiagnostics.length) throw new Error("Invalid JSON syntax")
  function check(node) {
    if (ts.isObjectLiteralExpression(node)) {
      const keys = node.properties.map(prop => prop.name.text)
      if (new Set(keys).size !== keys.length) throw new Error("Duplicate JSON key")
    }
    ts.forEachChild(node, check)
  }
  check(tree)
  return parsed
}

function renderCopy(render, document) {
  const copy = structuredClone(document)
  const result = render(copy)
  if (!isDeepStrictEqual(document, copy)) throw new Error("Renderer modified its input")
  if (typeof result !== "string" || !result.trim()) throw new Error("Empty projection")
  return result
}

function reason(error) {
  return typeof error?.code === "string" && /^[A-Z_]+$/.test(error.code)
    ? "error:" + error.code : "invalid control or projection"
}

function failure(stage, error) {
  return { ok: false, total: 0, detected: 0, missed: 0, invalid: 1, cases: [], stage, reason: reason(error) }
}

// Require the original declaration back after undoing just the named edit in
// the emitted data. A change to a hash, a comment or a sibling never qualifies.
function classify(ts, candidate, saved, document, item) {
  if (candidate === saved) return "unchanged"
  const emitted = projection(ts, candidate).data
  if (isDeepStrictEqual(emitted, document.operations)) return "unrelated drift"
  const parts = [...item.parts]
  if (item.rename) parts[parts.length - 1] = item.after
  const inverse = { ...item, parts, before: item.after, after: item.before }
  emitted[item.operation] = mutateDeclaration(emitted[item.operation], inverse)
  return isDeepStrictEqual(emitted, document.operations) ? "drift:" + item.id : "wrong projection"
}

export function checkMutations({ ts, read, render, edit = editProjection }) {
  let stage = "baseline"
  try {
    const raw = read(source)
    const saved = read(artifact)
    const document = parseDocument(ts, raw)
    const plan = inventory(document)
    const baseline = projection(ts, saved)
    if (!isDeepStrictEqual(baseline.data, document.operations) || renderCopy(render, document) !== saved) {
      return failure("stale baseline")
    }
    // A renderer returning the saved module for every input would pass baseline
    // equality. Exercise a valid, distinct vocabulary change on each source.
    for (const operation of operations) {
      stage = "source control:" + operation
      const item = plan.find(entry => entry.operation === operation && entry.kind === "code")
      const changed = structuredClone(document)
      changed.operations[operation] = mutateDeclaration(document.operations[operation], item)
      const candidate = renderCopy(render, changed)
      if (classify(ts, candidate, saved, document, item) !== "drift:" + item.id ||
          renderCopy(render, document) !== saved) return failure(stage)
    }
    const cases = []
    let detected = 0, missed = 0, invalid = 0
    for (const item of plan) {
      const { id, operation, kind } = item
      const expected = "drift:" + id
      let actual
      try {
        const candidate = edit(ts, saved, baseline, item)
        const expectedModule = renderCopy(render, document)
        if (expectedModule !== saved) return failure("unstable renderer:" + id)
        actual = classify(ts, candidate, expectedModule, document, item)
      } catch (error) {
        actual = reason(error)
      }
      stage = "restore:" + id
      if (renderCopy(render, document) !== saved) return failure(stage)
      if (actual === expected) detected++
      else if (actual === "unchanged" || actual === "unrelated drift") missed++
      else invalid++
      cases.push({ id, operation, kind, expected, actual, detected: actual === expected })
    }
    stage = "restore inputs"
    if (read(source) !== raw || read(artifact) !== saved) return failure(stage)
    const total = plan.length
    return { ok: total > 0 && detected === total, total, detected, missed, invalid, cases }
  } catch (error) {
    return failure(stage, error)
  }
}

async function main() {
  let stage = "dependencies"
  try {
    const { default: ts } = await import("typescript")
    const { renderAgentActions } = await import("./render-agent-actions.mjs")
    stage = "generator --check"
    const result = spawnSync(process.execPath, ["scripts/contracts/generate-message-contract.mjs", "--check"], {
      cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 120000,
    })
    if (result.error || result.signal || result.status !== 0) return failure(stage, result.error)
    const read = path => readFileSync(new URL(path, root), "utf8").replace(/\r\n/g, "\n")
    return checkMutations({ ts, read, render: renderAgentActions })
  } catch (error) {
    return failure(stage, error)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await main()
  process.stdout.write(JSON.stringify(report) + "\n")
  process.exitCode = report.ok ? 0 : report.invalid ? 2 : 1
}
