import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import test from 'node:test'
import ts from 'typescript'
import { installCodevalancheActivityOverlayEscape } from '../../app/studio/_components/codevalancheStudioActivityOverlayDismiss.ts'

const nativeRequire = createRequire(import.meta.url)
async function fixture(draft = 'Edited') {
  const file = 'app/studio/_components/CodevalancheStudioActivityContextSections.tsx'
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'ContextEditableRow')!
  const authority = fs.existsSync('app/studio/_components/codevalancheStudioActivityEditAuthority.ts')
    ? await import('../../app/studio/_components/codevalancheStudioActivityEditAuthority.ts') : {}
  const saved: string[] = [], effects: Array<() => any> = []
  const context = vm.createContext({ ...authority, require: nativeRequire, exports: {},
    useState: () => [draft, (next: string) => { draft = next }], useEffect: (effect: () => any) => effects.push(effect),
    useRef: (value: any) => ({ current: value }), Button: 'button', Input: 'input', Check: 'check', Trash2: 'delete', CodevalancheStudioActivityRow: 'activity-row',
    studioT: (key: string) => key })
  vm.runInContext(ts.transpileModule(fn.getText(source), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText, context)
  const tree = vm.runInContext('ContextEditableRow', context)({ label: 'Original', done: false, available: true,
    disabled: false, onLabel: (label: string) => saved.push(label), onDone() {}, onDelete() {} })
  function find(node: any): any {
    if (!node || typeof node !== 'object') return undefined
    if (node?.props?.onBlur) return node.props
    // The row became the shared Activity row (23 Nov 2026): the field rides in its `label` slot.
    for (const child of [node?.props?.children, node?.props?.label].flat()) { const result = find(child); if (result) return result }
  }
  const field = find(tree); assert.ok(field)
  let focused = true
  const element = { blur() { if (focused) { focused = false; field.onBlur() } } }
  field.onFocus?.({ currentTarget: element })
  let captured!: (event: any) => void, closed = 0, restored = 0
  installCodevalancheActivityOverlayEscape({ window: { addEventListener: (_name: any, handler: any) => { captured = handler }, removeEventListener() {} } as any,
    document: { querySelector: () => null, activeElement: element }, panel: () => ({ contains: (node: any) => node === element }),
    onClose: () => { closed++ }, restoreFocus: () => { restored++; element.blur() } })
  return { saved, read: () => ({ draft, closed, restored }),
    escape: () => { captured({ key: 'Escape', preventDefault() {} }); field.onKeyDown({ key: 'Escape', currentTarget: element }) },
    enter: () => field.onKeyDown({ key: 'Enter', currentTarget: element }), blur: () => element.blur() }
}

test('H-K6: capture Escape cancels the real edited row before focus-return blur can save', async () => {
  const f = await fixture(); f.escape()
  assert.deepEqual(f.saved, [])
  assert.deepEqual(f.read(), { draft: 'Original', closed: 1, restored: 1 })
})
test('H-K6 controls: Enter and ordinary external blur retain exactly one intentional save', async () => {
  const enter = await fixture(); enter.enter(); assert.deepEqual(enter.saved, ['Edited'])
  const blur = await fixture(); blur.blur(); assert.deepEqual(blur.saved, ['Edited'])
})
test('H-K6 control: unchanged Escape closes and restores without mutation', async () => {
  const f = await fixture('Original'); f.escape(); assert.deepEqual(f.saved, [])
  assert.equal(f.read().closed, 1); assert.equal(f.read().restored, 1)
})
