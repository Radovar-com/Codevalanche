import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { renderProjectSettings, projectSettingsOutput, publicProjectContract } from "../../scripts/contracts/generate-project-settings.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const render = value => renderProjectSettings(path => {
  assert.equal(path, publicProjectContract)
  return JSON.stringify(value)
})

test("Project settings project the Rust export independent of whitespace and object order", () => {
  const current = read(projectSettingsOutput)
  assert.equal(renderProjectSettings(read), current)
  const spec = JSON.parse(read(publicProjectContract))
  spec.settings = Object.fromEntries(Object.entries(spec.settings).reverse())
  assert.equal(render(spec), current)
  for (const key of Object.keys(spec.settings)) {
    const altered = structuredClone(spec)
    altered.settings[key] = altered.settings[key] === "uint" ? "string" : "uint"
    assert.notEqual(render(altered), current, key)
    delete altered.settings[key]
    assert.throws(() => render(altered), /Project settings/, key)
  }
  for (const key of ["modelId", "effort"]) {
    const altered = structuredClone(spec)
    delete altered.agentModel[key]
    assert.throws(() => render(altered), /Project settings/, key)
  }
})

test("Project settings project the write vocabulary dimensions and revisions into the client", () => {
  const current = read(projectSettingsOutput)
  const spec = JSON.parse(read(publicProjectContract))
  for (const [key, value] of Object.entries(spec.write)) {
    const altered = structuredClone(spec)
    if (Array.isArray(value)) altered.write[key].pop()
    else altered.write[key]++
    assert.notEqual(render(altered), current, key)
  }
  for (const key of spec.write.patch) {
    const altered = structuredClone(spec)
    altered.write.patch = spec.write.patch.filter(field => field !== key)
    assert.notEqual(render(altered), current, key)
  }
})
