import test from "node:test"
import assert from "node:assert/strict"
import { fresh, replay, shoot, type NovaLog } from "../../../components/arcade/games/supernova/engine.ts"
import { openMission } from "../../../components/arcade/games/supernova/mission.ts"

test("Supernova · failed final write on a resumed flight keeps one result across remounts", () => {
  for (const [profile, angles, angle, won] of [
    ["winner", [-50, -70], 6, true],
    ["lost", [18, 18, 18, 18], 18, false],
  ] as const) {
    const launch = { ...fresh(), angles: [...angles], angle, flying: true }
    const original = JSON.stringify(launch, null, 2)
    let durable = original
    const results: number[] = []
    function slot(fail: boolean) {
      let blocked = false
      return {
        read() {
          if (blocked) throw Error("unavailable")
          return durable
        },
        write(raw: string) {
          if (fail) { blocked = true; throw Error("unavailable") }
          durable = raw
        },
      }
    }
    const broken = slot(true)
    const mission = openMission(profile, broken)
    assert.deepEqual(mission.initial, launch)
    const end = shoot(replay(1, launch.angles)!, angle)!
    assert.equal(end.end, won ? "won" : "lost")
    const final: NovaLog = { ...launch, angles: [...angles, angle], flying: false, best: won ? [end.score] : [] }
    assert.equal(mission.write(broken, final, true), false)
    results.push(end.score)
    assert.equal(durable, original)

    for (const port of [broken, slot(true), slot(false)]) {
      const reopened = openMission(profile, port)
      if (reopened.initial.flying) results.push(end.score)
      assert.deepEqual(reopened.initial, final)
      if (durable === original) {
        assert.deepEqual(openMission(profile + "-other", slot(false)).initial, launch)
        const other = { ...slot(false), read: () => JSON.stringify(fresh()) }
        assert.deepEqual(openMission(profile, other).initial, fresh())
      }
      reopened.retry(port)
    }
    assert.deepEqual(results, [end.score])
    assert.equal(durable, JSON.stringify(final))
    const port = slot(false)
    const restarted = openMission(profile, port)
    assert.deepEqual(restarted.initial, final)
    assert.ok(restarted.write(port, fresh(1, final.best)))
    assert.ok(restarted.write(port, launch))
    assert.deepEqual(openMission(profile, slot(false)).initial, launch)
  }
})
