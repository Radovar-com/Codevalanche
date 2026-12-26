import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { AUTOMATION_NAME_SCALARS, AUTOMATION_DESCRIPTION_SCALARS, AUTOMATION_STOP_CONDITION_SCALARS } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"

const wire = { AUTOMATION_NAME_SCALARS, AUTOMATION_DESCRIPTION_SCALARS, AUTOMATION_STOP_CONDITION_SCALARS }

// The engine refuses an automation with a longer name or description, and the form then said that a required
// field was missing although every one was filled in.
const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
const engine = read("desktop/domains/automations/src/model.rs")
const form = read("app/studio/_components/codevalancheStudioAutomationForm.tsx")
const { limitUnicodeScalars } = await import("../../lib/limitUnicodeScalars.ts")
function verifyField(key: string, symbol: keyof typeof wire) {
  const fields = form.match(/<(?:Input|Textarea)\b[^\n]*\/>/g)!.filter(field => field.includes(`value={input.form.${key}}`))
  assert.equal(fields.length, 1, key)
  assert.ok(fields[0].includes(key + ": limitTypedScalars(event.target, " + symbol + ")"))
  assert.ok(!fields[0].includes("maxLength="))
  const limit = Number(new RegExp("const " + symbol + ": usize = ([0-9_]+)").exec(engine)?.[1].replaceAll("_", ""))
  assert.equal(wire[symbol], limit)
  for (const point of ["a", "😀"]) {
    const text = point.repeat(limit)
    assert.equal(limitUnicodeScalars(text + "!", limit), text)
    assert.equal(limitUnicodeScalars(text, limit), text)
  }
}

test("the automation form takes as long a name and description as the engine, new and edited", () => {
  const created = /if name\.chars\(\)\.count\(\) > (\w+)\s*\|\| d\["description"\][\s\S]*?\.count\(\)\s*> (\w+)/.exec(engine)!
  const edited = /if b\.name\.chars\(\)\.count\(\) > (\w+)\s*\|\| b\.description\.chars\(\)\.count\(\) > (\w+)/.exec(engine)!
  assert.deepEqual(created.slice(1), edited.slice(1), "one limit for both")
  assert.deepEqual(created.slice(1), ["AUTOMATION_NAME_SCALARS", "AUTOMATION_DESCRIPTION_SCALARS"])
  verifyField("name", "AUTOMATION_NAME_SCALARS")
  verifyField("description", "AUTOMATION_DESCRIPTION_SCALARS")
})

test("the stop condition still matches the engine too", () => {
  assert.ok(engine.includes('("stopCondition", AUTOMATION_STOP_CONDITION_SCALARS)'))
  verifyField("stopCondition", "AUTOMATION_STOP_CONDITION_SCALARS")
})
