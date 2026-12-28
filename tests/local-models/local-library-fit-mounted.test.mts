import assert from "node:assert/strict"
import test from "node:test"
import path from "node:path"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_SETTINGS_MESSAGES_RO as copy } from "../helpers/localizedTexts.mts"
import catalog from "../../desktop/native/rust/codevalanche-ai-connections/src/local_ai/catalog.generated.json" with { type: "json" }

function label(key: string) {
  const value = copy["settings.localModels." + key]
  assert.ok(typeof value === "string" && value.trim() !== "")
  return value
}

test("library shows measured memory, planned context, refusal and safe unload on the native status path", async t => {
  const models = catalog.sections.flatMap(section => section.models).map(model => ({ ...model, installed: true }))
  const coder = models.find(m => m.role === "coder")!
  const blocked = models.find(m => m.role === "quick")!
  const running = models.find(m => m.role === "architect")!
  const payload = {
    ok: true, jobs: [], status: { available: true, catalog: [{ models }], installedModels: models.map(m => ({ name: m.tag })), installedModelIds: models.map(m => m.modelId) },
    hardware: { totalRamBytes: 64000000000, availableRamBytes: 2000000000, agentModels: [] },
    modelContexts: [
      { modelId: coder.modelId, source: "load_plan", effectiveContextTokens: 8192, modelMaximumContextTokens: 262144 },
      { modelId: blocked.modelId, source: "model_maximum", effectiveContextTokens: 65536 },
    ],
    installedLaunch: [{ tag: running.tag, modelId: running.modelId, qualification: "not_admitted" }],
    compatibility: [{ modelId: blocked.modelId, verdict: "blocked", blockedReason: "internal_engine_details" }],
    runtime: { tag: running.tag, status: "ready", modelLoaded: true, modelReady: true, engineReachable: true, activeRequests: 0 },
  }
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: { mermaid: "exports.__esModule=true;exports.default={initialize(){}};" },
    stubsByModule: {
      "lib/localization/codevalancheSettingsLocalization": `
        const copy=${JSON.stringify(copy)};
        exports.translateCodevalancheSettings=(k,v)=>Object.entries(v??{}).reduce((s,[key,value])=>s.replaceAll('{'+key+'}',String(value)),String(copy[k]??k));
        exports.createCodevalancheSettingsMessage=(key,values)=>({key,values});
        exports.translateCodevalancheSettingsMessage=m=>exports.translateCodevalancheSettings(m.key,m.values);
        exports.readCodevalancheSettingsFormattingLocale=()=>'ro';`,
      "lib/ui/settings/codevalancheDesktopLocalAiStatusRead": "exports.readCodevalancheDesktopLocalAiStatus=async()=>window.snapshot",
      "lib/desktop/local-models/codevalancheDesktopLocalAiRequest": `
        exports.postCodevalancheDesktopLocalAi=async ({body})=>{
          window.actions.push(JSON.parse(body));
          window.snapshot.runtime={status:"installed_stopped",modelLoaded:false,engineReachable:true,tag:null};
          return new Response(JSON.stringify(window.snapshot),{status:200})
        };`,
    },
    entry: `import React from "react";import {createRoot} from "react-dom/client";
      import {TooltipProvider} from "@/components/ui/tooltip";
      import {CodevalancheDesktopSettingsLocalAiSection as Library} from "@/app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection";
      window.snapshot=${JSON.stringify(payload)};window.actions=[];
      window.fetch=async()=>new Response('{}',{status:503});
      const root=createRoot(document.getElementById("root"));
      window.mountLibrary=key=>root.render(<TooltipProvider><Library key={key} embedded view="main" /></TooltipProvider>);
      window.mountLibrary(1);
      window.__ready=true;`,
  }, { language: "ro", viewport: { width: 1100, height: 800 } })
  t.after(() => assert.deepEqual(errors, []))
  const row = (id: string) => page.getByTestId("local-ai-model-" + id)
  await row(coder.modelId).waitFor({ timeout: 5000 })
  const library = await page.getByTestId("local-ai-library").innerText()
  t.diagnostic(library)
  assert.match(library, /RAM liberă\s*2(?:[.,]0)?\s*GB/)
  assert.match(await row(coder.modelId).innerText(), /Programare/)
  assert.match(await row(coder.modelId).innerText(), /8K/)
  assert.match(await row(coder.modelId).innerText(), /Probabil prea mare/)
  assert.equal(await page.getByTestId("local-ai-start_model-" + coder.modelId).count(), 1, "an estimate does not veto launch")
  assert.equal(await row(running.modelId).getByText("Probabil prea mare").count(), 0)
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 800 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true)
    if (process.env.CV_CAPTURE_DIR) await page.getByTestId("local-ai-library").screenshot({
      path: path.join(process.env.CV_CAPTURE_DIR, "library-" + width + ".png"),
    })
  }
  assert.doesNotMatch(library, /262144|256K|64K|internal_engine_details/)
  assert.ok((await row(blocked.modelId).innerText()).includes(label("incompatibleBuild")))
  assert.equal(await page.getByTestId("local-ai-start_model-" + blocked.modelId).count(), 0)
  assert.equal(await page.getByTestId("local-ai-recommendation").count(), 0)
  await page.getByTestId("local-ai-model-" + blocked.modelId + "-more").click({ timeout: 5000 })
  await page.getByRole("menu").waitFor({ timeout: 5000 })
  assert.equal(await page.getByTestId("local-ai-use-for-new-conversations-" + blocked.modelId).count(), 0)
  await page.keyboard.press("Escape")
  assert.deepEqual(await page.evaluate(() => (window as any).actions), [])
  await row(running.modelId).getByRole("button", { name: label("runtime.unload") }).click({ timeout: 3000 })
  await row(running.modelId).getByText(label("library.cannotStartNow"), { exact:true }).waitFor({ timeout: 3000 })
  assert.equal(await page.getByTestId("local-ai-start_model-" + running.modelId).count(), 0)
  assert.deepEqual(await page.evaluate(() => (window as any).actions.map(({ action, modelId }: any) => [action, modelId])), [["stop_model", running.modelId]])
  await page.evaluate(tag => {
    const w = window as any
    w.snapshot.runtime = {status:"busy", modelLoaded:true, engineReachable:true, activeRequests:1, tag}
    w.snapshot.hardware = {totalRamBytes:64000000000, agentModels:[]}
    w.mountLibrary(2)
  }, running.tag)
  await row(running.modelId).getByText(label("library.busy"), { exact:true }).waitFor({ timeout:5000 })
  assert.equal(await page.getByTestId("local-ai-stop_model-" + running.modelId).count(), 0)
  assert.equal(await page.getByTestId("local-ai-free-ram").count(), 0, "total memory cannot stand in for free memory")
  assert.doesNotMatch(await row(coder.modelId).innerText(), /Probabil prea mare/)
})
