// A download that stops in Discover used to go back to a plain "Download" with no word about it. The engine keeps
// the job for ten minutes (local_ai/engine.rs, `jobs`) and names its cause in quantStates[].job
// (local_ai/browse_reads.rs + public_payload.rs: status "failed", error code, errorInfo). The real pane is mounted;
// only the local-ai routes are replaced.
import assert from "node:assert/strict"
import test from "node:test"
import type { TestContext } from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

const REQUEST_STUB = `
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const names=['Alpha','Beta'];
const file=name=>name+'-Q4_K_M.gguf';
const row=name=>({repoId:'fixture/'+name+'-GGUF',publisher:'fixture',name,downloads:10,likes:1,updatedAt:null,staffPick:true,blurb:null});
const detail=name=>({...row(name),revision:'b'.repeat(40),licenseId:null,licenseLink:null,architecture:'qwen4',architectureRunnable:true,contextLength:null,parametersLabel:null,capabilities:[],quants:[{file:file(name),quant:'Q4_K_M',sizeBytes:1e9,sha256:'a'.repeat(64),fit:'unknown',recommended:false}],mmprojFiles:[],shardedFileCount:0,readmeMarkdown:null});
const jobs=window.__jobs={};
exports.requestCodevalancheDesktopLocalAiBrowse=async params=>{const op=params.get('op');if(op!=='detail')return json({ok:true,op,rows:names.map(row)});
  const name=params.get('repo').slice(8,-5);return json({ok:true,op,detail:detail(name),quantStates:[{file:file(name),tag:name,modelId:'creator-local:'+name,installed:false,job:jobs[name]??null}]})};
exports.requestCodevalancheDesktopLocalAi=async(_path,init)=>{const body=JSON.parse(init.body);window.__posted=body;
  if(window.__hold)await new Promise(resolve=>window.__release=resolve);
  if(window.__refuse)return json({ok:false,error:'local_models_disk_full',errorInfo:{code:'local_models_disk_full',area:'local-models',messageKey:'errors.localModels.diskFull',retryable:false}},507);
  jobs[body.artifact.displayName.split(' ')[0]]={status:'running',percent:1,error:null};return json({ok:true})};
exports.postCodevalancheDesktopLocalAi=async()=>json({ok:true});
exports.cancelCodevalancheDesktopLocalAiDownload=async()=>json({ok:true});
`
const OBSERVE_STUB = "exports.observeStateWithQuietFallback=(_name,read)=>{const run=()=>{void read(new AbortController().signal).catch(()=>{})};window.__observe=run;return{release(){},refresh:run}};"

async function mount(t: TestContext) {
  const fixture = await mountMotionRegression(t, {
    stubsByModule: {
      "lib/desktop/local-models/codevalancheDesktopLocalAiRequest": REQUEST_STUB,
      "lib/desktop/notifications/observeStateWithQuietFallback": OBSERVE_STUB,
    },
    stubsBySpec: { "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams in fixture')}};" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {TooltipProvider} from '@/components/ui/tooltip';
      import {CodevalancheDesktopLocalAiDiscoverPane} from '@/app/studio/settings/_components/CodevalancheDesktopLocalAiDiscoverPane';
      const pageFetch=window.fetch.bind(window);window.fetch=(url,init)=>String(url).includes('/api/codevalanche-desktop/settings')?Promise.resolve(Response.json({ok:true,settings:{}})):pageFetch(url,init);
      createRoot(document.getElementById('root')).render(<TooltipProvider><CodevalancheDesktopLocalAiDiscoverPane engineAvailable onModelsChanged={()=>{}}/></TooltipProvider>);window.__ready=true;
    `,
  }, { language: "en", viewport: { width: 1140, height: 900 } })
  fixture.page.setDefaultTimeout(5000)
  return fixture
}

for (const [code, sentence] of [
  ["local_models_disk_full", /Not enough disk space/],
  ["local_model_failed", /Download failed/],
] as const) {
  test(`a Discover download that ends with ${code} says why on its row`, async t => {
    const { page, errors } = await mount(t)
    await page.getByTestId("local-ai-discover-row-fixture/Alpha-GGUF").click()
    const row = page.getByTestId("local-ai-discover-quant-Q4_K_M")
    await page.getByTestId("local-ai-discover-download-Q4_K_M").click()
    await row.getByText("Downloading 1%").waitFor()
    await page.evaluate(`window.__jobs.Alpha=${JSON.stringify({ status: "failed", percent: 1, error: code,
      errorInfo: { code, area: "local-models", messageKey: "errors.localModels." + (code === "local_model_failed" ? "failed" : "diskFull"), retryable: false } })};window.__observe()`)
    await page.getByTestId("local-ai-discover-download-Q4_K_M").waitFor()
    await row.getByText(sentence).waitFor()
    // Trying again clears the old reason.
    await page.getByTestId("local-ai-discover-download-Q4_K_M").click()
    await row.getByText("Downloading 1%").waitFor()
    assert.doesNotMatch(await row.innerText(), sentence)
    assert.deepEqual(errors, [])
  })
}
