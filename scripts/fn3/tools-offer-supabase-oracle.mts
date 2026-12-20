// L4b: the incumbent's Codex tool offer with the Supabase tools available
// (lib/desktop/codexCliDynamicToolOffer.ts: the profile's folder bindings
// present and the runner registered), for every browser host a native run can
// resolve, disclosed or not; and the same offer with no runner registered.
// The preview family is left out on purpose: its incumbent list has grown
// (ios_preview, android_device) past the native catalog, which is the preview
// lot's to port, not this one's.
// Writes tests/fixtures/fn3-agent-runtime/tools/offer-supabase-node.json.
// Usage: node --experimental-test-module-mocks scripts/fn3/tools-offer-supabase-oracle.mts
import { mock } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

let supabaseAvailable = true
mock.module(pathToFileURL(path.resolve('lib/desktop/supabase/codevalancheSupabaseService.ts')).href, {
  exports: { supabaseToolsAvailable: () => supabaseAvailable },
})
const offer = await import('../../lib/desktop/codexCliDynamicToolOffer.ts')
const disclosure = await import('../../lib/desktop/codevalancheDesktopProgressiveToolDisclosure.ts')
const browserTools = await import('../../lib/desktop/codevalancheDesktopBrowserTools.ts')
const catalog = await import('../../lib/desktop/supabase/codevalancheSupabaseToolCatalog.ts')

catalog.registerCodevalancheSupabaseToolRunner(async () => ({ content: [] }))
const cases: unknown[] = []
for (const browser of [null, false, true]) {
  const input = { computerUse: false, browserHost: browser === null ? null : { screenshotSupported: browser } }
  const off = [
    ...catalog.SUPABASE_TOOLS.map(tool => ({ type: 'function' as const, ...tool, deferLoading: false })),
    ...(browser === null ? [] : browserTools.listCodevalancheBrowserDynamicTools(browser)),
  ]
  cases.push({ progressive: false, browser, tools: disclosure.discloseCodevalancheDynamicToolsProgressively(off, false) })
  cases.push({ progressive: true, browser, tools: offer.listCodexCliOfferedDynamicTools(input) })
}
// The guide the disclosure names Supabase's change tool in does not know it.
const guide = disclosure.projectCodevalancheToolGuideCodexResult(disclosure.readCodevalancheToolGuide({ name: 'supabase_change' }))
catalog.registerCodevalancheSupabaseToolRunner(undefined)
const unregistered = offer.listCodexCliOfferedDynamicTools({ computerUse: false })
supabaseAvailable = false
fs.writeFileSync(
  new URL('../../tests/fixtures/fn3-agent-runtime/tools/offer-supabase-node.json', import.meta.url),
  JSON.stringify({ cases, guide, unregistered }, null, 1) + '\n',
)
