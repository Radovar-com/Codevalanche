// The desktop app uses this static layout, not the web layout.
import assert from "node:assert/strict"
import test from "node:test"
import {chromium} from "playwright"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("P17: the static desktop layout keeps its active page through independent overlay failures", async t => {
  const ui="app/studio/_components/"
  const session="lib/codevalanche/session/"
  const stubs:Record<string,string>={
    "components/ui/icons": CODEVALANCHE_ICON_STUB,
    "components/ui/dialog": "exports.FullscreenLayer=p=>p.children",
    "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/codevalanche/shellNotifications":"exports.codevalancheShellNotifications=[]",
    "lib/codevalanche/errorReports/codevalancheErrorReports":"exports.recordCodevalancheError=e=>window.reports.push(e.code)",
    "lib/desktop/codevalancheDesktopBootMilestoneClient":"exports.reportCodevalancheDesktopBootMilestone=()=>{}",
    "lib/desktop/codevalancheDesktopBootRequestsInFlight":"exports.startCodevalancheDesktopBootRequestTracker=()=>{}",
    "lib/ui/codevalancheStudioBackgroundReads":"exports.holdCodevalancheStudioBootBackgroundReads=()=>{};exports.startCodevalancheStudioBootAdmissionFallback=()=>{}",
    "desktop/studio-static/components/StaticStudioRendererPreferencesGate":"exports.useStaticStudioGuestChoice=()=>false",
    [session+"useCodevalancheSession"]:'exports.useCodevalancheSession=()=>({session:{tenantId:"t",userId:"u"},isLoading:false,sessionGeneration:1})',
    [session+"codevalancheAccountSession"]:"exports.isCodevalancheRealAccountSession=()=>true",
    [session+"codevalancheSessionStore"]:'exports.getCodevalancheSessionSnapshot=()=>({status:"authenticated",session:{tenantId:"t",userId:"u"}});exports.subscribeToCodevalancheSession=()=>()=>{}',
    [ui+"codevalancheStudioPageHeartbeatModel"]:"exports.reportCodevalancheStudioPageMounted=()=>{}",
    [ui+"boot/CodevalancheStudioStaticNavigationProvider"]:"exports.CodevalancheStudioStaticNavigationProvider=p=>p.children",
    [ui+"boot/CodevalancheStudioFirstSurfaceReadiness"]:"exports.CodevalancheStudioFirstSurfaceReadinessProvider=p=>p.children",
    [ui+"boot/useCodevalancheStudioAccountRestoreHold"]:"exports.useCodevalancheStudioAccountRestoreHold=()=>({restoreSeen:false,restoreRunning:false})",
    [ui+"boot/codevalancheStudioBootGateModel"]:'exports.CODEVALANCHE_STUDIO_BOOT_GATE_MARK_URL="data:image/svg+xml,<svg/>";exports.resolveCodevalancheStudioBootGateLimitMs=()=>5000',
    [ui+"boot/CodevalancheStudioBootGate"]:`
      exports.useCodevalancheStudioBootGate=()=>({covering:false,phase:"revealed",interactive:true,identityAdmitted:true,restoreUnavailable:false,register:{hold(){},release(){}},holdTrace:[]})
      exports.CodevalancheStudioBootGateProvider=p=>p.children
      exports.CodevalancheStudioBootGateCover=exports.CodevalancheStudioBootInputStatus=()=>null`,
    [ui+"CodevalancheAppIconBadge"]:"exports.CodevalancheAppIconBadgeProvider=p=>p.children",
    [ui+"CodevalancheGuestAdoptionDialog"]:"exports.CodevalancheGuestAdoptionProvider=p=>p.children",
    [ui+"CodevalancheWindowControls"]:"exports.CodevalancheWindowControls=exports.CodevalancheWindowCoverCaption=()=>null",
    "app/_components/PageContainer":"exports.PageContainer=p=>p.children",
    "app/_components/LoginModal":"exports.LoginModal=()=>null",
    [ui+"boot/CodevalancheStudioRestoreUnavailable"]:"exports.CodevalancheStudioRestoreUnavailable=()=>null",
  }
  const slots=[
    ["error-reports",ui+"CodevalancheErrorReportsBoot","CodevalancheErrorReportsBoot"],
    ["preferences-mirror",ui+"CodevalancheDurableRendererPreferencesMirror","CodevalancheDurableRendererPreferencesMirror"],
    ["offline",ui+"CodevalancheStudioOfflineBanner","CodevalancheStudioOfflineBanner"],
    ["damaged-settings",ui+"CodevalancheDamagedSettingsNotice","CodevalancheDamagedSettingsBanner"],
    ["global-sidebar","app/_components/GlobalSidebar","GlobalSidebar"],
    ["onboarding",ui+"onboarding/CodevalancheOnboardingGate","CodevalancheOnboardingGate"],
    ["quit",ui+"CodevalancheStudioQuitGate","CodevalancheStudioQuitGate"],
    ["page-heartbeat",ui+"CodevalancheStudioPageHeartbeat","CodevalancheStudioPageHeartbeat"],
    ["toasts","app/_components/AppToaster","AppToaster"],
    ["storage",ui+"storage/CodevalancheStorageDialog","CodevalancheStorageHost"],
    ["ui-state-picker",ui+"CodevalancheStudioUiStatePicker","CodevalancheStudioUiStatePicker"],
  ] as const
  for(const [name,path,symbol] of slots) stubs[path]=`exports.${symbol}=()=>window.part("${name}")`
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:stubs, stubsBySpec:{"next/navigation":'exports.usePathname=()=>"/studio"'},
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import Layout from "@/desktop/studio-static/app/studio/layout"
      import {PanelErrorBoundary} from "@/components/ui/panel-error-boundary"
      window.reports=[]
      window.part=name=>{
        if(name===window.fault) throw Error("synthetic "+name)
        return <span data-slot-test={name}>{name}</span>
      }
      function App(){
        const [fault,fail]=React.useState("")
        window.fault=fault
        window.fail=fail
        return <PanelErrorBoundary name="route" message="outer" retryLabel="retry">
          <Layout><textarea/></Layout>
        </PanelErrorBoundary>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  for(const [name] of slots) await t.test(name, async child=>{
    const {page,errors}=await openCodevalancheChromiumBundle(child,script,{browser})
    child.after(()=>page.context().close())
    page.setDefaultTimeout(5000)
    const target=page.locator(`[data-slot-test="${name}"]`)
    await target.waitFor().catch(e=>{throw Error(errors.join("\n")||String(e))})
    const draft=page.locator("textarea")
    await draft.fill("unfinished")
    await draft.evaluate(el=>{(window as any).original=el})
    await page.evaluate(part=>(window as any).fail(part),name)
    const notice=page.locator("[data-panel-error]")
    await notice.first().waitFor()
    assert.equal(await notice.getAttribute("data-panel-error"),name)
    assert.equal(await draft.evaluate(el=>el===document.activeElement && el===(window as any).original),true)
    await page.keyboard.type(" words")
    await page.evaluate(()=>(window as any).fail(""))
    await notice.getByRole("button").click()
    await target.waitFor()
    assert.equal(await draft.inputValue(),"unfinished words")
    assert.equal(await notice.count(),0)
    assert.deepEqual(await page.evaluate(()=>(window as any).reports),["SCREEN_CRASHED"])
    assert.deepEqual(errors.filter(e=>!e.includes("synthetic "+name)),[])
  })
})
