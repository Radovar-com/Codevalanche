import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * "Read what's new in main" says "Here is what was written in the main conversation since this side
 * chat was copied from it". It keeps the newest 24 turns (or 12,000 characters) and only knows the
 * entries read so far (the report holds 80, projection/reports.rs `ReportOptions::default`), so what
 * is left out has to show. The real panel and button run; the composer is a stand-in.
 */
const script = () => buildCodevalancheChromiumBundle({ stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
  "app/studio/_components/CodevalancheAppIconBadge": "exports.useAppIconBadgeCurrentConversation=()=>{};",
  "app/studio/_components/containers/AgentChatContainer": `exports.AgentChatContainer=p=>{p.children({onAddTerminalSelectionToChat:text=>{window.__composer=text}});return null};`,
}, entry: `import React from'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
  import{CodevalancheStudioSideChatPanel}from'@/app/studio/_components/CodevalancheStudioSideChatPanel';
  const at=i=>new Date(1.76e12+i*1000).toISOString();
  const root=createRoot(document.getElementById('root'));
  window.__show=({from,to,copiedAt,long})=>{window.__composer=null;
    const mainEntries=Array.from({length:to-from},(_,n)=>{const i=from+n;return{id:'e'+i,kind:i%2?'agent':'user',title:'t',body:'message '+i+(long?' '+'x'.repeat(5000):''),createdAt:at(i),changedPaths:[]}});
    const controller={conversationId:'side',records:{},report:{entries:[]},error:null,activate(){},refresh(){}};
    flushSync(()=>root.render(<CodevalancheStudioSideChatPanel composerDraftStorageSubject={{tenantId:'t',userId:'u'}} controller={controller} workspaces={[]} selectedWorkspace={{id:'w1'}} mainEntries={mainEntries}
      conversations={[{id:'main',title:'Main'},{id:'side',title:'Side',sideChat:true,forkedFromConversationId:'main',forkedAt:at(copiedAt+.5)}]}/>))};
  window.__ready=true;` })

test("the main conversation's update marks the older turns it leaves out, and only then", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script())
  const read = async (scene: { from: number; to: number; copiedAt: number; long?: boolean }) => {
    await page.evaluate(value => (window as any).__show(value), scene)
    await page.getByTestId("codevalanche-studio-side-chat-read-main").click()
    return (await page.evaluate(() => (window as any).__composer) as string).split("\n\n").slice(1).map(line => line.slice(0, 20))
  }
  const whole = await read({ from: 0, to: 10, copiedAt: 5 })
  assert.equal(whole.length, 4)
  assert.match(whole[0]!, /message 6$/u, "a short update starts with its first turn, unmarked")

  const manyTurns = await read({ from: 0, to: 60, copiedAt: 5 })
  assert.equal(manyTurns[0], "…", "30 of the 54 new turns did not fit")
  assert.equal(manyTurns.length, 25)

  const longTurns = await read({ from: 0, to: 10, copiedAt: 5, long: true })
  assert.equal(longTurns[0], "…", "the character limit left older turns out")

  const notReadYet = await read({ from: 100, to: 110, copiedAt: 5 })
  assert.equal(notReadYet[0], "…", "the turns between the copy and the first loaded entry are not on this screen")
  assert.deepEqual(errors, [])
})
