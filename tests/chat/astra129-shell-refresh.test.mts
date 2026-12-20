import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const fixture = () => buildCodevalancheChromiumBundle({ entry: `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {flushSync} from 'react-dom';
  import {useCodevalancheStudioRouter} from '@/app/studio/_components/boot/useCodevalancheStudioRouter';
  globalThis.calls=[];
  globalThis.router={back:()=>globalThis.calls.push('back'),forward:()=>globalThis.calls.push('forward'),refresh:()=>globalThis.calls.push('legacy-refresh'),push:href=>globalThis.calls.push('push:'+href),replace:href=>globalThis.calls.push('replace:'+href),prefetch:href=>globalThis.calls.push('prefetch:'+href)};
  const root=createRoot(document.getElementById('root'));
  function View({override}) {
    globalThis.routed=useCodevalancheStudioRouter(globalThis.router,override?()=>globalThis.calls.push('bootstrap-refresh'):undefined);
    return <button onClick={()=>globalThis.routed.refresh()}>Refresh</button>;
  }
  globalThis.show=override=>flushSync(()=>root.render(<View override={override}/>));
  globalThis.show(false);
  globalThis.__ready=true;
` })

test("Astra129 legacy shell routing retains the original router and refresh behavior", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  assert.equal(await page.evaluate(() => globalThis.routed === globalThis.router), true)
  await page.getByRole("button", { name: "Refresh" }).click()
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ["legacy-refresh"])
  assert.deepEqual(errors, [])
})

test("Astra129 static shell refresh uses its callback and preserves every navigation method", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.evaluate(() => globalThis.show(true))
  await page.getByRole("button", { name: "Refresh" }).click()
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ["bootstrap-refresh"])
  for (const name of ["back", "forward", "push", "replace", "prefetch"]) {
    assert.equal(await page.evaluate(method => globalThis.routed[method] === globalThis.router[method], name), true)
  }
  await page.evaluate(() => {
    globalThis.routed.back()
    globalThis.routed.forward()
    globalThis.routed.push("/studio?workspaceId=project-b")
    globalThis.routed.replace("/studio")
    globalThis.routed.prefetch("/studio?workspaceId=project-c")
  })
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ["bootstrap-refresh", "back", "forward", "push:/studio?workspaceId=project-b", "replace:/studio", "prefetch:/studio?workspaceId=project-c"])
  await page.evaluate(() => globalThis.show(false))
  await page.getByRole("button", { name: "Refresh" }).click()
  assert.equal(await page.evaluate(() => globalThis.calls.at(-1)), "legacy-refresh")
  assert.deepEqual(errors, [])
})
