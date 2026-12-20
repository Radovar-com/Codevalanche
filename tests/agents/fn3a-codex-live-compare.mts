import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
const recording=JSON.parse(readFileSync(process.argv[2],'utf8'))
const reference=spawnSync(process.execPath,['--experimental-strip-types',fileURLToPath(new URL('./fn3a-codex-adapter-reference.mts',import.meta.url))],{input:JSON.stringify([recording.input]),encoding:'utf8',windowsHide:true})
assert.equal(reference.status,0,reference.stderr)
assert.deepEqual(recording.snapshot,JSON.parse(reference.stdout)[0],'complete composed adapter snapshot must match actual TypeScript on the same timed notifications')
assert.equal(recording.closureConfirmed,true)
assert.equal(recording.status,'completed')
console.log(JSON.stringify({status:'PASS',notifications:recording.input.notifications.length,emittedEvents:recording.snapshot.events.length,eventsSha256:createHash('sha256').update(JSON.stringify(recording.snapshot.events)).digest('hex'),closureConfirmed:true}))
