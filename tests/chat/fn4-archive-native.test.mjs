import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
const root = new URL('../../desktop/native/rust/codevalanche-conversations/src/archive/', import.meta.url)
test('FN4 archive has typed admission/evidence and native census owners',()=>{
  for (const name of ['mod.rs','deletion.rs','census.rs','sweep.rs']) assert.ok(existsSync(new URL(name,root)),name)
})
test('FN4 archive retains files and delegates project deletion to FN1',()=>{
  const body=readFileSync(new URL('deletion.rs',root),'utf8')
  assert.match(body,/archive-deletions\.json/)
  assert.doesNotMatch(body,/remove_dir_all|remove_file|Command::new/)
  assert.match(readFileSync(new URL('mod.rs',root),'utf8'),/delete_removed/)
})
