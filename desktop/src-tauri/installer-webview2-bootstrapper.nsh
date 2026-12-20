; Codevalanche Desktop - the WebView2 bootstrapper, written and verified safely
; (security audit, 17 Oct 2026, CV-018). Used by generator patch P23 in the
; WebView2 section of installer-template.nsi.
;
; The stock Tauri template wrote Microsoft's bootstrapper to the FIXED path
; $TEMP\MicrosoftEdgeWebview2Setup.exe and ExecWait-ed it unchecked, so any
; process of the same user could plant or swap that file. Now:
;
;   1. codevalancheDesktopWebView2TempFile: a fresh name, created exclusively
;      (GetTempFileName) inside $PLUGINSDIR, the random directory NSIS makes
;      for this run and deletes on exit;
;   2. codevalancheDesktopWebView2LockAndVerify: the written file is opened with
;      FILE_SHARE_READ only (no writer, no delete, no rename while the handle
;      lives - refused outright if anyone still holds it for writing), and
;      installer-webview2-verify.ps1 requires a valid Authenticode signature
;      by Microsoft Corporation on those locked bytes;
;   3. only then ExecWait, quoted, with the lock still held; the handle is
;      closed and the file deleted afterwards.

!ifndef CODEVALANCHE_DESKTOP_WEBVIEW2_BOOTSTRAPPER_INCLUDED
!define CODEVALANCHE_DESKTOP_WEBVIEW2_BOOTSTRAPPER_INCLUDED

!ifndef CODEVALANCHE_DESKTOP_TAURI_DIR
  !define CODEVALANCHE_DESKTOP_TAURI_DIR "${__FILEDIR__}"
!endif

Var CodevalancheDesktopWebView2Lock

; ${_OUT} receives a new, empty, exclusively created file in $PLUGINSDIR, or ""
; when none could be made.
!macro codevalancheDesktopWebView2TempFile _OUT
  InitPluginsDir
  StrCpy $CodevalancheDesktopWebView2Lock 0
  GetTempFileName ${_OUT} "$PLUGINSDIR"
!macroend

; ${_RETURN} is "0" only when the file at ${_PATH} is locked against change and
; carries Microsoft Corporation's valid Authenticode signature. The lock stays
; held for the ExecWait that follows; codevalancheDesktopWebView2Release ends it.
!macro codevalancheDesktopWebView2LockAndVerify _PATH _RETURN
  ; GENERIC_READ, FILE_SHARE_READ, OPEN_EXISTING.
  System::Call 'kernel32::CreateFileW(w "${_PATH}", i 0x80000000, i 1, p 0, i 3, i 0, p 0) p.s'
  Pop $CodevalancheDesktopWebView2Lock
  ${If} $CodevalancheDesktopWebView2Lock == -1
  ${OrIf} $CodevalancheDesktopWebView2Lock == 0
    StrCpy $CodevalancheDesktopWebView2Lock 0
    StrCpy ${_RETURN} "locked_by_writer"
  ${Else}
    Push $R8
    StrCpy $R8 "$OUTDIR"
    SetOutPath "$PLUGINSDIR"
    File /oname=codevalanche-webview2-verify.ps1 "${CODEVALANCHE_DESKTOP_TAURI_DIR}\installer-webview2-verify.ps1"
    SetOutPath "$R8"
    Pop $R8
    System::Call 'kernel32::SetEnvironmentVariableW(w "CODEVALANCHE_WEBVIEW2_BOOTSTRAPPER", w "${_PATH}") i'
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\codevalanche-webview2-verify.ps1"`
    Pop ${_RETURN}
    System::Call 'kernel32::SetEnvironmentVariableW(w "CODEVALANCHE_WEBVIEW2_BOOTSTRAPPER", p 0) i'
  ${EndIf}
!macroend

; Closes the lock (if any) and deletes the bootstrapper.
!macro codevalancheDesktopWebView2Release _PATH
  ${If} $CodevalancheDesktopWebView2Lock != 0
    System::Call 'kernel32::CloseHandle(p $CodevalancheDesktopWebView2Lock)'
    StrCpy $CodevalancheDesktopWebView2Lock 0
  ${EndIf}
  Delete "${_PATH}"
!macroend

!endif
