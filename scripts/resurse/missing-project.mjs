// Reproduce a detached project in a private copy without opening any historical path.
import { createReadStream, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

const root = resolve(process.env.STACHETA_REZULTATE)
const live = join(root, 'roaming', 'creator-desktop-test', 'live')
assert.equal(resolve(process.env.STACHETA_APPDATA), join(root, 'roaming'))
const project = JSON.parse(readFileSync(join(dirname(root), 'conversation.json'), 'utf8'))
const registry = join(live, 'projects', 'local-dev')
const input = createReadStream(join(live, 'agent-events-v2', 'events.jsonl'))
let found = false
for await (const line of createInterface({ input, crlfDelay: Infinity })) {
  if (!line.includes('"run.started"')) continue
  const {kind, payload} = JSON.parse(line)
  if (kind !== 'run.started' || payload.nativeRunBinding?.tenantId) continue
  const id = payload.workspace?.id
  if (!/^cws_[0-9a-f-]+$/u.test(id) || existsSync(join(registry, id))) continue
  const target = join(registry, id, '.creator')
  mkdirSync(target, {recursive:true})
  const absent = join(root, 'not-mounted')
  assert(!existsSync(absent))
  for (const name of ['workspace.json', 'workspace-root.json']) {
    const doc = JSON.parse(readFileSync(join(registry, project.id, '.creator', name), 'utf8'))
    doc.rootDir = absent
    if (doc.rootIdentity) doc.rootIdentity.realPath = absent
    if (name === 'workspace.json') doc.id = id
    writeFileSync(join(target, name), JSON.stringify(doc), {flag: 'wx'})
  }
  found = true
  break
}
input.destroy()
assert(found)
