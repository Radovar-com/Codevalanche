// "Record my app" under an answer, through the real transcript rows and the real chat message.
// The saved answer of a native run names no files and has another id than the streamed one:
// the offer follows the run, and its files come from the turn's journal.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const bundle = () => buildCodevalancheChromiumBundle({
  stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr";',
  },
  entry: `
  import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
  import {CodevalancheStudioTranscriptTurnRows as Rows} from '@/app/studio/_components/transcript/CodevalancheStudioTranscriptTurnRows';
  import {takeCodevalancheStudioBrowserOpenRequests as take} from '@/app/studio/_components/codevalancheStudioBrowserOpenRequest';
  window.__reads=[];window.__journal={};window.codevalancheDesktop={enabled:true,platform:'windows'};
  window.fetch=async url=>{const at=new URL(url,'http://studio.test');
    if(!at.pathname.endsWith('/agent-turns'))return Response.json({},{status:404});
    const run=at.searchParams.get('runId'),{changes,status='complete'}=window.__journal[run],summary=at.searchParams.get('view')==='summary';
    window.__reads.push(run+(summary?':summary':':files'));
    const counts={created:0,modified:0,deleted:0,renamed:0};for(const c of changes)counts[c.kind]++;
    return Response.json(summary?{ok:true,needsRestore:false,summary:{status,counts}}:{ok:true,turn:{id:run,status,createdAtMs:1,updatedAtMs:2,changes}})};
  const root=createRoot(document.getElementById('root')),at='2026-12-29T10:00:00.000Z',body='Done. Open http://127.0.0.1:4173/ to see it.';
  const input={conversationId:'c1',selectedWorkspace:{id:'w1'},collapsedChangedFilesByMessageId:{},agentLoopHistory:[],desktopAgentRunHistory:[],pendingPromptAttachments:[],aiReviewDecisions:{},aiReviewComments:{}};
  const own=run=>'desktop-run-assistant:'+run;
  window.__live=(run,status='responding')=>show({id:own(run),role:'assistant',body,runId:run,localEntry:{id:own(run),role:'assistant',title:'',body,runId:run,status,createdAt:at}});
  window.__saved=run=>show({id:'message:'+own(run),role:'assistant',body,runId:run,serverEntry:{id:'message:'+own(run),kind:'agent',title:'',body,status:'success',relatedId:run,changedPaths:[],changedFiles:[],changedFileDiffs:[],createdAt:at}});
  function show(turn){flushSync(()=>root.render(<Rows turns={[turn]} input={input} conversationKey="c1" chatTranscriptSurfaceId="s" handleQuoteSelection={()=>{}} openAttachmentPreview={()=>{}}
    studioTranslator={{t:k=>k,locale:'en',formattingLocale:'en'}} transcriptOriginLabelByEntryId={new Map()} transcriptOriginPresentation={{dividers:new Map()}}/>))}
  window.__asked=()=>take('w1',Date.now(),'c1').filter(r=>r.record).map(({url,record})=>({url,record}));window.__ready=true;`,
})

/** What an answer starts by itself is over: the page made no new request and drew nothing for several frames. */
const settled = (page: any) => page.evaluate(async () => {
  const w = window as any
  for (let quiet = 0, seen = ""; quiet < 20;) {
    await new Promise(done => requestAnimationFrame(done))
    const now = [w.__reads.length, w.__opens, document.body.innerHTML.length].join()
    quiet = now === seen ? quiet + 1 : 0
    seen = now
  }
})

test("a native run that wrote a page and named its address offers to record it, after its answer is saved", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle(), { language: "en", theme: "dark" })
  const offer = page.getByTestId("studio-record-app-suggestion")
  const answer = async (run: string, journal: object, streamed = true) => {
    await page.evaluate(([run, journal, streamed]) => {
      const w = window as any
      w.__journal[run as string] = journal
      if (streamed) w.__live(run)
    }, [run, journal, streamed] as const)
    assert.equal(await offer.count(), 0, "not while it is being written")
    await page.evaluate(run => (window as any).__saved(run), run)
    await page.waitForFunction(run => (window as any).__reads.includes(run + ":summary"), run)
    await settled(page)
  }
  await answer("page", { changes: [{ kind: "created", path: "index.html" }] })
  await offer.waitFor()
  await offer.click() // the preview had already opened by itself, without the recording controls
  assert.deepEqual(await page.evaluate(() => (window as any).__asked()), [{ url: "http://127.0.0.1:4173/", record: true }])

  for (const platform of ["linux", "macos"]) {
    await page.evaluate(platform => { (window as any).codevalancheDesktop.platform = platform }, platform)
    await answer(platform, { changes: [{ kind: "created", path: "index.html" }] })
    assert.equal(await offer.count(), 0, "not where the Browser pane cannot record")
  }
  await page.evaluate(() => { (window as any).codevalancheDesktop.platform = "windows" })
  await answer("notes", { changes: [{ kind: "modified", path: "notes.md" }, { kind: "deleted", path: "old.html" }] })
  assert.equal(await offer.count(), 0, "no page was written")
  await answer("undone", { status: "undone", changes: [{ kind: "created", path: "index.html" }] })
  assert.equal(await offer.count(), 0, "the page was taken back")
  await answer("reopened", { changes: [{ kind: "created", path: "index.html" }] }, false)
  assert.equal(await offer.count(), 0, "an old answer never offers it")
  assert.equal(await page.evaluate(() => (window as any).__reads.includes("reopened:files")), false, "and never asks for its files")
})

test("a finished answer opens its address once, though saving it gives it another id", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle(), { language: "en", theme: "dark" })
  await page.evaluate(() => { const w = window as any; w.__journal.once = { changes: [] }; w.__opens = 0
    w.addEventListener("codevalanche:studio-browser-open-request", () => w.__opens++); w.__live("once") })
  await page.evaluate(() => (window as any).__live("once", "completed"))
  await page.waitForFunction(() => (window as any).__opens > 0)
  await page.evaluate(() => (window as any).__saved("once"))
  await settled(page)
  assert.equal(await page.evaluate(() => (window as any).__opens), 1)
})
