import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { codevalancheWorkspaceNameFromFolder } from "../../lib/codevalanche/workspace/workspaceFolderName.ts"
import { CodevalancheWorkspaceNameSchema } from "../../lib/codevalanche/workspace/workspaceNamePolicy.ts"
import { WORKSPACE_FILE_TITLE_SCALARS, WORKSPACE_NAME_SCALARS } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"

const wire = { WORKSPACE_FILE_TITLE_SCALARS, WORKSPACE_NAME_SCALARS }
const typed = (value: string) => ({ value, selectionEnd: value.length, setSelectionRange() {} })
const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8")
const native = (file: string) => read("desktop/native/rust/codevalanche-projects/src/" + file + ".rs")
const input = (component: string, value: string) => {
  const ui = read("app/studio/_components/" + component + ".tsx")
  const fields = (ui.match(/<Input\b[\s\S]*?\/>/gu) ?? []).filter(row => row.includes("value={" + value + "}"))
  assert.equal(fields.length, 1, component)
  assert.doesNotMatch(fields[0], /maxLength/u)
  return fields[0]
}

test("a folder uses all 120 native positions, even at the last astral character", () => {
  for (const full of ["a".repeat(120), "🌍".repeat(120), "a".repeat(119) + "🌍"]) {
    assert.equal(codevalancheWorkspaceNameFromFolder("/work/" + full), full)
    assert.equal(codevalancheWorkspaceNameFromFolder("C:\\work\\" + full + "tail\\"), full)
    assert.equal(CodevalancheWorkspaceNameSchema.parse(" " + full + " "), full)
    assert.equal(CodevalancheWorkspaceNameSchema.safeParse(full + "x").success, false)
  }
  assert.equal(codevalancheWorkspaceNameFromFolder("/work/" + "a".repeat(119) + " rest"), "a".repeat(119))
  assert.equal(codevalancheWorkspaceNameFromFolder("/"), "")
})

test("project registration, renaming and duplicate suffixes share the native name limit", () => {
  assert.equal(wire.WORKSPACE_NAME_SCALARS, 120)
  assert.match(native("registry"), /s\.chars\(\)\.count\(\) > WORKSPACE_NAME_SCALARS/u)
  assert.match(native("registry_creation"), /base\.chars\(\)\.count\(\) \+ suffix\.chars\(\)\.count\(\) > WORKSPACE_NAME_SCALARS/u)
  assert.match(native("registry_validation"), /b\.get\("name"\),\s*vec!\["name"\],\s*true,\s*1,\s*WORKSPACE_NAME_SCALARS,\s*update,/u)
  const schema = JSON.parse(/r###"(.+)"###;/u.exec(native("manifest_schema"))![1])
  assert.equal(schema.properties.name.maxLength, wire.WORKSPACE_NAME_SCALARS)
  assert.match(read("lib/codevalanche/workspace/workspaceTextLimits.ts"), /limitUnicodeScalars\(value, WORKSPACE_NAME_SCALARS\)/u)
})

test("all three project editors count the same characters as opening a folder", async () => {
  for (const [component, binding, setter] of [
    ["CodevalancheStudioSidebarOverlays", "projectRenameValue", "setProjectRenameValue"],
    ["CodevalancheStudioProjectSettingsBody", "name", "setName"],
    ["project-settings/ProjectSettingsGeneralTab", "input.name", "input.onChange"],
  ]) {
    assert.ok(input(component, binding).includes(setter + "(limitTypedWorkspaceName(event.target))"), component)
  }
  const { limitWorkspaceName } = await import("../../lib/codevalanche/workspace/workspaceTextLimits.ts")
  const full = "🌍".repeat(120)
  assert.equal(limitWorkspaceName(full + "x"), full)
  assert.equal(limitWorkspaceName(full), full)
})

test("file titles have an independent native limit and the path keeps its existing behavior", async () => {
  const component = "CodevalancheStudioCodeWorkspace"
  input(component, "input.newFilePath")
  const field = input(component, "input.newFileTitle")
  assert.ok(field.includes("input.onChangeNewFileTitle(limitTypedWorkspaceFileTitle(event.target))"))
  assert.equal(wire.WORKSPACE_FILE_TITLE_SCALARS, 120)
  assert.match(native("files"), /s\.chars\(\)\.count\(\) > validation::WORKSPACE_FILE_TITLE_SCALARS/u)
  assert.match(native("files_validation"), /body\.get\("title"\)[\s\S]*?Some\(WORKSPACE_FILE_TITLE_SCALARS\),\s*false,/u)
  assert.match(read("lib/codevalanche/workspace/workspaceTextLimits.ts"), /limitTypedScalars\(field, WORKSPACE_FILE_TITLE_SCALARS\)/u)
  const { limitTypedWorkspaceFileTitle } = await import("../../lib/codevalanche/workspace/workspaceTextLimits.ts")
  assert.equal(limitTypedWorkspaceFileTitle(typed("")), "")
  for (const full of ["a".repeat(120), "🌍".repeat(120), "a".repeat(119) + "🌍"]) {
    assert.equal(limitTypedWorkspaceFileTitle(typed(full)), full)
    assert.equal(limitTypedWorkspaceFileTitle(typed(full + "x")), full)
  }
})
