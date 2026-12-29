import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import {readFile} from "node:fs/promises"
import test from "node:test"
import ts from "typescript"
import {
  buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {CODEVALANCHE_SETTINGS_MESSAGES_EN, CODEVALANCHE_SETTINGS_MESSAGES_RO} from "../helpers/localizedTexts.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"

// Compile the shell's actual expressions, including titles, aliases and destination.
// Only the calls across the panel boundary are recorded. No desktop host is started.
async function settingsSource(){
  const url=new URL("../../app/studio/_components/CodevalancheStudioShellWorkspaceView.tsx",import.meta.url)
  const tree=ts.createSourceFile("Workspace.tsx",await readFile(url,"utf8"),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
  const imports=tree.statements.filter(ts.isImportDeclaration).filter(node=>
    ts.isStringLiteral(node.moduleSpecifier) && /\/codevalanche(?:Settings|Studio)Localization$/.test(node.moduleSpecifier.text)
  ).map(node=>node.getText(tree))
  const rows:string[]=[]
  function visit(node:ts.Node){
    if(ts.isJsxSelfClosingElement(node) && node.tagName.getText(tree)==="CodevalancheStudioCommandPalette"){
      for(const field of node.attributes.properties){
        if(!ts.isJsxAttribute(field) || field.name.getText(tree)!=="extraItems")continue
        const value=field.initializer
        if(!value || !ts.isJsxExpression(value) || !value.expression || !ts.isArrayLiteralExpression(value.expression))continue
        for(const row of value.expression.elements){
          if(ts.isObjectLiteralExpression(row) && row.properties.some(prop=>
            ts.isPropertyAssignment(prop) && prop.name.getText(tree)==="id" &&
            ts.isStringLiteral(prop.initializer) && prop.initializer.text.startsWith("settings:")
          ))rows.push(row.getText(tree))
        }
      }
    }
    ts.forEachChild(node,visit)
  }
  visit(tree)
  if(!rows.length)throw Error("Workspace palette fixture needs the actual settings expressions")
  return {imports:imports.join("\n"),items:rows.join(",\n")}
}

test("Guest palette finds localized settings and preserves English aliases with Enter",async t=>{
  const source=await settingsSource()
  const css=await onboardingBrowserCss()
  const failures:unknown[]=[]
  let shot=0
  for(const lang of ["ro","en"] as const){
    const ro=lang==="ro"
    const messages=ro?CODEVALANCHE_SETTINGS_MESSAGES_RO:CODEVALANCHE_SETTINGS_MESSAGES_EN
    const script=await buildCodevalancheChromiumBundle({
      stubsByModule:{
        "lib/localization/codevalancheStudioLocalization":ro?CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB:CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
        "lib/localization/codevalancheLocalizationRuntime":`
          const messages=${JSON.stringify(messages)}
          exports.getCodevalancheLocalizationSnapshot=()=>({translator:{t:key=>messages[key]??key}})
          exports.useCodevalancheTextDirection=()=>"ltr"
        `,
        "lib/ui/codevalancheKeymapRuntime":"exports.useCodevalancheKeymap=()=>({})",
        "lib/ui/codevalancheAppearanceRuntime":"exports.useCodevalancheAppearance=()=>{throw Error('preview only')}",
        "app/studio/_components/useCodevalancheDesktopMenuKeyboard":"exports.readCodevalancheDesktopMenuKeyRouting=()=>'none'",
      },
      entry:`
        import React from "react"
        import {createRoot} from "react-dom/client"
        import {DEFAULT_CODEVALANCHE_THEME_STATE} from "@/lib/ui/theme-state"
        import {CodevalancheStudioCommandPalette} from "@/app/studio/_components/CodevalancheStudioCommandPalette"
        import {useCodevalancheStudioDialogOpenState} from "@/app/studio/_components/useCodevalancheStudioPanelFocusReturn"
        ${source.imports}
        window.actions=[]
        window.fetch=async()=>{throw Error("unexpected request")}
        const openSettings=id=>window.actions.push(id)
        const preview={state:DEFAULT_CODEVALANCHE_THEME_STATE,variant:"light",updateState:()=>window.actions.push("appearance-change")}
        function Host(){
          const [open,setOpen,returnFocusRef]=useCodevalancheStudioDialogOpenState()
          return <>
            <button onClick={()=>setOpen(true)}>Commands</button>
            <CodevalancheStudioCommandPalette open={open} onOpenChange={setOpen} returnFocusRef={returnFocusRef}
              onSelectAction={id=>window.actions.push("command:"+id)} previewAppearance={preview} extraItems={[${source.items}]}/>
          </>
        }
        createRoot(document.getElementById("root")).render(<Host/>)
        window.__ready=true
      `,
    })
    const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
      initialCss:css,language:lang,theme:"light",viewport:{width:960,height:680},
    })
    const launcher=page.getByRole("button",{name:"Commands",exact:true})
    const search=page.getByRole("combobox")
    const targets=[
      ["voice","Voce","Voice"],
      ["shortcuts","Comenzi rapide","Shortcuts"],
      ["appearance","Temă","Theme"],
    ] as const
    for(const local of ro?[true,false]:[false]){
      for(const [section,romanian,english] of targets){
        const query=(local?romanian:english).toLowerCase()
        const title=(ro?"Deschide setările · ":"Open settings · ")+(ro?romanian:english)
        await launcher.press("Enter")
        await search.waitFor()
        await search.pressSequentially(query)
        const selected=page.getByRole("option",{selected:true})
        const active=await selected.evaluateAll(rows=>rows.map(row=>({id:row.id,title:row.querySelector("span.block")?.textContent})))
        const targetId="codevalanche-studio-command-palette-option-settings:"+section
        const linked=await search.getAttribute("aria-activedescendant")===targetId
        shot++
        if(getEnvironment().ASTRA_SHOTS)await page.screenshot({
          path:getEnvironment().ASTRA_SHOTS+"/next-settingsfind-"+shot+".png",animations:"disabled",
        })
        await search.press("Enter")
        const calls:string[]=await page.evaluate(()=>Reflect.get(window,"actions").splice(0))
        if(!linked || active.length!==1 || active[0].id!==targetId || active[0].title!==title || calls.length!==1 || calls[0]!==section){
          failures.push({lang,query,section,title,active,linked,calls})
        }
        if(!calls.length && await search.isVisible())await search.press("Escape")
        await search.waitFor({state:"detached"})
        await page.waitForFunction(()=>document.activeElement?.textContent==="Commands")
      }
    }
    failures.push(...errors)
  }
  assert.deepEqual(failures,[])
})
