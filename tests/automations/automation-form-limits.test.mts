import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

// The engine refuses an automation with a longer name or description, and the form then said that a required
// field was missing although every one was filled in.
const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
const engine = read("desktop/domains/automations/src/model.rs")
const form = read("app/studio/_components/codevalancheStudioAutomationForm.tsx")
const fieldLimit = (key: string) => {
  const fields = form.match(/<(?:Input|Textarea)\b[^\n]*\/>/g)!.filter(field => field.includes(`value={input.form.${key}}`))
  assert.equal(fields.length, 1, key)
  return Number(/maxLength=\{(\d+)\}/.exec(fields[0])?.[1])
}

test("the automation form takes as long a name and description as the engine, new and edited", () => {
  const created = /if name\.chars\(\)\.count\(\) > (\d+)\s*\|\| d\["description"\][\s\S]*?\.count\(\)\s*> (\d+)/.exec(engine)!
  const edited = /if b\.name\.chars\(\)\.count\(\) > (\d+) \|\| b\.description\.chars\(\)\.count\(\) > (\d+)/.exec(engine)!
  assert.deepEqual(created.slice(1), edited.slice(1), "one limit for both")
  assert.equal(fieldLimit("name"), Number(created[1]))
  assert.equal(fieldLimit("description"), Number(created[2]))
})

test("the stop condition still matches the engine too", () => {
  assert.equal(fieldLimit("stopCondition"), Number(/\("stopCondition", ([\d_]+)\)/.exec(engine)![1].replaceAll("_", "")))
})
