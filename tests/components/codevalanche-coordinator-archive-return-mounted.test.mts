import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

test("an archived coordinator retains the sidebar's current close-archive action", async t => {
  const source = ts.createSourceFile("lists.tsx", readFileSync("app/studio/_components/CodevalancheStudioSidebarListsView.tsx", "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let expression: ts.ConditionalExpression | undefined
  const visit = (node: ts.Node) => {
    if (ts.isConditionalExpression(node) && ts.isJsxElement(node.whenFalse)
      && node.whenFalse.openingElement.attributes.properties.some(attribute => ts.isJsxAttribute(attribute)
        && attribute.name.getText(source) === "data-testid" && attribute.initializer
        && ts.isStringLiteral(attribute.initializer) && attribute.initializer.text === "sidebar-projects-header")) expression = node
    ts.forEachChild(node, visit)
  }
  visit(source); assert.ok(expression, "exercise the actual archive header visibility and close control")
  const parent = ts.createSourceFile("sidebar.tsx", readFileSync("app/studio/_components/CodevalancheStudioConversationSidebar.tsx", "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let toggle: ts.Expression | undefined
  const visitParent = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText(parent) === "onToggleArchived") toggle = node.initializer
    ts.forEachChild(node, visitParent)
  }
  visitParent(parent); assert.ok(toggle, "use the real parent's archived-state handler")
  const script = await buildCodevalancheChromiumBundle({ stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection=()=>"ltr";',
  }, stubsBySpec: { "next/link": 'const React=require("react");module.exports=props=>React.createElement("a",props);' }, entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioSidebarFilterMenu} from '@/app/studio/_components/CodevalancheStudioSidebarOrganizerViews';
    import {Button} from '@/components/ui/button';import {ChevronDown,X} from 'lucide-react';
    import {cn} from '@/lib/utils';import {translateCodevalancheStudio as studioT} from '@/lib/localization/codevalancheStudioLocalization';
    function App(){const homeClean=true,sections={projects:true},toggleSection=()=>{},onNewProject=undefined,ORGANIZER_ICON_BUTTON_CLASS='';
      const [isArchivedOpen,setIsArchivedOpen]=React.useState(true),organizerState={projectView:'by-project',sortKey:'updated'};
      const input={onToggleArchived:${toggle.getText(parent)},onProjectViewChange(){},onSortKeyChange(){}};
      return <aside>{${expression.getText(source)}}<output>{String(isArchivedOpen)}</output></aside>}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;` })
  const f = await openCodevalancheChromiumBundle(t, script, { initialCss: await motionRegressionCss() })
  assert.equal(await f.page.getByTestId("sidebar-projects-header").count(), 1, "archive never hides its return control")
  await f.page.getByTestId("sidebar-archived-close").click()
  assert.equal(await f.page.locator("output").innerText(), "false")
  assert.equal(await f.page.getByTestId("sidebar-projects-header").count(), 0, "closing restores the context that hides the project header")
  assert.deepEqual(f.errors, [])
})
