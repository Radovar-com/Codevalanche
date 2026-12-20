/**
 * 1.1.81.1 blanked every conversation: during render AgentChatContainer called
 * `readComposerFollowUpAttachments(...)`, whose default parameter reads
 * `readWorkingRun`, a `const` declared ~300 lines further down. The call threw
 * "Cannot access 'sf' before initialization" (TDZ) and the panel showed
 * "This part could not be displayed".
 *
 * The component is too large to mount here, so this reads its body the way
 * render runs it: statement by statement, following calls into the local
 * arrow functions it declares (their default parameters included), and not
 * into callbacks that render only creates. Any local `const` reached before
 * its own declaration is the same crash.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import ts from "typescript"

const ROOT = path.resolve(import.meta.dirname, "../..")
const FILE = path.join(ROOT, "app/studio/_components/containers/AgentChatContainer.tsx")

/** Hooks whose function argument runs during render. */
const RUN_NOW = new Set(["useMemo", "useState", "useReducer", "useSyncExternalStore"])

/** A key or member name spelled like a local, not a read of it. */
function isOnlyAName(n: ts.Identifier): boolean {
  const p = n.parent
  return (ts.isPropertyAccessExpression(p) && p.name === n)
    || ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && p.name === n)
    || (ts.isBindingElement(p) && p.propertyName === n)
    || (ts.isQualifiedName(p) && p.right === n)
    || ts.isJsxAttribute(p)
    || (ts.isPropertySignature(p) && p.name === n)
}

export function renderOrderViolations(source: string, component: string): string[] {
  const sf = ts.createSourceFile("c.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let body: ts.Block | undefined
  sf.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === component && node.body) body = node.body
  })
  assert.ok(body, `${component} is declared`)

  const declaredAt = new Map<string, number>()
  const fnOf = new Map<string, ts.ArrowFunction | ts.FunctionExpression>()
  body.statements.forEach((statement, index) => {
    if (!ts.isVariableStatement(statement)) return
    for (const decl of statement.declarationList.declarations) {
      const names: string[] = []
      const collect = (name: ts.BindingName) => {
        if (ts.isIdentifier(name)) names.push(name.text)
        else for (const el of name.elements) if (!ts.isOmittedExpression(el)) collect(el.name)
      }
      collect(decl.name)
      for (const n of names) declaredAt.set(n, index)
      const init = decl.initializer
      if (ts.isIdentifier(decl.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) fnOf.set(decl.name.text, init)
    }
  })

  // What running a local function reaches: the defaults of the parameters the call leaves out, and its body, not the closures inside it.
  const reach = (node: ts.Node, out: Set<string>, seen: Set<string>) => {
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n)) return
      if (n !== node && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n))) {
        if (ts.isCallExpression(n.parent) && ts.isIdentifier(n.parent.expression) && RUN_NOW.has(n.parent.expression.text)) {
          n.forEachChild(visit)
        }
        return
      }
      if (ts.isIdentifier(n) && declaredAt.has(n.text) && !isOnlyAName(n)) {
        out.add(n.text)
        if (ts.isCallExpression(n.parent) && n.parent.expression === n) callInto(n.text, n.parent.arguments.length, out, seen)
      }
      n.forEachChild(visit)
    }
    visit(node)
  }
  const callInto = (name: string, given: number, out: Set<string>, seen: Set<string>) => {
    const fn = fnOf.get(name)
    const key = `${name}/${given}`
    if (!fn || seen.has(key)) return
    seen.add(key)
    fn.parameters.forEach((p, i) => { if (p.initializer && i >= given) reach(p.initializer, out, seen) })
    reach(fn.body, out, seen)
  }

  const violations: string[] = []
  body.statements.forEach((statement, index) => {
    const used = new Set<string>()
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        const init = decl.initializer
        if (!init || ts.isArrowFunction(init) || ts.isFunctionExpression(init)) continue
        reach(init, used, new Set())
      }
    } else if (!ts.isFunctionDeclaration(statement) && !ts.isReturnStatement(statement)) {
      reach(statement, used, new Set())
    } else if (ts.isReturnStatement(statement)) {
      reach(statement, used, new Set())
    }
    for (const name of used) {
      const at = declaredAt.get(name)!
      if (at > index) {
        const line = sf.getLineAndCharacterOfPosition(statement.getStart()).line + 1
        violations.push(`line ${line} reaches \`${name}\` before its declaration`)
      }
    }
  })
  return violations
}

test("render reaches no local const of AgentChatContainer before it is declared", () => {
  assert.deepEqual(renderOrderViolations(readFileSync(FILE, "utf8"), "AgentChatContainer"), [])
})

test("the check sees the 1.1.81.1 crash: a default parameter read before its declaration", () => {
  const crash = `
    export function C() {
      const read = (s = 1, running = later().on) => [s, running]
      const count = read().length
      const later = () => ({ on: true })
      return count
    }`
  assert.deepEqual(renderOrderViolations(crash, "C"), ["line 4 reaches `later` before its declaration"])
  const callbackOnly = `
    export function C() {
      const read = (running = later().on) => running
      const onClick = () => read()
      const later = () => ({ on: true })
      return onClick
    }`
  assert.deepEqual(renderOrderViolations(callbackOnly, "C"), [])
})
