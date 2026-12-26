import { LANGUAGE_NAMES, localizedTexts, textKeys } from "./helpers/localizedTexts.mts"
import assert from 'node:assert/strict'
import { statfsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { chromium, type Page } from '@playwright/test'
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from './_helpers/codevalancheChromiumComponentBundle.mts'
import { CODEVALANCHE_WEB_REMOTE_MESSAGES_EN } from './helpers/localizedTexts.mts'
const CODEVALANCHE_STUDIO_WEB_REMOTE_LOCALE_KEYS = textKeys("webRemote.")
import { loadCodevalancheLocaleBundle } from '../lib/localization/codevalancheLocaleBundleRegistry.ts'
import { createCodevalancheTranslator } from '../lib/localization/codevalancheLocaleMessages.ts'
import { GENERATED_LANGUAGES } from '../lib/localization/generated/languages.ts'
import { createWebRemoteTranslator, WEB_REMOTE_LOCALES, type WebRemoteLocale } from '../web-remote/localization.ts'

const rightToLeft = Object.entries(GENERATED_LANGUAGES).filter(([, language]) => language.direction === 'rtl').map(([tag]) => tag)
const screens = ['signin', 'mfa', 'pairing', 'matching', 'waiting', 'home', 'conversation', 'offline', 'error', 'settingsOff', 'settingsApproved', 'prompt'] as const
type Screen = typeof screens[number]
const extraScreens = ['settingsOff', 'settingsApproved', 'prompt', 'error'] as const
const expectedKeys = { mfa: 'webRemote.mfaHelp', pairing: 'webRemote.codeHelp', matching: 'webRemote.compareHelp', waiting: 'webRemote.waitingHelp', home: 'webRemote.conversations', offline: 'webRemote.offlineHelp', error: 'webRemote.rateLimited', settingsOff: 'webRemote.offHelp', settingsApproved: 'webRemote.approvedBrowsers', prompt: 'webRemote.newBrowser' } as const
const literalAgentMessage = '<img src=x onerror="window.__agentExecuted=true"> **PC agent output** [link](javascript:alert(1))'

test('every static bundle contains the complete 72-key inventory and preserves every placeholder', async () => {
  assert.ok(WEB_REMOTE_LOCALES.length >= 18)
  assert.equal(CODEVALANCHE_STUDIO_WEB_REMOTE_LOCALE_KEYS.length, 72)
  for (const key of ["webRemote.stop", "webRemote.stopRequested", "webRemote.runUnknown"] as const) assert.ok(CODEVALANCHE_STUDIO_WEB_REMOTE_LOCALE_KEYS.includes(key))
  assert.deepEqual(WEB_REMOTE_LOCALES.map(locale => locale.replace('-', '')).sort(), [...LANGUAGE_NAMES].sort())
  for (const locale of WEB_REMOTE_LOCALES) {
    // The app's list says which way a language is written; the platform knows it independently.
    const { direction } = (new Intl.Locale(locale) as Intl.Locale & { getTextInfo(): { direction: string } }).getTextInfo()
    assert.equal(GENERATED_LANGUAGES[locale].direction, direction, locale + ': writing direction')
    const messages = localizedTexts(locale + "WebRemote") as Record<string, string>
    assert.deepEqual(Object.keys(messages).sort(), [...CODEVALANCHE_STUDIO_WEB_REMOTE_LOCALE_KEYS].sort(), locale)
    for (const key of CODEVALANCHE_STUDIO_WEB_REMOTE_LOCALE_KEYS) {
      assert.equal(typeof messages[key], 'string', locale + ':' + key)
      assert.ok(messages[key]!.trim(), locale + ':' + key)
      assert.deepEqual(messages[key]!.match(/\{[^{}]+\}/g) ?? [], CODEVALANCHE_WEB_REMOTE_MESSAGES_EN[key].match(/\{[^{}]+\}/g) ?? [], locale + ':' + key)
    }
  }
})

async function compileSharedCssLikeWebRemoteBuild() {
  const require = createRequire(import.meta.url), root = process.cwd()
  const cssSource = path.join(root, 'app/globals.css')
  const tailwind = path.join(path.dirname(require.resolve('tailwindcss/package.json')), 'index.css').replaceAll('\\', '/')
  const sources = ['components', 'app/_components', 'app/studio', 'web-remote'].map(relative => `@source "${path.join(root, relative).replaceAll('\\', '/')}";`).join('\n')
  const source = (await readFile(cssSource, 'utf8')).replace('@import "tailwindcss" source(none);', `@import "${tailwind}" source(none);`) + '\n' + sources
  assert.notEqual(source.indexOf(`@import "${tailwind}"`), -1, 'app/globals.css still opens with the Tailwind import web-remote/build.mjs rewrites')
  const compiled = await require('postcss')([require('@tailwindcss/postcss')({ base: root, optimize: true })]).process(source, { from: cssSource, map: false })
  return { filename: cssSource, css: compiled.css as string }
}

const FIXTURE_OPTIONS = `
    function fixtureOptions(copy) {
      return {workspaces:[{id:'fixture-workspace-hidden',name:'Codevalanche',rootDir:'C:/fixture/root-hidden'}],defaults:{modelId:'codex:model-one'},conversations:[{id:'fixture-conversation-hidden',workspaceId:'fixture-workspace-hidden',title:copy('webRemote.conversations'),updatedAt:'2026-10-22T12:00:00Z',modelId:'codex:model-one',permissionMode:':read-only',messages:[{id:'fixture-message-user-hidden',role:'user',body:copy('webRemote.reply')},{id:'fixture-message-agent-hidden',role:'assistant',body:${JSON.stringify(literalAgentMessage)}}]},{id:'fixture-conversation-two-hidden',workspaceId:'fixture-workspace-hidden',title:copy('webRemote.conversations')+' 2',messages:[]}]}
    }
`

async function openLocaleMatrix(t: TestContext, initialCss?: string) {
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    'app/studio/_components/useCodevalanchePhoneCompanionFeature': 'exports.useCodevalanchePhoneCompanionEnabled=()=>false;',
    'app/studio/_components/useCodevalancheWebRemoteStatus': 'exports.useCodevalancheWebRemoteStatus=()=>({state:null});exports.mutateCodevalancheWebRemote=async()=>({ok:false});',
  }, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
    import {WebRemoteApp} from '@/web-remote/ui/WebRemoteApp';
    import {createWebRemoteTranslator} from '@/web-remote/localization';
    import {WebRemoteStudioPresentation} from '@/web-remote/studioPresentation';
    import {getCodevalancheLocalizationSnapshot} from '@/lib/localization/codevalancheLocalizationRuntime';
    import {createDefaultCodevalancheDesktopLocalizationSettings} from '@/lib/desktop/localization/codevalancheDesktopLocalizationSettings';
    import {PageContainer} from '@/app/_components/PageContainer';
    import {TooltipProvider} from '@/components/ui/tooltip';
    import {Button} from '@/components/ui/button';import {Input} from '@/components/ui/input';import {Switch} from '@/components/ui/switch';
    import {SidebarActionButton} from '@/app/studio/_components/CodevalancheStudioConversationSidebarButtons';import {Settings} from 'lucide-react';
    import {CodevalancheStudioComposerEditorRow} from '@/app/studio/_components/CodevalancheStudioComposerEditorRowView';
    import {CodevalancheDesktopWebRemoteView} from '@/app/studio/settings/_components/CodevalancheDesktopWebRemoteView';
    import {CodevalancheWebRemoteApprovalView} from '@/app/studio/_components/CodevalancheWebRemoteApprovals';
    const commands=[];window.__localeMatrixCommands=commands;window.__localizationSnapshot=getCodevalancheLocalizationSnapshot;
    function NativeReference(){const editor=React.useRef(null),noop=()=>{};return <PageContainer><div data-native-reference='button'><Button>Native</Button></div>
      <div data-native-reference='icon'><Button variant='ghost' size='icon' aria-label='Native icon'><Settings/></Button></div>
      <div data-native-reference='input'><Input aria-label='Native input'/></div><div data-native-reference='switch'><Switch aria-label='Native switch'/></div>
      <div data-native-reference='sidebar'><SidebarActionButton icon={Settings} label='Native sidebar' onClick={noop}/></div>
      <div data-native-reference='composer'><CodevalancheStudioComposerEditorRow input={{onChangeAgentPrompt:noop,chatInputRef:editor,agentPrompt:'Native draft',selectedWorkspace:{id:'reference'},isSubmittingPrompt:false,isRunningAgent:false}}
        canQueuePrompt={false} canSubmitPrompt composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={false}
        handleComposerKeyDown={noop} handlePasteAttachment={noop} setSlashCommandTriggerFromTextarea={noop} slashCommandMenuOpen={false} slashMenuCommands={[]} syncAgentPromptFromTextarea={noop}/></div></PageContainer>}
    ${FIXTURE_OPTIONS}
    function fixtureRuntime(screen,copy){
      const listeners=new Set();
      const auth={state:{status:screen==='signin'?'signed-out':screen==='mfa'?'mfa':'ready',...(screen==='mfa'?{factorType:'totp'}:{})},async signIn(){this.state={status:'ready'}},async verifyMfa(){this.state={status:'ready'}},async beginGoogleRedirect(){return 'https://fixture.invalid/'},async signOut(){this.state={status:'signed-out'}}};
      const data=fixtureOptions(copy);
      const status=['matching','waiting','offline','error'].includes(screen)?screen:['home','conversation'].includes(screen)?'connected':'unpaired';
      const client={state:{status,...(['matching','waiting'].includes(screen)?{matchingCode:'482917'}:{}),...(screen==='error'?{error:'web_remote_rate_limited'}:{})},subscribe(callback){listeners.add(callback);return()=>listeners.delete(callback)},async pair(){},async confirmPairing(){},async cancelPairing(){},async reconnect(){},async activity(){},async logout(){},async request(){return {status:200,body:data}}};
      return {auth,client};
    }
    function Matrix(){
      const[view,setView]=React.useState({screen:'nativeReference',locale:'en',theme:'dark',revision:0});
      window.__showLocaleMatrix=next=>flushSync(()=>setView(value=>({...next,revision:value.revision+1})));
      const copy=createWebRemoteTranslator(view.locale),desktop=['settingsOff','settingsApproved','prompt'].includes(view.screen);
      const runtime=React.useMemo(()=>fixtureRuntime(view.screen,copy),[view.revision]);
      const localization=React.useMemo(()=>({...createDefaultCodevalancheDesktopLocalizationSettings(),uiLocale:view.locale}),[view.locale]);
      React.useEffect(()=>{window.__matrixView={...view,fixture:true};},[view]);
      if(view.screen==='nativeReference')return <WebRemoteStudioPresentation locale='en' localization={localization} initialTheme='dark'><TooltipProvider><NativeReference/></TooltipProvider></WebRemoteStudioPresentation>;
      if(!desktop)return <WebRemoteApp key={view.revision} runtime={runtime} initialLocale={view.locale} initialTheme={view.theme} redirect={()=>{}}/>;
      const approved=view.screen!=='settingsOff';
      const browsers=approved?[{requestId:'fixture-approved-browser-hidden',browser:'Chrome',os:'Windows',lastUsedAt:1792670400000},{requestId:'fixture-approved-two-hidden',browser:'Safari',os:'iOS',lastUsedAt:null}]:[];
      const snapshot={available:true,enabled:approved,relay:approved?'connected':'off',browsers,pending:[],matching:[]};
      const pending={requestId:'fixture-pending-hidden',browser:'Chrome',os:'Windows',code:'482917',expiresAt:Date.now()+60000};
      return <WebRemoteStudioPresentation key={view.revision} locale={view.locale} localization={localization} initialTheme={view.theme}><PageContainer>
        <CodevalancheDesktopWebRemoteView snapshot={snapshot} busy={false} error={null} t={copy} onCommand={command=>commands.push(command)} formatTime={time=>new Intl.DateTimeFormat(view.locale,{hour:'numeric',minute:'2-digit'}).format(time)} invitation={null}/>
        {view.screen==='prompt'&&<CodevalancheWebRemoteApprovalView pending={pending} busy={false} error={null} t={copy} onCommand={command=>commands.push(command)}/>}
      </PageContainer></WebRemoteStudioPresentation>;
    }
    flushSync(()=>createRoot(document.getElementById('root')).render(<Matrix/>));window.__ready=true;
  ` })
  return mountRemoteFixture(t, script, initialCss)
}

async function mountRemoteFixture(t: TestContext, script: string, initialCss?: string) {
  const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] })
  t.after(() => browser.close())
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', viewport: { width: 390, height: 1000 } })
  await context.route('**/*', route => route.abort('blockedbyclient'))
  const page = await context.newPage()
  const mounted = await openCodevalancheChromiumBundle(t, script, { page, fixedTime: '2026-10-22T12:02:00Z', initialCss })
  t.after(() => { if (mounted.errors.length) t.diagnostic(JSON.stringify(mounted.errors)) })
  return mounted
}

async function assertRemoteConversation(page: Page, errors: string[], locale: WebRemoteLocale) {
  await page.locator('[data-codevalanche-sidebar-row]').first().click()
  const assistant = page.locator('[data-codevalanche-untrusted="agent-output"]')
  await assistant.getByText(literalAgentMessage, { exact: true }).waitFor()
  assert.equal(await assistant.locator('img,script,a').count(), 0, 'PC agent content must stay literal untrusted text')
  assert.equal(await page.evaluate(() => (window as any).__agentExecuted), undefined)
  await page.locator('[data-testid="codevalanche-composer-editor-row"] textarea').fill(createWebRemoteTranslator(locale)('webRemote.reply'))
  const send = page.locator('[data-testid="codevalanche-composer-editor-row"] button[type="submit"]')
  await send.waitFor({ timeout: 3_000 }).catch(error => {
    if (!errors.includes('`Tooltip` must be used within `TooltipProvider`')) throw error
    assert.fail('Web Remote must keep Send visible after typing a reply; the shared composer crashed outside TooltipProvider')
  })
  assert.equal(await send.isEnabled(), true, 'the Web Remote draft can be sent')
}

test('Web Remote keeps Send available after typing a reply', async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {flushSync} from "react-dom";
    import {WebRemoteStudioPresentation} from "@/web-remote/studioPresentation";
    import {WebRemoteConversationView} from "@/web-remote/ui/WebRemoteConversationView";
    import {createWebRemoteTranslator} from "@/web-remote/localization";
    import {createDefaultCodevalancheDesktopLocalizationSettings} from "@/lib/desktop/localization/codevalancheDesktopLocalizationSettings";
    ${FIXTURE_OPTIONS}
    const locale = "ar";
    const t = createWebRemoteTranslator(locale);
    const options = fixtureOptions(t);
    const localization = {...createDefaultCodevalancheDesktopLocalizationSettings(), uiLocale: locale};
    function App() {
      const [selectedId, select] = React.useState(null);
      const [draft, changeDraft] = React.useState("");
      return <WebRemoteStudioPresentation locale={locale} localization={localization} initialTheme="dark">
        <WebRemoteConversationView options={options} selectedId={selectedId} select={select} draft={draft}
          changeDraft={changeDraft} send={async () => {}} busy={false} uncertain={false} retry={async () => {}} t={t} locale={locale}/>
      </WebRemoteStudioPresentation>;
    }
    flushSync(() => createRoot(document.getElementById("root")).render(<App/>));
    window.__ready = true;
  ` })
  const { page, errors } = await mountRemoteFixture(t, script)
  await page.waitForFunction(() => document.documentElement.lang === 'ar')
  await assertRemoteConversation(page, errors, 'ar')
  assert.deepEqual(errors, [])
})

test('actual shared EXE views fit every locale at 390 and 1440 with real localization and native control geometry', { timeout: 600_000 }, async t => {
  const disk = statfsSync(process.cwd()), availableBytes = disk.bavail * disk.bsize
  assert.ok(availableBytes >= 15 * 1024 ** 3, 'Mandate disk floor is 15 GiB')
  const shared = await compileSharedCssLikeWebRemoteBuild()
  const evidenceParent = path.resolve('test-results')
  await mkdir(evidenceParent, { recursive: true })
  const evidence = await mkdtemp(path.join(evidenceParent, 'web-remote-locales-'))
  const output = path.join(evidence, 'app-shared')
  await mkdir(output)
  t.diagnostic('Evidence: ' + output)
  const { page, errors } = await openLocaleMatrix(t, shared.css)
  await page.locator('[data-native-reference="composer"] button').waitFor()
  const nativeGeometry = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-native-reference]')].map(root => {
    const control = root.querySelector('button,input')!, bounds = control.getBoundingClientRect()
    return [root.getAttribute('data-native-reference'), { width: bounds.width, height: bounds.height }]
  }))) as Record<string, { width: number; height: number }>
  assert.ok(nativeGeometry.button!.height > 0 && nativeGeometry.composer!.height > 0, 'actual EXE primitives must have measured geometry')
  const rows: Record<string, unknown>[] = [], failures: string[] = [], captures: Record<string, unknown>[] = []
  async function show(screen: Screen, locale: WebRemoteLocale, width: number, theme: 'light' | 'dark' = 'dark') {
    await page.setViewportSize({ width, height: 1000 })
    await page.evaluate(value => (window as any).__showLocaleMatrix(value), { screen, locale, theme })
    await page.waitForFunction(({ screen, locale }) => (window as any).__matrixView?.screen === screen && document.documentElement.lang === locale, { screen, locale })
    await page.waitForFunction(({ locale, theme, direction }) => {
      const snapshot = (window as any).__localizationSnapshot()
      return snapshot.loaded && snapshot.translator.locale === locale && snapshot.resolution.resolvedLocale === locale
        && document.documentElement.dir === direction && document.documentElement.classList.contains('dark') === (theme === 'dark')
    }, { locale, theme, direction: rightToLeft.includes(locale) ? 'rtl' : 'ltr' })
    const scope = ['signin', 'mfa', 'pairing', 'matching', 'waiting', 'offline', 'error', 'prompt'].includes(screen) ? page.getByRole('dialog') : page.locator('#root')
    if (screen === 'signin') {
      await loadCodevalancheLocaleBundle(locale)
      await scope.getByRole('heading', { name: createCodevalancheTranslator(locale).t('studio.account.welcomeTitle'), exact: true }).waitFor()
      await page.getByTestId('welcome-continue-google').waitFor()
      assert.equal(await page.locator('img[src="/app-icons/codevalanche-app-icon-default.svg"]').count(), 1)
      assert.equal(await page.locator('[data-testid="welcome-create-account"],[data-testid="welcome-skip-for-now"],[data-testid="welcome-continue-apple"],[data-testid="welcome-continue-github"]').count(), 0)
    } else if (screen === 'conversation') {
      await assertRemoteConversation(page, errors, locale)
    } else await scope.getByText(createWebRemoteTranslator(locale)(expectedKeys[screen]), { exact: true }).first().waitFor()
    if (screen === 'home') await page.locator('[data-codevalanche-sidebar-row]').first().waitFor()
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    // Canonical dialogs enter from scale .985. Measure the same settled endpoint
    // as screenshot({ animations: 'disabled' }), never an intermediate frame.
    await page.evaluate(async () => {
      await document.fonts.ready
      for (const animation of document.getAnimations()) if (animation.effect?.getComputedTiming().iterations !== Infinity) animation.finish()
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    })
    const findings = await page.evaluate(({ mobile, nativeGeometry }) => {
      const visible = (element: Element) => {
        const style = getComputedStyle(element)
        return element.getClientRects().length > 0 && style.visibility === 'visible' && style.display !== 'none' && Number(style.opacity) !== 0 && !element.closest('[aria-hidden="true"],[inert],.sr-only')
      }
      const roots = [...document.querySelectorAll('#root,[role="dialog"]')]
      const elements = [...new Set(roots.flatMap(root => [root, ...root.querySelectorAll('*')]))].filter(visible)
      const issues: string[] = [], compactNativeControls: Record<string, unknown>[] = []
      const canvas = document.createElement('canvas').getContext('2d')!
      if (document.documentElement.scrollWidth > innerWidth + 1) issues.push('horizontal page overflow: ' + document.documentElement.scrollWidth + '/' + innerWidth)
      const text = document.body.innerText
      if (/(?:webRemote|studio|settings|common)\.[A-Za-z]+\.[A-Za-z]+|webRemote\.[A-Za-z]+/.test(text)) issues.push('raw localization key is visible')
      if (/fixture-(?:workspace|conversation|model|message|approved|pending)|C:\/fixture\/root-hidden|codex:model-one|:read-only/.test(text)) issues.push('internal fixture identity is visible')
      if (document.querySelector('[disabled]')) issues.push('disabled control exists')
      for (const element of elements) {
        const style = getComputedStyle(element), bounds = element.getBoundingClientRect()
        const label = (element.getAttribute('aria-label') || element.textContent || element.tagName).trim().replace(/\s+/g, ' ').slice(0, 85)
        if (element instanceof HTMLSelectElement) {
          canvas.font = style.font
          const value = element.selectedOptions[0]?.label ?? ''
          const needed = canvas.measureText(value).width + parseFloat(style.paddingInlineStart) + parseFloat(style.paddingInlineEnd) + 20
          if (needed > bounds.width + 1) issues.push('selected option clipped: ' + value + ' needs ' + Math.ceil(needed) + 'px in ' + Math.round(bounds.width) + 'px')
        }
        if (bounds.width > 0 && bounds.height > 0 && element.textContent?.trim()
          && (['hidden', 'clip'].includes(style.overflowX) && element.scrollWidth > element.clientWidth + 1
            || ['hidden', 'clip'].includes(style.overflowY) && element.scrollHeight > element.clientHeight + 1)) issues.push('clipped text: ' + label)
        if (mobile && element.matches('button,input:not([type="hidden"]),textarea,select,[role="switch"]') && (bounds.height < 43.5 || bounds.width < 43.5)) {
          const reference = element.closest('[data-testid="codevalanche-composer-editor-row"]') && element.matches('button') ? 'composer'
            : element.matches('[data-slot="switch"]') ? 'switch' : element.matches('[data-slot="input"]') ? 'input'
              : element.matches('.cv-studio-sidebar-action') ? 'sidebar' : element.classList.contains('size-9') ? 'icon'
                : element.classList.contains('h-9') ? 'button' : null
          compactNativeControls.push({ width: bounds.width, height: bounds.height, label, reference, provenance: 'actual shared EXE component; no touch-size override' })
          if (reference && Math.abs(bounds.height - nativeGeometry[reference]!.height) > 0.5) issues.push('native geometry differs from default EXE ' + reference + ': ' + bounds.height + '/' + nativeGeometry[reference]!.height)
        }
      }
      return { issues, compactNativeControls }
    }, { mobile: width === 390, nativeGeometry })
    const row = { screen, locale, width, theme, fixture: true, findings: findings.issues, compactNativeControls: findings.compactNativeControls }
    rows.push(row)
    for (const finding of findings.issues) failures.push(`${screen}/${locale}/${width}/${theme}: ${finding}`)
    return row
  }
  async function capture(screen: Screen, locale: WebRemoteLocale, width: number, theme: 'light' | 'dark') {
    const filename = [screen, locale, width, theme].join('-') + '.png'
    await page.screenshot({ path: path.join(output, filename), fullPage: true, animations: 'disabled' })
    captures.push({ file: 'app-shared/' + filename, screen, locale, width, theme, fixture: true, source: 'actual shared EXE views, real localization bundles, injected account and PC state' })
  }
  for (const width of [390, 1440]) for (const locale of WEB_REMOTE_LOCALES) for (const screen of screens) {
    await show(screen, locale, width)
    await capture(screen, locale, width, 'dark')
  }
  for (const screen of [...extraScreens, 'signin'] as Screen[]) for (const variant of [{ width: 1440, theme: 'light' as const }, { width: 900, theme: 'dark' as const }]) {
    await show(screen, 'en', variant.width, variant.theme); await capture(screen, 'en', variant.width, variant.theme)
  }
  const primaryMatrixCases = WEB_REMOTE_LOCALES.length * screens.length * 2, expectedCases = primaryMatrixCases + (extraScreens.length + 1) * 2
  const proof = { fixture: true, scope: 'Actual shared EXE Welcome/sidebar/transcript/composer/Settings/approval controls; real localization runtime and bundles; synthetic account and PC state; no provider, relay or native agent invoked. Password/MFA fields are necessary browser-only inputs within the shared Welcome. Compact controls inherit EXE geometry; this proof makes no 44px touch-size claim.', locales: WEB_REMOTE_LOCALES, primaryScreens: screens, primaryMatrixCases, totalCases: rows.length, availableGiB: availableBytes / 1024 ** 3, sharedCss: path.relative(process.cwd(), shared.filename), nativeGeometry, rows, captures, browserErrors: errors, failureCount: failures.length }
  await writeFile(path.join(output, 'locales-mounted-proof.json'), JSON.stringify(proof, null, 2))
  assert.deepEqual(errors, [], 'actual product components must run without browser errors')
  assert.deepEqual(failures.slice(0, 20), [], `${failures.length} matrix findings; inspect locales-mounted-proof.json for the complete result`)
  // Derived from the screen lists: the pairing flow (3effcce14) added screens, so a fixed 384 went stale.
  assert.equal(rows.length, expectedCases)
  assert.equal(captures.length, expectedCases)
  t.diagnostic(`${primaryMatrixCases} primary cases + ${(extraScreens.length + 1) * 2} variants; ${captures.length} app-shared screenshots; native default Button ${nativeGeometry.button!.height}px, composer Send ${nativeGeometry.composer!.height}px; disk ${(availableBytes / 1024 ** 3).toFixed(2)} GiB.`)
})
