import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { staticStudioModules } from '../_helpers/staticStudioModules.mjs'

const matching = (modules, pattern) => [...modules.keys()].filter(file => pattern.test(file))

test('the small windows load their page without the Studio chrome', async () => {
  const windows = '(windows)/studio'
  const modules = await staticStudioModules(['(windows)/layout.tsx',
    ...['computer-use-bar', 'computer-use-pip', 'quick-ask'].map(name => `${windows}/${name}/page.tsx`)])
  assert.deepEqual(matching(modules, /StudioLayoutChrome|GlobalSidebar|_components\/onboarding\/|QuitGate/), [])
  // What ran beside the page in these windows still does.
  assert.equal(matching(modules, /CodevalancheErrorReportsBoot|CodevalancheDurableRendererPreferencesMirror/).length, 2)
})

test('the layout of the small windows shares no component with the Studio layout', async () => {
  // Next looks a layout's client components up by address. One the two layouts share
  // reaches the windows with every script of the Studio layout.
  const imports = async file => [...(await readFile(new URL(`../../desktop/studio-static/app/${file}`, import.meta.url), 'utf8'))
    .matchAll(/^import (?!type ).* from '([^']+)'/gmu)].map(match => match[1].split('/').at(-1))
  const windows = await imports('(windows)/layout.tsx')
  assert.ok(windows.length)
  const studioLayout = await imports('studio/layout.tsx')
  assert.deepEqual(windows.filter(name => studioLayout.includes(name)), [])
})
