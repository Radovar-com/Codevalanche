import assert from "node:assert/strict"
import test from "node:test"
import {readFileSync} from "node:fs"
import {runInNewContext} from "node:vm"
import ts from "typescript"
import * as jsxRuntime from "react/jsx-runtime"
import {renderToStaticMarkup} from "react-dom/server"

// Place under tests/. Render component outputs before any account action. No host bridge.
const active = "studio.account.activeWork"
function draw(scope:string|null, owner:string|null, work:boolean, loaded:boolean, authorized=true) {
  const values:any[] = []
  let index = 0
  const effects:Function[] = []
  const hooks = {
    useState(initial:any) {
      const i = index++
      if (!(i in values)) values[i] = initial
      return [values[i], (next:any)=>{ values[i] = next }]
    },
    useRef:(current:unknown)=>({current}),
    useCallback:(f:Function)=>f,
    useEffect:(effect:Function)=>effects.push(effect),
  }
  const modules:Record<string,any> = {
    "react/jsx-runtime":jsxRuntime, react:hooks,
    "next/navigation":{useSearchParams:()=>new URLSearchParams()},
    "codevalancheStudioErrors":{},
    "codevalancheStudioLocalization":{useCodevalancheStudioLocalization:()=>({t:(k:string)=>k})},
    "useCodevalancheSession":{useCodevalancheSession:()=>({
      authorized, session:{tenantId:"team",userId:"one",guestProjects:"apart"},
      status:"authenticated",isLoading:false,
    })},
    "codevalancheAccountSession":{isCodevalancheRealAccountSession:()=>false},
    "codevalancheAccountAuthErrorMessages":{},
    "codevalancheAccountAuthReloadBackoff":{},
    "codevalancheWelcomeScreenVisibility":{},
    "codevalancheStudioPageHeartbeatModel":{},
    "codevalancheRouteRequest":{requestCodevalancheRoute:()=>assert.fail("no request permitted")},
    "index":{codevalancheRoutePath:(route:string)=>route},
    "notificationStateRead":{notificationSessionScope:()=>scope},
    "useCodevalancheRunningWork":{
      CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS:15000,
      useCodevalancheRunningWork:()=>({
        sessionScope:owner,loaded,items:work?[{runId:"private-run",title:"private-title"}]:[],
      }),
    },
    "CodevalancheWelcomeView":{CodevalancheWelcomeView:(p:any)=>[p.subtitle,p.welcomeNotice]},
    "confirm-dialog":{ConfirmDialog:(p:any)=>p.open?[p.description,p.children]:null},
  }
  function load(path:string) {
    const source = readFileSync(new URL("../../app/"+path+".tsx",import.meta.url),"utf8")
    const js = ts.transpileModule(source,{fileName:path+".tsx",compilerOptions:{
      target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.CommonJS, jsx:ts.JsxEmit.ReactJSX,
    }}).outputText
    const exports:any = {}
    runInNewContext(js, {exports,window:{localStorage:{getItem:()=>null}},require:(id:string)=>{
      const key = id.startsWith("react") || id === "next/navigation" ? id : id.split("/").at(-1)!.replace(/\.tsx?$/,"")
      if (key === "CodevalancheAccountWorkNotice" && !modules[key]) modules[key] = load("studio/_components/"+key)
      assert.ok(Object.hasOwn(modules,key),id)
      return modules[key]
    }})
    return exports
  }
  const {LoginModal} = load("_components/LoginModal")
  const {CodevalancheLogoutConfirmDialog} = load("studio/_components/CodevalancheLogoutConfirmDialog")
  assert.equal(LoginModal(),null)
  // Run only the local account-choice read. Never run capabilities, focus, navigation or sign-out effects.
  effects[0]!()
  index=0
  const entry = LoginModal()
  assert.ok(entry)
  values.length=0
  index=0
  const exit = CodevalancheLogoutConfirmDialog({open:true,onOpenChange:()=>assert.fail("no action")})
  assert.ok(exit)
  return [renderToStaticMarkup(entry),renderToStaticMarkup(exit)]
}

test("login and logout warn before switching with active work and expose no details",()=>{
  const text = draw("current","current",true,true)
  for (const html of text) {
    assert.ok(html.includes(active),html)
    assert.doesNotMatch(html,/private-run|private-title/)
  }
  assert.match(text[1]!,/studio\.logout\.guestProjects/)
})

test("empty, stale, unavailable and unauthorized activity stays hidden",()=>{
  for (const args of [
    ["current","other",true,true],["current","current",false,true],
    [null,null,true,true],["current","current",true,false],["current","current",true,true,false],
  ] as const) {
    const text = draw(args[0],args[1],args[2],args[3],args.length === 5 ? args[4] : true)
    assert.match(text[1]!,/studio\.logout\.guestProjects/)
    for (const html of text) assert.doesNotMatch(html,/activeWork|private-run|private-title/)
  }
})

test("each Studio translation supplies a literal account work warning",()=>{
  const missing:string[] = []
  for (const locale of "ar de en es fr hi id it ja ko ptBR ro ru ta tr vi zhHans zhHant".split(" ")) {
    const text = readFileSync(new URL("../../lib/localization/bundles/"+locale+"Studio.ts",import.meta.url),"utf8")
    const tree = ts.createSourceFile(locale+".ts",text,ts.ScriptTarget.ESNext)
    const matches:string[] = []
    function visit(node:ts.Node) {
      if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text===active
          && ts.isStringLiteralLike(node.initializer)) matches.push(node.initializer.text.trim())
      ts.forEachChild(node,visit)
    }
    visit(tree)
    if (matches.length!==1 || !matches[0] || matches[0]===active) missing.push(locale)
  }
  assert.deepEqual(missing,[])
})
