// N41: a file opened from the list with Enter must not leave the keyboard nowhere. The row that
// had the focus is gone; the focus belongs to what replaced it, so the next Tab goes on from there.
import assert from "node:assert/strict"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("Enter on a file keeps the keyboard inside the results pane", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/navigation": "exports.useRouter=()=>({push(){}})",
      "next/dynamic": "const React=require('react');exports.__esModule=true;exports.default=load=>{const C=React.lazy(()=>load().then(c=>({default:c})));return p=>React.createElement(React.Suspense,{fallback:null},React.createElement(C,p))}",
    },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioArtifactsPane as Pane} from '@/app/studio/_components/CodevalancheStudioArtifactsPane';
      import {CodevalancheStudioArtifactsProvider as Provider} from '@/app/studio/_components/CodevalancheStudioArtifactsContext';
      const row=path=>({path,conversationId:'chat-a',agent:'codex',createdAt:'2026-12-22T10:00:00Z',missing:false,modifiedAt:'2026-12-22T10:00:00Z',size:20});
      window.fetch=async url=>{const query=new URL(String(url?.url??url),location.origin).searchParams;
        return Response.json(query.get('path')?{ok:true,workspaceId:'w1',document:{path:query.get('path'),kind:'text',title:query.get('path'),missing:false,modifiedAt:null,content:'The words of the file'}}
          :{ok:true,workspaceId:'w1',documents:[row('notes.txt'),row('plan.txt')],pages:[],boards:[],canOpenExternally:true})};
      const noop=()=>{};
      createRoot(document.getElementById('root')).render(<><button>Before</button><Provider workspaceId="w1" workspaceRoot="/repo" conversationId="chat-a" visible paneOpen onOpen={noop} onShowInFiles={noop}>
        <div data-testid="pane" style={{height:600,display:'flex',flexDirection:'column'}}><Pane controls={null}/></div></Provider><button>After</button></>);window.__ready=true;`,
  }), { viewport: { width: 700, height: 700 } })
  page.setDefaultTimeout(8_000)
  const where = () => page.evaluate(() => ({ tag: document.activeElement?.tagName.toLowerCase(), inPane: !!document.activeElement?.closest('[data-testid="pane"]') }))
  const row = page.locator('[data-testid="artifact-row"][data-path="notes.txt"]').getByRole("button").first()
  await row.focus()
  assert.deepEqual(await where(), { tag: "button", inPane: true }, "control: the row has the keyboard")
  await row.press("Enter")
  await page.getByText("The words of the file").waitFor()
  assert.equal(await page.getByTestId("artifact-row").count(), 0, "control: the list was replaced by the file")
  await settled(page)
  const after = await where()
  assert.equal(after.inPane, true, `the keyboard is on <${after.tag}>, outside the pane`)
})
