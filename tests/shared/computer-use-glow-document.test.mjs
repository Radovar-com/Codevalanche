import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { parseStaticStudioScripts, writeVerifiedStaticStudioManifest } from '../../scripts/astra129/build-static-studio.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const glow = () => import('../../scripts/astra129/computer-use-glow-document.mjs')

test('the Computer Use light is a page of its own that loads no Studio script or stylesheet', async () => {
  const { computerUseGlowDocument } = await glow()
  const html = await computerUseGlowDocument(root)
  assert.deepEqual(parseStaticStudioScripts(html).external, [])
  assert.doesNotMatch(html, /<link\b|@import|url\(/u)
  assert.ok(html.length < 4096, `${html.length} characters`)
  assert.equal(existsSync(path.join(root, 'desktop/studio-static/app/studio/computer-use-glow')), false,
    'a Next page on this route would load the Studio layouts again')
})

test('every build that writes the manifest gets the page, the playlist one included', async t => {
  const output = await mkdtemp(path.join(tmpdir(), 'glow-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  await assert.rejects(writeVerifiedStaticStudioManifest(output), /missing studio\.html/u)
  assert.ok(existsSync(path.join(output, 'studio/computer-use-glow.html')))
})

test('the light keeps the markup of ComputerUseScreenGlow and the rules and colours of the stylesheets', async () => {
  const { computerUseGlowDocument } = await glow()
  const html = await computerUseGlowDocument(root)
  const component = await readFile(path.join(root, 'components/ui/computer-use-presence.tsx'), 'utf8')
  const markup = component.slice(component.indexOf('function ComputerUseScreenGlow'), component.indexOf('function ComputerUseStopBar'))
  assert.match(markup, /<div aria-hidden="true" data-testid="computer-use-screen-glow" className=\{cn\("cv-cu-presence-glow", className\)\}>\s*<div className="cv-cu-presence-glow-edge" \/>\s*<\/div>/u)
  assert.match(html, /<div aria-hidden="true" data-testid="computer-use-screen-glow" class="cv-cu-presence-glow"><div class="cv-cu-presence-glow-edge"><\/div><\/div>/u)
  const tokens = await readFile(path.join(root, 'app/design-tokens.css'), 'utf8')
  for (const name of ['--cv-color-cu-glow', '--cv-color-cu-glow-soft']) {
    const value = tokens.match(new RegExp(`${name}: ([^;]+);`, 'u'))[1]
    assert.ok(html.includes(`${name}:${value}`), name)
  }
  assert.match(html, /@keyframes cv-cu-presence-breathe/u)
  assert.doesNotMatch(html, /cv-cu-presence-bar/u)
})

test('the light follows the saved text size and reduced motion, also when they change', async () => {
  const { computerUseGlowDocument } = await glow()
  const document = await computerUseGlowDocument(root)
  const script = document.slice(document.indexOf('<script>') + '<script>'.length, document.lastIndexOf('</script>'))
  let saved = { textScalePercent: 120, reduceMotion: true }
  const attributes = {}, style = {}, listeners = {}
  runInNewContext(script, {
    localStorage: { getItem: key => key === 'codevalanche-appearance-v1' ? JSON.stringify(saved) : null },
    document: { documentElement: { style, setAttribute: (name, value) => { attributes[name] = value } } },
    addEventListener: (name, listener) => { listeners[name] = listener },
  })
  assert.deepEqual([style.zoom, attributes['data-reduce-motion']], [1.2, 'true'])
  saved = { textScalePercent: 900 }
  listeners.storage()
  assert.deepEqual([style.zoom, attributes['data-reduce-motion']], [2, 'false'])
})

test('a rule or a token the light needs cannot go missing silently', async () => {
  const { computerUseGlowStyles } = await glow()
  const rule = '.cv-cu-presence-glow { color: var(--a); animation: breathe 1s }'
  const frames = '@keyframes breathe { to { opacity: 1 } }'
  assert.match(computerUseGlowStyles([rule + frames, ':root { --a: var(--b); --b: red }']), /--a:var\(--b\);--b:red/u)
  assert.throws(() => computerUseGlowStyles([rule + frames, '']), /unknown token: --a/u)
  assert.throws(() => computerUseGlowStyles([rule, ':root { --a: red }']), /lost its styles/u)
  assert.throws(() => computerUseGlowStyles([`${rule}${frames}@media (forced-colors: active) { ${rule} }`, ':root { --a: red }']), /would lose: @media/u)
  assert.throws(() => computerUseGlowStyles([rule + frames, ':root { --a: red } .dark { --a: blue }']), /several values: --a/u)
})
