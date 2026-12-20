import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verificaCadre } from './cadre.mjs'

test('revenirea cere clic dovedit, primul pasaj corect și niciun cadru cu firul greșit', () => {
  const a = (e, off = -4, dfb = 10) => ({e,src:'f',cheie:'A',n:2,off,dfb})
  const base = {t0:100,cadre:Array.from({length:12},(_,i) => a(100+i*16)),cheie:'A',ancora:-4,capat:false,roata:null}
  const bad = {e:101,src:'f',cheie:'B',n:2,off:-4,dfb:10}
  assert.equal(verificaCadre(base),true)
  assert.equal(verificaCadre({...base,t0:null}),false)
  assert.equal(verificaCadre({...base,cadre:[{...bad,e:100},...base.cadre.slice(1)]}),false)
  assert.equal(verificaCadre({...base,cadre:[a(100,0),...base.cadre.slice(1)]}),false)
  assert.equal(verificaCadre({...base,cadre:base.cadre.map(row => ({...row,src:'i'}))}),false)
  assert.equal(verificaCadre({...base,cadre:[...base.cadre.slice(0,-1), a(276,30)],roata:250}),true)
  assert.equal(verificaCadre({...base,capat:true,cadre:base.cadre.map(row=>({...row,dfb:0}))}),true)
})

test('urmărirea finalului respinge un salt intermediar de 400 px', () => {
  const cadre = Array.from({ length: 12 }, (_, index) => ({
    e: 100 + index * 16, src: 'f', cheie: 'A', n: 2, dfb: index === 6 ? 400 : 0,
  }))
  assert.equal(verificaCadre({ t0: 100, cadre, cheie: 'A', capat: true, roata: null }), false)
})

test('un singur cadru cu mesaje nu dovedește revenirea după cadrele goale', () => {
  const cadre = Array.from({ length: 11 }, (_, index) => ({
    e: 100 + index * 16, src: 'f', cheie: 'A', n: index === 10 ? 2 : 0, dfb: 0,
  }))
  assert.equal(verificaCadre({ t0: 100, cadre, cheie: 'A', capat: true, roata: null }), false)
})
