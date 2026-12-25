// AnchoredPopover in real Chromium: a panel whose choice ends it closes itself
// through the `close` it is handed, so its owner keeps no open state; a plain
// panel stays as before.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const bundle = () => buildCodevalancheChromiumBundle({
  entry: `
  import React from 'react';import {createRoot} from 'react-dom/client';
  import {AnchoredPopover} from '@/components/ui/anchored-popover';
  window.__picked=[];
  function App(){return <div style={{padding:160}}>
    <AnchoredPopover label="Pick" openOnHover={false} testId="picker" content={({close})=>
      <button type="button" onClick={()=>{window.__picked.push('one');close()}}>One</button>}>
      <button type="button">Open picker</button>
    </AnchoredPopover>
    <AnchoredPopover label="Details" openOnHover={false} testId="details" content={<p>Plain details</p>}>
      <button type="button">Open details</button>
    </AnchoredPopover>
  </div>}
  createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
})

test("a picker panel closes itself after the choice, and a plain panel still opens and stays", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await bundle())
  await page.getByRole("button", { name: "Open picker" }).click()
  const picker = page.getByTestId("picker")
  await picker.waitFor()
  assert.equal(await page.getByRole("button", { name: "Open picker" }).getAttribute("aria-expanded"), "true")
  await picker.getByRole("button", { name: "One" }).click()
  await picker.waitFor({ state: "detached" })
  assert.equal(await page.getByRole("button", { name: "Open picker" }).getAttribute("aria-expanded"), "false")
  assert.deepEqual(await page.evaluate(() => (window as any).__picked), ["one"])

  // It opens again after closing itself.
  await page.getByRole("button", { name: "Open picker" }).click()
  await picker.waitFor()

  await page.getByRole("button", { name: "Open details" }).click()
  const details = page.getByTestId("details")
  await details.getByText("Plain details").waitFor()
  assert.deepEqual(errors, [])
})
