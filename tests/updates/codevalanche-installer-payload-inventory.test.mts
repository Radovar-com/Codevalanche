import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

test('payload inventory measures exact bytes, separates maps/images/docs, and exposes absent components', async t => {
  assert.ok(fs.existsSync('scripts/inventory-codevalanche-installer-payload.mjs'), 'payload inventory command missing')
  const { inventoryPayload } = await import('../../scripts/inventory-codevalanche-installer-payload.mjs')
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'payload-inventory-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  for(const [name,size] of [['node.exe',100],['app/server.js',200],['app/server.js.map',30],['app/mark.png',40],['app/docs/README.md',50]] as const){
    fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});fs.writeFileSync(path.join(root,name),Buffer.alloc(size))
  }
  const result=inventoryPayload({sourceBase:root, resourceMap:{'node.exe':'resources/runtime/node/node.exe','app/':'resources/app/.next/standalone/','absent/':'resources/runtime/whisper-server/'}})
  assert.equal(result.totalBytes,420)
  assert.equal(result.complete,false)
  assert.equal(result.components.node.bytes,100)
  assert.equal(result.components.standalone.bytes,200)
  assert.equal(result.components.sourceMaps.bytes,30)
  assert.equal(result.components.images.bytes,40)
  assert.equal(result.components.testsAndDocs.bytes,50)
  assert.deepEqual(result.missing,['absent/'])
  assert.equal(result.sources[0].mb,0.0001)
  assert.doesNotMatch(JSON.stringify(result),new RegExp(root))
})

test('NSIS inventory measures solid-archive entries without inventing compressed sizes per component', async () => {
  const inventory = await import('../../scripts/inventory-codevalanche-installer-payload.mjs')
  assert.equal(typeof inventory.inventoryNsisListing,'function','NSIS archive inventory missing')
  const listing = 'Physical Size = 123\n\n----------\nPath = $R8/resources/runtime/node/node.exe\nSize = 100\nPacked Size = 90\n\nPath = $R8/resources/runtime/whisper-server/whisper-server.exe\nSize = 200\nPacked Size = \n\nPath = $R8/Codevalanche.exe\nSize = 300\n'
  const result=inventory.inventoryNsisListing(listing,{name:'baseline.exe',bytes:123,sha256:'abc'})
  assert.equal(result.totalBytes,600)
  assert.equal(result.components.node.bytes,100)
  assert.equal(result.components.whisper.bytes,200)
  assert.equal(result.components.other.bytes,300)
  assert.equal(result.artifact.bytes,123)
  assert.equal(result.files,3)
  assert.match(result.scope,/solid/i)
  assert.throws(()=>inventory.inventoryNsisListing('garbage',{}),/NSIS listing/)
})
