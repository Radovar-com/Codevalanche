; Codevalanche Desktop - update rollback, the restore half (lane D, 12 Oct 2026)
;
; Split out of installer-rollback.nsh (which includes this file and inserts
; CODEVALANCHE_DESKTOP_ROLLBACK_RESTORE_FUNCTIONS inside its own function
; macro): the journal-driven Rollback, RollbackFinish (relaunch, aside removal,
; the "restored" dialog, exit 3/4) and the /ROLLBACK recovery executor. The
; variables, journal format and invariants are documented in
; installer-rollback.nsh; the order rule is the one that matters here:
;   resources back, then restore registry metadata and the launcher
;   (d) DisplayVersion back, uninstaller and legacy launchers back
;   (e) Codevalanche.exe back LAST.
;
; Command lines that start processes live in installer-process-authority.nsh
; (covered by the build's 700-character nsExec gate); this file has none.

!ifndef CODEVALANCHE_DESKTOP_ROLLBACK_RESTORE_INCLUDED
!define CODEVALANCHE_DESKTOP_ROLLBACK_RESTORE_INCLUDED

!macro CODEVALANCHE_DESKTOP_ROLLBACK_RESTORE_FUNCTIONS
  ; ----- rollback ----------------------------------------------------------------

  ; in: $CvUpdItem; out: $CvUpdDst = a free name for it under .cvfail ("" if none)
  Function CodevalancheDesktopFailSlot
    Push $0
    CreateDirectory "$INSTDIR\.cvfail"
    StrCpy $CvUpdDst "$INSTDIR\.cvfail\$CvUpdItem"
    StrCpy $CvUpdProbe $CvUpdDst
    Call CodevalancheDesktopPathExists
    StrCmp $CvUpdProbeRc "0" fail_slot_done
    StrCpy $0 1
    fail_slot_next:
      StrCpy $CvUpdDst "$INSTDIR\.cvfail\$CvUpdItem.$0"
      StrCpy $CvUpdProbe $CvUpdDst
      Call CodevalancheDesktopPathExists
      StrCmp $CvUpdProbeRc "0" fail_slot_done
      IntOp $0 $0 + 1
      IntCmp $0 9 fail_slot_next fail_slot_next
      StrCpy $CvUpdDst ""
    fail_slot_done:
    Pop $0
  FunctionEnd

  ; in: $CvUpdItem; out: $CvUpdItemOk 0 when the current item could not be parked.
  Function CodevalancheDesktopParkCurrent
    Call CodevalancheDesktopFailSlot
    ${If} $CvUpdDst == ""
      StrCpy $CvUpdItemOk 0
      Return
    ${EndIf}
    StrCpy $CvUpdSrc "$INSTDIR\$CvUpdItem"
    Call CodevalancheDesktopRenameWithRetry
    ${If} $CvUpdRc != 0
      StrCpy $CvUpdItemOk 0
    ${EndIf}
  FunctionEnd

  ; Puts one item back, decided by the FILESYSTEM plus the journal, so it can
  ; resume after a crash at any point:
  ;   .cvprev\X exists          => $INSTDIR\X (if any) is new: park it, restore X
  ;   else, "writing" journaled  => an $INSTDIR\X never moved aside did not exist
  ;                                before this attempt: park it
  ;   else                       => keep $INSTDIR\X (it is the previous one)
  ; in: $CvUpdItem; out: $CvUpdItemOk 1/0
  Function CodevalancheDesktopRestoreItem
    Push $0
    StrCpy $CvUpdItemOk 1
    StrCpy $CvUpdProbe "$INSTDIR\.cvprev\$CvUpdItem"
    Call CodevalancheDesktopPathExists
    StrCpy $0 $CvUpdProbeRc
    StrCpy $CvUpdProbe "$INSTDIR\$CvUpdItem"
    Call CodevalancheDesktopPathExists
    ${If} $0 == 1
      ${If} $CvUpdProbeRc == 1
        Call CodevalancheDesktopParkCurrent
        StrCmp $CvUpdItemOk "1" 0 restore_item_done
      ${EndIf}
      StrCpy $CvUpdSrc "$INSTDIR\.cvprev\$CvUpdItem"
      StrCpy $CvUpdDst "$INSTDIR\$CvUpdItem"
      Call CodevalancheDesktopRenameWithRetry
      ${If} $CvUpdRc != 0
        StrCpy $CvUpdItemOk 0
      ${EndIf}
    ${ElseIf} $CvUpdProbeRc == 1
    ${AndIf} $CvJWriting == 1
      StrCpy $CvUpdHay $CvJMoving
      StrCpy $CvUpdNeedle "|$CvUpdItem|"
      Call CodevalancheDesktopContains
      ${If} $CvUpdFound == 0
        Call CodevalancheDesktopParkCurrent
      ${EndIf}
    ${EndIf}
    restore_item_done:
    ${If} $CvUpdItemOk != 1
      !insertmacro codevalancheDesktopTrace "rollback:item-failed:$CvUpdItem"
    ${EndIf}
    Pop $0
  FunctionEnd

  ; Idempotent: safe to run again after a crash at any step.
  Function CodevalancheDesktopRollback
    StrCmp $CvUpdOutcome "" 0 rollback_return
    Call CodevalancheDesktopReadJournal
    ${If} $CvUpdReason == ""
      StrCpy $CvUpdReason "interrupted:$CvJLast"
    ${EndIf}
    StrCpy $CvUpdFrom $CvJFrom
    StrCpy $CvUpdTo $CvJTo
    ${If} $CvUpdTo == ""
      StrCpy $CvUpdTo "${VERSION}"
    ${EndIf}
    StrCpy $CvUpdResidue ""
    StrCpy $CvUpdProvider "untouched"
    !insertmacro codevalancheDesktopTrace "rollback:begin:$CvUpdMode"
    !insertmacro codevalancheDesktopJournal "rb=begin"

    ; (b) resources
    StrCpy $CvUpdItem "resources"
    Call CodevalancheDesktopRestoreItem
    StrCmp $CvUpdItemOk "1" 0 rollback_incomplete
    !insertmacro codevalancheDesktopJournal "rb=resources"
    StrCpy $CvUpdProvider "absent"
    !insertmacro codevalancheDesktopJournal "rb=provider"

    ; (d) the version the uninstall entry reports, then the uninstaller and the
    ; historical launcher names.
    ${If} $CvUpdFrom != ""
      ClearErrors
      WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "$CvUpdFrom"
      ReadRegStr $CvUpdText SHCTX "${UNINSTKEY}" "DisplayVersion"
      ${If} ${Errors}
      ${OrIf} $CvUpdText S!= $CvUpdFrom
        StrCpy $CvUpdResidue "$CvUpdResidue+registry"
      ${EndIf}
    ${EndIf}
    !insertmacro codevalancheDesktopJournal "rb=registry"
    StrCpy $CvUpdItem "uninstall.exe"
    Call CodevalancheDesktopRestoreItem
    StrCmp $CvUpdItemOk "1" 0 rollback_incomplete
    StrCpy $CvUpdItem "Uninstall Codevalanche Desktop.exe"
    Call CodevalancheDesktopRestoreItem
    StrCmp $CvUpdItemOk "1" 0 rollback_incomplete
    StrCpy $CvUpdItem "Creator Desktop.exe"
    Call CodevalancheDesktopRestoreItem
    StrCmp $CvUpdItemOk "1" 0 rollback_incomplete
    StrCpy $CvUpdItem "Codevalanche Desktop.exe"
    Call CodevalancheDesktopRestoreItem
    StrCmp $CvUpdItemOk "1" 0 rollback_incomplete
    ; The licence notices at the install root (a previous build without them
    ; gets the new file parked, like any item that did not exist before).
    StrCpy $CvUpdItem "THIRD-PARTY-NOTICES.txt"
    Call CodevalancheDesktopRestoreItem
    StrCmp $CvUpdItemOk "1" 0 rollback_incomplete
    ; The agent process helper beside the executable (a previous build
    ; without it gets the new one parked, like the notices).
    StrCpy $CvUpdItem "codevalanche-agent-process-host.exe"
    Call CodevalancheDesktopRestoreItem
    StrCmp $CvUpdItemOk "1" 0 rollback_incomplete
    ; The Claude permission bridge beside it (same rule).
    StrCpy $CvUpdItem "codevalanche-claude-permission-bridge.exe"
    Call CodevalancheDesktopRestoreItem
    StrCmp $CvUpdItemOk "1" 0 rollback_incomplete

    !insertmacro codevalancheDesktopFaultKill "kill-rollback-before-exe"

    ; (e) the executable LAST.
    StrCpy $CvUpdItem "${CODEVALANCHE_DESKTOP_EXECUTABLE_FILENAME}"
    Call CodevalancheDesktopRestoreItem
    StrCmp $CvUpdItemOk "1" 0 rollback_incomplete
    !insertmacro codevalancheDesktopJournal "rb=exe"
    ; Rehearsal B2 (W6 item 3): the previous build's executable is back, the
    ; attempt is not closed yet; that build's own boot check must finish it.
    !insertmacro codevalancheDesktopFaultKill "kill-rollback-after-exe"

    ; (f) terminal.
    StrCpy $CvUpdOutcome 3
    !insertmacro codevalancheDesktopJournal "reason=$CvUpdReason"
    !insertmacro codevalancheDesktopJournal "provider=$CvUpdProvider"
    !insertmacro codevalancheDesktopJournal "residue=$CvUpdResidue"
    !insertmacro codevalancheDesktopJournal "rolled-back"
    !insertmacro codevalancheDesktopTrace "rollback:rolled-back:$CvUpdProvider$CvUpdResidue"
    ${If} $CvUpdMode != "resume"
      Delete "$INSTDIR\.creator-installing.lock"
    ${EndIf}
    DeleteRegValue HKCU "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_KEY}" "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_VALUE}"
    Return

    rollback_incomplete:
    StrCpy $CvUpdOutcome 4
    !insertmacro codevalancheDesktopJournal "reason=$CvUpdReason;restore:$CvUpdItem"
    !insertmacro codevalancheDesktopJournal "rb-incomplete"
    !insertmacro codevalancheDesktopTrace "rollback:incomplete:$CvUpdItem"
    ; Keep the sign-in retry: the executable may be missing now.
    WriteRegStr HKCU "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_KEY}" "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_VALUE}" '"$INSTDIR\.cvprev\setup.exe" /S /ROLLBACK /R /D=$INSTDIR'
    rollback_return:
  FunctionEnd

  ; Relaunch, best-effort aside removal, then say what happened. The journal
  ; stays: it is the record the restored app (or the next installer) reads.
  Function CodevalancheDesktopRollbackFinish
    Push $0
    Push $1
    StrCmp $CvUpdFinished "1" rollback_finish_exit
    StrCpy $CvUpdFinished 1
    ${If} $CvUpdMutex != ""
      System::Call 'Kernel32::CloseHandle(i $CvUpdMutex)'
      StrCpy $CvUpdMutex ""
    ${EndIf}
    ${If} $CvUpdRecoveryMutex != ""
      System::Call 'Kernel32::CloseHandle(i $CvUpdRecoveryMutex)'
      StrCpy $CvUpdRecoveryMutex ""
    ${EndIf}
    !insertmacro codevalancheDesktopQuiet $1
    StrCmp $CvUpdOutcome "3" 0 rollback_finish_incomplete
    StrCpy $0 0
    ${If} $CvUpdMode == "recovery"
      StrCpy $0 1
    ${ElseIf} ${Silent}
    ${OrIf} $PassiveMode = 1
      ClearErrors
      ${GetOptions} $CMDLINE "/R" $CvUpdText
      ${IfNot} ${Errors}
        StrCpy $0 1
      ${EndIf}
      ${If} $CodevalancheDesktopForceRunRequested == 1
        StrCpy $0 1
      ${EndIf}
    ${EndIf}
    ${If} $0 == 1
    ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ${If} $1 == 1
        !insertmacro codevalancheDesktopJournal "notice=relaunch-suppressed"
      ${Else}
        nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
      ${EndIf}
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\.cvprev\*.*"
    ${OrIf} ${FileExists} "$INSTDIR\.cvfail\*.*"
      !insertmacro codevalancheDesktopRemoveUpdateAside "${CODEVALANCHE_DESKTOP_UPDATE_ASIDE_BUDGET_MS}" $CvUpdRc $CvUpdReport
      !insertmacro codevalancheDesktopTrace "rollback:aside-rc=$CvUpdRc"
    ${EndIf}
    ${If} $CvUpdFrom != ""
    ${AndIfNot} ${FileExists} "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_NOTICE_SENTINEL}"
      ${If} $1 == 1
        !insertmacro codevalancheDesktopJournal "notice=dialog-suppressed"
      ${Else}
        ; No packaged runtime is re-authorized after a rollback: restoring the
        ; payload is the whole recovery, so the restored notice is the only one.
        MessageBox MB_OK|MB_ICONINFORMATION|MB_TOPMOST|MB_SETFOREGROUND "$(CV_MSG_EXTRA_14)"
      ${EndIf}
    ${EndIf}
    Goto rollback_finish_exit
    rollback_finish_incomplete:
    ${If} $1 == 1
      !insertmacro codevalancheDesktopJournal "notice=incomplete-dialog-suppressed"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION|MB_TOPMOST|MB_SETFOREGROUND "$(CV_MSG_EXTRA_16)"
    ${EndIf}
    rollback_finish_exit:
    ${If} $CvUpdOutcome == 3
      SetErrorLevel 3
    ${Else}
      SetErrorLevel 4
    ${EndIf}
    Pop $1
    Pop $0
  FunctionEnd

  ; ----- /ROLLBACK: the recovery executor ----------------------------------------

  ; Stops the exact installed app and its contained runtime WITHOUT the
  ; aborting macros: .onInit cannot Abort into .onInstFailed.
  Function CodevalancheDesktopRecoveryStopApp
    Push $0
    Push $1
    Push $9
    StrCpy $1 0
    recovery_stop_find:
      !insertmacro codevalancheDesktopResolveInstalledExecutableTarget $0
      System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_INSTALL_TARGET", "$0").r9'
      IntCmp $9 0 recovery_stop_sidecar
      !insertmacro codevalancheDesktopRunProcessAuthority "Find" $0
      StrCmp $0 "0" 0 recovery_stop_sidecar
      !insertmacro codevalancheDesktopRunProcessAuthority "Terminate" $0
      IntOp $1 $1 + 1
      IntCmp $1 5 recovery_stop_sidecar 0 recovery_stop_sidecar
      Sleep 1000
      Goto recovery_stop_find
    recovery_stop_sidecar:
    System::Call 'Kernel32::SetEnvironmentVariableW(w, w)i("CODEVALANCHE_DESKTOP_INSTALL_ROOT", "$INSTDIR").r9'
    IntCmp $9 0 recovery_stop_done
    !insertmacro codevalancheDesktopRunProcessAuthority "StopSidecar" $0
    !insertmacro codevalancheDesktopTrace "recovery:sidecar-rc=$0"
    recovery_stop_done:
    Pop $9
    Pop $1
    Pop $0
  FunctionEnd

  ; `setup.exe /S /ROLLBACK /R [/D=<install dir>]`. Never installs.
  Function CodevalancheDesktopRecoveryMain
    StrCpy $CvUpdMode "recovery"
    ; The executor normally lives at <install>\.cvprev\setup.exe: that location
    ; wins over /D, so a copy elsewhere can only act on an explicit /D.
    ${GetFileName} "$EXEDIR" $CvUpdText
    ${If} $CvUpdText == ".cvprev"
      ${GetParent} "$EXEDIR" $CvUpdText
      StrCpy $INSTDIR $CvUpdText
    ${ElseIf} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
      SetErrorLevel 5
      Quit
    ${EndIf}
    ; Cor-U (D's diagnostics): every way out before "recovery:begin" leaves a
    ; trace line, so a run that stopped early shows where. The install folder
    ; is known from here on.
    !insertmacro codevalancheDesktopTrace "recovery:enter"
    ${IfNot} ${FileExists} "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}"
      !insertmacro codevalancheDesktopTrace "recovery:exit=5:no-journal"
      SetErrorLevel 5
      Quit
    ${EndIf}
    !insertmacro codevalancheDesktopLoadFaults
    Call CodevalancheDesktopReadJournal
    ${If} $CvJState != "armed"
    ${AndIf} $CvJState != "rb-incomplete"
      !insertmacro codevalancheDesktopTrace "recovery:exit=0:state=$CvJState"
      DeleteRegValue HKCU "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_KEY}" "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_VALUE}"
      SetErrorLevel 0
      Quit
    ${EndIf}
    Call CodevalancheDesktopUpdateAlive
    !insertmacro codevalancheDesktopTrace "recovery:alive=$CvUpdFound"
    ${If} $CvUpdFound == 1
      !insertmacro codevalancheDesktopTrace "recovery:exit=6:update-alive"
      SetErrorLevel 6
      Quit
    ${EndIf}
    Call CodevalancheDesktopClaimRecovery
    !insertmacro codevalancheDesktopTrace "recovery:claim=$CvUpdFound"
    ${If} $CvUpdFound == 0
      !insertmacro codevalancheDesktopTrace "recovery:exit=6:claim-refused"
      SetErrorLevel 6
      Quit
    ${EndIf}
    InitPluginsDir
    !insertmacro codevalancheDesktopResolvePowerShell
    !insertmacro codevalancheDesktopStageProcessAuthority
    !insertmacro codevalancheDesktopTrace "recovery:begin:$CvJLast"
    Call CodevalancheDesktopRecoveryStopApp
    Call CodevalancheDesktopRollback
    Call CodevalancheDesktopRollbackFinish
    Quit
  FunctionEnd
!macroend

!endif ; CODEVALANCHE_DESKTOP_ROLLBACK_RESTORE_INCLUDED
