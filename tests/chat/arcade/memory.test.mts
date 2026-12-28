import test from "node:test"
import assert from "node:assert/strict"
import { advance, done, gold, guide, limits, pairs, restore, start, won, type MemoryProgress } from "../../../components/arcade/games/memory/logic.ts"

const play = (round: MemoryProgress["round"], input: number) => advance({ round, best: [] }, input).round

const fixed = () => .35
test("all 15 clearings: a legal deck and a complete run with score / save round trip", () => {
  const best: number[] = []
  assert.equal(limits.length,15)
  for(const [level,tries] of limits.entries()){
    let p: MemoryProgress = { round:start(level,fixed), best:best.slice() }
    const deck = p.round.deck
    assert.equal(deck.length,pairs(level)*2)
    assert.ok(deck.includes(gold))
    assert.ok(tries>pairs(level))
    for (const v of new Set(deck)){
      assert.equal(deck.filter(x=>x===v).length,2)
      p=advance(p,deck.indexOf(v))
      assert.deepEqual(restore(JSON.stringify(p),fixed),p)
      p=advance(p,deck.lastIndexOf(v))
      assert.deepEqual(restore(JSON.stringify(p),fixed),p)
    }
    assert.ok(won(p.round))
    assert.ok(done(p.round))
    assert.equal(p.round.tries,tries-pairs(level)+2)
    assert.equal(p.round.streak,pairs(level))
    assert.equal(advance(p,0),p)
    best.push(p.round.score)
    assert.deepEqual(p.best,best)
    assert.notDeepEqual(start(level,()=>.9).deck,deck)
  }
})

test("the guide costs no attempt, can be used once, and gold awards two tries", () => {
  const r=start(0,fixed)
  assert.equal(play(r,guide),r)
  const a=play(r,r.deck.indexOf(gold))
  const b=play(a,guide)
  assert.ok(b.matched.includes(r.deck.lastIndexOf(gold)))
  assert.equal(b.tries,r.tries+2)
  assert.equal(b.guided,true)
  assert.equal(b.score,50)
  assert.equal(play(b,b.matched[0]),b)
  const c=play(b,b.deck.findIndex(v=>v!==gold))
  assert.equal(play(c,guide),c)
  assert.equal(play(c,c.open[0]),c)
  assert.deepEqual(restore(JSON.stringify({round:c,best:[]}),fixed).round,c)
})

test("a mismatch stays open until the next input, then either card can be picked", () => {
  const r=start(0,fixed)
  const j=r.deck.findIndex(x=>x!==r.deck[0])
  const miss=play(play(r,0),j)
  assert.deepEqual(miss.open,[0,j])
  assert.equal(miss.tries,r.tries-1)
  assert.deepEqual(play(miss,0).open,[0])
  assert.deepEqual(play(miss,j).open,[j])
  let p:MemoryProgress={round:miss,best:[]}
  for(let n=1;n<r.tries;n++)p=advance(advance(p,0),j)
  assert.equal(won(p.round),false)
  assert.equal(done(p.round),true)
  assert.equal(advance(p,guide),p)
  assert.deepEqual(p.best,[])
  assert.deepEqual(restore(JSON.stringify(p),fixed),p)
})

test("win takes priority on the last try, streak breaks on a miss", () => {
  let r=start(0,fixed)
  const deck=r.deck
  for (const v of new Set(deck)) {
    if(r.matched.length===deck.length-4) {
      const a=deck.indexOf(v), b=deck.findIndex((x,i)=>x!==v&&!r.matched.includes(i))
      while(r.tries>2) r=play(play(r,a),b)
      assert.equal(r.streak,0)
    }
    r=play(play(r,deck.indexOf(v)),deck.lastIndexOf(v))
  }
  assert.equal(r.tries,0)
  assert.ok(won(r))
})

test("restore rejects invalid decks, locked stages, repeated inputs and recalculates counters", () => {
  const round=start(0,fixed)
  const expected={round,best:[]}
  assert.deepEqual(restore("{",fixed),expected)
  for (const bad of [{deck:Array(12).fill(0)},{level:9},{history:[1,1]},{history:[1,55]},{score:999,matched:[1],tries:999}])
    assert.deepEqual(restore(JSON.stringify({round:{...round,...bad},best:[99999]}),fixed),expected)
  for (const n of [NaN, -4, 12, 1.5]) assert.equal(play(round,n),round)
})
