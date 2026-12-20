import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Use Next's public hook and its real context. The installed Next version is
// pinned by the repository; this test detects changes to that integration.
const fixture = () => buildCodevalancheChromiumBundle({ entry: `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {flushSync} from 'react-dom';
  import {useRouter} from 'next/navigation';
  import {AppRouterContext} from 'next/dist/shared/lib/app-router-context.shared-runtime';
  import {CodevalancheStudioStaticNavigationProvider} from '@/app/studio/_components/boot/CodevalancheStudioStaticNavigationProvider';
  globalThis.calls=[];
  globalThis.router={back:()=>globalThis.calls.push('back'),forward:()=>globalThis.calls.push('forward'),refresh:()=>globalThis.calls.push('legacy-refresh'),hmrRefresh:()=>globalThis.calls.push('hmr'),push:href=>globalThis.calls.push('push:'+href),replace:href=>globalThis.calls.push('replace:'+href),prefetch:href=>globalThis.calls.push('prefetch:'+href)};
  globalThis.originalMethods={...globalThis.router};
  const root=createRoot(document.getElementById('root'));
  function Descendant() {
    globalThis.descendantRouter=useRouter();
    return <button onClick={()=>globalThis.descendantRouter.refresh()}>Refresh inside</button>;
  }
  function Sibling() {
    globalThis.siblingRouter=useRouter();
    return <button onClick={()=>globalThis.siblingRouter.refresh()}>Refresh outside</button>;
  }
  globalThis.show=override=>flushSync(()=>root.render(<AppRouterContext.Provider value={globalThis.router}><CodevalancheStudioStaticNavigationProvider onRefresh={override?()=>globalThis.calls.push('bootstrap-refresh'):undefined}><div><Descendant/></div></CodevalancheStudioStaticNavigationProvider><Sibling/></AppRouterContext.Provider>));
  globalThis.show(false);
  globalThis.__ready=true;
` })

test("Astra129 navigation provider without a callback preserves public useRouter and legacy refresh", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  assert.equal(await page.evaluate(() => globalThis.descendantRouter.refresh === globalThis.router.refresh), true)
  await page.getByRole("button", { name: "Refresh inside" }).click()
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ["legacy-refresh"])
  assert.deepEqual(errors, [])
})

test("Astra129 static navigation routes descendant refresh through bootstrap within its provider scope", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await fixture())
  await page.evaluate(() => globalThis.show(true))
  await page.getByRole("button", { name: "Refresh inside" }).click()
  await page.getByRole("button", { name: "Refresh outside" }).click()
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ["bootstrap-refresh", "legacy-refresh"])
  assert.equal(await page.evaluate(() => globalThis.siblingRouter.refresh === globalThis.router.refresh), true)
  assert.equal(await page.evaluate(() => Object.keys(globalThis.originalMethods).every(method => globalThis.router[method] === globalThis.originalMethods[method])), true)
  for (const name of ["back", "forward", "push", "replace", "prefetch", "hmrRefresh"]) {
    assert.equal(await page.evaluate(method => globalThis.descendantRouter[method] === globalThis.router[method], name), true)
  }
  await page.evaluate(() => {
    globalThis.descendantRouter.push("/studio?workspaceId=project-b")
    globalThis.descendantRouter.replace("/studio")
    globalThis.descendantRouter.back()
    globalThis.descendantRouter.forward()
    globalThis.descendantRouter.prefetch("/studio?workspaceId=project-c")
    globalThis.descendantRouter.hmrRefresh()
  })
  assert.deepEqual(await page.evaluate(() => globalThis.calls), ["bootstrap-refresh", "legacy-refresh", "push:/studio?workspaceId=project-b", "replace:/studio", "back", "forward", "prefetch:/studio?workspaceId=project-c", "hmr"])
  assert.deepEqual(errors, [])
})
