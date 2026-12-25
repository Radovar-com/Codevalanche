import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test, { after } from "node:test"
import { chromium, expect, type Browser, type Page } from "@playwright/test"
import { CODEVALANCHE_LOCALE_BUNDLE_EN } from "../../lib/localization/bundles/en.ts"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const box = `const React=require('react'); const Box=p=>React.createElement('div',null,p.children);`
const stubsByModule = {
  "components/ui/button": `const React=require('react'); exports.Button=({children,variant,size,...p})=>React.createElement('button',p,children);`,
  "components/ui/search-field": `const React=require('react'); exports.SearchField=({onValueChange,...p})=>React.createElement('input',{...p,onChange:e=>onValueChange(e.target.value)});`,
  "components/ui/select": `${box} const C=React.createContext({}); exports.Select=p=>React.createElement(C.Provider,{value:p},p.children); exports.SelectTrigger=Box;exports.SelectValue=()=>null;exports.SelectContent=Box;exports.SelectItem=p=>{const c=React.useContext(C);return React.createElement('button',{'data-filter':p.value,onClick:()=>c.onValueChange(p.value)},p.children)};`,
  "components/ui/alert-dialog": `${box} exports.AlertDialog=p=>p.open?React.createElement('div',{role:'alertdialog'},p.children):null;for(const k of ['AlertDialogContent','AlertDialogHeader','AlertDialogFooter'])exports[k]=Box;exports.AlertDialogTitle=p=>React.createElement('h2',null,p.children);exports.AlertDialogDescription=p=>React.createElement('p',null,p.children);`,
  "lib/utils": `exports.cn=(...v)=>v.filter(Boolean).join(' ');`,
  "lib/ui/interaction-styles": `exports.PLATFORM_FOCUS_RING_CLASS='';`,
  "lib/localization/codevalancheTimeFormat": `exports.formatCodevalancheDateTime=v=>v;`,
  "lib/localization/codevalancheLocalizationRuntime": `const messages=${JSON.stringify(CODEVALANCHE_LOCALE_BUNDLE_EN.messages)}; const state={presentation:{},translator:{t:(key,values={})=>{let s=messages[key]||key;if(typeof s!=='string')s=s.other;for(const [k,v]of Object.entries(values))s=s.split('{'+k+'}').join(v);return s}}};exports.useCodevalancheLocalization=()=>state; exports.useCodevalancheTextDirection=()=>"ltr";`,
  "app/studio/settings/_components/CodevalancheDesktopSettingsArchiveAutomationSection":
    "const React=require('react');exports.CodevalancheDesktopSettingsArchiveAutomationSection=p=>React.createElement('button',{'data-testid':'refresh-archive',onClick:p.onArchiveChanged},'refresh');",
  // These independent sections make their own requests and have focused tests.
  "app/studio/settings/_components/disk-cleanup/CodevalancheDiskCleanupSection": "exports.CodevalancheDiskCleanupSection=()=>null;",
  "app/studio/settings/_components/storage/CodevalancheStorageSection": "exports.CodevalancheStorageSection=()=>null;",
  "app/studio/settings/_components/storage/CodevalancheDiskSpaceSection": "exports.CodevalancheDiskSpaceSection=()=>null;",
}

let browser: Browser | undefined
let script: Promise<string> | undefined
after(async () => { await browser?.close() })

// Keep routes, archive data and renderer errors local to each scenario.
async function withArchivePage(run: (page: Page) => Promise<void>) {
  browser ??= await chromium.launch({ headless: true })
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.stack || error.message))
  try {
    await run(page)
  } finally {
    await page.close()
  }
  assert.deepEqual(errors, [], "the mounted archive must not throw")
}

function bundle() {
  return script ??= buildCodevalancheChromiumBundle({
    stubsByModule,
    entry: [
      'import React from "react"',
      'import { createRoot } from "react-dom/client"',
      'import { CodevalancheAppArchiveSection } from "@/app/studio/settings/_components/CodevalancheAppArchiveSection"',
      'globalThis.mount = workspaces => createRoot(document.getElementById("root")).render(<CodevalancheAppArchiveSection workspaces={workspaces} archiveSettings={{}} onArchiveSettingsChange={() => true} />)',
    ].join("\n"),
  })
}
const workspaces=[{id:'ws-a',name:'Alpha',rootDir:'C:/projects/alpha'},{id:'ws-b',name:'Beta',rootDir:'C:/projects/beta'}]
const entries=workspaces.flatMap(w=>[1,2].map(i=>({workspace:{...w,removedFromRegistry:false},conversation:{workspaceId:w.id,id:`c${i}`,title:`${w.name} ${i}`,archived:true,updatedAt:'2026-10-01T00:00:00.000Z'}})))
test("mounted archive scopes selection, confirms deletion, preserves failed rows and removes Details", async () => {
  await withArchivePage(async page => {
    const requests: Record<string, unknown>[]=[]
    let catalog=entries
    let partial=true
    await page.route('http://archive.test/**',async route=>{
      if(route.request().url().includes('/api/')) {
        if(route.request().method()==='DELETE') {
          const body=route.request().postDataJSON() as Record<string, unknown>;requests.push(body)
          return route.fulfill({json:{ok:true,deleted:partial?[{workspaceId:'ws-a',conversationId:'c1'}]:body.conversationIds,failed:partial?[{workspaceId:'ws-a',conversationId:'c2'}]:[]}})
        }
        return route.fulfill({json:{ok:true,entries:catalog,failedWorkspaceIds:[],nextCursor:null,projects:[]}})
      }
      return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'})
    })
    await page.goto('http://archive.test/')
    await page.addScriptTag({content:await bundle()})
    await page.evaluate(`mount(${JSON.stringify(workspaces)})`)
    const alphaFirst = page.getByRole('checkbox', { name: 'Alpha 1' })
    await alphaFirst.waitFor()
    assert.equal(await alphaFirst.getAttribute('data-slot'), 'checkbox')
    await alphaFirst.press('Space')
    assert.equal(await alphaFirst.isChecked(), true)
    await alphaFirst.press('Space')
    assert.equal(await alphaFirst.isChecked(), false)
    assert.equal(await page.locator('details').count(),0,'Details is removed')
    const alpha=page.getByTestId('codevalanche-app-archive-group-ws-a')
    const groupDisclosure = alpha.locator("button[aria-expanded]:not([aria-haspopup])")
    await page.addStyleTag({ content: readFileSync(new URL("../../app/styles/ui-tokens.css", import.meta.url), "utf8") })
    await page.addStyleTag({ content: ":root { --ui-bg-surface-hover: rgb(230, 238, 242); } .dark { --ui-bg-surface-hover: rgb(36, 44, 48); }" })
    await groupDisclosure.hover()
    await expect(groupDisclosure).toHaveCSS("background-color", "rgb(230, 238, 242)")
    await page.evaluate(() => document.documentElement.classList.add("dark"))
    await expect(groupDisclosure).toHaveCSS("background-color", "rgb(36, 44, 48)")
    await alpha.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem',{name:'Select all',exact:true}).click()
    assert.equal(await page.getByRole('checkbox',{checked:true}).count(),2)
    await page.getByRole('checkbox',{name:'Beta 1'}).check()
    assert.equal(await page.getByRole('checkbox',{checked:true}).count(),1,'selecting another project replaces the scope')
    await alpha.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem',{name:'Select all',exact:true}).click()
    await page.getByRole('button',{name:'Delete selected',exact:true}).click()
    await page.getByRole('alertdialog').waitFor()
    assert.match(await page.getByRole('alertdialog').innerText(),/Alpha[\s\S]*cannot be undone/)
    await page.getByRole('button',{name:'Cancel',exact:true}).click()
    assert.equal(requests.length,0,'cancelling writes nothing')
    await page.getByRole('button',{name:'Delete selected',exact:true}).click()
    await page.getByRole('alertdialog').getByRole('button',{name:'Delete',exact:true}).click()
    await page.getByRole('alert').waitFor()
    assert.equal(await page.getByRole('checkbox',{name:'Alpha 1'}).count(),0)
    assert.equal(await page.getByRole('checkbox',{name:'Alpha 2',checked:true}).count(),1)
    assert.deepEqual(requests[0],{projectId:'ws-a',conversationIds:[{workspaceId:'ws-a',conversationId:'c1'},{workspaceId:'ws-a',conversationId:'c2'}]})
    await alpha.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem',{name:'Delete project archive',exact:true}).click()
    assert.match(await page.getByRole('alertdialog').innerText(),/all 1 archived conversations[\s\S]*Active conversations and project files are preserved/)
    await page.getByRole('button',{name:'Cancel',exact:true}).click()
    partial=false
    await alpha.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem',{name:'Delete project archive',exact:true}).click()
    await page.getByRole('alertdialog').getByRole('button',{name:'Delete',exact:true}).click()
    await alpha.waitFor({state:'detached'})
    assert.deepEqual(requests[1],{projectId:'ws-a',conversationIds:[{workspaceId:'ws-a',conversationId:'c2'}]})
    const beta=page.getByTestId('codevalanche-app-archive-group-ws-b')
    await beta.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem',{name:'Select all',exact:true}).click()
    catalog=entries.filter(entry=>entry.workspace.id==='ws-b'&&entry.conversation.id==='c1')
    await page.getByRole('button',{name:/Settings.*Auto-archive.*Storage/}).click()
    await page.getByTestId('refresh-archive').click()
    await page.getByRole('button',{name:/Back.*Archived chats/}).click()
    await page.getByRole('checkbox',{name:'Beta 2'}).waitFor({state:'detached'})
    assert.equal(await page.getByRole('checkbox',{checked:true}).count(),1,'refresh prunes a disappeared selected row')
  })
})

// Owner, 11 Oct 2026: every archived row is deletable, an active project's
// General included; only a refusal that can pass (here a run still going)
// keeps a row, and it reads as "try again" (replaces the 4ac9add07 message
// "General stays while its project is active").
test("mounted archive deletes a General in removed and active projects, keeps a running row with a retry, and labels only real restores", async () => {
  await withArchivePage(async page => {
    // The owner's report: a removed project whose folder is gone, listed with
    // its archived "General" (the default conversation, no archive record).
    const general=(id:string,removedFromRegistry:boolean)=>({workspace:{id,name:id,rootDir:`C:/gone/${id}`,removedFromRegistry},conversation:{workspaceId:id,id:'default',title:'General',archived:true,updatedAt:'2026-07-19T06:19:32.307Z'}})
    const catalog=[general('agent-proof-zcode-20260719',true),general('ws-live',false)]
    const gate: { release?: () => void } = {}
    const requests: { projectId: string; conversationIds: { workspaceId: string; conversationId: string }[] }[]=[]
    await page.route('http://archive.test/**',async route=>{
      const request=route.request()
      if(!request.url().includes('/api/')) return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'})
      if(request.method()==='PATCH') return route.fulfill({status:500,json:{ok:false,error:'boom'}})
      if(request.method()!=='DELETE') return route.fulfill({json:{ok:true,entries:catalog,failedWorkspaceIds:[],nextCursor:null,projects:[]}})
      const body=request.postDataJSON() as (typeof requests)[number];requests.push(body)
      await new Promise<void>(resolve=>{gate.release=resolve})
      // The active project's first delete meets a run still going; the retry deletes it.
      const refused=body.projectId==='ws-live'&&requests.filter(entry=>entry.projectId==='ws-live').length===1
      return route.fulfill({json:refused
        ?{ok:true,deleted:[],failed:body.conversationIds.map(ref=>({...ref,reason:'running'}))}
        :{ok:true,deleted:body.conversationIds,failed:[]}})
    })
    const waitForDelete = (count: number) => expect.poll(
      () => ({ received: requests.length, pending: Boolean(gate.release) }),
      { message: "the archive must send the expected delete request and wait for its response" },
    ).toEqual({ received: count, pending: true })
    await page.goto('http://archive.test/')
    await page.addScriptTag({content:await bundle()})
    await page.evaluate(`mount(${JSON.stringify([{id:'ws-live',name:'ws-live',rootDir:'C:/projects/live'}])})`)
    const removed=page.getByTestId('codevalanche-app-archive-group-agent-proof-zcode-20260719')
    await removed.getByRole('checkbox',{name:'General'}).waitFor()
    assert.match(await removed.innerText(),/Project unavailable/)
    await removed.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem',{name:'Delete project archive',exact:true}).click()
    await page.getByRole('alertdialog').getByRole('button',{name:'Delete',exact:true}).click()
    await waitForDelete(1)
    assert.equal(await removed.getByRole('checkbox', { name: 'General' }).isDisabled(), true)
    assert.equal(await page.getByText('Restoring…').count(),0,'a pending delete never labels rows as restoring')
    gate.release!();delete gate.release
    await removed.waitFor({state:'detached'})
    assert.deepEqual(requests[0],{projectId:'agent-proof-zcode-20260719',conversationIds:[{workspaceId:'agent-proof-zcode-20260719',conversationId:'default'}]})
    assert.equal(await page.getByRole('alert').count(),0,'a successful delete shows no error')

    const live=page.getByTestId('codevalanche-app-archive-group-ws-live')
    await live.getByRole('button',{name:'Unarchive',exact:true}).click()
    await page.getByRole('alert').waitFor()
    // The shared ErrorState (Astra 77) carries its own Refresh button inside the alert; the sentence is its paragraph.
    assert.equal(await page.getByRole('alert').locator('p').innerText(),'Could not unarchive. Try again.','an unarchive failure is not reported as a broken archive read')
    await live.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem',{name:'Delete project archive',exact:true}).click()
    await page.getByRole('alertdialog').getByRole('button',{name:'Delete',exact:true}).click()
    await waitForDelete(2)
    gate.release!();delete gate.release
    await page.getByRole('alert').filter({hasText:'could not be deleted'}).waitFor()
    assert.equal(await page.getByRole('alert').locator('p').innerText(),'1 conversations could not be deleted. Try again.')
    assert.equal(await live.getByRole('checkbox',{name:'General'}).count(),1,'the refused row stays listed')
    await live.locator('button[aria-haspopup="menu"]').click()
    await page.getByRole('menuitem',{name:'Delete project archive',exact:true}).click()
    await page.getByRole('alertdialog').getByRole('button',{name:'Delete',exact:true}).click()
    await waitForDelete(3)
    gate.release!()
    await live.waitFor({state:'detached'})
    assert.deepEqual(requests[2],{projectId:'ws-live',conversationIds:[{workspaceId:'ws-live',conversationId:'default'}]},'an active project\'s General is deleted like any other row')
    assert.equal(await page.getByRole('alert').count(),0,'a successful delete clears the error')
  })
})

test("#94: removed projects finish their deletion only on a confirmed click, and each code folder is named as kept", async () => {
  type RemovedRow = { workspaceId: string; name: string; kind: string; codeFolder: string; removedAt: string }
  let projects: RemovedRow[] = [
    { workspaceId: 'cws_old1', name: 'Old one', kind: 'adopted', codeFolder: 'C:/code/old1', removedAt: '2026-09-01T00:00:00.000Z' },
    { workspaceId: 'cws_old2', name: 'Old two', kind: 'in_app_data', codeFolder: 'C:/data/cws_old2', removedAt: '2026-08-01T00:00:00.000Z' },
  ]
  const deletes: { workspaceIds: string[] }[] = []
  await withArchivePage(async page => {
    await page.route('http://archive.test/**', async route => {
      const request = route.request()
      if (!request.url().includes('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
      if (!request.url().includes('/archive/workspaces')) return route.fulfill({ json: { ok: true, entries: [], failedWorkspaceIds: [], nextCursor: null } })
      if (request.method() !== 'DELETE') return route.fulfill({ json: { ok: true, projects } })
      const body = request.postDataJSON() as { workspaceIds: string[] }
      deletes.push(body)
      // One is still running: it is refused and stays listed.
      const deleted = body.workspaceIds.filter((id) => id !== 'cws_old2')
      projects = projects.filter((project) => !deleted.includes(project.workspaceId))
      return route.fulfill({ json: { ok: true, deleted, failed: [{ workspaceId: 'cws_old2', reason: 'running' }] } })
    })
    await page.goto('http://archive.test/')
    await page.addScriptTag({ content: await bundle() })
    await page.evaluate(`mount(${JSON.stringify(workspaces)})`)
    const section = page.getByTestId('codevalanche-app-removed-projects')
    await section.getByText('Old one').waitFor()
    assert.match(await section.innerText(), /Code folder, kept: C:\/code\/old1/u)
    await section.getByRole('button', { name: 'Delete all', exact: true }).click()
    assert.deepEqual(deletes, [], 'nothing is deleted before the confirmation')
    const dialog = page.getByRole('alertdialog')
    assert.match(await dialog.innerText(), /Projects: 2\.[\s\S]*code folders are not touched/u)
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await section.getByText('Projects deleted: 1. Their code folders were kept.').waitFor()
    await section.getByText('Projects not deleted: 1.', { exact: false }).waitFor()
    assert.deepEqual(deletes, [{ workspaceIds: ['cws_old1', 'cws_old2'] }])
    await section.getByText('Old one').waitFor({ state: 'detached' })
    assert.equal(await section.getByText('Old two').count(), 1, 'the refused project stays listed')
  })
})

test("removed projects that could not be read say so, and a failed refresh keeps the rows already shown", async () => {
  let failing = true
  let projects = [
    { workspaceId: 'cws_old1', name: 'Old one', kind: 'adopted', codeFolder: 'C:/code/old1', removedAt: '2026-09-01T00:00:00.000Z' },
    { workspaceId: 'cws_old2', name: 'Old two', kind: 'adopted', codeFolder: 'C:/code/old2', removedAt: '2026-08-01T00:00:00.000Z' },
  ]
  await withArchivePage(async page => {
    await page.route('http://archive.test/**', async route => {
      const request = route.request()
      if (!request.url().includes('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
      if (!request.url().includes('/archive/workspaces')) return route.fulfill({ json: { ok: true, entries: [], failedWorkspaceIds: [], nextCursor: null } })
      if (request.method() === 'DELETE') {
        projects = projects.filter(project => project.workspaceId !== 'cws_old1')
        failing = true
        return route.fulfill({ json: { ok: true, deleted: ['cws_old1'], failed: [] } })
      }
      // The engine's refusal: a failed domain is a 500 with no list.
      return failing ? route.fulfill({ status: 500, json: { ok: false, error: 'archive_failed' } }) : route.fulfill({ json: { ok: true, projects, unlisted: [] } })
    })
    await page.goto('http://archive.test/')
    await page.addScriptTag({ content: await bundle() })
    await page.evaluate(`mount(${JSON.stringify(workspaces)})`)
    const section = page.getByTestId('codevalanche-app-removed-projects')
    await section.getByRole('alert').waitFor({ timeout: 5000 })
    failing = false
    await section.getByRole('button', { name: 'Refresh', exact: true }).click()
    await section.getByText('Old one').waitFor()
    assert.equal(await section.getByRole('alert').count(), 0)
    await section.locator('article', { hasText: 'Old one' }).getByRole('button', { name: 'Delete', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
    await section.getByRole('alert').waitFor()
    assert.equal(await section.getByText('Old two').count(), 1, 'the project that is still there stays listed')
    failing = false
    await section.getByRole('button', { name: 'Refresh', exact: true }).click()
    await section.getByText('Old one').waitFor({ state: 'detached' })
    assert.equal(await section.getByText('Old two').count(), 1)
  })
})

test("CVX-038: an interrupted deletion is named as interrupted on its own row, and Delete finishes it", async () => {
  let projects: Record<string, unknown>[] = [
    { workspaceId: 'cws_cut', name: 'Interrupted', kind: 'in_app_data', codeFolder: 'C:/code/cut', removedAt: '2026-10-15T08:00:00.000Z', cleanupIncomplete: true },
    { workspaceId: 'cws_old', name: 'Ordinary', kind: 'adopted', codeFolder: 'C:/code/old', removedAt: '2026-09-01T00:00:00.000Z' },
  ]
  const deletes: { workspaceIds: string[] }[] = []
  await withArchivePage(async page => {
    await page.route('http://archive.test/**', async route => {
      const request = route.request()
      if (!request.url().includes('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
      if (!request.url().includes('/archive/workspaces')) return route.fulfill({ json: { ok: true, entries: [], failedWorkspaceIds: [], nextCursor: null } })
      if (request.method() !== 'DELETE') return route.fulfill({ json: { ok: true, projects } })
      const body = request.postDataJSON() as { workspaceIds: string[] }
      deletes.push(body)
      projects = projects.filter((project) => !body.workspaceIds.includes(project.workspaceId as string))
      return route.fulfill({ json: { ok: true, deleted: body.workspaceIds, failed: [] } })
    })
    await page.goto('http://archive.test/')
    await page.addScriptTag({ content: await bundle() })
    await page.evaluate(`mount(${JSON.stringify(workspaces)})`)
    const section = page.getByTestId('codevalanche-app-removed-projects')
    await section.getByText('Interrupted', { exact: true }).waitFor()
    const flags = section.getByTestId('codevalanche-app-removed-project-cleanup-incomplete')
    assert.equal(await flags.count(), 1, 'only the interrupted deletion is flagged')
    assert.equal(await flags.innerText(), CODEVALANCHE_LOCALE_BUNDLE_EN.messages['archive.removedProjects.cleanupIncomplete'])
    const interruptedRow = section.locator('article', { hasText: 'Interrupted' })
    assert.match(await interruptedRow.innerText(), /Deletion was interrupted[\s\S]*Code folder, kept: C:\/code\/cut/u)
    assert.doesNotMatch(await section.locator('article', { hasText: 'Ordinary' }).innerText(), /interrupted/iu)
    await interruptedRow.getByRole('button', { name: 'Delete', exact: true }).click()
    assert.deepEqual(deletes, [], 'nothing is deleted before the confirmation')
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
    await section.getByText('Interrupted', { exact: true }).waitFor({ state: 'detached' })
    assert.deepEqual(deletes, [{ workspaceIds: ['cws_cut'] }])
    assert.equal(await section.getByText('Ordinary', { exact: true }).count(), 1)
  })
})

test("owner 17 Oct 2026: the projects the sidebar skips are not listed in App Archive, and nothing is requested beyond the read", async () => {
  const unlisted = [
    { workspaceId: 'cws_gone', name: 'snake-arcade', kind: 'folder_missing', path: 'C:/Users/owner/Desktop/snake-arcade', reason: null, since: '2026-10-12T09:00:00.000Z' },
    { workspaceId: 'cws_bad', name: 'Unreadable', kind: 'unreadable', path: 'C:/data/cws_bad', reason: "UNKNOWN: unknown error, lstat 'C:/data/cws_bad/.creator'", since: '2026-10-11T09:00:00.000Z' },
  ]
  await withArchivePage(async page => {
    const methods: string[] = []
    await page.route('http://archive.test/**', async route => {
      const request = route.request()
      if (!request.url().includes('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
      if (!request.url().includes('/archive/workspaces')) return route.fulfill({ json: { ok: true, entries: [], failedWorkspaceIds: [], nextCursor: null } })
      methods.push(request.method())
      return route.fulfill({ json: { ok: true, projects: [], unlisted } })
    })
    await page.goto('http://archive.test/')
    await page.addScriptTag({ content: await bundle() })
    await page.evaluate(`mount(${JSON.stringify(workspaces)})`)
    await page.getByTestId('codevalanche-app-archive').waitFor()
    await page.getByText('Nothing is archived.', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('codevalanche-app-unlisted-projects').count(), 0, 'no hidden-projects list')
    assert.equal(await page.getByText('Projects hidden from the sidebar').count(), 0)
    assert.equal(await page.getByText('snake-arcade').count(), 0)
    assert.equal(await page.getByTestId('codevalanche-app-removed-projects').count(), 0, 'no removed projects: no removed list')
    assert.deepEqual(methods, ['GET'], 'one request, nothing deleted')
  })
})


