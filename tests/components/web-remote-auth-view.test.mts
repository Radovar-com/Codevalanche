import assert from 'node:assert/strict'
import test from 'node:test'
import ts from 'typescript'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, readCommittedSource, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from '../_helpers/codevalancheChromiumComponentBundle.mts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_EN } from '../../lib/localization/bundles/enWebRemote.ts'
import { scaleOwnedClasses, stripScaleOwnedMarkup } from '../_helpers/codevalancheScaleOwned.mts'

const stubsByModule = { 'lib/localization/codevalancheStudioLocalization': CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB }
const shared = `const React=require('react');const{createRoot}=require('react-dom/client');const root=createRoot(document.getElementById('root'));const noop=()=>{};
const{translateCodevalancheStudio:studioT}=require('@/lib/localization/codevalancheStudioLocalization');`

test('the shared Welcome view retains the exact original EXE welcome markup', async t => {
  // The EXE welcome as the FN line shipped it before the 1.1.0 merge moved it into the
  // shared view: the shared modal surface (Astra 40) and its layer token (Astra 111).
  const source = readCommittedSource('2a46ae19ff94c645f8c8a6841bd132893d8f24bc', 'app/_components/LoginModal.tsx')
  const ast = ts.createSourceFile('LoginModal.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const modal = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'LoginModal') as ts.FunctionDeclaration
  const returned = modal.body!.statements.filter(ts.isReturnStatement).at(-1)!.expression!.getText(ast)
  const names = ['CodevalancheWelcomeLogo', 'GoogleGlyph', 'AppleGlyph', 'GithubGlyph', 'MailGlyph']
  const helpers = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? '')).map(node => node.getText(ast)).join('\n')
  const entry = `${shared}
    const{Button}=require('@/components/ui/button');const{Spinner}=require('@/app/_components/Spinner');const{DialogSurface,FullscreenLayer}=require('@/components/ui/dialog');
    const{CODEVALANCHE_TERMS_OF_SERVICE_URL,CODEVALANCHE_PRIVACY_POLICY_URL}=require('@/lib/codevalanche/codevalancheLegalLinks.ts');
    const{CodevalancheWelcomeView}=require('@/app/_components/CodevalancheWelcomeView');
    ${helpers}
    function Legacy(){const dialogRef=React.useRef(null),primaryActionRef=React.useRef(null),handleDialogKeyDown=noop;
      const showGoogle=true,showApple=true,showGithub=true,canSkip=true,canSignup=true,busy=false,isSkipping=false,isWaiting=false,isFinishing=false,welcomeNotice=null,localError=null;
      const startAccountAuth=noop,skipForNow=noop,setLocalError=noop,applyBridgeResult=noop,describeCodevalancheAccountAuthError=noop,bridge={cancel:async()=>({})};return ${returned}}
    globalThis.__render=next=>root.render(next==='old'?<Legacy/>:<CodevalancheWelcomeView studioT={studioT} showGoogle showApple showGithub canSkip startAccountAuth={noop} skipForNow={noop}/>);
    globalThis.__render('old');globalThis.__ready=true;`
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({ entry, stubsByModule }), { fixedTime: '2026-10-22T12:00:00Z' })
  await page.getByTestId('welcome-continue-google').waitFor()
  // Radix numbers each mount's dialog ids afresh; the markup is otherwise identical.
  const markup = async () => (await page.locator('#root').innerHTML()).replace(/radix-_r_[0-9a-z]+_/gu, 'radix-id')
  const original = await markup()
  await page.evaluate(() => (globalThis as any).__render('new'))
  await page.getByTestId('welcome-create-account').waitFor()
  const current = await markup()
  // THE SCALE (owner, 16 Nov 2026: "peste tot, și la modele") owns sizes, insets, gaps, text sizes, lines and corners:
  // the markup is compared without the scale-owned class tokens on both sides, and the scale's half of the shared view
  // is pinned here by number, element by element in markup order. The sign-in buttons are the 40 control (were the
  // --cv-size-signin-* sizes), their glyphs the 20 px standalone icon (were h-5 w-5, the same 20 px), and every inset
  // is a scale step (were 10, 6 and 64 px: mt-2.5, space-y-2.5, py-1.5, mt-1.5, mx-1.5, pb-16).
  assert.deepEqual([...current.matchAll(/\bclass="([^"]*)"/gu)].map(match => scaleOwnedClasses(match[1]!).join(' ')).filter(Boolean), WELCOME_SCALE_CLASSES, 'the Welcome view on the scale, by number')
  // Right panels / first run on the one scale: the "Create account" text link carries the library's 24 px text target
  // (cv-text-target, an overlay centred on the text, app/styles/ui-library.css); the c03 link did not.
  const createAccount = /<button[^>]*data-testid="welcome-create-account"[^>]*>/u.exec(current)?.[0] ?? ''
  assert.match(createAccount, /class="[^"]*\bcv-text-target\b/u, 'the Create account link has the 24 px text target')
  const withoutTextTarget = current.replace(createAccount, createAccount.replace(' cv-text-target', ''))
  assert.equal(stripScaleOwnedMarkup(withoutTextTarget), stripScaleOwnedMarkup(original))
  assert.deepEqual(errors, [])
})

const signIn = (weight: string, gap = 'gap-3 ') => `h-[var(--cv-control-lg)] ${gap}rounded-full px-6 text-platform-body-md ${weight}`
const WELCOME_SCALE_CLASSES: readonly string[] = [
  'px-6 pb-8', 'h-[var(--cv-size-signin-mark)]', 'mt-6 text-platform-h1 font-semibold', 'mt-2 text-platform-body-md', 'mt-8 space-y-2',
  signIn('font-semibold'), 'size-[var(--cv-icon-lg)]', signIn('font-semibold'), 'size-[var(--cv-icon-lg)]',
  'gap-4 py-2 text-xs', 'h-px', 'h-px',
  signIn('font-medium'), 'size-[var(--cv-icon-lg)]', signIn('font-medium'), 'size-[var(--cv-icon-lg)]', signIn('font-medium', ''),
  'mt-4 text-sm', 'font-semibold', 'pb-6 text-xs', 'mt-2', 'mx-2 h-[var(--cv-size-status-dot)] rounded-full',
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
