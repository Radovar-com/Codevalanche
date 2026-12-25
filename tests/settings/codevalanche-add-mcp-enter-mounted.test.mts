import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"

test("Enter adds the MCP server once it is complete, and only once", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {AddMcpDialog} from '@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsAddMcpDialog';
    window.fetch=()=>new Promise(()=>{});window.__sent=[];
    createRoot(document.getElementById('root')).render(<AddMcpDialog open onOpenChange={()=>{}} onSubmit={value=>{window.__sent.push(value.name);return new Promise(()=>{});}}/>);window.__ready=true;
  ` })
  t.after(() => assert.deepEqual(errors, []))
  const sent = () => page.evaluate(() => (window as any).__sent)
  const name = page.getByTestId("codevalanche-plugins-add-name")
  await name.fill("Local")
  await name.press("Enter")
  assert.deepEqual(await sent(), [], "no address and no command yet")
  const args = page.getByTestId("codevalanche-plugins-add-args")
  await page.getByTestId("codevalanche-plugins-add-command").fill("npx")
  await args.fill("-y server")
  await args.press("Enter")
  await settled(page)
  assert.deepEqual(await sent(), ["Local"])
  await args.press("Enter")
  await settled(page)
  assert.deepEqual(await sent(), ["Local"], "a save under way is not sent again")
})

test("an address without http:// or https:// says what it needs, and is not dropped for the command", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {AddMcpDialog} from '@/app/studio/settings/_components/CodevalancheDesktopSettingsPluginsAddMcpDialog';
    window.fetch=()=>new Promise(()=>{});
    createRoot(document.getElementById('root')).render(<AddMcpDialog open onOpenChange={()=>{}} onSubmit={async()=>true}/>);window.__ready=true;
  ` })
  const url = page.getByTestId("codevalanche-plugins-add-url")
  const said = page.getByTestId("codevalanche-plugins-add-url-refused")
  const add = page.getByTestId("codevalanche-plugins-add-submit")
  await page.getByTestId("codevalanche-plugins-add-name").fill("Docs")
  await page.getByTestId("codevalanche-plugins-add-command").fill("npx")
  await url.fill("mcp.example.com/sse")
  await said.getByText("The address must start with http:// or https://.").waitFor()
  assert.equal(await add.isDisabled(), true)
  await url.fill("https:/")
  assert.equal(await said.count(), 0, "still being typed")
  await url.fill("https://mcp.example.com/sse")
  assert.equal(await said.count(), 0)
  assert.equal(await add.isDisabled(), false)
  assert.deepEqual(errors, [])
})
