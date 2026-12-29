; Codevalanche Desktop - Tauri NSIS installer hooks (Agent C, 2026-08-30)
;
; Wired through `bundle.windows.nsis.installerHooks` in tauri.conf.json.
; Tauri's NSIS template exposes exactly four macro entry points:
;
;   NSIS_HOOK_PREINSTALL     - after $INSTDIR is chosen, before files are written
;   NSIS_HOOK_POSTINSTALL    - after files are written, before shortcuts/finish
;   NSIS_HOOK_PREUNINSTALL   - before the uninstaller deletes anything
;   NSIS_HOOK_POSTUNINSTALL  - after deletion
;
; electron-builder exposes four DIFFERENT ones (preInit, customCheckAppRunning,
; customInstall, customUnInstall) and one of them — preInit — runs BEFORE the
; install directory is selected. That difference is not cosmetic and it is the
; subject of docs/decisions/tauri-nsis-installer-compatibility.md. Everything
; that CAN be reproduced in a hook is reproduced here; the two things that
; cannot (install-directory continuity and the uninstall registry key identity)
; are named there with the template override that closes them.
;
; ORDER INSIDE PREINSTALL MATTERS (the stop order is the Electron installer's,
; for the same measured reasons; the update order is installer-rollback.nsh's):
;   0. path budget, free disk space, no other update running on this install -
;      all BEFORE the gate, so a refusal changes nothing
;   1. resolve PowerShell from $SYSDIR (never from PATH)
;   2. acquire the install gate marker (and RELEASE its handle immediately)
;   3. stop the exact installed application process, verified by image path AND
;      creation identity — never by image name
;   4. stop the contained sidecar tree (supervisor first, then any surviving
;      Node process an OLDER installed build still runs, on EITHER the Electron or the
;      Tauri standalone server path; this build ships no Node of its own)
;   5. finish a crashed previous update and clear a finished one's aside
;   6. ARM: journal, recovery executor and sign-in recovery
;   7. move the previous payload ASIDE, the executable first (never deleted
;      until the new payload is committed)
;
; A failure in 0-5 ABORTS with "nothing was changed". A failure after 6 ROLLS
; BACK to the previous version (installer-rollback.nsh) and says so: exit 3,
; or 4 when the rollback itself could not finish and will be retried.

!include LogicLib.nsh
!include FileFunc.nsh
!include "${__FILEDIR__}\installer-process-authority.nsh"
!include "${__FILEDIR__}\installer-rollback.nsh"
!include "${__FILEDIR__}\installer-webview2-bootstrapper.nsh"

!ifndef CODEVALANCHE_DESKTOP_TAURI_HOOKS_INCLUDED
!define CODEVALANCHE_DESKTOP_TAURI_HOOKS_INCLUDED

Var CodevalancheDesktopForceRunRequested

; electron-builder's `--force-run` is what "Install and restart" depends on:
; desktop/electron/staged-install.cjs freezes the silent invocation as
; ['/S', '--force-run'] and tests/codevalanche-desktop-staged-install.test.mts
; pins it. Tauri's NSIS template has no such flag (its relaunch switch is /R),
; and an unknown argument is silently ignored — so a stock Tauri installer would
; install correctly and then NEVER COME BACK, which reads to the user as the
; update having killed the app. Rather than change the frozen argv on the client
; side (which would break every already-installed 0.1.37-0.1.39 client), the
; installer learns the flag.
!macro codevalancheDesktopDetectForceRun
  Push $0
  Push $1
  Push $2
  Push $3
  StrCpy $CodevalancheDesktopForceRunRequested 0
  ${GetParameters} $0
  StrLen $1 $0
  StrCpy $2 0
  codevalanche_tauri_force_run_scan:
    ${If} $2 >= $1
      Goto codevalanche_tauri_force_run_done
    ${EndIf}
    StrCpy $3 $0 11 $2
    ${If} $3 == "--force-run"
      StrCpy $CodevalancheDesktopForceRunRequested 1
      Goto codevalanche_tauri_force_run_done
    ${EndIf}
    IntOp $2 $2 + 1
    Goto codevalanche_tauri_force_run_scan
  codevalanche_tauri_force_run_done:
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; CV-015 (security audit, 17 Oct 2026): the shell no longer starts the update
; through `cmd /c ping ... & "<installer>"`. It starts THIS installer directly,
; holding a lock on the installer file that the installer process inherits, and
; passes `/WAITPID=<its own pid>`. The eight seconds `ping` used to buy (let the
; shell finish its controlled exit before PREINSTALL looks for it) are this
; bounded wait instead. Only a plain positive decimal pid is honoured; anything
; else is ignored, and the exact-process stop below still runs either way.
!macro codevalancheDesktopWaitForLaunchingShell
  Push $0
  Push $1
  Push $2
  ClearErrors
  ${GetOptions} $CMDLINE "/WAITPID=" $0
  ${IfNot} ${Errors}
    IntOp $1 $0 + 0
    ${If} "$1" == "$0"
    ${AndIf} $1 > 0
      ; SYNCHRONIZE (0x00100000) is the only right asked for.
      System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r1) p.r2'
      ${If} $2 != 0
        DetailPrint "$(CV_MSG_1)"
        System::Call 'kernel32::WaitForSingleObject(p r2, i 15000) i.r1'
        System::Call 'kernel32::CloseHandle(p r2)'
        !insertmacro codevalancheDesktopTrace "preinstall:waited-for-shell-rc=$1"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !ifndef CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS_PRESENT
    !error "installer-rollback.nsh functions are missing: the template must insert CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS (generator patch P19)"
  !endif
  !insertmacro codevalancheDesktopAssertInstallPathBudget
  !insertmacro codevalancheDesktopLoadFaults
  !insertmacro codevalancheDesktopAssertDiskSpace
  !insertmacro codevalancheDesktopRefuseConcurrentUpdate
  !insertmacro codevalancheDesktopResolvePowerShell
  !insertmacro codevalancheDesktopStageProcessAuthority
  !insertmacro codevalancheDesktopDetectForceRun
  !insertmacro codevalancheDesktopWaitForLaunchingShell
  !insertmacro codevalancheDesktopAcquireInstallGate
  !insertmacro codevalancheDesktopTrace "preinstall:gate-acquired"

  Push $0
  Push $1
  Push $R1

  !insertmacro codevalancheDesktopFindExactInstalledProcess $1
  !insertmacro codevalancheDesktopTrace "preinstall:find-rc=$1"
  ${If} $1 == 0
    IfSilent codevalanche_tauri_silent_stop codevalanche_tauri_interactive_stop

    codevalanche_tauri_silent_stop:
      DetailPrint "$(CV_MSG_2)"
      StrCpy $R1 0
    codevalanche_tauri_silent_loop:
      IntOp $R1 $R1 + 1
      !insertmacro codevalancheDesktopStopExactInstalledProcess 1
      Sleep 1000
      !insertmacro codevalancheDesktopFindExactInstalledProcess $1
      ${If} $1 != 0
        Goto codevalanche_tauri_not_running
      ${EndIf}
      ${If} $R1 > 4
        ; Five verified terminate attempts and the exact installed image is
        ; still running. Replacing the payload underneath it is how an install
        ; ends up half-applied, so this refuses instead.
        MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_3)" /SD IDOK
        Abort
      ${EndIf}
      Goto codevalanche_tauri_silent_loop

    codevalanche_tauri_interactive_stop:
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(CV_MSG_4)" /SD IDOK IDOK codevalanche_tauri_do_stop
      Quit
    codevalanche_tauri_do_stop:
      DetailPrint "$(CV_MSG_2)"
      !insertmacro codevalancheDesktopStopExactInstalledProcess 0
      Sleep 300
      StrCpy $R1 0
    codevalanche_tauri_interactive_loop:
      IntOp $R1 $R1 + 1
      !insertmacro codevalancheDesktopFindExactInstalledProcess $1
      ${If} $1 == 0
        Sleep 1000
        !insertmacro codevalancheDesktopStopExactInstalledProcess 1
        !insertmacro codevalancheDesktopFindExactInstalledProcess $1
        ${If} $1 == 0
          DetailPrint "$(CV_MSG_5)"
          Sleep 2000
        ${Else}
          Goto codevalanche_tauri_not_running
        ${EndIf}
      ${Else}
        Goto codevalanche_tauri_not_running
      ${EndIf}
      ${If} $R1 > 1
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(CV_MSG_6)" /SD IDCANCEL IDRETRY codevalanche_tauri_interactive_loop
        Quit
      ${Else}
        Goto codevalanche_tauri_interactive_loop
      ${EndIf}
  ${EndIf}

  codevalanche_tauri_not_running:
  !insertmacro codevalancheDesktopTrace "preinstall:app-not-running"
  DetailPrint "$(CV_MSG_7)"
  !insertmacro codevalancheDesktopStopExactInstalledSidecar
  !insertmacro codevalancheDesktopTrace "preinstall:sidecar-stopped"
  Goto codevalanche_tauri_runtime_stopped

  ; Reached only from codevalancheDesktopStopExactInstalledSidecar, BEFORE the
  ; arm point: nothing has been moved yet.
  codevalanche_tauri_runtime_cleanup_failed:
    MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_8)" /SD IDOK
    Abort

  codevalanche_tauri_runtime_stopped:

  ; A crashed earlier attempt is rolled back first (its journal is not
  ; terminal and its installer is gone); a finished one's aside is removed.
  !insertmacro codevalancheDesktopRecoverPreviousUpdate

  ; ARM. From here on every failure rolls back to the installed version.
  !insertmacro codevalancheDesktopArmUpdate

  ; Preserve the historical journal phase and rehearsal failure boundary.
  !insertmacro codevalancheDesktopJournal "revoked"
  !insertmacro codevalancheDesktopFaultAbort "after-revoke"

  ; The previous payload moves ASIDE into .cvprev, the executable FIRST: a
  ; build that predates the gate cannot restart while its payload is moving,
  ; and the new payload is written into a fresh tree (no stale file, no
  ; inherited hard link). Nothing is deleted until the update is committed.
  DetailPrint "$(CV_MSG_9)"
  !insertmacro codevalancheDesktopMoveUpdateAside

  !insertmacro codevalancheDesktopTrace "preinstall:done"
  Pop $R1
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0

  ; Re-assert the marker for the rest of the install: the new files have just
  ; been written, so this is the last window in which a launch must still be
  ; refused. Written and CLOSED immediately, never held open.
  ClearErrors
  FileOpen $CodevalancheDesktopInstallGateHandle "$INSTDIR\.creator-installing.lock" w
  ${IfNot} ${Errors}
    FileWrite $CodevalancheDesktopInstallGateHandle "codevalanche-desktop-install-active"
    FileClose $CodevalancheDesktopInstallGateHandle
    StrCpy $CodevalancheDesktopInstallGateHandle ""
  ${EndIf}

  !insertmacro codevalancheDesktopTrace "postinstall:begin"
  ; The existing rehearsal seam tests rollback after payload write and before commit.
  StrCpy $0 0
  !insertmacro codevalancheDesktopFaultFlag "postinstall-verify" $0
  ${If} $0 != 0
    DetailPrint "$(CV_MSG_11)"
    !insertmacro codevalancheDesktopAbortArmed "postinstall-verify"
  ${EndIf}
  !insertmacro codevalancheDesktopRemoveStaleLegacyShortcuts
  ; The new version is verified: the journal says "committed" (a crash after
  ; this keeps the new version), the sign-in recovery is withdrawn and the
  ; installer-alive mutex is released. The aside is removed after the relaunch.
  !insertmacro codevalancheDesktopCommitUpdate
  ; First-run language metadata only. Existing settings always take precedence.
  Push $1
  FileOpen $1 "$INSTDIR\resources\installer-language.txt" w
  IfErrors +3
    FileWrite $1 "$LANGUAGE"
    FileClose $1
  ClearErrors
  Pop $1
  Delete "$INSTDIR\.creator-installing.lock"
  ; The install completed: remove the breadcrumbs. A trace file left on disk
  ; therefore always means the install did NOT finish, and its last line says
  ; where it stopped.
  Delete "$INSTDIR\.codevalanche-install-trace.log"

  ; The relaunch the shipped client's frozen argv asks for. Only in silent mode:
  ; an interactive install already has Tauri's own finish-page checkbox, and
  ; running two instances would race the single-instance lock.
  ;
  ; LIMITATION, STATED: `Exec` inherits this process's token. In the currentUser
  ; install mode this installer uses that is the user's own token and the
  ; relaunch is correct. If the install mode is ever changed to perMachine, this
  ; must become a run-as-user shim (electron-builder used StdUtils::ExecShellAsUser
  ; for exactly this reason) or the app will come back elevated.
  ${If} $CodevalancheDesktopForceRunRequested == 1
    IfSilent 0 codevalanche_tauri_no_force_run
      DetailPrint "$(CV_MSG_12)"
      Exec '"$INSTDIR\Codevalanche.exe"'
    codevalanche_tauri_no_force_run:
  ${EndIf}

  Pop $0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro codevalancheDesktopResolvePowerShell
  !insertmacro codevalancheDesktopStageProcessAuthority
  Push $0
  Delete "$INSTDIR\resources\installer-language.txt"
  ; Remove only the previous update's owned aside and recovery metadata.
  ${If} ${FileExists} "$INSTDIR\.cvprev\*.*"
  ${OrIf} ${FileExists} "$INSTDIR\.cvfail\*.*"
    Push $1
    !insertmacro codevalancheDesktopRemoveUpdateAside "0" $0 $1
    Pop $1
  ${EndIf}
  Delete "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}"
  DeleteRegValue HKCU "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_KEY}" "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_VALUE}"
  Pop $0
!macroend

; The browser manifest lives outside the installation directory. Match both
; the installed executable and the exact fixed manifest before removing it.
; A second installation and an update keep their entries.
!macro codevalancheRemoveBrowserHost VENDOR HOST
  Push $0
  Push $1
  ReadRegStr $0 HKCU "Software\${VENDOR}\NativeMessagingHosts\${HOST}" "CodevalancheOwner"
  ReadRegStr $1 HKCU "Software\${VENDOR}\NativeMessagingHosts\${HOST}" ""
  ${If} $0 == "$INSTDIR\${MAINBINARYNAME}.exe"
  ${AndIf} $1 == "$LOCALAPPDATA\Codevalanche\NativeMessagingHosts\${HOST}.json"
    DeleteRegValue HKCU "Software\${VENDOR}\NativeMessagingHosts\${HOST}" ""
    DeleteRegValue HKCU "Software\${VENDOR}\NativeMessagingHosts\${HOST}" "CodevalancheOwner"
    DeleteRegKey /ifempty HKCU "Software\${VENDOR}\NativeMessagingHosts\${HOST}"
    Delete "$LOCALAPPDATA\Codevalanche\NativeMessagingHosts\${HOST}.json"
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode != 1
    !insertmacro codevalancheRemoveBrowserHost "Google\Chrome" "com.codevalanche.browser"
    !insertmacro codevalancheRemoveBrowserHost "Google\Chrome" "com.codevalanche.browser.brave"
    !insertmacro codevalancheRemoveBrowserHost "Microsoft\Edge" "com.codevalanche.browser.edge"
  ${EndIf}
  ; User data is NOT removed. deleteAppDataOnUninstall is false in the shipped
  ; electron-builder configuration and the same promise holds here: an uninstall
  ; must never take %APPDATA%\creator-desktop with it.
  Delete "$INSTDIR\.creator-installing.lock"
  ; W6-TRAY (item 23): the app registers codevalanche:// for this user when it
  ; starts (HKCU, no elevation). It goes with the uninstall ONLY while it still
  ; opens THIS install's executable, so another install keeps its own links.
  Push $0
  ReadRegStr $0 HKCU "Software\Classes\codevalanche\shell\open\command" ""
  StrCmp $0 '"$INSTDIR\Codevalanche.exe" "%1"' 0 +2
    DeleteRegKey HKCU "Software\Classes\codevalanche"
  ; A rehearsal build registers codevalanche-rehearsal:// (install_identity.rs).
  ReadRegStr $0 HKCU "Software\Classes\codevalanche-rehearsal\shell\open\command" ""
  StrCmp $0 '"$INSTDIR\Codevalanche.exe" "%1"' 0 +2
    DeleteRegKey HKCU "Software\Classes\codevalanche-rehearsal"
  Pop $0
!macroend

!endif ; CODEVALANCHE_DESKTOP_TAURI_HOOKS_INCLUDED
