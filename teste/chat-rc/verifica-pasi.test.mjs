import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { verdictPasi } from './verifica-pasi.mjs'

test('verdictul acceptă capturi PNG distincte și respinge o dovadă lipsă', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cv-capturi-'))
  const receipts = ['before.png','after.png'].map(file => path.join(root,file))
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1V8AAAAASUVORK5CYII=','base64')
  for (const receipt of receipts) writeFileSync(receipt,png)
  const check =(files, pas = {pas:'mascota-oprita',ok:true}) => verdictPasi([
    {pas:'pornire',ok:true},pas,
    {pas:'capturi',ok:true,serii:[{nume:'test',ok:true,fisiere:files}]},
  ].map(row => JSON.stringify({...row,rulare:'control-1'})).join('\n'),[pas.pas],root)
  assert.equal(check(receipts).ok,true)
  assert.equal(check([receipts[0],receipts[0]]).ok,false)
  assert.equal(check([receipts[0],path.join(root,'missing.png')]).ok,false)
  const intoarcere = { pas: 'r1-rapid-sub-800ms', ok: true }
  const panou = (cheie) => ({ cheie, mesaje: 2 })
  assert.equal(check(receipts, intoarcere).ok, false)
  assert.equal(check(receipts, { ...intoarcere, panouri: [panou('A'), panou('A'), panou('A')] }).ok, false)
  assert.equal(check(receipts, { ...intoarcere, panouri: [panou('A'), panou('B'), panou('A')] }).ok, true)
})
