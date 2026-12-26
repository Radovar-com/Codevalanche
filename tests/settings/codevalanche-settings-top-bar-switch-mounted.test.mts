import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"

/** The key the real shell view gives its tree, so the test follows the product's own expression. */
function shellTreeKey() {
  const source = readFileSync(new URL("../../app/studio/_components/CodevalancheStudioShellWorkspaceView.tsx", import.meta.url), "utf8")
  const expression = /<CodevalancheStudioArtifactsProvider key=\{(.+?)\} workspaceId=/u.exec(source)?.[1]
  assert.ok(expression)
  const treeKeyOf = /workspaceTreeKey \} = useCodevalancheStudioWorkspaceTree\((.+)\)/u.exec(source)?.[1]
  const hook = treeKeyOf ? `const workspaceTreeKey = useCodevalancheStudioWorkspaceTreeKey(${treeKeyOf}, newBarEnabled)` : ""
  return { expression, hook, imports: hook ? "import {useCodevalancheStudioWorkspaceTreeKey} from '@/app/studio/_components/useCodevalancheStudioWorkspaceTreeKey';" : "" }
}

test("switching the top bar keeps the open Settings page; only the previous bar starts a new tree for another project", async t => {
  const { expression, hook, imports } = shellTreeKey()
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';${imports}
    function Settings(){const[page,setPage]=React.useState('General');return <button onClick={()=>setPage('Appearance')}>{page}</button>;}
    function View(input){const newBarEnabled=input.newBarEnabled;const selectedWorkspace=input.selectedWorkspace;${hook}
      return <React.Fragment key={${expression}}><Settings/></React.Fragment>;}
    function App(){const[state,set]=React.useState({newBarEnabled:true,selectedWorkspace:{id:'one',rootDir:'/one'}});window.__set=patch=>set(now=>({...now,...patch}));return <View {...state}/>;}
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
  ` })
  t.after(() => assert.deepEqual(errors, []))
  const button = page.getByRole("button")
  const set = (patch: unknown) => page.evaluate(value => (window as any).__set(value), patch as never)
  await button.click()
  assert.equal(await button.innerText(), "Appearance")
  await set({ newBarEnabled: false })
  await settled(page)
  assert.equal(await button.innerText(), "Appearance", "turning the new bar off")
  await set({ newBarEnabled: true })
  await settled(page)
  assert.equal(await button.innerText(), "Appearance", "turning it on again")
  await set({ selectedWorkspace: { id: "two", rootDir: "/two" } })
  await settled(page)
  assert.equal(await button.innerText(), "Appearance", "the new bar keeps the tree")
  await set({ newBarEnabled: false })
  await set({ selectedWorkspace: { id: "three", rootDir: "/three" } })
  await settled(page)
  assert.equal(await button.innerText(), "General", "the previous bar starts a new one")
})
