import test from "node:test"
import assert from "node:assert/strict"
import { advance, encode, maximum, newRun, restore, strike, wish, type DiceAction } from "../../../components/arcade/games/dice/hunt.ts"

const start = (expedition: number, seed: number) => newRun(expedition, 0, seed).state
const play = (state: ReturnType<typeof start>, action: DiceAction) => advance({ ...newRun(), state }, action).state

test("Dice Hunt • all poker hands, both straights, weaknesses and cumulative powers", () => {
  const cases: [number[], number][] = [
    [[1,2,3,4,6],1], [[1,2,2,4,6],2], [[6,6,4,4,2],3], [[2,2,2,4,6],4],
    [[2,2,2,4,4],5], [[1,2,3,4,5],6], [[6,4,3,2,5],6], [[6,6,6,6,4],7], [[1,1,1,1,1],10]
  ]
  const base = start(1,1)
  for (const [dice, mult] of cases) assert.equal(strike({ ...base, dice }).mult, mult)
  assert.equal(strike(base).damage,76)
  assert.equal(strike({ ...base, power: "fire" }).damage,100)
  assert.equal(strike({ ...base, power: "echo" }).damage,98)
  assert.equal(strike({ ...base, enemy: 1, dice: [2,3,4,5,6] }).damage,150)
  assert.equal(strike({ ...base, enemy: 2, dice: [4,4,4,4,4] }).damage,250)
})

test("Dice Hunt • held dice, exhausted rerolls and one optimal wish", () => {
  const initial = start(1,374)
  const locked = play(initial,4)
  assert.equal(play(locked,"roll"),locked)
  assert.equal(wish(locked),null)
  assert.deepEqual(wish(initial),{ index: 4, face: 6, damage: 140 })
  const magic = play(initial,"wish")
  assert.equal(play(magic,"wish"),magic)
  const twice = play(play(initial,"roll"),"roll")
  assert.deepEqual(twice.dice.slice(0,4),[6,6,4,4])
  assert.equal(twice.rolls,0)
  assert.equal(play(twice,"roll"),twice)
  assert.equal(play(initial,"attack").life,3)
  assert.equal(play(initial,"echo"),initial)
})

test("Dice Hunt • three victories, reward gates, exact replay and terminal freeze", () => {
  let run = newRun(1,0,374)
  const route: DiceAction[] = [2,3,"roll","attack","echo","attack","attack","heal","wish","attack"]
  const wins: number[] = []
  for (const action of route) {
    run = advance(run,action)
    assert.deepEqual(restore(encode(run)),run)
    if (action === "attack" && !run.state.hp) wins.push(run.state.enemy)
    if (run.state.phase === "reward") assert.equal(advance(run,"attack"),run)
  }
  assert.deepEqual(wins,[0,1,2])
  assert.equal(run.state.phase,"won")
  assert.equal(run.state.points,851)
  assert.equal(advance(run,"attack"),run)
  assert.equal(run.best,851)
})

test("Dice Hunt • other reward path, defeat on last heart and increased difficulty", () => {
  const first = play(play(start(1,1),"wish"),"attack")
  assert.equal(play(first,"heal"),first)
  const second = play(first,"fire")
  assert.equal(second.power,"fire")
  const third = play(play({ ...second, hp: 1 },"attack"),"luck")
  assert.equal(third.rolls,3)
  const lost = play({ ...third, life: 1, hp: 500 },"attack")
  assert.equal(lost.phase,"lost")
  assert.equal(play(lost,"attack"),lost)
  assert.ok(maximum(2,2) > maximum(1,2))
})

test("Dice Hunt • rejects damaged saves, impossible commands and spoofed records", () => {
  const save = JSON.parse(encode(newRun(3,10,5)))
  for (const raw of ["{",null,...[{level:13},{seed:-1},{best:999999},{moves:"030"},{moves:"0".repeat(90)}].map(v=>JSON.stringify({...save,...v}))]) {
    const run = restore(raw)
    assert.equal(run.state.expedition,1)
    assert.equal(run.best,0)
  }
})
