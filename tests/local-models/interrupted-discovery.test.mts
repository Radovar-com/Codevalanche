import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

test("interrupted discovery is visible and acts on the registered download", async t => {
  const tag = "fixture.model:q4"
  const modelId = "creator-local:" + tag
  const registeredAt = "2026-01-01T10:00:00.000Z"
  const install = { tag, modelId, label: "Fixture Q4", repoId: "fixture/model", quant: "Q4", registeredAt,
    sizeBytes: 20000, architecture: "llama", contextLength: null, licenseId: null }
  const job = { id: "fixture-job", action: "pull", modelId, modelTag: tag, label: install.label,
    percent: 60, completedBytes: 12000, totalBytes: 20000, resumable: true, error: null, message: "",
    startedAt: registeredAt, updatedAt: registeredAt, finishedAt: null }
  const base = { ok: true, browseInstalls: [install], status: { available: true, catalog: [], installedModels: [] },
    modelContexts: [], installedLaunch: [], compatibility: [], runtime: { tag: null, status: "installed_stopped",
      modelLoaded: false, modelReady: false, engineReachable: true, activeRequests: 0 } }
  const { page } = await mountMotionRegression(t, {
    stubsBySpec: { mermaid: "exports.__esModule=true;exports.default={initialize(){}};" },
    stubsByModule: {
      "lib/localization/codevalancheSettingsLocalization": `
        exports.translateCodevalancheSettings=(key,v)=>key+" "+(v?.percent??"");
        exports.createCodevalancheSettingsMessage=(key,values)=>({key,values});
        exports.translateCodevalancheSettingsMessage=m=>exports.translateCodevalancheSettings(m.key,m.values);
        exports.readCodevalancheSettingsFormattingLocale=()=>"en";`,
      "lib/ui/settings/codevalancheDesktopLocalAiStatusRead": "exports.readCodevalancheDesktopLocalAiStatus=async()=>window.snapshot;",
      "lib/desktop/local-models/codevalancheDesktopLocalAiRequest": `
        const record=body=>{ window.actions.push([body.action,body.modelId]); return Promise.resolve(new Response(JSON.stringify({ok:true}))) };
        exports.postCodevalancheDesktopLocalAi=options=>record(JSON.parse(options.body));
        exports.cancelCodevalancheDesktopLocalAiDownload=modelId=>record({action:"cancel",modelId});`,
    },
    entry: `import React from "react"; import { createRoot } from "react-dom/client";
      import { TooltipProvider } from "@/components/ui/tooltip";
      import { CodevalancheDesktopSettingsLocalAiSection as Library } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection";
      window.fetch=async()=>new Response("{}",{status:503});
      const root=createRoot(document.getElementById("root"));
      window.actions=[];
      window.addEventListener("fixture",({detail})=>{
        window.snapshot=detail.snapshot;
        root.render(<TooltipProvider><Library key={detail.key} embedded view="main" /></TooltipProvider>);
      });
      window.__ready=true;`,
  })
  for (const [status, action] of [["paused", "resume"], ["failed", "retry"], ["paused", "cancel"]] as const) {
    await page.evaluate(detail => window.dispatchEvent(new CustomEvent("fixture", { detail })),
      { key: action, snapshot: { ...base, jobs: [{ ...job, status }] } })
    const library = page.getByTestId("local-ai-library")
    await library.getByText(install.label, { exact: true }).waitFor({ timeout: 5000 })
    const row = library.getByTestId("local-ai-discovery-interrupted-" + modelId)
    await row.getByText("settings.localModels.library." + status).waitFor({ timeout: 5000 })
    assert.equal(await page.getByTestId("local-ai-my-models-empty").count(), 0)
    assert.match(await row.innerText(), /60/)
    await row.getByTestId("local-ai-discovery-" + action).click()
    await page.waitForFunction(expected => Reflect.get(window, "actions").at(-1)?.[0] === expected, action, { timeout: 5000 })
  }
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, "actions")), [
    ["resume", modelId], ["retry", modelId], ["cancel", modelId],
  ])
})
