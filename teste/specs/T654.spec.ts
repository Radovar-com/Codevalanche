import { test, expect } from '../fixtures/installed'
import { patchBlock, readSettings, writeChange } from './areas/z-setari'

test('T654 @P2 @f:setari.browser @f:setari.document — Excepții de site: doar http/https se păstrează, adresa devine origine curată', async ({ app }) => {
  await writeChange(app, patchBlock('browser', { siteOverrides: [
    { origin: 'javascript:alert(1)', openWebsites: 'allow', downloads: 'allow' },
    { origin: 'ftp://exemplu.ro', openWebsites: 'allow', downloads: 'allow' },
    { origin: 'https://Exemplu.RO/cale?x=1#y', openWebsites: 'block', downloads: 'inherit' },
    { origin: 'http://test.local:8080/a', openWebsites: 'maybe', downloads: 'allow' },
    { origin: 'https://' + 'a'.repeat(2100) + '.ro', openWebsites: 'allow', downloads: 'allow' },
    'nu-e-obiect',
  ], openWebsites: 'whenever' }))
  const check = async () => {
    const browser = (await readSettings(app)).settings.browser
    const origins = (browser.siteOverrides ?? []).map((o: any) => o.origin).sort()
    expect(origins).toEqual(['http://test.local:8080', 'https://exemplu.ro'])
    expect(browser.siteOverrides.find((o: any) => o.origin === 'http://test.local:8080').openWebsites).toBe('inherit')
    expect(browser.openWebsites).toBe('ask')
  }
  await check()
  await app.restart()
  await check()
})
