// N41, the rest: "Compare variants" gives its place to the comparison; the keyboard stays in the results pane,
// from the button and from the menu beside it.
import assert from "node:assert/strict"
import { settled } from "../_helpers/codevalancheSettledPage.mts"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

for (const from of ["button", "menu"] as const) test(`Compare variants keeps the keyboard inside the results pane (${from})`, async t => {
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
      const row=(path,chat)=>({path,conversationId:chat,agent:'codex',fromAgentCopy:chat!=='chat-a',createdAt:'2026-12-22T10:00:00Z',missing:false,modifiedAt:'2026-12-22T10:00:00Z',size:20});
      window.fetch=async url=>{const query=new URL(String(url?.url??url),location.origin).searchParams;
        return Response.json(query.get('path')?{ok:true,workspaceId:'w1',document:{path:query.get('path'),kind:'text',title:query.get('path'),missing:false,modifiedAt:null,content:'The words of the file'}}
          :{ok:true,workspaceId:'w1',documents:[row('notes.txt','chat-a'),row('notes.txt','chat-b')],pages:[],boards:[],canOpenExternally:true})};
      const noop=()=>{};
      createRoot(document.getElementById('root')).render(<><button>Before</button><Provider workspaceId="w1" workspaceRoot="/repo" conversationId="chat-a" visible paneOpen onOpen={noop} onShowInFiles={noop}>
        <div data-testid="pane" style={{height:600,display:'flex',flexDirection:'column'}}><Pane controls={null}/></div></Provider><button>After</button></>);window.__ready=true;`,
  }), { viewport: { width: 700, height: 700 } })
  page.setDefaultTimeout(8_000)
  const where = () => page.evaluate(() => ({ tag: document.activeElement?.tagName.toLowerCase(), inPane: !!document.activeElement?.closest('[data-testid="pane"]') }))
  await page.getByTestId("artifact-row").first().getByRole("button").first().press("Enter")
  await page.getByText("The words of the file").waitFor()
  const variants = page.getByTestId("artifacts-compare-variants")
  if (from === "button") {
    await variants.focus()
    await variants.press("Enter")
  } else {
    await page.getByTestId("artifacts-file-actions").locator('[aria-haspopup="menu"]').press("Enter")
    const item = page.getByRole("menuitem", { name: "Compare variants" })
    await item.focus()
    await item.press("Enter")
  }
  await variants.waitFor({ state: "detached" })
  await settled(page)
  const after = await where()
  assert.equal(after.inPane, true, `the keyboard is on <${after.tag}>, outside the pane`)
})
