import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { projectWorkspaceArtifacts, workspaceArtifactRecordKey } from "../../lib/codevalanche/workspace/workspaceArtifactsModel.ts"

// 22 Dec 2026: two agents that each wrote `raport.html` made two results. The list, the choice,
// the preview and "open" keep them apart; a late answer for one never shows under the other.

const row = (conversationId: string, path: string, createdAt: string, fromAgentCopy = false) =>
  ({ path, conversationId, agent: "codex", createdAt, missing: false, modifiedAt: createdAt, size: 10, ...(fromAgentCopy ? { fromAgentCopy } : {}) })
const documents = [
  row("chat-a", "raport.html", "2026-12-22T10:00:00Z", true),
  row("chat-b", "raport.html", "2026-12-22T11:00:00Z", true),
  row("chat-a", "raport.html", "2026-12-22T09:00:00Z"),
  row("chat-b", "Raport.html", "2026-12-22T08:00:00Z"),
]

test("rules: a result is its place and its path; the project's file stays one, and letters keep their case", () => {
  const keys = projectWorkspaceArtifacts([...documents, row("chat-c", "raport.html", "2026-12-22T12:00:00Z")], "main").map(workspaceArtifactRecordKey)
  assert.equal(new Set(keys).size, 4)
  assert.deepEqual([...keys].sort(), [JSON.stringify(["chat-a", "raport.html"]), JSON.stringify(["chat-b", "raport.html"]), "Raport.html", "raport.html"].sort())
  assert.equal(projectWorkspaceArtifacts(documents, "chat-a")[0]!.conversationId, "chat-a")
})

test("two raport.html open, stay chosen and open outside each as itself, also when an answer comes late", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioPageFrame": `const React=require("react");exports.CodevalancheStudioPageFrame=props=>React.createElement("div",{"data-testid":"preview"},props.source);`,
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioArtifactsPane} from '@/app/studio/_components/CodevalancheStudioArtifactsPane';
      import {CodevalancheStudioArtifactsProvider,useStudioArtifacts} from '@/app/studio/_components/CodevalancheStudioArtifactsContext';
      window.__posts=[];window.__held=[];window.__hold=null;
      window.fetch=async(url,init)=>{
        const query=new URL(String(url),'http://studio.local').searchParams;
        const json=value=>new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
        if(init?.method==='POST'){window.__posts.push(JSON.parse(init.body));return json({ok:true})}
        const path=query.get('path');
        if(!path)return json({ok:true,workspaceId:'w1',documents:${JSON.stringify(documents)},pages:[],boards:[],canOpenExternally:true});
        const from=query.get('artifactFromCopy')?query.get('artifactConversationId'):'project';
        const answer=json({ok:true,workspaceId:'w1',document:{path,kind:'html',title:path,missing:false,modifiedAt:null,content:'made by '+from+' in '+path}});
        if(window.__hold===from)await new Promise(done=>window.__held.push(done));
        return answer;
      };
      const noop=()=>{};
      createRoot(document.getElementById('root')).render(<CodevalancheStudioArtifactsProvider workspaceId="w1" workspaceRoot="/repo" conversationId="main" visible paneOpen onOpen={noop} onShowInFiles={noop}>
        <CodevalancheStudioArtifactsPane controls={null}/></CodevalancheStudioArtifactsProvider>);
      window.__ready=true;
    `,
  }), { viewport: { width: 900, height: 700 } })
  const copy = (chat: string) => page.locator(`[data-testid="artifact-row"][data-artifact-key='${JSON.stringify([chat, "raport.html"])}']`)
  const preview = page.getByTestId("preview")
  const back = () => page.getByTestId("artifacts-breadcrumb").getByRole("button").first().click()
  await page.getByTestId("artifact-row").nth(3).waitFor()
  assert.equal(await page.getByTestId("artifact-row").count(), 4)
  const said = async (text: string) => { await page.getByText(text, { exact: true }).waitFor(); assert.equal(await preview.count(), 1) }

  await copy("chat-a").getByRole("button").first().click()
  await said("made by chat-a in raport.html")
  await page.getByTestId("artifacts-open-default").click()
  await back()
  await copy("chat-b").getByRole("button").first().click()
  await said("made by chat-b in raport.html")
  await page.getByTestId("artifacts-open-default").click()
  await page.waitForFunction(() => (window as any).__posts.length === 2)
  assert.deepEqual(await page.evaluate(() => (window as any).__posts.map((post: any) => [post.path, post.artifactConversationId, post.artifactFromCopy])),
    [["raport.html", "chat-a", "1"], ["raport.html", "chat-b", "1"]])

  // A's answer is held; B is chosen meanwhile; A's late answer changes nothing.
  await back()
  await page.evaluate(() => { (window as any).__hold = "chat-a" })
  await copy("chat-a").getByRole("button").first().click()
  await page.waitForFunction(() => (window as any).__held.length > 0)
  assert.equal(await preview.count(), 0, "never B's page under A's name")
  await back()
  await copy("chat-b").getByRole("button").first().click()
  await said("made by chat-b in raport.html")
  await page.evaluate(() => { (window as any).__held.forEach((done: () => void) => done()) })
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  await said("made by chat-b in raport.html")
  assert.deepEqual(errors, [])
})

test("a copy's row names the thread it is from, in its own words when the project knows them", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioArtifactsPane} from '@/app/studio/_components/CodevalancheStudioArtifactsPane';
      import {CodevalancheStudioArtifactsProvider} from '@/app/studio/_components/CodevalancheStudioArtifactsContext';
      window.fetch=async()=>new Response(JSON.stringify({ok:true,workspaceId:'w1',documents:${JSON.stringify([...documents, row("chat-c", "raport.html", "2026-12-22T07:00:00Z", true)])},pages:[],boards:[],canOpenExternally:true}),{status:200,headers:{'content-type':'application/json'}});
      const noop=()=>{};
      createRoot(document.getElementById('root')).render(<CodevalancheStudioArtifactsProvider workspaceId="w1" workspaceRoot="/repo" conversationId="main" visible paneOpen onOpen={noop} onShowInFiles={noop}
        conversations={[{id:'chat-a',title:'Bold landing page'},{id:'chat-b',title:'Quiet landing page'},{id:'chat-c',title:'Quiet landing page'}]}>
        <CodevalancheStudioArtifactsPane controls={null}/></CodevalancheStudioArtifactsProvider>);
      window.__ready=true;
    `,
  }), { viewport: { width: 900, height: 700 } })
  await page.getByTestId("artifact-row").nth(4).waitFor()
  for (const words of ["codex · Bold landing page", "codex · Quiet landing page · #1", "codex · Quiet landing page · #2"]) assert.equal(await page.getByText(words, { exact: true }).count(), 1, words)
  assert.equal(await page.getByText("codex", { exact: true }).count(), 2, "the project's own files keep only their author")
  assert.deepEqual(errors, [])
})
