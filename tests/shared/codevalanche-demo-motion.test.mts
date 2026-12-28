import assert from "node:assert/strict"
import test from "node:test"
import { demoGeometry, demoMotion, titleOpacity, type DemoStyle } from "../../lib/desktop/video/demoMotion.ts"
import { locate } from "../../lib/desktop/video/renderPlan.ts"
import { apply, init } from "../../lib/desktop/video/timeline.ts"

const demo: DemoStyle = { title:"Demo", zoom:true, clicks:[{ timeMs:1000, x:.8, y:.25 }] }

test("click ripple starts on the source frame, zoom holds and eases back to rest", () => {
  const at = (ms: number) => demoMotion(demo, ms)
  assert.equal(at(999).waves.length, 0)
  assert.deepEqual(at(1000).waves, [{ x:.8, y:.25, progress:0 }])
  assert.equal(at(1000).zoom, 1)
  assert.ok(at(1150).zoom > 1 && at(1150).zoom < 1.45)
  assert.equal(at(1340).zoom, 1.45)
  assert.equal(at(1600).waves.length, 0)
  assert.equal(at(1900).zoom, 1.45)
  assert.ok(at(2300).zoom > 1 && at(2300).zoom < 1.45)
  assert.equal(at(2650).zoom, 1)
  const off = demoMotion({ ...demo, zoom:false }, 1400)
  assert.equal(off.zoom, 1)
  assert.equal(off.waves.length, 1)
})

test("reordered footage uses the original click clock and the mounted title clock", () => {
  const { present } = apply(init(8000,"youtube"), [
    { type:"split", id:"s0", atMs:3000 }, { type:"move", id:"s3000", toIndex:0 },
  ], "Move")
  const at = (t: number) => demoMotion(demo, locate(present, t).sourceMs)
  assert.equal(at(1400).zoom, 1)
  assert.equal(titleOpacity(1400), 1)
  assert.equal(at(6400).zoom, 1.45)
  assert.equal(titleOpacity(6400), 0)
  assert.deepEqual(at(1400), demoMotion(demo, 4400))
})

test("overlapping clicks blend continuously, invalid coordinates never move the camera", () => {
  const style = { ...demo, clicks:[...demo.clicks, { timeMs:1500, x:.1, y:.75 }, { timeMs:1300, x:NaN, y:1 }] }
  const at = (ms: number) => demoMotion(style, ms)
  assert.deepEqual(at(1499),demoMotion(demo,1499))
  assert.ok(Math.abs(at(1501).x - at(1499).x) < .001)
  assert.ok(at(1800).x < .3)
  assert.equal(at(1550).waves.length, 2)
  for (let t = 0; t < 3400; t += 10) assert.ok(at(t).zoom >= 1 && at(t).zoom <= 1.45)
})

test("fit preserves both source edges, fill always covers the frame and reveals the clicked edge", () => {
  for (const [w,h] of [[1920,1080],[1080,1920]]) for (const [sw,sh] of [[1280,720],[720,1280]]) {
    for (const x of [0,.5,1]) for (const y of [0,.5,1]) {
      const motion = demoMotion({...demo,clicks:[{x,y,timeMs:0}]},500)
      const variant = { platform:"youtube", mode:"fit", position:.1 } as const
      const fit = demoGeometry(w,h,sw,sh,variant,motion,1)
      assert.deepEqual(fit.frame,fit.image)
      assert.ok(fit.image.x >= 0 && fit.image.y >= 0 && fit.image.x+fit.image.w <= w && fit.image.y+fit.image.h <= h)
      assert.ok(Math.abs(fit.image.w / fit.image.h - sw / sh) < 1e-8)
      const { frame, image } = demoGeometry(w,h,sw,sh,{...variant,mode:"fill"},motion,0)
      for (const [a,b,len,extent,p] of [[image.x,frame.x,image.w,frame.w,x],[image.y,frame.y,image.h,frame.h,y]]) {
        assert.ok(a <= b + 1e-6 && a + len >= b + extent - 1e-6)
        assert.ok(a + len*p >= b - 1e-6 && a + len*p <= b + extent + 1e-6)
      }
    }
  }
})
