import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// On Linux the app's web view saves a file without showing anything, so the page says where it went.
for (const [platform, said] of [["linux", 1], ["win32", 0]] as const) {
  test(`a page saved as a file on ${platform} ${said ? "says where it goes" : "is left to the web view's own download notice"}`, async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
      stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
      stubsByModule: {
        "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
        "app/studio/_components/CodevalancheStudioPageComparison": `exports.CodevalancheStudioPageComparison=()=>null;`,
        "app/studio/_components/CodevalancheStudioPageProposals": `exports.CodevalancheStudioPageProposals=()=>null;exports.usePageProposals=()=>null;`,
        "app/studio/_components/useStudioBoard": `exports.saveBoard=async()=>null;`,
        "app/studio/_components/CodevalancheStudioArtifactsContext": `exports.useStudioArtifacts=()=>({workspaceId:"shop",pages:[],boards:[],selectedPage:null,removePage(){},setPageVersion(){},refresh(){},openBoardId(){}});`,
      },
      entry: `
        import React from 'react';import {createRoot} from 'react-dom/client';
        import {CodevalancheStudioPageToolbar} from '@/app/studio/_components/CodevalancheStudioPageToolbar';
        window.fetch=async()=>Response.json({ok:true});
        window.codevalancheDesktop={enabled:true,source:"local-sidecar",platform:${JSON.stringify(platform)}};
        const doc={pageId:"p1",title:"Weekly plan",version:1,latestVersion:1,source:"<h1>Plan</h1>",versions:[{version:1}]};
        createRoot(document.getElementById('root')).render(<CodevalancheStudioPageToolbar document={doc} mode="preview" setMode={()=>{}}/>);globalThis.__ready=true;
      `,
    }))
    const download = page.waitForEvent("download")
    await page.getByRole("button", { name: "More" }).click()
    await page.getByRole("menuitem", { name: "Save as file" }).click()
    assert.equal((await download).suggestedFilename(), "Weekly plan.html")
    if (said) await page.getByTestId("page-saving").getByText("Saving to your Downloads folder.").waitFor()
    assert.equal(await page.getByTestId("page-saving").count(), said)
    assert.deepEqual(errors, [])
  })
}
