import { getEnvironment } from "../../lib/config/environment.ts"
import {test} from "node:test"
import assert from "node:assert/strict"
import {mkdir} from "node:fs/promises"
import {motionRegressionCss} from "../_helpers/codevalancheMotionRegression.mts"
import {localizedTexts} from "../helpers/localizedTexts.mts"
import {buildCodevalancheChromiumBundle,createCodevalancheStudioTranslatorStub,openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const output=getEnvironment().SUGGESTED_CAPTURES
const before=getEnvironment().SUGGESTED_BEFORE==="1"
if(output) test("suggested tasks on wide and narrow surfaces, English and Arabic",async t=>{
  await mkdir(output,{recursive:true})
  const initialCss=await motionRegressionCss()+"\nbody{background:var(--cv-surface);color:var(--cv-fg)} #root{padding:var(--cv-space-4)}"
  for(const lang of ["en","ar"]) {
    const rtl=lang==="ar"
    const messages={...localizedTexts("enStudio"),"studio.core.suggestedTaskStart":"Start","studio.core.suggestedTaskStartedHere":"Started here",...(rtl?localizedTexts("arStudio"):{})}
    const data=rtl?[
      ["إضافة اختبار لشاشة البحث","تحقق من البحث عند وجود نتائج وعندما لا توجد نتائج وعند انقطاع الاتصال بالإنترنت. احتفظ بشكل الشاشة الحالي."],
      ["تحديث دليل التثبيت","أضف خطوات التثبيت على هاتف جديد."],
    ]:[
      ["Write a test for search","The search screen has no tests. Cover a matching query, an empty result and a search without a network connection. Keep the existing layout unchanged."],
      ["Update the installation guide","Document the steps for a new phone."],
    ]
    const tool="codevalanche_suggest_task"
    const steps=data.map(([title,sentence],i)=>({id:String(i),kind:"tool",toolName:tool,label:tool,status:"done",output:{lines:[JSON.stringify({ok:true,title,sentence})],omittedLineCount:0}}))
    const script=await buildCodevalancheChromiumBundle({
      stubsByModule:{
        "lib/localization/codevalancheStudioLocalization":createCodevalancheStudioTranslatorStub(messages,lang),
        "app/studio/_components/useCodevalancheRunningWork":`
          exports.useCodevalancheRunningWork=()=>({loaded:true,items:[{runId:"started",workspaceId:"demo",conversationId:"chat",status:"running",liveness:"live",elapsedMs:60000}]})
        `,
        "lib/agent/codevalancheAgentProtocolClient":'exports.lookupCodevalancheAgentSendReceipt=async()=>({runId:"started",phase:"claimed"})',
        "app/studio/_components/codevalancheAgentRunStepsStore":`exports.useCodevalancheAgentRunSteps=()=>({snapshot:{runId:"run",settled:true,steps:${JSON.stringify(steps)}}})`,
      },
      entry:`
        import {createRoot} from "react-dom/client"
        import {SuggestedTasks,SuggestedTaskContext} from "@/app/studio/_components/CodevalancheSuggestedTasks"
        import {SuggestedTaskProgress} from "@/app/studio/_components/SuggestedTaskProgress"
        const actions={scope:"demo",open:()=>{},start:async(task,where,attempt)=>{attempt.link("chat");attempt.sent("key");return true},
          progress:(group,row)=> <SuggestedTaskProgress group={group} row={row} workspaceId="demo" workspaceRoot="/demo"/>}
        createRoot(document.getElementById("root")).render(
          <SuggestedTaskContext.Provider value={actions}>
            <p className="text-platform-body mb-4">${rtl?"تم حفظ الخريطة ويمكنك الآن فتحها دون اتصال بالإنترنت.":"The map is saved on your phone. You can now open it offline."}</p>
            <SuggestedTasks runId="run"/>
          </SuggestedTaskContext.Provider>)
        window.__ready=true
      `
    })
    for(const theme of ["light","dark"] as const)for(const width of [640,320]){
      const {page,errors}=await openCodevalancheChromiumBundle(t,script,{initialCss,theme,language:lang,direction:rtl?"rtl":"ltr",viewport:{width,height:460}})
      page.setDefaultTimeout(2500)
      const capture=async (stage:string)=>{
        await page.mouse.move(0,0)
        await page.evaluate(async()=>{ await Promise.all(document.getAnimations().filter(animation=>animation.effect?.getTiming().iterations===1).map(animation=>animation.finished.catch(()=>{}))) })
        const dimensions=await page.locator("#root").evaluate(el=>[el.clientWidth,el.scrollWidth])
        if(!before) assert.equal(dimensions[0],dimensions[1])
        await page.locator("#root").screenshot({path:`${output}/08-${stage}-${theme}-${width}-${lang}.png`})
      }
      await page.getByTestId("suggested-task").last().waitFor()
      await capture(before?"1-before":"2-choose")
      if(!before){
        await page.getByTestId("suggested-task-title").first().click()
        await capture("3-read")
        if(width===320 && !rtl) assert.ok(await page.getByTestId("suggested-task-text").evaluate(el=>el.scrollHeight>el.clientHeight))
        await page.getByTestId("suggested-task-new").click()
        await page.getByTestId("suggested-task-open").waitFor()
        await page.locator('[role="status"] bdi').waitFor({state:"attached"})
        await capture("4-started")
      }
      assert.deepEqual(errors,[])
      await page.close()
    }
  }
})
