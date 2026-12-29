import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_EN } from '../helpers/localizedTexts.mts'
import { scaleOwnedClasses } from '../_helpers/codevalancheScaleOwned.mts'

const stubsByModule = { 'lib/localization/codevalancheStudioLocalization': CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB }
const shared = `const React=require('react');const{createRoot}=require('react-dom/client');const root=createRoot(document.getElementById('root'));const noop=()=>{};
const{translateCodevalancheStudio:studioT}=require('@/lib/localization/codevalancheStudioLocalization');`

test('the shared Welcome view keeps its pinned markup and control sizes', async t => {
  const entry = `${shared}
    const{CodevalancheWelcomeView}=require('@/app/_components/CodevalancheWelcomeView');
    root.render(<CodevalancheWelcomeView studioT={studioT} showGoogle showApple showGithub canSkip startAccountAuth={noop} skipForNow={noop}/>);globalThis.__ready=true;`
  // The host normally fills the window via the app stylesheet. With no CSS the
  // canvas would resize its own parent on every frame in this component test.
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry, stubsByModule }), {
    initialCss: '[data-testid="codevalanche-welcome-backdrop"] { width: 640px; height: 128px }',
    fixedTime: '2026-10-22T12:00:00Z',
  })
  await page.getByTestId('welcome-create-account').waitFor()
  await page.waitForFunction(() => {
    const canvas = document.querySelector('[data-testid="codevalanche-welcome-backdrop"] canvas')
    return canvas instanceof HTMLCanvasElement && canvas.width === 640 && canvas.height === 128
  })
  // The window's corner took its scale name in 1.1.90. Both names are the same token, so the released
  // markup is compared under the released name.
  const globals = await readFile(new URL('../../app/globals.css', import.meta.url), 'utf8')
  for (const name of ['--ui-radius-xl', '--radius-cv-surface']) assert.match(globals, new RegExp(`^\\s*${name}: var\\(--cv-radius-surface\\);$`, 'mu'))
  const markup = (await page.locator('#root').innerHTML()).replace(/radix-_r_[0-9a-z]+_/gu, 'radix-id')
  assert.equal(markup.split('rounded-cv-surface').length - 1, 1, 'only the window uses the renamed corner')
  const current = markup.replace('rounded-cv-surface', 'rounded-[var(--ui-radius-xl)]')
  assert.deepEqual([...current.matchAll(/\bclass="([^"]*)"/gu)].map(match => scaleOwnedClasses(match[1]!).join(' ')).filter(Boolean), WELCOME_SCALE_CLASSES)
  assert.match(await page.getByTestId('welcome-create-account').getAttribute('class') ?? '', /\bcv-text-target\b/u)
  // Pinned from the 1.1.92.2 view, whose card and legal links scroll together in a short window; rendered with
  // sourceRevision. Pin all markup, including glyphs, without private Git history.
  assert.equal(createHash('sha256').update(current).digest('hex'), '8b203bbdcfea59109b8cf795cebc9a19629f20c669852606e7f47a5420dffd94')
  assert.deepEqual(errors, [])
})

const signIn = (weight: string, gap = 'gap-3 ') => `h-[var(--cv-control-lg)] ${gap}rounded-full px-6 text-platform-body-md ${weight}`
const WELCOME_SCALE_CLASSES: readonly string[] = [
  // Short windows scroll, tighten the card and keep the legal links below it instead of over it.
  'px-4 pt-9', 'rounded-[var(--ui-radius-xl)] px-6 py-8 [@media(max-height:740px)]:py-4', 'h-[var(--cv-size-signin-mark)]', 'mt-6 [@media(max-height:740px)]:mt-3 text-platform-h1 font-semibold', 'mt-2 text-platform-body-md', 'mt-8 space-y-2 [@media(max-height:740px)]:mt-4',
  signIn('font-semibold'), signIn('font-semibold'),
  'gap-4 py-2 text-xs', 'h-px', 'h-px',
  signIn('font-medium'), signIn('font-medium'), signIn('font-medium', ''),
  'mt-4 text-sm', 'font-semibold', 'text-xs mt-4 pb-4', 'mt-2', 'mx-2 h-[var(--cv-size-status-dot)] rounded-full',
]

async function auth(t: Parameters<typeof openCodevalancheChromiumBundle>[0], state = 'signed-out') {
  const entry = `${shared}
    const{WebRemoteAuthView}=require('@/web-remote/ui/WebRemoteAuthView');const copy=${JSON.stringify(CODEVALANCHE_WEB_REMOTE_MESSAGES_EN)};const t=key=>copy[key];
    globalThis.calls=[];const props={busy:false,t,signIn:async(...args)=>{calls.push(['signin',...args])},verify:async code=>{calls.push(['verify',code])},google:async()=>{calls.push(['google'])},cancel:async()=>{calls.push(['cancel'])}};
    globalThis.__render=(busy=false)=>root.render(<WebRemoteAuthView {...props} busy={busy} state={${state === 'mfa' ? "{status:'mfa',factorType:'totp'}" : "{status:'signed-out'}"}}/>);
    globalThis.__render();globalThis.__ready=true;`
  return openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry, stubsByModule }))
}

test('browser email uses the real Welcome view and hides unavailable account actions', async t => {
  const { page, errors } = await auth(t)
  await page.getByTestId('welcome-continue-google').waitFor()
  assert.equal(await page.getByRole('heading', { name: 'Welcome to Codevalanche' }).count(), 1)
  assert.equal(await page.locator('img[src="/app-icons/codevalanche-app-icon-default.svg"]').count(), 1)
  assert.equal(await page.locator('[class*="wr-"]').count(), 0)
  assert.equal(await page.locator('[data-testid="welcome-create-account"],[data-testid="welcome-skip-for-now"],[data-testid="welcome-continue-apple"],[data-testid="welcome-continue-github"]').count(), 0)
  await page.getByLabel('Email', { exact: true }).fill('fixture@example.com')
  await page.getByLabel('Password', { exact: true }).fill('fixture-password')
  await page.getByTestId('welcome-log-in').click()
  assert.equal(await page.getByLabel('Password', { exact: true }).inputValue(), '')
  await page.getByTestId('welcome-continue-google').click()
  assert.deepEqual(await page.evaluate(() => (globalThis as any).calls), [['signin', 'fixture@example.com', 'fixture-password'], ['google']])
  await page.evaluate(() => (globalThis as any).__render(true))
  await page.getByTestId('welcome-log-in').waitFor({ state: 'detached' })
  assert.equal(await page.locator('button[disabled]').count(), 0)
  assert.equal(await page.getByTestId('welcome-log-in').count(), 0)
  assert.deepEqual(errors, [])
})

test('necessary browser MFA fields use shared Inputs inside the same Welcome frame', async t => {
  const { page, errors } = await auth(t, 'mfa')
  const code = page.getByLabel('Verification code', { exact: true })
  await code.fill('314159')
  assert.equal(await code.getAttribute('data-slot'), 'input')
  await page.getByTestId('welcome-log-in').click()
  assert.equal(await code.inputValue(), '')
  await page.getByTestId('welcome-cancel-sign-in').click()
  assert.equal(await page.getByTestId('welcome-continue-google').count(), 0)
  assert.deepEqual(await page.evaluate(() => (globalThis as any).calls), [['verify', '314159'], ['cancel']])
  assert.deepEqual(errors, [])
})

test('Vitrina switches between localized Web Remote authentication fields without accepting credentials', async t => {
  const entry = `${shared}
    globalThis.network = [];
    window.fetch = input => { network.push(String(input)); return Promise.resolve(Response.json({ ok: false })); };
    const { createWebRemoteTranslator } = require('@/web-remote/localization');
    const { CodevalancheVitrinaWebRemoteAuthExample } = require('@/app/studio/vitrina/_components/CodevalancheVitrinaWebRemoteAuthExample');
    root.render(<CodevalancheVitrinaWebRemoteAuthExample t={createWebRemoteTranslator('ro')} />);
    globalThis.__ready = true;`
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry, stubsByModule }))
  const email = page.getByLabel('E-mail', { exact: true })
  const password = page.getByLabel('Parolă', { exact: true })
  const code = page.getByLabel('Cod de verificare', { exact: true })
  const signIn = page.getByRole('radio', { name: 'Autentifică-te', exact: true })
  const twoStep = page.getByRole('radio', { name: 'Verificare în doi pași', exact: true })

  assert.equal(await signIn.getAttribute('aria-checked'), 'true')
  assert.equal(await email.getAttribute('type'), 'email')
  assert.equal(await password.getAttribute('type'), 'password')
  for (const field of [email, password]) {
    assert.equal(await field.getAttribute('data-slot'), 'input')
    assert.equal(await field.getAttribute('autocomplete'), 'off')
    assert.equal(await field.getAttribute('name'), null)
    assert.equal(await field.inputValue(), '')
    assert.equal(await field.isEditable(), false)
  }
  assert.equal(await code.count(), 0)

  await signIn.press('ArrowRight')
  assert.equal(await twoStep.getAttribute('aria-checked'), 'true')
  assert.equal(await twoStep.evaluate(element => element === document.activeElement), true)
  assert.equal(await code.getAttribute('inputmode'), 'numeric')
  assert.equal(await code.getAttribute('pattern'), '[0-9]{6,10}')
  assert.equal(await code.getAttribute('autocomplete'), 'off')
  assert.equal(await code.getAttribute('name'), null)
  assert.equal(await code.inputValue(), '')
  assert.equal(await code.isEditable(), false)
  assert.equal(await email.count(), 0)
  assert.equal(await page.locator('form').count(), 0)

  await signIn.click()
  assert.equal(await email.inputValue(), '')
  assert.equal(await code.count(), 0)
  assert.deepEqual(await page.evaluate(() => (globalThis as typeof globalThis & { network: string[] }).network), [])
  assert.deepEqual(errors, [])
})
