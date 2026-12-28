// N93: a card in Pages gives its place to what was under the board. The rest of a double click, or a press made before
// the window drew the change, was aimed at the card: it must not open the conversation that now stands there.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

async function mount(t: any, busyMs: number) {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({waiting:0,errors:0,working:false});",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null;",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null;",
      "app/studio/_components/ProviderIcon": "exports.ProviderIcon=()=>null;",
      "app/studio/_components/CodevalancheStudioPageThumbnail": "exports.PageThumbnail=()=>null;exports.FrameImage=()=>null;",
      "app/studio/_components/CodevalancheStudioPublishedBoardCard": "exports.BoardThumbnail=()=>null;",
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioPagesBoardView as Board} from '@/app/studio/_components/CodevalancheStudioPagesBoard';
      const item={kind:'page',key:'p1',workspaceId:'w1',projectName:'Shop',title:'Weekly plan',conversationId:null,changedAt:'2026-12-20T10:00:00Z',page:{pageId:'p1',title:'Weekly plan',latestVersion:1}};
      window.__opened=0;window.__sidebar=0;
      const slot=document.createElement('div');slot.id='codevalanche-studio-board-slot';document.body.appendChild(slot);
      function App(){const [board,setBoard]=React.useState(true);
        if(!board)return <button data-testid="old-sidebar" style={{position:'fixed',inset:0}} onClick={()=>window.__sidebar++}>A conversation</button>;
        return <Board items={[item]} loading={false} unreadProjects={[]} retry={()=>{}} renderThumbnail={()=>null} renderIcon={()=>null}
          onOpen={()=>{window.__opened++;setBoard(false);const until=performance.now()+${busyMs};while(performance.now()<until);}}/>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
  }))
  page.setDefaultTimeout(8_000)
  const box = (await page.getByTestId("board-page").boundingBox())!
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const counts = () => page.evaluate(() => [(window as any).__opened, (window as any).__sidebar])
  // The window has drawn what the click changed: a press from here on is aimed at what is seen.
  const drawn = () => page.evaluate(() => new Promise(resolve => { let frames = 3; const next = () => --frames ? requestAnimationFrame(next) : resolve(null); requestAnimationFrame(next) }))
  const click = async (clickCount: number) => {
    await page.mouse.move(at.x, at.y)
    await page.mouse.down({ clickCount })
    await page.mouse.up({ clickCount })
  }
  return { page, at, counts, drawn, click }
}

test("control: one click opens the page, and a later click belongs to the sidebar", async t => {
  const { page, counts, drawn, click } = await mount(t, 0)
  await click(1)
  await page.getByTestId("old-sidebar").waitFor()
  await drawn()
  await click(1)
  assert.deepEqual(await counts(), [1, 1])
})

test("the second half of a double click does not open the conversation under the card", async t => {
  const { page, counts, drawn, click } = await mount(t, 0)
  await click(1)
  await page.getByTestId("old-sidebar").waitFor()
  await drawn()
  await click(2)
  assert.deepEqual(await counts(), [1, 0])
  await click(1)
  assert.deepEqual(await counts(), [1, 1], "the next click is the owner's again")
})

test("nor does a press elsewhere made while the window was still busy opening the page", async t => {
  const { page, at, counts } = await mount(t, 1_000)
  const cdp = await page.context().newCDPSession(page)
  const press = (type: string, x: number) => cdp.send("Input.dispatchMouseEvent", { type: type as any, x, y: at.y, button: "left", clickCount: 1 })
  await Promise.all([press("mousePressed", at.x), press("mouseReleased", at.x), press("mousePressed", at.x + 200), press("mouseReleased", at.x + 200)])
  await page.getByTestId("old-sidebar").waitFor()
  assert.deepEqual(await counts(), [1, 0])
})
