import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { readCodevalancheStudioChatPanelSource } from "./helpers/readCodevalancheStudioChatPanelSource.mts"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_STUDIO_COMPOSER_NARROW_BREAKPOINT_PX,
  resolveCodevalancheStudioComposerResponsiveLayout,
} from "../app/studio/_components/codevalancheStudioComposerResponsiveModel.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const MODEL_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/codevalancheStudioComposerResponsiveModel.ts",
)
const HOOK_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/useCodevalancheStudioComposerFooterLayout.ts",
)
const PERMISSION_PICKER_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/CodevalancheStudioNativePermissionPicker.tsx",
)
const PROJECT_PICKER_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/CodevalancheStudioChatProjectContextPicker.tsx",
)
test("responsive composer layout has one boundary: narrow below 430px", () => {
  const expectations: Array<[number, string]> = [
    [1600, "expanded"],
    [680, "expanded"],
    [620, "expanded"],
    [619, "expanded"],
    [560, "expanded"],
    [430, "expanded"],
    [429, "narrow"],
    [390, "narrow"],
    [320, "narrow"],
  ]
  for (const [width, expected] of expectations) {
    assert.equal(
      resolveCodevalancheStudioComposerResponsiveLayout(width),
      expected,
      `width ${width} must resolve to ${expected}`,
    )
  }
})

test("invalid or unmeasured widths fail safe to the expanded presentation", () => {
  for (const width of [Number.NaN, -1, -430, 0, Number.POSITIVE_INFINITY]) {
    assert.equal(
      resolveCodevalancheStudioComposerResponsiveLayout(width),
      "expanded",
      `invalid width ${String(width)} must fail safe to expanded`,
    )
  }
})

test("the narrow boundary is 430px and the model is the only owner of it", async () => {
  assert.equal(CODEVALANCHE_STUDIO_COMPOSER_NARROW_BREAKPOINT_PX, 430)
  const modelSource = await fs.readFile(MODEL_PATH, "utf8")
  // Maintainer, 25 Nov 2026: our own layout rule, no thresholds or names from other products.
  assert.doesNotMatch(modelSource, /^import /mu, "the model depends on nothing")
  assert.doesNotMatch(modelSource, /window\.|document\.|matchMedia/)
  assert.doesNotMatch(modelSource, /t3|strangler|synara|"compact"/iu)
  await assert.rejects(
    fs.access(path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioT3ShellStranglerModel.ts")),
    "the old threshold module is archived, not shipped",
  )
})

test("the composer footer hook resolves through the responsive model and can return narrow", async () => {
  const hookSource = await fs.readFile(HOOK_PATH, "utf8")
  assert.match(hookSource, /resolveCodevalancheStudioComposerResponsiveLayout/)
  assert.match(hookSource, /new ResizeObserver\(/)
  assert.match(hookSource, /composerForm\.clientWidth/)
  assert.match(hookSource, /current === next \? current : next/)
  assert.doesNotMatch(hookSource, /window\.innerWidth|matchMedia\(/)
  assert.equal(
    [...hookSource.matchAll(/new ResizeObserver\(/g)].length,
    1,
    "exactly one ResizeObserver owns the form measurement",
  )
})

test("ChatPanel renders the narrow bucket without hiding primary actions or truth surfaces", async () => {
  const panelSource = readCodevalancheStudioChatPanelSource()
  const modelControlsSource = await fs.readFile("app/studio/_components/CodevalancheStudioComposerModelControls.tsx", "utf8")
  assert.match(panelSource, /data-composer-footer-layout=\{composerFooterLayout\}/)
  // CHANGED ON PURPOSE (owner, 9 Oct 2026): the microphone and its recording
  // strip moved to the run bar under the composer, so recording no longer
  // re-lays the editor row. CHANGED AGAIN (owner, 10 Oct 2026, "like Claude"):
  // the row never stacks either -- the draft wraps before Send and Send stays
  // beside it, on the last line, in a slot one editor line tall.
  assert.doesNotMatch(panelSource, /data-composer-editor-stacked|isComposerEditorStacked|flex flex-col gap-1"/)
  // One scale (16 Nov 2026): the draft-to-Send gap is the 8 step (was 6).
  assert.match(panelSource, /data-testid="codevalanche-composer-editor-row"[\s\S]{0,1800}className=\{[^}]*\? "flex items-end gap-2 [^"]*"\s*: "flex items-end gap-2"\}/)
  // 24207c6e33 kept the line-box slot and set the action's minimum size.
  assert.match(panelSource, /data-testid="codevalanche-composer-send-slot" className="relative flex h-\[var\(--cv-composer-editor-line-box,2\.125rem\)\] min-h-\[var\(--cv-control-md\)\] min-w-0 shrink-0 items-center justify-end gap-1"/)
  const permissionPickerIndex = panelSource.indexOf("<CodevalancheStudioNativePermissionPicker")
  const modelPickerIndex = panelSource.indexOf("<CodevalancheStudioComposerModelControls", permissionPickerIndex)
  assert.ok(
    permissionPickerIndex >= 0 && modelPickerIndex > permissionPickerIndex && modelControlsSource.includes("<CodevalancheStudioModelPicker"),
    "native permission and exact model truth remain mounted in the run bar",
  )
  assert.equal(
    [...panelSource.matchAll(/<CodevalancheStudioComposerDelegationToggle\b/g)].length,
    0,
    "the disconnected delegation UI stays retired instead of hiding in one responsive bucket",
  )
  assert.equal(
    [...panelSource.matchAll(/<CodevalancheStudioNativePermissionPicker\b/g)].length,
    1,
    "the More menu reuses the one permission picker",
  )
  const rightActions = modelControlsSource.slice(
    modelControlsSource.indexOf('"flex min-w-0 items-center justify-end gap-2"'),
    modelControlsSource.lastIndexOf("</div>"),
  )
  assert.ok(rightActions.length > 0)
  assert.doesNotMatch(
    rightActions,
    /composerFooterLayout/,
    "meter, model picker, Send, Stop and Queue stay unconditional across buckets",
  )
})

test("the native permission menu remains one harness-owned radio contract", async () => {
  const pickerSource = await fs.readFile(PERMISSION_PICKER_PATH, "utf8")
  assert.doesNotMatch(pickerSource, /narrowDelegation|menuitemcheckbox/)
  assert.match(pickerSource, /resolveCodevalancheStudioNativePermissionPickerView/)
  // The radio group reflects the RESOLVED mode, not the raw prop: a composer
  // nobody has clicked yet checks the mode the harness reports it runs in
  // (owner, 11 Oct 2026), and no row while the harness has not said.
  assert.match(pickerSource, /<DropdownMenuRadioGroup value=\{checkedProfileId \?\? ""\}/)
  assert.doesNotMatch(pickerSource, /Harness default/)
  assert.match(pickerSource, /CircleHelp|ShieldCheck|ShieldAlert/)
  assert.doesNotMatch(pickerSource, /listCodevalancheNativePermissionOptions/)
  assert.match(pickerSource, /formatCodevalancheStudioNativePermissionLabel\(/)
})

test("the draft project picker compacts to an icon-only trigger at narrow", async () => {
  const projectSource = await fs.readFile(PROJECT_PICKER_PATH, "utf8")
  assert.match(projectSource, /compact\?: boolean/)
  assert.match(projectSource, /aria-label=\{studioT\("studio\.core\.projectContext"\)\}/)
  assert.match(projectSource, /const contextLabel = input\.individualTaskSelected && input\.onChooseTaskFolder[\s\S]{0,180}: input\.selectedProjectLabel/)
  assert.match(projectSource, /studioT\("studio\.control\.projectLabel", \{ project: contextLabel \}\)\}/,
    "the compact trigger keeps the selected project truth in its title")
  assert.match(
    projectSource,
    /input\.compact \? null : \(\s*<span className="min-w-0 truncate">\{contextLabel\}<\/span>\s*\)/,
    "compact hides only the label span, never the control",
  )
})
