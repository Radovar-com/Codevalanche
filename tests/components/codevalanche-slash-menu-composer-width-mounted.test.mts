import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { typographyScaleToCssVars } from "../../lib/ui/typography-scale.ts"
import { createDefaultCodevalancheDesktopSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"

/**
 * One scale (16 Nov 2026): the "/" menu follows the text size (480 units wide), and never runs past the composer it
 * opens from (`w-[min(calc(var(--cv-u)*480),100%,calc(100vw-2rem))]`). Before the cap, at text size 24 the menu was
 * 823 px wide over a 658 px composer, and its end edge was cut by the conversation column.
 */
const entry = `import React from "react";import {createRoot} from "react-dom/client";
import {CodevalancheStudioSlashCommandMenu} from "@/app/studio/_components/CodevalancheStudioSlashCommandMenu";
import {CodevalancheStudioComposerForm,CodevalancheStudioComposerSurface} from "@/app/studio/_components/CodevalancheStudioComposerSurface";
const commands=[
  {id:"goal",label:"/goal",title:"goal",description:"Objective",kind:"insert",insertText:"/goal ",source:"app"},
  {id:"permissions",label:"/permissions",title:"permissions",description:"Choose what the agent may do without asking",kind:"insert",insertText:"/permissions ",source:"app",disabledReason:"This control is not available in the current view."},
];
// The menu's translator reads the desktop settings, as in the app.
const fixtureSettings=${JSON.stringify(createDefaultCodevalancheDesktopSettings())};
const nativeFetch=window.fetch.bind(window);window.fetch=(input,init)=>new URL(typeof input==="string"?input:input.url,location.href).pathname==="/api/codevalanche-desktop/settings"
  ?Promise.resolve(Response.json({ok:true,settings:fixtureSettings,providerReadiness:[],source:"file",writable:true,error:null})):nativeFetch(input,init);
function App(){const ref=React.useRef(null);
  return <div style={{paddingTop:420}}><CodevalancheStudioComposerForm data-testid="composer" isNewConversationDraft={false}>
    <CodevalancheStudioComposerSurface data-testid="composer-surface" isNewConversationDraft={false} style={{height:48}}>
      <CodevalancheStudioSlashCommandMenu onDismiss={()=>{}} id="slash" menuRef={ref} commands={commands} activeIndex={0} notice="The AI app's commands cannot be listed now. /goal keeps working." harnessLabel="Claude" onActiveIndexChange={()=>{}} onSelectCommand={()=>{}}/>
    </CodevalancheStudioComposerSurface>
  </CodevalancheStudioComposerForm></div>}
createRoot(document.getElementById("root")).render(<App/>);window.__ready=true;`

test("one scale: the slash menu is 480 units wide and never wider than its composer, at 14 and 24", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry, stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB } }, { viewport: { width: 900, height: 700 } })
  t.after(() => assert.deepEqual(errors, [], "the menu raises no page errors"))
  await page.getByRole("listbox").waitFor()
  const measured: Record<string, unknown> = {}
  for (const size of [14, 24]) {
    await page.evaluate(vars => { for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value) }, typographyScaleToCssVars(size))
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished))) // the enter motion scales the surface
    const g = await page.evaluate(() => {
      const box = (node: Element) => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width } }
      const menu = document.querySelector('[role="listbox"]')!
      return {
        menu: box(menu), composer: box(document.querySelector('[data-testid="composer"]')!),
        anchor: box(document.querySelector('[data-testid="composer-surface"]')!.firstElementChild!),
        owners: [...menu.querySelectorAll('[data-testid="codevalanche-slash-command-owner"]')].map(box),
        scrollsSideways: menu.scrollWidth > menu.clientWidth,
      }
    })
    assert.equal(g.composer.width, 680, `${size}: the composer form is 680 px in the 900 px window`)
    assert.equal(g.anchor.width, 658, `${size}: the menu anchors inside the composer's border and padding`)
    assert.ok(Math.abs(g.menu.left - g.anchor.left) <= 0.5, `${size}: the menu starts at the editor's start edge (${g.menu.left} vs ${g.anchor.left})`)
    // At text size 24, 480 scaled units exceed the editor's inner width.
    const expected = size === 14 ? 480 : 658
    assert.ok(Math.abs(g.menu.width - expected) <= 0.5, `${size}: the menu is ${expected} px wide; got ${g.menu.width}`)
    assert.ok(g.menu.right <= g.anchor.right + 0.5, `${size}: the menu ends at ${g.menu.right}, inside the editor's ${g.anchor.right}`)
    assert.equal(g.owners.length, 2, `${size}: both rows show who runs the command`)
    for (const owner of g.owners) assert.ok(owner.right <= g.menu.right, `${size}: the owner badge ends inside the menu (${owner.right} <= ${g.menu.right})`)
    assert.equal(g.scrollsSideways, false, `${size}: the menu never scrolls sideways`)
    measured[size] = g
  }
  console.log("slash menu measurements", JSON.stringify(measured))
})
