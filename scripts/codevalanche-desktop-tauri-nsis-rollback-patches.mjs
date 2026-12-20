// Update-rollback patches P18..P21 for the generated Tauri NSIS template.
//
// Owner decision 2026-10-11: a failed or interrupted update restores the
// previous version automatically and says so. The behaviour lives in
// desktop/src-tauri/installer-rollback.nsh (included by the hooks); these
// patches only give it the template entry points the four Tauri hooks lack.
// Every insertion is guarded with `!ifmacrodef`, so a template rendered without
// the hooks (the installer preview's --pristine path) keeps upstream behaviour.
//
// Applied by scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs
// after P17, with its exactly-once anchor rule.

/**
 * @param {string} text the template after P1..P17
 * @param {(text: string, id: string, description: string, anchor: string, replacement: string)
 *   => { text: string, id: string, description: string }} applyPatch
 * @param {Array<{ id: string, description: string }>} applied
 * @returns {string}
 */
export function applyCodevalancheDesktopRollbackPatches(text, applyPatch, applied) {
  const apply = (id, description, anchor, replacement) => {
    const patch = applyPatch(text, id, description, anchor, replacement)
    text = patch.text
    applied.push({ id: patch.id, description: patch.description })
  }

  // P18 -----------------------------------------------------------------------
  // NSIS defaults to AllowSkipFiles ON: a File that cannot be written is
  // SKIPPED in a silent install, which then exits 0 with a missing file. With
  // it off, the failure aborts and the rollback restores the previous version.
  apply(
    "P18",
    "AllowSkipFiles off: a file that cannot be written fails the install",
    "Unicode true\nManifestDPIAware true",
    [
      "Unicode true",
      "; --- Codevalanche P18 ------------------------------------------------------",
      "; Upstream leaves AllowSkipFiles ON, so a File that cannot be written is",
      "; skipped silently and a /S install exits 0 with the file missing. Off: the",
      "; install aborts, and installer-rollback.nsh restores the previous version.",
      "AllowSkipFiles off",
      "; ---------------------------------------------------------------------------",
      "ManifestDPIAware true",
    ].join("\n"),
  )

  // P19 -----------------------------------------------------------------------
  // The rollback functions (and .onInstFailed) need ${VERSION}, ${UNINSTKEY}
  // and ${MAINBINARYNAME}, which the template defines AFTER the hooks include,
  // so the hooks file cannot define them itself: the template inserts them
  // here, before the install section that calls them.
  apply(
    "P19",
    "update rollback functions and .onInstFailed, before the install section",
    "\nSection Install\n",
    [
      "",
      "; --- Codevalanche P19 ------------------------------------------------------",
      "; installer-rollback.nsh: the journal-driven rollback, .onInstFailed (exit 3",
      "; rolled back / 4 incomplete) and the /ROLLBACK recovery executor. Inserted",
      "; here because they read defines the template makes after the hooks include.",
      "!ifmacrodef CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS",
      "  !insertmacro CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS",
      "!endif",
      "; ---------------------------------------------------------------------------",
      "",
      "Section Install",
      "",
    ].join("\n"),
  )
  apply(
    "P19b",
    "remove the kept previous version only after the relaunch",
    [
      '      nsis_tauri_utils::RunAsUser "$INSTDIR\\${MAINBINARYNAME}.exe" "$R0"',
      "    ${EndIf}",
      "  ${EndIf}",
      "FunctionEnd",
    ].join("\n"),
    [
      '      nsis_tauri_utils::RunAsUser "$INSTDIR\\${MAINBINARYNAME}.exe" "$R0"',
      "    ${EndIf}",
      "  ${EndIf}",
      "  ; --- Codevalanche P19 ----------------------------------------------------",
      "  ; The update is committed and the app is already relaunched: remove the",
      "  ; previous version kept aside (bounded; the next update finishes a remainder).",
      "  !ifmacrodef CODEVALANCHE_DESKTOP_ON_INSTALL_SUCCESS",
      "    !insertmacro CODEVALANCHE_DESKTOP_ON_INSTALL_SUCCESS",
      "  !endif",
      "  ; -------------------------------------------------------------------------",
      "FunctionEnd",
    ].join("\n"),
  )

  // P20 -----------------------------------------------------------------------
  // `setup.exe /S /ROLLBACK /R [/D=dir]` restores an interrupted update and
  // never installs. It runs before P4's registry repair and before $INSTDIR is
  // defaulted, so it touches nothing a normal install would.
  apply(
    "P20",
    "/ROLLBACK recovery mode in .onInit, before the registry repair",
    "  !insertmacro SetContext\n\n  ; --- Codevalanche P4 -----------------------------------------------------",
    [
      "  !insertmacro SetContext",
      "",
      "  ; --- Codevalanche P20 ----------------------------------------------------",
      "  ; /ROLLBACK: the recovery executor of an interrupted update (the app's boot",
      "  ; check, the sign-in RunOnce, or a person). Restores and quits; never installs.",
      "  !ifmacrodef CODEVALANCHE_DESKTOP_ROLLBACK_MODE",
      "    !insertmacro CODEVALANCHE_DESKTOP_ROLLBACK_MODE",
      "  !endif",
      "  ; -------------------------------------------------------------------------",
      "",
      "  ; --- Codevalanche P4 -----------------------------------------------------",
    ].join("\n"),
  )

  // P21 -----------------------------------------------------------------------
  // Upstream's CheckIfAppIsRunning (Tauri 2.12: Restart Manager on
  // $INSTDIR\Codevalanche.exe, earlier releases killed every process of the
  // user with that image name) asks to close or force-closes the app and can
  // Abort after the update armed. The hooks already stopped the exact
  // installed process by path and creation identity, so with hooks it is not
  // run. Without hooks upstream behaviour stays.
  apply(
    "P21",
    "no image-wide kill in the install section; mid-payload rehearsal fault point",
    [
      '  !insertmacro CheckIfAppIsRunning "$INSTDIR\\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"',
      "",
      "  ; Copy main executable",
      '  File "${MAINBINARYSRCPATH}"',
      "",
    ].join("\n"),
    [
      "  ; --- Codevalanche P21 ----------------------------------------------------",
      "  ; Upstream's CheckIfAppIsRunning force-closes the installed app and can",
      "  ; Abort after the update armed. The hooks stopped the exact installed",
      "  ; process (path + creation identity) already.",
      "  !ifmacrondef NSIS_HOOK_PREINSTALL",
      '    !insertmacro CheckIfAppIsRunning "$INSTDIR\\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"',
      "  !endif",
      "  ; -------------------------------------------------------------------------",
      "",
      "  ; Copy main executable",
      '  File "${MAINBINARYSRCPATH}"',
      "  ; --- Codevalanche P21 (rehearsal builds only) ----------------------------",
      "  !ifmacrodef CODEVALANCHE_DESKTOP_AFTER_MAIN_BINARY",
      "    !insertmacro CODEVALANCHE_DESKTOP_AFTER_MAIN_BINARY",
      "  !endif",
      "  ; -------------------------------------------------------------------------",
      "",
    ].join("\n"),
  )

  // P22 -----------------------------------------------------------------------
  // Owner decision 2026-10-12: no "Uninstall before installing". Upstream's
  // reinstall page offers it - checked by default on an upgrade, and the ONLY
  // choice on a downgrade - and its uninstaller deletes the installed version
  // before the install section runs, so the rollback would have nothing to put
  // back. With the rollback present the page is skipped for every install
  // NSIS owns: the install section moves the previous version aside and
  // restores it on failure. A downgrade (allowDowngrades is off) is refused
  // with nothing changed. A WiX (MSI) migration keeps upstream's page: that
  // uninstaller is foreign and nothing of it is moved aside. Silent installs
  // never run page callbacks, so `/S` is unchanged.
  apply(
    "P22",
    "no uninstall-first: an existing install skips the reinstall page",
    "  ; Skip showing the page if passive\n",
    [
      "  ; --- Codevalanche P22 ----------------------------------------------------",
      "  ; Owner, 12 Oct 2026: no \"Uninstall before installing\". An install NSIS",
      "  ; owns is updated in place, where the rollback keeps the previous version",
      "  ; aside; this page (whose first choice uninstalled it) is skipped. A",
      "  ; downgrade is refused with nothing changed. WiX migration stays upstream.",
      "  !ifmacrodef CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS",
      "    ${If} $WixMode <> 1",
      '      !if "${ALLOWDOWNGRADES}" == "false"',
      "        ${If} $R0 = -1",
      '          ReadRegStr $R5 SHCTX "${UNINSTKEY}" "DisplayVersion"',
      '          MessageBox MB_OK|MB_ICONINFORMATION "$(CV_MSG_DOWNGRADE)"',
      "          SetErrorLevel 2",
      "          Quit",
      "        ${EndIf}",
      "      !endif",
      "      Abort",
      "    ${EndIf}",
      "  !endif",
      "  ; -------------------------------------------------------------------------",
      "",
      "  ; Skip showing the page if passive",
      "",
    ].join("\n"),
  )
  apply(
    "P22b",
    "the uninstall-first label is unreachable for an install NSIS owns",
    "  reinst_uninstall:\n    HideWindow\n",
    [
      "  reinst_uninstall:",
      "    ; --- Codevalanche P22 --------------------------------------------------",
      "    ; Unreachable for an NSIS install since the page is skipped (above); a",
      "    ; guard all the same, so no path can uninstall what the rollback keeps.",
      "    !ifmacrodef CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS",
      "      ${If} $WixMode <> 1",
      "        Goto reinst_done",
      "      ${EndIf}",
      "    !endif",
      "    ; -----------------------------------------------------------------------",
      "    HideWindow",
      "",
    ].join("\n"),
  )

  return text
}
