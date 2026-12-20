import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts"

export type Element = { type: unknown; props: Record<string, any> }
const inlineLeaves = new WeakSet<Function>()
export const jsx = (type: unknown, props: Record<string, any>): Element =>
  typeof type === "function" && inlineLeaves.has(type) ? type(props ?? {}) : { type, props: props ?? {} }
export function nodes(tree: any): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  if (!tree || typeof tree !== "object" || !("props" in tree)) return []
  // A shared settings row carries content under its control in `after`.
  return [tree, ...nodes(tree.props.children), ...nodes(tree.props.after)]
}
export function find(tree: unknown, predicate: (node: Element) => boolean): Element {
  const found = nodes(tree).find(predicate)
  assert.ok(found, "production component did not render the requested control")
  return found
}
export function deferred<T = any>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
export async function settle() {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

// Deterministic hook lifecycle: real production function/closures/JSX; external
// ports and the React scheduler are synthetic. This is fixture, not browser proof.
export class HookFixture {
  private slots: any[] = []
  private cursor = 0
  private effects: (() => void)[] = []
  private dirty = false
  private component!: (props: any) => any
  private props: any
  tree: any
  readonly hooks = {
    useState: (initial: any) => {
      const i = this.cursor++
      if (!(i in this.slots)) this.slots[i] = typeof initial === "function" ? initial() : initial
      return [this.slots[i], (next: any) => {
        const value = typeof next === "function" ? next(this.slots[i]) : next
        if (!Object.is(this.slots[i], value)) { this.slots[i] = value; this.dirty = true }
      }]
    },
    useRef: (initial: any) => {
      const i = this.cursor++
      if (!(i in this.slots)) this.slots[i] = { current: initial }
      return this.slots[i]
    },
    useId: () => this.hooks.useRef("fixture-id").current,
    useMemo: (build: () => any, deps: readonly unknown[]) => {
      const i = this.cursor++
      const old = this.slots[i]
      if (!old || !same(old.deps, deps)) this.slots[i] = { deps, value: build() }
      return this.slots[i].value
    },
    useCallback: (fn: any, deps: readonly unknown[]) => this.hooks.useMemo(() => fn, deps),
    useEffect: (effect: () => any, deps?: readonly unknown[]) => {
      const i = this.cursor++
      const old = this.slots[i]
      if (!old || !same(old.deps, deps)) {
        this.slots[i] = { deps, cleanup: old?.cleanup }
        this.effects.push(() => {
          old?.cleanup?.()
          this.slots[i].cleanup = effect()
        })
      }
    },
  }
  load(file: string, names: string[], bindings: Record<string, any>) {
    const sourcePath = path.join(import.meta.dirname, "../..", file)
    const source = readFileSync(sourcePath, "utf8")
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const declarations = names.map(name => {
      const declaration = ast.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === name)
        ?? ast.statements.find(s => ts.isVariableStatement(s) && s.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === name))
      assert.ok(declaration, `missing production declaration ${name}`)
      return declaration.getText(ast)
    }).join("\n")
    const compiled = ts.transpileModule(declarations, { fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
    // P07: settings code builds its addresses from the generated route catalog.
    const scope = { codevalancheRoutePath, ...this.hooks, ...bindings }
    const exports = {}
    this.component = new Function(...Object.keys(scope), "require", "exports",
      compiled + "\nreturn " + names[0])(...Object.values(scope), (name: string) => {
        assert.equal(name, "react/jsx-runtime")
        return { jsx, jsxs: jsx, Fragment: "Fragment" }
      }, exports)
    return this
  }
  render(props: any = this.props) {
    this.props = props
    for (let count = 0; count < 30; count++) {
      this.dirty = false
      this.cursor = 0
      this.tree = this.component({ ...props })
      const effects = this.effects.splice(0)
      effects.forEach(run => run())
      if (!this.dirty) return this.tree
    }
    throw new Error("hook fixture did not settle")
  }
  /** Execute an extracted pure declaration; components use render(). */
  call(...args: any[]) {
    return (this.component as (...values: any[]) => any)(...args)
  }
  /** Inline an extracted stateless leaf, including the JSX semantics it owns. */
  leaf() {
    const render = (props: any) => this.call(props)
    inlineLeaves.add(render)
    return render
  }
  unmount() {
    for (const slot of this.slots) slot?.cleanup?.()
    this.effects = []
  }
}
function same(left?: readonly unknown[], right?: readonly unknown[]) {
  return left !== undefined && right !== undefined && left.length === right.length && left.every((v, i) => Object.is(v, right[i]))
}
