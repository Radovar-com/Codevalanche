// Generates desktop/src-tauri/installer-template.nsi from the PRISTINE NSIS
// template embedded in the exact @tauri-apps/cli the lockfile pins.
//
// WHY A GENERATOR RATHER THAN A HAND-WRITTEN TEMPLATE.
//
// `bundle.windows.nsis.template` replaces tauri-bundler's built-in installer
// script wholesale. A hand-maintained fork of a 978-line file silently rots
// against every CLI upgrade: Tauri fixes something in its template, our fork
// does not get it, and nobody finds out until an installer misbehaves on a user
// machine. So the template is DERIVED, not authored:
//
//   1. the pristine template is extracted from the installed CLI's native
//      binary (it is embedded there by `include_str!`), so it is version-exact
//      by construction — there is no "which version did we fork from" question;
//   2. exactly four named patches are applied;
//   3. every patch anchor must match EXACTLY ONCE, or this script fails loudly.
//      An upgrade that moves or rewords an anchor therefore breaks the build
//      instead of silently producing an installer missing one of the patches.
//
// Re-run this after every `@tauri-apps/cli` bump and commit the result.
//
// THE FOUR PATCHES, and the measurement behind each (2026-08-30):
//
//   P1 UNINSTKEY. Tauri derives its uninstall registry key from the product
//      name; the shipped Electron product registers under electron-builder's
//      UUIDv5 of appId `com.creator.desktop`. Measured on this machine:
//        HKCU\...\Uninstall\ea2317f8-f722-5812-9850-4dffeedd924d
//        DisplayName "Creator Desktop", DisplayVersion 0.1.32, InstallLocation EMPTY
//      Without this patch a Tauri installer does not see the existing product at
//      all: it installs BESIDE it, leaving two Apps & Features entries and two
//      sets of shortcuts. With it, Tauri's own reinstall/upgrade detection
//      (which reads exactly this key) works on the existing install.
//
//   P2 Default install directory. Tauri's currentUser default is
//      `$LOCALAPPDATA\<ProductName>`; the shipped product lives at
//      `$LOCALAPPDATA\Programs\Codevalanche` (electron-builder's `${APP_FILENAME}`
//      was redefined to "Codevalanche" precisely to keep Next standalone route
//      filenames under the conservative Windows 240-character boundary).
//
//   P3 RestorePreviousInstallLocation. Tauri restores the previous directory
//      from `Software\<Manufacturer>\<ProductName>`, a key the Electron product
//      never wrote. The uninstall key it DID write has an empty InstallLocation
//      (measured), so the only reliable evidence of where the product lives is
//      the quoted uninstaller path in `UninstallString`. This patch consults, in
//      order: Tauri's own key, then InstallLocation, then the directory of the
//      quoted UninstallString.
//
//   P4 Pre-$INSTDIR registry repair. electron-builder ran the repair helper in
//      `preInit`, BEFORE the install directory was selected; Tauri has no hook
//      at that point, which is why this needs the template. The call is placed
//      at the same moment in `.onInit`, and it is delegated to a macro defined
//      in the hooks file — the template must stay machine-independent, and
//      `${__FILEDIR__}` inside a rendered template points at the build output
//      directory, not at the source tree, whereas inside the `installer_hooks`
//      file (which tauri includes by absolute path) it points at the real
//      source directory.
//
//   P18..P21 Update rollback (owner decision 2026-10-11; the patches live in
//      scripts/codevalanche-desktop-tauri-nsis-rollback-patches.mjs and the
//      behaviour in desktop/src-tauri/installer-rollback.nsh): AllowSkipFiles
//      off, the rollback functions + .onInstFailed + the post-success aside
//      cleanup, the /ROLLBACK recovery mode in .onInit, and no image-wide kill
//      in the install section.
//
//   P22 No uninstall-first (owner decision 2026-10-12; same file): with the
//      rollback present, an existing NSIS install skips the reinstall page -
//      whose first choice uninstalled the version the rollback keeps - and a
//      downgrade is refused with nothing changed. WiX migration stays upstream.
//
//   P23 WebView2 bootstrapper (security audit 2026-10-17, CV-018; patch in
//      scripts/codevalanche-desktop-tauri-nsis-webview2-patch.mjs, macros in
//      desktop/src-tauri/installer-webview2-bootstrapper.nsh): a fresh
//      exclusively created file instead of a fixed $TEMP name, locked, and run
//      only with Microsoft Corporation's valid Authenticode signature.
//
//   P24 Per-file compression (small updates, prototype, off by default): one
//      solid block makes two installers differ everywhere after their first
//      change. With CODEVALANCHE_INSTALLER_SEPARATE_FILES=1 in the build's
//      environment, the unchanged files keep the same bytes in the next one.
//
// Usage:
//   node scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs
//   node scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs --check

import crypto from "node:crypto"
import { localizeInstallerTemplate } from "./codevalanche-installer-localization.mjs"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { applyCodevalancheDesktopRollbackPatches } from "./codevalanche-desktop-tauri-nsis-rollback-patches.mjs"
import { applyCodevalancheDesktopWebView2Patch } from "./codevalanche-desktop-tauri-nsis-webview2-patch.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
// The pinned CLI embeds the same NSIS inputs on every supported host.
export const TAURI_NSIS_CLI_BINARY = (() => {
  const packages = path.join(repoRoot, "node_modules", "@tauri-apps")
  const preferred = "cli-win32-x64-msvc"
  const names = [preferred, ...readdirSync(packages).filter(name => name.startsWith(`cli-${process.platform}-${process.arch}`))]
  for (const name of names) {
    const file = path.join(packages, name, `${name.replace("cli-", "cli.")}.node`)
    if (existsSync(file)) return file
  }
  throw new Error("[tauri-nsis-template] pinned native CLI is missing; run npm ci")
})()
const CLI_BINARY = TAURI_NSIS_CLI_BINARY
const OUTPUT = path.join(repoRoot, "desktop", "src-tauri", "installer-template.nsi")
// The installer's look lives in its own file so it can be read and edited as
// NSIS rather than as a JavaScript string literal. It is INLINED here (P6)
// rather than `!include`d, because `${__FILEDIR__}` inside a rendered template
// resolves to Tauri's build output directory, not to this source tree - the same
// trap P4 documents.
export const INSTALLER_UI = path.join(repoRoot, "desktop", "src-tauri", "installer-ui.nsh")
// A string only the NSIS template contains, used to find the embedded blob.
const TEMPLATE_PROBE = "ManifestDPIAwareness PerMonitorV2"
const TEMPLATE_HEAD = "Unicode true"
const MIN_TEMPLATE_BYTES = 20_000

// The measured identity of the shipped Windows product. Changing any of these
// is a product decision, not a packaging tweak.
export const CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY = Object.freeze({
  uninstallKeyGuid: "ea2317f8-f722-5812-9850-4dffeedd924d",
  installDirectory: "$LOCALAPPDATA\\Programs\\Codevalanche",
  executableName: "Codevalanche.exe",
  uninstallerName: "uninstall.exe",
  productName: "Codevalanche",
})

/**
 * A DELIBERATELY DIFFERENT identity for install rehearsals.
 *
 * The production template writes the real product's uninstall entry
 * (DisplayName, InstallLocation, UninstallString) into
 * `HKCU\...\Uninstall\ea2317f8-…`. Installing a rehearsal artifact with that
 * identity would REPOINT the owner's real Apps-&-Features entry at a scratch
 * directory — a genuinely destructive side effect of a test. So a rehearsal
 * build gets its own GUID and its own default directory, and touches nothing
 * the shipped product owns.
 *
 * The GUID is the same length as the production one so the compiled installer
 * is byte-comparable; it is not a UUIDv5 of anything, on purpose.
 */
export const CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY = Object.freeze({
  ...CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY,
  uninstallKeyGuid: "c0de0000-0000-4000-8000-rehearsal0c0",
  installDirectory: "$LOCALAPPDATA\\Programs\\Codevalanche-Rehearsal",
  // Shortcuts, the Apps & Features name and the Run value are named after the
  // product name: a rehearsal must not overwrite the product's shortcuts.
  productName: "Codevalanche Rehearsal",
  // The update-rollback fault seam (installer-rollback.nsh) is compiled into
  // rehearsal installers ONLY; buildCodevalancheDesktopTauriNsisTemplate refuses
  // it on the production uninstall key.
  installerFaultSeam: true,
})

export function extractPristineTauriNsisTemplate(binaryPath = CLI_BINARY) {
  if (!existsSync(binaryPath)) {
    throw new Error(
      `[tauri-nsis-template] the Tauri CLI native binary is not installed: ${binaryPath}. `
      + "Run `npm install` first — this generator reads the template out of the exact CLI the "
      + "lockfile pins, so there is no version to guess at.",
    )
  }
  const bytes = readFileSync(binaryPath)
  const probeIndex = bytes.indexOf(Buffer.from(TEMPLATE_PROBE, "utf8"))
  if (probeIndex < 0) {
    throw new Error(
      "[tauri-nsis-template] could not find the NSIS template inside the CLI binary "
      + `(probe: ${JSON.stringify(TEMPLATE_PROBE)}). The CLI layout changed; re-derive the probe `
      + "before trusting anything this script produces.",
    )
  }
  // Native linkers can concatenate this blob with adjacent printable strings.
  // Bound it by NSIS syntax, rather than by the linker's string terminator.
  const start = bytes.lastIndexOf(Buffer.from(TEMPLATE_HEAD), probeIndex)
  const tail = '!insertmacro SetLnkAppUserModelId "$DESKTOP\\${PRODUCTNAME}.lnk"'
  const tailIndex = bytes.indexOf(Buffer.from(tail), probeIndex)
  const functionEnd = tailIndex < 0 ? -1 : bytes.indexOf(Buffer.from("FunctionEnd"), tailIndex)
  if (start < 0 || functionEnd < 0) throw new Error("[tauri-nsis-template] template boundaries changed")
  let end = functionEnd + "FunctionEnd".length
  while (bytes[end] === 0x0a || bytes[end] === 0x0d) end++
  const raw = bytes.subarray(start, end).toString("utf8")
  if (raw.length < MIN_TEMPLATE_BYTES) {
    throw new Error(`[tauri-nsis-template] extracted region is implausibly small (${raw.length} bytes)`)
  }
  return {
    // The embedded template uses CRLF. Normalized to LF here — stated rather
    // than silent, because a CRLF/LF surprise is exactly the kind of thing that
    // makes a later diff unreadable. NSIS accepts either.
    text: raw.replace(/\r\n/gu, "\n"),
    rawBytes: raw.length,
    sha256: crypto.createHash("sha256").update(raw, "utf8").digest("hex"),
    offset: start,
  }
}

function applyPatch(text, id, description, anchor, replacement) {
  const occurrences = text.split(anchor).length - 1
  if (occurrences !== 1) {
    throw new Error(
      `[tauri-nsis-template] patch ${id} (${description}) matched its anchor ${occurrences} times, `
      + "expected exactly 1. The Tauri template changed; re-read it before adjusting the anchor.",
    )
  }
  return { text: text.replace(anchor, replacement), id, description }
}

export function readInstallerUiSource(uiPath = INSTALLER_UI) {
  if (!existsSync(uiPath)) throw new Error(`[tauri-nsis-template] installer UI source missing: ${uiPath}`)
  return readFileSync(uiPath, "utf8").replace(/\r\n/gu, "\n").replace(/\n+$/u, "")
}

export function buildCodevalancheDesktopTauriNsisTemplate(pristineText, identityOverride, uiSource) {
  const identity = identityOverride || CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY
  if (
    identity.installerFaultSeam === true
    && identity.uninstallKeyGuid === CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY.uninstallKeyGuid
  ) {
    throw new Error(
      "[tauri-nsis-template] the installer fault seam is for rehearsal identities only; "
      + "it must never be compiled under the production uninstall key",
    )
  }
  const installerUi = uiSource === undefined ? readInstallerUiSource() : uiSource
  const applied = []
  let text = pristineText

  // P1 -----------------------------------------------------------------------
  let patch = applyPatch(
    text,
    "P1",
    "uninstall registry key -> the shipped product's electron-builder GUID",
    '!define UNINSTKEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCTNAME}"',
    [
      "; --- Codevalanche P1 -------------------------------------------------------",
      "; The shipped Windows product registers under electron-builder's UUIDv5 of the",
      "; appId `com.creator.desktop`, NOT under the product name. Measured 2026-08-30:",
      `;   HKCU\\...\\Uninstall\\${identity.uninstallKeyGuid}`,
      ';   DisplayName "Creator Desktop", DisplayVersion 0.1.32, InstallLocation empty',
      "; Tauri reads this key to detect an existing installation. Pointing it at the",
      "; product name would make every existing install invisible to this installer,",
      "; which then installs beside it instead of upgrading it.",
      `!define UNINSTKEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${identity.uninstallKeyGuid}"`,
      "; ---------------------------------------------------------------------------",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P2 -----------------------------------------------------------------------
  patch = applyPatch(
    text,
    "P2",
    "default currentUser install directory -> the existing install path",
    '      StrCpy $INSTDIR "$LOCALAPPDATA\\${PRODUCTNAME}"',
    [
      "      ; --- Codevalanche P2 ---------------------------------------------------",
      "      ; Tauri's default is $LOCALAPPDATA\\<ProductName>. The shipped product lives",
      "      ; at $LOCALAPPDATA\\Programs\\Codevalanche: electron-builder's APP_FILENAME",
      '      ; was redefined to "Codevalanche" so Next standalone route filenames stay',
      "      ; under the conservative Windows 240-character package boundary.",
      `      StrCpy $INSTDIR "${identity.installDirectory}"`,
      "      ; -----------------------------------------------------------------------",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P2r (rehearsal identities only) ------------------------------------------
  if (identity.productName !== CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY.productName) {
    patch = applyPatch(
      text,
      "P2r",
      "rehearsal product name -> its own shortcuts, Apps & Features name and Run value",
      '!define PRODUCTNAME "{{product_name}}"',
      [
        "; --- Codevalanche P2r (rehearsal) -------------------------------------------",
        "; Shortcuts, DisplayName and the autostart value are named after PRODUCTNAME;",
        "; a rehearsal installed beside the product must not overwrite the product's.",
        `!define PRODUCTNAME "${identity.productName}"`,
        "; ---------------------------------------------------------------------------",
      ].join("\n"),
    )
    text = patch.text
    applied.push({ id: patch.id, description: patch.description })
  }

  // P3 -----------------------------------------------------------------------
  patch = applyPatch(
    text,
    "P3",
    "RestorePreviousInstallLocation also reads the electron-builder uninstall entry",
    [
      "Function RestorePreviousInstallLocation",
      '  ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""',
      '  StrCmp $4 "" +2 0',
      "    StrCpy $INSTDIR $4",
      "FunctionEnd",
    ].join("\n"),
    [
      "; --- Codevalanche P3 -------------------------------------------------------",
      "; Three sources, in descending order of directness. Tauri's own key is tried",
      "; first so a Tauri-installed machine behaves exactly as upstream intends. The",
      "; shipped Electron product never wrote that key, and the uninstall entry it DID",
      "; write has an EMPTY InstallLocation (measured 2026-08-30) - so the only",
      "; reliable evidence of where the existing product lives is the quoted",
      "; uninstaller path. `GetParent` of that path is the install directory.",
      ";",
      "; Every candidate goes through CodevalancheInstallDirUsable first. The install",
      "; rehearsals and the installed-acceptance harness run THIS installer with",
      "; `/D=<a directory under %TEMP%>`, and the installer records that directory in",
      "; the product key exactly like a real install does. The next default install -",
      "; the owner's, or a silent one - then followed the pointer into %TEMP%",
      "; (measured 2026-09-02: a silent install of a published build landed in",
      "; Tempcv-ub-*state-*s1i while ProgramsCreator Desktop stayed on the old",
      "; build). A recorded location under the temp directory, or one that no longer",
      "; exists, is not where the product lives.",
      "Function RestorePreviousInstallLocation",
      "  ReadRegStr $4 SHCTX \"${MANUPRODUCTKEY}\" \"\"",
      "  Push $4",
      "  Call CodevalancheInstallDirUsable",
      "  Pop $5",
      "  ${If} $5 == 1",
      "    StrCpy $INSTDIR $4",
      "    Return",
      "  ${EndIf}",
      "",
      "  ReadRegStr $4 SHCTX \"${UNINSTKEY}\" \"InstallLocation\"",
      "  ${If} $4 != \"\"",
      "    ; electron-builder quotes this value when it writes one at all.",
      "    Push $4",
      "    Call CodevalancheTrimQuotes",
      "    Pop $4",
      "    Push $4",
      "    Call CodevalancheInstallDirUsable",
      "    Pop $5",
      "    ${If} $5 == 1",
      "      StrCpy $INSTDIR $4",
      "      Return",
      "    ${EndIf}",
      "  ${EndIf}",
      "",
      "  ReadRegStr $4 SHCTX \"${UNINSTKEY}\" \"UninstallString\"",
      "  ${If} $4 != \"\"",
      "    Push $4",
      "    Call CodevalancheTrimQuotes",
      "    Pop $4",
      "    ${GetParent} $4 $5",
      "    Push $5",
      "    Call CodevalancheInstallDirUsable",
      "    Pop $4",
      "    ${If} $4 == 1",
      "      StrCpy $INSTDIR $5",
      "    ${EndIf}",
      "  ${EndIf}",
      "FunctionEnd",
      "",
      "; Pushes 1 when the candidate directory may become $INSTDIR: non-empty, not",
      "; under $TEMP (where every rehearsal install lives), and still present on disk.",
      "; Pushes 0 otherwise. NSIS string comparison is case-insensitive, as its paths",
      "; are.",
      "Function CodevalancheInstallDirUsable",
      "  Exch $0",
      "  Push $1",
      "  Push $2",
      "  StrCpy $2 0",
      "  ${If} $0 != \"\"",
      "    StrLen $1 \"$TEMP\\\"",
      "    StrCpy $1 $0 $1",
      "    ${If} $1 != \"$TEMP\\\"",
      "      IfFileExists \"$0\\*.*\" 0 +2",
      "        StrCpy $2 1",
      "    ${EndIf}",
      "  ${EndIf}",
      "  StrCpy $0 $2",
      "  Pop $2",
      "  Pop $1",
      "  Exch $0",
      "FunctionEnd",
      "",
      "; Strips one leading and one trailing double quote, and nothing else. A value",
      "; that is not quoted comes back unchanged.",
      "Function CodevalancheTrimQuotes",
      "  Exch $0",
      "  Push $1",
      "  Push $2",
      "  StrCpy $1 $0 1",
      '  ${If} $1 == "$\\""',
      '    StrCpy $0 $0 "" 1',
      "  ${EndIf}",
      "  StrCpy $1 $0 1 -1",
      '  ${If} $1 == "$\\""',
      "    StrLen $2 $0",
      "    IntOp $2 $2 - 1",
      '    StrCpy $0 $0 $2',
      "  ${EndIf}",
      "  Pop $2",
      "  Pop $1",
      "  Exch $0",
      "FunctionEnd",
      "; ---------------------------------------------------------------------------",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P5 -----------------------------------------------------------------------
  // MUST come BEFORE the hooks include: the hooks file declares these with
  // `!ifndef` fallbacks holding the PRODUCTION values, so defining them after
  // the include would both lose the identity and trip an "already defined"
  // error. The uninstall key itself is NOT defined here — the hooks read the
  // template's own ${UNINSTKEY}, resolved where the macro is inserted.
  patch = applyPatch(
    text,
    "P5",
    "install identity handed to the hooks BEFORE they are included",
    [
      "{{#if installer_hooks}}",
      '!include "{{installer_hooks}}"',
      "{{/if}}",
    ].join("\n"),
    [
      "; --- Codevalanche P5 -------------------------------------------------------",
      "; The hooks' registry-repair macro hands these to a helper that WRITES the",
      "; uninstall entry. They were hardcoded to the production GUID inside the hooks",
      "; file, which meant a REHEARSAL installer built with a scratch identity would",
      "; still have repointed the owner's real Apps-&-Features entry at a scratch",
      "; directory. Caught before any install ran. The identity now travels with the",
      "; template, so it cannot be half-applied.",
      `!define CODEVALANCHE_DESKTOP_APP_GUID "${identity.uninstallKeyGuid}"`,
      `!define CODEVALANCHE_DESKTOP_INSTALL_REGISTRY_KEY "Software\\${identity.uninstallKeyGuid}"`,
      `!define CODEVALANCHE_DESKTOP_DEFAULT_INSTALL_PATH "${identity.installDirectory}"`,
      ...(identity.installerFaultSeam === true
        ? [
            "; Rehearsal identity only: compiles the update-rollback fault seam",
            "; (CODEVALANCHE_DESKTOP_INSTALLER_FAULT) into installer-rollback.nsh.",
            "!define CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS",
          ]
        : []),
      "; ---------------------------------------------------------------------------",
      "",
      "{{#if installer_hooks}}",
      '!include "{{installer_hooks}}"',
      "{{/if}}",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P4 -----------------------------------------------------------------------
  patch = applyPatch(
    text,
    "P4",
    "pre-$INSTDIR registry repair, at the moment electron-builder's preInit ran",
    [
      "  !insertmacro SetContext",
      "",
      '  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"',
    ].join("\n"),
    [
      "  !insertmacro SetContext",
      "",
      "  ; --- Codevalanche P4 -----------------------------------------------------",
      "  ; electron-builder ran the installation-metadata repair in `preInit`, BEFORE",
      "  ; the install directory was selected, so an orphaned default payload could be",
      "  ; re-registered and the standard old-to-new upgrade could proceed. Tauri has",
      "  ; no hook at this point, which is the whole reason this template exists.",
      "  ;",
      "  ; The work is delegated to a macro defined in the installer_hooks file:",
      "  ; `${__FILEDIR__}` inside THIS file resolves to tauri's build output directory",
      "  ; (the template is rendered there), while inside the hooks file - which tauri",
      "  ; includes by absolute path - it resolves to the real source tree.",
      "  ;",
      "  ; NSIS has already applied any `/D=` argument to $INSTDIR by the time .onInit",
      "  ; runs, so the requested path needs no parsing: it either is the placeholder",
      "  ; (no /D given) or it is exactly what the caller asked for.",
      "  !ifmacrodef CODEVALANCHE_DESKTOP_REGISTRY_REPAIR",
      "    !insertmacro CODEVALANCHE_DESKTOP_REGISTRY_REPAIR",
      "  !endif",
      "  ; -------------------------------------------------------------------------",
      "",
      '  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"',
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P6 -----------------------------------------------------------------------
  // The installer UI. Inlined from desktop/src-tauri/installer-ui.nsh (see the
  // comment on INSTALLER_UI above for why it is not `!include`d) and placed just
  // ahead of the page list, which is where its !defines have to be: MUI reads
  // MUI_BGCOLOR / MUI_TEXTCOLOR / MUI_CUSTOMFUNCTION_GUIINIT when the FIRST
  // MUI_PAGE_* macro is inserted. Nothing in the block runs during a silent
  // install: NSIS creates no window for `/S`.
  patch = applyPatch(
    text,
    "P6",
    "installer UI (light palette, Segoe UI, resized shell, one custom page) - welcome page removed",
    [
      "; Installer pages, must be ordered as they appear",
      "; 1. Welcome Page",
      "!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive",
      "!insertmacro MUI_PAGE_WELCOME",
    ].join("\n"),
    [
      "; --- Codevalanche P6 begin -------------------------------------------------",
      "; Inlined verbatim from desktop/src-tauri/installer-ui.nsh. Edit THAT file and",
      "; re-run scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs; `--check`",
      "; fails when the two drift.",
      installerUi,
      "; --- Codevalanche P6 end ---------------------------------------------------",
      "",
      "; Installer pages, must be ordered as they appear",
      "; 1. Welcome page: GONE. BRAND-SPEC-20260905 section 9 gives the installer ONE",
      "; page that only changes state, so the welcome copy, the install options and the",
      "; finish message are three states of the same canvas rather than three pages.",
      "; The options page (P7) is the first thing the user sees.",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P7 -----------------------------------------------------------------------
  patch = applyPatch(
    text,
    "P7",
    "directory + start-menu + progress pages -> one options page and a styled progress page",
    [
      "; 5. Choose install directory page",
      "!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive",
      "!insertmacro MUI_PAGE_DIRECTORY",
      "",
      "; 6. Start menu shortcut page",
      "Var AppStartMenuFolder",
      '!if "${STARTMENUFOLDER}" != ""',
      "  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive",
      '  !define MUI_STARTMENUPAGE_DEFAULTFOLDER "${STARTMENUFOLDER}"',
      "!else",
      "  !define MUI_PAGE_CUSTOMFUNCTION_PRE Skip",
      "!endif",
      "!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder",
      "",
      "; 7. Installation page",
      "!insertmacro MUI_PAGE_INSTFILES",
    ].join("\n"),
    [
      "; --- Codevalanche P7 -------------------------------------------------------",
      "; 5. Install options: location, desktop shortcut and launch-at-finish on ONE",
      "; page, replacing MUI's directory page. The two checkboxes used to live on the",
      "; finish page as MUI's `show readme` and `run` toggles.",
      "Page custom CvPageOptions CvPageOptionsLeave",
      ";",
      "; 6. Start menu folder. The page itself is gone - it asked a question with one",
      "; sensible answer - but MUI's WRITE_BEGIN/WRITE_END plumbing in the install",
      "; section stays, and with no registry keys declared MUI_STARTMENU_GETFOLDER",
      "; resolves $AppStartMenuFolder to MUI_STARTMENUPAGE_DEFAULTFOLDER, i.e. exactly",
      "; the folder the page would have offered. `Skip` is upstream's own function.",
      "Var AppStartMenuFolder",
      '!if "${STARTMENUFOLDER}" != ""',
      '  !define MUI_STARTMENUPAGE_DEFAULTFOLDER "${STARTMENUFOLDER}"',
      "!endif",
      "!define MUI_PAGE_CUSTOMFUNCTION_PRE Skip",
      "!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder",
      ";",
      "; 7. Progress: the SAME page in its `installing` state. Upstream's InstFiles",
      "; page is kept whole - it owns the install section's progress reporting and the",
      "; abort path - and is moved onto the band and restyled in its SHOW hook.",
      "; `ShowInstDetails nevershow` in the UI block removed the log listview.",
      "!define MUI_PAGE_CUSTOMFUNCTION_SHOW CvInstFilesShow",
      "!insertmacro MUI_PAGE_INSTFILES",
      "; ---------------------------------------------------------------------------",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P8 -----------------------------------------------------------------------
  patch = applyPatch(
    text,
    "P8",
    "finish page -> custom nsDialogs finish page with the Launch toggle",
    [
      "; 8. Finish page",
      ";",
      "; Don't auto jump to finish page after installation page,",
      "; because the installation page has useful info that can be used debug any issues with the installer.",
      "!define MUI_FINISHPAGE_NOAUTOCLOSE",
      "; Use show readme button in the finish page as a button create a desktop shortcut",
      "!define MUI_FINISHPAGE_SHOWREADME",
      '!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(createDesktop)"',
      "!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateOrUpdateDesktopShortcut",
      "; Show run app after installation.",
      "!define MUI_FINISHPAGE_RUN",
      "!define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary",
      "!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive",
      "!insertmacro MUI_PAGE_FINISH",
    ].join("\n"),
    [
      "; --- Codevalanche P8 -------------------------------------------------------",
      "; 8. Finish. MUI's finish page carried two checkboxes wearing the wrong names:",
      "; `SHOWREADME` created the desktop shortcut and `RUN` launched the app. The",
      "; shortcut choice moved to the options page (P7); the launch toggle is still",
      "; here, still calling RunMainBinary, so the behaviour is the one that shipped.",
      ";",
      "; MUI_FINISHPAGE_NOAUTOCLOSE is gone with the page that read it: it was only",
      "; ever consulted inside MUI_PAGE_FINISH's GUIInit (Pages/Finish.nsh:100), and",
      "; without MUI_PAGE_FINISH nothing calls SetAutoClose at all - which is the same",
      "; result the define produced.",
      "Page custom CvPageFinish CvPageFinishLeave",
      "; ---------------------------------------------------------------------------",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P9 -----------------------------------------------------------------------
  patch = applyPatch(
    text,
    "P9",
    "options-page defaults match the checkbox states the finish page shipped with",
    [
      "Function .onInit",
      '  ${GetOptions} $CMDLINE "/P" $PassiveMode',
    ].join("\n"),
    [
      "Function .onInit",
      "  ; --- Codevalanche P9 -----------------------------------------------------",
      "  ; MUI's finish page checked both of its boxes by default (SHOWREADME had no",
      "  ; _NOTCHECKED, RUN had no _NOTCHECKED). The options page inherits that, so a",
      "  ; user who clicks straight through gets exactly what they got before.",
      "  StrCpy $CvDesktopShortcut ${BST_CHECKED}",
      "  StrCpy $CvLaunchAtFinish ${BST_CHECKED}",
      "  ; -------------------------------------------------------------------------",
      '  ${GetOptions} $CMDLINE "/P" $PassiveMode',
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P10 ----------------------------------------------------------------------
  patch = applyPatch(
    text,
    "P10",
    "desktop shortcut follows the options page in the GUI, unchanged for silent/passive",
    [
      "  ; Create desktop shortcut for silent and passive installers",
      "  ; because finish page will be skipped",
      "  ${If} $PassiveMode = 1",
      "  ${OrIf} ${Silent}",
      "    Call CreateOrUpdateDesktopShortcut",
      "  ${EndIf}",
    ].join("\n"),
    [
      "  ; --- Codevalanche P10 ----------------------------------------------------",
      "  ; Silent and passive installs are UNCHANGED: they always get the shortcut,",
      "  ; which is what the owner's install task and the update path rely on. The GUI",
      "  ; used to create it from the finish page's checkbox after the section had",
      "  ; already run; it is now decided on the options page, before, so the shortcut",
      "  ; exists by the time the finish page appears.",
      "  ${If} $PassiveMode = 1",
      "  ${OrIf} ${Silent}",
      "    Call CreateOrUpdateDesktopShortcut",
      "  ${ElseIf} $CvDesktopShortcut = ${BST_CHECKED}",
      "    Call CreateOrUpdateDesktopShortcut",
      "  ${EndIf}",
      "  ; -------------------------------------------------------------------------",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P15 ----------------------------------------------------------------------
  // The uninstaller's confirm page, and the one place this lane replaces an
  // upstream page rather than painting it. Upstream puts the "delete the
  // application data" switch on MUI's uninstConfirm, which is a CLASSIC dialog:
  // nsDialogs' click callbacks only reach a dialog nsDialogs itself created, so
  // no code of ours can run when the user toggles the switch there, and Windows
  // is then the only thing that can draw it - in the SYSTEM accent, measured
  // 2026-09-05 at #005FB8, 2.04:1 from the #10373A chip on the same row. The page
  // becomes a custom nsDialogs page (un.CvPageRemove, installer-ui.nsh) so the
  // switch can be drawn like every other control on it. The switch itself is
  // still a real BS_AUTOCHECKBOX and the state is still read with BM_GETCHECK -
  // the line below is upstream's own, moved beside the variable it writes.
  //
  // This retires patch P11, which only painted upstream's checkbox in place.
  patch = applyPatch(
    text,
    "P15",
    "the uninstaller's confirm page is ours, so its app-data switch is not a system control",
    [
      "Var DeleteAppDataCheckbox",
      "Var DeleteAppDataCheckboxState",
      "!define /ifndef WS_EX_LAYOUTRTL         0x00400000",
      "!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ConfirmShow",
      "Function un.ConfirmShow ; Add add a `Delete app data` check box",
      "  ; $1 inner dialog HWND",
      "  ; $2 window DPI",
      "  ; $3 style",
      "  ; $4 x",
      "  ; $5 y",
      "  ; $6 width",
      "  ; $7 height",
      "  FindWindow $1 \"#32770\" \"\" $HWNDPARENT ; Find inner dialog",
      "  System::Call \"user32::GetDpiForWindow(p r1) i .r2\"",
      "  ${If} $(^RTL) = 1",
      "    StrCpy $3 \"${__NSD_CheckBox_EXSTYLE} | ${WS_EX_LAYOUTRTL}\"",
      "    IntOp $4 50 * $2",
      "  ${Else}",
      "    StrCpy $3 \"${__NSD_CheckBox_EXSTYLE}\"",
      "    IntOp $4 0 * $2",
      "  ${EndIf}",
      "  IntOp $5 100 * $2",
      "  IntOp $6 400 * $2",
      "  IntOp $7 25 * $2",
      "  IntOp $4 $4 / 96",
      "  IntOp $5 $5 / 96",
      "  IntOp $6 $6 / 96",
      "  IntOp $7 $7 / 96",
      "  System::Call 'user32::CreateWindowEx(i r3, w \"${__NSD_CheckBox_CLASS}\", w \"$(deleteAppData)\", i ${__NSD_CheckBox_STYLE}, i r4, i r5, i r6, i r7, p r1, i0, i0, i0) i .s'",
      "  Pop $DeleteAppDataCheckbox",
      "  SendMessage $HWNDPARENT ${WM_GETFONT} 0 0 $1",
      "  SendMessage $DeleteAppDataCheckbox ${WM_SETFONT} $1 1",
      "FunctionEnd",
      "!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.ConfirmLeave",
      "Function un.ConfirmLeave",
      "  SendMessage $DeleteAppDataCheckbox ${BM_GETCHECK} 0 0 $DeleteAppDataCheckboxState",
      "FunctionEnd",
      "!define MUI_PAGE_CUSTOMFUNCTION_PRE un.SkipIfPassive",
      "!insertmacro MUI_UNPAGE_CONFIRM",
    ].join("\n"),
    [
      "Var DeleteAppDataCheckboxState",
      "; --- Codevalanche P15 ------------------------------------------------------",
      "; MUI's uninstConfirm page and the two functions that hung off it are replaced",
      "; by un.CvPageRemove (desktop/src-tauri/installer-ui.nsh): it paints the band",
      "; every other state paints and draws the app-data switch the way the installer",
      "; draws its launch checkbox, because a classic MUI dialog cannot answer a click",
      "; and so cannot be drawn by us at all.",
      ";",
      "; The switch is still a real zero-size BS_AUTOCHECKBOX and the read below is",
      "; upstream's own un.ConfirmLeave line, moved next to the variable it writes.",
      "Function un.CvPageRemoveLeave",
      "  Call un.CvStopFocus",
      "  SendMessage $CvUnDataBox ${BM_GETCHECK} 0 0 $DeleteAppDataCheckboxState",
      "FunctionEnd",
      "UninstPage custom un.CvPageRemove un.CvPageRemoveLeave",
      "; ---------------------------------------------------------------------------",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P13 ----------------------------------------------------------------------
  // The reinstall/maintenance page is upstream's `Page custom`, so it has no MUI
  // SHOW hook to attach to. Its logic (the WiX sweep, SemverCompare) is
  // untouched; one call paints it, inserted where a SHOW hook would have run.
  // Since P22 (2026-10-12) the page is drawn only for a WiX migration, or for a
  // template rendered without the hooks (the installer preview).
  patch = applyPatch(
    text,
    "P13",
    "reinstall page painted in the brand palette without touching its logic",
    [
      "    ${NSD_SetFocus} $R2",
      "    nsDialogs::Show",
    ].join("\n"),
    [
      "    ${NSD_SetFocus} $R2",
      "    ; --- Codevalanche P13 --------------------------------------------------",
      "    Call CvStyleReinstall",
      "    ; -----------------------------------------------------------------------",
      "    nsDialogs::Show",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P14, P14b and P14c REMOVED, 2026-09-05 17:xx. They pushed "20", "80" and
  // "92" into a percentage label from three points inside Tauri's own install
  // section. MEASURED on the build they shipped in: 02-installing-3.png showed
  // "80%" beside a bar whose fill ended at 37.9% of its track, because NSIS runs
  // the section on another thread and the number could only step where a patch
  // sat while the bar moved continuously. The page now shows the bar alone while
  // the section runs (installer-ui.nsh, CvInstFilesShow), so nothing has to be
  // injected into the install section at all - three anchor comments fewer to
  // maintain across a Tauri upgrade, and no UI code on the silent path.

  // P16 ----------------------------------------------------------------------
  // The maintenance page's own Leave, which is where that page's focus timer has
  // to stop. See CvStartFocus in installer-ui.nsh for the hang this prevents; the
  // stop is guarded by a flag, so the passive path - which calls this function with
  // no dialog on screen - is unaffected.
  patch = applyPatch(
    text,
    "P16",
    "the maintenance page stops its focus timer before it leaves",
    [
      "Function PageLeaveReinstall",
      "  ${NSD_GetState} $R2 $R1",
    ].join("\n"),
    [
      "Function PageLeaveReinstall",
      "  ; --- Codevalanche P16 ----------------------------------------------------",
      "  Call CvStopFocus",
      "  ; -------------------------------------------------------------------------",
      "  ${NSD_GetState} $R2 $R1",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P12 ----------------------------------------------------------------------
  patch = applyPatch(
    text,
    "P12",
    "uninstall progress page styled and its detail log hidden",
    [
      "; 2. Uninstalling Page",
      "!insertmacro MUI_UNPAGE_INSTFILES",
    ].join("\n"),
    [
      "; 2. Uninstalling Page",
      "; --- Codevalanche P12 ------------------------------------------------------",
      "!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.CvInstFilesShow",
      "; ---------------------------------------------------------------------------",
      "!insertmacro MUI_UNPAGE_INSTFILES",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P17: success must attest the same identity that update detection reads.
  // VERSION is already the overlay version; VERSIONWITHBUILD is not a fix for
  // a stale entry. Fail closed if the write fails or immediate read-back differs.
  const registryAnchor = [
    '  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"',
    '  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"',
    '  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\\"$INSTDIR$\\""',
    '  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\\"$INSTDIR\\uninstall.exe$\\""',
  ].join("\n")
  patch = applyPatch(text, "P17", "verify uninstall identity writes before install success", registryAnchor, [
    '  ; --- Codevalanche P17 ---------------------------------------------------',
    '  Push $R7',
    '  Push $R8',
    '  Push $R9',
    '  !insertmacro SetContext',
    '  ClearErrors',
    registryAnchor,
    '  IfErrors codevalanche_registry_failed',
    '  ClearErrors',
    '  ReadRegStr $R8 SHCTX "${UNINSTKEY}" "DisplayVersion"',
    '  ReadRegStr $R9 SHCTX "${UNINSTKEY}" "InstallLocation"',
    '  ReadRegStr $R7 SHCTX "${UNINSTKEY}" "UninstallString"',
    '  IfErrors codevalanche_registry_failed',
    '  StrCmp $R8 "${VERSION}" 0 codevalanche_registry_failed',
    '  StrCmp $R9 "$\\"$INSTDIR$\\"" 0 codevalanche_registry_failed',
    '  StrCmp $R7 "$\\"$INSTDIR\\uninstall.exe$\\"" 0 codevalanche_registry_failed',
    '  !ifmacrodef codevalancheDesktopTrace',
    '    !insertmacro codevalancheDesktopTrace "registry:verified"',
    '  !endif',
    '  !ifmacrodef codevalancheDesktopFaultRegistry',
    '    !insertmacro codevalancheDesktopFaultRegistry',
    '  !endif',
    '  Goto codevalanche_registry_done',
    '  codevalanche_registry_failed:',
    '  !ifmacrodef codevalancheDesktopTrace',
    '    !insertmacro codevalancheDesktopTrace "registry:failed"',
    '  !endif',
    '  ; After the update arm point this rolls back to the installed version and',
    '  ; never returns (installer-rollback.nsh); exit 3, or 4 if incomplete.',
    '  !ifmacrodef codevalancheDesktopAbortArmed',
    '    !insertmacro codevalancheDesktopAbortArmed "registry"',
    '  !endif',
    '  MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_IDENTITY)" /SD IDOK',
    '  SetErrorLevel 2',
    '  Abort',
    '  codevalanche_registry_done:',
    '  Pop $R9',
    '  Pop $R8',
    '  Pop $R7',
    '  ; -------------------------------------------------------------------------',
  ].join("\n"))
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P24 ----------------------------------------------------------------------
  // Off unless the build asks: one solid block makes every byte after the first
  // change differ, so a small update could reuse nothing of the last installer.
  patch = applyPatch(
    text,
    "P24",
    "compress each file on its own when the build asks for small updates",
    '  SetCompressor /SOLID "{{compression}}"',
    [
      "  ; --- Codevalanche P24 ----------------------------------------------------",
      "  ; Small updates reuse the unchanged files of the previous installer, which",
      "  ; one solid block makes impossible. Read from the build's environment.",
      '  !if "$%CODEVALANCHE_INSTALLER_SEPARATE_FILES%" == "1"',
      '    SetCompressor "{{compression}}"',
      "  !else",
      '    SetCompressor /SOLID "{{compression}}"',
      "  !endif",
      "  ; -------------------------------------------------------------------------",
    ].join("\n"),
  )
  text = patch.text
  applied.push({ id: patch.id, description: patch.description })

  // P18..P22: update rollback, and no uninstall-first beside it.
  text = applyCodevalancheDesktopRollbackPatches(text, applyPatch, applied)

  // P23: the WebView2 bootstrapper, verified before it runs (CV-018).
  text = applyCodevalancheDesktopWebView2Patch(text, applyPatch, applied)

  text = localizeInstallerTemplate(text)

  const header = [
    "; GENERATED FILE - DO NOT EDIT BY HAND.",
    ";",
    "; Produced by scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs from the",
    "; pristine NSIS template embedded in the exact @tauri-apps/cli the lockfile pins.",
    "; Twenty-two named patches are applied (P1..P10, P12, P13, P15..P24); each one is",
    "; marked inline with its rationale. Re-run the generator after every CLI bump -",
    "; it fails loudly if Tauri moved or reworded any patch anchor, rather than",
    "; quietly dropping a patch. P11 and P14 are retired and their numbers are not",
    "; reused.",
    ";",
    "; P1..P5 and P17 are install-identity patches. P18..P22 are the update",
    "; rollback (desktop/src-tauri/installer-rollback.nsh) and, beside it, no",
    "; uninstall-first on the reinstall page. P23 verifies the WebView2",
    "; bootstrapper before it runs. P24 is the per-file compression small updates",
    "; need, off by default. The rest are installer",
    "; UI: the body of P6 is desktop/src-tauri/installer-ui.nsh inlined verbatim, so",
    "; edit THAT file, not this one.",
    ";",
    "; Everything not inside a `--- Codevalanche Pn ---` block is upstream Tauri.",
    ";",
    "",
  ].join("\n")

  return { text: `${header}${text}`, applied }
}

function runCli() {
  const checkOnly = process.argv.includes("--check")
  const identityIndex = process.argv.indexOf("--identity")
  const identityName = identityIndex >= 0 ? process.argv[identityIndex + 1] : "production"
  if (!["production", "rehearsal"].includes(identityName)) {
    throw new Error(`[tauri-nsis-template] invalid --identity:${identityName}`)
  }
  if (checkOnly && identityName !== "production") {
    throw new Error("[tauri-nsis-template] --check only applies to the production template")
  }
  const outputIndex = process.argv.indexOf("--output")
  const output = outputIndex >= 0 ? path.resolve(process.argv[outputIndex + 1]) : OUTPUT
  if (identityName === "rehearsal" && path.resolve(output) === path.resolve(OUTPUT)) {
    // A rehearsal template must never overwrite the committed production one —
    // that is how a scratch uninstall GUID reaches a real release.
    throw new Error("[tauri-nsis-template] a rehearsal template must be written to its own --output path")
  }
  const identity = identityName === "rehearsal"
    ? CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY
    : CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY

  const pristine = extractPristineTauriNsisTemplate()
  const built = buildCodevalancheDesktopTauriNsisTemplate(pristine.text, identity)
  const outputSha256 = crypto.createHash("sha256").update(built.text, "utf8").digest("hex")

  console.log(`[tauri-nsis-template] identity: ${identityName} (uninstall key ${identity.uninstallKeyGuid})`)
  console.log(`[tauri-nsis-template] pristine: ${pristine.rawBytes} bytes sha256=${pristine.sha256}`)
  for (const patch of built.applied) console.log(`[tauri-nsis-template] applied ${patch.id}: ${patch.description}`)
  console.log(`[tauri-nsis-template] output: ${built.text.length} bytes sha256=${outputSha256}`)

  if (checkOnly) {
    if (!existsSync(OUTPUT)) throw new Error(`[tauri-nsis-template] missing: ${OUTPUT}`)
    const current = readFileSync(OUTPUT, "utf8").replace(/\r\n/gu, "\n")
    if (current !== built.text) {
      throw new Error(
        `[tauri-nsis-template] ${OUTPUT} is stale — re-run this generator without --check`,
      )
    }
    console.log("[tauri-nsis-template] check: up to date")
    return
  }

  mkdirSync(path.dirname(output), { recursive: true })
  writeFileSync(output, built.text, "utf8")
  console.log(`[tauri-nsis-template] wrote ${output}`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
