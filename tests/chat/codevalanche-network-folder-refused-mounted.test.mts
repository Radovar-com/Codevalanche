import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ICON_STUB,
  CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { loadLocalModule, REPO_ROOT } from "../components/codevalancheOnboardingCardFixture.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO as RO } from "../../lib/localization/bundles/roStudio.ts"

// What codevalanche-projects answers for a share, a mapped drive or a WSL folder.
const REFUSAL = { ok: false, error: "network_folder_unsupported", errorCode: "network_folder_unsupported" }

test("the first-run walk says why a network folder was not added", async () => {
  const { registerCodevalancheOnboardingWorkspace } = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/onboarding/codevalancheOnboardingActions.ts")) as {
    registerCodevalancheOnboardingWorkspace(rootDir: string, fetchImpl: () => Promise<Response>): Promise<{ ok: boolean; message?: string }>
  }
  const add = (payload: unknown) => registerCodevalancheOnboardingWorkspace("\\\\nas\\work\\app", async () => Response.json(payload, { status: 400 }))
  assert.deepEqual({ ...await add(REFUSAL) }, { ok: false, message: EN["studio.failure.networkFolder"] })
  assert.deepEqual({ ...await add({ error: "Something else in English." }) }, { ok: false, message: EN["studio.onboarding.project.registerFailedNoReason"] })
})

test("the New project window says why a network folder was not added, in the reader's language", async (t) => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import { createElement } from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheStudioNewHubDialog } from "@/app/studio/_components/CodevalancheStudioNewHubDialog";
      globalThis.fetch = async () => new Response(JSON.stringify(globalThis.answer), { status: 400 });
      createRoot(document.getElementById("root")).render(createElement(CodevalancheStudioNewHubDialog, {
        variant: "project", open: true, onOpenChange() {}, subject: { tenantId: "t", userId: "u" },
        openCoordinator: async () => "unused", onCreated() { globalThis.created = true },
      }));
      globalThis.__ready = true;
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": `exports.useRouter=()=>({refresh(){}});` },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": `exports.useCodevalancheTextDirection=()=>"ltr";`,
      "lib/desktop/codevalancheDesktopModeClient": `
        exports.pickCodevalancheDesktopWorkspaceFolderFromGlobal=async()=>({ok:true,path:"\\\\\\\\nas\\\\work\\\\app"});
        exports.pickCodevalancheDesktopGithubImportFolderFromGlobal=async()=>({canceled:true});`,
    },
  }), { origin: "https://codevalanche-component.test" })
  await page.getByTestId("new-hub-context-empty").click()
  await page.getByTestId("new-project-folder").waitFor()
  await page.evaluate((answer) => { (globalThis as any).answer = answer }, REFUSAL)
  await page.getByTestId("new-hub-create").click()
  await page.getByText(RO["studio.failure.networkFolder"] as string).waitFor()
  await page.evaluate(() => { (globalThis as any).answer = { ok: false, error: "Something else in English." } })
  await page.getByTestId("new-hub-create").click()
  await page.getByText(RO["studio.shell.createWorkspaceFailed"] as string).waitFor()
  assert.equal(await page.getByText("Something else in English.").count(), 0)
  assert.equal(await page.evaluate(() => (globalThis as any).created), undefined)
  assert.deepEqual(errors, [])
})
