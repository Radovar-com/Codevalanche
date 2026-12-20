import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkRelations } from './relatii.mjs'
const box = (left, top) => ({ left, top, bottom: top + 10, width: 50, height: 10 })
test('subpixel edges and consecutive gaps, including an isolated 2 px displacement', () => {
  const rows = [box(16.25, 0), box(16.25, 12), box(16.25, 24)]
  const sheet = { rules: [{ id:'left', kind:'edge', edge:'left', count:3 }, { id:'gap', kind:'gap', count:3 }] }
  assert.deepEqual(checkRelations({ left: rows, gap: rows }, sheet), [])
  rows[2] = box(18.25, 25)
  assert.deepEqual(checkRelations({ left: rows, gap: rows }, sheet), [
    {rule:'left',item:'row 3',expected:16.25,measured:18.25}, {rule:'gap',item:'row 3',expected:2,measured:3}])
})
test('missing targets and uncontrolled clipping fail', () => {
  for (const kind of ['ellipsis','full']) {
    const sheet = { rules:[{ id:'name',kind,count:1 }] }
    assert.equal(checkRelations({},sheet).length,1)
    assert.equal(checkRelations({ name:[{...box(0,0),text:'branch',contained:false}] },sheet).length,1)
  }
})
