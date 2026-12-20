import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { buildCodevalancheKeyboardContext, EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT, EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  setCodevalancheKeyboardBinding, matchCodevalancheKeyboardCommand } from '../../lib/ui/keyboard-keymap.ts'
import { listCodevalancheKeyboardShortcuts } from '../../lib/ui/keyboard-shortcuts.ts'
import { classifyCodevalancheKeyboardTarget, isCodevalancheTextEditingKeypress, isCodevalancheTerminalKeypress } from '../../lib/ui/keyboard-desktop-menu.ts'
import { publishCodevalancheKeyboardSurfaceContext, readCodevalancheKeyboardSurfaceContext } from '../../lib/ui/keyboard-surface-context.ts'
import { resolveCodevalancheDesktopComposerShortcut, shouldStopCodevalancheComposerOnEscape } from '../../app/studio/_components/codevalancheDesktopComposerShortcuts.ts'

function realFunction(file: string, name: string, ports: Record<string, unknown>) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found: ts.FunctionDeclaration | undefined
  const visit = (node: ts.Node) => { if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node; else node.forEachChild(visit) }
  visit(source); assert.ok(found)
  const js = ts.transpileModule(found.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const context = vm.createContext(ports); vm.runInContext(js, context)
  return vm.runInContext(name, context) as (event: any) => void
}
const i = { key: 'i', ctrlKey: true }
for (const name of ['composerFocus', 'terminalFocus', 'sidePanelOpen', 'paletteOpen'] as const) {
  test(`H-K1: positive and negated ${name} resolve from this keydown context`, () => {
    for (const negative of [false, true]) for (const active of [false, true]) {
      const keymap = setCodevalancheKeyboardBinding(EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP, 'focus-composer', {
        chord: { key: 'I', modifiers: ['mod'] }, condition: { context: name, negated: negative },
      })
      const actual = (resolveCodevalancheDesktopComposerShortcut as any)(i, keymap, 'other', { ...EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT, [name]: active })
      assert.equal(actual, active !== negative ? 'focus_composer' : null)
    }
  })
}

function composerListener(modal: boolean, inside = false, context = EMPTY_CODEVALANCHE_KEYBOARD_CONTEXT) {
  let focused = 0
  const textarea: any = { value: 'draft', focus() { focused++ }, setSelectionRange() {} }
  const dialog = { contains: (target: any) => inside && target === textarea }
  const document: any = { body: {}, querySelector: () => modal ? dialog : null, activeElement: { closest: () => modal ? dialog : null } }
  const listener = realFunction('app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts', 'handleComposerShortcut', {
    document, HTMLButtonElement: class {}, composerFormRef: { current: null }, pendingStopRef: { current: {} },
    input: { chatInputRef: { current: textarea } }, composerKeymap: EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
    shouldStopCodevalancheComposerOnEscape, resolveCodevalancheDesktopComposerShortcut,
    readCodevalancheKeyboardSurfaceContext: () => context,
    focusCodevalancheAgentComposer: () => textarea.focus(),
  })
  return { press: (prevented = false) => listener({ ...i, target: document.body, defaultPrevented: prevented, preventDefault() {} }), focused: () => focused }
}
test('H-K4: About keeps ownership; a global focus chord cannot select its background composer', () => {
  const f = composerListener(true); f.press(); assert.equal(f.focused(), 0)
})
test('H-K4 controls: no modal and composer in its own modal remain focusable', () => {
  for (const [modal, inside] of [[false, false], [true, true]]) {
    const f = composerListener(modal, inside); f.press(); assert.equal(f.focused(), 1)
  }
})
test('H-K3/H-K4: already-consumed chord never moves composer focus', () => {
  const f = composerListener(false); f.press(true); assert.equal(f.focused(), 0)
})
test('H-K3: the actual Shell consumer leaves an already-claimed event alone', () => {
  let palettes = 0
  const listener = realFunction('app/studio/_components/useCodevalancheStudioKeyboard.ts', 'handleKey', {
    matchCodevalancheKeyboardCommand, listCodevalancheKeyboardShortcuts, classifyCodevalancheKeyboardTarget,
    isCodevalancheTextEditingKeypress, isCodevalancheTerminalKeypress,
    latest: { current: { keymap: EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP, sidePanelOpen: false, paletteOpen: false, onCommand: () => {palettes++; return true} } },
    resolveCodevalancheKeyboardPlatform: () => 'other', buildCodevalancheKeyboardContext, navigator: null,
    document: { activeElement: null }, panes: { anyOpen: false }, isCommandPaletteOpen: false,
    resolveCodevalancheStudioPaneShortcut: () => null, setIsCommandPaletteOpen: () => palettes++,
    isCodevalancheKeyboardCommandAvailable: (event: any) => !event.defaultPrevented,
  })
  listener({ key: 'k', ctrlKey: true, defaultPrevented: true, preventDefault() {} })
  assert.equal(palettes, 0)
  listener({ key: 'k', ctrlKey: true, defaultPrevented: false, preventDefault() {} })
  assert.equal(palettes, 1)
})

test('H-K1: Shell flags update independently of live DOM focus and obsolete cleanup cannot revoke newer state', () => {
  const doc: any = { activeElement: { closest: () => null } }
  const old = publishCodevalancheKeyboardSurfaceContext(doc, { sidePanelOpen: true, paletteOpen: false })
  assert.equal(readCodevalancheKeyboardSurfaceContext(doc).sidePanelOpen, true)
  const current = publishCodevalancheKeyboardSurfaceContext(doc, { sidePanelOpen: false, paletteOpen: true })
  old()
  doc.activeElement = { closest: (selector: string) => selector.includes('="composer"') ? {} : null }
  assert.deepEqual(readCodevalancheKeyboardSurfaceContext(doc), { composerFocus: true, terminalFocus: false, sidePanelOpen: false, paletteOpen: true })
  current(); assert.equal(readCodevalancheKeyboardSurfaceContext(doc).paletteOpen, false)
})
