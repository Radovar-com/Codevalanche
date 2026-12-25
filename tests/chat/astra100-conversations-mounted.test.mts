import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import fs from 'node:fs/promises'
import { mountMotionRegression } from '../_helpers/codevalancheMotionRegression.mts'
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from '../../lib/localization/bundles/enStudio.ts'
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from '../../lib/localization/bundles/roStudio.ts'
import { CODEVALANCHE_STUDIO_MESSAGES_AR } from '../../lib/localization/bundles/arStudio.ts'
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from '../../lib/localization/bundles/enSettings.ts'
import { CODEVALANCHE_SETTINGS_MESSAGES_RO } from '../../lib/localization/bundles/roSettings.ts'
import { CODEVALANCHE_SETTINGS_MESSAGES_AR } from '../../lib/localization/bundles/arSettings.ts'
import AxeBuilder from '@axe-core/playwright'

async function mount(t: TestContext, locale = 'en', theme = 'light') {
  const studio = locale === 'ro' ? CODEVALANCHE_STUDIO_MESSAGES_RO : locale === 'ar' ? CODEVALANCHE_STUDIO_MESSAGES_AR : CODEVALANCHE_STUDIO_MESSAGES_EN
  const settings = locale === 'ro' ? CODEVALANCHE_SETTINGS_MESSAGES_RO : locale === 'ar' ? CODEVALANCHE_SETTINGS_MESSAGES_AR : CODEVALANCHE_SETTINGS_MESSAGES_EN
  const translator = `const copy=${JSON.stringify({...studio,...settings})};const t=(key,values)=>{let text=copy[key]??key;if(typeof text==='object')text=text.other;for(const [k,v] of Object.entries(values||{}))text=text.split('{'+k+'}').join(v);return text};exports.translateCodevalancheStudio=t;exports.translateCodevalancheSettings=t;exports.readCodevalancheStudioFormattingLocale=()=>${JSON.stringify(locale)};exports.createCodevalancheStudioMessage=(key,values)=>({key,values});exports.translateCodevalancheStudioDisplayMessage=m=>typeof m==='string'?m:m.sentence??t(m.key,m.values);exports.isCodevalancheStudioMessage=m=>m&&typeof m==='object'&&'key'in m;exports.isCodevalancheStudioFailureDisplay=m=>m&&typeof m==='object'&&'sentence'in m;exports.fixtureTranslator={t,has:key=>key in copy,locale:${JSON.stringify(locale)},formattingLocale:${JSON.stringify(locale)}};`
  return mountMotionRegression(t, {
    stubsBySpec: { 'next/link': `const React=require('react');module.exports=p=>React.createElement('a',{...p,prefetch:undefined},p.children);`, 'next/navigation': `exports.useRouter=()=>window.__router;` },
    stubsByModule: {
      'lib/localization/codevalancheStudioLocalization': translator,
      'lib/localization/codevalancheSettingsLocalization': translator,
      'lib/localization/codevalancheLocalizationRuntime': `
        const {fixtureTranslator:translator}=require('@/lib/localization/codevalancheStudioLocalization');
        const snapshot={translator,resolution:{resolvedLocale:translator.locale,direction:document.documentElement.dir}};
        exports.getCodevalancheLocalizationSnapshot=()=>snapshot;
        exports.useCodevalancheTextDirection=()=>snapshot.resolution.direction;
      `,
      'app/studio/_components/useCodevalancheConversationImportSync': `exports.useCodevalancheConversationImportSync=()=>({provenance:null,load:()=>{},refreshProvenance:()=>{}});`,
      'app/studio/_components/containers/studioComposerDraftStorage': `exports.readStoredComposerDraftState=()=>null;exports.readCodevalancheStudioComposerDraftPersistedDetail=()=>null;`,
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {useCodevalancheConversationTitleSaveQueue} from '@/app/studio/_components/useCodevalancheConversationTitleSaveQueue';
      import {Dialog,DialogContent,DialogTitle} from '@/components/ui/dialog';
      import {TooltipProvider} from '@/components/ui/tooltip';
      import {ConversationRow} from '@/app/studio/_components/CodevalancheStudioConversationRow';
      import {CodevalancheDesktopSettingsComposerSection} from '@/app/studio/settings/_components/CodevalancheDesktopSettingsComposerSection';
      import {createDefaultCodevalancheDesktopComposerSettings} from '@/lib/desktop/settings/notificationAndComposerSettings';
      document.documentElement.lang=${JSON.stringify(locale)};document.documentElement.dir=${JSON.stringify(locale==='ar'?'rtl':'ltr')};document.documentElement.className=${JSON.stringify(theme)};
      window.__refreshes=0;window.__router={refresh:()=>{window.__refreshes++},push:()=>{}};
      window.__writes=[];window.__prefWrites=[];window.__pinReplies=[];
      // Astra 93's suggestion row asks once, on mount, whether a local model is installed; none is here.
      {const own=window.fetch;window.fetch=(url,options)=>String(url).endsWith('/composer-prediction')?Promise.resolve(new Response('{"installed":false}',{headers:{'content-type':'application/json'}})):own(url,options)}
      const workspace={id:'workspace',name:'Creator',rootDir:'',createdAt:'2026-10-26T10:00:00Z',updatedAt:'2026-10-26T10:00:00Z'};
      const titles=${JSON.stringify(locale==='ro'?['Repară autentificarea','Verifică accesibilitatea','Pregătește documentația']:locale==='ar'?['إصلاح تسجيل الدخول','مراجعة إمكانية الوصول','إعداد الوثائق']:['Fix sign in','Review accessibility','Prepare documentation'])};
      const initial=titles.map((title,index)=>({id:'chat-'+index,workspaceId:'workspace',title,titleSource:'user',pinned:index===1,archived:false,readAt:null,lastActivityId:'answer-'+index,lastActivityOrder:'2026-10-26T10:00:00Z|1|answer-'+index,createdAt:'2026-10-26T09:00:00Z',updatedAt:'2026-10-26T10:00:00Z'}));
      function App(){const [rows,setRows]=React.useState(initial);const [dialogOpen,setDialogOpen]=React.useState(false);const [inline,setInline]=React.useState(true);window.__openPrefsDialog=()=>{setInline(false);setDialogOpen(true)};const [saving,setSaving]=React.useState(false);window.__setSaving=setSaving;const [active,setActive]=React.useState(null);window.__select=setActive;const [prefs,setPrefs]=React.useState(createDefaultCodevalancheDesktopComposerSettings());const queueTitle=useCodevalancheConversationTitleSaveQueue({profileKey:'test',isSaving:saving,onSave:value=>{const next={...prefs,conversationTitleInstructions:value};window.__prefWrites.push(next);setPrefs(next)}});window.__prefs=prefs;window.__rows=rows;window.__setRows=setRows;
        React.useEffect(()=>{
          window.fetch=async(url,options)=>{
            if(options?.method!=='PATCH')return Response.json({ok:true,provenance:null});
            const id=decodeURIComponent(url.split('/').pop());
            const body=JSON.parse(options.body);
            window.__writes.push(body);
            const pinAttempt=typeof body.pinned==='boolean' ? window.__writes.filter(write=>typeof write.pinned==='boolean').length : null;
            if(pinAttempt && window.__holdPinReplies)await new Promise(resolve=>window.__pinReplies.push(resolve));
            if((pinAttempt && window.__failPinAt===pinAttempt)||(window.__failReads&&body.read))return Response.json({ok:false},{status:500});
            if(!pinAttempt || !window.__holdPinReplies)await new Promise(resolve=>setTimeout(resolve,20));
            let saved;
            setRows(current=>current.map(row=>row.id===id?(saved={...row,...body,readAt:body.read?new Date().toISOString():row.readAt}):row));
            await new Promise(resolve=>setTimeout(resolve,0));
            return Response.json({ok:true,conversation:saved});
          };
          window.__ready=true;
        },[]);
        return <TooltipProvider><main style={{display:"flex",gap:32,padding:32,minHeight:"100vh"}} className="bg-[var(--ui-bg-page)] text-[var(--ui-text-primary)]"><nav aria-label=${JSON.stringify(locale==='ro'?'Conversații':locale==='ar'?'المحادثات':'Conversations')} style={{width:320,flexShrink:0}}>{[true,false].map(pinned=><div key={String(pinned)} data-section={pinned?"pinned":"active"}>{rows.filter(row=>row.pinned===pinned).map(row=><ConversationRow key={row.id} conversation={row} conversations={rows} workspace={workspace} workspaceId="workspace" isActive={active===row.id} isRouteActive={active===row.id} isRunning={false} isRecentlyCompleted={false} isAwaitingApproval={false} rovingTabIndex={0}/>)}</div>)}</nav><div style={{maxWidth:760,flex:1}}>{inline?<CodevalancheDesktopSettingsComposerSection settings={prefs} isSaving={saving} canSave={true} onChange={next=>queueTitle(next.conversationTitleInstructions??"")}/>:null}<Dialog open={dialogOpen} onOpenChange={setDialogOpen}><DialogContent><DialogTitle>Preferences</DialogTitle><CodevalancheDesktopSettingsComposerSection settings={prefs} isSaving={saving} canSave={true} onChange={next=>queueTitle(next.conversationTitleInstructions??"")}/></DialogContent></Dialog></div></main></TooltipProvider>}
      createRoot(document.getElementById('root')).render(<App/>);`,
  }, { viewport:{width:1200,height:760} })
}

test('focused conversation toggles pin with Ctrl+Shift+P, supports rapid gestures and announces its state', async t => {
  const {page,errors}=await mount(t)
  const row=page.locator('[data-codevalanche-sidebar-row="chat-0"]')
  await row.focus();await page.keyboard.press('Control+Shift+P')
  await page.waitForFunction(()=>window.__writes.length===1,{},{timeout:2000,polling:50})
  assert.equal(await page.evaluate(()=>window.__writes[0].pinned),true)
  assert.match(await row.getAttribute('aria-keyshortcuts')??'',/Control\+Shift\+P/)
  await page.keyboard.press('Control+Shift+P');await page.keyboard.press('Control+Shift+P')
  await page.waitForFunction(()=>window.__writes.length===3,{},{timeout:3000,polling:50})
  assert.deepEqual(await page.evaluate(()=>window.__writes.map(x=>x.pinned)),[true,false,true])
  assert.equal(await row.getAttribute('aria-current'),null)
  // The last save settles after the third write is sent; focus is back on the row once it has.
  await row.evaluate(el=>new Promise(done=>{const check=()=>el.isConnected&&el===document.activeElement?done(null):setTimeout(check,20);check();setTimeout(done,1500)})).catch(()=>{})
  assert.equal(await row.evaluate(el=>el===document.activeElement),true)
  assert.deepEqual(errors,[])
})

test('naming instruction is a labelled common input and edits the real settings value', async t => {
  const {page}=await mount(t)
  const field=page.getByRole('textbox',{name:'How conversations are named'})
  await field.fill('scurt, în română',{timeout:2000})
  await field.press('Tab')
  // The title save is queued and lands after the next render.
  await page.waitForFunction(()=>window.__prefs.conversationTitleInstructions==='scurt, în română',{},{timeout:2000,polling:50}).catch(()=>{})
  assert.equal(await page.evaluate(()=>window.__prefs.conversationTitleInstructions),'scurt, în română')
  assert.equal(await page.locator('button:disabled').count(),0)
})

for(const locale of ['en','ro','ar'])for(const theme of ['light','dark'])test(`real conversation rows and naming preference: ${locale}/${theme}`,async t=>{
  const {page,errors}=await mount(t,locale,theme)
  await page.getByRole('textbox').last().fill(locale==='ro'?'scurt, în română':locale==='ar'?'قصيرة، بالعربية':'short, in English',{timeout:2000})
  await page.getByRole('textbox').last().press('Tab')
  await page.locator('[data-codevalanche-sidebar-row="chat-0"]').click({button:'right'})
  await page.getByRole('menuitem',{name:locale==='ro'?'Fixează conversația':locale==='ar'?'تثبيت المحادثة':'Pin chat',exact:true}).waitFor({state:'visible',timeout:2000})
  await page.keyboard.press('Escape')
  await page.mouse.move(1150,700)
  await page.getByRole('textbox').last().focus()
  await page.getByTestId('conversation-row-hover-preview').waitFor({state:'hidden'})
  const axe=await new AxeBuilder({page}).include('main').withTags(['wcag2a','wcag2aa','wcag21aa']).analyze()
  assert.deepEqual(axe.violations.map(x=>({id:x.id,nodes:x.nodes.map(n=>n.target)})),[])
  if(process.env.ASTRA100_EVIDENCE==='1'){await fs.mkdir('audit/ASTRA-100',{recursive:true});await page.screenshot({path:`audit/ASTRA-100/${locale}-${theme}.png`});await fs.writeFile(`audit/ASTRA-100/${locale}-${theme}-axe.json`,JSON.stringify({violations:axe.violations,incomplete:axe.incomplete.map(x=>({id:x.id,impact:x.impact})),passes:axe.passes.length},null,2))}
  assert.deepEqual(errors,[])
})

test('naming keeps a local draft and commits once on blur instead of saving every keystroke', async t => {
  const {page}=await mount(t)
  const field=page.getByRole('textbox',{name:'How conversations are named'})
  await field.pressSequentially('short, in Romanian')
  assert.deepEqual(await page.evaluate(()=>window.__prefWrites),[])
  assert.equal(await field.inputValue(),'short, in Romanian')
  await field.press('Enter')
  await page.waitForFunction(()=>window.__prefs.conversationTitleInstructions==='short, in Romanian',{},{timeout:2000,polling:50}).catch(()=>{})
  assert.equal(await page.evaluate(()=>window.__prefWrites.length),1)
  assert.equal(await page.evaluate(()=>window.__prefs.conversationTitleInstructions),'short, in Romanian')
})

test('a failed automatic read restores the unread mark and can retry when focus returns', async t => {
  const {page}=await mount(t)
  await page.evaluate(()=>{window.__failReads=true;Object.defineProperty(document,'hasFocus',{value:()=>true,configurable:true});window.__select('chat-0')})
  await page.waitForFunction(()=>window.__writes.some(body=>body.read))
  const row=page.locator('[data-codevalanche-sidebar-row="chat-0"]')
  await row.getByRole('img',{name:'Unread conversation'}).waitFor({state:'visible',timeout:2000})
  await page.evaluate(()=>{window.__failReads=false;window.dispatchEvent(new Event('focus'))})
  await page.waitForFunction(()=>window.__rows[0].readAt!==null,{},{timeout:3000})
})

test('archived conversations do not offer an ineffective pin action', async t => {
  const {page}=await mount(t)
  await page.evaluate(()=>window.__setRows(rows=>rows.map(row=>({...row,archived:true}))))
  const row=page.locator('[data-codevalanche-sidebar-row="chat-0"]')
  await row.click({button:'right'})
  await page.getByRole('menuitem',{name:'Rename chat',exact:true}).waitFor()
  assert.equal(await page.getByRole('menuitem',{name:'Pin chat',exact:true}).count(),0)
  await page.keyboard.press('Escape');await row.focus();await page.keyboard.press('Control+Shift+P')
  assert.deepEqual(await page.evaluate(()=>window.__writes),[])
})

test('context-menu pin followed quickly by keyboard unpin sends opposite values', async t => {
  const {page}=await mount(t)
  await requestPinThenKeyboardUnpin(page)
  await releasePinThenUnpin(page)
  assert.deepEqual(await page.evaluate(()=>window.__writes.map(body=>body.pinned)),[true,false])
  await page.waitForFunction(()=>window.__rows.find(row=>row.id==='chat-0')?.pinned===false,{},{timeout:3000})
})

async function requestPinThenKeyboardUnpin(page: import('@playwright/test').Page, failUnpin = false) {
  await page.evaluate(fail => {
    window.__holdPinReplies = true
    if (fail) window.__failPinAt = 2
  }, failUnpin)
  const row=page.locator('[data-codevalanche-sidebar-row="chat-0"]')
  const actions=row.locator('..')
  await row.click({button:'right'})
  await page.getByRole('menuitem',{name:'Pin chat',exact:true}).click()
  await page.getByRole('menu').waitFor({state:'hidden',timeout:3000})
  await actions.getByTestId('conversation-row-unpin').waitFor({state:'attached',timeout:3000})
  await row.focus()
  assert.equal(await row.evaluate(element=>element===document.activeElement),true)
  await page.keyboard.press('Control+Shift+P')
  await actions.getByTestId('conversation-row-pin').waitFor({state:'attached',timeout:3000})
  assert.equal(await page.evaluate(()=>window.__pinReplies.length),1)
}

async function releasePinThenUnpin(page: import('@playwright/test').Page) {
  const before = await page.evaluate(() => {
    const count = window.__refreshes
    window.__pinReplies[0]()
    return count
  })
  await page.waitForFunction(count=>window.__pinReplies.length===2&&window.__refreshes>count&&window.__rows.find(row=>row.id==='chat-0')?.pinned===true,
    before,{timeout:3000})
  await page.evaluate(()=>window.__pinReplies[1]())
}

test('keyboard focus follows a conversation moved from its original section into pinned', async t => {
  const {page}=await mount(t)
  const row=page.locator('[data-codevalanche-sidebar-row="chat-0"]')
  await row.focus();await page.keyboard.press('Control+Shift+P')
  await page.waitForFunction(()=>!!document.querySelector('[data-section="pinned"] [data-codevalanche-sidebar-row="chat-0"]'))
  await page.waitForFunction(()=>document.activeElement?.getAttribute('data-codevalanche-sidebar-row')==='chat-0',{},{timeout:2000})
  await page.keyboard.press('Control+Shift+P')
  await page.waitForFunction(()=>!!document.querySelector('[data-section="active"] [data-codevalanche-sidebar-row="chat-0"]'))
  await page.waitForFunction(()=>document.activeElement?.getAttribute('data-codevalanche-sidebar-row')==='chat-0',{},{timeout:2000})
})

test('pinning with the mouse does not keep hover actions visible on the moved card', async t => {
  const {page,errors}=await mount(t)
  const row=page.locator('[data-section="active"] [data-codevalanche-sidebar-row="chat-0"]')
  const card=row.locator('..')
  await row.hover()
  await card.getByTestId('conversation-row-pin').click()
  await page.waitForFunction(()=>!!document.querySelector('[data-section="pinned"] [data-codevalanche-sidebar-row="chat-0"]'))
  await page.waitForFunction(()=>window.__rows.find(row=>row.id==='chat-0')?.pinned===true)
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  await page.mouse.move(1150,700)
  await page.waitForFunction(()=>{
    const row=document.querySelector('[data-section="pinned"] [data-codevalanche-sidebar-row="chat-0"]')
    const actions=row?.parentElement?.querySelector('[data-testid="conversation-row-menu"]')
    return !!row && !!actions && getComputedStyle(actions).opacity==='0'
  },{},{timeout:3000})
  assert.deepEqual(errors,[])
})

test('Escape dismissal flushes the naming draft even while another setting is saving', async t => {
  const {page}=await mount(t)
  await page.evaluate(()=>{window.__setSaving(true);window.__openPrefsDialog()})
  const dialog=page.getByRole('dialog')
  await dialog.getByRole('textbox',{name:'How conversations are named'}).fill('scurt, în română')
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await page.evaluate(()=>window.__prefWrites.length),0)
  await page.evaluate(()=>window.__setSaving(false))
  await page.waitForFunction(()=>window.__prefWrites.length===1)
  assert.equal(await page.evaluate(()=>window.__prefWrites.at(-1)?.conversationTitleInstructions),'scurt, în română')
  await page.evaluate(()=>window.__openPrefsDialog())
  assert.equal(await page.getByRole('dialog').getByRole('textbox',{name:'How conversations are named'}).inputValue(),'scurt, în română')
})

test('a failed unpin restores the last committed pin after mixed rapid gestures', async t => {
  const {page}=await mount(t)
  await requestPinThenKeyboardUnpin(page,true)
  await releasePinThenUnpin(page)
  await page.getByRole('alert').waitFor({timeout:3000})
  assert.equal(await page.locator('[data-section="pinned"] [data-codevalanche-sidebar-row="chat-0"]').count(),1)
  assert.equal(await page.locator('[data-section="active"] [data-codevalanche-sidebar-row="chat-0"]').count(),0)
})
