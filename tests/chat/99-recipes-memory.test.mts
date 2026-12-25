import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import * as recipes from "../../lib/recipes/codevalancheRecipes.ts"

// Place under tests/. The two stores model independent origins. No browser, port or disk profile.
const source = readFileSync(new URL("../../app/studio/_components/useCodevalancheRecipes.ts", import.meta.url), "utf8")
const js = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
} }).outputText
type Owner = { tenantId: string, userId: string, accountTenantId?: string, accountUserId?: string }
// Existing profiles keep the old unscoped key even if the implementation changes.
const LEGACY_RECIPE_KEY = "codevalanche-recipes"
const a = { tenantId: "team", userId: "one" }
const b = { tenantId: "team", userId: "two" }
const c = { tenantId: "other", userId: "one" }
const row = (name: string) => ({ id: name, name, text: name })
function origin(port: number) {
  const values = new Map<string,string>()
  const storage = {
    getItem: (key:string) => values.get(key) ?? null,
    setItem: (key:string, value:string) => { values.set(key, value) },
  }
  recipes.saveRecipes(storage,[row("unowned-" + port)])
  const legacy = storage.getItem(LEGACY_RECIPE_KEY)
  assert.ok(legacy, "the unscoped recipe was written under its historical key")
  const intact = () => assert.equal(storage.getItem(LEGACY_RECIPE_KEY), legacy)
  return { port, values, storage, intact }
}

function mount(site: ReturnType<typeof origin>) {
  let identity: {session: Owner | null, authorized: boolean, sessionGeneration: number}
  const browser = Object.assign(new EventTarget(), {
    localStorage: site.storage, location: { port: String(site.port) },
  })
  // Preserve state across renders. Observe the first render separately, before any effects.
  const cells: any[] = []
  let cursor = 0
  let pending: (() => void)[] = []
  const hooks = {
    useState(initial:any) {
      const i = cursor++
      if (!(i in cells)) cells[i] = initial
      return [cells[i], (v:any) => { cells[i] = typeof v === "function" ? v(cells[i]) : v }]
    },
    useCallback(fn:Function, deps:unknown[]) {
      const i = cursor++
      if (!cells[i] || deps.some((d,j) => !Object.is(d,cells[i].deps[j]))) cells[i] = {fn,deps}
      return cells[i].fn
    },
    useEffect(effect:Function, deps:unknown[]) {
      const i = cursor++
      if (!cells[i] || deps.some((d,j) => !Object.is(d,cells[i].deps[j]))) {
        pending.push(() => { cells[i]?.dispose?.(); cells[i] = {deps,dispose:effect()} })
      }
    },
  }
  const modules:Record<string,unknown> = {
    react:hooks,
    "@/lib/recipes/codevalancheRecipes": recipes,
    "@/lib/localization/codevalancheLocalizationRuntime": {useCodevalancheLocalization:()=>({loaded:true,translator:{locale:"en"}})},
    "@/lib/localization/codevalancheStudioLocalization": {translateCodevalancheStudio:(k:string)=>k},
    "@/lib/codevalanche/session/useCodevalancheSession": {useCodevalancheSession:()=>identity},
    "@/lib/codevalanche/session/codevalancheSessionStore": {getCodevalancheSessionSnapshot:()=>identity},
  }
  const exports:any = {}
  runInNewContext(js, { window:browser, exports, Event, require:(id:string) => {
    const key = id.replace(/\.ts$/,"")
    assert.ok(Object.hasOwn(modules,key),id)
    return modules[key]
  }})
  const render = () => { cursor = 0; return exports.useCodevalancheRecipes() }
  const names = (view:any) => Array.from(view.recipes,(r:any)=>r.name)
  const select = (session:Owner|null) => {
    identity = {session,authorized:!!session,sessionGeneration:(identity?.sessionGeneration ?? 0)+1}
    const first = names(render())
    for (const effect of pending.splice(0)) effect()
    const view = render()
    assert.equal(pending.length,0)
    return {first,names:names(view),ready:view.ready,write:(name:string)=>view.update(()=>[row(name)])}
  }
  return {select, names:()=>names(render())}
}

test("recipes require both tenant and user before seeding defaults", () => {
  for (const owner of [null, {...a,tenantId:""}, {...a,userId:""}, {...a,userId:" "}]) {
    const site = origin(4101)
    const disabled = mount(site).select(owner)
    assert.deepEqual(disabled.first, [])
    assert.deepEqual(disabled.names, [])
    assert.equal(disabled.ready,false)
    assert.equal(disabled.write("forbidden"),false)
    assert.equal(site.values.size,1)
    site.intact()
  }
  const site = origin(4101)
  site.values.clear()
  const page = mount(site)
  assert.equal(page.select({...a,tenantId:""}).ready,false)
  assert.equal(site.values.size,0)
  assert.equal(page.select(a).names.length,6)
  assert.equal(site.values.size,1)
  assert.equal(site.values.has(LEGACY_RECIPE_KEY),false)
})

test("recipe switches on one port isolate the first frame and reject stale edits", () => {
  const site = origin(4101)
  const page = mount(site)
  const owner = page.select(a)
  assert.equal(owner.names.length,6)
  assert.equal(owner.write("first"),true)
  assert.deepEqual(page.names(),["first"])
  let index = 0
  for (const other of [b,c,{...a,accountUserId:"linked"},{...a,accountUserId:"linked",accountTenantId:"different"}]) {
    const next = page.select(other)
    assert.deepEqual(next.first,[])
    assert.equal(next.names.length,6)
    assert.equal(owner.write("late"),false)
    assert.equal(next.write("other-"+ ++index),true)
    assert.deepEqual(page.names(),["other-"+index])
    site.intact()
  }
  assert.deepEqual(page.select(null).names,[])
  assert.deepEqual(page.select(a).names,["first"])
  assert.equal(owner.write("late"),false)
  assert.deepEqual(mount(site).select(a).names,["first"])
  assert.deepEqual(mount(site).select(b).names,["other-1"])
  site.intact()
})

test("recipe reloads on preferred and temporary ports never claim legacy or peer rows", () => {
  const preferred = origin(4101), temporary = origin(4102)
  for (const [site,first,second] of [[preferred,a,b],[temporary,b,a]] as const) {
    for (const person of [first,second]) {
      const view = mount(site).select(person)
      assert.deepEqual(view.first,[])
      assert.equal(view.names.length,6)
      assert.equal(view.write(person.userId+"-"+site.port),true)
      site.intact()
    }
  }
  for (const site of [preferred,temporary,preferred]) {
    for (const person of [b,a]) {
      assert.deepEqual(mount(site).select(person).names,[person.userId+"-"+site.port])
      site.intact()
    }
  }
})

test("safe reset preserves scoped recipes for each identity and removes unrelated entries", () => {
  const script = readFileSync(new URL("../../desktop/src-tauri/src/commands/authorities/safe_reset/clear_window.js", import.meta.url), "utf8")
  const legacy = LEGACY_RECIPE_KEY
  const key = (scope:unknown[]) => legacy+":"+JSON.stringify(scope)
  const first = key(["team","one",null,null])
  const second = key(["team","two","linked","other"])
  const local:Record<string,string> = {
    [legacy]:"unowned", [first]:"first", [second]:"second", [key([])]:"invalid",
    [key(["","one",null,null])]:"missing tenant", [key(["team"," ",null,null])]:"missing user",
    [legacy+":draft"]:"other", draft:"unsent",
  }
  Object.defineProperties(local,{
    getItem:{value:(k:string)=>local[k]??null},
    setItem:{value:(k:string,v:string)=>{local[k]=v}},
    removeItem:{value:(k:string)=>{delete local[k]}},
  })
  const load=()=>runInNewContext(script.replace("__RESET__","scoped").replace("__KEPT__","[]"),{
    localStorage:local,sessionStorage:{clear(){}},indexedDB:{deleteDatabase(){}},
  })
  load()
  assert.equal(local[first],"first")
  assert.equal(local[second],"second")
  assert.equal(local[legacy],"unowned")
  assert.deepEqual(Object.keys(local).sort(),[legacy,first,second,"codevalanche-studio:safe-reset"].sort())
  local.draft="new"
  load()
  assert.equal(local.draft,"new")
})
