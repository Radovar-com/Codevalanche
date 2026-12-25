// N92: enlarged to 200%, a 1440 px window has 720 px for the tabs, and the tab in use must still say which project it is.
import assert from "node:assert/strict"
import test from "node:test"
import { mountBar, nameSeen } from "../_helpers/projectTabBarMount.mts"

for (const rail of [true, false]) for (const width of [1440, 720]) test(`the tab in use shows its project's name (${rail ? "new" : "old"} bar, ${width} px)`, async t => {
  const page = await mountBar(t, { width, direction: "ltr", names: ["Atelier", "Magazin", "Contabilitate", "Rapoarte"], rail })
  const name = await nameSeen(page)
  assert.ok(name.seen >= 5, `${name.seen} of ${name.all} letters are seen`)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "the window does not scroll sideways")
})
