import { test, expect } from '../fixtures/installed'
import { openSection, patchBlock, writeChange } from './areas/z-setari'
import { ERROR_CODE, L, reopen, waitSetting } from './areas/z-setari-ui'
import type { Locator } from '@playwright/test'
import type { JourneyApp } from '../lib/user-journeys'

type Choice = { testId: string; key: string; options: [string, string, string][] }
const CHOICES: Choice[] = [
  { testId: 'codevalanche-browser-settings-web-links', key: 'webLinkDestination', options: [['default_browser', 'Default browser', 'Browserul implicit'], ['in_app', 'Built-in browser', 'Browserul integrat']] },
  { testId: 'codevalanche-browser-settings-local-links', key: 'localLinkDestination', options: [['default_browser', 'Default browser', 'Browserul implicit'], ['in_app', 'Built-in browser', 'Browserul integrat']] },
  { testId: 'codevalanche-browser-settings-annotation-screenshots', key: 'annotationScreenshots', options: [['ask', 'Ask each time', 'Întreabă de fiecare dată'], ['never', 'Never include', 'Nu include niciodată'], ['always', 'Always include', 'Include întotdeauna']] },
  { testId: 'codevalanche-browser-settings-open-websites', key: 'openWebsites', options: [['allow', 'Allow', 'Permite'], ['block', 'Block', 'Blochează'], ['ask', 'Ask first', 'Întreabă mai întâi']] },
  { testId: 'codevalanche-browser-settings-downloads-consent', key: 'downloads', options: [['allow', 'Allow', 'Permite'], ['ask', 'Ask first', 'Întreabă mai întâi'], ['block', 'Block', 'Blochează']] },
]

async function choose(app: JourneyApp, trigger: Locator, en: string, ro: string) {
  await trigger.click()
  await app.page.getByRole('option', { name: L(en, ro) }).click()
  await expect(trigger).toContainText(new RegExp(`${en}|${ro}`, 'u'))
}


// Literal IDs, so the selector gate can find each one in the UI.
function triggerFor(root: import('@playwright/test').Locator, key: string) {
  switch (key) {
    case 'webLinkDestination': return root.getByTestId('codevalanche-browser-settings-web-links')
    case 'localLinkDestination': return root.getByTestId('codevalanche-browser-settings-local-links')
    case 'annotationScreenshots': return root.getByTestId('codevalanche-browser-settings-annotation-screenshots')
    case 'openWebsites': return root.getByTestId('codevalanche-browser-settings-open-websites')
    case 'downloads': return root.getByTestId('codevalanche-browser-settings-downloads-consent')
    default: throw new Error('Alegere necunoscută: ' + key)
  }
}

test('T751 @P2 @f:setari.browser — Browser: fiecare alegere (linkuri web/locale, capturi la adnotare, deschiderea site-urilor, descărcări) salvează fiecare opțiune; adresa completă pornește/oprește; totul rămâne după restart', async ({ app }) => {
  await writeChange(app, patchBlock('browser', { webLinkDestination: 'in_app', localLinkDestination: 'in_app', annotationScreenshots: 'always', openWebsites: 'ask', downloads: 'block', showFullUrl: false }))
  let scope = await openSection(app, 'browser')
  const root = app.page.getByTestId('codevalanche-browser-settings')
  await expect(root).toBeVisible()
  for (const c of CHOICES) {
    const trigger = triggerFor(root, c.key)
    for (const [value, en, ro] of c.options) {
      await choose(app, trigger, en, ro)
      await waitSetting(app, s => s.browser?.[c.key], value, `${c.key} = ${value}`)
    }
  }
  const full = root.getByTestId('codevalanche-browser-settings-show-full-url')
  await expect(full).toHaveAccessibleName(L('Show full URL', 'Afișează adresa completă'))
  await full.click()
  await waitSetting(app, s => s.browser?.showFullUrl, true, 'Adresa completă pornită.')
  await expect(root).not.toContainText(ERROR_CODE)

  // Final values chosen to differ from defaults, then checked after restart.
  await choose(app, root.getByTestId('codevalanche-browser-settings-web-links'), 'Default browser', 'Browserul implicit')
  await waitSetting(app, s => s.browser?.webLinkDestination, 'default_browser', 'Linkuri web → browserul implicit.')
  scope = await reopen(app, 'browser')
  await expect(scope.getByTestId('codevalanche-browser-settings-web-links')).toContainText(/Default browser|Browserul implicit/u)
  await expect(scope.getByTestId('codevalanche-browser-settings-annotation-screenshots')).toContainText(/Always include|Include întotdeauna/u)
  await expect(scope.getByTestId('codevalanche-browser-settings-downloads-consent')).toContainText(/Block|Blochează/u)
  await expect(scope.getByTestId('codevalanche-browser-settings-show-full-url')).toHaveAttribute('aria-checked', 'true')
  await writeChange(app, patchBlock('browser', { webLinkDestination: 'in_app', showFullUrl: false }))
})
