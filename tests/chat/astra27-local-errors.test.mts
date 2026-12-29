import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN, CODEVALANCHE_STUDIO_MESSAGES_AR } from "../helpers/localizedTexts.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"

for (const language of ["en", "ar"]) {
  test(`local failures stay with their controls and clear on success (${language})`, async t => {
    const rtl = language === "ar"
    const messages = { ...CODEVALANCHE_STUDIO_MESSAGES_EN, ...(rtl ? CODEVALANCHE_STUDIO_MESSAGES_AR : {}) }
    const script = await buildCodevalancheChromiumBundle({
      stubsBySpec: { "next/navigation": "const router={push(){}};exports.useRouter=()=>router" },
      stubsByModule: {
        "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>[]",
        "app/studio/_components/useCodevalancheRunningWork": "const items=[];exports.useCodevalancheRunningWork=()=>({items})",
        "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null",
        "app/studio/_components/AgentActivity": "exports.AgentActivity=()=>null",
        "app/studio/_components/useCodevalancheStudioProjectDecisions": "const rows=new Map();exports.useCodevalancheStudioDecisionsOverviewTasks=()=>rows",
        "lib/localization/codevalancheStudioLocalization": createCodevalancheStudioTranslatorStub(messages, language),
        "components/ui/toast": "exports.showToast=value=>window.notices.push(value.message)",
        "lib/desktop/settings/codevalancheDesktopSettingsClient": "exports.fetchCodevalancheDesktopSettings=async()=>({ok:true,settings:{browser:{webLinkDestination:'default_browser'}}})",
        "lib/desktop/codevalancheDesktopSettings": "exports.normalizeCodevalancheDesktopBrowserSettings=value=>value",
        "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
        "app/studio/_components/codevalancheStudioConversationData": "exports.fetchWorkspaceConversationList=async()=>{if(!window.success)throw Error('private');return []}",
        "app/studio/_components/codevalancheVisualProofClient": "module.exports={}",
        "lib/client-runtime/codevalancheRouteRequest": "module.exports={}",
        "components/ui/dialog": "exports.Dialog=()=>null",
      },
      entry: `
        import {createRoot} from "react-dom/client"
        import {updateCodevalancheStudioProjectTabs} from "@/app/studio/_components/codevalancheStudioProjectTabsStore"
        import {translateCodevalancheStudio as t} from "@/lib/localization/codevalancheStudioLocalization"
        import {CodevalancheStudioProjectTabBar as Tabs} from "@/app/studio/_components/CodevalancheStudioProjectTabBar"
        import {CodevalancheVisualProofCard as Proof} from "@/app/studio/_components/CodevalancheVisualProof"
        import {saveVisualProof, visualProofKey} from "@/app/studio/_components/codevalancheVisualProofStore"
        import {useConversationPermissionSave} from "@/app/studio/_components/containers/agentChatPermissionSave"
        import {CodevalancheStudioNativePermissionPicker as Picker} from "@/app/studio/_components/CodevalancheStudioNativePermissionPicker"
        import {INLINE_PROSE_LINK_CLASS} from "@/lib/ui/inline-chip-styles"
        import {StudioActionLink as Link} from "@/app/studio/_components/StudioActionLink"
        import {StudioActionError} from "@/app/studio/_components/StudioActionError"
        window.notices=[]
        window.calls=[]
        window.codevalancheDesktop={openExternal: async url=>{
          window.calls.push(url)
          if(window.calls.length===2) throw Error("private")
          return {ok:!!window.success}
        }}
        const ar=${rtl}
        const name=ar?"المسارات":"Trails"
        const permission={contractId:"codex",value:":read-only",native:{permissions:":read-only"}}
        const projects=[{id:"ws",name,rootDir:"C:/fixture",tenantId:"tenant",ownerId:"user",createdAt:"2026-11-01T00:00:00Z",updatedAt:"2026-11-01T00:00:00Z"}]
        window.fetch=async()=>Response.json({ok:true,openActions:[],cards:[],ownerQuestions:[]})
        updateCodevalancheStudioProjectTabs(()=>({tabs:[{workspaceId:"ws",conversationId:"chat",name}],closed:[],home:null}))
        function Screen() {
          const save=useConversationPermissionSave("fixture")
          window.pick=()=>save.track(permission.value,window.success?Promise.resolve():Promise.reject(Error("private")))
          return <div dir={ar?"rtl":"ltr"} className="mx-auto flex h-screen max-w-3xl flex-col gap-3 bg-[var(--cv-surface)] p-4 text-[var(--cv-fg)]">
            <Tabs workspaces={projects} selectedWorkspaceId="ws" selectedConversationId="chat" selectedConversationTitle="Map"
              hasNavigationRail={false} sidebarCollapsed={false} onToggleSidebar={()=>{}} onNavigateWorkspace={()=>{}} />
            <main className="no-scrollbar flex-1 overflow-auto p-2">
              <article className="cv-response-body cv-agent-response">
                <p className="cv-agent-paragraph mb-3">{ar?"الخريطة متاحة بدون إنترنت.":"The map is available offline."}</p>
                <p className="cv-agent-paragraph">{ar?"راجع ":"See the "}
                  <Link href="https://example.test/report" workspaceId="ws" useStudioBrowser className={INLINE_PROSE_LINK_CLASS}>{ar?"التقرير الكامل":"full report"}</Link>.
                </p>
              </article>
              <div className="mt-24"><Proof workspaceId="ws" conversationId="chat" runId="run"/></div>
            </main>
            <form>
              <textarea aria-label="Draft" defaultValue={ar?"أضف المسار التالي":"Add the next trail"} className="w-full rounded-xl border p-3" />
              <Picker harnessId="codex" catalog={{harnessId:"codex",providerSupported:true,profiles:[{id:":read-only",allowed:true}]}}
                discoveryStatus="ready" policyReady vocabulary={null} preferredProfileId={null} value={permission}
                harnessModeState={{status:"ready",mode:null}} hasPendingSelection onChange={()=>{}}/>
              {save.dismissPermissionSaveError && <StudioActionError message={t("studio.permissions.saveFailed")} onDismiss={save.dismissPermissionSaveError}/>}
            </form>
          </div>
        }
        const canvas=document.createElement("canvas")
        const ctx=canvas.getContext("2d")
        ctx.fillStyle="#dce8df";ctx.fillRect(0,0,300,150)
        ctx.strokeStyle="#497157";ctx.lineWidth=8;ctx.beginPath();ctx.moveTo(20,135);ctx.lineTo(140,46);ctx.lineTo(210,90);ctx.lineTo(280,10);ctx.stroke()
        saveVisualProof({workspaceId:"ws",conversationId:"chat",runId:"run",key:visualProofKey("ws","chat","run"),status:"captured",dataBase64:canvas.toDataURL().split(",")[1]}).then(()=>{
          const put=IDBObjectStore.prototype.put
          IDBObjectStore.prototype.put=function(record){
            const result=put.call(this,record)
            if(!window.success && record.status==="deleted")this.transaction.abort()
            return result
          }
          createRoot(document.getElementById("root")).render(<Screen/>)
          window.__ready=true
        })
      `,
    })
    const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
      direction: rtl ? "rtl" : "ltr", language, initialCss: await onboardingBrowserCss(), viewport: { width: 900, height: 650 },
    })
    page.setDefaultTimeout(2500)
    const link = page.getByRole("link")
    const proof = page.getByTestId("visual-proof-card")
    const project = page.getByTestId("project-tab-card")
    const toggle = page.getByTestId("project-tab")
    const remove = proof.getByRole("button", { name: String(messages["studio.visualProof.delete"]) })
    const retry = String(messages["studio.core.tryAgain"])
    const dismiss = String(messages["studio.core.dismiss"])
    const settle = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const rect = () => page.locator("article, textarea").evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()))
    await remove.waitFor()
    const before = await rect()
    await link.press("Enter")
    await settle()
    assert.deepEqual(await rect(), before)
    await remove.click()
    await page.evaluate(() => Reflect.get(window, "pick")())
    await settle()
    const shots = async (group: string) => {
      for (const width of [900, 340]) for (const theme of ["light", "dark"]) {
        await page.setViewportSize({ width, height: 650 })
        await page.emulateMedia({ colorScheme: theme })
        await page.waitForFunction(mode => document.documentElement.dataset.themeVariant === mode, theme)
        await page.evaluate(rtl => {document.documentElement.dir = rtl ? "rtl" : "ltr"}, rtl)
        if (group === "project") {
          await toggle.hover()
          await project.getByRole("alert").waitFor()
        }
        await settle()
        if (getEnvironment().ASTRA_SHOTS) await page.screenshot({path:`${getEnvironment().ASTRA_SHOTS}/${group}-${language}-${theme}-${width}.png`,animations:"disabled"})
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        if (group === "project") {
          await page.keyboard.press("Escape")
          await project.waitFor({state:"detached"})
          await page.mouse.move(10, 300)
        } else {
          const label = await link.boundingBox()
          const alert = await page.locator("article").getByRole("alert").boundingBox()
          assert.ok(label && alert && alert.y >= label.y + label.height - 1 && alert.y < label.y + label.height + 12,
            JSON.stringify({label,alert}))
        }
      }
    }
    await shots("chat")
    await toggle.hover()
    await project.getByRole("alert").waitFor()
    assert.deepEqual(errors, [])
    assert.deepEqual(await page.evaluate(() => Reflect.get(window, "notices")), [])
    assert.equal(await page.getByRole("alert").count(), 4)
    assert.equal(await project.getByRole("alert").count(), 1)
    assert.equal(await proof.getByRole("alert").count(), 1)
    assert.equal(await page.locator("form").getByRole("alert").count(), 1)
    await project.getByRole("button", { name: dismiss }).click()
    await project.waitFor({state:"detached"})
    await page.keyboard.press("Tab")
    await toggle.focus()
    await project.getByRole("alert").waitFor()
    await page.keyboard.press("Tab")
    assert.equal(await project.getByRole("button", { name: retry }).evaluate(node => document.activeElement === node), true)
    await page.evaluate(() => Reflect.set(window, "success", true))
    await project.getByRole("button", { name: retry }).click()
    await project.getByRole("alert").waitFor({state:"detached"})
    await page.keyboard.press("Escape")
    const local = page.locator("article").getByRole("alert")
    assert.ok((await local.innerText()).includes(String(messages["studio.links.openFailed"])))
    await local.getByRole("button", { name: retry }).click()
    assert.equal(await local.count(), 1)
    await local.getByRole("button", { name: retry }).click()
    await local.waitFor({state:"detached"})
    assert.deepEqual(await page.evaluate(() => Reflect.get(window,"calls")), Array(3).fill("https://example.test/report"))
    await page.evaluate(() => Reflect.get(window, "pick")())
    await remove.click()
    await proof.waitFor({ state:"detached" })
    assert.equal(await page.getByRole("alert").count(), 0)
    await page.evaluate(() => Reflect.set(window, "success", false))
    await page.locator("main").evaluate(main => {
      const article = main.querySelector("article")!
      article.style.marginTop = Math.max(0, main.clientHeight - article.offsetHeight - 14) + "px"
    })
    await link.click()
    await local.waitFor()
    const nearEditor = await link.boundingBox()
    const above = await local.boundingBox()
    assert.ok(nearEditor && above && above.y + above.height <= nearEditor.y + 1, JSON.stringify({nearEditor, above}))
    await local.getByRole("button", { name: dismiss }).click()
    await page.locator("article").evaluate(node => node.style.removeProperty("margin-top"))
    assert.equal(await local.count(), 0)
    await page.locator("textarea").focus()
    await shots("project")
    assert.deepEqual(errors, [])
  })
}
