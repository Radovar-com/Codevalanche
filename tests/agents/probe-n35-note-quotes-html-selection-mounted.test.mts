// N35: words selected in a compared result are quoted in the note to its agent. For an HTML
// result the page sits in its own closed frame, so the selection made there must be asked of
// that frame; today the note starts without it and nothing says so.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { buildCodevalancheLiveVisualFrameResponseHeaders } from "../../lib/desktop/codevalancheDesktopLiveVisualFrame.ts"
import { buildCodevalanchePageFrameShellDocument, CODEVALANCHE_PAGE_FRAME_ROUTE } from "../../lib/desktop/codevalancheDesktopPageFrame.ts"

const origin = "http://codevalanche-component.test"

async function noteAfterSelecting(t: any, path: string, content: string) {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/navigation": "exports.useRouter=()=>({push(){}})",
      "next/dynamic": "const React=require('react');exports.__esModule=true;exports.default=load=>{const C=React.lazy(()=>load().then(c=>({default:c})));return p=>React.createElement(React.Suspense,{fallback:null},React.createElement(C,p))}",
    },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioTeamContext": "exports.useCodevalancheStudioTeam=()=>({team:{rows:[]}})" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioAnswerSources as Sources} from '@/app/studio/_components/CodevalancheStudioAnswerSources';
      import {CodevalancheStudioArtifactsPane as Pane} from '@/app/studio/_components/CodevalancheStudioArtifactsPane';
      import {CodevalancheStudioArtifactsProvider as Provider} from '@/app/studio/_components/CodevalancheStudioArtifactsContext';
      const at=Date.parse('2026-12-22T10:00:00Z'),path=${JSON.stringify(path)},content=${JSON.stringify(content)};
      const row=conversationId=>({path,conversationId,agent:'codex',createdAt:'2026-12-22T10:00:00Z',missing:false,modifiedAt:'2026-12-22T10:00:00Z',size:20,fromAgentCopy:true});
      window.fetch=async url=>{const address=new URL(String(url?.url??url),location.origin),query=address.searchParams;
        if(address.pathname.endsWith('/artifact-versions'))return query.get('view')?new Response(content):Response.json({ok:true,workspaceId:'w1',path,missing:false,size:20,modifiedAtMs:at,current:'v1',versions:[{digest:'v1',atMs:at,turn:'t1'}],asked:{text:null,messageId:null}});
        if(address.pathname.endsWith('/artifacts'))return Response.json({ok:true,workspaceId:'w1',documents:[row('chat-a'),row('chat-b')],pages:[],boards:[],canOpenExternally:true});
        return Response.json({ok:false},{status:503})};
      const names=[['a','Light'],['b','Dark']];
      const surface={workspaceId:'w1',conversationId:'coord',refresh(){},openThread(){},overview:{tasks:names.map(([id,title])=>({assignmentId:'task-'+id,assignmentRevision:1,conversationId:'chat-'+id,title})),
        answerSources:[{runId:'both',sources:names.map(([id,title])=>({agentId:id,conversationId:'chat-'+id,title,event:'finished',atMs:at}))}]}};
      function App(){const [pane,setPane]=React.useState(false);return <Context.Provider value={surface}><Provider workspaceId="w1" workspaceRoot="/repo" conversationId="coord" visible={pane} paneOpen={pane} onOpen={()=>setPane(true)} onShowInFiles={()=>{}}>
        <div style={{height:'100vh',display:'flex',flexDirection:'column'}}><Sources runId="both"/>{pane?<div style={{flex:1,minHeight:0,display:'flex',flexDirection:'column'}}><Pane controls={null}/></div>:null}</div></Provider></Context.Provider>}
      window.show=()=>createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
  }), { origin, viewport: { width: 1000, height: 820 }, initialCss: await motionRegressionCss() })
  page.setDefaultTimeout(10_000)
  await page.route(origin + CODEVALANCHE_PAGE_FRAME_ROUTE, route => route.fulfill({
    headers: buildCodevalancheLiveVisualFrameResponseHeaders(), body: buildCodevalanchePageFrameShellDocument() }))
  await page.evaluate("window.show()")
  await page.getByTestId("answer-compare-variants").click()
  const side = page.getByTestId("result-body-a")
  const html = path.endsWith(".html")
  const words = html ? side.locator("iframe").contentFrame().getByText("Quarterly") : side.getByText("Quarterly")
  await words.dblclick({ position: { x: 15, y: 10 } })
  const chosen = () => String(getSelection()).trim()
  assert.equal(html ? await words.evaluate(chosen) : await page.evaluate(chosen), "Quarterly", "control: the word is selected")
  await page.getByTestId("result-note-start").click()
  const note = page.getByTestId("result-note")
  await note.waitFor()
  await note.locator("blockquote").first().waitFor()
  return (await note.locator("blockquote").allTextContents()).map(text => text.trim())
}

test("control: words selected in a text result are quoted in the note", async t => {
  assert.deepEqual(await noteAfterSelecting(t, "report.md", "Quarterly\n\nSecond line"), ["Quarterly"])
})

test("words selected in an HTML result are quoted in the note", async t => {
  assert.deepEqual(await noteAfterSelecting(t, "report.html", "<!doctype html><html><body><p>Quarterly</p><p>Second line</p></body></html>"), ["Quarterly"])
})
