// COR-L (owner, 5 Dec 2026, on 1.1.78.5): a Hugging Face download that has
// started could not be canceled; the option row showed only "Downloading 1%"
// and the progress line above had no control either. The real Discover pane
// and the real progress line are mounted in Chromium: each running download
// carries a Cancel with an accessible name, reachable from the keyboard, and
// pressing it sends the cancel for that model. No question is asked first.
// Captures go to CV_CAPTURE_DIR when set, so the owner sees them before they ship.
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../lib/localization/bundles/enSettings.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_RO } from "../../lib/localization/bundles/roSettings.ts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

const GB = 1_000_000_000
const MODEL_ID = "creator-local:ggml-org-qwen4-35b-a3b-gguf-q4_k_m"

function settingsStub(copy: Record<string, unknown>, locale: string) {
  return `const COPY=${JSON.stringify(copy)};
const fill=(text,values)=>{if(text&&typeof text==='object')text=text[new Intl.PluralRules('${locale}').select(Number(values?.count))]??text.other;let out=String(text);for(const[k,v]of Object.entries(values||{}))out=out.split('{'+k+'}').join(String(v));return out};
exports.translateCodevalancheSettings=(k,v)=>fill(COPY[k]??k,v);
exports.createCodevalancheSettingsMessage=(key,values)=>({key,values});
exports.translateCodevalancheSettingsMessage=m=>fill(COPY[m.key]??m.key,m.values);
exports.readCodevalancheSettingsFormattingLocale=()=>'${locale}';
exports.formatCodevalancheSettingsRelativeTime=()=>'';exports.formatCodevalancheSettingsDate=()=>'';exports.formatCodevalancheSettingsTime=()=>'';exports.formatCodevalancheSettingsHourBucket=()=>'';`
}

// The local-ai routes, answered in the page: the detail reports Q4_K_M running
// at 1% until a cancel for its model arrives, then reports it canceled.
const REQUEST_STUB = `
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
window.__cancels=[];
const rows=[
  {repoId:'unsloth/Qwen4-35B-A3B-GGUF',publisher:'unsloth',name:'Qwen4-35B-A3B',downloads:7400000,likes:1700,updatedAt:new Date(Date.now()-2*864e5).toISOString(),staffPick:false,blurb:null},
  {repoId:'ggml-org/Qwen4-35B-A3B-GGUF',publisher:'ggml-org',name:'Qwen4-35B-A3B',downloads:1100000,likes:45,updatedAt:new Date(Date.now()-864e5).toISOString(),staffPick:false,blurb:null,capabilities:['vision','tools','reasoning']},
];
const quant=(q,size,recommended)=>({file:'Qwen4-35B-A3B-'+q+'.gguf',quant:q,sizeBytes:size,sha256:'a'.repeat(64),fit:'unknown',recommended});
const quants=[quant('Q2_K',28*${GB},false),quant('Q4_K',33*${GB},false),quant('Q4_K_M',33*${GB},true),quant('Q8_0',49*${GB},false)];
const detail={repoId:'ggml-org/Qwen4-35B-A3B-GGUF',publisher:'ggml-org',name:'Qwen4-35B-A3B',downloads:1100000,likes:45,updatedAt:new Date().toISOString(),revision:'b'.repeat(40),licenseId:'apache-2.0',licenseLink:null,architecture:'qwen4',architectureRunnable:true,contextLength:262144,parametersLabel:'35B',capabilities:['vision','tools','reasoning'],quants,mmprojFiles:[],shardedFileCount:0,readmeMarkdown:null,staffPick:false,blurb:null};
const states=()=>quants.map(q=>{const tag='ggml-org-qwen4-35b-a3b-gguf-'+q.quant.toLowerCase();const modelId='creator-local:'+tag;const canceled=window.__cancels.includes(modelId);return{file:q.file,tag,modelId,installed:false,job:q.quant==='Q4_K_M'?{status:canceled?'canceled':'running',percent:canceled?null:1,error:null}:null}});
exports.requestCodevalancheDesktopLocalAiBrowse=async params=>{const op=params.get('op');if(op==='detail')return json({ok:true,op,detail,quantStates:states()});return json({ok:true,op,rows})};
exports.requestCodevalancheDesktopLocalAi=async()=>json({ok:true});
exports.postCodevalancheDesktopLocalAi=async()=>json({ok:true});
exports.cancelCodevalancheDesktopLocalAiDownload=async modelId=>{window.__cancels.push(modelId);return json({ok:true,action:{ok:true,action:'cancel',modelId,message:'canceled'}})};
`

const OBSERVE_STUB = "exports.observeStateWithQuietFallback=(_name,read)=>{const run=()=>{void read(new AbortController().signal).catch(()=>{})};run();return{release(){},refresh:run}};"

async function mount(t: TestContext, locale: "en" | "ro", theme: "light" | "dark") {
  const copy = (locale === "en" ? CODEVALANCHE_SETTINGS_MESSAGES_EN : CODEVALANCHE_SETTINGS_MESSAGES_RO) as Record<string, unknown>
  const fixture = await mountMotionRegression(t, {
    stubsByModule: {
      "lib/localization/codevalancheSettingsLocalization": settingsStub(copy, locale),
      "lib/desktop/local-models/codevalancheDesktopLocalAiRequest": REQUEST_STUB,
      "lib/desktop/notifications/observeStateWithQuietFallback": OBSERVE_STUB,
    },
    stubsBySpec: { "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams in fixture')}};" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {TooltipProvider} from '@/components/ui/tooltip';
      import {CodevalancheDesktopLocalAiDiscoverPane} from '@/app/studio/settings/_components/CodevalancheDesktopLocalAiDiscoverPane';
      import {CodevalancheDesktopLocalAiDownloadDetail} from '@/app/studio/settings/_components/CodevalancheDesktopLocalAiLibraryRows';
      import {cancelCodevalancheDesktopLocalAiDownload} from '@/lib/desktop/local-models/codevalancheDesktopLocalAiRequest';
      // The fixture has no desktop settings route; a read of it is answered here, not on the network.
      const pageFetch=window.fetch.bind(window);window.fetch=(url,init)=>String(url).includes('/api/codevalanche-desktop/settings')?Promise.resolve(new Response('{}',{status:503,headers:{'content-type':'application/json'}})):pageFetch(url,init);
      const job={id:'local_ai_q4km',modelId:'${MODEL_ID}',label:'Qwen4-35B-A3B Q4_K_M',status:'running',percent:1,completedBytes:386000000,totalBytes:33*${GB},resumable:true};
      createRoot(document.getElementById('root')).render(<TooltipProvider><main style={{maxWidth:1100,padding:16,display:'flex',flexDirection:'column',gap:16}}>
        <CodevalancheDesktopLocalAiDownloadDetail job={job} onCancel={j=>{void cancelCodevalancheDesktopLocalAiDownload(j.modelId)}}/>
        <CodevalancheDesktopLocalAiDiscoverPane engineAvailable onModelsChanged={()=>{window.__modelsChanged=(window.__modelsChanged||0)+1}}/>
      </main></TooltipProvider>);window.__ready=true;
    `,
  }, { theme, language: locale, viewport: { width: 1140, height: 900 } })
  return { ...fixture, copy }
}

for (const [locale, theme] of [["en", "dark"], ["en", "light"], ["ro", "dark"]] as const) {
  test(`${locale} ${theme}: a running Hugging Face download has a Cancel on its row and on the progress line`, async t => {
    const { page, errors, copy } = await mount(t, locale, theme)
    const name = String(copy["settings.localModels.library.cancelDownload"])
    await page.waitForFunction(() => (window as any).__ready === true)
    // The app follows the system theme here (no saved settings in the fixture).
    await page.emulateMedia({ colorScheme: theme })
    await page.waitForFunction(mode => document.documentElement.dataset.themeVariant === mode, theme)
    await page.evaluate(() => { document.body.style.background = "var(--ui-bg-page)" })
    await page.getByText("ggml-org/Qwen4-35B-A3B-GGUF").first().click()
    const row = page.getByTestId("local-ai-discover-quant-Q4_K_M")
    const downloading = String(copy["settings.localModels.discover.downloadingPercent"]).split("{percent}").join("1")
    await row.getByText(downloading).waitFor()

    const rowCancel = row.getByRole("button", { name })
    assert.equal(await rowCancel.count(), 1, "the downloading row has one Cancel with an accessible name")
    const lineCancel = page.getByTestId("local-ai-download-detail").getByRole("button", { name })
    assert.equal(await lineCancel.count(), 1, "the progress line has one Cancel with an accessible name")
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true)

    const out = process.env.CV_CAPTURE_DIR
    if (out && theme === "dark" && locale === "en") {
      await fs.mkdir(out, { recursive: true })
      await rowCancel.focus()
      await row.screenshot({ path: path.join(out, "COR-L-cancel-rand.png") })
      await page.getByTestId("local-ai-download-detail").screenshot({ path: path.join(out, "COR-L-cancel-linie.png") })
      await page.locator("main").screenshot({ path: path.join(out, "COR-L-cancel-ecran.png") })
    }

    // The keyboard reaches it and Enter presses it: the cancel goes out for this model, no dialog.
    await rowCancel.focus()
    assert.equal(await rowCancel.evaluate(el => el === document.activeElement), true)
    await page.keyboard.press("Enter")
    await page.waitForFunction(() => (window as any).__cancels.length === 1)
    assert.deepEqual(await page.evaluate(() => (window as any).__cancels), [MODEL_ID])
    assert.equal(await page.getByRole("dialog").count(), 0, "no question is asked")
    // The row offers Download again.
    await page.getByTestId("local-ai-discover-download-Q4_K_M").waitFor()
    assert.equal(await row.getByRole("button", { name }).count(), 0)

    // The progress line's Cancel sends the same cancel.
    await lineCancel.click()
    await page.waitForFunction(() => (window as any).__cancels.length === 2)
    assert.deepEqual(await page.evaluate(() => (window as any).__cancels), [MODEL_ID, MODEL_ID])
    assert.deepEqual(errors, [])
  })
}

test("the cancel path posts the cancel action for that model to the Local AI route", async () => {
  const { cancelCodevalancheDesktopLocalAiDownload } = await import("../../lib/desktop/local-models/codevalancheDesktopLocalAiRequest.ts")
  const sent: { url: string; init: RequestInit | undefined }[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), init })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch
  try {
    await cancelCodevalancheDesktopLocalAiDownload(MODEL_ID)
  } finally {
    globalThis.fetch = original
  }
  assert.equal(sent.length, 1)
  assert.match(sent[0]!.url, /\/api\/codevalanche-desktop\/local-ai$/u)
  assert.equal(sent[0]!.init?.method, "POST")
  assert.deepEqual(JSON.parse(String(sent[0]!.init?.body)), { action: "cancel", modelId: MODEL_ID })
})
