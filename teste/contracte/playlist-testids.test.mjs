import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const guard = fileURLToPath(new URL('../verifica-testid.mjs', import.meta.url))

function invoke(...args) {
  const result = spawnSync(process.execPath, [guard, ...args], { encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.stderr, '')
  return result
}

function fixture(t) {
  const parent = tmpdir()
  const root = mkdtempSync(join(parent, 'creator-testid-'))
  t.after(() => {
    assert.equal(dirname(root), parent)
    rmSync(root, { recursive: true, force: true })
  })
  const write = (path, source) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source, 'utf8')
  }
  write('teste/PLAYLIST.md', '| T001 | P1 | Probează butonul | Este vizibil |\n')
  const run = () => {
    const result = invoke('--root', root, '--json')
    return { status: result.status, ...JSON.parse(result.stdout) }
  }
  return { write, run }
}

test('a registry value or a prose mention cannot satisfy a selector without a renderer emission', t => {
  const { write, run } = fixture(t)
  write('components/ui/test-ids.ts', 'export const PLAYLIST_TEST_IDS = { save: "save-button" } as const')
  write('teste/specs/T001.spec.ts', 'import { PLAYLIST_TEST_IDS as ids } from "../../components/ui/test-ids"\npage.getByTestId(ids.save)\n')
  write('app/page.tsx', '// <button data-testid="save-button" />\nconst docs = "save-button"; export const Page = () => <button />')
  const red = run()
  assert.equal(red.status, 1)
  assert.deepEqual(red.issues.map(({ kind, id, file, line }) => [kind, id, file, line]), [
    ['missing', 'save-button', 'teste/specs/T001.spec.ts', 2],
  ])
  write('app/page.tsx', 'import { PLAYLIST_TEST_IDS as ids } from "@/components/ui/test-ids"; export const Page = () => <button data-testid={ids.save} />')
  assert.equal(run().status, 0)
})

test('follows selected helpers, attribute selectors and the component that forwards testId', t => {
  const { write, run } = fixture(t)
  write('components/ui/prompt.tsx', [
    'export function Prompt(props: {testId: string}) {',
    '  return <div data-testid={props.testId + "-confirm"}/>;',
    '}',
    'export function Ignored(props: {testId: string, telemetry: object}) { return <div/> }',
  ].join('\n'))
  write('app/page.tsx', 'import {Prompt, Ignored} from "@/components/ui/prompt"; export const Page = () => <><Prompt testId="restart"/><Ignored testId="fake" telemetry={{"data-testid":"fake"}}/><button {...{"data-testid":"spread-id"}}/></>')
  write('teste/specs/T001.spec.ts', 'import "./helpers/select.ts"; // page.getByTestId("comment")')
  write('teste/specs/T002.spec.ts', 'page.getByTestId("unselected")')
  write('teste/specs/helpers/select.ts', [
    'const selector = `[data-testid="restart-confirm"]`',
    'page.locator(selector)',
    'page.getByTestId("fake")',
    'page.getByTestId("spread-id")',
  ].join('\n'))
  const report = run()
  assert.equal(report.status, 1)
  assert.deepEqual(report.issues.map(({ id, file, line }) => [id, file, line]), [
    ['fake', 'teste/specs/helpers/select.ts', 3],
  ])
})

test('accepts a matching dynamic family but rejects a missing family and an impossible finite suffix', t => {
  const { write, run } = fixture(t)
  write('app/page.tsx', [
    'function buttonId(kind: "files" | "chat") { return `pane-${kind}` }',
    'export function Page({ kind, path }: {kind: "files" | "chat", path: string}) {',
    '  return <><button data-testid={buttonId(kind)}/><i data-testid={`file-${encodeURIComponent(path)}`}/></>',
    '}',
  ].join('\n'))
  write('teste/specs/T001.spec.ts', [
    'const marker = (path: string) => `file-${encodeURIComponent(path)}`',
    'page.getByTestId(marker(path))',
    'page.getByTestId(`missing-${path}`)',
    'page.getByTestId("pane-nosuch")',
    'page.getByTestId("pane-files")',
    'page.getByTestId(selectUnknownId())',
  ].join('\n'))
  const report = run()
  assert.equal(report.status, 1)
  assert.deepEqual(report.issues.map(({ kind, line }) => [kind, line]), [['missing', 3], ['missing', 4], ['unresolved', 6]])
})

test('Rapid checks the selectors used by the repository Playlist', () => {
  const result = invoke()
  assert.equal(result.status, 0, result.stdout)
})
