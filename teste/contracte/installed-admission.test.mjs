import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { chromium } from '@playwright/test'
import { InstalledApp } from '../lib/installed-app.ts'

test('pre-test marker reattests the same owned app after a same-URL Guest reload', async t => {
  const pulse = { schema: 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1', testMode: true, profile: 'creator-desktop-test', pid: 123, runId: 'admission-fixture', started: true }
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.setHeader('Connection', 'close')
    response.end(`<button data-testid="welcome-skip-for-now">Guest fixture</button><script>
      window.__CODEVALANCHE_PLAYLIST__=true;
      window.__TAURI_INTERNALS__={invoke:async command=>{
        if(command==='playlist_health') return ${JSON.stringify(pulse)};
        if(command==='playlist_action'&&!sessionStorage.getItem('handoff-done')){
          sessionStorage.setItem('handoff-done','1');location.reload();return new Promise(()=>{});
        }
        if(command==='playlist_action') sessionStorage.setItem('marker-acknowledged','1');
      }};
    </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const browser = await chromium.launch({ channel: 'msedge', headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/studio`)
  // No native process is launched: script only the external IPC/process port.
  const app = new InstalledApp('C:\\test\\Codevalanche.exe', 'C:\\test\\creator-desktop-test', pulse.runId, 'a'.repeat(64))
  app.page = page
  app.child = { pid: pulse.pid, exitCode: null, signalCode: null }
  app.startedAt = Date.now()
  const observed = await app.beginTest('T001')
  assert.equal(observed.pid, pulse.pid)
  assert.equal(await page.evaluate(() => sessionStorage.getItem('marker-acknowledged')), '1')
})
