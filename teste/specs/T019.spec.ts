import { spawn } from 'node:child_process'
import path from 'node:path'
import { test, expect } from '../fixtures/installed'

test('T019 progresul raportului rămâne disponibil dacă robotul este întrerupt', { tag: '@P2' }, async ({ app }, info) => {
  expect((await app.pulse()).testMode).toBe(true)
  const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--test', path.resolve('teste/contracte/report-progress.test.mjs')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const collect = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-64_000) }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => { child.kill(); reject(new Error('Verificarea păstrării raportului nu s-a încheiat.')) }, 30_000)
    child.once('error', () => { clearTimeout(timer); reject(new Error('Verificarea raportului nu a putut fi pornită.')) })
    child.once('exit', code => { clearTimeout(timer); resolve({ code, output }) })
  })
  await info.attach('Regresie întrerupere robot', { body: Buffer.from(result.output), contentType: 'text/plain' })
  expect(result.code, 'Raportul trebuie să păstreze rezultatele încheiate, dar să refuze livrarea incompletă.').toBe(0)
  expect((await app.pulse()).testMode).toBe(true)
})
