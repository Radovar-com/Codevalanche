// WebView2 bootstrapper patch P23 for the generated Tauri NSIS template.
//
// Security audit, 17 Oct 2026 (CV-018): upstream writes Microsoft's WebView2
// bootstrapper to the FIXED path $TEMP\MicrosoftEdgeWebview2Setup.exe (or the
// offline installer to another fixed $TEMP name) and ExecWait-s it with no
// check, so any process of the same user could plant or swap the file between
// the write and the launch. P23 keeps upstream's three modes and its messages
// but routes every one through desktop/src-tauri/installer-webview2-bootstrapper.nsh:
// a fresh exclusively created file in the per-run $PLUGINSDIR, a lock that
// denies writers, deletion and renaming, a valid Authenticode signature by
// Microsoft Corporation (installer-webview2-verify.ps1), and only then a quoted
// ExecWait under that lock.
//
// The replacement is guarded with `!ifmacrodef`, like P18..P22: a template
// rendered without the hooks (the installer preview's --pristine path) keeps
// upstream behaviour.
//
// Applied by scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs
// after P22b, with its exactly-once anchor rule.

export const UPSTREAM_WEBVIEW2_INSTALL = [
  '      !if "${INSTALLWEBVIEW2MODE}" == "downloadBootstrapper"',
  '        Delete "$TEMP\\MicrosoftEdgeWebview2Setup.exe"',
  '        DetailPrint "$(webview2Downloading)"',
  '        NSISdl::download "https://go.microsoft.com/fwlink/p/?LinkId=2124703" "$TEMP\\MicrosoftEdgeWebview2Setup.exe"',
  "        Pop $0",
  '        ${If} $0 == "success"',
  '          DetailPrint "$(webview2DownloadSuccess)"',
  "        ${Else}",
  '          DetailPrint "$(webview2DownloadError)"',
  '          Abort "$(webview2AbortError)"',
  "        ${EndIf}",
  '        StrCpy $6 "$TEMP\\MicrosoftEdgeWebview2Setup.exe"',
  "        Goto install_webview2",
  "      !endif",
  "",
  '      !if "${INSTALLWEBVIEW2MODE}" == "embedBootstrapper"',
  '        Delete "$TEMP\\MicrosoftEdgeWebview2Setup.exe"',
  '        File "/oname=$TEMP\\MicrosoftEdgeWebview2Setup.exe" "${WEBVIEW2BOOTSTRAPPERPATH}"',
  '        DetailPrint "$(installingWebview2)"',
  '        StrCpy $6 "$TEMP\\MicrosoftEdgeWebview2Setup.exe"',
  "        Goto install_webview2",
  "      !endif",
  "",
  '      !if "${INSTALLWEBVIEW2MODE}" == "offlineInstaller"',
  '        Delete "$TEMP\\MicrosoftEdgeWebView2RuntimeInstaller.exe"',
  '        File "/oname=$TEMP\\MicrosoftEdgeWebView2RuntimeInstaller.exe" "${WEBVIEW2INSTALLERPATH}"',
  '        DetailPrint "$(installingWebview2)"',
  '        StrCpy $6 "$TEMP\\MicrosoftEdgeWebView2RuntimeInstaller.exe"',
  "        Goto install_webview2",
  "      !endif",
  "",
  "      Goto webview2_done",
  "",
  "      install_webview2:",
  '        DetailPrint "$(installingWebview2)"',
  "        ; $6 holds the path to the webview2 installer",
  '        ExecWait "$6 ${WEBVIEW2INSTALLERARGS} /install" $1',
  "        ${If} $1 = 0",
  '          DetailPrint "$(webview2InstallSuccess)"',
  "        ${Else}",
  '          DetailPrint "$(webview2InstallError)"',
  '          Abort "$(webview2AbortError)"',
  "        ${EndIf}",
  "      webview2_done:",
].join("\n")

/** The verified install, alone (no upstream fallback): what tests inspect. */
export const VERIFIED_WEBVIEW2_INSTALL_BODY = [
  '      !if "${INSTALLWEBVIEW2MODE}" == "downloadBootstrapper"',
  "        !insertmacro codevalancheDesktopWebView2TempFile $6",
  '        ${If} $6 == ""',
  '          Abort "$(webview2AbortError)"',
  "        ${EndIf}",
  '        DetailPrint "$(webview2Downloading)"',
  '        NSISdl::download "https://go.microsoft.com/fwlink/p/?LinkId=2124703" "$6"',
  "        Pop $0",
  '        ${If} $0 == "success"',
  '          DetailPrint "$(webview2DownloadSuccess)"',
  "        ${Else}",
  '          Delete "$6"',
  '          DetailPrint "$(webview2DownloadError)"',
  '          Abort "$(webview2AbortError)"',
  "        ${EndIf}",
  "        Goto cv_install_webview2",
  "      !endif",
  "",
  '      !if "${INSTALLWEBVIEW2MODE}" == "embedBootstrapper"',
  "        !insertmacro codevalancheDesktopWebView2TempFile $6",
  '        ${If} $6 == ""',
  '          Abort "$(webview2AbortError)"',
  "        ${EndIf}",
  '        File "/oname=$6" "${WEBVIEW2BOOTSTRAPPERPATH}"',
  '        DetailPrint "$(installingWebview2)"',
  "        Goto cv_install_webview2",
  "      !endif",
  "",
  '      !if "${INSTALLWEBVIEW2MODE}" == "offlineInstaller"',
  "        !insertmacro codevalancheDesktopWebView2TempFile $6",
  '        ${If} $6 == ""',
  '          Abort "$(webview2AbortError)"',
  "        ${EndIf}",
  '        File "/oname=$6" "${WEBVIEW2INSTALLERPATH}"',
  '        DetailPrint "$(installingWebview2)"',
  "        Goto cv_install_webview2",
  "      !endif",
  "",
  "      Goto cv_webview2_done",
  "",
  "      cv_install_webview2:",
  '        DetailPrint "$(installingWebview2)"',
  "        ; $6 holds the path to the webview2 installer",
  "        !insertmacro codevalancheDesktopWebView2LockAndVerify $6 $1",
  '        ${If} $1 != "0"',
  '          !insertmacro codevalancheDesktopWebView2Release "$6"',
  '          DetailPrint "$(webview2InstallError)"',
  '          Abort "$(webview2AbortError)"',
  "        ${EndIf}",
  '        ExecWait `"$6" ${WEBVIEW2INSTALLERARGS} /install` $1',
  '        !insertmacro codevalancheDesktopWebView2Release "$6"',
  "        ${If} $1 = 0",
  '          DetailPrint "$(webview2InstallSuccess)"',
  "        ${Else}",
  '          DetailPrint "$(webview2InstallError)"',
  '          Abort "$(webview2AbortError)"',
  "        ${EndIf}",
  "      cv_webview2_done:",
].join("\n")

const VERIFIED_WEBVIEW2_INSTALL = [
  "      ; --- Codevalanche P23 ----------------------------------------------------",
  "      ; CV-018: never a fixed $TEMP name, never an unchecked ExecWait. The",
  "      ; bootstrapper goes to a fresh exclusively created file in $PLUGINSDIR, is",
  "      ; locked against change, must carry Microsoft Corporation's valid",
  "      ; Authenticode signature, and runs (quoted) under that lock.",
  "      ; desktop/src-tauri/installer-webview2-bootstrapper.nsh holds the macros.",
  "      !ifmacrodef codevalancheDesktopWebView2LockAndVerify",
  VERIFIED_WEBVIEW2_INSTALL_BODY,
  "      !else",
  UPSTREAM_WEBVIEW2_INSTALL,
  "      !endif",
  "      ; -----------------------------------------------------------------------",
].join("\n")

/**
 * @param {string} text the template after P1..P22b
 * @param {(text: string, id: string, description: string, anchor: string, replacement: string)
 *   => { text: string, id: string, description: string }} applyPatch
 * @param {Array<{ id: string, description: string }>} applied
 * @returns {string}
 */
export function applyCodevalancheDesktopWebView2Patch(text, applyPatch, applied) {
  const patch = applyPatch(
    text,
    "P23",
    "WebView2 bootstrapper: fresh exclusive temp file, locked, Microsoft-signed before ExecWait",
    UPSTREAM_WEBVIEW2_INSTALL,
    VERIFIED_WEBVIEW2_INSTALL,
  )
  applied.push({ id: patch.id, description: patch.description })
  return patch.text
}
