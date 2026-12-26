// Guards for the installer's look and, more importantly, for the behaviour it is
// NOT allowed to change.
//
// The visual result cannot be asserted from here - that needs the compile / run /
// screenshot loop recorded in RECEIPT-installer-ui.md. What CAN be asserted is
// every mechanism that produced a wrong screenshot on 2026-09-05, plus the parts
// of the shipped installer the redesign had to leave alone: the silent path, the
// install identity patches, the hooks and the registry repair.

import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY,
  buildCodevalancheDesktopTauriNsisTemplate,
  extractPristineTauriNsisTemplate,
  readInstallerUiSource,
} from "../../scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs"
import {
  CODEVALANCHE_BRAND_HERO,
  CODEVALANCHE_BRAND_LIGHT_CANVAS,
  renderCodevalancheBrandAssets,
} from "../../scripts/generate-codevalanche-installer-hero-assets.mjs"
import {
  readBmpDimensions,
} from "../../scripts/generate-codevalanche-installer-bitmaps.mjs"

const repoRoot = process.cwd()
const srcTauri = path.join(repoRoot, "desktop", "src-tauri")
const uiSource = readInstallerUiSource()
const committedTemplate = fs
  .readFileSync(path.join(srcTauri, "installer-template.nsi"), "utf8")
  .replace(/\r\n/gu, "\n")

function nsisDefine(source: string, name: string): string {
  const match = source.match(new RegExp(`^!define ${name} "([^"]*)"`, "mu"))
  assert.ok(match, `installer-ui.nsh does not define ${name}`)
  return match[1]
}

test("the committed template is exactly what the generator produces", () => {
  const pristine = extractPristineTauriNsisTemplate()
  const built = buildCodevalancheDesktopTauriNsisTemplate(
    pristine.text,
    CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY,
    uiSource,
  )
  assert.equal(
    built.text,
    committedTemplate,
    "installer-template.nsi is stale - re-run scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs",
  )
  assert.deepEqual(
    built.applied.map((patch) => patch.id),
    ["P1", "P2", "P3", "P5", "P4", "P6", "P7", "P8", "P9", "P10", "P15", "P13", "P16", "P12", "P17",
      "P24", "P18", "P19", "P19b", "P20", "P21", "P22", "P22b", "P23"].sort((a, b) =>
      built.applied.findIndex((p) => p.id === a) - built.applied.findIndex((p) => p.id === b)),
    "the patch set changed; every patch is a named, reviewable edit",
  )
  // P11 and P14 are RETIRED and their numbers are never reused: P11 painted
  // upstream's app-data checkbox in place on a page that has since been replaced
  // wholesale (P15), and P14/P14b/P14c wrote a percentage into Tauri's install
  // section from three anchors.
  for (const id of ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9", "P10", "P12", "P13", "P15", "P16"]) {
    assert.ok(
      built.applied.some((patch) => patch.id === id),
      `patch ${id} was not applied`,
    )
  }
})

test("the UI source is inlined into the template, not included by path", () => {
  assert.ok(
    committedTemplate.includes("; --- Codevalanche P6 begin ---"),
    "the P6 marker is missing from the generated template",
  )
  assert.ok(
    committedTemplate.includes(uiSource),
    "installer-ui.nsh is not inlined verbatim in the template",
  )
  // A machine-specific !include would make the committed template unbuildable
  // anywhere but this checkout - the trap P4's comment describes.
  assert.ok(
    !/^!include ".*installer-ui\.nsh"/mu.test(committedTemplate),
    "the template must not !include the UI source by path",
  )
})

// --- the three mechanism bugs the screenshots found -------------------------

test("combined resize flags are numeric constants, never string ORs", () => {
  // `StrCpy $flags ${CV_ADJ_X}|${CV_ADJ_Y}` stores the STRING "1|2", which NSIS
  // reads back as 1. That silently dropped the Y move on the Next/Cancel/Back
  // buttons and the height growth on IDC_CHILDRECT.
  const offenders = [...uiSource.matchAll(/^\s*!insertmacro CV_ADJUST .*\$\{CV_ADJ_\w+\}\s*\|/gmu)]
  assert.deepEqual(offenders.map((m) => m[0].trim()), [], "CV_ADJUST was given a `|` expression")
  for (const combined of ["CV_ADJ_XY", "CV_ADJ_YW", "CV_ADJ_WH"]) {
    assert.match(
      uiSource,
      new RegExp(`^!define ${combined} \\d+$`, "mu"),
      `${combined} must be a plain integer`,
    )
  }
})

test("no nsDialogs control is created with a zero -0 width or height", () => {
  // `-0u` is 0. It made the "Install location" label and both option checkboxes
  // invisible while the compile stayed clean.
  const offenders = [...uiSource.matchAll(/^\s*\$\{NSD_Create\w+\}[^"\n]*(?<!\d)-0u/gmu)]
  assert.deepEqual(offenders.map((m) => m[0].trim()), [], "a control was created with -0u")
})

test("every page places the band before it paints anything into it", () => {
  // BRAND-SPEC-20260905 section 9: one page that only changes state. The band's
  // rectangle is computed once (CvLayout) and every page moves its dialog onto
  // it BEFORE creating controls - nsDialogs resolves relative sizes at control
  // creation time, and the classic MUI pages keep their resource size until they
  // are told otherwise.
  const pages = [
    "CvPageOptions",
    "CvInstFilesShow",
    "CvPageFinish",
    "un.CvPageRemove",
    "un.CvInstFilesShow",
  ]
  for (const fn of pages) {
    const start = uiSource.indexOf(`Function ${fn}`)
    assert.ok(start > 0, `${fn} is missing`)
    const body = uiSource.slice(start, uiSource.indexOf("FunctionEnd", start))
    const place = body.indexOf("Call ${UN}CvPlaceBand") >= 0
      ? body.indexOf("Call ${UN}CvPlaceBand")
      : Math.max(body.indexOf("Call CvPlaceBand"), body.indexOf("Call un.CvPlaceBand"))
    const band = body.indexOf("!insertmacro CV_BAND_STATICS")
    assert.ok(place > 0, `${fn} never calls CvPlaceBand`)
    assert.ok(band > 0, `${fn} never paints the band`)
    assert.ok(place < band, `${fn} paints the band before it has placed it`)
  }
})

test("the wizard is gone: no welcome page, no header band, no Back button", () => {
  // Section 9 replaces section 5's five-page wizard with ONE page.
  assert.ok(!uiSource.includes("CvPageWelcome"), "the welcome page came back")
  assert.ok(!committedTemplate.includes("MUI_PAGE_WELCOME"), "MUI's welcome page came back")
  assert.ok(!committedTemplate.includes("Page custom CvPageWelcome"), "the custom welcome page came back")
  for (const id of [1034, 1037, 1038, 1039, 1046]) {
    assert.ok(uiSource.includes(`!insertmacro CV_KILL ${id}`), `the header band control ${id} is shown again`)
  }
  // Slot 3 is Back. NSIS re-shows it as each page opens, so hiding it once is
  // not enough - measured 2026-09-05, a classic white "< Back" pushbutton
  // floated in the middle of the page.
  for (const fn of ["CvApplyButtons", "CvRaiseButtons"]) {
    const start = uiSource.indexOf(`Function \${UN}${fn}`)
    assert.ok(start > 0, `${fn} is missing`)
    const body = uiSource.slice(start, uiSource.indexOf("FunctionEnd", start))
    assert.ok(
      /GetDlgItem \$4 \$HWNDPARENT 3[\s\S]{0,120}ShowWindow \$4 \$\{SW_HIDE\}/u.test(body),
      `${fn} does not hide the Back button`,
    )
  }
})

test("every control carries WS_CLIPSIBLINGS and is raised when it is created", () => {
  // MEASURED 2026-09-05 on the compiled preview: without the clip bit, a page of
  // overlapping statics painted in an order that was neither creation order nor
  // z-order - the install-location field, the Change chip and the progress bar
  // all came back as their BORDER static's flat #7E878B. The rule is: every
  // window carries WS_CLIPSIBLINGS (0x04000000) and every window is raised to
  // HWND_TOP the moment it is created, so the stack is the order the code reads.
  for (const name of ["CV_ST_LEFT", "CV_ST_RIGHT", "CV_ST_CHIP", "CV_MARK_STYLE"]) {
    const match = uiSource.match(new RegExp(`^!define ${name}\\s+0x([0-9A-Fa-f]+)`, "mu"))
    assert.ok(match, `installer-ui.nsh does not define ${name}`)
    const value = Number.parseInt(match[1], 16)
    assert.equal(value & 0x04000000, 0x04000000, `${name} is missing WS_CLIPSIBLINGS`)
  }
  const staticMacro = uiSource.slice(uiSource.indexOf("!macro CV_STATIC"))
  const body = staticMacro.slice(0, staticMacro.indexOf("!macroend"))
  assert.ok(body.includes("!insertmacro CV_RAISE ${OUT}"), "CV_STATIC no longer raises what it creates")
  // The band's page dialog overlaps the action row, and the two shell buttons
  // live on the OUTER dialog; without the clip bit on the page the chips were
  // painted over after they had been raised.
  const place = uiSource.slice(uiSource.indexOf("Function ${UN}CvPlaceBand"))
  assert.ok(
    place.slice(0, place.indexOf("FunctionEnd")).includes("${CV_WS_CLIPSIBLINGS}"),
    "the page dialog does not carry WS_CLIPSIBLINGS",
  )
})

test("System::Call outputs never write $R9 through the .r9 slot", () => {
  // `.r0`-`.r9` are $0-$9; $R0-$R9 are r10-r19. MEASURED 2026-09-05: a
  // GetWindowLongW written as `.r9` and read back as $R9 wrote a layout
  // coordinate into GWL_STYLE, cleared WS_VISIBLE and left the install-location
  // field as a flat rectangle on three pages at once.
  const offenders = [...uiSource.matchAll(/System::Call[^\n]*\.r([0-9])"[\s\S]{0,200}?\$R\1\b/gu)]
  assert.deepEqual(
    offenders.map((m) => m[0].split("\n")[0].trim()),
    [],
    "a System::Call wrote $N and the next lines read $RN",
  )
})

// --- behaviour that must not change -----------------------------------------

test("the silent and passive install paths are untouched", () => {
  assert.ok(
    committedTemplate.includes(
      [
        "  ${If} $PassiveMode = 1",
        "  ${OrIf} ${Silent}",
        "    Call CreateOrUpdateDesktopShortcut",
      ].join("\n"),
    ),
    "silent/passive installs must still always create the desktop shortcut",
  )
  // The GUI branch is additive, and defaults to the state MUI's finish page had.
  assert.ok(
    committedTemplate.includes("${ElseIf} $CvDesktopShortcut = ${BST_CHECKED}"),
    "the GUI desktop-shortcut branch is missing",
  )
  assert.ok(
    committedTemplate.includes("StrCpy $CvDesktopShortcut ${BST_CHECKED}"),
    "the desktop-shortcut default must stay checked",
  )
  assert.ok(
    committedTemplate.includes("StrCpy $CvLaunchAtFinish ${BST_CHECKED}"),
    "the launch-at-finish default must stay checked",
  )
})

test("every custom page still honours upstream's SkipIfPassive", () => {
  for (const fn of ["CvPageOptions", "CvPageFinish"]) {
    const start = uiSource.indexOf(`Function ${fn}`)
    assert.ok(start > 0, `${fn} is missing`)
    const body = uiSource.slice(start, uiSource.indexOf("FunctionEnd", start))
    assert.ok(
      body.includes("Call SkipIfPassive"),
      `${fn} must route passive installs through upstream's SkipIfPassive`,
    )
  }
})

test("the install identity, hooks and registry repair survive the redesign", () => {
  const identity = CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY
  assert.ok(committedTemplate.includes(`Uninstall\\\\${identity.uninstallKeyGuid}`.replace("\\\\", "\\")))
  assert.ok(committedTemplate.includes(`StrCpy $INSTDIR "${identity.installDirectory}"`))
  assert.ok(committedTemplate.includes("Function CodevalancheInstallDirUsable"))
  assert.ok(committedTemplate.includes("!insertmacro CODEVALANCHE_DESKTOP_REGISTRY_REPAIR"))
  assert.ok(committedTemplate.includes('!include "{{installer_hooks}}"'))
  assert.ok(committedTemplate.includes("!insertmacro NSIS_HOOK_PREINSTALL"))
  assert.ok(committedTemplate.includes("!insertmacro NSIS_HOOK_POSTINSTALL"))
})

test("the start menu folder still resolves to the configured default", () => {
  // The page is gone; MUI_STARTMENU_GETFOLDER falls back to
  // MUI_STARTMENUPAGE_DEFAULTFOLDER because no registry keys are declared, so the
  // shortcut lands exactly where the removed page would have offered.
  assert.ok(committedTemplate.includes('!define MUI_STARTMENUPAGE_DEFAULTFOLDER "${STARTMENUFOLDER}"'))
  assert.ok(committedTemplate.includes("!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder"))
  assert.ok(committedTemplate.includes("!insertmacro MUI_STARTMENU_WRITE_BEGIN Application"))
  assert.ok(
    !/MUI_STARTMENUPAGE_REGISTRY_(ROOT|KEY|VALUENAME)/u.test(committedTemplate),
    "declaring start-menu registry keys would change what the skipped page resolves to",
  )
})

test("the finish page still offers the launch, and it still calls RunMainBinary", () => {
  assert.ok(committedTemplate.includes("Page custom CvPageFinish CvPageFinishLeave"))
  const leave = uiSource.slice(uiSource.indexOf("Function CvPageFinishLeave"))
  assert.ok(leave.includes("Call RunMainBinary"), "the launch toggle must still call RunMainBinary")
  assert.ok(
    committedTemplate.includes('nsis_tauri_utils::RunAsUser "$INSTDIR\\${MAINBINARYNAME}.exe" ""'),
    "RunMainBinary itself must be unchanged",
  )
})

test("the uninstaller's app-data switch is drawn by us and is still a real checkbox", () => {
  // The pass-2 verdict, measured on the rendered pixels: checked, the switch was
  // #005fb8 x578 inside [115,1484 120x80] - the Windows system accent, 2.04:1 from
  // the #10373A chip twenty device pixels away, on a page this lane ships as proof.
  // MUI's uninstConfirm is a classic dialog and nsDialogs callbacks never reach it,
  // so the page itself had to become ours before the control could be drawn.
  assert.ok(!committedTemplate.includes("!insertmacro MUI_UNPAGE_CONFIRM"), "MUI's confirm page is back")
  assert.ok(!committedTemplate.includes("Function un.ConfirmShow"), "upstream's dead confirm hook is still in the file")
  assert.ok(
    committedTemplate.includes("UninstPage custom un.CvPageRemove un.CvPageRemoveLeave"),
    "the uninstaller's removal page is not the custom one",
  )
  // THE SAFETY PROPERTY. The switch that deletes the user's data is still a real
  // Win32 checkbox, and the state is still read out of it with BM_GETCHECK - the
  // same line upstream's un.ConfirmLeave used. Nothing shadows it.
  assert.ok(
    committedTemplate.includes("  SendMessage $CvUnDataBox ${BM_GETCHECK} 0 0 $DeleteAppDataCheckboxState"),
    "the app-data state is no longer read from a real control with BM_GETCHECK",
  )
  const live = uiSource.slice(uiSource.indexOf("!macro CV_UNDATA_LIVE"), uiSource.indexOf("Function un.CvUnDataPaint"))
  assert.match(live, /\$\{NSD_CreateCheckBox\} 0 0 0 0/u, "the switch is not a real checkbox")
  assert.match(live, /i 0, i 0, i \$\{CV_SWP_NOZORDER\}/u, "the switch is not zero-size, so it would cover its own face")
  // and the drawn box is painted FROM that read, never from a variable of its own.
  const paint = uiSource.slice(uiSource.indexOf("Function un.CvUnDataPaint"), uiSource.indexOf("Function un.CvUnDataChanged"))
  assert.match(paint, /SendMessage \$CvUnDataBox \$\{BM_GETCHECK\} 0 0 \$CvUnDataState/u)
  assert.match(paint, /!insertmacro CV_CHECK_PAINT \$CvBoxFace \$CvUnDataState/u)
})

test("the maintenance page's choices are drawn by us, and the radios still own the state", () => {
  // The pass-2 verdict, measured on the page nobody had photographed: row y=1248
  // read #f7f9fa #005fb8 #ffffff #005fb8 - two un-themed Windows radio buttons, a
  // second accent 2.04:1 from the chip on the same page - and the unselected one was
  // an #f3f3f3 fill (1.05:1) in an #aaaaaa ring (2.20:1), under the 3:1 floor.
  const row = uiSource.slice(uiSource.indexOf("!macro CV_RADIO_ROW"), uiSource.indexOf("Function CvPaintReinstallChoice"))
  assert.ok(row.length > 0, "CV_RADIO_ROW is gone")
  assert.match(row, /IntOp \$1 \$1 \| \$\{CV_WS_CLIPSIBLINGS\}/u, "the radio does not clip to the statics above it")
  assert.match(row, /!insertmacro CV_BOXED \$CvDlg \$CvPad \$R8 \$CvBoxS \$CvBoxS/u, "the choice has no mark of ours")
  assert.match(row, /\$\{NSD_OnClick\} \$\{HWNDVAR\} CvOnReinstallChoice/u, "nothing repaints when the choice changes")
  assert.match(row, /Call CvFocusWatch/u, "the choice has no focus ring")
  // The filler is what actually hides the control: without it the twenty device
  // pixels between our mark and our label showed the radio's own caption and the
  // page read "AdAdd/Reinstall components" (measured 2026-09-05).
  assert.ok(
    row.indexOf("$R9 $CvBtnH ${CV_ST_LEFT}") < row.indexOf("!insertmacro CV_BOXED"),
    "the row filler is missing or is not created below the mark",
  )
  // The state stays in upstream's controls, and upstream's own function still
  // records the choice.
  const paint = uiSource.slice(uiSource.indexOf("Function CvPaintReinstallChoice"), uiSource.indexOf("Function CvOnReinstallChoice"))
  assert.match(paint, /SendMessage \$CvRadio1 \$\{BM_GETCHECK\} 0 0 \$CvRadioState/u)
  assert.match(paint, /SendMessage \$CvRadio2 \$\{BM_GETCHECK\} 0 0 \$CvRadioState/u)
  const click = uiSource.slice(uiSource.indexOf("Function CvOnReinstallChoice"))
  assert.ok(click.includes("Call PageReinstallUpdateSelection"), "upstream no longer records the choice")
  // And the registers upstream reads AFTER the page closes survive the painting:
  // PageLeaveReinstall reads $R0 (the version comparison) and $R2 (the first radio),
  // and every drawing macro here clobbers $R0-$R9.
  const style = uiSource.slice(uiSource.indexOf("Function CvStyleReinstall"), uiSource.indexOf("Function CvInstFilesShow"))
  for (const reg of ["$R0", "$R1", "$R2", "$R3", "$R4"]) {
    const save = `StrCpy $CvSave${reg.slice(1)} ${reg}`
    const restore = `StrCpy ${reg} $CvSave${reg.slice(1)}`
    assert.ok(style.includes(save), `CvStyleReinstall does not save ${reg}`)
    assert.ok(style.includes(restore), `CvStyleReinstall does not restore ${reg}`)
    assert.ok(style.indexOf(save) < style.indexOf(restore), `${reg} is restored before it is saved`)
  }
})

test("a focused path field does not paint a Windows-accent selection", () => {
  // Found by the accent scan the harness gained in this pass: a focused EDIT selects
  // its whole text and Windows paints that selection in the SYSTEM accent - 24,026
  // pixels of it across the install-location field on 01t-focus-1.png. A selection
  // has no colour of its own to set, so it is cleared instead.
  const poll = uiSource.slice(uiSource.indexOf("Function ${UN}CvFocusPoll"))
  assert.match(poll, /SendMessage \$0 \$\{CV_EM_SETSEL\} 0x7FFFFFFF 0x7FFFFFFF/u)
  assert.match(poll, /\$\{AndIf\} \$0 = \$CvDirField/u)
})

test("no page leaves a live focus timer behind", () => {
  // Hygiene, not a proven cure: one run in three hangs on the way from the options
  // page into the install section, and a nsDialogs timer callback re-entering the
  // interpreter during a page change was the first suspect. The stop did NOT fix the
  // hang (it reproduces on the base commit too, and still reproduces here), but a
  // page must not leave a timer pointing at a dialog nsDialogs is destroying.
  assert.ok(
    !/\$\{NSD_CreateTimer\} (?!\$\{UN\})/u.test(uiSource.replace("${NSD_CreateTimer} ${UN}CvFocusPoll 120", "")),
    "a page still creates a focus timer directly instead of through CvStartFocus",
  )
  for (const fn of ["Function CvPageOptionsLeave", "Function CvPageFinishLeave"]) {
    const body = uiSource.slice(uiSource.indexOf(fn), uiSource.indexOf("FunctionEnd", uiSource.indexOf(fn)))
    assert.ok(body.includes("Call CvStopFocus"), `${fn} leaves its page with the timer running`)
  }
  assert.ok(committedTemplate.includes("Function PageLeaveReinstall"))
  const leave = committedTemplate.slice(committedTemplate.indexOf("Function PageLeaveReinstall"))
  assert.ok(leave.slice(0, 400).includes("Call CvStopFocus"), "the maintenance page leaves its timer running")
})

test("the contrast harness samples both pages the second verdict found bare", () => {
  // Pass-1 must-fix 2 and pass-2 must-fix 3 are the same defect one page over: the
  // measurement set excluded the control that failed, so the table printed a clean
  // bill of health for a page carrying a second accent.
  const harness = fs.readFileSync(path.join(repoRoot, "scripts", "measure-codevalanche-installer-contrast.mjs"), "utf8")
  for (const needle of [
    "06-maintenance.png",
    "06b-maintenance-second.png",
    "04b-remove-checked.png",
  ]) {
    assert.ok(harness.includes(needle), `${needle} is not measured`)
  }
  // both states of both controls
  for (const label of ["app-data box edge vs canvas", "app-data box checked vs canvas",
    "choice 1 mark (selected, focused) vs canvas", "choice 2 mark edge vs canvas",
    "choice 2 mark (selected) vs canvas"]) {
    assert.ok(harness.includes(label), `no row measures "${label}"`)
  }
  // and the check no ratio can express: the page may not contain the system accent.
  assert.ok(harness.includes("async function systemAccentPixels("), "the second-accent scan is gone")
  assert.ok(harness.includes("if (run >= 6) hits += run"), "the scan counts single pixels, which ClearType produces by the thousand")
})

test("the shoot script can reach the maintenance page and both switch states", () => {
  const shoot = fs.readFileSync(path.join(repoRoot, "scripts", "shoot-codevalanche-installer-preview.ps1"), "utf8")
  assert.match(shoot, /\[switch\]\$Maintenance/u, "there is no way to photograph the maintenance page")
  assert.ok(shoot.includes("06-maintenance.png"))
  assert.ok(shoot.includes("06b-maintenance-second.png"))
  assert.ok(shoot.includes("04b-remove-checked.png"))
  // The switch is read out of the real control, so a drawn box that lied would show
  // up as a picture that disagrees with the number printed beside it.
  assert.ok(shoot.includes("function Get-CheckState("))
  assert.ok(shoot.includes("app-data switch restored"), "the run must put the data switch back before removing")
  // and the install is WAITED for, not slept through: a fixed sleep reported three
  // successful installs that had not happened.
  assert.ok(shoot.includes("the finish page never appeared"), "the harness still sleeps instead of waiting")
})

test("a rejected --force-dpi does not destroy the previously built preview", () => {
  const build = fs.readFileSync(path.join(repoRoot, "scripts", "build-codevalanche-installer-preview.mjs"), "utf8")
  const validate = build.indexOf("--force-dpi only tells the truth")
  const destroy = build.indexOf("rmSync(outFile")
  assert.ok(validate > 0 && destroy > 0)
  assert.ok(validate < destroy, "the artifact is deleted before the flags are checked")
})

// --- palette and bitmaps -----------------------------------------------------

const relativeLuminance = (hex: string): number => {
  const channel = (value: number): number => {
    const v = value / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
const token = (name: string): string => `#${nsisDefine(uiSource, name).toLowerCase()}`

test("the NSIS palette is the light canvas the brand generator paints the hero on", () => {
  // BRAND-SPEC-20260905 section 9: the installer is LIGHT, and the hero is drawn
  // on the same canvas the page uses. If the two drift the hero grows a visible
  // rectangle around it.
  assert.equal(token("CV_BG"), CODEVALANCHE_BRAND_LIGHT_CANVAS.canvas)
  assert.equal(token("CV_CARD"), "#ffffff")
  assert.equal(token("CV_INK"), "#0c1518")
  assert.equal(token("CV_MUTED"), "#45565e")
  assert.equal(token("CV_ACCENT"), "#10373a")
})

test("every palette pair clears the floor BRAND-SPEC sections 4 and 8 set", () => {
  // Computed from the tokens. The RENDERED-pixel table lives in
  // RECEIPT-installer-redesign.md and is produced by
  // scripts/measure-codevalanche-installer-contrast.mjs; this is the version
  // that fails a build rather than a screenshot round.
  const text: [string, string, number][] = [
    ["CV_INK", "CV_BG", 4.5],
    ["CV_MUTED", "CV_BG", 4.5],
    ["CV_INK", "CV_CARD", 4.5],
    ["CV_MUTED", "CV_CARD", 4.5],
    ["CV_ACCENT", "CV_CARD", 4.5],
    ["CV_ON_ACCENT", "CV_ACCENT", 4.5],
    ["CV_DANGER", "CV_BG", 4.5],
  ]
  for (const [ink, background, floor] of text) {
    const ratio = contrast(token(ink), token(background))
    assert.ok(ratio >= floor, `${ink} on ${background} is ${ratio.toFixed(2)}:1, under ${floor}:1`)
  }
  // Section 8: a control's BOUNDARY against its surface is at least 3:1. One
  // border token has to clear it on the canvas AND on a white card, which is why
  // section 9's #C9D1D9 (1.57:1 on white) and #A6B1C7 (2.05:1 on the canvas) are
  // not used.
  const boundary: [string, string][] = [
    ["CV_LINE", "CV_BG"],
    ["CV_LINE", "CV_CARD"],
    ["CV_ACCENT", "CV_BG"],
    // The bar's frame against the track it encloses. MEASURED on the rendered
    // pixels at 2.93:1 with section 9's #E2E6EE, which is why the track is
    // #EDEFF5: the frame is what gives the bar a boundary and it has to read
    // against BOTH the canvas outside it and the track inside it.
    ["CV_LINE", "CV_TRACK"],
  ]
  for (const [edge, surface] of boundary) {
    const ratio = contrast(token(edge), token(surface))
    assert.ok(ratio >= 3, `${edge} against ${surface} is ${ratio.toFixed(2)}:1, under 3:1`)
  }
})


// --- the 2026-09-05 17:xx repair pass ------------------------------------------
// Six defects the adversarial verifier measured on the compiled binary and on the
// lane's own proof images. Each of these fails on the code that shipped them.

test("the checkbox's focus ring is its border, never the face that carries the tick", () => {
  // MEASURED by the verifier on installer-redesign-proof/01-ready.png: the 40x40
  // launch checkbox was #7e878b x1540 with ZERO accent and ZERO white pixels on
  // the ready and finish pages, and correct on the InstFiles page. The cause is
  // one argument: CV_HIT registers a control's RING with CvFocusPoll, and the poll
  // repaints that window flat CV_LINE whenever the focus is elsewhere. Handed the
  // box's FACE, it painted over the tick the moment anything took the keyboard.
  assert.match(
    uiSource,
    /CV_BOXED \$\{PARENT\} \$CvBoxX \$R9 \$CvBoxS \$CvBoxS "\$\{CV_CARD\}" "\$\{CV_ACCENT\}" \$CvBoxEdge \$CvBoxFace/u,
    "the checkbox's border no longer goes into $CvBoxEdge",
  )
  const hits = [...uiSource.matchAll(/!insertmacro CV_HIT \S+ \S+ (\S+) \S+/gu)].map((m) => m[1])
  assert.equal(hits.length, 2, "the page lost a keyboard hit target (the Change chip and the launch checkbox)")
  assert.ok(
    !hits.includes("$CvBoxFace"),
    "CV_HIT is being handed the checkbox's FACE as its focus ring - the tick will be painted over",
  )
})

test("the focus ring is section 9's accent, drawn so it reads against the chip", () => {
  // Section 9: "focus ring 2 px #10373A", and "mint #66EFE6 only as its hover
  // glow". MEASURED on the previous build's own screenshot, a mint ring is 1.32:1
  // against the canvas - a focus indicator under section 8's 3:1 floor.
  assert.ok(!uiSource.includes("CV_MINT"), "the mint focus ring is back")
  assert.ok(!/66EFE6/iu.test(uiSource), "mint is being painted somewhere on the installer")
  // An accent ring around an accent chip is invisible on its own, so the chip has
  // a THIRD window: a middle ring that turns white while the outer edge turns
  // accent. Both have to exist or the ring is a chip that grew by two pixels.
  assert.match(uiSource, /^Var CvInner1$/mu)
  assert.match(uiSource, /^Var CvInner2$/mu)
  const poll = uiSource.slice(uiSource.indexOf("Function ${UN}CvFocusPoll"))
  assert.ok(
    poll.includes('SetCtlColors $3 "${CV_ON_ACCENT}" "${CV_ACCENT}"'),
    "the focused chip's outer ring is not the accent",
  )
  assert.ok(
    poll.includes('SetCtlColors $4 "${CV_ON_ACCENT}" "${CV_ON_ACCENT}"'),
    "the focused chip's inner ring is not white",
  )
})

test("no percentage is written while the install section runs", () => {
  // MEASURED on installer-redesign-proof/02-installing-3.png: the label read 80%
  // while the bar it sits eight logical pixels above was 37.9% across. NSIS runs
  // the section on another thread, so a number set from inside the section goes
  // stale between checkpoints. The bar is the indicator; the number is empty here.
  assert.ok(!uiSource.includes("CvInstallProgress"), "the section is writing a percentage again")
  const show = uiSource.slice(uiSource.indexOf("Function CvInstFilesShow"))
  const body = show.slice(0, show.indexOf("FunctionEnd"))
  assert.ok(
    /Push "\$\(CV_TXT_STATE_INSTALLING\)"\r?\n\s*Push ""/u.test(body),
    "the installing page is showing a percentage the bar does not agree with",
  )
  assert.ok(!committedTemplate.includes("CvInstallProgress"), "the install section still carries UI calls")
})

test("the DPI simulation exists for the preview and never for the shipped build", () => {
  // The 100 and 125 percent screenshots BRAND-SPEC section 9 asks for cannot be
  // taken on a machine whose display scale an agent must not change, so the
  // preview is compiled with /DCV_FORCE_DPI=<n> and Windows scales the window.
  // The symbol must only ever be reachable through !ifdef.
  assert.match(uiSource, /!ifdef CV_FORCE_DPI[\s\S]*?StrCpy \$CvDpi \$\{CV_FORCE_DPI\}[\s\S]*?!endif/u)
  assert.ok(
    !/^\s*!define CV_FORCE_DPI/mu.test(committedTemplate),
    "the shipped template defines CV_FORCE_DPI - every installed copy would lay itself out for a fake screen",
  )
  // Every font follows $CvDpi, or a simulated scale would draw real-size type in
  // scaled boxes and the screenshot would prove nothing.
  const bare = [...uiSource.matchAll(/^\s*CreateFont \$Cv/gmu)]
  assert.equal(bare.length, 0, "a font is still created outside CV_FONT, so it ignores $CvDpi")
  assert.ok(uiSource.includes("IntOp $CvDX ${CV_GROW_W} * $CvDpi"), "the window no longer grows with $CvDpi")
})

test("the contrast harness measures a boundary with two rectangles, not one", () => {
  // The 2026-09-05 16:xx table reported "focus ring vs canvas 12.2:1" from a
  // rectangle that straddled chip, ring and canvas: the single-rectangle heuristic
  // reports the most common colour and the one furthest from it in luminance, so
  // the 3392 mint pixels between them never appeared. Boundary rows are pairs.
  const harness = fs.readFileSync(path.join(repoRoot, "scripts", "measure-codevalanche-installer-contrast.mjs"), "utf8")
  assert.ok(harness.includes("async function samplePair("), "the boundary sampler is gone")
  const rings = [...harness.matchAll(/\["[^"]+\.png", "[^"]*(?:ring|edge|boundary|vs)[^"]*", \[/gu)]
  assert.ok(rings.length >= 10, `only ${rings.length} boundary rows are measured as pairs`)
})
test("the committed hero is byte-for-byte what the brand generator produces", async () => {
  // BRAND-SPEC section 1: every raster asset is generated from the canonical SVG
  // and pinned. A hand-edited BMP is a defect.
  const assetsDir = path.join(srcTauri, "installer-assets")
  const rendered = await renderCodevalancheBrandAssets()
  for (const [name, bytes] of Object.entries(rendered)) {
    const committed = fs.readFileSync(path.join(assetsDir, name))
    assert.ok(committed.equals(bytes), `${name} is not what generate-codevalanche-installer-hero-assets.mjs produces`)
    const dims = readBmpDimensions(committed)
    assert.equal(dims.bitsPerPixel, 24, `${name} must be 24-bit: NSIS reads nothing else`)
    assert.equal(dims.width, dims.height, `${name} must be square`)
  }
  const sizes = Object.values(rendered).map((b) => readBmpDimensions(b).width).sort((a, b) => a - b)
  assert.deepEqual(
    sizes,
    [CODEVALANCHE_BRAND_HERO.size, CODEVALANCHE_BRAND_HERO.size125, CODEVALANCHE_BRAND_HERO.size2x],
    "section 9 names a 360 box and a 450 asset at 125 percent; the 2x raster serves the display",
  )
})

test("the hero's layout box is section 9's 360 logical pixels, and the 2x raster feeds it", () => {
  const match = uiSource.match(/^!define CV_HERO (\d+)/mu)
  assert.ok(match, "CV_HERO is missing")
  assert.equal(Number(match[1]), CODEVALANCHE_BRAND_HERO.size, "the hero box drifted from the generator")
  // The sidebar slot carries the hero now; the 2x file beside it is derived at
  // COMPILE time, because `File` needs a literal path.
  assert.match(
    uiSource,
    /!searchreplace CV_HERO_IMAGE "\$\{SIDEBARIMAGE\}" "installerHero\.bmp" "installerHero-2x\.bmp"/u,
  )
  const conf = JSON.parse(fs.readFileSync(path.join(srcTauri, "tauri.conf.json"), "utf8"))
  assert.equal(
    conf.bundle.windows.nsis.sidebarImage,
    "installer-assets/installerHero.bmp",
    "the sidebar slot must point at installerHero.bmp or the compile-time derivation misses",
  )
})

test("the estimated size comes from the build, never from a literal", () => {
  // BRAND-SPEC section 9: "the real payload size from the build (never a made-up
  // number)". ${ESTIMATEDSIZE} is what Tauri's bundler measures on the payload
  // directory and what the template already writes to the uninstall key.
  const start = uiSource.indexOf("Function ${UN}CvFormatSize")
  assert.ok(start > 0, "CvFormatSize is missing")
  const body = uiSource.slice(start, uiSource.indexOf("FunctionEnd", start))
  assert.ok(body.includes("${ESTIMATEDSIZE}"), "the size cell no longer reads the build's number")
  assert.ok(
    !/StrCpy \$CvSizeText "[0-9]/u.test(uiSource),
    "a literal size was hardcoded into the page",
  )
  assert.ok(committedTemplate.includes('!define ESTIMATEDSIZE "{{estimated_size}}"'))
})

// --- BRAND-SPEC-20260905 ------------------------------------------------------
// The owner rejected the 2026-09-05 11:00 preview for four things. Each of these
// is one of them, written so that bringing the defect back fails the suite
// rather than waiting for another screenshot round.

test("the Setup icon IS the app icon: one mark, rendered from the canonical source", () => {
  // Integration (2026-09-05): lane brand-consistency regenerated app-icons/icon.ico
  // from public/codevalanche-mark.svg and guards it against drift in
  // tests/codevalanche-brand-assets.test.mts, so the retired swoosh this test
  // used to fence out no longer lives at that path. A second, installer-only
  // icon would be exactly the kind of copy BRAND-SPEC section 1 forbids; the
  // installer points at the same file the window, the taskbar and the bundle use.
  const conf = JSON.parse(fs.readFileSync(path.join(srcTauri, "tauri.conf.json"), "utf8"))
  assert.equal(conf.bundle.windows.nsis.installerIcon, "app-icons/icon.ico", "Setup.exe must carry the app icon, not a copy")
  assert.deepEqual(conf.bundle.icon, ["app-icons/icon.ico"])
  assert.ok(fs.existsSync(path.join(srcTauri, "app-icons", "icon.ico")), "the app icon must exist")
  assert.ok(!fs.existsSync(path.join(srcTauri, "installer-assets", "codevalanche-setup.ico")), "no second Setup icon may come back")
  const preview = fs.readFileSync(path.join(repoRoot, "scripts", "build-codevalanche-installer-preview.mjs"), "utf8")
  assert.ok(!preview.includes("codevalanche-setup.ico"), "the preview build must not reference a second Setup icon")
  assert.ok(preview.includes(`path.join(SRC_TAURI, "app-icons", "icon.ico")`), "the preview build must carry the app icon")
})

test("the accent is used for interaction only, never for running text", () => {
  // Every SetCtlColors whose FOREGROUND is the accent, with the control it
  // paints. Only the checkbox tick and the button chips may be in this list:
  // "cyan labels next to Windows-blue checkboxes" is the owner's own wording.
  // On the light canvas the accent is #10373A. It may fill the primary chip, fill
  // a checked box, draw the focus ring and label the Change chip - all of them
  // things the user activates - and nothing else. CV_BOXED takes it as the
  // FOREGROUND of the control it draws, so the list is the set of controls, not
  // of running text.
  const accentText = [...uiSource.matchAll(/SetCtlColors (\S+) "\$\{CV_ACCENT\}"/gu)].map((m) => m[1])
  assert.deepEqual(accentText, ["${BOX}"], "the accent reached running text")
  const accentFace = [...uiSource.matchAll(/CV_(?:BOXED|CLICK_FACE)[^\n]*"\$\{CV_ACCENT\}"/gu)].length
  assert.ok(accentFace > 0, "the accent no longer reaches any interactive control")
})

test("the copyright strip and every separator rule stay hidden", () => {
  for (const id of [1028, 1256, 1035, 1036, 1045]) {
    assert.ok(
      uiSource.includes(`!insertmacro CV_KILL ${id}`),
      `control ${id} is drawn again - the button bar goes back to being a light strip`,
    )
  }
  // Section 9: "light title bar". The caption is DWM's and follows the SYSTEM
  // light/dark setting unless it is told otherwise, so a machine in dark mode
  // would put a dark caption over a light page - the same two-surfaces defect the
  // old build fixed in the other direction. The attribute is set to 0, i.e.
  // light, explicitly.
  assert.ok(
    /System::Call "\*\(i 0\) p \.r7"\s*\n\s*System::Call "dwmapi::DwmSetWindowAttribute\(p \$HWNDPARENT, i 20/u
      .test(uiSource),
    "the title bar is not pinned to the light caption",
  )
})

test("the one action button keeps NSIS's own control ids", () => {
  // Measured 2026-09-05: a static carrying id 1 receives the click and posts
  // WM_COMMAND(1, 0), and NSIS's shell ignores it - no page advances. The chip
  // ids must therefore stay out of 1/2/3.
  assert.match(uiSource, /^!define CV_EDGE_ID_BASE 1700$/mu)
  // Section 9 allows ONE button. Slots 1 and 2 sit at the SAME rectangle and
  // only one is ever shown, so the single chip reads Install, then Cancel
  // installation, then Close, while NSIS keeps driving the flow through its own
  // two ids.
  for (const slot of [1, 2]) {
    assert.ok(
      uiSource.includes(`!insertmacro CV_FAKE_BUTTON ${slot} `),
      `button slot ${slot} is not re-skinned`,
    )
  }
  const fake = uiSource.slice(uiSource.indexOf("!macro CV_FAKE_BUTTON"))
  assert.ok(
    fake.slice(0, fake.indexOf("!macroend")).includes("i $CvBtnX, i $CvBtnY, i $CvBtnW, i $CvBtnH"),
    "the two slots no longer share the action row's rectangle",
  )
  assert.ok(
    !/SetWindowLongW\(p \$0, i \$\{CV_GWL_ID\}/u.test(uiSource),
    "the pushbuttons must keep their ids: NSIS drives the page flow through them",
  )
})

// --- pass-1 verdict repairs, 2026-09-05 -------------------------------------
// MF3. The preview harness installed and then uninstalled under the SHIPPED
// product's name, and the template keys `$DESKTOP\${PRODUCTNAME}.lnk` on that
// name: the owner's real desktop shortcut was repointed and then deleted. The
// isolation the identity gives (uninstall GUID, install directory) does not
// cover shortcuts, so the product name has to carry it.

test("the preview harness never builds under the shipped product's name", async () => {
  const preview = await import("../../scripts/build-codevalanche-installer-preview.mjs")
  const shipped = preview.shippedProductName()
  assert.equal(shipped, "Codevalanche", "the shipped product name moved; the guard below is keyed on it")
  assert.notEqual(
    preview.PREVIEW_PRODUCT_NAME.toLowerCase(),
    shipped.toLowerCase(),
    "the preview's default product name collides with the shipped one",
  )
  assert.throws(
    () => preview.assertPreviewProductNameIsSafe(shipped, shipped),
    /refusing to build a preview named/u,
    "a preview named after the shipped product must be refused, not built",
  )
  assert.throws(
    () => preview.assertPreviewProductNameIsSafe("  codevalanche  ", shipped),
    /refusing to build a preview named/u,
    "Win32 file names are case-insensitive; so must the guard be",
  )
  assert.equal(preview.assertPreviewProductNameIsSafe("Codevalanche Preview", shipped), "Codevalanche Preview")
})

test("the shipped template still keys the desktop shortcut on the product name", () => {
  // The reason the guard above exists. If upstream ever namespaces the shortcut
  // differently this assertion is the place that says so.
  assert.ok(
    committedTemplate.includes('CreateShortcut "$DESKTOP\\${PRODUCTNAME}.lnk" "$INSTDIR\\${MAINBINARYNAME}.exe"'),
    "the desktop shortcut is no longer keyed on ${PRODUCTNAME}",
  )
  assert.ok(
    committedTemplate.includes('Delete "$DESKTOP\\${PRODUCTNAME}.lnk"'),
    "the uninstaller no longer deletes the desktop shortcut keyed on ${PRODUCTNAME}",
  )
})
