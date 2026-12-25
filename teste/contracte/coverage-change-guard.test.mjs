import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
// A skipped case written as data for the check, not a skipped test here: split so the
// repository's skipped-test count (scripts/disciplina/protectii-oprite.json) stays exact.
const SKIP = 'test' + '.skip('

const guard = fileURLToPath(new URL('../garda-acoperire.mjs', import.meta.url))
const screen = 'app/studio/page.tsx'
const spec = 'teste/specs/T001.spec.ts'
const active = [
  "test('T001 @P1 — Acasă este utilizabilă în mai puțin de 5 secunde', async () => {",
  '  await journey(info, app)',
  '  expect(nativeMs).toBeLessThan(5000)',
  '})',
].join('\n') + '\n'

function fixture(t, seed = {}) {
  const parent = resolve(tmpdir())
  const root = mkdtempSync(join(parent, 'coverage-guard-'))
  t.after(() => {
    assert.equal(dirname(resolve(root)), parent)
    rmSync(root, { recursive: true, force: true })
  })
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Coverage contract', '-c', 'user.email=contract@example.invalid',
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=' + join(root, 'no-hooks'), ...args,
  ], { cwd: root, encoding: 'utf8' }).trim()
  git('init', '--quiet')
  const commit = (changes, message = 'Schimbare testată') => {
    for (const [path, content] of Object.entries(changes)) {
      const file = join(root, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
    }
    git('add', '--all')
    git('commit', '--quiet', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  const base = commit({
    [screen]: 'export default function Studio() { return 1 }\n',
    'teste/PLAYLIST.md': '| T001 | P1 | Studio |\n',
    ...seed,
  }, 'Bază')
  const run = (head, from = base) => spawnSync(process.execPath, [guard, from, head], { cwd: root, encoding: 'utf8' })
  return { base, commit, run }
}
const product = { [screen]: 'export default function Studio() { return 2 }\n' }
const status = (result, expected) => {
  assert.equal(result.status, expected, result.stdout + '\n' + result.stderr)
  if (expected === 1) assert.match(result.stdout, /acoperire/i)
}
test('rejects a changed screen without a changed test', t => {
  const { commit, run } = fixture(t, { [spec]: active })
  const result = run(commit(product))
  status(result, 1)
  assert.match(result.stdout, /\/studio\b/)
})
test('rejects a test mapped to a different area', t => {
  const { commit, run } = fixture(t, { [spec]: active })
  const settings = [
    "test('closed desktop Settings stays unloaded until requested and retains its mounted state after closing', async () => {",
    '  await openCodevalancheChromiumBundle(page)',
    '  assert.equal(await page.getByTestId("setting").inputValue(), "preserved")',
    '})',
  ].join('\n')
  status(run(commit({
    ...product,
    'tests/settings/codevalanche-studio-settings-lazy-mount.test.mts': settings,
  })), 1)
})
test('rejects a commented change, skipped case and unrelated case in the same test file', t => {
  const { base, commit, run } = fixture(t, { [spec]: active })
  const comment = commit({ ...product, [spec]: active.replace('  expect', '  // expect') })
  status(run(comment), 1)
  const commentOnly = fixture(t, { [spec]: active })
  status(commentOnly.run(commentOnly.commit({ ...product, [spec]: active.replace('  expect', '  // Note\n  expect') })), 1)
  const skipped = commit({ [screen]: product[screen].replace('2', '3'), [spec]: active.replace('test(', SKIP) })
  status(run(skipped, comment), 1)
  status(run(commit({ [spec]: active + "\ntest('other', () => {\n  assert.equal(1, 1)\n})\n" }), base), 1)
})
test('accepts a new or modified active case mapped to the screen', t => {
  const first = fixture(t)
  status(first.run(first.commit({ ...product, [spec]: active })), 0)
  const second = fixture(t, { [spec]: active })
  status(second.run(second.commit({ ...product, [spec]: active.replace('journey(info, app)', 'journey(info, app, scenario)') })), 0)
})
test('requires a reason in an explicit trailer on the commit that needs the exception', t => {
  const valid = fixture(t)
  const result = valid.run(valid.commit(product, 'Studio\n\nQA-Coverage-Exception: Fluxul vechi a fost eliminat.'))
  status(result, 0)
  assert.match(result.stdout, /Fluxul vechi a fost eliminat/)
  const empty = fixture(t)
  status(empty.run(empty.commit(product, 'Studio\n\nQA-Coverage-Exception:')), 1)
  const placeholder = fixture(t)
  status(placeholder.run(placeholder.commit(product, 'Studio\n\nQA-Coverage-Exception: <motiv>')), 1)
  const later = fixture(t)
  later.commit(product)
  status(later.run(later.commit({ [spec]: active }, 'Test ulterior\n\nQA-Coverage-Exception: Acoperire ulterioară.')), 1)
})

test('uses the exact Settings section mapped by the inventory', t => {
  const model = 'app/studio/_components/codevalancheDesktopSettingsPanelModel.ts'
  const before = 'const CODEVALANCHE_DESKTOP_SETTINGS_SECTIONS = [\n  "general",\n] as const\n'
  const after = before.replace('] as const', '  "archive",\n] as const')
  const archive = [
    "test('permanent archive deletion sends a project scope and preserves failed refs including transport refusal', async () => {",
    '  const result = await deleteCodevalancheAppArchiveEntries(',
    '  assert.deepEqual(result, { deleted: [refs[0]], failed: [refs[1]] })',
    '})',
  ].join('\n') + '\n'
  const { commit, run } = fixture(t, { [model]: before })
  status(run(commit({
    [model]: after,
    'tests/settings/codevalanche-app-archive.test.mts': archive,
  })), 0)
})

test('credits a route contract only for a route present on both sides of the bridge', t => {
  const native = 'desktop/domains/api/src/routes.rs'
  const rust = 'route!("agent/runs", "runs", "POST");\n'
  const { commit, run } = fixture(t, {
    [native]: rust,
    'app/studio/api-client.ts': "fetch('/api/codevalanche-desktop/agent/runs')\n",
  })
  status(run(commit({
    [native]: rust.replace('"runs"', '"updated"'),
    'teste/contracte/routes.test.mjs': [
      "test('pornirea reconstruiește DTO-ul închis către ruta nativă', () => {",
      '  const result = resolveBrowserOperation(start(), policy)',
      '  assert.deepEqual(result.body, { ok: true })',
      '})',
    ].join('\n') + '\n',
  })), 0)
})

test('credits an executable Rust test for a changed Missions tool', t => {
  const tools = 'desktop/native/rust/codevalanche-missions/src/tools.rs'
  const before = 'pub const NAMES: [&str; 1] = ["missions_start_agents"];\nfn limit() -> usize { 2 }\n'
  const { commit, run } = fixture(t, { [tools]: before })
  status(run(commit({
    [tools]: before.replace('{ 2 }', '{ 3 }'),
    'desktop/native/rust/codevalanche-missions/src/engine_tests.rs': [
      '#[test]',
      'fn start_agents_starts_every_agent_and_is_idempotent_per_call() {',
      '    let answer = tools::call(&missions, WS, "c2", "missions_start_agents");',
      '    assert_eq!(again["agents"], answer["agents"]);',
      '}',
    ].join('\n') + '\n',
  })), 0)
})

test('attributes a colocated screen component to the nearest inventoried page', t => {
  const component = 'app/studio/_components/Shell.tsx'
  const { commit, run } = fixture(t, { [component]: 'export const Shell = () => 1\n' })
  const result = run(commit({ [component]: 'export const Shell = () => 2\n' }))
  status(result, 1)
  assert.match(result.stdout, /screens \/ \/studio/)
})
