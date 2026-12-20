; Codevalanche Desktop - update rollback (lane D, 12 Oct 2026)
;
; Owner decision 11 Oct 2026: a failed or interrupted update restores the
; previous version automatically and says so. Before this file there was no
; rollback: PREINSTALL replaced the launcher and removed the payload, so an
; abort after that point left a broken install.
;
; HOW. The previous payload is never deleted during an update. It is MOVED
; aside into $INSTDIR\.cvprev (same volume => a rename, metadata only), the new
; payload is written fresh, and only after POSTINSTALL completes is the
; attempt "committed". Every failure after the arm point runs
; one idempotent, journal-driven Rollback:
;   resources back, then restore registry metadata and the launcher
;   (d) DisplayVersion back, uninstaller and legacy launchers back
;   (e) Codevalanche.exe back LAST.
; Invariant: an executable in $INSTDIR is either the NEW one (whose boot check,
; install_rollback_recovery.rs, finishes an interrupted rollback) or the OLD
; one after everything else is back. Old builds have no boot check; this order
; is what makes starting them safe. Rollback, its finish and the /ROLLBACK
; executor live in installer-rollback-restore.nsh (included below).
;
; Crash recovery uses the same Rollback, from the same executor - a COPY of
; this installer at $INSTDIR\.cvprev\setup.exe, run with /S /ROLLBACK /R. Not a
; hard link: a link shares the running installer's image, which Windows does
; not let anyone delete, so the aside could never be removed after a success.
;   - by the NEW executable at boot (journal not terminal, installer not alive);
;   - by HKCU RunOnce at the next sign-in (no executable at all);
;   - by the next installer run, before it arms (RecoverPrevious).
;
; THE JOURNAL ($INSTDIR\.codevalanche-update.journal) is append-only, one entry
; per line, each line flushed: `key=value` details are written BEFORE the bare
; event they belong to, so a journal without "armed" never moved anything.
;   from= to= mutex= armed | revoked | moving= moved= | writing | committed
;   reason= failed | rb=<step> | reason= provider= residue= rolled-back
;   reason= rb-incomplete | notice=<suppressed dialog, rehearsal builds>
; No path is journaled (FileWrite is ANSI; install paths need not be).
;
; INSTALLER ALIVE = the named mutex recorded in the journal (unique per run,
; freed by the OS on exit or crash) or the matching recovery mutex is open.
; The Rust boot check reads the same rule.
;
; FAULT SEAM. Every fault point, the fault environment variable and the
; rehearsal quiet marker exist only under !ifdef
; CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS, which the template generator emits for
; the REHEARSAL identity only. A production template cannot compile them in.
;
; Exit codes: 3 rolled back, 4 rollback incomplete (RunOnce kept), 2 refused
; before anything changed, 5 /ROLLBACK with nothing to recover, 6 another
; update or recovery is running on this install.
;
; Command lines that start processes live in installer-process-authority.nsh
; (covered by the build's 700-character nsExec gate); this file has none.

!ifndef CODEVALANCHE_DESKTOP_ROLLBACK_INCLUDED
!define CODEVALANCHE_DESKTOP_ROLLBACK_INCLUDED

!include LogicLib.nsh
!include FileFunc.nsh
!include "${__FILEDIR__}\installer-rollback-restore.nsh"

!define CODEVALANCHE_DESKTOP_UPDATE_JOURNAL ".codevalanche-update.journal"
!define CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_KEY "Software\Microsoft\Windows\CurrentVersion\RunOnce"
; "!" makes Windows delete the value only after the command succeeded to start;
; the identity suffix keeps a rehearsal install from touching the real one.
!define CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_VALUE "!CodevalancheUpdateRecovery.${CODEVALANCHE_DESKTOP_APP_GUID}"
; 29 characters; the Rust boot check derives the recovery name the same way.
!define CODEVALANCHE_DESKTOP_UPDATE_MUTEX_PREFIX "Local\Codevalanche.Installer."
!define CODEVALANCHE_DESKTOP_UPDATE_RECOVERY_PREFIX "Local\Codevalanche.Recovery."
!define CODEVALANCHE_DESKTOP_UPDATE_DISK_MARGIN_MIB 512
!ifndef CODEVALANCHE_DESKTOP_UPDATE_ASIDE_BUDGET_MS
  ; After a success the app is already relaunched; past this budget the aside
  ; is left for the next installer run instead of delaying this one's exit.
  !define CODEVALANCHE_DESKTOP_UPDATE_ASIDE_BUDGET_MS 8000
!endif
; A restored build that ships this file shows the rollback notice itself; for
; one without it (every build before the in-app notice) the installer says it.
!define CODEVALANCHE_DESKTOP_UPDATE_NOTICE_SENTINEL "resources\build-info\capabilities\update-rollback-notice"

Var CvUpdArmed
Var CvUpdMutex
Var CvUpdMutexName
Var CvUpdRecoveryMutex
Var CvUpdMode
Var CvUpdOutcome
Var CvUpdFinished
Var CvUpdReason
Var CvUpdProvider
Var CvUpdResidue
Var CvUpdFrom
Var CvUpdTo
Var CvUpdLine
Var CvUpdOk
Var CvUpdItem
Var CvUpdItemOk
Var CvUpdSrc
Var CvUpdDst
Var CvUpdRc
Var CvUpdReport
Var CvUpdProbe
Var CvUpdProbeRc
Var CvUpdHay
Var CvUpdNeedle
Var CvUpdFound
Var CvUpdText
Var CvJState
Var CvJFrom
Var CvJTo
Var CvJMutex
Var CvJWriting
Var CvJRevoked
Var CvJMoving
Var CvJLast
Var CvJBootFailed

; ---------------------------------------------------------------------------
; Rehearsal-only fault seam (CODEVALANCHE_DESKTOP_INSTALLER_FAULT, a comma list)
; ---------------------------------------------------------------------------
!ifdef CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS
  Var CvUpdFaults

  !macro codevalancheDesktopLoadFaults
    ReadEnvStr $CvUpdFaults CODEVALANCHE_DESKTOP_INSTALLER_FAULT
  !macroend

  !macro codevalancheDesktopFaultFlag _NAME _VAR
    StrCpy $CvUpdNeedle "${_NAME}"
    Call CodevalancheDesktopFaultActive
    ${If} $CvUpdFound == 1
      !insertmacro codevalancheDesktopTrace "fault:${_NAME}"
      StrCpy ${_VAR} 1
    ${EndIf}
  !macroend

  !macro codevalancheDesktopFaultAbort _NAME
    StrCpy $CvUpdNeedle "${_NAME}"
    Call CodevalancheDesktopFaultActive
    ${If} $CvUpdFound == 1
      !insertmacro codevalancheDesktopAbortArmed "fault:${_NAME}"
    ${EndIf}
  !macroend

  ; Simulates a crash (power loss, kill): the process ends here, nothing runs after.
  !macro codevalancheDesktopFaultKill _NAME
    StrCpy $CvUpdNeedle "${_NAME}"
    Call CodevalancheDesktopFaultActive
    ${If} $CvUpdFound == 1
      !insertmacro codevalancheDesktopTrace "fault:${_NAME}"
      System::Call 'Kernel32::TerminateProcess(i -1, i 9)'
    ${EndIf}
  !macroend

  ; A rehearsal plants $INSTDIR\.codevalanche-rehearsal-quiet so a relaunch or
  ; a dialog becomes a journal line instead of a window that blocks the run.
  !macro codevalancheDesktopQuiet _RETURN
    StrCpy ${_RETURN} 0
    IfFileExists "$INSTDIR\.codevalanche-rehearsal-quiet" 0 +2
      StrCpy ${_RETURN} 1
  !macroend

  ; Template P21: right after the NEW executable is written.
  !macro CODEVALANCHE_DESKTOP_AFTER_MAIN_BINARY
    !insertmacro codevalancheDesktopFaultAbort "mid-payload"
  !macroend

  ; Template P17: the uninstall identity write "fails".
  !macro codevalancheDesktopFaultRegistry
    StrCpy $CvUpdNeedle "registry"
    Call CodevalancheDesktopFaultActive
    ${If} $CvUpdFound == 1
      !insertmacro codevalancheDesktopTrace "fault:registry"
      Goto codevalanche_registry_failed
    ${EndIf}
  !macroend

  !macro CODEVALANCHE_DESKTOP_FAULT_FUNCTIONS
    ; in: $CvUpdNeedle (fault name); out: $CvUpdFound 1/0
    Function CodevalancheDesktopFaultActive
      StrCpy $CvUpdHay ",$CvUpdFaults,"
      StrCpy $CvUpdNeedle ",$CvUpdNeedle,"
      Call CodevalancheDesktopContains
    FunctionEnd

    ; The rehearsal reads the aside-removal measurement from here.
    Function CodevalancheDesktopRehearsalAsideReport
      Push $0
      IfFileExists "$INSTDIR\.codevalanche-rehearsal-quiet" 0 rehearsal_report_done
      ClearErrors
      FileOpen $0 "$INSTDIR\.codevalanche-rehearsal-aside.json" w
      IfErrors rehearsal_report_done
      FileWrite $0 "$CvUpdReport"
      FileClose $0
      rehearsal_report_done:
      Pop $0
    FunctionEnd
  !macroend
!else
  !macro codevalancheDesktopLoadFaults
  !macroend
  !macro codevalancheDesktopFaultFlag _NAME _VAR
  !macroend
  !macro codevalancheDesktopFaultAbort _NAME
  !macroend
  !macro codevalancheDesktopFaultKill _NAME
  !macroend
  !macro codevalancheDesktopQuiet _RETURN
    StrCpy ${_RETURN} 0
  !macroend
  !macro CODEVALANCHE_DESKTOP_FAULT_FUNCTIONS
  !macroend
!endif

; ---------------------------------------------------------------------------
; Entry points used by installer-hooks.nsh and the template patches
; ---------------------------------------------------------------------------
!macro codevalancheDesktopJournal _LINE
  StrCpy $CvUpdLine "${_LINE}"
  Call CodevalancheDesktopJournalAppend
!macroend

; The ONLY way out of the install after the arm point: roll back, say so, and
; abort with exit 3 (rolled back) or 4 (incomplete). Never returns.
!macro codevalancheDesktopAbortArmed _REASON
  StrCpy $CvUpdReason "${_REASON}"
  Call CodevalancheDesktopAbortArmedNow
!macroend

; Step 0, before the install gate: nothing has been touched yet.
!macro codevalancheDesktopAssertDiskSpace
  Call CodevalancheDesktopAssertDiskSpace
!macroend

!macro codevalancheDesktopRefuseConcurrentUpdate
  Call CodevalancheDesktopRefuseConcurrentUpdate
!macroend

; Step 0b, after the app and its runtime are stopped: finish a crashed attempt
; and clear the aside of a finished one.
!macro codevalancheDesktopRecoverPreviousUpdate
  Call CodevalancheDesktopRecoverPrevious
!macroend

!macro codevalancheDesktopArmUpdate
  Call CodevalancheDesktopArm
!macroend

!macro codevalancheDesktopMoveUpdateAside
  Call CodevalancheDesktopMoveAsideAll
!macroend

!macro codevalancheDesktopCommitUpdate
  Call CodevalancheDesktopCommit
!macroend

; Template P19: the end of .onInstSuccess, after the relaunch.
!macro CODEVALANCHE_DESKTOP_ON_INSTALL_SUCCESS
  Call CodevalancheDesktopAfterSuccess
!macroend

; Template P20: .onInit, right after SetContext. Never returns in /ROLLBACK mode.
!macro CODEVALANCHE_DESKTOP_ROLLBACK_MODE
  Push $R0
  ClearErrors
  ${GetOptions} $CMDLINE "/ROLLBACK" $R0
  ${IfNot} ${Errors}
    Pop $R0
    Call CodevalancheDesktopRecoveryMain
  ${EndIf}
  Pop $R0
!macroend

; Template P19: inserted before `Section Install`, after every template define.
!macro CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS
  !define CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS_PRESENT
  !insertmacro CODEVALANCHE_DESKTOP_FAULT_FUNCTIONS

  ; ----- small helpers ------------------------------------------------------

  ; in: $CvUpdLine; out: $CvUpdOk 1 written and flushed / 0 not.
  Function CodevalancheDesktopJournalAppend
    Push $0
    Push $1
    StrCpy $CvUpdOk 0
    ClearErrors
    FileOpen $0 "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}" a
    IfErrors journal_append_done
    FileSeek $0 0 END
    FileWrite $0 "$CvUpdLine$\r$\n"
    IfErrors journal_append_close
    System::Call 'Kernel32::FlushFileBuffers(i r0) i .r1'
    IntCmp $1 0 journal_append_close
    StrCpy $CvUpdOk 1
    journal_append_close:
    FileClose $0
    journal_append_done:
    Pop $1
    Pop $0
  FunctionEnd

  ; in: $CvUpdProbe; out: $CvUpdProbeRc 1 when a file or directory is there.
  Function CodevalancheDesktopPathExists
    StrCpy $CvUpdProbeRc 0
    IfFileExists "$CvUpdProbe" 0 +3
      StrCpy $CvUpdProbeRc 1
      Return
    IfFileExists "$CvUpdProbe\*.*" 0 +2
      StrCpy $CvUpdProbeRc 1
  FunctionEnd

  ; in: $CvUpdHay, $CvUpdNeedle; out: $CvUpdFound 1/0 (case-insensitive).
  Function CodevalancheDesktopContains
    Push $0
    Push $1
    Push $2
    Push $3
    StrCpy $CvUpdFound 0
    StrLen $1 $CvUpdNeedle
    StrLen $2 $CvUpdHay
    StrCpy $0 0
    contains_scan:
      IntOp $3 $0 + $1
      IntCmp $3 $2 0 0 contains_done
      StrCpy $3 $CvUpdHay $1 $0
      StrCmp $3 $CvUpdNeedle contains_found
      IntOp $0 $0 + 1
      Goto contains_scan
    contains_found:
      StrCpy $CvUpdFound 1
    contains_done:
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; in: $CvUpdSrc, $CvUpdDst; out: $CvUpdRc 0 moved and verified / 1 not.
  ; A rename on one volume: the file record (and its id) is kept, nothing is copied.
  Function CodevalancheDesktopRenameWithRetry
    Push $0
    StrCpy $0 0
    StrCpy $CvUpdRc 1
    rename_try:
      ClearErrors
      Rename "$CvUpdSrc" "$CvUpdDst"
      IfErrors rename_retry
      StrCpy $CvUpdProbe "$CvUpdSrc"
      Call CodevalancheDesktopPathExists
      IntCmp $CvUpdProbeRc 1 rename_retry
      StrCpy $CvUpdProbe "$CvUpdDst"
      Call CodevalancheDesktopPathExists
      IntCmp $CvUpdProbeRc 1 0 rename_retry rename_retry
      StrCpy $CvUpdRc 0
      Goto rename_done
    rename_retry:
      IntOp $0 $0 + 1
      IntCmp $0 10 rename_done 0 rename_done
      Sleep 300
      Goto rename_try
    rename_done:
    Pop $0
  FunctionEnd

  ; Reads the journal into $CvJ*. Missing journal => $CvJState "".
  Function CodevalancheDesktopReadJournal
    Push $0
    Push $1
    Push $2
    StrCpy $CvJState ""
    StrCpy $CvJFrom ""
    StrCpy $CvJTo ""
    StrCpy $CvJMutex ""
    StrCpy $CvJWriting 0
    StrCpy $CvJRevoked 0
    StrCpy $CvJMoving "|"
    StrCpy $CvJLast ""
    StrCpy $CvJBootFailed 0
    ClearErrors
    FileOpen $0 "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}" r
    IfErrors read_journal_done
    read_journal_line:
      ClearErrors
      FileRead $0 $1
      IfErrors read_journal_close
      read_journal_trim:
        StrCpy $2 $1 1 -1
        StrCmp $2 "$\n" +2
        StrCmp $2 "$\r" 0 read_journal_parse
        StrCpy $1 $1 -1
        Goto read_journal_trim
      read_journal_parse:
      StrCmp $1 "" read_journal_line
      StrCpy $CvJLast $1
      ${If} $1 == "armed"
        StrCpy $CvJState "armed"
        ${If} $CvJBootFailed == 1
          ; W6 item 3: the "armed" update_boot_health.rs appends after
          ; boot-failed, for builds released before it (they ignore
          ; boot-failed). It reopens the SAME attempt: keep what it moved
          ; and wrote, and its reason ("interrupted:boot-failed").
          StrCpy $CvJLast "boot-failed"
        ${Else}
          StrCpy $CvJWriting 0
          StrCpy $CvJRevoked 0
          StrCpy $CvJMoving "|"
        ${EndIf}
      ${ElseIf} $1 == "committed"
        StrCpy $CvJState "committed"
      ${ElseIf} $1 == "rolled-back"
        StrCpy $CvJState "rolled-back"
      ${ElseIf} $1 == "rb-incomplete"
        StrCpy $CvJState "rb-incomplete"
      ${ElseIf} $1 == "boot-failed"
        ; W6 item 3: the new build failed to start twice after a committed
        ; update (update_boot_health.rs). The attempt reopens exactly like an
        ; interrupted one, so Rollback restores the version kept in .cvprev.
        StrCpy $CvJState "armed"
        StrCpy $CvJBootFailed 1
      ${ElseIf} $1 == "writing"
        StrCpy $CvJWriting 1
      ${ElseIf} $1 == "revoked"
        StrCpy $CvJRevoked 1
      ${Else}
        StrCpy $2 $1 5
        ${If} $2 == "from="
          StrCpy $CvJFrom $1 "" 5
        ${EndIf}
        StrCpy $2 $1 3
        ${If} $2 == "to="
          StrCpy $CvJTo $1 "" 3
        ${EndIf}
        StrCpy $2 $1 6
        ${If} $2 == "mutex="
          StrCpy $CvJMutex $1 "" 6
        ${EndIf}
        StrCpy $2 $1 7
        ${If} $2 == "moving="
          StrCpy $2 $1 "" 7
          StrCpy $CvJMoving "$CvJMoving$2|"
        ${EndIf}
      ${EndIf}
      Goto read_journal_line
    read_journal_close:
    FileClose $0
    read_journal_done:
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; out: $CvUpdText = the last line of the install trace ("" when none).
  Function CodevalancheDesktopLastTraceLine
    Push $0
    Push $1
    Push $2
    StrCpy $CvUpdText ""
    ClearErrors
    FileOpen $0 "$INSTDIR\.codevalanche-install-trace.log" r
    IfErrors last_trace_done
    last_trace_line:
      ClearErrors
      FileRead $0 $1
      IfErrors last_trace_close
      last_trace_trim:
        StrCpy $2 $1 1 -1
        StrCmp $2 "$\n" +2
        StrCmp $2 "$\r" 0 last_trace_keep
        StrCpy $1 $1 -1
        Goto last_trace_trim
      last_trace_keep:
      StrCmp $1 "" last_trace_line
      StrCpy $CvUpdText $1
      Goto last_trace_line
    last_trace_close:
    FileClose $0
    last_trace_done:
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; in: $CvJMutex; out: $CvUpdFound 1 when that installer, or a recovery of its
  ; attempt, still runs. ACCESS_DENIED on open still proves the name exists.
  Function CodevalancheDesktopUpdateAlive
    Push $0
    Push $1
    Push $2
    StrCpy $CvUpdFound 0
    StrCpy $2 $CvJMutex 29
    ${If} $2 == "${CODEVALANCHE_DESKTOP_UPDATE_MUTEX_PREFIX}"
      System::Call 'Kernel32::OpenMutexW(i 0x00100000, i 0, w "$CvJMutex") i .r0 ?e'
      Pop $1
      ${If} $0 <> 0
        System::Call 'Kernel32::CloseHandle(i r0)'
        StrCpy $CvUpdFound 1
      ${ElseIf} $1 = 5
        StrCpy $CvUpdFound 1
      ${EndIf}
      StrCpy $2 $CvJMutex "" 29
      System::Call 'Kernel32::OpenMutexW(i 0x00100000, i 0, w "${CODEVALANCHE_DESKTOP_UPDATE_RECOVERY_PREFIX}$2") i .r0 ?e'
      Pop $1
      ${If} $0 <> 0
        System::Call 'Kernel32::CloseHandle(i r0)'
        StrCpy $CvUpdFound 1
      ${ElseIf} $1 = 5
        StrCpy $CvUpdFound 1
      ${EndIf}
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; Takes the recovery mutex of the journaled attempt so a boot-time recovery,
  ; a sign-in recovery and an installer run never roll back at the same time.
  ; out: $CvUpdFound 1 claimed / 0 someone else holds it.
  Function CodevalancheDesktopClaimRecovery
    Push $0
    Push $1
    Push $2
    StrCpy $CvUpdFound 0
    StrCpy $2 $CvJMutex "" 29
    ${If} $2 == ""
      StrCpy $2 "orphan"
    ${EndIf}
    System::Call 'Kernel32::CreateMutexW(i 0, i 1, w "${CODEVALANCHE_DESKTOP_UPDATE_RECOVERY_PREFIX}$2") i .r0 ?e'
    Pop $1
    ${If} $0 <> 0
      ${If} $1 = 183
        System::Call 'Kernel32::CloseHandle(i r0)'
      ${Else}
        StrCpy $CvUpdRecoveryMutex $0
        StrCpy $CvUpdFound 1
      ${EndIf}
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; ----- step 0: before the gate ---------------------------------------------

  ; The previous payload stays on disk until the new one is committed, so the
  ; new payload must fit beside it. Measured on the nearest existing ancestor of
  ; $INSTDIR; fail-open (trace only) when Windows cannot say.
  Function CodevalancheDesktopAssertDiskSpace
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    StrCpy $0 "$INSTDIR"
    disk_ancestor:
      IfFileExists "$0\*.*" disk_measure
      ${GetParent} "$0" $0
      StrCmp $0 "" disk_unknown disk_ancestor
    disk_measure:
    System::Call 'Kernel32::GetDiskFreeSpaceExW(w r0, *l .r1, *l .r2, *l .r3) i .r4'
    IntCmp $4 0 disk_unknown
    System::Int64Op $1 / 1048576
    Pop $1
    ; W6 item 3: the version kept aside after the last committed update is
    ; removed before this one arms (RecoverPrevious), so its size counts as free.
    ${If} ${FileExists} "$INSTDIR\.cvprev\*.*"
      Call CodevalancheDesktopReadJournal
      ${If} $CvJState == "committed"
        ClearErrors
        ${GetSize} "$INSTDIR\.cvprev" "/S=0M" $2 $3 $4
        ${IfNot} ${Errors}
          IntOp $1 $1 + $2
        ${EndIf}
      ${EndIf}
    ${EndIf}
    !ifdef CODEVALANCHE_DESKTOP_PAYLOAD_UNPACKED_MIB
      StrCpy $2 ${CODEVALANCHE_DESKTOP_PAYLOAD_UNPACKED_MIB}
    !else
      IntOp $2 ${ESTIMATEDSIZE} / 1024
    !endif
    IntOp $2 $2 + ${CODEVALANCHE_DESKTOP_UPDATE_DISK_MARGIN_MIB}
    StrCpy $3 0
    !insertmacro codevalancheDesktopFaultFlag "disk-space" $3
    ${If} $3 == 1
      StrCpy $1 0
    ${EndIf}
    ${If} $1 < $2
      !insertmacro codevalancheDesktopTrace "preinstall:refused:disk-space:$1:$2"
      MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_7)" /SD IDOK
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0
      SetErrorLevel 2
      Abort
    ${EndIf}
    !insertmacro codevalancheDesktopTrace "preinstall:disk-space:$1:$2"
    Goto disk_done
    disk_unknown:
      !insertmacro codevalancheDesktopTrace "preinstall:disk-space:unmeasured"
    disk_done:
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; Another installer or recovery is mid-flight on this install: refuse before
  ; the gate, so this run stops nothing and moves nothing.
  Function CodevalancheDesktopRefuseConcurrentUpdate
    IfFileExists "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}" 0 concurrent_done
    Call CodevalancheDesktopReadJournal
    ${If} $CvJState == "armed"
    ${OrIf} $CvJState == "rb-incomplete"
      Call CodevalancheDesktopUpdateAlive
      ${If} $CvUpdFound == 1
        !insertmacro codevalancheDesktopTrace "preinstall:refused:update-running"
        MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_8)" /SD IDOK
        SetErrorLevel 6
        Abort
      ${EndIf}
    ${EndIf}
    concurrent_done:
  FunctionEnd

  ; ----- step 0b: a previous attempt -----------------------------------------

  Function CodevalancheDesktopRecoverPrevious
    Push $0
    IfFileExists "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}" 0 recover_clear
    Call CodevalancheDesktopReadJournal
    ${If} $CvJState == "armed"
    ${OrIf} $CvJState == "rb-incomplete"
      Call CodevalancheDesktopUpdateAlive
      IntCmp $CvUpdFound 1 recover_busy
      Call CodevalancheDesktopClaimRecovery
      IntCmp $CvUpdFound 0 recover_busy
      StrCpy $CvUpdMode "resume"
      !insertmacro codevalancheDesktopTrace "preinstall:recover-previous:$CvJLast"
      Call CodevalancheDesktopRollback
      StrCmp $CvUpdOutcome "3" 0 recover_incomplete
      ; This run's own attempt starts clean.
      StrCpy $CvUpdOutcome ""
      StrCpy $CvUpdReason ""
      StrCpy $CvUpdMode ""
      System::Call 'Kernel32::CloseHandle(i $CvUpdRecoveryMutex)'
      StrCpy $CvUpdRecoveryMutex ""
    ${EndIf}
    recover_clear:
    ; A finished attempt's aside.
    StrCpy $0 0
    ${If} ${FileExists} "$INSTDIR\.cvprev\*.*"
      StrCpy $0 1
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\.cvfail\*.*"
      StrCpy $0 1
    ${EndIf}
    ${If} $0 == 1
      !insertmacro codevalancheDesktopRemoveUpdateAside "0" $CvUpdRc $CvUpdReport
      !ifdef CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS
        ; W6 item 3: the kept previous version is removed here now, not after
        ; the success; the rehearsal measures it here.
        Call CodevalancheDesktopRehearsalAsideReport
      !endif
      !insertmacro codevalancheDesktopTrace "preinstall:aside-cleared:$CvUpdRc"
      StrCmp $CvUpdRc "0" 0 recover_stale
    ${EndIf}
    Delete "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}"
    IfFileExists "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}" recover_stale
    DeleteRegValue HKCU "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_KEY}" "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_VALUE}"
    Pop $0
    Return
    recover_busy:
      !insertmacro codevalancheDesktopTrace "preinstall:refused:update-running"
      MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_8)" /SD IDOK
      Pop $0
      SetErrorLevel 6
      Abort
    recover_incomplete:
      MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_9)" /SD IDOK
      Pop $0
      SetErrorLevel 4
      Abort
    recover_stale:
      MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_10)" /SD IDOK
      Pop $0
      SetErrorLevel 2
      Abort
  FunctionEnd

  ; ----- arm -------------------------------------------------------------------

  Function CodevalancheDesktopArm
    Push $0
    Push $1
    Push $2
    CreateDirectory "$INSTDIR\.cvprev"
    IfFileExists "$INSTDIR\.cvprev\*.*" 0 arm_refused
    System::Call 'Kernel32::GetCurrentProcessId() i .r0'
    System::Call 'Kernel32::GetTickCount() i .r1'
    StrCpy $CvUpdMutexName "${CODEVALANCHE_DESKTOP_UPDATE_MUTEX_PREFIX}$0.$1"
    System::Call 'Kernel32::CreateMutexW(i 0, i 1, w "$CvUpdMutexName") i .r2'
    IntCmp $2 0 arm_refused
    StrCpy $CvUpdMutex $2
    ; The recovery executor: a copy of this very installer beside the old payload
    ; (a copy, so it can be deleted once this installer is done with it).
    ClearErrors
    CopyFiles /SILENT "$EXEPATH" "$INSTDIR\.cvprev\setup.exe"
    IfErrors arm_refused
    IfFileExists "$INSTDIR\.cvprev\setup.exe" 0 arm_refused
    ReadRegStr $CvUpdFrom SHCTX "${UNINSTKEY}" "DisplayVersion"
    StrCpy $CvUpdTo "${VERSION}"
    ; Details first, the event last: a journal without "armed" moved nothing.
    StrCpy $2 1
    !insertmacro codevalancheDesktopJournal "from=$CvUpdFrom"
    IntOp $2 $2 & $CvUpdOk
    !insertmacro codevalancheDesktopJournal "to=$CvUpdTo"
    IntOp $2 $2 & $CvUpdOk
    !insertmacro codevalancheDesktopJournal "mutex=$CvUpdMutexName"
    IntOp $2 $2 & $CvUpdOk
    !insertmacro codevalancheDesktopJournal "armed"
    IntOp $2 $2 & $CvUpdOk
    ${If} $2 != 1
      Delete "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}"
      Goto arm_refused
    ${EndIf}
    StrCpy $CvUpdArmed 1
    !insertmacro codevalancheDesktopTrace "preinstall:armed:$CvUpdFrom:$CvUpdTo"
    ; Sign-in recovery for the one case nothing else covers: no executable.
    ClearErrors
    WriteRegStr HKCU "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_KEY}" "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_VALUE}" '"$INSTDIR\.cvprev\setup.exe" /S /ROLLBACK /R /D=$INSTDIR'
    ${If} ${Errors}
      !insertmacro codevalancheDesktopJournal "runonce=failed"
    ${EndIf}
    !insertmacro codevalancheDesktopJournal "provider=absent"
    Pop $2
    Pop $1
    Pop $0
    Return
    arm_refused:
      !insertmacro codevalancheDesktopTrace "preinstall:refused:arm"
      MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_EXTRA_11)" /SD IDOK
      Pop $2
      Pop $1
      Pop $0
      SetErrorLevel 2
      Abort
  FunctionEnd

  ; ----- move aside: the executable FIRST --------------------------------------

  ; in: $CvUpdItem (a name directly under $INSTDIR)
  Function CodevalancheDesktopMoveAsideItem
    StrCpy $CvUpdProbe "$INSTDIR\$CvUpdItem"
    Call CodevalancheDesktopPathExists
    StrCmp $CvUpdProbeRc "1" 0 move_aside_done
    !insertmacro codevalancheDesktopJournal "moving=$CvUpdItem"
    ${If} $CvUpdOk != 1
      !insertmacro codevalancheDesktopAbortArmed "journal:moving:$CvUpdItem"
    ${EndIf}
    StrCpy $CvUpdSrc "$INSTDIR\$CvUpdItem"
    StrCpy $CvUpdDst "$INSTDIR\.cvprev\$CvUpdItem"
    Call CodevalancheDesktopRenameWithRetry
    ${If} $CvUpdRc != 0
      !insertmacro codevalancheDesktopAbortArmed "move:$CvUpdItem"
    ${EndIf}
    !insertmacro codevalancheDesktopJournal "moved=$CvUpdItem"
    !insertmacro codevalancheDesktopTrace "preinstall:aside:$CvUpdItem"
    move_aside_done:
  FunctionEnd

  ; Replaces the retired-file deletes, the Codex delete-before-write, RMDir of
  ; the app tree and RemoveStalePayload: the whole previous tree moves, so the
  ; new one is written into a fresh directory - no stale chunk survives and no
  ; foreign hard link to an old file record receives new bytes.
  Function CodevalancheDesktopMoveAsideAll
    StrCpy $CvUpdItem "${CODEVALANCHE_DESKTOP_EXECUTABLE_FILENAME}"
    Call CodevalancheDesktopMoveAsideItem
    !insertmacro codevalancheDesktopFaultAbort "after-exe-moved"
    StrCpy $CvUpdItem "Codevalanche Desktop.exe"
    Call CodevalancheDesktopMoveAsideItem
    StrCpy $CvUpdItem "Creator Desktop.exe"
    Call CodevalancheDesktopMoveAsideItem
    StrCpy $CvUpdItem "Uninstall Codevalanche Desktop.exe"
    Call CodevalancheDesktopMoveAsideItem
    StrCpy $CvUpdItem "uninstall.exe"
    Call CodevalancheDesktopMoveAsideItem
    ; The third-party licence notices are the one payload file at the install
    ; root (beside the executable); an older install without them skips it.
    StrCpy $CvUpdItem "THIRD-PARTY-NOTICES.txt"
    Call CodevalancheDesktopMoveAsideItem
    ; The agent process helper ships beside the executable too (the shell
    ; resolves it there); an older install without it skips it.
    StrCpy $CvUpdItem "codevalanche-agent-process-host.exe"
    Call CodevalancheDesktopMoveAsideItem
    ; And the Claude permission bridge beside it (same rule).
    StrCpy $CvUpdItem "codevalanche-claude-permission-bridge.exe"
    Call CodevalancheDesktopMoveAsideItem
    StrCpy $CvUpdItem "resources"
    Call CodevalancheDesktopMoveAsideItem
    !insertmacro codevalancheDesktopFaultKill "kill-after-resources-moved"
    !insertmacro codevalancheDesktopJournal "writing"
    ${If} $CvUpdOk != 1
      !insertmacro codevalancheDesktopAbortArmed "journal:writing"
    ${EndIf}
  FunctionEnd

  ; ----- commit / success ------------------------------------------------------

  Function CodevalancheDesktopCommit
    StrCmp $CvUpdArmed "1" 0 commit_done
    !insertmacro codevalancheDesktopJournal "committed"
    ${If} $CvUpdOk != 1
      ; A journal that cannot say "committed" must not roll this install back
      ; at the next start: remove it, or refuse to call this a success.
      Delete "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}"
      ${If} ${FileExists} "$INSTDIR\${CODEVALANCHE_DESKTOP_UPDATE_JOURNAL}"
        !insertmacro codevalancheDesktopAbortArmed "journal:committed"
      ${EndIf}
    ${EndIf}
    StrCpy $CvUpdArmed 0
    StrCpy $CvUpdOutcome "committed"
    DeleteRegValue HKCU "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_KEY}" "${CODEVALANCHE_DESKTOP_UPDATE_RUNONCE_VALUE}"
    System::Call 'Kernel32::CloseHandle(i $CvUpdMutex)'
    StrCpy $CvUpdMutex ""
    !insertmacro codevalancheDesktopTrace "postinstall:committed"
    commit_done:
  FunctionEnd

  ; W6 item 3 (owner, 16 Oct 2026): "the previous version is kept". A
  ; committed update leaves the previous payload in .cvprev, with the recovery
  ; executor beside it, and the journal saying "committed": if the new build
  ; then fails to start twice, its boot check (update_boot_health.rs) appends
  ; "boot-failed" and runs the same Rollback from that executor. The next
  ; installer run removes both before it arms (RecoverPrevious), so exactly one
  ; previous version is kept; the uninstaller removes it too.
  ; (No trace line here: POSTINSTALL already removed the trace, and a trace on
  ; disk means an install that did not finish.)
  Function CodevalancheDesktopAfterSuccess
    StrCmp $CvUpdOutcome "committed" 0 after_success_done
    DetailPrint "$(CV_MSG_EXTRA_12)"
    after_success_done:
  FunctionEnd

  ; ----- failure ---------------------------------------------------------------

  Function CodevalancheDesktopAbortArmedNow
    StrCmp $CvUpdArmed "1" abort_armed_rollback
    SetErrorLevel 2
    Abort
    abort_armed_rollback:
    !insertmacro codevalancheDesktopTrace "armed:failed:$CvUpdReason"
    DetailPrint "$(CV_MSG_EXTRA_13)"
    !insertmacro codevalancheDesktopJournal "reason=$CvUpdReason"
    !insertmacro codevalancheDesktopJournal "failed"
    StrCpy $CvUpdMode "failed"
    Call CodevalancheDesktopRollback
    Call CodevalancheDesktopRollbackFinish
    Abort
  FunctionEnd

  ; NSIS runs this after ANY abort in the install section, silent mode too
  ; (not after Quit; none exists after the arm point). It is the safety net
  ; for an abort that did not come through codevalancheDesktopAbortArmed - a
  ; File failure (AllowSkipFiles off) or a Tauri template Abort.
  Function .onInstFailed
    StrCmp $CvUpdArmed "1" 0 on_inst_failed_done
    StrCmp $CvUpdOutcome "" 0 on_inst_failed_finish
    ${If} $CvUpdReason == ""
      Call CodevalancheDesktopLastTraceLine
      StrCpy $CvUpdReason "aborted:$CvUpdText"
      !insertmacro codevalancheDesktopJournal "reason=$CvUpdReason"
      !insertmacro codevalancheDesktopJournal "failed"
    ${EndIf}
    StrCpy $CvUpdMode "failed"
    Call CodevalancheDesktopRollback
    on_inst_failed_finish:
    Call CodevalancheDesktopRollbackFinish
    on_inst_failed_done:
  FunctionEnd

  ; ----- rollback, its finish and the /ROLLBACK executor -----------------------
  ; installer-rollback-restore.nsh
  !insertmacro CODEVALANCHE_DESKTOP_ROLLBACK_RESTORE_FUNCTIONS
!macroend

!endif ; CODEVALANCHE_DESKTOP_ROLLBACK_INCLUDED
