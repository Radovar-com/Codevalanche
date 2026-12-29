import test from "node:test"
import assert from "node:assert/strict"
import { aimAt, courses, restore, save, score, simulate, start, surface } from "../../../components/arcade/games/golf/course.ts"

const fresh = () => ({ level: 0, best: courses.map(() => 0), round: start(courses[0]) })

const routes = [
  [[57,89]],
  [[49,96]],
  [[5,67]],
  [[66,98]],
  [[60,97]],
  [[56,75]],
  [[68,100],[50,79]],
  [[61,97]],
  [[64,96],[65,97]],
]

test("all holes are playable with a star, including multi-shot routes", () => {
  const best = fresh().best
  courses.forEach((c, level) => {
    let round = start(c)
    for (const [angle, power] of routes[level]) {
      const shot = {angle, power}
      const {frames, next} = simulate(c, round, shot)
      assert.deepEqual(frames, simulate(c, round, shot).frames)
      assert.equal(round.status, "playing")
      assert.ok(frames.every(p => p.x >= 6 && p.x <= 354 && p.y >= 41 && p.y <= surface(c,p.x).y))
      round = next
      best[level] = score(c, round)
      assert.deepEqual(restore(save({level,best,round})), {level,best,round})
    }
    assert.equal(round.status, "won")
    assert.equal(round.star, true)
    assert.equal(round.ball.x, c.cup)
    assert.ok(best[level] >= 1350)
  })
})

test("aim, bank shot and failure after the stroke allowance", () => {
  const c = courses[0]
  let round = start(c)
  assert.deepEqual(aimAt(round.ball, 41, 31), {angle:85,power:100})
  const bank = simulate(c, round, {angle:150,power:60})
  assert.ok(bank.frames.some((p,i) => i > 0 && p.x > bank.frames[i-1].x))
  for (let i=0; i<c.par+2; i++) round = simulate(c, round, {angle:90,power:30}).next
  assert.equal(round.status, "lost")
  assert.equal(score(c, round), 0)
  assert.deepEqual(restore(save({...fresh(),round})).round, round)
})

test("reject malformed golf saves, impossible records and locked holes", () => {
  const data = JSON.parse(save(fresh()))
  for (const change of [{level:1}, {level:-1}, {shots:[{angle:80,power:999}]},
    {shots:[{angle:57,power:89}]}, {best:[-1,...data.best.slice(1)]}]) {
    assert.deepEqual(restore(JSON.stringify({...data,...change})), fresh())
  }
  assert.deepEqual(restore("{"), fresh())
})