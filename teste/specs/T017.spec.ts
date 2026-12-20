import { spawn } from 'node:child_process'
import path from 'node:path'
import { test, expect } from '../fixtures/installed'

test('T017 a doua instanță de test nu preia profilul deja deschis', {
  tag: '@P2', annotation: [{ type: 'expected', description: 'Prima instanță rămâne funcțională, iar a doua este refuzată fără preluarea ferestrei personale.' }],
}, async ({ app }) => {
  const before = await app.pulse()
  const second = spawn(app.exe, app.testModeArguments(0), { windowsHide: true, stdio: 'ignore', env:{...process.env,APPDATA:path.dirname(app.profileRoot)} })
  const exit = await new Promise<number | null>((resolve, reject) => {
    const timeout=setTimeout(()=>{ second.kill();reject(new Error('A doua instanță nu a fost refuzată în timpul permis.')) },10_000)
    second.once('error',()=>{clearTimeout(timeout);reject(new Error('A doua instanță nu a putut fi pornită pentru probă.'))})
    second.once('exit',code=>{clearTimeout(timeout);resolve(code)})
  })
  expect(exit).not.toBeNull()
  expect(exit).not.toBe(0)
  const after=await app.pulse()
  expect(after.pid).toBe(before.pid)
  expect(after.runId).toBe(before.runId)
  expect(after.testMode).toBe(true)
})
