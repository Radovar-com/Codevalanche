import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { comparableResults, resultDifferences, resultRegion, resultVariants } from "../../app/studio/_components/codevalancheStudioResultVersions.ts"

// F07 (23 Dec 2026): two agents each delivered `captura.png` in their own copy. The answer opens them side by side;
// a note goes to the right author about the version on screen; an older version comes back without losing the newer.

const row = (conversationId: string, path: string, createdAt: string, fromAgentCopy = true) =>
  ({ path, conversationId, agent: "codex", createdAt, missing: false, modifiedAt: createdAt, size: 2_048, ...(fromAgentCopy ? { fromAgentCopy } : {}) })
const documents = [
  row("chat-a", "ecrane/captura.png", "2026-12-22T10:00:00Z"), row("chat-b", "ecrane/captura.png", "2026-12-22T11:00:00Z"),
  row("chat-a", "text.md", "2026-12-22T09:00:00Z"), row("chat-b", "text.md", "2026-12-22T09:30:00Z"),
  row("chat-c", "altul.png", "2026-12-22T08:00:00Z", false),
]

test("rules: variants are one path made in two places; differences and marked parts say exactly what they are", () => {
  assert.deepEqual(resultVariants(documents).map(group => group.map(item => item.conversationId)), [["chat-a", "chat-b"], ["chat-a", "chat-b"]])
  assert.deepEqual(resultVariants([documents[4]!, { ...documents[4]!, conversationId: "chat-d" }]), [], "two references to the project's file are one result")
  assert.deepEqual(resultVariants([row("a", "Raport.html", ""), row("b", "raport.html", "")]), [], "letters keep their case")
  assert.deepEqual(comparableResults(documents, documents[0]!).map(item => [item.conversationId, item.path]), [["chat-b", "ecrane/captura.png"], ["chat-c", "altul.png"]])
  assert.deepEqual(resultDifferences("a\nb\nc", "a\r\nx\r\nc"), [{ type: "context", value: "a" }, { type: "remove", value: "b" }, { type: "add", value: "x" }, { type: "context", value: "c" }])
  assert.equal(resultDifferences(Array.from({ length: 1_500 }, (_, n) => `a${n}`).join("\n"), Array.from({ length: 1_500 }, (_, n) => `b${n}`).join("\n")), null)
  assert.deepEqual(resultRegion({ x: 60, y: 140 }, { x: 10, y: 20 }), { left: 10, top: 20, width: 50, height: 80 })
  assert.equal(resultRegion({ x: 5, y: 5 }, { x: 5.2, y: 5.1 }), null, "a click marks nothing")
})

const picture = (color: string, words: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="${color}"/><rect x="40" y="40" width="720" height="70" rx="8" fill="#fff"/><text x="60" y="86" font-size="30" font-family="sans-serif">${words}</text></svg>`

test("from the answer: two captures with one name, each its author's; a note, an older version back, a late read", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/navigation": "exports.useRouter=()=>({push:url=>window.opened.push([url])})",
      "next/dynamic": "const React=require('react');exports.__esModule=true;exports.default=load=>{const C=React.lazy(()=>load().then(c=>({default:c})));return p=>React.createElement(React.Suspense,{fallback:null},React.createElement(C,p))}",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioTeamContext": `const rows=[
        {key:'a',conversationId:'chat-a',title:'Ecran luminos',section:'finished',state:'verified',verdict:'passed',after:[],action:null,decision:null},
        {key:'b',conversationId:'chat-b',title:'Ecran întunecat',section:'finished',state:'finished',verdict:null,after:[],action:null,decision:null}];
        exports.useCodevalancheStudioTeam=()=>({team:{rows}})`,
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioAnswerSources as Sources} from '@/app/studio/_components/CodevalancheStudioAnswerSources';
      import {CodevalancheStudioArtifactsPane as Pane} from '@/app/studio/_components/CodevalancheStudioArtifactsPane';
      import {CodevalancheStudioArtifactsProvider as Provider} from '@/app/studio/_components/CodevalancheStudioArtifactsContext';
      crypto.randomUUID??=()=>'11111111-1111-4111-8111-111111111111';
      window.opened=[];window.posts=[];window.hold=null;window.held=[];
      const at=Date.parse('2026-12-22T10:00:00Z');
      window.files={
        'chat-a|ecrane/captura.png':{current:'a2',versions:[{digest:'a2',atMs:at,turn:'t2'},{digest:'a1',atMs:at-3600000,turn:'t1'}]},
        'chat-b|ecrane/captura.png':{current:'b1',versions:[]},
        'chat-a|text.md':{current:'ta',versions:[{digest:'ta',atMs:at,turn:'t1'}]},'chat-b|text.md':{current:'tb',versions:[{digest:'tb',atMs:at,turn:'t1'}]},
        'project|altul.png':{current:'c1',versions:[]}};
      const words={ta:'Titlu\\nPrețul este vechi\\nFinal',tb:'Titlu\\nPrețul este nou\\nFinal'};
      const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
      window.fetch=async(url,init)=>{
        if(window.fail&&String(url?.url??url).includes(window.fail))return new Response('{}',{status:500});
        const address=new URL(String(url?.url??url),location.origin),query=address.searchParams;
        if(init?.method==='POST'){const body=JSON.parse(init.body);window.posts.push(body);if(window.holdPost)await new Promise(done=>{window.answerPost=done});
          if(body.action==='restore'){const file=window.files[body.artifactConversationId+'|'+body.path];if(file.current!==body.seen)return json({ok:false,code:'artifact_changed'},409);file.current=body.version;file.modifiedAtMs=at+7200000;return json({ok:true,current:body.version})}
          const lead='thread_coordinator',id=body.assignmentId;
          return json({ok:true,state:{revision:7,controllerTerm:0,operations:{},assignments:{},attentionItems:{},targetSnapshots:{},
            project:{mode:'coordinator',lifecycle:'active',coordinatorThreadId:lead,workspaceIds:['w1']},threads:{
              [lead]:{role:'coordinator',threadId:lead,conversationId:'coord',status:'idle',title:'Coordinator'},
              [id]:{role:'worker',threadId:id,conversationId:'chat-'+id.slice(5),parentThreadId:lead,status:'working',title:id}}}})}
        if(address.pathname.endsWith('/artifact-versions')){
          const from=query.get('artifactFromCopy')?query.get('artifactConversationId'):'project',file=window.files[from+'|'+query.get('path')];
          if(query.get('view')){const digest=query.get('version')??file.current;return new Response(words[digest]??'',{status:200})}
          const answer={ok:true,workspaceId:'w1',path:query.get('path'),missing:false,size:2048,modifiedAtMs:at,...file,asked:{text:from==='chat-a'?'Fă ecranul luminos, cu titlul sus.':'Fă ecranul întunecat, cu titlul sus.',messageId:'m-'+from}};
          if(window.hold===from)await new Promise(done=>window.held.push(done));
          return json(answer)}
        if(address.pathname.endsWith('/artifacts'))return query.get('path')?json({ok:true,workspaceId:'w1',document:{path:query.get('path'),kind:'image',title:'x',missing:false,modifiedAt:null,content:null}})
          :json({ok:true,workspaceId:'w1',documents:${JSON.stringify(documents)},pages:[],boards:[],canOpenExternally:true});
        return json({ok:false,error:'settings_unavailable'},503)};
      const source=(id,title)=>({agentId:id,conversationId:id,title,event:'finished',atMs:at});
      const task=(id,title)=>({assignmentId:'task-'+id,threadId:'task-'+id,assignmentRevision:3,conversationId:'chat-'+id,title});
      const surface={workspaceId:'w1',conversationId:'coord',refresh(){},openThread:(id,anchor)=>window.opened.push([id,anchor]),
        overview:{tasks:[task('a','Ecran luminos'),task('b','Ecran întunecat')],answerSources:[{runId:'both',sources:[source('chat-a','Ecran luminos'),source('chat-b','Ecran întunecat')]},{runId:'one',sources:[source('chat-a','Ecran luminos')]}]}};
      const noop=()=>{};
      function App(){const [pane,setPane]=React.useState(false);window.closePane=()=>setPane(false);
        return <Context.Provider value={surface}><Provider workspaceId="w1" workspaceRoot="/repo" conversationId="coord" visible={pane} paneOpen={pane} onOpen={()=>setPane(true)} onShowInFiles={noop}>
          <div style={{height:'100vh',display:'flex',flexDirection:'column'}}><div data-testid="both"><Sources runId="both"/></div><div data-testid="one"><Sources runId="one"/></div>
          {pane?<div style={{flex:1,minHeight:0,display:'flex',flexDirection:'column'}}><Pane controls={null}/></div>:null}</div></Provider></Context.Provider>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
  })
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { browser, language: "ro", viewport: { width: 860, height: 820 }, initialCss: await motionRegressionCss() })
  page.setDefaultTimeout(8_000)
  await page.route(url => url.searchParams.get("view") === "file", route => {
    const query = new URL(route.request().url()).searchParams, name = query.get("version") ?? query.get("v")
    const images: Record<string, string> = { a1: picture("#dbe4f0", "Luminos, prima"), a2: picture("#f4e3c1", "Luminos, a doua"), b1: picture("#222a38", "Întunecat") }
    return route.fulfill({ contentType: "image/svg+xml", body: images[name ?? ""] ?? picture("#ddd", "alt") })
  })
  const shot = getEnvironment().CODEVALANCHE_COMPARE_PICTURE
  const save = async (name: string) => { if (!shot) return; await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== "running")); await page.screenshot({ path: `${shot}-${name}.png` }) }
  const side = (which: string) => page.getByTestId(`result-side-${which}`)
  // A menu that is still fading out takes the next press on its button for a press outside it.
  const openVersions = async () => { await page.getByRole("menu").waitFor({ state: "detached" }); await page.getByTestId("result-version-a").click() }
  const shown = (which: string) => side(which).locator("img").getAttribute("src")

  await page.getByTestId("both").getByTestId("answer-compare-variants").waitFor()
  assert.equal(await page.getByTestId("one").getByTestId("answer-compare-variants").count(), 0, "one author is not two variants")
  await page.getByTestId("both").getByTestId("answer-compare-variants").click()
  await side("a").locator("img").waitFor()
  await side("b").locator("img").waitFor()
  assert.match(await page.getByTestId("result-about-a").innerText(), /Ecran luminos · în copia agentului · Verificată/)
  assert.match(await page.getByTestId("result-about-b").innerText(), /Ecran întunecat · în copia agentului · neverificată/)
  assert.match((await shown("a"))!, /artifactConversationId=chat-a.*v=a2/)
  assert.match((await shown("b"))!, /artifactConversationId=chat-b.*v=b1/)
  assert.match(await page.getByTestId("result-asked").innerText(), /luminos/)
  assert.equal(await page.getByTestId("result-no-history").count(), 0)
  await save("images")
  // Mandate 2.2: beside the conversation at 1440, 1280 and alone at 1024, and on a page at 200%: nothing runs over an edge.
  for (const [width, zoom] of [[630, 1], [430, 1], [340, 1], [860, 2]] as const) {
    await page.setViewportSize({ width, height: 720 })
    await page.evaluate(value => { document.body.style.zoom = String(value) }, zoom)
    const over = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="result-comparison"] button, [data-testid="result-comparison"] a, [data-testid="result-comparison"] img, [data-testid="result-comparison"] [data-testid^="result-about"]')]
      .filter(node => node.getBoundingClientRect().width > 0 && (node.getBoundingClientRect().right > innerWidth + 1 || node.getBoundingClientRect().left < -1))
      .map(node => `${node.dataset.testid ?? node.tagName} ${Math.round(node.getBoundingClientRect().left)}..${Math.round(node.getBoundingClientRect().right)}`))
    await save(`fit-${width}-${zoom}`)
    assert.deepEqual(over, [], `at ${width} px, ${zoom * 100}%`)
  }
  await page.evaluate(() => { document.body.style.zoom = "" })
  await page.setViewportSize({ width: 860, height: 820 })

  // The other variant: its own request, its own history, its own author at the message that asked for it.
  await page.getByTestId("result-choose-b").click()
  assert.match(await page.getByTestId("result-asked").innerText(), /întunecat/)
  assert.match(await page.getByTestId("result-no-history").innerText(), /Istoric indisponibil/)
  await page.getByTestId("result-open-author").click()
  assert.deepEqual(await page.evaluate(() => (window as any).opened), [["chat-b", "message:m-chat-b"]])

  // A note with a marked part, about the version on screen, to B's agent. The pane closes and comes back: it is still here.
  await page.getByTestId("result-note-start").click()
  await page.locator("#result-note-text").fill("Titlul nu se citește.")
  const image = (await side("b").locator("img").boundingBox())!
  await page.mouse.move(image.x + image.width * 0.1, image.y + image.height * 0.1)
  await page.mouse.down()
  await page.mouse.move(image.x + image.width * 0.6, image.y + image.height * 0.3, { steps: 4 })
  await page.mouse.up()
  await page.getByTestId("result-region").waitFor()
  await save("note")
  await page.evaluate(() => (window as any).closePane())
  await page.getByTestId("result-comparison").waitFor({ state: "detached" })
  await page.getByTestId("both").getByTestId("answer-compare-variants").click()
  await page.getByTestId("result-choose-b").click()
  assert.equal(await page.locator("#result-note-text").inputValue(), "Titlul nu se citește.")

  // The file changes under the note: nothing leaves until the person says it is still about this one.
  await page.evaluate(() => { (window as any).files["chat-b|ecrane/captura.png"].current = "b2" })
  await page.getByTestId("result-note-send").click()
  await page.getByTestId("result-note-replaced").waitFor()
  assert.equal(await page.evaluate(() => (window as any).posts.length), 0)
  assert.equal(await page.getByTestId("result-note-send").count(), 0)
  assert.equal(await page.getByTestId("result-region").count(), 0, "the marked part is not drawn over a picture it was not made on")
  await save("replaced")
  await page.getByTestId("result-note-rebind").click()
  assert.equal(await page.getByTestId("result-region").count(), 0, "a marked part never moves to another picture")
  await page.getByTestId("result-note-send").click()
  await page.getByText("Nota ta a plecat către „Ecran întunecat”.").waitFor()
  const [note] = await page.evaluate(() => (window as any).posts)
  assert.deepEqual([note.taskAction, note.assignmentId, note.expectedTaskRevision], ["reopen", "task-b", 3])
  assert.match(note.note, /^Titlul nu se citește\.\n\nDespre ecrane\/captura\.png, versiunea din /)

  // A's first version, seen and put back; the one it replaced stays in the list.
  await page.getByTestId("result-choose-a").click()
  await openVersions()
  await page.getByRole("menuitem").nth(1).click()
  assert.match((await shown("a"))!, /version=a1/)
  assert.match(await page.getByTestId("result-about-a").innerText(), /verificarea a fost pentru altă versiune/)
  await page.getByTestId("result-restore").click()
  await page.getByText(/Versiunea aceasta a revenit/).waitFor()
  assert.match((await shown("a"))!, /artifactConversationId=chat-a.*v=a1/)
  await openVersions()
  await page.getByRole("menuitem").nth(1).waitFor()
  assert.equal(await page.getByRole("menuitem").count(), 2)
  await page.keyboard.press("Escape")

  // A note that arrives after another result was chosen: the other one's own note stays as it is.
  assert.match(await side("a").innerText(), /Varianta A/)
  await page.getByTestId("result-note-start").click()
  await page.locator("#result-note-text").fill("Pentru luminos.")
  await page.evaluate(() => { (window as any).holdPost = true })
  await page.getByTestId("result-note-send").click()
  await page.waitForFunction(() => !!(window as any).answerPost)
  await page.getByTestId("result-choose-b").click()
  await page.getByTestId("result-note-start").click()
  await page.locator("#result-note-text").fill("Pentru întunecat.")
  await page.evaluate(() => { (window as any).holdPost = false; (window as any).answerPost() })
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))))
  assert.equal(await page.locator("#result-note-text").inputValue(), "Pentru întunecat.")
  await page.getByTestId("result-choose-a").click()
  assert.equal(await page.locator("#result-note-text").count(), 0, "the one that was sent is gone")

  // Another version picked while a note is written: said without blaming the file, and bound with that version's own time.
  await page.getByTestId("result-note-start").click()
  await page.locator("#result-note-text").fill("Mai mare.")
  await openVersions()
  await page.getByRole("menuitem").nth(1).click()
  assert.match(await page.getByTestId("result-note-replaced").innerText(), /Aceasta nu este versiunea despre care ai scris nota/)
  await page.getByTestId("result-note-rebind").click()
  await page.getByTestId("result-note-send").click()
  await page.getByText("Nota ta a plecat către „Ecran luminos”.").waitFor()
  const [first, last] = await page.evaluate(() => { const notes = (window as any).posts.filter((post: any) => post.note); return [notes.at(-2).note, notes.at(-1).note] })
  const about = (text: string) => /versiunea din (.*)\./.exec(text)?.[1]
  assert.notEqual(about(first), about(last), "each names its own version")

  // Words: the differences line by line, and a file of another place read late never shows under this one.
  await page.getByTestId("artifacts-breadcrumb").getByRole("button").first().click()
  await page.evaluate(() => { (window as any).hold = "chat-a" })
  const text = page.locator(`[data-testid="artifact-row"][data-artifact-key='${JSON.stringify(["chat-b", "text.md"])}']`)
  await text.getByRole("button").last().click()
  await page.getByRole("menuitem", { name: "Compară variantele" }).click()
  await page.getByTestId("result-body-a").getByText("Prețul este nou").waitFor()
  assert.equal(await page.getByTestId("result-body-b").getByText("Prețul").count(), 0)
  await page.evaluate(() => { (window as any).hold = null; (window as any).held.forEach((done: () => void) => done()) })
  await page.getByTestId("result-body-b").getByText("Prețul este vechi").waitFor()
  await page.getByTestId("result-body-a").getByText("Prețul este nou").waitFor()
  await page.getByTestId("result-differences-tab").click()
  await page.getByTestId("result-differences").getByText("Prețul este vechi").waitFor()
  assert.match(await page.getByTestId("result-differences-legend").innerText(), /− Varianta A · Ecran întunecat[\s\S]*\+ Varianta B · Ecran luminos/)
  await save("differences")
  // The words could not be read: that is said, with another try, not that the file cannot be shown.
  await page.getByTestId("artifacts-breadcrumb").getByRole("button").first().click()
  await page.evaluate(() => { (window as any).fail = "view=file" })
  await text.getByRole("button").last().click()
  await page.getByRole("menuitem", { name: "Compară variantele" }).click()
  const retry = page.getByTestId("result-body-a").getByRole("button")
  await retry.waitFor()
  assert.doesNotMatch(await page.getByTestId("result-body-a").innerText(), /Prețul/)
  await page.evaluate(() => { (window as any).fail = null })
  await retry.click()
  await page.getByTestId("result-body-a").getByText("Prețul este nou").waitFor()
  assert.deepEqual(errors, [])
})
