// The engine answers a Discover search with at most the asked number of rows, 25 when none is asked and 50 at most,
// and no total (codevalanche-ai-connections/src/local_ai/browse_reads.rs, `search`). A list that stops at the limit
// is the first results, not all of them. The real pane is mounted; only the local-ai routes are replaced.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

test("a search that reaches the engine's limit says it shows the first results", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: { "lib/desktop/local-models/codevalancheDesktopLocalAiRequest": `
      const json=body=>new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});
      const row=i=>({repoId:'fixture/M'+i+'-GGUF',publisher:'fixture',name:'M'+i,downloads:10,likes:1,updatedAt:null,staffPick:false,blurb:null});
      const matching={qwen:3000,rare:3,none:0};
      exports.requestCodevalancheDesktopLocalAiBrowse=async params=>{const op=params.get('op');
        const limit=Math.min(50,Math.max(1,Number(params.get('limit')??25)));
        return json({ok:true,op,rows:Array.from({length:op==='search'?Math.min(limit,matching[params.get('q')]):1},(_,i)=>row(i))})};
      exports.requestCodevalancheDesktopLocalAi=exports.postCodevalancheDesktopLocalAi=exports.cancelCodevalancheDesktopLocalAiDownload=async()=>json({ok:true});` },
    stubsBySpec: { "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams in fixture')}};" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {TooltipProvider} from '@/components/ui/tooltip';
      import {CodevalancheDesktopLocalAiDiscoverPane} from '@/app/studio/settings/_components/CodevalancheDesktopLocalAiDiscoverPane';
      const pageFetch=window.fetch.bind(window);window.fetch=(url,init)=>String(url).includes('/api/codevalanche-desktop/settings')?Promise.resolve(Response.json({ok:true,settings:{}})):pageFetch(url,init);
      createRoot(document.getElementById('root')).render(<TooltipProvider><CodevalancheDesktopLocalAiDiscoverPane engineAvailable onModelsChanged={()=>{}}/></TooltipProvider>);window.__ready=true;
    `,
  }, { language: "en", viewport: { width: 1140, height: 900 } })
  page.setDefaultTimeout(5000)
  const pane = page.getByTestId("local-ai-discover-pane")
  const search = page.getByRole("searchbox").or(pane.locator("input")).first()
  await pane.getByText("Staff picks", { exact: true }).waitFor()
  await search.fill("rare")
  await pane.getByText("3 Hugging Face results", { exact: true }).waitFor()
  await search.fill("qwen")
  await pane.getByText("First 50 Hugging Face results", { exact: true }).waitFor()
  assert.equal(await pane.getByRole("option").count(), 50)
  await search.fill("none")
  await pane.getByText("No models matched this search.").waitFor()
  assert.deepEqual(errors, [])
})
