; Codevalanche Desktop - shared NSIS process authority (Agent C, 2026-08-30)
;
; These macros are the parts of desktop/electron/installer.nsh that are NOT
; electron-builder-specific: verified process identity, the exact-image stop,
; the contained-sidecar stop and the install gate. They are lifted here VERBATIM in behaviour so that the Tauri NSIS
; installer performs the same refusals the shipped Electron installer performs,
; instead of a Tauri-shaped approximation of them.
;
; WHY A SEPARATE FILE. desktop/electron/installer.nsh cannot be included from a
; Tauri build: its first statements redefine electron-builder's own
; ${APP_FILENAME} and it uses electron-builder's macro entry points
; (preInit / customCheckAppRunning / customInstall / customUnInstall), none of
; which exist in the Tauri NSIS template. This file carries only the parts that
; are about the PRODUCT, and is included by installer-hooks.nsh.
;
; INTEGRATOR NOTE (Agent 0): once Tauri is the only shell, installer.nsh can be
; reduced to its electron-builder entry points plus an !include of this file, so
; the verified-stop implementation exists once. That edit belongs to the cutover
; changeset, not here — this file does not modify installer.nsh.
;
; The verified-stop implementation is NOT inlined here. It lives in
; installer-process-authority.ps1 beside this file, because Tauri's bundled NSIS
; caps strings at 1024 characters and the Electron lane's inline form needs
; ~7,528. The measurement is recorded further down.

!ifndef CODEVALANCHE_DESKTOP_PROCESS_AUTHORITY_INCLUDED
!define CODEVALANCHE_DESKTOP_PROCESS_AUTHORITY_INCLUDED

!include LogicLib.nsh

; The packaged payload's deepest relative path, emitted by the build. Falls back
; to a permissive value so this file still compiles on its own; a real build
; always overwrites it with the measured number.
!if /FileExists "${__FILEDIR__}\payload-path-budget.generated.nsh"
  !include "${__FILEDIR__}\payload-path-budget.generated.nsh"
!endif
!ifndef CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH
  !define CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH 0
!endif
!ifndef CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH
  !define CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH 259
!endif

!ifndef CODEVALANCHE_DESKTOP_TAURI_DIR
  ; MUST be captured here, at include time. ${__FILEDIR__} inside a MACRO BODY
  ; expands where the macro is inserted - for a Tauri build that is the rendered
  ; installer.nsi under target/release/nsis/x64, not this directory. Using it
  ; directly in a File command produced "File: /oname=outfile one_file_only".
  !define CODEVALANCHE_DESKTOP_TAURI_DIR "${__FILEDIR__}"
!endif

; Installer PowerShell assets live under installer-assets/.
!ifndef CODEVALANCHE_DESKTOP_INSTALLER_ASSETS_DIR
  !define CODEVALANCHE_DESKTOP_INSTALLER_ASSETS_DIR "${__FILEDIR__}\installer-assets"
!endif

; The shipped Windows product's installed identity. Every value here was
; MEASURED on 2026-08-30 against the installed 0.1.36 build and its registry
; entry, not copied from a configuration file that may describe an intent
; rather than an installation. The template's P1/P2 patches use the same
; values; `scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs`
; carries them as CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY.
!define CODEVALANCHE_DESKTOP_PRODUCT_NAME "Codevalanche"
!define CODEVALANCHE_DESKTOP_EXECUTABLE_FILENAME "Codevalanche.exe"
!define CODEVALANCHE_DESKTOP_UNINSTALL_FILENAME "uninstall.exe"
; THE INSTALL IDENTITY IS THE TEMPLATE'S, NOT THIS FILE'S.
;
; These used to hardcode the production GUID here. That is a footgun with teeth:
; the registry-repair macro below hands these keys to a helper that WRITES the
; uninstall entry, so a REHEARSAL installer built with a scratch identity would
; still have repaired — and repointed — the owner's REAL Apps-&-Features entry
; at a scratch directory. Caught before any install ran, 2026-08-30.
;
; The uninstall key now comes from the template's own ${UNINSTKEY}, resolved
; where the macro is INSERTED (inside .onInit, after the template defines it),
; so it automatically follows whichever identity the template was generated
; with. The install key and the default directory come from defines the
; generator's P5 patch emits beside UNINSTKEY. The !ifndef fallbacks keep this
; file usable on its own and keep the production values as the default.
!ifndef CODEVALANCHE_DESKTOP_APP_GUID
  !define CODEVALANCHE_DESKTOP_APP_GUID "ea2317f8-f722-5812-9850-4dffeedd924d"
!endif
!ifndef CODEVALANCHE_DESKTOP_INSTALL_REGISTRY_KEY
  !define CODEVALANCHE_DESKTOP_INSTALL_REGISTRY_KEY "Software\${CODEVALANCHE_DESKTOP_APP_GUID}"
!endif
!ifndef CODEVALANCHE_DESKTOP_DEFAULT_INSTALL_PATH
  !define CODEVALANCHE_DESKTOP_DEFAULT_INSTALL_PATH "$LOCALAPPDATA\Programs\Codevalanche"
!endif

; The base64 P/Invoke payload that used to live here is GONE, and its absence is
; the point. Expanded into a `powershell.exe -Command "..."` line it produced a
; ~7,528-character command; Tauri bundles stock NSIS 3.11 with
; NSIS_MAX_STRLEN=1024 (electron-builder ships a custom 8192 build), so that
; line was silently TRUNCATED and every install aborted. Measured from
; `makensis /HDRINFO` on both toolchains, 2026-08-30.
;
; The logic now lives in installer-process-authority.ps1 and is invoked with a
; short `-File` command line. Paths still cross as process-scoped ENVIRONMENT,
; never interpolated into command text.

Var CodevalancheDesktopInstallGateHandle
Var CodevalancheDesktopPowerShellPath

; The registry-repair helper is extracted inside `.onInit`. Under solid LZMA
; compression that would otherwise force NSIS to decompress the entire data
; block before the first dialog appears. ReserveFile stores these three helpers
; at the FRONT of the data block, which is the documented fix.
ReserveFile "${CODEVALANCHE_DESKTOP_INSTALLER_ASSETS_DIR}\installer-registry-repair.ps1"

; The Tauri template does not define electron-builder's $PowerShellPath. Resolve
; it once, from $SYSDIR, so no PATH lookup can substitute another interpreter.
!macro codevalancheDesktopResolvePowerShell
  StrCpy $CodevalancheDesktopPowerShellPath "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
!macroend

; A breadcrumb per install step, appended to $INSTDIR\.codevalanche-install-trace.log.
;
; WHY: a silent install that aborts leaves NOTHING behind to explain itself.
; `DetailPrint` goes to a details window nobody sees under /S, and the
; MessageBox+Abort pairs auto-dismiss with /SD IDOK. The first rehearsal install
; of this installer exited 2 having written only the install-gate marker, and
; there was no way to tell which of six refusals had fired without guessing.
; This costs one file append per step and turns that into a single line.
;
; POSTINSTALL deletes the trace on success, so a completed install leaves none.
; A trace file left on disk therefore MEANS the install did not complete, and
; its last line is where it stopped.
!macro codevalancheDesktopTrace _STEP
  Push $R7
  ClearErrors
  FileOpen $R7 "$INSTDIR\.codevalanche-install-trace.log" a
  ${IfNot} ${Errors}
    FileSeek $R7 0 END
    FileWrite $R7 "${_STEP}$\r$\n"
    FileClose $R7
  ${EndIf}
  Pop $R7
!macroend

; Runs the shipped installation-metadata repair at the moment electron-builder's
; `preInit` ran it: inside `.onInit`, BEFORE the install directory is resolved.
; Invoked from the patched NSIS template (patch P4), which cannot reach the
; source tree itself — `${__FILEDIR__}` inside a RENDERED template points at
; tauri's build output directory, while inside this file (which tauri includes
; by absolute path) it points at the real source directory.
;
; NSIS has already applied any `/D=` argument to $INSTDIR by the time `.onInit`
; runs, so the requested path needs no parsing. electron-builder's installer.nsh
; parsed it by hand only because its own initMultiUser overwrote $INSTDIR first.
; The value is written to a FILE rather than interpolated into PowerShell, so a
; user-selected path can never become command text.
!macro CODEVALANCHE_DESKTOP_REGISTRY_REPAIR
  InitPluginsDir
  Push $R0
  Push $R1
  Push $R2
  StrCpy $R0 "$INSTDIR"
  ${If} $R0 == "${PLACEHOLDER_INSTALL_DIR}"
    StrCpy $R0 ""
  ${EndIf}
  ClearErrors
  FileOpen $R1 "$PLUGINSDIR\codevalanche-desktop-requested-install-path.txt" w
  IfErrors codevalanche_tauri_registry_repair_failed
  FileWrite $R1 "$R0"
  IfErrors codevalanche_tauri_registry_repair_close_failed
  FileClose $R1
  IfErrors codevalanche_tauri_registry_repair_failed

  StrCpy $R2 "$OUTDIR"
  SetOutPath "$PLUGINSDIR"
  File /oname=codevalanche-desktop-installer-registry-repair.ps1 "${CODEVALANCHE_DESKTOP_INSTALLER_ASSETS_DIR}\installer-registry-repair.ps1"
  SetOutPath "$R2"

  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\codevalanche-desktop-installer-registry-repair.ps1" -ProductName "${CODEVALANCHE_DESKTOP_PRODUCT_NAME}" -ExecutableFilename "${CODEVALANCHE_DESKTOP_EXECUTABLE_FILENAME}" -UninstallFilename "${CODEVALANCHE_DESKTOP_UNINSTALL_FILENAME}" -InstallRegistryKey "${CODEVALANCHE_DESKTOP_INSTALL_REGISTRY_KEY}" -UninstallRegistryKey "${UNINSTKEY}" -DefaultInstallPath "${CODEVALANCHE_DESKTOP_DEFAULT_INSTALL_PATH}" -RequestedInstallPathFile "$PLUGINSDIR\codevalanche-desktop-requested-install-path.txt"`
  Pop $R0
  ${If} $R0 != 0
    MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_1)" /SD IDOK
    Abort
  ${EndIf}
  Goto codevalanche_tauri_registry_repair_done

  codevalanche_tauri_registry_repair_close_failed:
    FileClose $R1
  codevalanche_tauri_registry_repair_failed:
    MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_2)" /SD IDOK
    Abort

  codevalanche_tauri_registry_repair_done:
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

; Extracts the process-authority helper once per installer run.
; REFUSES an install root that would push the deepest payload path past MAX_PATH,
; BEFORE any payload byte is written.
;
; NSIS does not warn or fail when a target path exceeds MAX_PATH - it silently
; skips the file. Measured 2026-08-30: a 262-character root produced an exit-0
; install missing 429 of 5,939 standalone files, and the app died on a missing
; Next internal module. The bound comes from the build (payload-path-budget.generated.nsh),
; so it tightens automatically if the payload grows a deeper path.
!macro codevalancheDesktopAssertInstallPathBudget
  Push $R9
  StrLen $R9 "$INSTDIR"
  ${If} $R9 > ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH}
    DetailPrint "codevalanche_install_path_too_long:$R9:${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH}"
    !insertmacro codevalancheDesktopTrace "preinstall:refused:install_path_too_long:$R9:${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH}"
    MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_3)" /SD IDOK
    Pop $R9
    SetErrorLevel 11
    Abort
  ${EndIf}
  Pop $R9
!macroend

!macro codevalancheDesktopStageProcessAuthority
  InitPluginsDir
  Push $R8
  StrCpy $R8 "$OUTDIR"
  SetOutPath "$PLUGINSDIR"
  File /oname=codevalanche-desktop-process-authority.ps1 "${CODEVALANCHE_DESKTOP_TAURI_DIR}\installer-process-authority.ps1"
  SetOutPath "$R8"
  Pop $R8
!macroend

; Runs one mode of the process authority. ${_RETURN} receives its exit code;
; nsExec pushes the string "error" when the process cannot be created, which is
; never 0 and therefore never mistaken for success.
!macro codevalancheDesktopRunProcessAuthority _MODE _RETURN
  nsExec::Exec `"$CodevalancheDesktopPowerShellPath" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\codevalanche-desktop-process-authority.ps1" -Mode ${_MODE}`
  Pop ${_RETURN}
!macroend

; Deletes exactly <root>\.cvprev and <root>\.cvfail (extended-length, contained).
; ${_BUDGET} is milliseconds, 0 = no budget. ${_RETURN} receives the exit code
; and ${_REPORT} the one-line JSON measurement.
!macro codevalancheDesktopRemoveUpdateAside _BUDGET _RETURN _REPORT
  Push $9
  StrCpy ${_REPORT} ""
  System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_INSTALL_ROOT", "$INSTDIR").r9'
  ${If} $9 != 0
    System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_ASIDE_BUDGET_MS", "${_BUDGET}").r9'
  ${EndIf}
  ${If} $9 == 0
    Pop $9
    StrCpy ${_RETURN} 15
  ${Else}
    nsExec::ExecToStack `"$CodevalancheDesktopPowerShellPath" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\codevalanche-desktop-process-authority.ps1" -Mode RemoveUpdateAside`
    Pop ${_RETURN}
    Pop ${_REPORT}
    Pop $9
  ${EndIf}
!macroend

!macro codevalancheDesktopRemoveStaleLegacyShortcuts
  ; Only the exact historical shortcut names are inspected. The PowerShell
  ; helper deletes one only when its target is dead AND is either contained by
  ; the recognized old default install root or equals the legacy executable in
  ; this install. All path values cross CreateProcess as data.
  InitPluginsDir
  Push $0
  Push $9
  Push $R8
  StrCpy $R8 "$OUTDIR"
  SetOutPath "$PLUGINSDIR"
  File /oname=codevalanche-desktop-legacy-shortcut-cleanup.ps1 "${CODEVALANCHE_DESKTOP_INSTALLER_ASSETS_DIR}\installer-legacy-shortcut-cleanup.ps1"
  SetOutPath "$R8"
  System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_DESKTOP", "$DESKTOP").r9'
  ${If} $9 == 0
    Goto codevalanche_tauri_shortcut_cleanup_skipped
  ${EndIf}
  System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_APPDATA", "$APPDATA").r9'
  ${If} $9 == 0
    Goto codevalanche_tauri_shortcut_cleanup_skipped
  ${EndIf}
  System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_LOCALAPPDATA", "$LOCALAPPDATA").r9'
  ${If} $9 == 0
    Goto codevalanche_tauri_shortcut_cleanup_skipped
  ${EndIf}
  System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_INSTALL_ROOT", "$INSTDIR").r9'
  ${If} $9 == 0
    Goto codevalanche_tauri_shortcut_cleanup_skipped
  ${EndIf}
  nsExec::ExecToLog `"$CodevalancheDesktopPowerShellPath" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\codevalanche-desktop-legacy-shortcut-cleanup.ps1"`
  Pop $0
  ${If} $0 != 0
    DetailPrint "$(CV_MSG_EXTRA_4)"
  ${EndIf}
  Goto codevalanche_tauri_shortcut_cleanup_done

  codevalanche_tauri_shortcut_cleanup_skipped:
    DetailPrint "$(CV_MSG_EXTRA_4)"

  codevalanche_tauri_shortcut_cleanup_done:
  Pop $R8
  Pop $9
  Pop $0
!macroend

!macro codevalancheDesktopAcquireInstallGate
  CreateDirectory "$INSTDIR"
  ClearErrors
  FileOpen $CodevalancheDesktopInstallGateHandle "$INSTDIR\.creator-installing.lock" w
  IfErrors codevalanche_tauri_install_gate_failed
  FileWrite $CodevalancheDesktopInstallGateHandle "codevalanche-desktop-install-active"
  IfErrors codevalanche_tauri_install_gate_failed
  ; THE HANDLE MUST NOT STAY OPEN. On the Electron lane an open handle in
  ; $INSTDIR made the marker undeletable, the previous uninstaller's cleanup
  ; check failed, and the upgrade reported "Failed to uninstall old application
  ; files ... : 2" AFTER the payload was already gone. Measured 2026-08-07 on a
  ; real machine over a complete install: it failed every time. The marker stays
  ; on disk (a launch during this window still refuses); the HANDLE is released.
  FileClose $CodevalancheDesktopInstallGateHandle
  StrCpy $CodevalancheDesktopInstallGateHandle ""
  Goto codevalanche_tauri_install_gate_ready
  codevalanche_tauri_install_gate_failed:
    MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_5)" /SD IDOK
    Abort
  codevalanche_tauri_install_gate_ready:
!macroend

!macro codevalancheDesktopResolveInstalledExecutableTarget _RETURN
  ; The install directory can still contain a launcher from an earlier product
  ; name. Prefer the current name and admit only the exact historical filenames.
  ; Prefer the suffix-free product name. Older Codevalanche Desktop and Creator
  ; launchers remain exact migration candidates, never arbitrary processes.
  StrCpy ${_RETURN} "$INSTDIR\Codevalanche.exe"
  IfFileExists "${_RETURN}" +5 0
  StrCpy ${_RETURN} "$INSTDIR\Codevalanche Desktop.exe"
  IfFileExists "${_RETURN}" +3 0
  IfFileExists "$INSTDIR\Creator Desktop.exe" 0 +2
  StrCpy ${_RETURN} "$INSTDIR\Creator Desktop.exe"
!macroend

!macro codevalancheDesktopFindExactInstalledProcess _RETURN
  ${If} "$INSTDIR" == ""
    StrCpy ${_RETURN} 1
  ${Else}
    ; Process-scoped environment values cross CreateProcess as data, so a
    ; legitimate apostrophe in the install path cannot become PowerShell text.
    !insertmacro codevalancheDesktopResolveInstalledExecutableTarget $0
    Push $9
    System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_INSTALL_TARGET", "$0").r9'
    ${If} $9 == 0
      Pop $9
      MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_6)" /SD IDOK
      Abort
    ${Else}
      !insertmacro codevalancheDesktopRunProcessAuthority "Find" ${_RETURN}
      Pop $9
    ${EndIf}
  ${EndIf}
!macroend

!macro codevalancheDesktopStopExactInstalledProcess _FORCE
  ; The NSIS System plug-in is extracted as System.dll and can leave $PLUGINSDIR
  ; as the inherited working directory. Set the child's CurrentDirectory to the
  ; ACL-protected Windows directory before Add-Type, or its compiler mistakes
  ; that native DLL for the .NET reference.
  !insertmacro codevalancheDesktopResolveInstalledExecutableTarget $0
  Push $9
  System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_INSTALL_TARGET", "$0").r9'
  ${If} $9 == 0
    Pop $9
    MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_6)" /SD IDOK
    Abort
  ${Else}
    ${If} ${_FORCE} == 1
      !insertmacro codevalancheDesktopRunProcessAuthority "Terminate" $0
    ${Else}
      !insertmacro codevalancheDesktopRunProcessAuthority "Close" $0
    ${EndIf}
    Pop $9
  ${EndIf}
!macroend

!macro codevalancheDesktopStopExactInstalledSidecar
  ; A packaged sidecar is a child of the exact native supervisor helper. Stop the
  ; helper first so closing its kill-on-close Job removes the full tree. The
  ; direct sidecar match remains for upgrades from older uncontained builds.
  ;
  ; TWO SERVER LAYOUTS ARE MATCHED, and that is the whole point of this macro
  ; existing separately from the Electron one: the FIRST Tauri installer runs
  ; against a machine where the previous build is ELECTRON, whose Next sidecar
  ; lives under `resources\app.asar.unpacked\.next\standalone\server.js`. A hook
  ; that only knew the Tauri layout (`resources\app\.next\standalone\server.js`)
  ; would leave the incumbent's Node process alive holding the payload open, and
  ; the replacement would fail on a file lock after the app was already stopped.
  Push $9
  System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_INSTALL_ROOT", "$INSTDIR").r9'
  ${If} $9 == 0
    Pop $9
    Goto codevalanche_tauri_runtime_cleanup_failed
  ${EndIf}
  Pop $9
  ; A process can exit after CIM enumeration but before its verified handle
  ; opens. Only an exact-PID recheck proving absence admits that race; any live
  ; PID blocks replacement.
  !insertmacro codevalancheDesktopRunProcessAuthority "StopSidecar" $0
  !insertmacro codevalancheDesktopTrace "preinstall:sidecar-rc=$0"
  ${If} $0 != 0
    Goto codevalanche_tauri_runtime_cleanup_failed
  ${EndIf}
!macroend

!endif ; CODEVALANCHE_DESKTOP_PROCESS_AUTHORITY_INCLUDED
