import { readFile, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import path from 'node:path'

const directory = path.resolve(process.argv[2] ?? 'test-results/astra-58-short')
const evidence = JSON.parse(await readFile(path.join(directory, 'memory.json'), 'utf8'))
const results = []
for (const entry of evidence.snapshots) for (const kind of ['browser','node']) {
  const heap = JSON.parse(gunzipSync(await readFile(path.join(directory, entry[kind].file))).toString())
  const fields = heap.snapshot.meta.node_fields, width = fields.length
  const typeIndex = fields.indexOf('type'), nameIndex = fields.indexOf('name'), sizeIndex = fields.indexOf('self_size'), detachedIndex = fields.indexOf('detachedness')
  const types = heap.snapshot.meta.node_types[typeIndex]
  const totals = {}, detachedNames = {}
  let detachedNodes = 0, detachedSelfBytes = 0
  const fixtureStrings = {count:0,selfBytes:0}
  for(let offset=0;offset<heap.nodes.length;offset+=width) {
    const type = types[heap.nodes[offset+typeIndex]], name = heap.strings[heap.nodes[offset+nameIndex]], size = heap.nodes[offset+sizeIndex]
    if(type==='string' && (name.includes('ASTRA58-PROMPT-') || name.includes('ASTRA58-ANSWER-'))) {fixtureStrings.count++;fixtureStrings.selfBytes+=size}
    const total = totals[type] ??= {count:0,selfBytes:0}; total.count++; total.selfBytes+=size
    if(detachedIndex>=0 && heap.nodes[offset+detachedIndex]===2) { detachedNodes++; detachedSelfBytes+=size; detachedNames[name]=(detachedNames[name]??0)+1 }
  }
  results.push({phase:entry.phase,kind,nodes:heap.snapshot.node_count,detachedNodes,detachedSelfBytes,fixtureStrings,totals,detachedNames})
}
await writeFile(path.join(directory,'heap-summary.json'),JSON.stringify(results,null,2)+'\n')
console.log(JSON.stringify(results.map(({phase,kind,detachedNodes,detachedSelfBytes})=>({phase,kind,detachedNodes,detachedSelfBytes})),null,2))
