; GENERATED FILE - DO NOT EDIT BY HAND.
;
; Produced by scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs from the
; pristine NSIS template embedded in the exact @tauri-apps/cli the lockfile pins.
; Twenty-two named patches are applied (P1..P10, P12, P13, P15..P24); each one is
; marked inline with its rationale. Re-run the generator after every CLI bump -
; it fails loudly if Tauri moved or reworded any patch anchor, rather than
; quietly dropping a patch. P11 and P14 are retired and their numbers are not
; reused.
;
; P1..P5 and P17 are install-identity patches. P18..P22 are the update
; rollback (desktop/src-tauri/installer-rollback.nsh) and, beside it, no
; uninstall-first on the reinstall page. P23 verifies the WebView2
; bootstrapper before it runs. P24 is the per-file compression small updates
; need, off by default. The rest are installer
; UI: the body of P6 is desktop/src-tauri/installer-ui.nsh inlined verbatim, so
; edit THAT file, not this one.
;
; Everything not inside a `--- Codevalanche Pn ---` block is upstream Tauri.
;
Unicode true
; --- Codevalanche P18 ------------------------------------------------------
; Upstream leaves AllowSkipFiles ON, so a File that cannot be written is
; skipped silently and a /S install exits 0 with the file missing. Off: the
; install aborts, and installer-rollback.nsh restores the previous version.
AllowSkipFiles off
; ---------------------------------------------------------------------------
ManifestDPIAware true
; Add in `dpiAwareness` `PerMonitorV2` to manifest for Windows 10 1607+ (note this should not affect lower versions since they should be able to ignore this and pick up `dpiAware` `true` set by `ManifestDPIAware true`)
; Currently undocumented on NSIS's website but is in the Docs folder of source tree, see
; https://github.com/kichik/nsis/blob/5fc0b87b819a9eec006df4967d08e522ddd651c9/Docs/src/attributes.but#L286-L300
; https://github.com/tauri-apps/tauri/pull/10106
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  ; --- Codevalanche P24 ----------------------------------------------------
  ; Small updates reuse the unchanged files of the previous installer, which
  ; one solid block makes impossible. Read from the build's environment.
  !if "$%CODEVALANCHE_INSTALLER_SEPARATE_FILES%" == "1"
    SetCompressor "{{compression}}"
  !else
    SetCompressor /SOLID "{{compression}}"
  !endif
  ; -------------------------------------------------------------------------
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{/if}}

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "utils.nsh"
!include "FileAssociation.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"
!include "StrFunc.nsh"
${StrCase}
${StrLoc}

; --- Codevalanche P5 -------------------------------------------------------
; The hooks' registry-repair macro hands these to a helper that WRITES the
; uninstall entry. They were hardcoded to the production GUID inside the hooks
; file, which meant a REHEARSAL installer built with a scratch identity would
; still have repointed the owner's real Apps-&-Features entry at a scratch
; directory. Caught before any install ran. The identity now travels with the
; template, so it cannot be half-applied.
!define CODEVALANCHE_DESKTOP_APP_GUID "ea2317f8-f722-5812-9850-4dffeedd924d"
!define CODEVALANCHE_DESKTOP_INSTALL_REGISTRY_KEY "Software\ea2317f8-f722-5812-9850-4dffeedd924d"
!define CODEVALANCHE_DESKTOP_DEFAULT_INSTALL_PATH "$LOCALAPPDATA\Programs\Codevalanche"
; ---------------------------------------------------------------------------

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

!define WEBVIEW2APPGUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ADDITIONALPLUGINSPATH "{{additional_plugins_path}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define DISPLAYLANGUAGESELECTOR "{{display_language_selector}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
; --- Codevalanche P1 -------------------------------------------------------
; The shipped Windows product registers under electron-builder's UUIDv5 of the
; appId `com.creator.desktop`, NOT under the product name. Measured 2026-08-30:
;   HKCU\...\Uninstall\ea2317f8-f722-5812-9850-4dffeedd924d
;   DisplayName "Creator Desktop", DisplayVersion 0.1.32, InstallLocation empty
; Tauri reads this key to detect an existing installation. Pointing it at the
; product name would make every existing install invisible to this installer,
; which then installs beside it instead of upgrading it.
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ea2317f8-f722-5812-9850-4dffeedd924d"
; ---------------------------------------------------------------------------
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"
!define STARTMENUFOLDER "{{start_menu_folder}}"

Var PassiveMode
Var UpdateMode
Var NoShortcutMode
Var WixMode
Var OldMainBinaryName

Name "${PRODUCTNAME}"
BrandingText "${COPYRIGHT}"
OutFile "${OUTFILE}"

; We don't actually use this value as default install path,
; it's just for nsis to append the product name folder in the directory selector
; https://nsis.sourceforge.io/Reference/InstallDir
!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

# additional plugins
!addplugindir "${ADDITIONALPLUGINSPATH}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; Handle install mode, `perUser`, `perMachine` or `both`
!if "${INSTALLMODE}" == "perMachine"
  RequestExecutionLevel admin
!endif

!if "${INSTALLMODE}" == "currentUser"
  RequestExecutionLevel user
!endif

!if "${INSTALLMODE}" == "both"
  !define MULTIUSER_MUI
  !define MULTIUSER_INSTALLMODE_INSTDIR "${PRODUCTNAME}"
  !define MULTIUSER_INSTALLMODE_COMMANDLINE
  !if "${ARCH}" == "x64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !else if "${ARCH}" == "arm64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !endif
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_KEY "${UNINSTKEY}"
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_VALUENAME "CurrentUser"
  !define MULTIUSER_INSTALLMODEPAGE_SHOWUSERNAME
  !define MULTIUSER_INSTALLMODE_FUNCTION RestorePreviousInstallLocation
  !define MULTIUSER_EXECUTIONLEVEL Highest
  !include MultiUser.nsh
!endif

; Installer icon
!if "${INSTALLERICON}" != ""
  !define MUI_ICON "${INSTALLERICON}"
!endif

; Installer sidebar image
!if "${SIDEBARIMAGE}" != ""
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"
!endif

; Enable header images for installer and uninstaller pages when either image is configured.
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!else if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!endif

; Installer header image
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"
!endif

; Uninstaller header image
!if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_UNBITMAP "${UNINSTALLERHEADERIMAGE}"
!endif

; Uninstaller icon
!if "${UNINSTALLERICON}" != ""
  !define MUI_UNICON "${UNINSTALLERICON}"
!endif

; Define registry key to store installer language
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${MANUPRODUCTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

; --- Codevalanche P6 begin -------------------------------------------------
; Inlined verbatim from desktop/src-tauri/installer-ui.nsh. Edit THAT file and
; re-run scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs; `--check`
; fails when the two drift.
; Codevalanche installer UI.
;
; This file is the SOURCE of the installer's look. It is not `!include`d by the
; template: `${__FILEDIR__}` inside a rendered template points at Tauri's build
; output directory, not at this source tree (the same trap P4 documents), so the
; template must stay machine-independent. The generator therefore INLINES this
; file into desktop/src-tauri/installer-template.nsi as patch P6, between marker
; comments, and `--check` fails when the two drift. Edit this file, re-run
; `node scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs`, commit both.
;
; WHAT IS REPLACED AND WHAT IS NOT.
;
; The install SECTION, the hooks, the process authority, the registry repair,
; the install-root length guard and the silent path (`Setup.exe /S`) are
; untouched by this file. NSIS creates no window in silent mode, so `.onGUIInit`
; and every page function below is dead code on the path the owner's install
; task uses. Only the PRESENTATION changes.
;
; THE ONE PAGE, 2026-09-05 15:10. The owner rejected the previous build outright
; ("nu se vad butoanele, checkboxes, totul arata stricat") and sent a reference
; concept. BRAND-SPEC-20260905 section 9 turned that concept into a spec and it
; replaces section 5's dark sidebar wizard. What it asks for, and what is here:
;
;   ONE page carries everything and only changes STATE. There is no welcome
;   page, no header band, no wizard chrome, no Back, no Next, no footer strip.
;   The BRAND HALF of the page - wordmark, tagline, three fact rows, the hero -
;   is built ONCE on the outer dialog in CvGuiInit and is never recreated, so it
;   cannot flicker or drift between states. The STATE HALF - the detail line,
;   the install-location card, then the state line with its percentage and the
;   progress bar, then the launch checkbox in the action row (that order, top to
;   bottom: the owner asked on 2026-09-08 for the location block ABOVE the
;   progress area) - is a band whose rectangle is computed once (CvLayout) and
;   painted identically by every page that shows it: the custom options page,
;   MUI's InstFiles page, the custom finish page and both uninstaller pages.
;
;   Why a band and not one dialog: NSIS cannot run the install section inside a
;   custom page, and only a nsDialogs page can answer a click (NSIS's outer
;   dialog proc acts on WM_COMMAND from ids 1/2/3 and nothing else, which is
;   what defeated the 2026-09-05 attempt to give a static a button's id). So the
;   interactive controls have to live on whatever dialog is current, and the way
;   to make the page "not change shape" is to give every page the same
;   rectangle and the same painting code. CV_BAND_STATICS is that code; it uses
;   raw CreateWindowEx and device pixels, so it works unchanged on a nsDialogs
;   page and on MUI's classic InstFiles and uninstConfirm dialogs.
;
;   THE PROGRESS ROW IS HIDDEN UNTIL INSTALL (owner, 2026-09-08). In the ready
;   state the band shows the sentence and the card only. The state line, the
;   percentage and the bar are still CREATED - so the ready page and the
;   installing page have the same layout to the pixel - but CV_PROGRESS_ROW hides
;   them right after they are built, and CvPageOptionsLeave shows them, reading
;   "Ready to install" and 0% over an empty bar, the moment the Install press is
;   accepted; MUI's InstFiles page then paints the same rows as "Installing".
;
;   LIGHT canvas. Section 3's light palette, section 9's layout. Everything -
;   outer dialog, band, buttons, card, field, checkbox, title bar - is on the
;   same surface family. The DWM caption is forced LIGHT for the same reason the
;   old build forced it dark: a light body under a dark caption is the same
;   "two surfaces" defect one storey up.
;
;   BORDERS. One border colour, CV_LINE `#7E878B`, which is section 9's own value
;   for the controls inside the card. MEASURED it is 3.67:1 on `#FFFFFF` and
;   3.47:1 on `#F7F9FA`, so every control boundary on either surface clears
;   section 8's 3:1 floor with one token. The CARD's own edge uses it too, rather
;   than section 9's decorative `#E2E6EE`: white on `#F7F9FA` is 1.05:1 and an
;   `#E2E6EE` separator is 1.18:1 on the canvas, which is exactly the
;   adjacent-surface case the owner called out at 15:00 - "either a tonal step of
;   at least 1.5:1 between the two fills, or a 1px separator at least 3:1 against
;   both". The deviation is deliberate and recorded in the receipt.
;
;   The primary button is a DEEP-CYAN chip, CV_ACCENT fill with white text -
;   section 9 as amended at 15:40, because a mint fill on white has a 1.4:1 edge
;   and disappears. `#10373A` on `#F7F9FA` is 12.2:1 as a boundary and 12.9:1 as
;   a text pair.
;
;   THE FOCUS RING IS `#10373A`, section 9's own value, and it is drawn as TWO
;   rings so that it is visible against a chip of the same colour: a white ring
;   just inside the chip's edge (12.9:1 on the accent) and an accent ring just
;   outside it (12.2:1 on the canvas). The 2026-09-05 16:xx build rang the chip in
;   mint instead; MEASURED on that build's own screenshot, mint against the canvas
;   is 1.32:1 - a focus indicator under section 8's 3:1 floor. Mint is not used by
;   this page at all: section 9 gives it to hover, and a Win32 static has no hover
;   state without a window procedure NSIS cannot host.
;
; STILL NOT RIGHT (recorded, not hidden):
;   - There is NO percentage while the section runs. NSIS runs the install
;     section on its own thread and no NSIS code can run periodically while it
;     does, so a number set from the section is a number that goes stale: the
;     2026-09-05 16:xx build wrote "80%" beside a bar its own screenshot measured
;     at 37.9% of its width. Two indicators eight logical pixels apart that
;     disagree by 42 points are worse than one, so the percentage cell is EMPTY
;     on the installing and removing states and the bar - which is NSIS's own,
;     continuous and byte-accurate - is the only progress indicator there. The
;     cell reads 0% at the moment the row first appears (the Install press, see
;     CV_PROGRESS_ROW) and 100% when it is done, both of which the bar agrees
;     with.
;   - The uninstaller's "delete app data" checkbox stays a real themed
;     BS_AUTOCHECKBOX, so its tick is the system accent. It is the switch that
;     deletes the user's data and un.ConfirmLeave reads it with BM_GETCHECK, so
;     it is not redrawn by anything here.

; --- palette ----------------------------------------------------------------
; BRAND-SPEC-20260905 section 3 (light) and section 9. Win32 has no alpha, so
; every value below is already resolved against the surface it sits on.
; Kept in lockstep with CODEVALANCHE_INSTALLER_LIGHT_PALETTE in
; scripts/generate-codevalanche-installer-hero-assets.mjs;
; tests/codevalanche-installer-ui.test.mts pins the two together.
!define CV_BG "F7F9FA"          ; window canvas
!define CV_CARD "FFFFFF"        ; card and field fill
; The progress track. Section 9 names #E2E6EE; MEASURED on the rendered pixels
; that is 2.93:1 against the CV_LINE frame which gives the bar its boundary - the
; track and its own border under section 8's 3:1 floor, while every other control
; on the page clears it. #EDEFF5 is 3.19:1 against the frame and 11.2:1 against
; the accent fill, so both of the bar's edges read. Third deliberate deviation
; from section 9's literal values, recorded in the receipt with the numbers.
!define CV_TRACK "EDEFF5"       ; progress track
; One border colour for every control boundary. See the BORDERS note above for
; why section 9's #C9D1D9 / #A6B1C7 are not used.
!define CV_LINE "7E878B"
!define CV_INK "0C1518"
!define CV_MUTED "45565E"
!define CV_ACCENT "10373A"      ; deep cyan: primary fill, accent text, outlines, bar fill
!define CV_ON_ACCENT "FFFFFF"   ; text and the check glyph on a CV_ACCENT fill (12.9:1)
!define CV_DANGER "A32619"      ; error text on the light canvas (6.98:1)
; The same colours as COLORREFs (0x00BBGGRR), for the Win32 messages that take
; one rather than an NSIS colour string.
!define CV_BGR_ACCENT 0x3A3710
!define CV_BGR_TRACK 0xF5EFED
; PBM_SETBARCOLOR is already defined by WinMessages.nsh; PBM_SETBKCOLOR is not.
!define /ifndef PBM_SETBARCOLOR 0x0409
!define /ifndef CV_EM_SETSEL 0x00B1
!define /ifndef PBM_SETBKCOLOR 0x2001

; --- geometry, in logical (96-DPI) pixels -----------------------------------
; BRAND-SPEC section 9 names a 640-px window; the 2026-09-05 build made it 700 so
; that more of the 360-px hero would fit above the band. On 2026-09-08 the owner
; asked for the opposite trade - the lower section sat under a dead gap below the
; fact rows and read as a second block - so the window is 660: the band is
; anchored to the bottom edge, so it moves up by the 40 px the window gives up,
; and the hero, clipped to the room the band leaves (CvBuildBrand), gives up the
; same 40 px plus the 12 px the reordered band grew by. Compaction over hero
; size, on the owner's call.
!define CV_WIN_W 960
!define CV_WIN_H 660
; NSIS's classic modern.exe shell measures 499x358 logical; these are the deltas
; that land on CV_WIN_W x CV_WIN_H.
!define CV_GROW_W 461
!define CV_GROW_H 302

!define CV_PAD 56               ; page gutter, section 9's "from x = 56"
!define CV_COL_W 440            ; the left column's width
!define CV_HERO 360             ; the hero's box
!define CV_BTN_W 168
!define CV_BTN_H 40
!define CV_BOTTOM 28            ; margin under the action row
!define CV_BOX 20               ; checkbox, section 8's 20-px floor
!define CV_CARD_H 104
!define CV_BAR_H 10
!define CV_STATE_H 24
!define CV_DETAIL_H 18
!define CV_CARD_PAD 20
!define CV_CHANGE_W 88
!define CV_PCT_W 96
; The install-location field's BOX (border, focus ring, the Change chip beside
; it) and the EDIT inside it. A single-line Win32 EDIT top-aligns its text, so an
; edit the full height of the box shows the path along its upper edge (owner,
; 2026-09-08); the edit is therefore one text line tall - 22 px carries 15-px
; Segoe UI with its descenders - and is centred in the box by CvPageOptions.
!define CV_FIELD_H 44
!define CV_FIELD_TEXT_H 22

; --- copy -------------------------------------------------------------------
; Labels resolve at runtime after NSIS selects the Windows UI language.
; --- MUI interface settings -------------------------------------------------
; Read by MUI_INTERFACE / MUI_GUIINIT_OUTERDIALOG, which run when the first
; MUI_PAGE_* macro is inserted - below this point, so these take effect.
!define MUI_BGCOLOR "${CV_BG}"
!define MUI_TEXTCOLOR "${CV_INK}"
!define MUI_CUSTOMFUNCTION_GUIINIT CvGuiInit
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.CvGuiInit

; One line, the whole installer: NSIS patches this font into every dialog
; template it creates, and MUI's own CreateFont calls read it back as $(^Font).
SetFont "Segoe UI" 9

; The classic scrolling detail log is the single loudest "year 2000" tell. NSIS
; still records every DetailPrint; `nevershow` only removes the list view and the
; "Show details" button. A build that needs the log back for debugging flips
; these two lines to `show`.
ShowInstDetails nevershow
ShowUninstDetails nevershow

; --- state ------------------------------------------------------------------
Var CvFontWord
Var CvFontTag
Var CvFontFact
Var CvFontState
Var CvFontBody
Var CvFontSmall
Var CvFontBtn
Var CvFontTick
Var CvRect
Var CvDX
Var CvDY
Var CvDpi
; The DPI NSIS itself uses when it turns a CreateFont point size into pixels:
; GetDeviceCaps(LOGPIXELSY) on the screen DC. It equals $CvDpi on every real run;
; the two only differ under CV_FORCE_DPI, and CV_FONT keeps the type in step with
; the layout when they do.
Var CvSysDpi
Var CvRingPx
Var CvArgHwnd
Var CvArgFlags
Var CvClientW
Var CvClientH
Var CvHeroBmp
Var CvDesktopShortcut
Var CvLaunchAtFinish
Var CvDlg
Var CvDirField
Var CvDirError
Var CvSizeText
; Upstream's "delete app data" checkbox, handed to un.CvConfirmStyle in $2. It
; gets a variable of its own because CV_BAND_STATICS clobbers every numbered and
; R register - MEASURED 2026-09-05: stashed in $R9 it became an integer by the
; time the code moved it, and the SetWindowPos that followed aimed at a bogus
; handle while the real checkbox stayed at upstream's coordinates, half off the
; left edge of the band.
Var CvUnDataBox
; --- the computed layout, in DEVICE pixels ----------------------------------
; Every rectangle on the page comes from these and nothing else, which is what
; makes "the same layout painted identically" checkable rather than asserted.
Var CvPad
Var CvBtnX
Var CvBtnY
Var CvBtnW
Var CvBtnH
Var CvBoxX
Var CvBoxY
Var CvBoxS
Var CvCardX
Var CvCardY
Var CvCardW
Var CvCardH
Var CvBarY
Var CvBarH
Var CvBarW
Var CvDetailY
Var CvStateY
Var CvBandY
Var CvBandH
Var CvPctX
Var CvPctW
Var CvFieldX
Var CvFieldY
Var CvFieldW
Var CvFieldH
Var CvChangeX
Var CvChangeW
Var CvCell2X
; Handles of the band controls that carry state, on whatever dialog is current.
Var CvStateLbl
Var CvPctLbl
Var CvDetailLbl
Var CvBar
; The bar's CV_LINE frame. It has a variable because CV_PROGRESS_ROW hides and
; shows it together with the bar, the state line and the percentage.
Var CvBarEdge
Var CvBoxFace
; The checkbox's BORDER static. It needs a variable of its own because it is also
; the checkbox's FOCUS RING, and CvFocusPoll repaints whatever it is handed.
; MEASURED 2026-09-05 (the verifier's histogram of installer-redesign-proof/
; 01-ready.png over the 40x40 box: #7e878b x1540, #10373a x0, #ffffff x0, against
; #10373a x964 / #ffffff x60 on 02-installing-3.png): CV_HIT was handed the box's
; FACE as its ring, so the first time the focus moved CvFocusPoll's "not focused"
; branch painted the TICK's own window flat CV_LINE - a grey block where the
; checked box should be, on the two nsDialogs pages and nowhere else. The ring is
; the edge; the face is only ever painted by CV_CHECK_PAINT.
Var CvBoxEdge
; The checkbox row's LABEL static, captured because a page can need to set its
; text after the band is built: the uninstaller's removal page carries upstream's
; localized $(deleteAppData) there.
Var CvBoxLbl
; The uninstaller's 'delete the application data' switch, and the check state it
; reports. The switch is a REAL zero-size BS_AUTOCHECKBOX and $CvUnDataState is
; only ever a copy of its BM_GETCHECK, never a second source of truth.
Var CvUnDataState
; The maintenance page's two choices: upstream's own radio buttons, the marks
; drawn over them, and the row rectangle each mark is laid out from.
Var CvRadio1
Var CvRadio2
Var CvRadioEdge1
Var CvRadioEdge2
Var CvRadioFace1
Var CvRadioFace2
Var CvRadioState
Var CvRowY
Var CvRowText
Var CvRowOn
; Upstream's registers, saved across the painting of the maintenance page. See
; CvStyleReinstall for why: PageLeaveReinstall reads $R0 and $R2 AFTER the page
; closes and every drawing macro here clobbers $R0-$R9.
Var CvSaveR0
Var CvSaveR1
Var CvSaveR2
Var CvSaveR3
Var CvSaveR4
; Focus. Owner-draw buttons draw no focus ring of their own (nobody answers their
; WM_DRAWITEM, because NSIS cannot host a window procedure), so the ring is the
; EDGE static behind each chip, repainted by CvFocusPoll - a nsDialogs timer
; callback that watches GetFocus.
Var CvFace1
Var CvFace2
Var CvEdge1
Var CvEdge2
; The chip's middle ring. Unfocused it is the chip's own fill and invisible;
; focused it is WHITE, between the accent face and the accent outer ring.
Var CvInner1
Var CvInner2
Var CvArgNext
Var CvArgCancel
Var CvFocusLast
Var CvFocusTimer
Var CvFocusN
Var CvFocusC1
Var CvFocusC2
Var CvFocusC3
Var CvFocusC4
Var CvFocusE1
Var CvFocusE2
Var CvFocusE3
Var CvFocusE4

; Which edges of a control follow the resize. The combinations are spelled out
; as their own constants because `StrCpy $var ${A}|${B}` is a STRING copy - it
; stores the three characters "1|2", and NSIS then reads that back as 1.
!define CV_ADJ_X 1
!define CV_ADJ_Y 2
!define CV_ADJ_W 4
!define CV_ADJ_H 8
!define CV_ADJ_XY 3
!define CV_ADJ_YW 6
!define CV_ADJ_WH 12
!define CV_SWP_NOZORDER 0x0004
!define CV_SWP_FRAMECHANGED 0x0027   ; NOSIZE|NOMOVE|NOZORDER|FRAMECHANGED
!define CV_GWL_STYLE -16
!define CV_GWL_EXSTYLE -20
!define CV_WS_EX_CLIENTEDGE 0x00000200
!define CV_WS_CLIPSIBLINGS 0x04000000
!define CV_WS_CLIPCHILDREN 0x02000000
; EVERY control on this page carries WS_CLIPSIBLINGS (0x04000000). MEASURED
; 2026-09-05: without it, a page of overlapping statics paints in an order that is
; neither creation order nor z-order - the first screenshot of this layout showed
; the install-location field, the Change chip and the progress bar as three flat
; #7E878B rectangles (their BORDER static, created before them) while the card,
; built the same way, painted correctly. WS_CLIPSIBLINGS makes each window clip
; the area of every sibling above it in the z-order, so the top of the stack wins,
; deterministically, and SetWindowPos(HWND_TOP) means what it says.
;
; WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | SS_BITMAP, for the hero.
!define CV_MARK_STYLE 0x5400000E
!define CV_BS_OWNERDRAW 11
; WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS, plus the alignment bits each static
; needs.
!define CV_ST_LEFT   0x54000000
!define CV_ST_RIGHT  0x54000002
; SS_CENTER | SS_CENTERIMAGE, for a chip's caption.
!define CV_ST_CHIP   0x54000201
; SS_CENTERIMAGE alone, for a label that has to sit on a box's centre line.
!define CV_SS_CENTERIMAGE 0x00000200
; The low four bits of a BUTTON's style are its type; BS_OWNERDRAW is 11.
!define CV_BS_TYPE_MASK 16
; The chips that stand in for the two live pushbuttons. The BUTTONS keep NSIS's
; own ids (IDOK, IDCANCEL) - see CV_FAKE_BUTTON for why the first attempt at
; giving the ids to the statics failed - so the chip edges need ids of their own
; to be readable in a window tree.
!define CV_EDGE_ID_BASE 1700

; The hero rasters. `${SIDEBARIMAGE}` is the path Tauri (and the preview harness)
; hands the template for `bundle.windows.nsis.sidebarImage`; the wizard sidebar
; is gone, so that slot now carries the hero. The 2x file beside it is derived at
; COMPILE time - `!searchreplace` is the only string operation available to a
; `File` command's argument, and `File` needs a literal path.
!searchreplace CV_HERO_IMAGE "${SIDEBARIMAGE}" "installerHero.bmp" "installerHero-2x.bmp"

; Logical pixels -> device pixels. Declared before anything uses it because NSIS
; resolves macros in source order.
!macro CV_PX_ VAR LOGICAL
  IntOp ${VAR} ${LOGICAL} * $CvDpi
  IntOp ${VAR} ${VAR} / 96
!macroend
!define CV_PX `!insertmacro CV_PX_`

; One font, sized for $CvDpi rather than for the screen DC. NSIS turns a
; CreateFont point size into pixels with the SCREEN's LOGPIXELSY, which is right
; on every real run ($CvDpi is that same number) and wrong the moment the two are
; made to differ - which is exactly what CV_FORCE_DPI does when the preview is
; asked to render a display scale this machine is not set to. Scaling the point
; size by $CvDpi/$CvSysDpi keeps the type in the same proportion to the boxes at
; any simulated scale, so a 125% screenshot shows real 125% text in real 125%
; rectangles instead of 100% text in 125% boxes.
!macro CV_FONT_ VAR FACE PT WEIGHT
  IntOp $9 ${PT} * $CvDpi
  IntOp $9 $9 / $CvSysDpi
  CreateFont ${VAR} "${FACE}" "$9" "${WEIGHT}"
!macroend
!define CV_FONT `!insertmacro CV_FONT_`

; Convenience: look a control up on the outer dialog and adjust it.
!macro CV_ADJUST UN ID FLAGS
  GetDlgItem $CvArgHwnd $HWNDPARENT ${ID}
  StrCpy $CvArgFlags ${FLAGS}
  Call ${UN}CvAdjustCtl
!macroend

; Hide one control of the outer dialog for the life of the window.
!macro CV_KILL ID
  GetDlgItem $0 $HWNDPARENT ${ID}
  ${If} $0 <> 0
    ShowWindow $0 ${SW_HIDE}
  ${EndIf}
!macroend

; Raises one control to the top of its parent's z-order. Controls are painted in
; creation order from the BOTTOM up, so anything created after a filled static
; that overlaps it is painted UNDER that static and disappears until something
; forces a repaint.
!macro CV_RAISE HWND
  ; HWND_TOP = 0; SWP_NOSIZE|SWP_NOMOVE = 3.
  System::Call "user32::SetWindowPos(p ${HWND}, p 0, i 0, i 0, i 0, i 0, i 3)"
!macroend

; One raw static, in DEVICE pixels, on any dialog. This is the primitive the
; whole band is built from: it works unchanged on a nsDialogs page and on MUI's
; classic InstFiles and uninstConfirm dialogs, which is what lets one piece of
; code paint every state identically. PARENT is an HWND, X/Y/W/H are variables or
; literals in device pixels, FG/BG are compile-time colours (SetCtlColors needs
; them so), FONT is a $CvFont* variable or "" to leave the dialog font.
!macro CV_STATIC PARENT X Y W H STYLE TEXT FG BG FONT OUT
  System::Call 'user32::CreateWindowEx(i 0, w "STATIC", w "${TEXT}", i ${STYLE}, i ${X}, i ${Y}, i ${W}, i ${H}, p ${PARENT}, i 0, i 0, i 0) p .s'
  Pop ${OUT}
  ; EVERY window is raised to the top of the z-order the moment it is created, so
  ; that z-order IS creation order with the newest on top - deterministically,
  ; whatever the default insertion point turns out to be. MEASURED 2026-09-05:
  ; without this, adding a raise to one control (the card's fill) made the three
  ; labels created after it disappear, and without the raise the border static of
  ; the install-location field painted over the field. With every window raised
  ; and every window carrying WS_CLIPSIBLINGS, the stack is exactly the order the
  ; code reads in.
  !insertmacro CV_RAISE ${OUT}
  SetCtlColors ${OUT} "${FG}" "${BG}"
  !if "${FONT}" != ""
    SendMessage ${OUT} ${WM_SETFONT} ${FONT} 1
  !endif
!macroend

; A bordered box: a CV_LINE static at the full rectangle with a fill static inset
; by $CvRingPx on top of it. Two windows, because a Win32 static has no border
; colour of its own and a themed frame is the light 1-px etched line the owner
; rejected. ${OUTEDGE} is the border (and, where the control is focusable, its
; focus ring); ${OUTFACE} is the fill. Clobbers $8-$9 and $R4-$R7.
!macro CV_BOXED PARENT X Y W H FILL FG OUTEDGE OUTFACE
  !insertmacro CV_STATIC ${PARENT} ${X} ${Y} ${W} ${H} ${CV_ST_LEFT} "" "${CV_LINE}" "${CV_LINE}" "" ${OUTEDGE}
  IntOp $R7 ${X} + $CvRingPx
  IntOp $R6 ${Y} + $CvRingPx
  IntOp $R5 $CvRingPx + $CvRingPx
  IntOp $R4 ${W} - $R5
  IntOp $R5 ${H} - $R5
  !insertmacro CV_STATIC ${PARENT} $R7 $R6 $R4 $R5 ${CV_ST_CHIP} "" "${FG}" "${FILL}" "" ${OUTFACE}
  ; The face is created after the edge, so it is already above it; the explicit
  ; raise is what keeps that true when the pair is rebuilt over an older stack.
  !insertmacro CV_RAISE ${OUTFACE}
!macroend

; Re-skins one native pushbutton: a flat two-static chip underneath it, and the
; button itself turned into an owner-draw window nobody draws, so the chip shows
; through while the BUTTON keeps the control id, the click, the keyboard and
; every ShowWindow/EnableWindow NSIS aims at it. Clobbers $0-$9.
;
; MEASURED, 2026-09-05, and the reason it is built this way. The first attempt
; gave the statics NSIS's own ids and hid the buttons, on the theory that a
; static with SS_NOTIFY posts WM_COMMAND(id, STN_CLICKED=0), which is the same
; message a pushbutton posts with BN_CLICKED=0. The window tree came out exactly
; as designed and NOTHING advanced the page - not a real mouse click, not
; SendMessage(WM_COMMAND, 1, chip), not PostMessage - while BM_CLICK on a real
; pushbutton had advanced it minutes earlier on the same shell. NSIS's outer
; dialog does not act on WM_COMMAND unless the sender is its own pushbutton. So
; the pushbutton stays and is made invisible instead: BS_OWNERDRAW makes Windows
; send WM_DRAWITEM to the parent, NSIS's dialog proc ignores WM_DRAWITEM, and the
; button paints only the brush the parent returns for WM_CTLCOLORBTN. It does not
; touch hit-testing, focus or notifications.
;
; The button is MOVED to the action row first: the chip is drawn at the button's
; rectangle, so that rectangle has to be the one the layout wants.
!macro CV_FAKE_BUTTON ID FACEVAR INNERVAR EDGEVAR FILLC TEXTC EDGEC
  GetDlgItem $0 $HWNDPARENT ${ID}
  ${If} $0 <> 0
    System::Call "user32::SetWindowPos(p $0, p 0, i $CvBtnX, i $CvBtnY, i $CvBtnW, i $CvBtnH, i ${CV_SWP_NOZORDER})"
    ; The edge is $CvRingPx LARGER than the button on every side and pushed to
    ; the bottom of the z-order, so the border it draws is never under the
    ; button. It is ALSO the focus ring: CvFocusPoll recolours it when the button
    ; takes the keyboard. Two logical pixels, so it survives a 200% display.
    IntOp $5 $CvBtnX - $CvRingPx
    IntOp $6 $CvBtnY - $CvRingPx
    IntOp $7 $CvRingPx + $CvRingPx
    IntOp $8 $CvBtnH + $7
    IntOp $7 $CvBtnW + $7
    IntOp $9 ${CV_EDGE_ID_BASE} + ${ID}
    System::Call 'user32::CreateWindowEx(i 0, w "STATIC", w "", i ${CV_ST_CHIP}, i $5, i $6, i $7, i $8, p $HWNDPARENT, i $9, i 0, i 0) p .s'
    Pop ${EDGEVAR}
    ; The edge carries the label too, in the same colours. When the face paints
    ; the edge is a border around it; when the face does not (the uninstaller did
    ; that once - measured 2026-09-05, its buttons ignored every SetWindowPos and
    ; SetWindowLong this macro makes) the edge is what the user reads, so the
    ; button is never a blank coloured rectangle.
    SetCtlColors ${EDGEVAR} "${TEXTC}" "${EDGEC}"
    SendMessage ${EDGEVAR} ${WM_SETFONT} $CvFontBtn 1
    ; HWND_BOTTOM = 1; SWP_NOSIZE|SWP_NOMOVE = 3.
    System::Call "user32::SetWindowPos(p ${EDGEVAR}, p 1, i 0, i 0, i 0, i 0, i 3)"
    ; The button itself: owner-draw, so Windows asks the parent to paint it and
    ; NSIS - which ignores WM_DRAWITEM - paints nothing. Without the owner-draw
    ; bit the button paints the system face over everything, which is exactly the
    ; "classic white buttons" the owner rejected.
    System::Call "user32::GetWindowLongW(p $0, i ${CV_GWL_STYLE}) i .r5"
    IntOp $6 $5 % 16
    IntOp $5 $5 - $6
    IntOp $5 $5 + ${CV_BS_OWNERDRAW}
    ; WS_CLIPSIBLINGS as well, or the button paints its brush over the face that
    ; sits on top of it.
    IntOp $6 $5 & ${CV_WS_CLIPSIBLINGS}
    ${If} $6 = 0
      IntOp $5 $5 + ${CV_WS_CLIPSIBLINGS}
    ${EndIf}
    IntOp $6 $5 & ${CV_WS_CLIPCHILDREN}
    ${If} $6 = 0
      IntOp $5 $5 + ${CV_WS_CLIPCHILDREN}
    ${EndIf}
    System::Call "user32::SetWindowLongW(p $0, i ${CV_GWL_STYLE}, i $5)"
    SetCtlColors $0 "${TEXTC}" "${FILLC}"
    ; The face carries the label and is a SIBLING at the button's own rectangle,
    ; raised above the edge. A static parented to the button NEVER PAINTS: the
    ; pass-1 verifier's own histogram proved it - the Cancel chip was 8942 px of
    ; the edge's colour and not one pixel of the face's. It deliberately does NOT
    ; get SS_NOTIFY: a static without it answers WM_NCHITTEST with HTTRANSPARENT,
    ; so the click falls through to the button underneath and NSIS's page flow
    ; runs exactly as it always did.
    ; The MIDDLE ring, at the button's own rectangle, and the FACE inset inside
    ; it by one ring. Unfocused both are the chip's fill and the chip reads as one
    ; solid block; focused the middle ring turns white and the outer edge turns
    ; accent, which is a 2-px white ring inside a 2-px `#10373A` ring - the only
    ; way to draw section 9's accent focus ring around a chip that is already
    ; accent. Both are siblings of the button, never children: a static parented
    ; to a button never paints (measured, see above).
    System::Call 'user32::CreateWindowEx(i 0, w "STATIC", w "", i ${CV_ST_CHIP}, i $CvBtnX, i $CvBtnY, i $CvBtnW, i $CvBtnH, p $HWNDPARENT, i 0, i 0, i 0) p .s'
    Pop ${INNERVAR}
    !insertmacro CV_RAISE ${INNERVAR}
    SetCtlColors ${INNERVAR} "${TEXTC}" "${FILLC}"
    IntOp $5 $CvBtnX + $CvRingPx
    IntOp $6 $CvBtnY + $CvRingPx
    IntOp $7 $CvRingPx + $CvRingPx
    IntOp $8 $CvBtnH - $7
    IntOp $7 $CvBtnW - $7
    System::Call 'user32::CreateWindowEx(i 0, w "STATIC", w "", i ${CV_ST_CHIP}, i $5, i $6, i $7, i $8, p $HWNDPARENT, i 0, i 0, i 0) p .s'
    Pop ${FACEVAR}
    !insertmacro CV_RAISE ${FACEVAR}
    SetCtlColors ${FACEVAR} "${TEXTC}" "${FILLC}"
    SendMessage ${FACEVAR} ${WM_SETFONT} $CvFontBtn 1
  ${EndIf}
!macroend

; Paints the tick according to a state variable. Marlett "a" is the check mark;
; Marlett is the shell's own glyph font and ships with every Windows, so the box
; is ours and not a themed control painted in the system accent. The owner
; rejected the themed one on 2026-09-05 ("cyan labels next to Windows-blue
; checkboxes").
!macro CV_CHECK_PAINT BOX STATE
  ${If} ${STATE} = ${BST_CHECKED}
    ; Section 9, 15:40: checked is a CV_ACCENT fill with a WHITE check, not a thin
    ; tick on a pale box. The box is 20 logical px and the Marlett glyph inside it
    ; is 14, over section 8's 12-px floor.
    SetCtlColors ${BOX} "${CV_ON_ACCENT}" "${CV_ACCENT}"
    SendMessage ${BOX} ${WM_SETTEXT} 0 "STR:a"
  ${Else}
    SetCtlColors ${BOX} "${CV_ACCENT}" "${CV_CARD}"
    SendMessage ${BOX} ${WM_SETTEXT} 0 "STR:"
  ${EndIf}
  System::Call "user32::InvalidateRect(p ${BOX}, p 0, i 1)"
!macroend

; --- the state band ---------------------------------------------------------
; Every page paints this, on its own dialog, from the SAME numbers. ${PARENT} is
; the dialog; ${DETAIL} is the detail line's text; ${LAUNCHTEXT} is the label
; beside the checkbox, or "" to leave the checkbox out (the uninstaller's confirm
; page puts upstream's own checkbox in that row instead).
;
; Coordinates are band-relative: the band's top-left is (0,0) on ${PARENT}, so
; every y is `$CvXxxY - $CvBandY`. Clobbers $0-$9 and $R0-$R9.
!macro CV_BAND_STATICS PARENT DETAIL LAUNCHTEXT
  ; Top to bottom, as of 2026-09-08: detail line, card, state line with the
  ; percentage, bar, then the action row. The code reads in that order too.

  ; detail line
  IntOp $R9 $CvDetailY - $CvBandY
  IntOp $R8 $CvClientW - $CvPad
  IntOp $R8 $R8 - $CvPad
  ${CV_PX} $R7 ${CV_DETAIL_H}
  !insertmacro CV_STATIC ${PARENT} $CvPad $R9 $R8 $R7 ${CV_ST_LEFT} "${DETAIL}" "${CV_MUTED}" "${CV_BG}" $CvFontSmall $CvDetailLbl

  ; The card: a white panel with a CV_LINE edge, two cells and a rule between
  ; them. BRAND-SPEC section 8's adjacent-surface rule - white on #F7F9FA is
  ; 1.05:1 - is met by that edge, 3.69:1 on the card and 3.49:1 on the canvas.
  IntOp $R9 $CvCardY - $CvBandY
  !insertmacro CV_BOXED ${PARENT} $CvCardX $R9 $CvCardW $CvCardH "${CV_CARD}" "${CV_INK}" $R3 $R2
  ; The rule spans the card's whole interior, border to border (owner,
  ; 2026-09-08; it used to stop one ring short of each).
  IntOp $R8 $R9 + $CvRingPx
  IntOp $R7 $CvRingPx + $CvRingPx
  IntOp $R7 $CvCardH - $R7
  !insertmacro CV_STATIC ${PARENT} $CvCell2X $R8 $CvRingPx $R7 ${CV_ST_LEFT} "" "${CV_LINE}" "${CV_LINE}" "" $R1

  ; the two cell labels, and the size value under the second one. The label row
  ; has to CLEAR the field row: with a 92-px card and a 22-px label at +14 the
  ; field's border cut "Install location" in half (measured 2026-09-05), so the
  ; card is 104 and the label sits at +12 with an 18-px box, ending 10 px above
  ; the field. Both captions share $R8, so they share a top.
  ${CV_PX} $R7 18
  IntOp $R8 $R9 + $CvRingPx
  IntOp $R8 $R8 + $CvRingPx
  ${CV_PX} $R6 12
  IntOp $R8 $R8 + $R6
  IntOp $R6 $CvChangeX - $CvFieldX
  !insertmacro CV_STATIC ${PARENT} $CvFieldX $R8 $R6 $R7 ${CV_ST_LEFT} "$(CV_TXT_LOCATION)" "${CV_MUTED}" "${CV_CARD}" $CvFontSmall $R0
  ${CV_PX} $R5 ${CV_CARD_PAD}
  IntOp $R4 $CvCell2X + $R5
  IntOp $R3 $CvCardX + $CvCardW
  IntOp $R3 $R3 - $R4
  IntOp $R3 $R3 - $R5
  !insertmacro CV_STATIC ${PARENT} $R4 $R8 $R3 $R7 ${CV_ST_LEFT} "$(CV_TXT_SIZE)" "${CV_MUTED}" "${CV_CARD}" $CvFontSmall $R0
  ; The size VALUE is the field's row exactly - same top, same height - with
  ; SS_CENTERIMAGE, so its text sits on the centre line the field's text sits on
  ; (owner, 2026-09-08; it was a 26-px top-aligned box before).
  IntOp $R2 $CvFieldY - $CvBandY
  IntOp $R1 ${CV_ST_LEFT} | ${CV_SS_CENTERIMAGE}
  !insertmacro CV_STATIC ${PARENT} $R4 $R2 $R3 $CvFieldH $R1 "$CvSizeText" "${CV_INK}" "${CV_CARD}" $CvFontBody $R0

  ; state line, and the percentage on its right
  IntOp $R9 $CvStateY - $CvBandY
  IntOp $R0 $CvPctX - $CvPad
  ${CV_PX} $R1 ${CV_STATE_H}
  !insertmacro CV_STATIC ${PARENT} $CvPad $R9 $R0 $R1 ${CV_ST_LEFT} "" "${CV_INK}" "${CV_BG}" $CvFontState $CvStateLbl
  !insertmacro CV_STATIC ${PARENT} $CvPctX $R9 $CvPctW $R1 ${CV_ST_RIGHT} "" "${CV_INK}" "${CV_BG}" $CvFontState $CvPctLbl

  ; The bar: a CV_LINE frame with the real progress control inside it, so the
  ; track has a 3:1 boundary instead of floating on the canvas at 1.18:1.
  IntOp $R9 $CvBarY - $CvBandY
  IntOp $R8 $R9 - $CvRingPx
  IntOp $R7 $CvPad - $CvRingPx
  IntOp $R6 $CvRingPx + $CvRingPx
  IntOp $R5 $CvBarW + $R6
  IntOp $R6 $CvBarH + $R6
  !insertmacro CV_STATIC ${PARENT} $R7 $R8 $R5 $R6 ${CV_ST_LEFT} "" "${CV_LINE}" "${CV_LINE}" "" $CvBarEdge
  System::Call 'user32::CreateWindowEx(i 0, w "msctls_progress32", w "", i 0x54000000, i $CvPad, i $R9, i $CvBarW, i $CvBarH, p ${PARENT}, i 0, i 0, i 0) p .s'
  Pop $CvBar
  ; A themed progress bar ignores PBM_SETBARCOLOR and paints Windows' green.
  ; Dropping the visual style is what makes the bar brand-coloured; the colours
  ; are COLORREFs, so the hex is BGR, not RGB.
  System::Call 'UXTHEME::SetWindowTheme(p $CvBar, w " ", w " ")'
  SendMessage $CvBar ${PBM_SETBKCOLOR} 0 ${CV_BGR_TRACK}
  SendMessage $CvBar ${PBM_SETBARCOLOR} 0 ${CV_BGR_ACCENT}
  SendMessage $CvBar ${PBM_SETRANGE32} 0 100
  !insertmacro CV_RAISE $CvBar

  ; The launch checkbox's BOX and LABEL. On the two nsDialogs pages an invisible
  ; hit target and a clickable face are added on top of this; on the InstFiles
  ; pages it stays a rendering of a choice already made, which is exactly what it
  ; should be while the section runs.
  !if "${LAUNCHTEXT}" != ""
    IntOp $R9 $CvBoxY - $CvBandY
    !insertmacro CV_BOXED ${PARENT} $CvBoxX $R9 $CvBoxS $CvBoxS "${CV_CARD}" "${CV_ACCENT}" $CvBoxEdge $CvBoxFace
    SendMessage $CvBoxFace ${WM_SETFONT} $CvFontTick 1
    IntOp $R8 $CvBtnY - $CvBandY
    IntOp $R7 $CvBoxX + $CvBoxS
    ${CV_PX} $R6 10
    IntOp $R7 $R7 + $R6
    IntOp $R6 $CvBtnX - $R7
    ${CV_PX} $R5 24
    IntOp $R6 $R6 - $R5
    IntOp $R5 ${CV_ST_LEFT} | ${CV_SS_CENTERIMAGE}
    !insertmacro CV_STATIC ${PARENT} $R7 $R8 $R6 $CvBtnH $R5 "${LAUNCHTEXT}" "${CV_INK}" "${CV_BG}" $CvFontBody $CvBoxLbl
    !insertmacro CV_CHECK_PAINT $CvBoxFace $CvLaunchAtFinish
  !endif
!macroend

; The progress row - state line, percentage, bar frame and bar - shown or hidden
; as one. ${CMD} is SW_HIDE or SW_SHOW. Owner, 2026-09-08: nothing about progress
; is on screen until Install is pressed, so the ready page hides the row right
; after CV_BAND_STATICS builds it and CvPageOptionsLeave shows it once the press
; is accepted. The controls are still CREATED on the ready page, so its layout is
; the installing page's layout exactly; only their visibility differs. Guarded
; per handle, because the passive path reaches the Leave function with no dialog
; at all.
!macro CV_PROGRESS_ROW CMD
  ${If} $CvStateLbl <> 0
    ShowWindow $CvStateLbl ${CMD}
  ${EndIf}
  ${If} $CvPctLbl <> 0
    ShowWindow $CvPctLbl ${CMD}
  ${EndIf}
  ${If} $CvBarEdge <> 0
    ShowWindow $CvBarEdge ${CMD}
  ${EndIf}
  ${If} $CvBar <> 0
    ShowWindow $CvBar ${CMD}
  ${EndIf}
!macroend

; The installer and the uninstaller are separate programs with separate code
; sections; NSIS spells that as an `un.` prefix on every function. The shared
; chrome is therefore written once and instantiated twice.
!macro CV_UI_SHELL_FUNCTIONS UN

; Moves and/or resizes one control of the OUTER dialog by ($CvDX, $CvDY),
; according to $CvArgFlags. Input: $CvArgHwnd, $CvArgFlags. Clobbers $2-$8.
Function ${UN}CvAdjustCtl
  ${If} $CvArgHwnd = 0
    Return
  ${EndIf}
  System::Call "user32::GetWindowRect(p $CvArgHwnd, p $CvRect)"
  System::Call "user32::MapWindowPoints(p 0, p $HWNDPARENT, p $CvRect, i 2)"
  System::Call "*$CvRect(i .r3, i .r4, i .r5, i .r6)"
  IntOp $5 $5 - $3
  IntOp $6 $6 - $4
  IntOp $7 $CvArgFlags & ${CV_ADJ_X}
  ${If} $7 <> 0
    IntOp $3 $3 + $CvDX
  ${EndIf}
  IntOp $7 $CvArgFlags & ${CV_ADJ_Y}
  ${If} $7 <> 0
    IntOp $4 $4 + $CvDY
  ${EndIf}
  IntOp $7 $CvArgFlags & ${CV_ADJ_W}
  ${If} $7 <> 0
    IntOp $5 $5 + $CvDX
  ${EndIf}
  IntOp $7 $CvArgFlags & ${CV_ADJ_H}
  ${If} $7 <> 0
    IntOp $6 $6 + $CvDY
  ${EndIf}
  System::Call "user32::SetWindowPos(p $CvArgHwnd, p 0, i $3, i $4, i $5, i $6, i ${CV_SWP_NOZORDER})"
FunctionEnd

; Turns the logical pixels of the geometry block into the DEVICE pixels every
; rectangle on the page is built from. Input: $CvClientW/$CvClientH and $CvDpi.
; Clobbers $0-$3. Everything is derived bottom-up from the action row, so the
; page keeps its proportions whatever the window ends up being.
Function ${UN}CvLayout
  ${CV_PX} $CvPad ${CV_PAD}
  ${CV_PX} $CvBtnW ${CV_BTN_W}
  ${CV_PX} $CvBtnH ${CV_BTN_H}
  ${CV_PX} $CvBoxS ${CV_BOX}
  ${CV_PX} $CvCardH ${CV_CARD_H}
  ${CV_PX} $CvBarH ${CV_BAR_H}
  ${CV_PX} $CvPctW ${CV_PCT_W}

  ${CV_PX} $0 ${CV_BOTTOM}
  IntOp $CvBtnY $CvClientH - $0
  IntOp $CvBtnY $CvBtnY - $CvBtnH
  IntOp $CvBtnX $CvClientW - $CvPad
  IntOp $CvBtnX $CvBtnX - $CvBtnW

  StrCpy $CvBoxX $CvPad
  IntOp $0 $CvBtnH - $CvBoxS
  IntOp $0 $0 / 2
  IntOp $CvBoxY $CvBtnY + $0

  ; Bottom-up from the action row, in the 2026-09-08 order: bar, state line,
  ; card, detail line. The gaps are the file's own - 24 between sections (bar to
  ; action row, card to state line), 14 state line to bar, 12 detail line to
  ; card, 8 above the first row.
  ${CV_PX} $0 24
  IntOp $CvBarY $CvBtnY - $0
  IntOp $CvBarY $CvBarY - $CvBarH
  ${CV_PX} $0 14
  ${CV_PX} $1 ${CV_STATE_H}
  IntOp $CvStateY $CvBarY - $0
  IntOp $CvStateY $CvStateY - $1
  IntOp $CvPctX $CvClientW - $CvPad
  IntOp $CvPctX $CvPctX - $CvPctW

  ${CV_PX} $0 24
  IntOp $CvCardY $CvStateY - $0
  IntOp $CvCardY $CvCardY - $CvCardH
  StrCpy $CvCardX $CvPad
  IntOp $CvCardW $CvClientW - $CvPad
  IntOp $CvCardW $CvCardW - $CvPad
  StrCpy $CvBarW $CvCardW

  ${CV_PX} $0 12
  ${CV_PX} $1 ${CV_DETAIL_H}
  IntOp $CvDetailY $CvCardY - $0
  IntOp $CvDetailY $CvDetailY - $1

  ; The band starts a little above the detail line - the first row now - and runs
  ; to the bottom edge, so the checkbox row is inside it. The shell's two live
  ; buttons are on the OUTER dialog in the same row and are raised above the band
  ; on every page.
  ${CV_PX} $0 8
  IntOp $CvBandY $CvDetailY - $0
  IntOp $CvBandH $CvClientH - $CvBandY

  ; the card's interior: cell 1 takes 62% of the card, cell 2 the rest
  ${CV_PX} $0 ${CV_CARD_PAD}
  ${CV_PX} $1 ${CV_CHANGE_W}
  IntOp $CvFieldX $CvCardX + $0
  ${CV_PX} $CvFieldH ${CV_FIELD_H}
  IntOp $CvFieldY $CvCardY + $CvCardH
  IntOp $CvFieldY $CvFieldY - $0
  IntOp $CvFieldY $CvFieldY - $CvFieldH
  IntOp $3 $CvCardW * 62
  IntOp $3 $3 / 100
  IntOp $CvCell2X $CvCardX + $3
  StrCpy $CvChangeW $1
  IntOp $CvChangeX $CvCell2X - $0
  IntOp $CvChangeX $CvChangeX - $CvChangeW
  ${CV_PX} $2 10
  IntOp $CvFieldW $CvChangeX - $CvFieldX
  IntOp $CvFieldW $CvFieldW - $2
FunctionEnd

; Grows the shell, strips every piece of wizard chrome and builds the brand half
; of the page. Runs once, from .onGUIInit, AFTER MUI_GUIINIT_OUTERDIALOG has
; taken its own handles and set its colours.
Function ${UN}CvGuiInit
  ; Mirror the whole custom canvas, including raw Win32 child controls.
  ${If} $(^RTL) == 1
    System::Call "user32::GetWindowLongW(p $HWNDPARENT, i ${CV_GWL_EXSTYLE}) i .r0"
    IntOp $0 $0 | 0x00402000
    System::Call "user32::SetWindowLongW(p $HWNDPARENT, i ${CV_GWL_EXSTYLE}, i $0)"
  ${EndIf}
  System::Call "*(i,i,i,i) p .s"
  Pop $CvRect

  ; DPI. The template already relies on GetDpiForWindow (un.ConfirmShow), so the
  ; Windows 10 1607 floor is not a new one. A zero means "call unavailable";
  ; 96 is then the honest answer under ManifestDPIAware true.
  System::Call "user32::GetDpiForWindow(p $HWNDPARENT) i .r0"
  ${If} $0 < 96
    StrCpy $0 96
  ${EndIf}
  StrCpy $CvDpi $0
  ; What NSIS's own CreateFont will scale by. LOGPIXELSY = 90.
  System::Call "user32::GetDC(p 0) p .r1"
  System::Call "gdi32::GetDeviceCaps(p $1, i 90) i .r2"
  System::Call "user32::ReleaseDC(p 0, p $1)"
  ${If} $2 < 96
    StrCpy $2 96
  ${EndIf}
  StrCpy $CvSysDpi $2
  !ifdef CV_FORCE_DPI
    ; PREVIEW ONLY, and never defined by the shipped build: makensis is given
    ; /DCV_FORCE_DPI=<n> by scripts/build-codevalanche-installer-preview.mjs so the
    ; page can be photographed at 100 and 125 percent on a machine whose display
    ; scale an agent must not change. It moves ONE number; every rectangle and
    ; every font on the page is derived from it, so what comes out is the real
    ; layout at that scale. tests/codevalanche-installer-ui.test.mts pins that the
    ; committed template never defines it.
    StrCpy $CvDpi ${CV_FORCE_DPI}
  !endif
  ; Every border and focus ring in this UI is this many DEVICE pixels: two
  ; logical px, so it survives a 200% display. The 2026-09-05 preview drew all of
  ; them one device pixel wide, which is half a logical pixel at 200%.
  ; $CvDpi, not $0: under CV_FORCE_DPI the two differ, and the WINDOW has to grow
  ; by the same scale as the rectangles inside it or the simulated page is drawn
  ; into a window sized for another scale. MEASURED 2026-09-05: with $0 here, the
  ; --force-dpi 120 run came back the same 2092x1574 as the 96 run.
  IntOp $CvRingPx 2 * $CvDpi
  IntOp $CvRingPx $CvRingPx / 96
  ${If} $CvRingPx < 2
    StrCpy $CvRingPx 2
  ${EndIf}
  IntOp $CvDX ${CV_GROW_W} * $CvDpi
  IntOp $CvDX $CvDX / 96
  IntOp $CvDY ${CV_GROW_H} * $CvDpi
  IntOp $CvDY $CvDY / 96

  ; Grow the window and re-centre it on the primary display.
  System::Call "user32::GetWindowRect(p $HWNDPARENT, p $CvRect)"
  System::Call "*$CvRect(i .r3, i .r4, i .r5, i .r6)"
  IntOp $5 $5 - $3
  IntOp $6 $6 - $4
  IntOp $5 $5 + $CvDX
  IntOp $6 $6 + $CvDY
  ; Clamped to the WORK AREA, not the screen: BRAND-SPEC section 8 requires the
  ; action row to be inside the window at 100, 125 and 150 percent on a 768-px
  ; display, and 700 logical px is 875 device px at 125 percent and 1050 at 150 -
  ; taller than such a screen. Every rectangle on the page is derived from the
  ; CLIENT rect (CvLayout runs after this), and the hero's box is clipped to the
  ; room the band leaves, so a shorter window is a shorter page rather than a page
  ; with its bottom row off-screen. SPI_GETWORKAREA = 48; the RECT is $CvRect,
  ; which is free at this point.
  System::Call "user32::SystemParametersInfoW(i 48, i 0, p $CvRect, i 0)"
  System::Call "*$CvRect(i .r1, i .r2, i .r7, i .r8)"
  IntOp $7 $7 - $1
  IntOp $8 $8 - $2
  ${If} $7 < 320
    System::Call "user32::GetSystemMetrics(i 0) i .r7"
    System::Call "user32::GetSystemMetrics(i 1) i .r8"
    StrCpy $1 0
    StrCpy $2 0
  ${EndIf}
  ${If} $5 > $7
    StrCpy $5 $7
  ${EndIf}
  ${If} $6 > $8
    StrCpy $6 $8
  ${EndIf}
  IntOp $3 $7 - $5
  IntOp $3 $3 / 2
  IntOp $3 $3 + $1
  IntOp $4 $8 - $6
  IntOp $4 $4 / 2
  IntOp $4 $4 + $2
  ${If} $4 < 0
    StrCpy $4 0
  ${EndIf}
  System::Call "user32::SetWindowPos(p $HWNDPARENT, p 0, i $3, i $4, i $5, i $6, i ${CV_SWP_NOZORDER})"

  ; The outer dialog's own controls do not follow the window. The two live
  ; buttons are placed exactly by CV_FAKE_BUTTON below, so only IDC_CHILDRECT is
  ; adjusted here; every other piece of chrome is about to be hidden for good.
  !insertmacro CV_ADJUST "${UN}" 1018 ${CV_ADJ_WH}

  ; One surface: the outer dialog is what shows around the band and behind the
  ; action row.
  SetCtlColors $HWNDPARENT "${CV_INK}" "${CV_BG}"
  ; The caption is DWM's, not the dialog's, and it follows the SYSTEM light/dark
  ; setting unless it is told otherwise. On a machine in dark mode that is a dark
  ; caption over a light page - the same "two surfaces" defect the old build
  ; fixed in the other direction. DWMWA_USE_IMMERSIVE_DARK_MODE is 20 from
  ; Windows 10 20H1 and 19 on 1809-1903; both are set to 0, i.e. light.
  System::Call "*(i 0) p .r7"
  System::Call "dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, p $7, i 4) i .r8"
  ${If} $8 <> 0
    System::Call "dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 19, p $7, i 4)"
  ${EndIf}
  System::Free $7

  System::Call "user32::GetClientRect(p $HWNDPARENT, p $CvRect)"
  System::Call "*$CvRect(i, i, i .r5, i .r6)"
  StrCpy $CvClientW $5
  StrCpy $CvClientH $6
  Call ${UN}CvLayout

  ; Every piece of the MUI wizard: header band, header title and subtitle, header
  ; icon slot, header bitmap, all three separator rules and the branding strip.
  ; BRAND-SPEC section 9: "No Back, no Next, no wizard chrome, no footer strip."
  !insertmacro CV_KILL 1034
  !insertmacro CV_KILL 1035
  !insertmacro CV_KILL 1036
  !insertmacro CV_KILL 1037
  !insertmacro CV_KILL 1038
  !insertmacro CV_KILL 1039
  !insertmacro CV_KILL 1045
  !insertmacro CV_KILL 1046
  !insertmacro CV_KILL 1028
  !insertmacro CV_KILL 1256

  ; The band's rectangle. NSIS positions every inner page dialog from
  ; IDC_CHILDRECT, so setting it here is what makes every page - custom or MUI's
  ; own - land on the same rows.
  GetDlgItem $0 $HWNDPARENT 1018
  ${If} $0 <> 0
    System::Call "user32::SetWindowPos(p $0, p 0, i 0, i $CvBandY, i $CvClientW, i $CvBandH, i ${CV_SWP_NOZORDER})"
  ${EndIf}

  ; Fonts. NSIS leaks these deliberately: they live as long as the installer.
  ; CreateFont's size is in POINTS and NSIS scales it to the live DPI, so these
  ; are section 9's pixel sizes times 0.75.
  ${CV_FONT} $CvFontWord "Segoe UI" 33 "600"     ; 44 px wordmark
  ${CV_FONT} $CvFontTag "Segoe UI" 13 "400"      ; 18 px tagline
  ${CV_FONT} $CvFontFact "Segoe UI" 11 "400"     ; 15 px fact rows
  ${CV_FONT} $CvFontState "Segoe UI" 12 "600"    ; 16 px state line + percentage
  ${CV_FONT} $CvFontBody "Segoe UI" 11 "400"     ; 15 px field, size value
  ${CV_FONT} $CvFontSmall "Segoe UI" 10 "400"    ; 13 px detail line, card labels
  ${CV_FONT} $CvFontBtn "Segoe UI" 11 "600"
  ${CV_FONT} $CvFontTick "Marlett" 11 "400"

  Call ${UN}CvBuildBrand

  ; The action row. After this, ids 1 and 2 are live pushbuttons that draw
  ; nothing, with a flat chip in their place, both at the SAME rectangle - which
  ; is how one button changes its word between states while NSIS keeps its own
  ; ids. Slot 3 (Back) is hidden for the life of the window: section 9 allows one
  ; button and no wizard chrome.
  !insertmacro CV_FAKE_BUTTON 1 $CvFace1 $CvInner1 $CvEdge1 "${CV_ACCENT}" "${CV_ON_ACCENT}" "${CV_BG}"
  !insertmacro CV_FAKE_BUTTON 2 $CvFace2 $CvInner2 $CvEdge2 "${CV_ACCENT}" "${CV_ON_ACCENT}" "${CV_BG}"
  GetDlgItem $0 $HWNDPARENT 3
  ${If} $0 <> 0
    ShowWindow $0 ${SW_HIDE}
  ${EndIf}
FunctionEnd

; The brand half: wordmark, tagline, three fact rows, the hero. Built once on the
; outer dialog and never touched again - it is the half of the page that has no
; state. Clobbers $0-$9, $R0-$R9.
Function ${UN}CvBuildBrand
  ${CV_PX} $R9 ${CV_COL_W}
  ${CV_PX} $R8 52
  ${CV_PX} $R7 62
  !insertmacro CV_STATIC $HWNDPARENT $CvPad $R8 $R9 $R7 ${CV_ST_LEFT} "$(CV_TXT_WORDMARK)" "${CV_INK}" "${CV_BG}" $CvFontWord $R0
  ${CV_PX} $R8 124
  ${CV_PX} $R7 30
  !insertmacro CV_STATIC $HWNDPARENT $CvPad $R8 $R9 $R7 ${CV_ST_LEFT} "$(CV_TXT_TAGLINE)" "${CV_MUTED}" "${CV_BG}" $CvFontTag $R0

  ; Three fact rows. The icon is Marlett's check glyph rather than an emoji or a
  ; Segoe MDL2 codepoint: Marlett ships with every Windows and needs no non-ASCII
  ; byte in this file. It is CV_MUTED, not the accent - section 3 keeps the
  ; accent for things the user can activate.
  ${CV_PX} $R6 26                       ; icon column
  ${CV_PX} $R5 26                       ; row height
  IntOp $R4 $CvPad + $R6
  IntOp $R3 $R9 - $R6
  ${CV_PX} $R2 182
  !insertmacro CV_STATIC $HWNDPARENT $CvPad $R2 $R6 $R5 ${CV_ST_LEFT} "a" "${CV_MUTED}" "${CV_BG}" $CvFontTick $R0
  !insertmacro CV_STATIC $HWNDPARENT $R4 $R2 $R3 $R5 ${CV_ST_LEFT} "$(CV_TXT_FACT1)" "${CV_INK}" "${CV_BG}" $CvFontFact $R0
  ${CV_PX} $R2 216
  !insertmacro CV_STATIC $HWNDPARENT $CvPad $R2 $R6 $R5 ${CV_ST_LEFT} "a" "${CV_MUTED}" "${CV_BG}" $CvFontTick $R0
  !insertmacro CV_STATIC $HWNDPARENT $R4 $R2 $R3 $R5 ${CV_ST_LEFT} "$(CV_TXT_FACT2)" "${CV_INK}" "${CV_BG}" $CvFontFact $R0
  ${CV_PX} $R2 250
  !insertmacro CV_STATIC $HWNDPARENT $CvPad $R2 $R6 $R5 ${CV_ST_LEFT} "a" "${CV_MUTED}" "${CV_BG}" $CvFontTick $R0
  !insertmacro CV_STATIC $HWNDPARENT $R4 $R2 $R3 $R5 ${CV_ST_LEFT} "$(CV_TXT_FACT3)" "${CV_INK}" "${CV_BG}" $CvFontFact $R0

  ; The hero. Its box is section 9's 360 logical px, clipped to the room the band
  ; leaves so it can never overlap the band's first row, and centred in that room. The
  ; BITMAP is the 720-px raster (see CV_HERO_IMAGE), stretched DOWN to the box,
  ; so 100, 125 and 200 percent all get a sharp image rather than a blow-up.
  !if "${SIDEBARIMAGE}" != ""
    ${CV_PX} $R9 ${CV_HERO}
    ${CV_PX} $R8 16
    IntOp $R7 $CvBandY - $R8
    ${If} $R9 > $R7
      StrCpy $R9 $R7
    ${EndIf}
    IntOp $R6 $CvClientW - $CvPad
    IntOp $R6 $R6 - $R9
    IntOp $R5 $CvBandY - $R9
    IntOp $R5 $R5 / 2
    System::Call 'user32::CreateWindowEx(i 0, w "STATIC", w "", i ${CV_MARK_STYLE}, i $R6, i $R5, i $R9, i $R9, p $HWNDPARENT, i 0, i 0, i 0) p .s'
    Pop $R4
    InitPluginsDir
    File "/oname=$PLUGINSDIR\cv-hero.bmp" "${CV_HERO_IMAGE}"
    ${NSD_SetStretchedImage} $R4 "$PLUGINSDIR\cv-hero.bmp" $CvHeroBmp
  !endif
FunctionEnd

; Applies $CvArgNext / $CvArgCancel to the two live button slots. An empty label
; hides the slot - face and edge together.
Function ${UN}CvApplyButtons
  ; Slot 3 is upstream's Back button. Hiding it once in CvGuiInit is not enough:
  ; NSIS's page machinery calls ShowWindow/EnableWindow on it as each page opens,
  ; and the first screenshot of this layout caught a classic white "< Back"
  ; pushbutton floating in the middle of the page. It is hidden on every page.
  GetDlgItem $4 $HWNDPARENT 3
  ${If} $4 <> 0
    ShowWindow $4 ${SW_HIDE}
  ${EndIf}
  StrCpy $1 1
  ${Do}
    ${If} $1 = 1
      StrCpy $2 $CvArgNext
      StrCpy $6 $CvFace1
      StrCpy $7 $CvInner1
      StrCpy $5 $CvEdge1
    ${Else}
      StrCpy $2 $CvArgCancel
      StrCpy $6 $CvFace2
      StrCpy $7 $CvInner2
      StrCpy $5 $CvEdge2
    ${EndIf}
    GetDlgItem $4 $HWNDPARENT $1          ; the pushbutton (invisible, live)
    ${If} $2 == ""
      ${If} $4 <> 0
        ShowWindow $4 ${SW_HIDE}
      ${EndIf}
      ${If} $5 <> 0
        ShowWindow $5 ${SW_HIDE}
      ${EndIf}
      ${If} $6 <> 0
        ShowWindow $6 ${SW_HIDE}
      ${EndIf}
      ${If} $7 <> 0
        ShowWindow $7 ${SW_HIDE}
      ${EndIf}
    ${Else}
      ${If} $5 <> 0
        ShowWindow $5 ${SW_NORMAL}
        SendMessage $5 ${WM_SETTEXT} 0 "STR:$2"
      ${EndIf}
      ${If} $7 <> 0
        ShowWindow $7 ${SW_NORMAL}
      ${EndIf}
      ${If} $6 <> 0
        ShowWindow $6 ${SW_NORMAL}
        SendMessage $6 ${WM_SETTEXT} 0 "STR:$2"
      ${EndIf}
      ${If} $4 <> 0
        ShowWindow $4 ${SW_NORMAL}
        EnableWindow $4 1
        ; The pushbutton draws nothing, but its caption is what the keyboard and
        ; the accessibility tree read, so it carries the same word as the chip.
        SendMessage $4 ${WM_SETTEXT} 0 "STR:$2"
      ${EndIf}
    ${EndIf}
    IntOp $1 $1 + 1
  ${LoopUntil} $1 > 2
  Call ${UN}CvRaiseButtons
FunctionEnd

; The band covers the action row, so the chips and the live pushbuttons are
; raised above it every time a page is shown. Without this the single button
; disappears the moment a page dialog is created - which is exactly the "the
; button bar was missing from the window" defect the owner photographed on
; 2026-09-05.
Function ${UN}CvRaiseButtons
  GetDlgItem $4 $HWNDPARENT 3
  ${If} $4 <> 0
    ShowWindow $4 ${SW_HIDE}
  ${EndIf}
  StrCpy $1 1
  ${Do}
    ${If} $1 = 1
      StrCpy $5 $CvEdge1
      StrCpy $6 $CvFace1
      StrCpy $7 $CvInner1
    ${Else}
      StrCpy $5 $CvEdge2
      StrCpy $6 $CvFace2
      StrCpy $7 $CvInner2
    ${EndIf}
    ; Order matters, and it is stated ABSOLUTELY rather than by three raises: the
    ; pushbutton is owner-draw and NOBODY draws it, so if it ends up above the
    ; chip its WS_CLIPSIBLINGS clips the chip away and the button leaves an empty
    ; outline filled with the page colour - which is exactly what the second and
    ; third screenshots of this layout showed. Edge to the top, face above the
    ; edge, and then the button inserted DIRECTLY BELOW the face, so no later
    ; ShowWindow from NSIS's own page code can float it back over the chip.
    GetDlgItem $4 $HWNDPARENT $1
    ${If} $5 <> 0
      !insertmacro CV_RAISE $5
      ; The button goes DIRECTLY BELOW THE EDGE, which is the bottom of the three
      ; chip windows. It has to stay above the page dialog - the band overlaps the
      ; action row, and a button under the page dialog stops answering the mouse -
      ; and it has to stay below every window that paints the chip, because it is
      ; owner-draw with WS_CLIPSIBLINGS and would otherwise clip them away.
      ${If} $4 <> 0
        System::Call "user32::SetWindowPos(p $4, p $5, i 0, i 0, i 0, i 0, i 3)"
      ${EndIf}
    ${ElseIf} $4 <> 0
      !insertmacro CV_RAISE $4
    ${EndIf}
    ${If} $7 <> 0
      !insertmacro CV_RAISE $7
    ${EndIf}
    ${If} $6 <> 0
      !insertmacro CV_RAISE $6
    ${EndIf}
    ; Repaint, always: the page dialog underneath has just been created and its
    ; first WM_PAINT can still land after this function returns.
    ${If} $5 <> 0
      System::Call "user32::InvalidateRect(p $5, p 0, i 1)"
    ${EndIf}
    ${If} $7 <> 0
      System::Call "user32::InvalidateRect(p $7, p 0, i 1)"
    ${EndIf}
    ${If} $6 <> 0
      System::Call "user32::InvalidateRect(p $6, p 0, i 1)"
    ${EndIf}
    IntOp $1 $1 + 1
  ${LoopUntil} $1 > 2
FunctionEnd

; Moves an inner page dialog onto the band and paints it the canvas colour. $0
; must hold the dialog HWND. MUI's classic pages keep their resource size unless
; they are told otherwise - the instfiles page came out 977x562 inside a 1356x790
; band on 2026-09-05, a rectangle with a light L around it.
Function ${UN}CvPlaceBand
  SetCtlColors $0 "${CV_INK}" "${CV_BG}"
  SendMessage $0 ${WM_SETFONT} $CvFontBody 1
  ; WS_EX_CONTROLPARENT (0x00010000) and WS_TABSTOP (0x00010000 in the WS space):
  ; without the ex-style the outer dialog's Tab traversal does not DESCEND into
  ; this page, and MEASURED 2026-09-05 five Tab presses left the focus on the
  ; Install button while the page's own field, Change chip and checkbox were
  ; never reached. With it, GetNextDlgTabItem walks into the page.
  System::Call "user32::GetWindowLongW(p $0, i ${CV_GWL_EXSTYLE}) i .r1"
  IntOp $1 $1 | 0x00010000
  ${If} $(^RTL) == 1
    IntOp $1 $1 | 0x00402000
  ${EndIf}
  System::Call "user32::SetWindowLongW(p $0, i ${CV_GWL_EXSTYLE}, i $1)"
  ; WS_TABSTOP, and WS_CLIPSIBLINGS. The band's rectangle reaches the bottom of
  ; the window so that the launch checkbox can sit in the action row, which means
  ; it OVERLAPS the two shell buttons - and those live on the outer dialog, not on
  ; the page. MEASURED 2026-09-05: the chips were correctly raised above the page
  ; and still came out as the page colour, because a page dialog without
  ; WS_CLIPSIBLINGS paints its own background across them AFTER the raise; only
  ; the focus ring survived, and only because CvFocusPoll invalidates it. With the
  ; clip bit the page paints around whatever is above it.
  System::Call "user32::GetWindowLongW(p $0, i ${CV_GWL_STYLE}) i .r1"
  IntOp $1 $1 | ${CV_WS_CLIPSIBLINGS}
  System::Call "user32::SetWindowLongW(p $0, i ${CV_GWL_STYLE}, i $1)"
  System::Call "user32::SetWindowPos(p $0, p 0, i 0, i $CvBandY, i $CvClientW, i $CvBandH, i ${CV_SWP_NOZORDER})"
FunctionEnd

; Writes the three state texts and the bar position. Stack: state line, then
; percentage (or ""), then detail line - so the detail is on top. $1 is the bar
; position, 0-100, or -1 to leave the bar alone.
Function ${UN}CvSetState
  Exch $3            ; detail
  Exch
  Exch $2            ; percentage
  Exch 2
  Exch $4            ; state line
  ${If} $CvStateLbl <> 0
    SendMessage $CvStateLbl ${WM_SETTEXT} 0 "STR:$4"
  ${EndIf}
  ${If} $CvPctLbl <> 0
    SendMessage $CvPctLbl ${WM_SETTEXT} 0 "STR:$2"
  ${EndIf}
  ${If} $CvDetailLbl <> 0
    SendMessage $CvDetailLbl ${WM_SETTEXT} 0 "STR:$3"
  ${EndIf}
  ${If} $CvBar <> 0
  ${AndIf} $1 >= 0
    SendMessage $CvBar ${PBM_SETPOS} $1 0
  ${EndIf}
  Pop $4
  Pop $2
  Pop $3
FunctionEnd

; "Estimated size", from ${ESTIMATEDSIZE} - the number Tauri's bundler measures
; on the real payload at build time and the template already writes to the
; uninstall key's EstimatedSize value. It is in KILOBYTES. The preview harness
; supplies its own dummy, which is the point: nothing here invents a number.
; Under 1 GB it reads as MB, above it as GB with one decimal.
; The focus timer, started when a page opens and STOPPED BEFORE THE PAGE LEAVES.
;
; MEASURED 2026-09-05, and the reason the stop exists at all: with the timer left
; running, one run in three hung on the way from the options page into the install
; section - an empty band, the action chip still reading Install, no file written,
; and the process alive until it was killed. A nsDialogs timer callback is NSIS
; code dispatched from the message loop, and the page change runs NSIS code too;
; when WM_TIMER lands in the middle of that transition the callback re-enters the
; interpreter against a dialog nsDialogs is destroying. The failure is on the base
; commit as well (three baseline runs of the shoot script: two installs, one hang),
; so it is not new, but nothing may leave a page with a live timer any more.
Function ${UN}CvStartFocus
  ${NSD_CreateTimer} ${UN}CvFocusPoll 120
  StrCpy $CvFocusTimer 1
FunctionEnd

; Idempotent, and a no-op when no page started one - the passive paths call the
; same Leave functions with no dialog on screen at all.
Function ${UN}CvStopFocus
  ${If} $CvFocusTimer = 1
    StrCpy $CvFocusTimer 0
    ${NSD_KillTimer} ${UN}CvFocusPoll
  ${EndIf}
FunctionEnd

Function ${UN}CvFormatSize
  IntOp $0 ${ESTIMATEDSIZE} / 1024
  ${If} $0 < 1024
    StrCpy $CvSizeText "$0 MB"
  ${Else}
    IntOp $1 $0 / 1024
    IntOp $2 $0 % 1024
    IntOp $2 $2 * 10
    IntOp $2 $2 / 1024
    StrCpy $CvSizeText "$1.$2 GB"
  ${EndIf}
FunctionEnd

!macroend

!insertmacro CV_UI_SHELL_FUNCTIONS ""
!insertmacro CV_UI_SHELL_FUNCTIONS "un."

; --- keyboard focus ---------------------------------------------------------
; BRAND-SPEC section 8 requires a visible focus ring, and this shell has no way
; to draw one the usual way: every interactive control here is either an
; owner-draw button (which draws nothing at all, because NSIS ignores
; WM_DRAWITEM) or a static (which never draws a focus rectangle). A window
; procedure would fix it properly and NSIS cannot host one without a plugin.
;
; What it does instead: a nsDialogs timer polls GetFocus on the UI thread and
; recolours the ring of whatever has it. Polling is cheap - the callback returns
; on the first comparison unless the focus actually moved - and it costs no new
; binary. Its LIMIT, recorded rather than hidden: nsDialogs timers belong to a
; nsDialogs dialog, so the ring follows the keyboard on every page this file
; creates - the options page, the finish page, the maintenance page and the
; uninstaller's removal page - and NOT on the two MUI progress pages, where the
; single action button is the only control. The uninstaller needs its own copy
; of all three (NSIS compiles the two programs separately), so they are a macro.

!macro CV_FOCUS_FUNCTIONS UN
Function ${UN}CvFocusReset
  StrCpy $CvFocusN 0
  StrCpy $CvFocusLast 0
  StrCpy $CvFocusC1 0
  StrCpy $CvFocusC2 0
  StrCpy $CvFocusC3 0
  StrCpy $CvFocusC4 0
FunctionEnd

; Registers one page control and the edge static that is its ring.
; $1 = control, $2 = edge. Clobbers $3.
Function ${UN}CvFocusWatch
  IntOp $3 $CvFocusN + 1
  ${If} $3 = 1
    StrCpy $CvFocusC1 $1
    StrCpy $CvFocusE1 $2
  ${ElseIf} $3 = 2
    StrCpy $CvFocusC2 $1
    StrCpy $CvFocusE2 $2
  ${ElseIf} $3 = 3
    StrCpy $CvFocusC3 $1
    StrCpy $CvFocusE3 $2
  ${ElseIf} $3 = 4
    StrCpy $CvFocusC4 $1
    StrCpy $CvFocusE4 $2
  ${Else}
    Return
  ${EndIf}
  StrCpy $CvFocusN $3
FunctionEnd

; The timer callback. Repaints the button chips and every registered page
; control, but only when the focus actually moved. On the deep-cyan primary chip
; the ring is section 9's own CV_ACCENT, drawn as a white ring inside an accent
; ring so that it is visible against a chip of the same colour; unfocused both
; rings are the chip's fill and the canvas, so the chip reads as a solid block.
; Everywhere else the ring is CV_ACCENT on CV_LINE.
Function ${UN}CvFocusPoll
  System::Call "user32::GetFocus() p .r0"
  ${If} $0 = $CvFocusLast
    Return
  ${EndIf}
  StrCpy $CvFocusLast $0
  ; A focused EDIT selects its whole text, and Windows paints that selection in the
  ; SYSTEM ACCENT. MEASURED 2026-09-05: 24,026 pixels of it across the install
  ; location field on 01t-focus-1.png - the third second-accent of the same family,
  ; after the maintenance radios and the uninstaller checkbox, and the only one the
  ; page cannot recolour (a selection has no colour of its own to set). So the
  ; selection is cleared and the caret put at the end of the path instead. Ctrl+A
  ; still selects it, and the field is still the focus ring the user sees.
  ${If} $CvDirField <> 0
  ${AndIf} $0 = $CvDirField
    SendMessage $0 ${CV_EM_SETSEL} 0x7FFFFFFF 0x7FFFFFFF
  ${EndIf}
  StrCpy $1 1
  ${Do}
    GetDlgItem $2 $HWNDPARENT $1
    ${If} $1 = 1
      StrCpy $3 $CvEdge1
      StrCpy $4 $CvInner1
    ${Else}
      StrCpy $3 $CvEdge2
      StrCpy $4 $CvInner2
    ${EndIf}
    ${If} $3 <> 0
      ${If} $2 = $0
        SetCtlColors $3 "${CV_ON_ACCENT}" "${CV_ACCENT}"
      ${Else}
        SetCtlColors $3 "${CV_ON_ACCENT}" "${CV_BG}"
      ${EndIf}
      System::Call "user32::InvalidateRect(p $3, p 0, i 1)"
    ${EndIf}
    ${If} $4 <> 0
      ${If} $2 = $0
        SetCtlColors $4 "${CV_ON_ACCENT}" "${CV_ON_ACCENT}"
      ${Else}
        SetCtlColors $4 "${CV_ON_ACCENT}" "${CV_ACCENT}"
      ${EndIf}
      System::Call "user32::InvalidateRect(p $4, p 0, i 1)"
    ${EndIf}
    IntOp $1 $1 + 1
  ${LoopUntil} $1 > 2
  StrCpy $1 1
  ${Do}
    ${If} $1 = 1
      StrCpy $2 $CvFocusC1
      StrCpy $3 $CvFocusE1
    ${ElseIf} $1 = 2
      StrCpy $2 $CvFocusC2
      StrCpy $3 $CvFocusE2
    ${ElseIf} $1 = 3
      StrCpy $2 $CvFocusC3
      StrCpy $3 $CvFocusE3
    ${Else}
      StrCpy $2 $CvFocusC4
      StrCpy $3 $CvFocusE4
    ${EndIf}
    ${If} $2 <> 0
    ${AndIf} $3 <> 0
      ${If} $2 = $0
        SetCtlColors $3 "${CV_INK}" "${CV_ACCENT}"
      ${Else}
        SetCtlColors $3 "${CV_INK}" "${CV_LINE}"
      ${EndIf}
      System::Call "user32::InvalidateRect(p $3, p 0, i 1)"
    ${EndIf}
    IntOp $1 $1 + 1
  ${LoopUntil} $1 > 4
FunctionEnd

!macroend

!insertmacro CV_FOCUS_FUNCTIONS ""
!insertmacro CV_FOCUS_FUNCTIONS "un."

; Turns one real BUTTON of a nsDialogs page into a hit target that draws NOTHING:
; BS_OWNERDRAW makes Windows ask the parent to paint it, nsDialogs ignores
; WM_DRAWITEM, and the button does not even erase - so whatever static was
; created before it shows straight through. It stays a TAB STOP, and Space and
; Enter still post BN_CLICKED, which is what ${NSD_OnClick} listens for. That is
; the whole point of using a button rather than a static: a static is not
; reachable from the keyboard at all, so before this the install options and the
; Change chip were mouse-only. Clobbers $8-$9.
!macro CV_FLATTEN_BUTTON HWND
  System::Call "user32::GetWindowLongW(p ${HWND}, i ${CV_GWL_STYLE}) i .r8"
  IntOp $9 $8 % ${CV_BS_TYPE_MASK}
  IntOp $8 $8 - $9
  IntOp $8 $8 + ${CV_BS_OWNERDRAW}
  System::Call "user32::SetWindowLongW(p ${HWND}, i ${CV_GWL_STYLE}, i $8)"
!macroend

; An invisible, keyboard-reachable hit target over a band control that
; CV_BAND_STATICS already drew. X/Y are band-relative device pixels; ${EDGE} is
; the static that becomes its focus ring. It is a real button of ZERO SIZE placed
; at the control's top-left: with area it would COVER the face it is supposed to
; activate (measured 2026-09-05 - the whole 39x39 checkbox came back one flat
; colour), and with no area it still takes Tab and Space. The MOUSE click is
; served by the face, a nsDialogs label with a click handler.
!macro CV_HIT UN X Y EDGE HANDLER
  ${NSD_CreateButton} 0 0 0 0 ""
  Pop $R1
  System::Call "user32::SetWindowPos(p $R1, p 0, i ${X}, i ${Y}, i 0, i 0, i ${CV_SWP_NOZORDER})"
  !insertmacro CV_FLATTEN_BUTTON $R1
  ${NSD_OnClick} $R1 ${HANDLER}
  StrCpy $1 $R1
  StrCpy $2 ${EDGE}
  Call ${UN}CvFocusWatch
!macroend

; A nsDialogs label placed over an already-drawn band control, carrying the
; click. Created AFTER the raw statics, so it is on top of them.
!macro CV_CLICK_FACE X Y W H FILL FG FONT HANDLER OUT
  ${NSD_CreateLabel} 0 0 0 0 ""
  Pop ${OUT}
  System::Call "user32::SetWindowPos(p ${OUT}, p 0, i ${X}, i ${Y}, i ${W}, i ${H}, i ${CV_SWP_NOZORDER})"
  SetCtlColors ${OUT} "${FG}" "${FILL}"
  ; SS_CENTER | SS_CENTERIMAGE | WS_CLIPSIBLINGS: nsDialogs creates its controls
  ; without the clip bit, and this one sits on top of two raw statics. The type
  ; bits (SS_TYPEMASK, 0x1F) are cleared first: in RTL nsDialogs makes the label
  ; SS_RIGHT, and SS_RIGHT | SS_CENTER is SS_ICON, which never draws the tick.
  System::Call "user32::GetWindowLongW(p ${OUT}, i ${CV_GWL_STYLE}) i .r1"
  IntOp $1 $1 & 0xFFFFFFE0
  IntOp $1 $1 | 0x04000201
  System::Call "user32::SetWindowLongW(p ${OUT}, i ${CV_GWL_STYLE}, i $1)"
  !insertmacro CV_RAISE ${OUT}
  !if "${FONT}" != ""
    SendMessage ${OUT} ${WM_SETFONT} ${FONT} 1
  !endif
  ${NSD_OnClick} ${OUT} ${HANDLER}
!macroend

; The launch checkbox's two live halves, on a nsDialogs page, over the box the
; band already drew.
!macro CV_LAUNCH_LIVE
  IntOp $R9 $CvBoxY - $CvBandY
  IntOp $R8 $CvBoxX + $CvRingPx
  IntOp $R7 $R9 + $CvRingPx
  IntOp $R6 $CvRingPx + $CvRingPx
  IntOp $R5 $CvBoxS - $R6
  !insertmacro CV_CLICK_FACE $R8 $R7 $R5 $R5 "${CV_CARD}" "${CV_ACCENT}" $CvFontTick CvToggleLaunch $CvBoxFace
  !insertmacro CV_CHECK_PAINT $CvBoxFace $CvLaunchAtFinish
  ; The RING is the box's edge. Handing CV_HIT the face here is what painted the
  ; checked box flat grey on the ready and finish pages (see CvBoxEdge above).
  !insertmacro CV_HIT "" $CvBoxX $R9 $CvBoxEdge CvToggleLaunch
!macroend

; The install location, as read-only text inside the card. Used by every state
; after the options page, where the path is settled.
!macro CV_PATH_LTR HWND
  ; Keep drive letters, separators and mixed-script folder names in path order.
  Push $9
  System::Call "user32::GetWindowLongW(p ${HWND}, i ${CV_GWL_EXSTYLE}) i .s"
  Pop $9
  IntOp $9 $9 & 0xFFBFCFFF
  System::Call "user32::SetWindowLongW(p ${HWND}, i ${CV_GWL_EXSTYLE}, i $9)"
  Pop $9
!macroend

!macro CV_PATH_READONLY PARENT
  IntOp $R9 $CvFieldY - $CvBandY
  !insertmacro CV_BOXED ${PARENT} $CvFieldX $R9 $CvFieldW $CvFieldH "${CV_CARD}" "${CV_INK}" $R3 $R2
  SendMessage $R2 ${WM_SETFONT} $CvFontBody 1
  ; CV_BOXED's face is SS_CENTER (it is normally a chip caption); a path is read
  ; from its left edge, and centring a long one clips BOTH ends - measured
  ; 2026-09-05, the finish page showed "\C--Users-dev-Desktop-Creator\db80...".
  ; The two alignment bits go, SS_CENTERIMAGE stays, and two leading spaces give
  ; the text the same inset the editable field's client area has.
  ; `.r9` in a System::Call output is $9, NOT $R9 - the plugin numbers $R0-$R9 as
  ; r10-r19. MEASURED 2026-09-05: written as `.r9` with $R9 read back, this wrote
  ; (fieldY - bandY) minus its own low two bits into GWL_STYLE, which cleared
  ; WS_VISIBLE and left the field as a flat #7E878B rectangle on the progress,
  ; finish and removal pages at once.
  System::Call "user32::GetWindowLongW(p $R2, i ${CV_GWL_STYLE}) i .r9"
  IntOp $8 $9 & 3
  IntOp $9 $9 - $8
  System::Call "user32::SetWindowLongW(p $R2, i ${CV_GWL_STYLE}, i $9)"
  !insertmacro CV_PATH_LTR $R2
  SendMessage $R2 ${WM_SETTEXT} 0 "STR:  $INSTDIR"
!macroend

; The bar and the detail line of an MUI InstFiles page: NSIS's own controls,
; moved onto the band's rows and restyled, so the progress the user sees is the
; section's own and continuous.
!macro CV_INSTFILES_BAND
  ShowWindow $CvBar ${SW_HIDE}
  IntOp $2 $CvBarY - $CvBandY
  GetDlgItem $1 $0 1004
  ${If} $1 <> 0
    System::Call "user32::SetWindowPos(p $1, p 0, i $CvPad, i $2, i $CvBarW, i $CvBarH, i ${CV_SWP_NOZORDER})"
    System::Call 'UXTHEME::SetWindowTheme(p $1, w " ", w " ")'
    SendMessage $1 ${PBM_SETBKCOLOR} 0 ${CV_BGR_TRACK}
    SendMessage $1 ${PBM_SETBARCOLOR} 0 ${CV_BGR_ACCENT}
    !insertmacro CV_RAISE $1
  ${EndIf}
  IntOp $2 $CvDetailY - $CvBandY
  IntOp $3 $CvClientW - $CvPad
  IntOp $3 $3 - $CvPad
  ${CV_PX} $4 ${CV_DETAIL_H}
  GetDlgItem $1 $0 1006
  ${If} $1 <> 0
    System::Call "user32::SetWindowPos(p $1, p 0, i $CvPad, i $2, i $3, i $4, i ${CV_SWP_NOZORDER})"
    SetCtlColors $1 "${CV_MUTED}" "${CV_BG}"
    SendMessage $1 ${WM_SETFONT} $CvFontSmall 1
    !insertmacro CV_RAISE $1
    ShowWindow $CvDetailLbl ${SW_HIDE}
  ${EndIf}
  ; The log listview and its "show details" button.
  GetDlgItem $1 $0 1016
  ShowWindow $1 ${SW_HIDE}
  GetDlgItem $1 $0 1027
  ShowWindow $1 ${SW_HIDE}
!macroend

Function CvToggleLaunch
  Pop $0
  ${If} $CvLaunchAtFinish = ${BST_CHECKED}
    StrCpy $CvLaunchAtFinish ${BST_UNCHECKED}
  ${Else}
    StrCpy $CvLaunchAtFinish ${BST_CHECKED}
  ${EndIf}
  !insertmacro CV_CHECK_PAINT $CvBoxFace $CvLaunchAtFinish
FunctionEnd

; --- 1. install options -----------------------------------------------------
; THE page, in its `ready` state. It replaces MUI's welcome page, its directory
; page and its start-menu page: BRAND-SPEC section 9 wants one page.
Function CvPageOptions
  Call SkipIfPassive
  Call CvStopFocus
  Call CvFocusReset
  Call CvFormatSize
  nsDialogs::Create 1018
  Pop $CvDlg
  ${If} $CvDlg == error
    Abort
  ${EndIf}
  nsDialogs::SetRTL $(^RTL)
  StrCpy $0 $CvDlg
  Call CvPlaceBand

  !insertmacro CV_BAND_STATICS $CvDlg "$(CV_TXT_DETAIL_READY)" "$(CV_TXT_LAUNCH)"
  ; Nothing about progress is on screen until Install is pressed (owner,
  ; 2026-09-08). The row is built - so this page has the installing page's exact
  ; layout - and hidden here; CvPageOptionsLeave shows it.
  !insertmacro CV_PROGRESS_ROW ${SW_HIDE}

  ; The path field, over the card's first cell. A themed edit paints a light 1-px
  ; frame of its own, so the theme goes, WS_EX_CLIENTEDGE goes, and the static
  ; underneath supplies the CV_LINE border - which is also its focus ring.
  IntOp $R9 $CvFieldY - $CvBandY
  !insertmacro CV_BOXED $CvDlg $CvFieldX $R9 $CvFieldW $CvFieldH "${CV_CARD}" "${CV_INK}" $R3 $R2
  StrCpy $R0 $R3
  ${NSD_CreateText} 0 0 0 0 "$INSTDIR"
  Pop $CvDirField
  !insertmacro CV_PATH_LTR $CvDirField
  ; The EDIT is one text line tall (CV_FIELD_TEXT_H) and centred in the box, not
  ; the box's full height: a single-line Win32 EDIT top-aligns its text, so a
  ; 44-px edit showed the path along the box's upper edge (owner, 2026-09-08).
  ; The BOX - border, focus ring, white face - and the Change chip beside it stay
  ; the full CV_FIELD_H at the same top, so the two read as one row.
  IntOp $R8 $CvFieldX + $CvRingPx
  ${CV_PX} $R6 ${CV_FIELD_TEXT_H}
  IntOp $R7 $CvFieldH - $R6
  IntOp $R7 $R7 / 2
  IntOp $R7 $R7 + $R9
  IntOp $R5 $CvRingPx + $CvRingPx
  IntOp $R5 $CvFieldW - $R5
  System::Call "user32::SetWindowPos(p $CvDirField, p 0, i $R8, i $R7, i $R5, i $R6, i ${CV_SWP_NOZORDER})"
  SetCtlColors $CvDirField "${CV_INK}" "${CV_CARD}"
  SendMessage $CvDirField ${WM_SETFONT} $CvFontBody 1
  System::Call 'UXTHEME::SetWindowTheme(p $CvDirField, w " ", w " ")'
  ; WS_CLIPSIBLINGS, or the border static underneath paints over the field - the
  ; defect the first screenshot of this layout showed.
  System::Call "user32::GetWindowLongW(p $CvDirField, i ${CV_GWL_STYLE}) i .r1"
  IntOp $1 $1 | ${CV_WS_CLIPSIBLINGS}
  System::Call "user32::SetWindowLongW(p $CvDirField, i ${CV_GWL_STYLE}, i $1)"
  System::Call "user32::GetWindowLongW(p $CvDirField, i ${CV_GWL_EXSTYLE}) i .r1"
  IntOp $2 $1 & ${CV_WS_EX_CLIENTEDGE}
  ${If} $2 <> 0
    IntOp $1 $1 - ${CV_WS_EX_CLIENTEDGE}
    System::Call "user32::SetWindowLongW(p $CvDirField, i ${CV_GWL_EXSTYLE}, i $1)"
    System::Call "user32::SetWindowPos(p $CvDirField, p 0, i 0, i 0, i 0, i 0, i ${CV_SWP_FRAMECHANGED})"
  ${EndIf}
  !insertmacro CV_RAISE $CvDirField
  StrCpy $1 $CvDirField
  StrCpy $2 $R0
  Call CvFocusWatch

  ; The "Change" chip: a bordered box, a nsDialogs label on top of it for the
  ; mouse, and a zero-size button for the keyboard.
  IntOp $R9 $CvFieldY - $CvBandY
  !insertmacro CV_BOXED $CvDlg $CvChangeX $R9 $CvChangeW $CvFieldH "${CV_CARD}" "${CV_ACCENT}" $R3 $R2
  StrCpy $R0 $R3
  IntOp $R8 $CvChangeX + $CvRingPx
  IntOp $R7 $R9 + $CvRingPx
  IntOp $R6 $CvRingPx + $CvRingPx
  IntOp $R5 $CvChangeW - $R6
  IntOp $R6 $CvFieldH - $R6
  !insertmacro CV_CLICK_FACE $R8 $R7 $R5 $R6 "${CV_CARD}" "${CV_ACCENT}" $CvFontBtn CvOnBrowse $R4
  SendMessage $R4 ${WM_SETTEXT} 0 "STR:$(CV_TXT_BROWSE)"
  !insertmacro CV_HIT "" $CvChangeX $R9 $R0 CvOnBrowse

  !insertmacro CV_LAUNCH_LIVE

  ; The bad-path message shares the detail line's row: one sentence per state,
  ; and an error is a state.
  StrCpy $CvDirError $CvDetailLbl

  ; Re-set after every control exists: the field is created before the chips, and
  ; on the 2026-09-05 run it showed as the bare border rectangle until something
  ; made it repaint. Setting the text last both fills it and invalidates it.
  ${NSD_SetText} $CvDirField "$INSTDIR"

  StrCpy $1 0
  Push "$(CV_TXT_STATE_READY)"
  Push "0%"
  Push "$(CV_TXT_DETAIL_READY)"
  Call CvSetState

  StrCpy $CvArgNext "$(CV_TXT_BTN_INSTALL)"
  StrCpy $CvArgCancel ""
  Call CvApplyButtons

  ; The focus watch. It belongs to THIS dialog and dies with it.
  Call CvStartFocus
  nsDialogs::Show
FunctionEnd

Function CvOnBrowse
  Pop $0
  nsDialogs::SelectFolderDialog "$(CV_TXT_LOCATION)" "$INSTDIR"
  Pop $1
  ${If} $1 == error
    Return
  ${EndIf}
  ${If} $1 == ""
    Return
  ${EndIf}
  ; MUI's directory page appends the product folder when the user browses to a
  ; container directory; do the same, so "Documents" does not become the install
  ; root. A folder already named after the product is taken as-is.
  ${GetFileName} $1 $2
  ${If} $2 != "${PRODUCTNAME}"
    StrCpy $1 "$1\${PRODUCTNAME}"
  ${EndIf}
  ${NSD_SetText} $CvDirField $1
FunctionEnd

Function CvPageOptionsLeave
  ${NSD_GetText} $CvDirField $0
  ; A usable install directory is an absolute local path: a drive letter, a colon
  ; and a backslash. NSIS has no path validator, so this is the check.
  StrCpy $1 $0 1 1
  StrCpy $2 $0 1 2
  ${If} $0 == ""
  ${OrIf} $1 != ":"
  ${OrIf} $2 != "\"
    SendMessage $CvDirError ${WM_SETTEXT} 0 "STR:$(CV_TXT_BADDIR)"
    SetCtlColors $CvDirError "${CV_DANGER}" "${CV_BG}"
    System::Call "user32::InvalidateRect(p $CvDirError, p 0, i 1)"
    Abort
  ${EndIf}
  ; The Install press is accepted: the progress row appears - "Ready to install",
  ; 0%, an empty bar, as CvPageOptions set them while it was hidden - and MUI's
  ; InstFiles page takes over from here with the same rows reading "Installing".
  !insertmacro CV_PROGRESS_ROW ${SW_SHOW}
  ; The page is really leaving now (a rejected path Aborts above and keeps its ring).
  Call CvStopFocus
  StrCpy $INSTDIR $0
FunctionEnd

; --- 1b. reinstall / maintenance --------------------------------------------
; Upstream's PageReinstall keeps every line of its logic: the WiX sweep, the
; SemverCompare, the uninstall-first branch and the two radio buttons that decide
; it. This code only PAINTS the page, from a call the generator inserts
; immediately before `nsDialogs::Show`.
;
; It is the first page a returning user sees, and until 2026-09-05 it was the one
; page nobody had photographed. MEASURED on the verifier's capture
; (installer-redesign-proof/verify2-06-maintenance.png): the two radio buttons were
; untouched Windows 11 controls - row y=1248 read #f7f9fa #005fb8 #ffffff #005fb8,
; a SECOND accent 2.04:1 from the #10373A chip on the same page, and the unselected
; one was an #f3f3f3 fill (1.05:1 on the canvas) inside an #aaaaaa ring (2.20:1),
; both under section 8's 3:1 floor, with #000000 labels. Upstream's paragraph
; started at the window edge while every other element on every other page starts
; at the 56-px gutter.
;
; The radios stay REAL BS_AUTORADIOBUTTONs: the group, the check state
; PageLeaveReinstall reads with BM_GETCHECK, the tab stop and the click are all
; still theirs. Only the PAINTING is replaced. Each one is moved onto a full-width
; row, given WS_CLIPSIBLINGS, and covered by a mark and a label of ours; a static
; without SS_NOTIFY answers WM_NCHITTEST with HTTRANSPARENT, so a click falls
; straight through to the radio underneath - the same mechanism the action chips
; use - and the handler repaints from BM_GETCHECK, so the mark cannot disagree
; with the control that decides whether the old version is uninstalled first.
;
; The two statics of a row are created ABOVE both radios, never between them:
; auto-radio exclusivity walks the sibling chain, and a window inserted between
; the two would break the group. Every new window goes to the top of the z-order,
; so the pair stays adjacent.

; One choice row. ${HWNDVAR} is upstream's radio button and $CvRowY the row's
; band-relative top; ${EDGEVAR} comes back holding the mark's border, which is
; also its focus ring, and ${FACEVAR} its face. Clobbers $0-$9 and $R4-$R9.
!macro CV_RADIO_ROW HWNDVAR EDGEVAR FACEVAR
  IntOp $R9 $CvClientW - $CvPad
  IntOp $R9 $R9 - $CvPad
  System::Call "user32::SetWindowPos(p ${HWNDVAR}, p 0, i $CvPad, i $CvRowY, i $R9, i $CvBtnH, i ${CV_SWP_NOZORDER})"
  System::Call "user32::GetWindowLongW(p ${HWNDVAR}, i ${CV_GWL_STYLE}) i .r1"
  IntOp $1 $1 | ${CV_WS_CLIPSIBLINGS}
  System::Call "user32::SetWindowLongW(p ${HWNDVAR}, i ${CV_GWL_STYLE}, i $1)"
  ; Upstream's own words and upstream's own enabled state, read off the control
  ; rather than restated here: the second choice is DISABLED when a downgrade is
  ; refused, and a mark that ignored that would offer a choice that does nothing.
  ${NSD_GetText} ${HWNDVAR} $CvRowText
  System::Call "user32::IsWindowEnabled(p ${HWNDVAR}) i .s"
  Pop $CvRowOn
  ; The row FILLER, created first and so lowest of the three: it covers the whole
  ; row in the canvas colour, which is what actually hides the radio underneath.
  ; MEASURED 2026-09-05: with only the mark and the label above it, the twenty
  ; device pixels of gap between them let the radio paint its own caption through,
  ; and the page read "AdAdd/Reinstall components".
  !insertmacro CV_STATIC $CvDlg $CvPad $CvRowY $R9 $CvBtnH ${CV_ST_LEFT} "" "${CV_INK}" "${CV_BG}" "" $R4
  ; and the radio itself is given the page colours, so nothing it paints outside
  ; the filler (it never should) would be a system surface either.
  SetCtlColors ${HWNDVAR} "${CV_INK}" "${CV_BG}"
  ; The mark, centred in the row and drawn exactly like the launch checkbox: one
  ; affordance, one design.
  IntOp $R8 $CvBtnH - $CvBoxS
  IntOp $R8 $R8 / 2
  IntOp $R8 $CvRowY + $R8
  !insertmacro CV_BOXED $CvDlg $CvPad $R8 $CvBoxS $CvBoxS "${CV_CARD}" "${CV_ACCENT}" ${EDGEVAR} ${FACEVAR}
  SendMessage ${FACEVAR} ${WM_SETFONT} $CvFontTick 1
  IntOp $R7 $CvPad + $CvBoxS
  ${CV_PX} $R6 10
  IntOp $R7 $R7 + $R6
  IntOp $R6 $CvClientW - $CvPad
  IntOp $R6 $R6 - $R7
  IntOp $R5 ${CV_ST_LEFT} | ${CV_SS_CENTERIMAGE}
  ${If} $CvRowOn = 0
    !insertmacro CV_STATIC $CvDlg $R7 $CvRowY $R6 $CvBtnH $R5 "" "${CV_MUTED}" "${CV_BG}" $CvFontBody $R4
  ${Else}
    !insertmacro CV_STATIC $CvDlg $R7 $CvRowY $R6 $CvBtnH $R5 "" "${CV_INK}" "${CV_BG}" $CvFontBody $R4
  ${EndIf}
  SendMessage $R4 ${WM_SETTEXT} 0 "STR:$CvRowText"
  StrCpy $1 ${HWNDVAR}
  StrCpy $2 ${EDGEVAR}
  Call CvFocusWatch
  ${NSD_OnClick} ${HWNDVAR} CvOnReinstallChoice
!macroend

; Both marks, painted from the controls' own BM_GETCHECK. There is no shadow
; variable to fall out of step with.
Function CvPaintReinstallChoice
  SendMessage $CvRadio1 ${BM_GETCHECK} 0 0 $CvRadioState
  !insertmacro CV_CHECK_PAINT $CvRadioFace1 $CvRadioState
  SendMessage $CvRadio2 ${BM_GETCHECK} 0 0 $CvRadioState
  !insertmacro CV_CHECK_PAINT $CvRadioFace2 $CvRadioState
FunctionEnd

; The click, which the radio underneath has already acted on. Upstream's own
; PageReinstallUpdateSelection still records the choice, so the page's decision
; keeps exactly one owner; this only repaints and hands over.
Function CvOnReinstallChoice
  Pop $0
  Call CvPaintReinstallChoice
  Call PageReinstallUpdateSelection
FunctionEnd

Function CvStyleReinstall
  ; Upstream hands this function its own registers: $R0 is the SemverCompare
  ; result, $R1 the paragraph, $R2 and $R3 the two radios and $R4 the dialog. Every
  ; drawing macro below clobbers $R0-$R9, and PageLeaveReinstall reads $R0 and $R2
  ; AFTER the page closes - so all five are saved here and put back at the end.
  ; Without that the page's own decision, reinstall or uninstall first, would be
  ; read out of whatever the painting happened to leave behind.
  StrCpy $CvSaveR0 $R0
  StrCpy $CvSaveR1 $R1
  StrCpy $CvSaveR2 $R2
  StrCpy $CvSaveR3 $R3
  StrCpy $CvSaveR4 $R4
  StrCpy $CvRadio1 $R2
  StrCpy $CvRadio2 $R3
  StrCpy $CvDlg $R4
  Call CvStopFocus
  Call CvFocusReset
  StrCpy $0 $CvDlg
  Call CvPlaceBand

  ; The heading, in the band's FIRST row and in the state line's type. Since
  ; 2026-09-08 the state line sits below the card, so this page - which has no
  ; card - lays its rows out top-down from the detail line's row instead of
  ; borrowing the other pages' rows. `alreadyInstalled` is upstream's LangString -
  ; the one it puts in the header on all three branches.
  IntOp $R9 $CvDetailY - $CvBandY
  IntOp $R8 $CvClientW - $CvPad
  IntOp $R8 $R8 - $CvPad
  ${CV_PX} $R7 ${CV_STATE_H}
  !insertmacro CV_STATIC $CvDlg $CvPad $R9 $R8 $R7 ${CV_ST_LEFT} "" "${CV_INK}" "${CV_BG}" $CvFontState $R0
  SendMessage $R0 ${WM_SETTEXT} 0 "STR:$(alreadyInstalled)"

  ; Upstream's paragraph, 12 px under the heading and two body lines tall (40 px;
  ; the 30 px it used to get between the detail and card rows clipped a wrapped
  ; second line), moved into the gutter and given the page's body type. It keeps
  ; its own control and its own words.
  IntOp $R9 $R9 + $R7
  ${CV_PX} $R7 12
  IntOp $R9 $R9 + $R7
  ${CV_PX} $R7 40
  System::Call "user32::SetWindowPos(p $CvSaveR1, p 0, i $CvPad, i $R9, i $R8, i $R7, i ${CV_SWP_NOZORDER})"
  SetCtlColors $CvSaveR1 "${CV_INK}" "${CV_BG}"
  SendMessage $CvSaveR1 ${WM_SETFONT} $CvFontBody 1
  System::Call "user32::GetWindowLongW(p $CvSaveR1, i ${CV_GWL_STYLE}) i .r1"
  IntOp $1 $1 | ${CV_WS_CLIPSIBLINGS}
  System::Call "user32::SetWindowLongW(p $CvSaveR1, i ${CV_GWL_STYLE}, i $1)"

  ; The two choices, 12 px under the paragraph, 12 px apart. $R9 and $R7 still
  ; hold the paragraph's top and height; CV_RADIO_ROW clobbers $R4-$R9, so the gap
  ; is recomputed after the first row.
  IntOp $CvRowY $R9 + $R7
  ${CV_PX} $R9 12
  IntOp $CvRowY $CvRowY + $R9
  !insertmacro CV_RADIO_ROW $CvRadio1 $CvRadioEdge1 $CvRadioFace1
  ${CV_PX} $R9 12
  IntOp $CvRowY $CvRowY + $CvBtnH
  IntOp $CvRowY $CvRowY + $R9
  !insertmacro CV_RADIO_ROW $CvRadio2 $CvRadioEdge2 $CvRadioFace2
  Call CvPaintReinstallChoice

  StrCpy $CvArgNext "$(CV_TXT_BTN_INSTALL)"
  StrCpy $CvArgCancel ""
  Call CvApplyButtons
  Call CvStartFocus

  StrCpy $R0 $CvSaveR0
  StrCpy $R1 $CvSaveR1
  StrCpy $R2 $CvSaveR2
  StrCpy $R3 $CvSaveR3
  StrCpy $R4 $CvSaveR4
FunctionEnd

; --- 2. progress ------------------------------------------------------------
; The same page in its `installing` state. MUI's InstFiles page owns the install
; section's progress and the abort path, so it is kept whole and moved onto the
; band; its own bar is the one that runs and its status line is the detail line.
;
; SetAutoClose: with the log gone there is nothing to read here and nothing to
; decide, so the page hands over to the finish page by itself.
Function CvInstFilesShow
  SetAutoClose true
  Call CvFormatSize
  FindWindow $0 "#32770" "" $HWNDPARENT
  Call CvPlaceBand
  !insertmacro CV_BAND_STATICS $0 "$(CV_TXT_DETAIL_INSTALLING)" "$(CV_TXT_LAUNCH)"
  !insertmacro CV_INSTFILES_BAND
  !insertmacro CV_PATH_READONLY $0
  StrCpy $1 -1
  ; No percentage: see the STILL NOT RIGHT note at the top of this file. NSIS's
  ; own bar is the progress indicator on this page.
  Push "$(CV_TXT_STATE_INSTALLING)"
  Push ""
  Push ""
  Call CvSetState
  StrCpy $CvArgNext ""
  StrCpy $CvArgCancel "$(CV_TXT_BTN_CANCEL)"
  Call CvApplyButtons
FunctionEnd

; --- 3. finish --------------------------------------------------------------
; The same page in its `installed` state.
Function CvPageFinish
  Call SkipIfPassive
  Call CvStopFocus
  Call CvFocusReset
  Call CvFormatSize
  nsDialogs::Create 1018
  Pop $CvDlg
  ${If} $CvDlg == error
    Abort
  ${EndIf}
  nsDialogs::SetRTL $(^RTL)
  StrCpy $0 $CvDlg
  Call CvPlaceBand

  !insertmacro CV_BAND_STATICS $CvDlg "$(CV_TXT_DETAIL_INSTALLED)" "$(CV_TXT_LAUNCH)"
  !insertmacro CV_PATH_READONLY $CvDlg
  !insertmacro CV_LAUNCH_LIVE

  StrCpy $1 100
  Push "$(CV_TXT_STATE_INSTALLED)"
  Push "100%"
  Push "$(CV_TXT_DETAIL_INSTALLED)"
  Call CvSetState

  ; The last page: no way back into a finished install, and a Cancel would be a
  ; lie.
  StrCpy $CvArgNext "$(CV_TXT_BTN_CLOSE)"
  StrCpy $CvArgCancel ""
  Call CvApplyButtons

  Call CvStartFocus
  nsDialogs::Show
  ${NSD_FreeImage} $CvHeroBmp
FunctionEnd

Function CvPageFinishLeave
  Call CvStopFocus
  ${If} $CvLaunchAtFinish = ${BST_CHECKED}
    Call RunMainBinary
  ${EndIf}
FunctionEnd

; --- 4. uninstall confirm ---------------------------------------------------
; The same page in its `removal` state, and the only page of either program that
; is not one of MUI's.
;
; WHY IT HAD TO BECOME OURS. Upstream puts the `delete the application data`
; switch on MUI's uninstConfirm page, which is a classic dialog. nsDialogs'
; click callbacks only reach the dialog nsDialogs itself created, so on that page
; NO CODE OF OURS CAN RUN when the user toggles anything - which means the switch
; can only be drawn by Windows, and Windows draws it in the SYSTEM accent.
; MEASURED 2026-09-05 on the verifier's capture: checked, [115,1484 120x80] held
; #005fb8 x578 - 2.04:1 from the #10373A chip twenty device pixels away, a second
; accent on a page this lane ships as its own proof; unchecked, row y=1522 read
; #626262 #aaaaaa #f3f3f3, a 1.05:1 fill inside a 2.20:1 ring, both under section
; 8's 3:1 floor, with a #000000 label. Two designs for one affordance: the
; installer's launch checkbox on the same row of the same layout is a #10373A box
; with a white check.
;
; So MUI's confirm page is replaced by this custom nsDialogs page (generator patch
; P15) and the switch is drawn by the same code as the launch checkbox.
;
; THE SWITCH IS STILL A REAL WINDOWS CHECKBOX, and that is the point. It is a
; zero-size BS_AUTOCHECKBOX - the pattern the action chips and the launch checkbox
; already use - so it keeps its tab stop, Space still toggles it, and the state is
; still read with BM_GETCHECK (un.CvPageRemoveLeave, in the template beside the
; variable it writes, one line unchanged from upstream's un.ConfirmLeave). The
; drawn box is painted FROM that BM_GETCHECK on every change and holds no state of
; its own, so the stand-in cannot fall out of sync with the switch that deletes
; the user's data - which is the objection that kept it a system control.
!macro CV_UNDATA_LIVE
  IntOp $R9 $CvBoxY - $CvBandY
  ${NSD_CreateCheckBox} 0 0 0 0 ""
  Pop $CvUnDataBox
  System::Call "user32::SetWindowPos(p $CvUnDataBox, p 0, i $CvBoxX, i $R9, i 0, i 0, i ${CV_SWP_NOZORDER})"
  ${NSD_OnClick} $CvUnDataBox un.CvUnDataChanged
  ; The ring is the box's EDGE, never the face that carries the tick: handing
  ; CV_HIT the face is what painted the installer's checked box flat grey on
  ; 2026-09-05 (see CvBoxEdge).
  StrCpy $1 $CvUnDataBox
  StrCpy $2 $CvBoxEdge
  Call un.CvFocusWatch
  ; The face, which carries the mouse.
  IntOp $R8 $CvBoxX + $CvRingPx
  IntOp $R7 $R9 + $CvRingPx
  IntOp $R6 $CvRingPx + $CvRingPx
  IntOp $R5 $CvBoxS - $R6
  !insertmacro CV_CLICK_FACE $R8 $R7 $R5 $R5 "${CV_CARD}" "${CV_ACCENT}" $CvFontTick un.CvUnDataToggle $CvBoxFace
  Call un.CvUnDataPaint
!macroend

; The drawn box, painted from the switch. The only place the tick is decided.
Function un.CvUnDataPaint
  SendMessage $CvUnDataBox ${BM_GETCHECK} 0 0 $CvUnDataState
  !insertmacro CV_CHECK_PAINT $CvBoxFace $CvUnDataState
FunctionEnd

; The switch answered a click or a Space of its own and has already toggled.
Function un.CvUnDataChanged
  Pop $0
  Call un.CvUnDataPaint
FunctionEnd

; A click on the drawn face. The state is moved with BM_SETCHECK rather than
; BM_CLICK: BM_CLICK posts a mouse pair at (0,0), which is outside a zero-size
; control's client rectangle, so the button would not toggle at all.
Function un.CvUnDataToggle
  Pop $0
  SendMessage $CvUnDataBox ${BM_GETCHECK} 0 0 $0
  ${If} $0 = ${BST_CHECKED}
    SendMessage $CvUnDataBox ${BM_SETCHECK} ${BST_UNCHECKED} 0
  ${Else}
    SendMessage $CvUnDataBox ${BM_SETCHECK} ${BST_CHECKED} 0
  ${EndIf}
  Call un.CvUnDataPaint
FunctionEnd

Function un.CvPageRemove
  Call un.SkipIfPassive
  Call un.CvStopFocus
  Call un.CvFocusReset
  Call un.CvFormatSize
  nsDialogs::Create 1018
  Pop $CvDlg
  ${If} $CvDlg == error
    Abort
  ${EndIf}
  nsDialogs::SetRTL $(^RTL)
  StrCpy $0 $CvDlg
  Call un.CvPlaceBand

  !insertmacro CV_BAND_STATICS $CvDlg "$(CV_TXT_DETAIL_REMOVE)" "$(CV_TXT_DELETE_DATA)"
  ; Upstream's own localized words for the switch, over the compile-time marker.
  SendMessage $CvBoxLbl ${WM_SETTEXT} 0 "STR:$(deleteAppData)"
  !insertmacro CV_PATH_READONLY $CvDlg
  !insertmacro CV_UNDATA_LIVE

  StrCpy $1 0
  Push "$(CV_TXT_STATE_REMOVE)"
  Push "0%"
  Push "$(CV_TXT_DETAIL_REMOVE)"
  Call un.CvSetState
  StrCpy $CvArgNext "$(CV_TXT_BTN_UNINSTALL)"
  StrCpy $CvArgCancel ""
  Call un.CvApplyButtons

  ; The hero bitmap is NOT freed here: the removal progress page still shows it.
  Call un.CvStopFocus
  Call un.CvStartFocus
  nsDialogs::Show
FunctionEnd

Function un.CvInstFilesShow
  SetAutoClose true
  Call un.CvFormatSize
  FindWindow $0 "#32770" "" $HWNDPARENT
  Call un.CvPlaceBand
  !insertmacro CV_BAND_STATICS $0 "$(CV_TXT_DETAIL_REMOVING)" ""
  !insertmacro CV_INSTFILES_BAND
  !insertmacro CV_PATH_READONLY $0
  StrCpy $1 -1
  Push "$(CV_TXT_STATE_REMOVING)"
  Push ""
  Push ""
  Call un.CvSetState
  StrCpy $CvArgNext ""
  StrCpy $CvArgCancel "$(CV_TXT_BTN_CANCEL)"
  Call un.CvApplyButtons
FunctionEnd
; --- Codevalanche P6 end ---------------------------------------------------

; Installer pages, must be ordered as they appear
; 1. Welcome page: GONE. BRAND-SPEC-20260905 section 9 gives the installer ONE
; page that only changes state, so the welcome copy, the install options and the
; finish message are three states of the same canvas rather than three pages.
; The options page (P7) is the first thing the user sees.

; 2. License Page (if defined)
!if "${LICENSE}" != ""
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
  !insertmacro MUI_PAGE_LICENSE "${LICENSE}"
!endif

; 3. Install mode (if it is set to `both`)
!if "${INSTALLMODE}" == "both"
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
  !insertmacro MULTIUSER_PAGE_INSTALLMODE
!endif

; 4. Custom page to ask user if he wants to reinstall/uninstall
;    only if a previous installation was detected
Var ReinstallPageCheck
Page custom PageReinstall PageLeaveReinstall

; Find a previous WiX installation and set $R6 to its uninstall registry key, or to "" if none.
;
; A WiX installer stores the installation info in registry
; using a UUID and so we have to loop through all keys under
; `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`
; and check if `DisplayName` and `Publisher` keys match ${PRODUCTNAME} and ${MANUFACTURER}
;
; This has a potential issue that there maybe another installation that matches
; our ${PRODUCTNAME} and ${MANUFACTURER} but wasn't installed by our WiX installer,
; however, this should be fine since the user will have to confirm the uninstallation
; and they can chose to abort it if doesn't make sense.
Function FindWixInstall
  StrCpy $R6 ""
  StrCpy $0 0
  wix_loop:
    EnumRegKey $1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" $0
    StrCmp $1 "" wix_loop_done ; Exit loop if there is no more keys to loop on
    IntOp $0 $0 + 1
    ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "DisplayName"
    ReadRegStr $R1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "Publisher"
    StrCmp "$R0$R1" "${PRODUCTNAME}${MANUFACTURER}" 0 wix_loop
    ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1" "UninstallString"
    ${StrCase} $R1 $R0 "L"
    ${StrLoc} $R0 $R1 "msiexec" ">"
    StrCmp $R0 0 0 wix_loop_done
    StrCpy $R6 "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$1"
  wix_loop_done:
FunctionEnd

Function PageReinstall
  ; Uninstall previous WiX installation if exists.
  Call FindWixInstall
  ${If} $R6 != ""
    StrCpy $WixMode 1
    Goto compare_version
  ${EndIf}

  ; Check if there is an existing installation, if not, abort the reinstall page
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" ""
  ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"
  ${IfThen} "$R0$R1" == "" ${|} Abort ${|}

  ; Compare this installar version with the existing installation
  ; and modify the messages presented to the user accordingly
  compare_version:
  StrCpy $R4 "$(older)"
  ${If} $WixMode = 1
    ReadRegStr $R0 HKLM "$R6" "DisplayVersion"
  ${Else}
    ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${EndIf}
  ${IfThen} $R0 == "" ${|} StrCpy $R4 "$(unknown)" ${|}

  nsis_tauri_utils::SemverCompare "${VERSION}" $R0
  Pop $R0

  ; Read the install choice header through $R5 so a custom language file that only
  ; defines the misspelled `choowHowToInstall` still shows its own text
  ; TODO: remove the `choowHowToInstall` fallback in a future major version
  StrCpy $R5 "$(chooseHowToInstall)"
  ${IfThen} $R5 == "" ${|} StrCpy $R5 "$(choowHowToInstall)" ${|}

  ; Reinstalling the same version
  ${If} $R0 = 0
    StrCpy $R1 "$(alreadyInstalledLong)"
    StrCpy $R2 "$(addOrReinstall)"
    StrCpy $R3 "$(uninstallApp)"
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$(chooseMaintenanceOption)"
  ; Upgrading
  ${ElseIf} $R0 = 1
    StrCpy $R1 "$(olderOrUnknownVersionInstalled)"
    StrCpy $R2 "$(uninstallBeforeInstalling)"
    StrCpy $R3 "$(dontUninstall)"
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$R5"
  ; Downgrading
  ${ElseIf} $R0 = -1
    StrCpy $R1 "$(newerVersionInstalled)"
    StrCpy $R2 "$(uninstallBeforeInstalling)"
    !if "${ALLOWDOWNGRADES}" == "true"
      StrCpy $R3 "$(dontUninstall)"
    !else
      StrCpy $R3 "$(dontUninstallDowngrade)"
    !endif
    !insertmacro MUI_HEADER_TEXT "$(alreadyInstalled)" "$R5"
  ${Else}
    Abort
  ${EndIf}

  ; --- Codevalanche P22 ----------------------------------------------------
  ; Owner, 12 Oct 2026: no "Uninstall before installing". An install NSIS
  ; owns is updated in place, where the rollback keeps the previous version
  ; aside; this page (whose first choice uninstalled it) is skipped. A
  ; downgrade is refused with nothing changed. WiX migration stays upstream.
  !ifmacrodef CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS
    ${If} $WixMode <> 1
      !if "${ALLOWDOWNGRADES}" == "false"
        ${If} $R0 = -1
          ReadRegStr $R5 SHCTX "${UNINSTKEY}" "DisplayVersion"
          MessageBox MB_OK|MB_ICONINFORMATION "$(CV_MSG_DOWNGRADE)"
          SetErrorLevel 2
          Quit
        ${EndIf}
      !endif
      Abort
    ${EndIf}
  !endif
  ; -------------------------------------------------------------------------

  ; Skip showing the page if passive
  ;
  ; Note that we don't call this earlier at the beginning
  ; of this function because we need to populate some variables
  ; related to current installed version if detected and whether
  ; we are downgrading or not.
  ${If} $PassiveMode = 1
    Call PageLeaveReinstall
  ${Else}
    nsDialogs::Create 1018
    Pop $R4
    ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}

    ${NSD_CreateLabel} 0 0 100% 24u $R1
    Pop $R1

    ${NSD_CreateRadioButton} 30u 50u -30u 8u $R2
    Pop $R2
    ${NSD_OnClick} $R2 PageReinstallUpdateSelection

    ${NSD_CreateRadioButton} 30u 70u -30u 8u $R3
    Pop $R3
    ; Disable this radio button if downgrading and downgrades are disabled
    !if "${ALLOWDOWNGRADES}" == "false"
      ${IfThen} $R0 = -1 ${|} EnableWindow $R3 0 ${|}
    !endif
    ${NSD_OnClick} $R3 PageReinstallUpdateSelection

    ; Check the first radio button if this the first time
    ; we enter this page or if the second button wasn't
    ; selected the last time we were on this page
    ${If} $ReinstallPageCheck <> 2
      SendMessage $R2 ${BM_SETCHECK} ${BST_CHECKED} 0
    ${Else}
      SendMessage $R3 ${BM_SETCHECK} ${BST_CHECKED} 0
    ${EndIf}

    ${NSD_SetFocus} $R2
    ; --- Codevalanche P13 --------------------------------------------------
    Call CvStyleReinstall
    ; -----------------------------------------------------------------------
    nsDialogs::Show
  ${EndIf}
FunctionEnd
Function PageReinstallUpdateSelection
  ${NSD_GetState} $R2 $R1
  ${If} $R1 == ${BST_CHECKED}
    StrCpy $ReinstallPageCheck 1
  ${Else}
    StrCpy $ReinstallPageCheck 2
  ${EndIf}
FunctionEnd
Function PageLeaveReinstall
  ; --- Codevalanche P16 ----------------------------------------------------
  Call CvStopFocus
  ; -------------------------------------------------------------------------
  ${NSD_GetState} $R2 $R1

  ; If migrating from Wix, always uninstall
  ${If} $WixMode = 1
    Goto reinst_uninstall
  ${EndIf}

  ; In update mode, always proceeds without uninstalling
  ${If} $UpdateMode = 1
    Goto reinst_done
  ${EndIf}

  ; $R0 holds whether same(0)/upgrading(1)/downgrading(-1) version
  ; $R1 holds the radio buttons state:
  ;   1 => first choice was selected
  ;   0 => second choice was selected
  ${If} $R0 = 0 ; Same version, proceed
    ${If} $R1 = 1              ; User chose to add/reinstall
      Goto reinst_done
    ${Else}                    ; User chose to uninstall
      Goto reinst_uninstall
    ${EndIf}
  ${ElseIf} $R0 = 1 ; Upgrading
    ${If} $R1 = 1              ; User chose to uninstall
      Goto reinst_uninstall
    ${Else}
      Goto reinst_done         ; User chose NOT to uninstall
    ${EndIf}
  ${ElseIf} $R0 = -1 ; Downgrading
    ${If} $R1 = 1              ; User chose to uninstall
      Goto reinst_uninstall
    ${Else}
      Goto reinst_done         ; User chose NOT to uninstall
    ${EndIf}
  ${EndIf}

  reinst_uninstall:
    ; --- Codevalanche P22 --------------------------------------------------
    ; Unreachable for an NSIS install since the page is skipped (above); a
    ; guard all the same, so no path can uninstall what the rollback keeps.
    !ifmacrodef CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS
      ${If} $WixMode <> 1
        Goto reinst_done
      ${EndIf}
    !endif
    ; -----------------------------------------------------------------------
    HideWindow
    ClearErrors

    ${If} $WixMode = 1
      ReadRegStr $R1 HKLM "$R6" "UninstallString"
      ExecWait '$R1' $0
    ${Else}
      ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
      ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"
      ${IfThen} $UpdateMode = 1 ${|} StrCpy $R1 "$R1 /UPDATE" ${|} ; append /UPDATE
      ${IfThen} $PassiveMode = 1 ${|} StrCpy $R1 "$R1 /P" ${|} ; append /P
      StrCpy $R1 "$R1 _?=$4" ; append uninstall directory
      ExecWait '$R1' $0
    ${EndIf}

    BringToFront

    ${IfThen} ${Errors} ${|} StrCpy $0 2 ${|} ; ExecWait failed, set fake exit code

    ${If} $0 <> 0
    ${OrIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ; User cancelled wix uninstaller? return to select un/reinstall page
      ${If} $WixMode = 1
      ${AndIf} $0 = 1602
        Abort
      ${EndIf}

      ; User cancelled NSIS uninstaller? return to select un/reinstall page
      ${If} $0 = 1
        Abort
      ${EndIf}

      ; Other errors? show generic error message and return to select un/reinstall page
      MessageBox MB_ICONEXCLAMATION "$(unableToUninstall)"
      Abort
    ${EndIf}

    ; The NSIS uninstaller was run in place (`_?=`), so it cannot delete itself
    ; and the install directory, clean them up here once the uninstall succeeded
    ; https://nsis.sourceforge.io/Docs/Chapter3.html#:~:text=path%20contains%20spaces.-,3.2.3%20Examples,-installer.exe%20/NCRC
    ${If} $WixMode = 0
    ${AndIf} $4 != ""
      Delete "$4\uninstall.exe"
      RMDir "$4"
    ${EndIf}
  reinst_done:
FunctionEnd

; --- Codevalanche P7 -------------------------------------------------------
; 5. Install options: location, desktop shortcut and launch-at-finish on ONE
; page, replacing MUI's directory page. The two checkboxes used to live on the
; finish page as MUI's `show readme` and `run` toggles.
Page custom CvPageOptions CvPageOptionsLeave
;
; 6. Start menu folder. The page itself is gone - it asked a question with one
; sensible answer - but MUI's WRITE_BEGIN/WRITE_END plumbing in the install
; section stays, and with no registry keys declared MUI_STARTMENU_GETFOLDER
; resolves $AppStartMenuFolder to MUI_STARTMENUPAGE_DEFAULTFOLDER, i.e. exactly
; the folder the page would have offered. `Skip` is upstream's own function.
Var AppStartMenuFolder
!if "${STARTMENUFOLDER}" != ""
  !define MUI_STARTMENUPAGE_DEFAULTFOLDER "${STARTMENUFOLDER}"
!endif
!define MUI_PAGE_CUSTOMFUNCTION_PRE Skip
!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder
;
; 7. Progress: the SAME page in its `installing` state. Upstream's InstFiles
; page is kept whole - it owns the install section's progress reporting and the
; abort path - and is moved onto the band and restyled in its SHOW hook.
; `ShowInstDetails nevershow` in the UI block removed the log listview.
!define MUI_PAGE_CUSTOMFUNCTION_SHOW CvInstFilesShow
!insertmacro MUI_PAGE_INSTFILES
; ---------------------------------------------------------------------------

; --- Codevalanche P8 -------------------------------------------------------
; 8. Finish. MUI's finish page carried two checkboxes wearing the wrong names:
; `SHOWREADME` created the desktop shortcut and `RUN` launched the app. The
; shortcut choice moved to the options page (P7); the launch toggle is still
; here, still calling RunMainBinary, so the behaviour is the one that shipped.
;
; MUI_FINISHPAGE_NOAUTOCLOSE is gone with the page that read it: it was only
; ever consulted inside MUI_PAGE_FINISH's GUIInit (Pages/Finish.nsh:100), and
; without MUI_PAGE_FINISH nothing calls SetAutoClose at all - which is the same
; result the define produced.
Page custom CvPageFinish CvPageFinishLeave
; ---------------------------------------------------------------------------

Function RunMainBinary
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd

; Uninstaller Pages
; 1. Confirm uninstall page
Var DeleteAppDataCheckboxState
; --- Codevalanche P15 ------------------------------------------------------
; MUI's uninstConfirm page and the two functions that hung off it are replaced
; by un.CvPageRemove (desktop/src-tauri/installer-ui.nsh): it paints the band
; every other state paints and draws the app-data switch the way the installer
; draws its launch checkbox, because a classic MUI dialog cannot answer a click
; and so cannot be drawn by us at all.
;
; The switch is still a real zero-size BS_AUTOCHECKBOX and the read below is
; upstream's own un.ConfirmLeave line, moved next to the variable it writes.
Function un.CvPageRemoveLeave
  Call un.CvStopFocus
  SendMessage $CvUnDataBox ${BM_GETCHECK} 0 0 $DeleteAppDataCheckboxState
FunctionEnd
UninstPage custom un.CvPageRemove un.CvPageRemoveLeave
; ---------------------------------------------------------------------------

; 2. Uninstalling Page
; --- Codevalanche P12 ------------------------------------------------------
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.CvInstFilesShow
; ---------------------------------------------------------------------------
!insertmacro MUI_UNPAGE_INSTFILES

;Languages
; PageReinstall reads the misspelled `choowHowToInstall` as a fallback, and makensis warns
; about a language string that is read but never set, so default it to an empty string for
; every language. This runs before the language files are included, so a custom language
; file that only defines the old spelling overrides the default and the fallback shows its
; text. `0` as the language id means the language inserted right above.
; TODO: remove the `choowHowToInstall` fallback in a future major version
{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
LangString choowHowToInstall 0 ""
{{/each}}
!insertmacro MUI_RESERVEFILE_LANGDLL
; Generated by scripts/codevalanche-installer-localization.mjs.
LangString CV_TXT_WORDMARK ${LANG_ENGLISH} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_ENGLISH} "Coding agents on your own machine."
LangString CV_TXT_FACT1 ${LANG_ENGLISH} "Runs on this computer"
LangString CV_TXT_FACT2 ${LANG_ENGLISH} "Your models, your keys"
LangString CV_TXT_FACT3 ${LANG_ENGLISH} "No Codevalanche account needed"
LangString CV_TXT_STATE_READY ${LANG_ENGLISH} "Ready to install"
LangString CV_TXT_STATE_INSTALLING ${LANG_ENGLISH} "Installing"
LangString CV_TXT_STATE_INSTALLED ${LANG_ENGLISH} "Installed"
LangString CV_TXT_STATE_REMOVE ${LANG_ENGLISH} "Ready to remove"
LangString CV_TXT_STATE_REMOVING ${LANG_ENGLISH} "Removing"
LangString CV_TXT_DETAIL_READY ${LANG_ENGLISH} "Codevalanche will be installed in the folder below."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_ENGLISH} "Extracting files"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_ENGLISH} "Everything is in place. Open it whenever you are ready."
LangString CV_TXT_DETAIL_REMOVE ${LANG_ENGLISH} "The app goes; what you made with it stays."
LangString CV_TXT_DETAIL_REMOVING ${LANG_ENGLISH} "Removing files"
LangString CV_TXT_LOCATION ${LANG_ENGLISH} "Install location"
LangString CV_TXT_SIZE ${LANG_ENGLISH} "Estimated size"
LangString CV_TXT_BROWSE ${LANG_ENGLISH} "Change"
LangString CV_TXT_BADDIR ${LANG_ENGLISH} "Choose a full path on a local drive."
LangString CV_TXT_LAUNCH ${LANG_ENGLISH} "Launch Codevalanche when installation completes"
LangString CV_TXT_DELETE_DATA ${LANG_ENGLISH} "Delete the application data"
LangString CV_TXT_BTN_INSTALL ${LANG_ENGLISH} "Install"
LangString CV_TXT_BTN_CANCEL ${LANG_ENGLISH} "Cancel installation"
LangString CV_TXT_BTN_CLOSE ${LANG_ENGLISH} "Close"
LangString CV_TXT_BTN_UNINSTALL ${LANG_ENGLISH} "Remove"
LangString CV_MSG_1 ${LANG_ENGLISH} "Waiting for Codevalanche to finish closing."
LangString CV_MSG_2 ${LANG_ENGLISH} "Closing Codevalanche before replacing the application payload."
LangString CV_MSG_3 ${LANG_ENGLISH} "Codevalanche could not be closed. No application payload was replaced."
LangString CV_MSG_4 ${LANG_ENGLISH} "Codevalanche is running and must be closed to continue."
LangString CV_MSG_5 ${LANG_ENGLISH} "Waiting for Codevalanche to close."
LangString CV_MSG_6 ${LANG_ENGLISH} "Codevalanche could not be closed."
LangString CV_MSG_7 ${LANG_ENGLISH} "Stopping the Codevalanche runtime before the update."
LangString CV_MSG_8 ${LANG_ENGLISH} "Codevalanche could not verify that the previous contained runtime stopped. No application payload was replaced."
LangString CV_MSG_9 ${LANG_ENGLISH} "Keeping the installed version aside until the update is verified."
LangString CV_MSG_11 ${LANG_ENGLISH} "Codevalanche could not verify the new installation. Restoring the previous version."
LangString CV_MSG_12 ${LANG_ENGLISH} "Restarting Codevalanche after the silent update."
LangString CV_MSG_IDENTITY ${LANG_ENGLISH} "Codevalanche could not verify its installed version and location. Installation remains closed."
LangString CV_MSG_DOWNGRADE ${LANG_ENGLISH} "${PRODUCTNAME} $R5 is installed, which is newer than ${VERSION}. To install ${VERSION}, first uninstall ${PRODUCTNAME} from Windows Settings > Apps. Nothing was changed."
LangString CV_MSG_EXTRA_1 ${LANG_ENGLISH} "Codevalanche could not safely repair the previous installation metadata. Installation was not started; verify the existing installation before retrying."
LangString CV_MSG_EXTRA_2 ${LANG_ENGLISH} "Codevalanche could not safely read the requested installation directory. No files were changed."
LangString CV_MSG_EXTRA_3 ${LANG_ENGLISH} "The installation folder path is too long ($R9 characters). Windows limits a full file path to 260 characters, and Codevalanche needs room for ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} more. Choose a folder at most ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} characters long. Nothing was installed."
LangString CV_MSG_EXTRA_4 ${LANG_ENGLISH} "Legacy Codevalanche shortcut cleanup was skipped safely."
LangString CV_MSG_EXTRA_5 ${LANG_ENGLISH} "Codevalanche could not reserve the installation directory. Close Codevalanche Setup and retry."
LangString CV_MSG_EXTRA_6 ${LANG_ENGLISH} "Codevalanche could not verify the previous application process. No application payload was replaced."
LangString CV_MSG_EXTRA_7 ${LANG_ENGLISH} "There is not enough free disk space to update Codevalanche: $2 MB are needed and $1 MB are free. Nothing was changed."
LangString CV_MSG_EXTRA_8 ${LANG_ENGLISH} "Another Codevalanche update is still running. Nothing was changed."
LangString CV_MSG_EXTRA_9 ${LANG_ENGLISH} "Codevalanche could not finish restoring the previous version after an interrupted update. Nothing else was changed; retry the update."
LangString CV_MSG_EXTRA_10 ${LANG_ENGLISH} "Codevalanche could not remove files left by the previous update. Close Codevalanche and retry the update."
LangString CV_MSG_EXTRA_11 ${LANG_ENGLISH} "Codevalanche could not keep the installed version aside for a safe update. Nothing was changed."
LangString CV_MSG_EXTRA_12 ${LANG_ENGLISH} "The previous version is kept until the next update."
LangString CV_MSG_EXTRA_13 ${LANG_ENGLISH} "The update did not install: $CvUpdReason. Restoring the previous version."
LangString CV_MSG_EXTRA_14 ${LANG_ENGLISH} "The update to $CvUpdTo did not install. Codevalanche was restored to $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_ENGLISH} "The update to $CvUpdTo did not install, and Codevalanche could not restore $CvUpdFrom yet. It will try again the next time you open Codevalanche or sign in to Windows."

LangString CV_TXT_WORDMARK ${LANG_ARABIC} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_ARABIC} "وكلاء برمجة على جهازك الخاص."
LangString CV_TXT_FACT1 ${LANG_ARABIC} "يعمل على هذا الكمبيوتر"
LangString CV_TXT_FACT2 ${LANG_ARABIC} "نماذجك ومفاتيحك"
LangString CV_TXT_FACT3 ${LANG_ARABIC} "لا حاجة إلى حساب Codevalanche"
LangString CV_TXT_STATE_READY ${LANG_ARABIC} "جاهز للتثبيت"
LangString CV_TXT_STATE_INSTALLING ${LANG_ARABIC} "جارٍ التثبيت"
LangString CV_TXT_STATE_INSTALLED ${LANG_ARABIC} "تم التثبيت"
LangString CV_TXT_STATE_REMOVE ${LANG_ARABIC} "جاهز للإزالة"
LangString CV_TXT_STATE_REMOVING ${LANG_ARABIC} "جارٍ الإزالة"
LangString CV_TXT_DETAIL_READY ${LANG_ARABIC} "سيُثبّت Codevalanche في المجلد أدناه."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_ARABIC} "جارٍ استخراج الملفات"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_ARABIC} "كل شيء جاهز. افتح التطبيق متى شئت."
LangString CV_TXT_DETAIL_REMOVE ${LANG_ARABIC} "يُزال التطبيق وتبقى أعمالك."
LangString CV_TXT_DETAIL_REMOVING ${LANG_ARABIC} "جارٍ إزالة الملفات"
LangString CV_TXT_LOCATION ${LANG_ARABIC} "موقع التثبيت"
LangString CV_TXT_SIZE ${LANG_ARABIC} "الحجم التقديري"
LangString CV_TXT_BROWSE ${LANG_ARABIC} "تغيير"
LangString CV_TXT_BADDIR ${LANG_ARABIC} "اختر مسارًا كاملًا على محرك أقراص محلي."
LangString CV_TXT_LAUNCH ${LANG_ARABIC} "تشغيل Codevalanche بعد اكتمال التثبيت"
LangString CV_TXT_DELETE_DATA ${LANG_ARABIC} "حذف بيانات التطبيق"
LangString CV_TXT_BTN_INSTALL ${LANG_ARABIC} "تثبيت"
LangString CV_TXT_BTN_CANCEL ${LANG_ARABIC} "إلغاء التثبيت"
LangString CV_TXT_BTN_CLOSE ${LANG_ARABIC} "إغلاق"
LangString CV_TXT_BTN_UNINSTALL ${LANG_ARABIC} "إزالة"
LangString CV_MSG_1 ${LANG_ARABIC} "في انتظار اكتمال إغلاق Codevalanche."
LangString CV_MSG_2 ${LANG_ARABIC} "جارٍ إغلاق Codevalanche قبل استبدال ملفات التطبيق."
LangString CV_MSG_3 ${LANG_ARABIC} "تعذّر إغلاق Codevalanche. لم تُستبدل ملفات التطبيق."
LangString CV_MSG_4 ${LANG_ARABIC} "Codevalanche قيد التشغيل ويجب إغلاقه للمتابعة."
LangString CV_MSG_5 ${LANG_ARABIC} "في انتظار إغلاق Codevalanche."
LangString CV_MSG_6 ${LANG_ARABIC} "تعذّر إغلاق Codevalanche."
LangString CV_MSG_7 ${LANG_ARABIC} "جارٍ إيقاف بيئة تشغيل Codevalanche قبل التحديث."
LangString CV_MSG_8 ${LANG_ARABIC} "تعذّر التحقق من توقف بيئة التشغيل المعزولة السابقة. لم تُستبدل ملفات التطبيق."
LangString CV_MSG_9 ${LANG_ARABIC} "يُحتفظ بالإصدار المثبّت جانبًا حتى التحقق من التحديث."
LangString CV_MSG_11 ${LANG_ARABIC} "تعذّر على Codevalanche التحقق من التثبيت الجديد. تجري استعادة الإصدار السابق."
LangString CV_MSG_12 ${LANG_ARABIC} "جارٍ إعادة تشغيل Codevalanche بعد التحديث الصامت."
LangString CV_MSG_IDENTITY ${LANG_ARABIC} "تعذّر على Codevalanche التحقق من الإصدار المثبّت وموقعه. يظل التثبيت محظورًا."
LangString CV_MSG_DOWNGRADE ${LANG_ARABIC} "الإصدار ${PRODUCTNAME} $R5 مثبّت وهو أحدث من ${VERSION}. لتثبيت ${VERSION}، أزل ${PRODUCTNAME} أولًا من إعدادات Windows > التطبيقات. لم يتغير شيء."
LangString CV_MSG_EXTRA_1 ${LANG_ARABIC} "تعذّر إصلاح بيانات التثبيت السابق بأمان. لم يبدأ التثبيت؛ تحقّق من التثبيت الحالي قبل المحاولة مجددًا."
LangString CV_MSG_EXTRA_2 ${LANG_ARABIC} "تعذّرت قراءة مجلد التثبيت المطلوب بأمان. لم تتغير أي ملفات."
LangString CV_MSG_EXTRA_3 ${LANG_ARABIC} "مسار مجلد التثبيت طويل جدًا ($R9 حرفًا). يسمح Windows بمسار كامل من 260 حرفًا، ويحتاج Codevalanche إلى ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} حرفًا إضافيًا. اختر مجلدًا بمسار لا يتجاوز ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} حرفًا. لم يُثبّت شيء."
LangString CV_MSG_EXTRA_4 ${LANG_ARABIC} "تم تجاوز تنظيف اختصارات Codevalanche القديمة بأمان."
LangString CV_MSG_EXTRA_5 ${LANG_ARABIC} "تعذّر حجز مجلد التثبيت. أغلق مثبّت Codevalanche وحاول مجددًا."
LangString CV_MSG_EXTRA_6 ${LANG_ARABIC} "تعذّر التحقق من عملية التطبيق السابق. لم تُستبدل ملفات التطبيق."
LangString CV_MSG_EXTRA_7 ${LANG_ARABIC} "المساحة غير كافية لتحديث Codevalanche: يلزم $2 MB والمتاح $1 MB. لم يتغير شيء."
LangString CV_MSG_EXTRA_8 ${LANG_ARABIC} "لا يزال تحديث آخر لـ Codevalanche قيد التشغيل. لم يتغير شيء."
LangString CV_MSG_EXTRA_9 ${LANG_ARABIC} "تعذّر إكمال استعادة الإصدار السابق بعد تحديث انقطع. لم يتغير شيء آخر؛ أعد محاولة التحديث."
LangString CV_MSG_EXTRA_10 ${LANG_ARABIC} "تعذّرت إزالة ملفات التحديث السابق. أغلق Codevalanche وأعد محاولة التحديث."
LangString CV_MSG_EXTRA_11 ${LANG_ARABIC} "تعذّر الاحتفاظ بالإصدار المثبّت جانبًا لتحديث آمن. لم يتغير شيء."
LangString CV_MSG_EXTRA_12 ${LANG_ARABIC} "يُحتفظ بالإصدار السابق حتى التحديث التالي."
LangString CV_MSG_EXTRA_13 ${LANG_ARABIC} "لم يُثبّت التحديث: $CvUpdReason. جارٍ استعادة الإصدار السابق."
LangString CV_MSG_EXTRA_14 ${LANG_ARABIC} "لم يُثبّت التحديث إلى $CvUpdTo. تمت استعادة Codevalanche إلى $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_ARABIC} "لم يُثبّت التحديث إلى $CvUpdTo، ولم تتم استعادة $CvUpdFrom بعد. ستُعاد المحاولة عند فتح Codevalanche أو تسجيل الدخول إلى Windows مجددًا."

LangString CV_TXT_WORDMARK ${LANG_GERMAN} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_GERMAN} "Programmieragenten auf deinem eigenen Rechner."
LangString CV_TXT_FACT1 ${LANG_GERMAN} "Läuft auf diesem Computer"
LangString CV_TXT_FACT2 ${LANG_GERMAN} "Deine Modelle, deine Schlüssel"
LangString CV_TXT_FACT3 ${LANG_GERMAN} "Kein Codevalanche-Konto nötig"
LangString CV_TXT_STATE_READY ${LANG_GERMAN} "Bereit zur Installation"
LangString CV_TXT_STATE_INSTALLING ${LANG_GERMAN} "Wird installiert"
LangString CV_TXT_STATE_INSTALLED ${LANG_GERMAN} "Installiert"
LangString CV_TXT_STATE_REMOVE ${LANG_GERMAN} "Bereit zum Entfernen"
LangString CV_TXT_STATE_REMOVING ${LANG_GERMAN} "Wird entfernt"
LangString CV_TXT_DETAIL_READY ${LANG_GERMAN} "Codevalanche wird im folgenden Ordner installiert."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_GERMAN} "Dateien werden entpackt"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_GERMAN} "Alles ist bereit. Öffne die App, wann du möchtest."
LangString CV_TXT_DETAIL_REMOVE ${LANG_GERMAN} "Die App wird entfernt; deine Arbeit bleibt."
LangString CV_TXT_DETAIL_REMOVING ${LANG_GERMAN} "Dateien werden entfernt"
LangString CV_TXT_LOCATION ${LANG_GERMAN} "Installationsort"
LangString CV_TXT_SIZE ${LANG_GERMAN} "Geschätzte Größe"
LangString CV_TXT_BROWSE ${LANG_GERMAN} "Ändern"
LangString CV_TXT_BADDIR ${LANG_GERMAN} "Wähle einen vollständigen Pfad auf einem lokalen Laufwerk."
LangString CV_TXT_LAUNCH ${LANG_GERMAN} "Codevalanche nach der Installation starten"
LangString CV_TXT_DELETE_DATA ${LANG_GERMAN} "Anwendungsdaten löschen"
LangString CV_TXT_BTN_INSTALL ${LANG_GERMAN} "Installieren"
LangString CV_TXT_BTN_CANCEL ${LANG_GERMAN} "Installation abbrechen"
LangString CV_TXT_BTN_CLOSE ${LANG_GERMAN} "Schließen"
LangString CV_TXT_BTN_UNINSTALL ${LANG_GERMAN} "Entfernen"
LangString CV_MSG_1 ${LANG_GERMAN} "Warte, bis Codevalanche vollständig geschlossen ist."
LangString CV_MSG_2 ${LANG_GERMAN} "Codevalanche wird vor dem Ersetzen der Anwendungsdateien geschlossen."
LangString CV_MSG_3 ${LANG_GERMAN} "Codevalanche konnte nicht geschlossen werden. Keine Anwendungsdateien wurden ersetzt."
LangString CV_MSG_4 ${LANG_GERMAN} "Codevalanche wird ausgeführt und muss zum Fortfahren geschlossen werden."
LangString CV_MSG_5 ${LANG_GERMAN} "Warte auf das Schließen von Codevalanche."
LangString CV_MSG_6 ${LANG_GERMAN} "Codevalanche konnte nicht geschlossen werden."
LangString CV_MSG_7 ${LANG_GERMAN} "Die Codevalanche-Laufzeit wird vor dem Update beendet."
LangString CV_MSG_8 ${LANG_GERMAN} "Das Beenden der bisherigen isolierten Laufzeit konnte nicht bestätigt werden. Keine Anwendungsdateien wurden ersetzt."
LangString CV_MSG_9 ${LANG_GERMAN} "Die installierte Version wird bis zur Prüfung des Updates aufbewahrt."
LangString CV_MSG_11 ${LANG_GERMAN} "Codevalanche konnte die neue Installation nicht prüfen. Die vorherige Version wird wiederhergestellt."
LangString CV_MSG_12 ${LANG_GERMAN} "Codevalanche wird nach dem unbeaufsichtigten Update neu gestartet."
LangString CV_MSG_IDENTITY ${LANG_GERMAN} "Codevalanche konnte die installierte Version und ihren Speicherort nicht prüfen. Die Installation bleibt gesperrt."
LangString CV_MSG_DOWNGRADE ${LANG_GERMAN} "${PRODUCTNAME} $R5 ist installiert und neuer als ${VERSION}. Deinstalliere ${PRODUCTNAME} zuerst unter Windows-Einstellungen > Apps, um ${VERSION} zu installieren. Nichts wurde geändert."
LangString CV_MSG_EXTRA_1 ${LANG_GERMAN} "Die Metadaten der bisherigen Installation konnten nicht sicher repariert werden. Die Installation wurde nicht gestartet; prüfe die vorhandene Installation vor einem erneuten Versuch."
LangString CV_MSG_EXTRA_2 ${LANG_GERMAN} "Der gewünschte Installationsordner konnte nicht sicher gelesen werden. Keine Dateien wurden geändert."
LangString CV_MSG_EXTRA_3 ${LANG_GERMAN} "Der Installationspfad ist zu lang ($R9 Zeichen). Windows erlaubt 260 Zeichen für einen vollständigen Pfad; Codevalanche benötigt weitere ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH}. Wähle einen Ordnerpfad mit höchstens ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} Zeichen. Nichts wurde installiert."
LangString CV_MSG_EXTRA_4 ${LANG_GERMAN} "Die Bereinigung alter Codevalanche-Verknüpfungen wurde sicher übersprungen."
LangString CV_MSG_EXTRA_5 ${LANG_GERMAN} "Der Installationsordner konnte nicht reserviert werden. Schließe das Codevalanche-Setup und versuche es erneut."
LangString CV_MSG_EXTRA_6 ${LANG_GERMAN} "Der bisherige Anwendungsprozess konnte nicht geprüft werden. Keine Anwendungsdateien wurden ersetzt."
LangString CV_MSG_EXTRA_7 ${LANG_GERMAN} "Zu wenig Speicherplatz für das Codevalanche-Update: $2 MB werden benötigt, $1 MB sind frei. Nichts wurde geändert."
LangString CV_MSG_EXTRA_8 ${LANG_GERMAN} "Ein anderes Codevalanche-Update läuft noch. Nichts wurde geändert."
LangString CV_MSG_EXTRA_9 ${LANG_GERMAN} "Die Wiederherstellung nach einem unterbrochenen Update konnte nicht abgeschlossen werden. Sonst wurde nichts geändert; wiederhole das Update."
LangString CV_MSG_EXTRA_10 ${LANG_GERMAN} "Dateien des vorherigen Updates konnten nicht entfernt werden. Schließe Codevalanche und wiederhole das Update."
LangString CV_MSG_EXTRA_11 ${LANG_GERMAN} "Die installierte Version konnte nicht für ein sicheres Update aufbewahrt werden. Nichts wurde geändert."
LangString CV_MSG_EXTRA_12 ${LANG_GERMAN} "Die vorherige Version bleibt bis zum nächsten Update erhalten."
LangString CV_MSG_EXTRA_13 ${LANG_GERMAN} "Das Update wurde nicht installiert: $CvUpdReason. Die vorherige Version wird wiederhergestellt."
LangString CV_MSG_EXTRA_14 ${LANG_GERMAN} "Das Update auf $CvUpdTo wurde nicht installiert. Codevalanche wurde auf $CvUpdFrom zurückgesetzt."
LangString CV_MSG_EXTRA_16 ${LANG_GERMAN} "Das Update auf $CvUpdTo wurde nicht installiert, und $CvUpdFrom konnte noch nicht wiederhergestellt werden. Beim nächsten Öffnen von Codevalanche oder Anmelden bei Windows wird es erneut versucht."

LangString CV_TXT_WORDMARK ${LANG_SPANISH} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_SPANISH} "Agentes de programación en tu propio equipo."
LangString CV_TXT_FACT1 ${LANG_SPANISH} "Se ejecuta en este equipo"
LangString CV_TXT_FACT2 ${LANG_SPANISH} "Tus modelos, tus claves"
LangString CV_TXT_FACT3 ${LANG_SPANISH} "No necesitas cuenta de Codevalanche"
LangString CV_TXT_STATE_READY ${LANG_SPANISH} "Listo para instalar"
LangString CV_TXT_STATE_INSTALLING ${LANG_SPANISH} "Instalando"
LangString CV_TXT_STATE_INSTALLED ${LANG_SPANISH} "Instalado"
LangString CV_TXT_STATE_REMOVE ${LANG_SPANISH} "Listo para eliminar"
LangString CV_TXT_STATE_REMOVING ${LANG_SPANISH} "Eliminando"
LangString CV_TXT_DETAIL_READY ${LANG_SPANISH} "Codevalanche se instalará en la carpeta siguiente."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_SPANISH} "Extrayendo archivos"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_SPANISH} "Todo está listo. Abre la aplicación cuando quieras."
LangString CV_TXT_DETAIL_REMOVE ${LANG_SPANISH} "Se elimina la aplicación; tu trabajo permanece."
LangString CV_TXT_DETAIL_REMOVING ${LANG_SPANISH} "Eliminando archivos"
LangString CV_TXT_LOCATION ${LANG_SPANISH} "Ubicación de instalación"
LangString CV_TXT_SIZE ${LANG_SPANISH} "Tamaño estimado"
LangString CV_TXT_BROWSE ${LANG_SPANISH} "Cambiar"
LangString CV_TXT_BADDIR ${LANG_SPANISH} "Elige una ruta completa en una unidad local."
LangString CV_TXT_LAUNCH ${LANG_SPANISH} "Iniciar Codevalanche al terminar la instalación"
LangString CV_TXT_DELETE_DATA ${LANG_SPANISH} "Eliminar los datos de la aplicación"
LangString CV_TXT_BTN_INSTALL ${LANG_SPANISH} "Instalar"
LangString CV_TXT_BTN_CANCEL ${LANG_SPANISH} "Cancelar instalación"
LangString CV_TXT_BTN_CLOSE ${LANG_SPANISH} "Cerrar"
LangString CV_TXT_BTN_UNINSTALL ${LANG_SPANISH} "Eliminar"
LangString CV_MSG_1 ${LANG_SPANISH} "Esperando a que Codevalanche termine de cerrarse."
LangString CV_MSG_2 ${LANG_SPANISH} "Cerrando Codevalanche antes de sustituir los archivos de la aplicación."
LangString CV_MSG_3 ${LANG_SPANISH} "No se pudo cerrar Codevalanche. No se sustituyeron archivos de la aplicación."
LangString CV_MSG_4 ${LANG_SPANISH} "Codevalanche está en ejecución y debe cerrarse para continuar."
LangString CV_MSG_5 ${LANG_SPANISH} "Esperando a que se cierre Codevalanche."
LangString CV_MSG_6 ${LANG_SPANISH} "No se pudo cerrar Codevalanche."
LangString CV_MSG_7 ${LANG_SPANISH} "Deteniendo el entorno de ejecución de Codevalanche antes de actualizar."
LangString CV_MSG_8 ${LANG_SPANISH} "No se pudo comprobar que se detuviera el entorno aislado anterior. No se sustituyeron archivos de la aplicación."
LangString CV_MSG_9 ${LANG_SPANISH} "Se conserva la versión instalada hasta comprobar la actualización."
LangString CV_MSG_11 ${LANG_SPANISH} "Codevalanche no pudo verificar la nueva instalación. Se está restaurando la versión anterior."
LangString CV_MSG_12 ${LANG_SPANISH} "Reiniciando Codevalanche tras la actualización silenciosa."
LangString CV_MSG_IDENTITY ${LANG_SPANISH} "Codevalanche no pudo verificar la versión instalada y su ubicación. La instalación sigue bloqueada."
LangString CV_MSG_DOWNGRADE ${LANG_SPANISH} "Está instalado ${PRODUCTNAME} $R5, más reciente que ${VERSION}. Para instalar ${VERSION}, desinstala primero ${PRODUCTNAME} desde Configuración de Windows > Aplicaciones. No se cambió nada."
LangString CV_MSG_EXTRA_1 ${LANG_SPANISH} "No se pudieron reparar de forma segura los metadatos de la instalación anterior. La instalación no comenzó; comprueba la existente antes de reintentar."
LangString CV_MSG_EXTRA_2 ${LANG_SPANISH} "No se pudo leer de forma segura la carpeta solicitada. No se modificaron archivos."
LangString CV_MSG_EXTRA_3 ${LANG_SPANISH} "La ruta de instalación es demasiado larga ($R9 caracteres). Windows permite 260 caracteres por ruta completa y Codevalanche necesita ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} más. Elige una ruta de hasta ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} caracteres. No se instaló nada."
LangString CV_MSG_EXTRA_4 ${LANG_SPANISH} "Se omitió de forma segura la limpieza de accesos directos antiguos de Codevalanche."
LangString CV_MSG_EXTRA_5 ${LANG_SPANISH} "No se pudo reservar la carpeta de instalación. Cierra el instalador de Codevalanche y reintenta."
LangString CV_MSG_EXTRA_6 ${LANG_SPANISH} "No se pudo verificar el proceso de la aplicación anterior. No se sustituyeron archivos de la aplicación."
LangString CV_MSG_EXTRA_7 ${LANG_SPANISH} "No hay espacio para actualizar Codevalanche: se necesitan $2 MB y hay $1 MB libres. No se cambió nada."
LangString CV_MSG_EXTRA_8 ${LANG_SPANISH} "Otra actualización de Codevalanche sigue en ejecución. No se cambió nada."
LangString CV_MSG_EXTRA_9 ${LANG_SPANISH} "No se pudo completar la restauración tras una actualización interrumpida. No se cambió nada más; reintenta la actualización."
LangString CV_MSG_EXTRA_10 ${LANG_SPANISH} "No se pudieron eliminar archivos de la actualización anterior. Cierra Codevalanche y reintenta la actualización."
LangString CV_MSG_EXTRA_11 ${LANG_SPANISH} "No se pudo conservar la versión instalada para una actualización segura. No se cambió nada."
LangString CV_MSG_EXTRA_12 ${LANG_SPANISH} "La versión anterior se conserva hasta la próxima actualización."
LangString CV_MSG_EXTRA_13 ${LANG_SPANISH} "La actualización no se instaló: $CvUpdReason. Restaurando la versión anterior."
LangString CV_MSG_EXTRA_14 ${LANG_SPANISH} "La actualización a $CvUpdTo no se instaló. Codevalanche se restauró a $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_SPANISH} "La actualización a $CvUpdTo no se instaló y aún no se pudo restaurar $CvUpdFrom. Se reintentará al abrir Codevalanche o iniciar sesión en Windows."

LangString CV_TXT_WORDMARK ${LANG_FRENCH} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_FRENCH} "Des agents de programmation sur votre ordinateur."
LangString CV_TXT_FACT1 ${LANG_FRENCH} "Fonctionne sur cet ordinateur"
LangString CV_TXT_FACT2 ${LANG_FRENCH} "Vos modèles, vos clés"
LangString CV_TXT_FACT3 ${LANG_FRENCH} "Aucun compte Codevalanche requis"
LangString CV_TXT_STATE_READY ${LANG_FRENCH} "Prêt à installer"
LangString CV_TXT_STATE_INSTALLING ${LANG_FRENCH} "Installation en cours"
LangString CV_TXT_STATE_INSTALLED ${LANG_FRENCH} "Installé"
LangString CV_TXT_STATE_REMOVE ${LANG_FRENCH} "Prêt à désinstaller"
LangString CV_TXT_STATE_REMOVING ${LANG_FRENCH} "Désinstallation en cours"
LangString CV_TXT_DETAIL_READY ${LANG_FRENCH} "Codevalanche sera installé dans le dossier ci-dessous."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_FRENCH} "Extraction des fichiers"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_FRENCH} "Tout est prêt. Ouvrez l’application quand vous le souhaitez."
LangString CV_TXT_DETAIL_REMOVE ${LANG_FRENCH} "L’application est supprimée ; votre travail reste."
LangString CV_TXT_DETAIL_REMOVING ${LANG_FRENCH} "Suppression des fichiers"
LangString CV_TXT_LOCATION ${LANG_FRENCH} "Dossier d’installation"
LangString CV_TXT_SIZE ${LANG_FRENCH} "Taille estimée"
LangString CV_TXT_BROWSE ${LANG_FRENCH} "Modifier"
LangString CV_TXT_BADDIR ${LANG_FRENCH} "Choisissez un chemin complet sur un disque local."
LangString CV_TXT_LAUNCH ${LANG_FRENCH} "Lancer Codevalanche après l’installation"
LangString CV_TXT_DELETE_DATA ${LANG_FRENCH} "Supprimer les données de l’application"
LangString CV_TXT_BTN_INSTALL ${LANG_FRENCH} "Installer"
LangString CV_TXT_BTN_CANCEL ${LANG_FRENCH} "Annuler l’installation"
LangString CV_TXT_BTN_CLOSE ${LANG_FRENCH} "Fermer"
LangString CV_TXT_BTN_UNINSTALL ${LANG_FRENCH} "Désinstaller"
LangString CV_MSG_1 ${LANG_FRENCH} "En attente de la fermeture complète de Codevalanche."
LangString CV_MSG_2 ${LANG_FRENCH} "Fermeture de Codevalanche avant de remplacer les fichiers de l’application."
LangString CV_MSG_3 ${LANG_FRENCH} "Impossible de fermer Codevalanche. Aucun fichier de l’application n’a été remplacé."
LangString CV_MSG_4 ${LANG_FRENCH} "Codevalanche est en cours d’exécution et doit être fermé pour continuer."
LangString CV_MSG_5 ${LANG_FRENCH} "En attente de la fermeture de Codevalanche."
LangString CV_MSG_6 ${LANG_FRENCH} "Impossible de fermer Codevalanche."
LangString CV_MSG_7 ${LANG_FRENCH} "Arrêt de l’environnement d’exécution de Codevalanche avant la mise à jour."
LangString CV_MSG_8 ${LANG_FRENCH} "Impossible de confirmer l’arrêt de l’ancien environnement isolé. Aucun fichier de l’application n’a été remplacé."
LangString CV_MSG_9 ${LANG_FRENCH} "La version installée est conservée jusqu’à la vérification de la mise à jour."
LangString CV_MSG_11 ${LANG_FRENCH} "Codevalanche n’a pas pu vérifier la nouvelle installation. Restauration de la version précédente."
LangString CV_MSG_12 ${LANG_FRENCH} "Redémarrage de Codevalanche après la mise à jour silencieuse."
LangString CV_MSG_IDENTITY ${LANG_FRENCH} "Codevalanche n’a pas pu vérifier la version installée et son emplacement. L’installation reste bloquée."
LangString CV_MSG_DOWNGRADE ${LANG_FRENCH} "${PRODUCTNAME} $R5 est installé et est plus récent que ${VERSION}. Pour installer ${VERSION}, désinstallez d’abord ${PRODUCTNAME} dans Paramètres Windows > Applications. Rien n’a été modifié."
LangString CV_MSG_EXTRA_1 ${LANG_FRENCH} "Impossible de réparer les métadonnées de l’installation précédente en toute sécurité. L’installation n’a pas démarré ; vérifiez l’installation existante avant de réessayer."
LangString CV_MSG_EXTRA_2 ${LANG_FRENCH} "Impossible de lire le dossier demandé en toute sécurité. Aucun fichier n’a été modifié."
LangString CV_MSG_EXTRA_3 ${LANG_FRENCH} "Le chemin d’installation est trop long ($R9 caractères). Windows limite les chemins complets à 260 caractères et Codevalanche en exige ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} de plus. Choisissez un chemin d’au plus ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} caractères. Rien n’a été installé."
LangString CV_MSG_EXTRA_4 ${LANG_FRENCH} "Le nettoyage des anciens raccourcis Codevalanche a été ignoré en toute sécurité."
LangString CV_MSG_EXTRA_5 ${LANG_FRENCH} "Impossible de réserver le dossier d’installation. Fermez le programme d’installation de Codevalanche et réessayez."
LangString CV_MSG_EXTRA_6 ${LANG_FRENCH} "Impossible de vérifier le processus de l’ancienne application. Aucun fichier de l’application n’a été remplacé."
LangString CV_MSG_EXTRA_7 ${LANG_FRENCH} "Espace insuffisant pour mettre à jour Codevalanche : $2 MB nécessaires, $1 MB disponibles. Rien n’a été modifié."
LangString CV_MSG_EXTRA_8 ${LANG_FRENCH} "Une autre mise à jour de Codevalanche est toujours en cours. Rien n’a été modifié."
LangString CV_MSG_EXTRA_9 ${LANG_FRENCH} "Impossible de terminer la restauration après une mise à jour interrompue. Rien d’autre n’a été modifié ; réessayez la mise à jour."
LangString CV_MSG_EXTRA_10 ${LANG_FRENCH} "Impossible de supprimer les fichiers de la mise à jour précédente. Fermez Codevalanche et réessayez."
LangString CV_MSG_EXTRA_11 ${LANG_FRENCH} "Impossible de conserver la version installée pour une mise à jour sûre. Rien n’a été modifié."
LangString CV_MSG_EXTRA_12 ${LANG_FRENCH} "La version précédente est conservée jusqu’à la prochaine mise à jour."
LangString CV_MSG_EXTRA_13 ${LANG_FRENCH} "La mise à jour n’a pas été installée : $CvUpdReason. Restauration de la version précédente."
LangString CV_MSG_EXTRA_14 ${LANG_FRENCH} "La mise à jour vers $CvUpdTo n’a pas été installée. Codevalanche a été restauré vers $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_FRENCH} "La mise à jour vers $CvUpdTo n’a pas été installée et $CvUpdFrom n’a pas encore pu être restauré. Une nouvelle tentative aura lieu à l’ouverture de Codevalanche ou à la connexion à Windows."

LangString CV_TXT_WORDMARK ${LANG_HINDI} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_HINDI} "आपके अपने कंप्यूटर पर कोडिंग एजेंट।"
LangString CV_TXT_FACT1 ${LANG_HINDI} "इस कंप्यूटर पर चलता है"
LangString CV_TXT_FACT2 ${LANG_HINDI} "आपके मॉडल, आपकी कुंजियाँ"
LangString CV_TXT_FACT3 ${LANG_HINDI} "Codevalanche खाते की ज़रूरत नहीं"
LangString CV_TXT_STATE_READY ${LANG_HINDI} "इंस्टॉल करने के लिए तैयार"
LangString CV_TXT_STATE_INSTALLING ${LANG_HINDI} "इंस्टॉल हो रहा है"
LangString CV_TXT_STATE_INSTALLED ${LANG_HINDI} "इंस्टॉल हो गया"
LangString CV_TXT_STATE_REMOVE ${LANG_HINDI} "हटाने के लिए तैयार"
LangString CV_TXT_STATE_REMOVING ${LANG_HINDI} "हटाया जा रहा है"
LangString CV_TXT_DETAIL_READY ${LANG_HINDI} "Codevalanche नीचे दिए फ़ोल्डर में इंस्टॉल होगा।"
LangString CV_TXT_DETAIL_INSTALLING ${LANG_HINDI} "फ़ाइलें निकाली जा रही हैं"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_HINDI} "सब तैयार है। जब चाहें ऐप खोलें।"
LangString CV_TXT_DETAIL_REMOVE ${LANG_HINDI} "ऐप हटेगा; आपका बनाया काम बना रहेगा।"
LangString CV_TXT_DETAIL_REMOVING ${LANG_HINDI} "फ़ाइलें हटाई जा रही हैं"
LangString CV_TXT_LOCATION ${LANG_HINDI} "इंस्टॉल करने का स्थान"
LangString CV_TXT_SIZE ${LANG_HINDI} "अनुमानित आकार"
LangString CV_TXT_BROWSE ${LANG_HINDI} "बदलें"
LangString CV_TXT_BADDIR ${LANG_HINDI} "किसी स्थानीय ड्राइव पर पूरा पथ चुनें।"
LangString CV_TXT_LAUNCH ${LANG_HINDI} "इंस्टॉलेशन पूरा होने पर Codevalanche चलाएँ"
LangString CV_TXT_DELETE_DATA ${LANG_HINDI} "ऐप का डेटा मिटाएँ"
LangString CV_TXT_BTN_INSTALL ${LANG_HINDI} "इंस्टॉल करें"
LangString CV_TXT_BTN_CANCEL ${LANG_HINDI} "इंस्टॉलेशन रद्द करें"
LangString CV_TXT_BTN_CLOSE ${LANG_HINDI} "बंद करें"
LangString CV_TXT_BTN_UNINSTALL ${LANG_HINDI} "हटाएँ"
LangString CV_MSG_1 ${LANG_HINDI} "Codevalanche के पूरी तरह बंद होने की प्रतीक्षा है।"
LangString CV_MSG_2 ${LANG_HINDI} "ऐप की फ़ाइलें बदलने से पहले Codevalanche बंद किया जा रहा है।"
LangString CV_MSG_3 ${LANG_HINDI} "Codevalanche बंद नहीं हो सका। ऐप की कोई फ़ाइल नहीं बदली गई।"
LangString CV_MSG_4 ${LANG_HINDI} "Codevalanche चल रहा है। आगे बढ़ने के लिए इसे बंद करना होगा।"
LangString CV_MSG_5 ${LANG_HINDI} "Codevalanche के बंद होने की प्रतीक्षा है।"
LangString CV_MSG_6 ${LANG_HINDI} "Codevalanche बंद नहीं हो सका।"
LangString CV_MSG_7 ${LANG_HINDI} "अपडेट से पहले Codevalanche का रनटाइम रोका जा रहा है।"
LangString CV_MSG_8 ${LANG_HINDI} "पिछले पृथक रनटाइम के रुकने की पुष्टि नहीं हो सकी। ऐप की कोई फ़ाइल नहीं बदली गई।"
LangString CV_MSG_9 ${LANG_HINDI} "अपडेट की जाँच पूरी होने तक इंस्टॉल किया गया संस्करण अलग रखा जा रहा है।"
LangString CV_MSG_11 ${LANG_HINDI} "Codevalanche नई स्थापना सत्यापित नहीं कर सका। पिछला संस्करण बहाल किया जा रहा है।"
LangString CV_MSG_12 ${LANG_HINDI} "साइलेंट अपडेट के बाद Codevalanche फिर शुरू हो रहा है।"
LangString CV_MSG_IDENTITY ${LANG_HINDI} "Codevalanche इंस्टॉल किए गए संस्करण और उसके स्थान की जाँच नहीं कर सका। इंस्टॉलेशन अवरुद्ध है।"
LangString CV_MSG_DOWNGRADE ${LANG_HINDI} "${PRODUCTNAME} $R5 इंस्टॉल है, जो ${VERSION} से नया है। ${VERSION} इंस्टॉल करने के लिए पहले Windows सेटिंग्स > ऐप्स से ${PRODUCTNAME} हटाएँ। कुछ नहीं बदला गया।"
LangString CV_MSG_EXTRA_1 ${LANG_HINDI} "पिछले इंस्टॉलेशन का मेटाडेटा सुरक्षित रूप से ठीक नहीं हो सका। इंस्टॉलेशन शुरू नहीं हुआ; फिर प्रयास करने से पहले मौजूदा इंस्टॉलेशन जाँचें।"
LangString CV_MSG_EXTRA_2 ${LANG_HINDI} "चुना गया इंस्टॉलेशन फ़ोल्डर सुरक्षित रूप से पढ़ा नहीं जा सका। कोई फ़ाइल नहीं बदली गई।"
LangString CV_MSG_EXTRA_3 ${LANG_HINDI} "इंस्टॉलेशन पथ बहुत लंबा है ($R9 अक्षर)। Windows में पूरे पथ की सीमा 260 अक्षर है और Codevalanche को ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} और चाहिए। अधिकतम ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} अक्षरों का पथ चुनें। कुछ इंस्टॉल नहीं हुआ।"
LangString CV_MSG_EXTRA_4 ${LANG_HINDI} "Codevalanche के पुराने शॉर्टकट की सफ़ाई सुरक्षित रूप से छोड़ दी गई।"
LangString CV_MSG_EXTRA_5 ${LANG_HINDI} "इंस्टॉलेशन फ़ोल्डर आरक्षित नहीं हो सका। Codevalanche सेटअप बंद करें और फिर प्रयास करें।"
LangString CV_MSG_EXTRA_6 ${LANG_HINDI} "पिछले ऐप की प्रक्रिया सत्यापित नहीं हो सकी। ऐप की कोई फ़ाइल नहीं बदली गई।"
LangString CV_MSG_EXTRA_7 ${LANG_HINDI} "Codevalanche अपडेट के लिए जगह कम है: $2 MB चाहिए और $1 MB खाली हैं। कुछ नहीं बदला गया।"
LangString CV_MSG_EXTRA_8 ${LANG_HINDI} "Codevalanche का दूसरा अपडेट अभी चल रहा है। कुछ नहीं बदला गया।"
LangString CV_MSG_EXTRA_9 ${LANG_HINDI} "रुके हुए अपडेट के बाद पिछला संस्करण पूरी तरह बहाल नहीं हो सका। और कुछ नहीं बदला गया; अपडेट फिर करें।"
LangString CV_MSG_EXTRA_10 ${LANG_HINDI} "पिछले अपडेट की बची फ़ाइलें हटाई नहीं जा सकीं। Codevalanche बंद करें और अपडेट फिर करें।"
LangString CV_MSG_EXTRA_11 ${LANG_HINDI} "सुरक्षित अपडेट के लिए मौजूदा संस्करण अलग नहीं रखा जा सका। कुछ नहीं बदला गया।"
LangString CV_MSG_EXTRA_12 ${LANG_HINDI} "अगले अपडेट तक पिछला संस्करण रखा जाएगा।"
LangString CV_MSG_EXTRA_13 ${LANG_HINDI} "अपडेट इंस्टॉल नहीं हुआ: $CvUpdReason। पिछला संस्करण बहाल हो रहा है।"
LangString CV_MSG_EXTRA_14 ${LANG_HINDI} "$CvUpdTo का अपडेट इंस्टॉल नहीं हुआ। Codevalanche को $CvUpdFrom पर बहाल किया गया।"
LangString CV_MSG_EXTRA_16 ${LANG_HINDI} "$CvUpdTo का अपडेट इंस्टॉल नहीं हुआ और $CvUpdFrom अभी बहाल नहीं हो सका। अगली बार Codevalanche खोलने या Windows में साइन इन करने पर फिर प्रयास होगा।"

LangString CV_TXT_WORDMARK ${LANG_INDONESIAN} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_INDONESIAN} "Agen pemrograman di komputer Anda sendiri."
LangString CV_TXT_FACT1 ${LANG_INDONESIAN} "Berjalan di komputer ini"
LangString CV_TXT_FACT2 ${LANG_INDONESIAN} "Model Anda, kunci Anda"
LangString CV_TXT_FACT3 ${LANG_INDONESIAN} "Tidak perlu akun Codevalanche"
LangString CV_TXT_STATE_READY ${LANG_INDONESIAN} "Siap dipasang"
LangString CV_TXT_STATE_INSTALLING ${LANG_INDONESIAN} "Sedang memasang"
LangString CV_TXT_STATE_INSTALLED ${LANG_INDONESIAN} "Terpasang"
LangString CV_TXT_STATE_REMOVE ${LANG_INDONESIAN} "Siap dihapus"
LangString CV_TXT_STATE_REMOVING ${LANG_INDONESIAN} "Sedang menghapus"
LangString CV_TXT_DETAIL_READY ${LANG_INDONESIAN} "Codevalanche akan dipasang di folder berikut."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_INDONESIAN} "Mengekstrak berkas"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_INDONESIAN} "Semuanya siap. Buka aplikasi kapan saja."
LangString CV_TXT_DETAIL_REMOVE ${LANG_INDONESIAN} "Aplikasi dihapus; hasil kerja Anda tetap ada."
LangString CV_TXT_DETAIL_REMOVING ${LANG_INDONESIAN} "Menghapus berkas"
LangString CV_TXT_LOCATION ${LANG_INDONESIAN} "Lokasi pemasangan"
LangString CV_TXT_SIZE ${LANG_INDONESIAN} "Perkiraan ukuran"
LangString CV_TXT_BROWSE ${LANG_INDONESIAN} "Ubah"
LangString CV_TXT_BADDIR ${LANG_INDONESIAN} "Pilih jalur lengkap di drive lokal."
LangString CV_TXT_LAUNCH ${LANG_INDONESIAN} "Jalankan Codevalanche setelah pemasangan selesai"
LangString CV_TXT_DELETE_DATA ${LANG_INDONESIAN} "Hapus data aplikasi"
LangString CV_TXT_BTN_INSTALL ${LANG_INDONESIAN} "Pasang"
LangString CV_TXT_BTN_CANCEL ${LANG_INDONESIAN} "Batalkan pemasangan"
LangString CV_TXT_BTN_CLOSE ${LANG_INDONESIAN} "Tutup"
LangString CV_TXT_BTN_UNINSTALL ${LANG_INDONESIAN} "Hapus"
LangString CV_MSG_1 ${LANG_INDONESIAN} "Menunggu Codevalanche selesai ditutup."
LangString CV_MSG_2 ${LANG_INDONESIAN} "Menutup Codevalanche sebelum mengganti berkas aplikasi."
LangString CV_MSG_3 ${LANG_INDONESIAN} "Codevalanche tidak dapat ditutup. Berkas aplikasi tidak diganti."
LangString CV_MSG_4 ${LANG_INDONESIAN} "Codevalanche sedang berjalan dan harus ditutup untuk melanjutkan."
LangString CV_MSG_5 ${LANG_INDONESIAN} "Menunggu Codevalanche ditutup."
LangString CV_MSG_6 ${LANG_INDONESIAN} "Codevalanche tidak dapat ditutup."
LangString CV_MSG_7 ${LANG_INDONESIAN} "Menghentikan runtime Codevalanche sebelum pembaruan."
LangString CV_MSG_8 ${LANG_INDONESIAN} "Tidak dapat memastikan runtime terisolasi sebelumnya telah berhenti. Berkas aplikasi tidak diganti."
LangString CV_MSG_9 ${LANG_INDONESIAN} "Versi terpasang disimpan terpisah hingga pembaruan diverifikasi."
LangString CV_MSG_11 ${LANG_INDONESIAN} "Codevalanche tidak dapat memverifikasi pemasangan baru. Memulihkan versi sebelumnya."
LangString CV_MSG_12 ${LANG_INDONESIAN} "Memulai ulang Codevalanche setelah pembaruan senyap."
LangString CV_MSG_IDENTITY ${LANG_INDONESIAN} "Codevalanche tidak dapat memverifikasi versi terpasang dan lokasinya. Pemasangan tetap diblokir."
LangString CV_MSG_DOWNGRADE ${LANG_INDONESIAN} "${PRODUCTNAME} $R5 sudah terpasang dan lebih baru daripada ${VERSION}. Untuk memasang ${VERSION}, hapus dahulu ${PRODUCTNAME} dari Pengaturan Windows > Aplikasi. Tidak ada yang diubah."
LangString CV_MSG_EXTRA_1 ${LANG_INDONESIAN} "Metadata pemasangan sebelumnya tidak dapat diperbaiki dengan aman. Pemasangan belum dimulai; periksa pemasangan yang ada sebelum mencoba lagi."
LangString CV_MSG_EXTRA_2 ${LANG_INDONESIAN} "Folder pemasangan yang diminta tidak dapat dibaca dengan aman. Tidak ada berkas yang diubah."
LangString CV_MSG_EXTRA_3 ${LANG_INDONESIAN} "Jalur pemasangan terlalu panjang ($R9 karakter). Windows membatasi jalur lengkap hingga 260 karakter dan Codevalanche memerlukan ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} lagi. Pilih jalur maksimal ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} karakter. Tidak ada yang dipasang."
LangString CV_MSG_EXTRA_4 ${LANG_INDONESIAN} "Pembersihan pintasan Codevalanche lama dilewati dengan aman."
LangString CV_MSG_EXTRA_5 ${LANG_INDONESIAN} "Folder pemasangan tidak dapat dicadangkan. Tutup pemasang Codevalanche lalu coba lagi."
LangString CV_MSG_EXTRA_6 ${LANG_INDONESIAN} "Proses aplikasi sebelumnya tidak dapat diverifikasi. Berkas aplikasi tidak diganti."
LangString CV_MSG_EXTRA_7 ${LANG_INDONESIAN} "Ruang tidak cukup untuk memperbarui Codevalanche: perlu $2 MB, tersedia $1 MB. Tidak ada yang diubah."
LangString CV_MSG_EXTRA_8 ${LANG_INDONESIAN} "Pembaruan Codevalanche lain masih berjalan. Tidak ada yang diubah."
LangString CV_MSG_EXTRA_9 ${LANG_INDONESIAN} "Pemulihan versi sebelumnya setelah pembaruan terputus tidak dapat diselesaikan. Tidak ada perubahan lain; coba pembaruan lagi."
LangString CV_MSG_EXTRA_10 ${LANG_INDONESIAN} "Berkas sisa pembaruan sebelumnya tidak dapat dihapus. Tutup Codevalanche dan coba pembaruan lagi."
LangString CV_MSG_EXTRA_11 ${LANG_INDONESIAN} "Versi terpasang tidak dapat disimpan terpisah untuk pembaruan aman. Tidak ada yang diubah."
LangString CV_MSG_EXTRA_12 ${LANG_INDONESIAN} "Versi sebelumnya disimpan hingga pembaruan berikutnya."
LangString CV_MSG_EXTRA_13 ${LANG_INDONESIAN} "Pembaruan tidak terpasang: $CvUpdReason. Memulihkan versi sebelumnya."
LangString CV_MSG_EXTRA_14 ${LANG_INDONESIAN} "Pembaruan ke $CvUpdTo tidak terpasang. Codevalanche dipulihkan ke $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_INDONESIAN} "Pembaruan ke $CvUpdTo tidak terpasang dan $CvUpdFrom belum dapat dipulihkan. Akan dicoba lagi saat Codevalanche dibuka atau saat masuk ke Windows."

LangString CV_TXT_WORDMARK ${LANG_ITALIAN} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_ITALIAN} "Agenti di programmazione sul tuo computer."
LangString CV_TXT_FACT1 ${LANG_ITALIAN} "Funziona su questo computer"
LangString CV_TXT_FACT2 ${LANG_ITALIAN} "I tuoi modelli, le tue chiavi"
LangString CV_TXT_FACT3 ${LANG_ITALIAN} "Nessun account Codevalanche richiesto"
LangString CV_TXT_STATE_READY ${LANG_ITALIAN} "Pronto per l’installazione"
LangString CV_TXT_STATE_INSTALLING ${LANG_ITALIAN} "Installazione in corso"
LangString CV_TXT_STATE_INSTALLED ${LANG_ITALIAN} "Installato"
LangString CV_TXT_STATE_REMOVE ${LANG_ITALIAN} "Pronto per la rimozione"
LangString CV_TXT_STATE_REMOVING ${LANG_ITALIAN} "Rimozione in corso"
LangString CV_TXT_DETAIL_READY ${LANG_ITALIAN} "Codevalanche sarà installato nella cartella seguente."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_ITALIAN} "Estrazione dei file"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_ITALIAN} "È tutto pronto. Apri l’app quando vuoi."
LangString CV_TXT_DETAIL_REMOVE ${LANG_ITALIAN} "L’app viene rimossa; il tuo lavoro resta."
LangString CV_TXT_DETAIL_REMOVING ${LANG_ITALIAN} "Rimozione dei file"
LangString CV_TXT_LOCATION ${LANG_ITALIAN} "Percorso di installazione"
LangString CV_TXT_SIZE ${LANG_ITALIAN} "Dimensioni stimate"
LangString CV_TXT_BROWSE ${LANG_ITALIAN} "Modifica"
LangString CV_TXT_BADDIR ${LANG_ITALIAN} "Scegli un percorso completo su un’unità locale."
LangString CV_TXT_LAUNCH ${LANG_ITALIAN} "Avvia Codevalanche al termine dell’installazione"
LangString CV_TXT_DELETE_DATA ${LANG_ITALIAN} "Elimina i dati dell’applicazione"
LangString CV_TXT_BTN_INSTALL ${LANG_ITALIAN} "Installa"
LangString CV_TXT_BTN_CANCEL ${LANG_ITALIAN} "Annulla installazione"
LangString CV_TXT_BTN_CLOSE ${LANG_ITALIAN} "Chiudi"
LangString CV_TXT_BTN_UNINSTALL ${LANG_ITALIAN} "Rimuovi"
LangString CV_MSG_1 ${LANG_ITALIAN} "Attesa della chiusura completa di Codevalanche."
LangString CV_MSG_2 ${LANG_ITALIAN} "Chiusura di Codevalanche prima di sostituire i file dell’applicazione."
LangString CV_MSG_3 ${LANG_ITALIAN} "Impossibile chiudere Codevalanche. Nessun file dell’applicazione è stato sostituito."
LangString CV_MSG_4 ${LANG_ITALIAN} "Codevalanche è in esecuzione e deve essere chiuso per continuare."
LangString CV_MSG_5 ${LANG_ITALIAN} "Attesa della chiusura di Codevalanche."
LangString CV_MSG_6 ${LANG_ITALIAN} "Impossibile chiudere Codevalanche."
LangString CV_MSG_7 ${LANG_ITALIAN} "Arresto dell’ambiente di esecuzione Codevalanche prima dell’aggiornamento."
LangString CV_MSG_8 ${LANG_ITALIAN} "Impossibile verificare l’arresto del precedente ambiente isolato. Nessun file dell’applicazione è stato sostituito."
LangString CV_MSG_9 ${LANG_ITALIAN} "La versione installata viene conservata fino alla verifica dell’aggiornamento."
LangString CV_MSG_11 ${LANG_ITALIAN} "Codevalanche non ha potuto verificare la nuova installazione. Ripristino della versione precedente."
LangString CV_MSG_12 ${LANG_ITALIAN} "Riavvio di Codevalanche dopo l’aggiornamento silenzioso."
LangString CV_MSG_IDENTITY ${LANG_ITALIAN} "Codevalanche non ha potuto verificare la versione installata e la sua posizione. L’installazione resta bloccata."
LangString CV_MSG_DOWNGRADE ${LANG_ITALIAN} "È installato ${PRODUCTNAME} $R5, più recente di ${VERSION}. Per installare ${VERSION}, disinstalla prima ${PRODUCTNAME} da Impostazioni di Windows > App. Nulla è stato modificato."
LangString CV_MSG_EXTRA_1 ${LANG_ITALIAN} "Impossibile riparare in sicurezza i metadati dell’installazione precedente. L’installazione non è iniziata; verifica quella esistente prima di riprovare."
LangString CV_MSG_EXTRA_2 ${LANG_ITALIAN} "Impossibile leggere in sicurezza la cartella richiesta. Nessun file è stato modificato."
LangString CV_MSG_EXTRA_3 ${LANG_ITALIAN} "Il percorso di installazione è troppo lungo ($R9 caratteri). Windows limita i percorsi completi a 260 caratteri e Codevalanche ne richiede altri ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH}. Scegli un percorso di massimo ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} caratteri. Nulla è stato installato."
LangString CV_MSG_EXTRA_4 ${LANG_ITALIAN} "La pulizia dei vecchi collegamenti di Codevalanche è stata saltata in sicurezza."
LangString CV_MSG_EXTRA_5 ${LANG_ITALIAN} "Impossibile riservare la cartella di installazione. Chiudi il programma di installazione di Codevalanche e riprova."
LangString CV_MSG_EXTRA_6 ${LANG_ITALIAN} "Impossibile verificare il processo dell’applicazione precedente. Nessun file dell’applicazione è stato sostituito."
LangString CV_MSG_EXTRA_7 ${LANG_ITALIAN} "Spazio insufficiente per aggiornare Codevalanche: servono $2 MB e sono liberi $1 MB. Nulla è stato modificato."
LangString CV_MSG_EXTRA_8 ${LANG_ITALIAN} "È ancora in corso un altro aggiornamento di Codevalanche. Nulla è stato modificato."
LangString CV_MSG_EXTRA_9 ${LANG_ITALIAN} "Impossibile completare il ripristino dopo un aggiornamento interrotto. Nient’altro è stato modificato; riprova l’aggiornamento."
LangString CV_MSG_EXTRA_10 ${LANG_ITALIAN} "Impossibile eliminare i file lasciati dall’aggiornamento precedente. Chiudi Codevalanche e riprova."
LangString CV_MSG_EXTRA_11 ${LANG_ITALIAN} "Impossibile conservare la versione installata per un aggiornamento sicuro. Nulla è stato modificato."
LangString CV_MSG_EXTRA_12 ${LANG_ITALIAN} "La versione precedente viene conservata fino al prossimo aggiornamento."
LangString CV_MSG_EXTRA_13 ${LANG_ITALIAN} "L’aggiornamento non è stato installato: $CvUpdReason. Ripristino della versione precedente."
LangString CV_MSG_EXTRA_14 ${LANG_ITALIAN} "L’aggiornamento a $CvUpdTo non è stato installato. Codevalanche è stato ripristinato a $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_ITALIAN} "L’aggiornamento a $CvUpdTo non è stato installato e $CvUpdFrom non è ancora stato ripristinato. Verrà riprovato alla prossima apertura di Codevalanche o accesso a Windows."

LangString CV_TXT_WORDMARK ${LANG_JAPANESE} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_JAPANESE} "自分のコンピューターで動くコーディングエージェント。"
LangString CV_TXT_FACT1 ${LANG_JAPANESE} "このコンピューターで実行"
LangString CV_TXT_FACT2 ${LANG_JAPANESE} "自分のモデル、自分のキー"
LangString CV_TXT_FACT3 ${LANG_JAPANESE} "Codevalanche アカウントは不要"
LangString CV_TXT_STATE_READY ${LANG_JAPANESE} "インストールの準備完了"
LangString CV_TXT_STATE_INSTALLING ${LANG_JAPANESE} "インストール中"
LangString CV_TXT_STATE_INSTALLED ${LANG_JAPANESE} "インストール完了"
LangString CV_TXT_STATE_REMOVE ${LANG_JAPANESE} "削除の準備完了"
LangString CV_TXT_STATE_REMOVING ${LANG_JAPANESE} "削除中"
LangString CV_TXT_DETAIL_READY ${LANG_JAPANESE} "以下のフォルダーに Codevalanche をインストールします。"
LangString CV_TXT_DETAIL_INSTALLING ${LANG_JAPANESE} "ファイルを展開中"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_JAPANESE} "準備ができました。いつでもアプリを開けます。"
LangString CV_TXT_DETAIL_REMOVE ${LANG_JAPANESE} "アプリを削除しても、作成したものは残ります。"
LangString CV_TXT_DETAIL_REMOVING ${LANG_JAPANESE} "ファイルを削除中"
LangString CV_TXT_LOCATION ${LANG_JAPANESE} "インストール先"
LangString CV_TXT_SIZE ${LANG_JAPANESE} "推定サイズ"
LangString CV_TXT_BROWSE ${LANG_JAPANESE} "変更"
LangString CV_TXT_BADDIR ${LANG_JAPANESE} "ローカルドライブ上の完全なパスを選んでください。"
LangString CV_TXT_LAUNCH ${LANG_JAPANESE} "インストール完了後に Codevalanche を起動"
LangString CV_TXT_DELETE_DATA ${LANG_JAPANESE} "アプリのデータを削除"
LangString CV_TXT_BTN_INSTALL ${LANG_JAPANESE} "インストール"
LangString CV_TXT_BTN_CANCEL ${LANG_JAPANESE} "インストールを中止"
LangString CV_TXT_BTN_CLOSE ${LANG_JAPANESE} "閉じる"
LangString CV_TXT_BTN_UNINSTALL ${LANG_JAPANESE} "削除"
LangString CV_MSG_1 ${LANG_JAPANESE} "Codevalanche の終了完了を待っています。"
LangString CV_MSG_2 ${LANG_JAPANESE} "アプリのファイルを置き換える前に Codevalanche を終了しています。"
LangString CV_MSG_3 ${LANG_JAPANESE} "Codevalanche を終了できませんでした。アプリのファイルは置き換えられていません。"
LangString CV_MSG_4 ${LANG_JAPANESE} "Codevalanche が実行中です。続行するには終了する必要があります。"
LangString CV_MSG_5 ${LANG_JAPANESE} "Codevalanche の終了を待っています。"
LangString CV_MSG_6 ${LANG_JAPANESE} "Codevalanche を終了できませんでした。"
LangString CV_MSG_7 ${LANG_JAPANESE} "更新前に Codevalanche のランタイムを停止しています。"
LangString CV_MSG_8 ${LANG_JAPANESE} "以前の隔離されたランタイムの停止を確認できませんでした。アプリのファイルは置き換えられていません。"
LangString CV_MSG_9 ${LANG_JAPANESE} "更新の検証が完了するまで、インストール済みのバージョンを別に保持します。"
LangString CV_MSG_11 ${LANG_JAPANESE} "Codevalanche は新しいインストールを確認できませんでした。以前のバージョンを復元しています。"
LangString CV_MSG_12 ${LANG_JAPANESE} "サイレント更新後に Codevalanche を再起動しています。"
LangString CV_MSG_IDENTITY ${LANG_JAPANESE} "Codevalanche はインストール済みのバージョンと場所を確認できませんでした。インストールは引き続きブロックされています。"
LangString CV_MSG_DOWNGRADE ${LANG_JAPANESE} "${VERSION} より新しい ${PRODUCTNAME} $R5 がインストールされています。${VERSION} をインストールするには、先に Windows の設定 > アプリから ${PRODUCTNAME} をアンインストールしてください。変更はありません。"
LangString CV_MSG_EXTRA_1 ${LANG_JAPANESE} "以前のインストール情報を安全に修復できませんでした。インストールは開始されていません。再試行する前に既存のインストールを確認してください。"
LangString CV_MSG_EXTRA_2 ${LANG_JAPANESE} "指定されたインストール先を安全に読み取れませんでした。ファイルは変更されていません。"
LangString CV_MSG_EXTRA_3 ${LANG_JAPANESE} "インストール先のパスが長すぎます（$R9 文字）。Windows の完全パスの上限は260文字で、Codevalanche はさらに ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} 文字必要です。${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} 文字以内のパスを選んでください。何もインストールされていません。"
LangString CV_MSG_EXTRA_4 ${LANG_JAPANESE} "Codevalanche の古いショートカットの削除を安全にスキップしました。"
LangString CV_MSG_EXTRA_5 ${LANG_JAPANESE} "インストール先を確保できませんでした。Codevalanche のセットアップを閉じて再試行してください。"
LangString CV_MSG_EXTRA_6 ${LANG_JAPANESE} "以前のアプリのプロセスを確認できませんでした。アプリのファイルは置き換えられていません。"
LangString CV_MSG_EXTRA_7 ${LANG_JAPANESE} "Codevalanche の更新に必要な空き容量がありません。必要容量は $2 MB、空き容量は $1 MB です。変更はありません。"
LangString CV_MSG_EXTRA_8 ${LANG_JAPANESE} "別の Codevalanche の更新が実行中です。変更はありません。"
LangString CV_MSG_EXTRA_9 ${LANG_JAPANESE} "中断された更新から以前のバージョンを完全に復元できませんでした。他の変更はありません。更新を再試行してください。"
LangString CV_MSG_EXTRA_10 ${LANG_JAPANESE} "前回の更新で残ったファイルを削除できませんでした。Codevalanche を閉じて更新を再試行してください。"
LangString CV_MSG_EXTRA_11 ${LANG_JAPANESE} "安全に更新するためにインストール済みのバージョンを保存できませんでした。変更はありません。"
LangString CV_MSG_EXTRA_12 ${LANG_JAPANESE} "以前のバージョンは次回の更新まで保持されます。"
LangString CV_MSG_EXTRA_13 ${LANG_JAPANESE} "更新はインストールされませんでした: $CvUpdReason。以前のバージョンを復元しています。"
LangString CV_MSG_EXTRA_14 ${LANG_JAPANESE} "$CvUpdTo への更新はインストールされませんでした。Codevalanche は $CvUpdFrom に復元されました。"
LangString CV_MSG_EXTRA_16 ${LANG_JAPANESE} "$CvUpdTo への更新はインストールされず、$CvUpdFrom はまだ復元できませんでした。次回 Codevalanche を開くか Windows にサインインしたときに再試行します。"

LangString CV_TXT_WORDMARK ${LANG_KOREAN} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_KOREAN} "내 컴퓨터에서 실행하는 코딩 에이전트."
LangString CV_TXT_FACT1 ${LANG_KOREAN} "이 컴퓨터에서 실행"
LangString CV_TXT_FACT2 ${LANG_KOREAN} "내 모델, 내 키"
LangString CV_TXT_FACT3 ${LANG_KOREAN} "Codevalanche 계정 필요 없음"
LangString CV_TXT_STATE_READY ${LANG_KOREAN} "설치 준비 완료"
LangString CV_TXT_STATE_INSTALLING ${LANG_KOREAN} "설치 중"
LangString CV_TXT_STATE_INSTALLED ${LANG_KOREAN} "설치 완료"
LangString CV_TXT_STATE_REMOVE ${LANG_KOREAN} "제거 준비 완료"
LangString CV_TXT_STATE_REMOVING ${LANG_KOREAN} "제거 중"
LangString CV_TXT_DETAIL_READY ${LANG_KOREAN} "아래 폴더에 Codevalanche를 설치합니다."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_KOREAN} "파일 압축 해제 중"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_KOREAN} "준비가 끝났습니다. 언제든 앱을 여세요."
LangString CV_TXT_DETAIL_REMOVE ${LANG_KOREAN} "앱을 제거해도 만든 작업은 남습니다."
LangString CV_TXT_DETAIL_REMOVING ${LANG_KOREAN} "파일 제거 중"
LangString CV_TXT_LOCATION ${LANG_KOREAN} "설치 위치"
LangString CV_TXT_SIZE ${LANG_KOREAN} "예상 크기"
LangString CV_TXT_BROWSE ${LANG_KOREAN} "변경"
LangString CV_TXT_BADDIR ${LANG_KOREAN} "로컬 드라이브의 전체 경로를 선택하세요."
LangString CV_TXT_LAUNCH ${LANG_KOREAN} "설치 완료 후 Codevalanche 실행"
LangString CV_TXT_DELETE_DATA ${LANG_KOREAN} "앱 데이터 삭제"
LangString CV_TXT_BTN_INSTALL ${LANG_KOREAN} "설치"
LangString CV_TXT_BTN_CANCEL ${LANG_KOREAN} "설치 취소"
LangString CV_TXT_BTN_CLOSE ${LANG_KOREAN} "닫기"
LangString CV_TXT_BTN_UNINSTALL ${LANG_KOREAN} "제거"
LangString CV_MSG_1 ${LANG_KOREAN} "Codevalanche가 완전히 종료되기를 기다리는 중입니다."
LangString CV_MSG_2 ${LANG_KOREAN} "앱 파일을 교체하기 전에 Codevalanche를 종료하는 중입니다."
LangString CV_MSG_3 ${LANG_KOREAN} "Codevalanche를 종료할 수 없습니다. 앱 파일은 교체되지 않았습니다."
LangString CV_MSG_4 ${LANG_KOREAN} "Codevalanche가 실행 중입니다. 계속하려면 종료해야 합니다."
LangString CV_MSG_5 ${LANG_KOREAN} "Codevalanche 종료를 기다리는 중입니다."
LangString CV_MSG_6 ${LANG_KOREAN} "Codevalanche를 종료할 수 없습니다."
LangString CV_MSG_7 ${LANG_KOREAN} "업데이트 전에 Codevalanche 런타임을 중지하는 중입니다."
LangString CV_MSG_8 ${LANG_KOREAN} "이전 격리 런타임의 중지를 확인할 수 없습니다. 앱 파일은 교체되지 않았습니다."
LangString CV_MSG_9 ${LANG_KOREAN} "업데이트 검증이 끝날 때까지 설치된 버전을 별도로 보관합니다."
LangString CV_MSG_11 ${LANG_KOREAN} "Codevalanche가 새 설치를 확인할 수 없습니다. 이전 버전을 복원하는 중입니다."
LangString CV_MSG_12 ${LANG_KOREAN} "자동 업데이트 후 Codevalanche를 다시 시작하는 중입니다."
LangString CV_MSG_IDENTITY ${LANG_KOREAN} "Codevalanche가 설치된 버전과 위치를 확인할 수 없습니다. 설치가 계속 차단됩니다."
LangString CV_MSG_DOWNGRADE ${LANG_KOREAN} "${VERSION}보다 최신인 ${PRODUCTNAME} $R5이(가) 설치되어 있습니다. ${VERSION}을(를) 설치하려면 먼저 Windows 설정 > 앱에서 ${PRODUCTNAME}을(를) 제거하세요. 변경된 내용은 없습니다."
LangString CV_MSG_EXTRA_1 ${LANG_KOREAN} "이전 설치 메타데이터를 안전하게 복구할 수 없습니다. 설치가 시작되지 않았습니다. 다시 시도하기 전에 기존 설치를 확인하세요."
LangString CV_MSG_EXTRA_2 ${LANG_KOREAN} "요청한 설치 폴더를 안전하게 읽을 수 없습니다. 변경된 파일은 없습니다."
LangString CV_MSG_EXTRA_3 ${LANG_KOREAN} "설치 경로가 너무 깁니다($R9자). Windows의 전체 경로 제한은 260자이며 Codevalanche에 ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH}자가 더 필요합니다. ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH}자 이하의 경로를 선택하세요. 설치된 내용은 없습니다."
LangString CV_MSG_EXTRA_4 ${LANG_KOREAN} "Codevalanche의 이전 바로 가기 정리를 안전하게 건너뛰었습니다."
LangString CV_MSG_EXTRA_5 ${LANG_KOREAN} "설치 폴더를 확보할 수 없습니다. Codevalanche 설치 프로그램을 닫고 다시 시도하세요."
LangString CV_MSG_EXTRA_6 ${LANG_KOREAN} "이전 앱 프로세스를 확인할 수 없습니다. 앱 파일은 교체되지 않았습니다."
LangString CV_MSG_EXTRA_7 ${LANG_KOREAN} "Codevalanche 업데이트 공간이 부족합니다. $2 MB가 필요하고 $1 MB가 남아 있습니다. 변경된 내용은 없습니다."
LangString CV_MSG_EXTRA_8 ${LANG_KOREAN} "다른 Codevalanche 업데이트가 아직 실행 중입니다. 변경된 내용은 없습니다."
LangString CV_MSG_EXTRA_9 ${LANG_KOREAN} "중단된 업데이트 후 이전 버전 복원을 완료할 수 없습니다. 다른 변경은 없습니다. 업데이트를 다시 시도하세요."
LangString CV_MSG_EXTRA_10 ${LANG_KOREAN} "이전 업데이트의 남은 파일을 제거할 수 없습니다. Codevalanche를 닫고 업데이트를 다시 시도하세요."
LangString CV_MSG_EXTRA_11 ${LANG_KOREAN} "안전한 업데이트를 위해 설치된 버전을 별도로 보관할 수 없습니다. 변경된 내용은 없습니다."
LangString CV_MSG_EXTRA_12 ${LANG_KOREAN} "다음 업데이트까지 이전 버전을 보관합니다."
LangString CV_MSG_EXTRA_13 ${LANG_KOREAN} "업데이트가 설치되지 않았습니다: $CvUpdReason. 이전 버전을 복원하는 중입니다."
LangString CV_MSG_EXTRA_14 ${LANG_KOREAN} "$CvUpdTo 업데이트가 설치되지 않았습니다. Codevalanche가 $CvUpdFrom(으)로 복원되었습니다."
LangString CV_MSG_EXTRA_16 ${LANG_KOREAN} "$CvUpdTo 업데이트가 설치되지 않았으며 $CvUpdFrom을(를) 아직 복원할 수 없습니다. 다음에 Codevalanche를 열거나 Windows에 로그인할 때 다시 시도합니다."

LangString CV_TXT_WORDMARK ${LANG_PORTUGUESEBR} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_PORTUGUESEBR} "Agentes de programação no seu computador."
LangString CV_TXT_FACT1 ${LANG_PORTUGUESEBR} "Executa neste computador"
LangString CV_TXT_FACT2 ${LANG_PORTUGUESEBR} "Seus modelos, suas chaves"
LangString CV_TXT_FACT3 ${LANG_PORTUGUESEBR} "Não precisa de conta Codevalanche"
LangString CV_TXT_STATE_READY ${LANG_PORTUGUESEBR} "Pronto para instalar"
LangString CV_TXT_STATE_INSTALLING ${LANG_PORTUGUESEBR} "Instalando"
LangString CV_TXT_STATE_INSTALLED ${LANG_PORTUGUESEBR} "Instalado"
LangString CV_TXT_STATE_REMOVE ${LANG_PORTUGUESEBR} "Pronto para remover"
LangString CV_TXT_STATE_REMOVING ${LANG_PORTUGUESEBR} "Removendo"
LangString CV_TXT_DETAIL_READY ${LANG_PORTUGUESEBR} "O Codevalanche será instalado na pasta abaixo."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_PORTUGUESEBR} "Extraindo arquivos"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_PORTUGUESEBR} "Tudo pronto. Abra o aplicativo quando quiser."
LangString CV_TXT_DETAIL_REMOVE ${LANG_PORTUGUESEBR} "O aplicativo é removido; seu trabalho fica."
LangString CV_TXT_DETAIL_REMOVING ${LANG_PORTUGUESEBR} "Removendo arquivos"
LangString CV_TXT_LOCATION ${LANG_PORTUGUESEBR} "Local de instalação"
LangString CV_TXT_SIZE ${LANG_PORTUGUESEBR} "Tamanho estimado"
LangString CV_TXT_BROWSE ${LANG_PORTUGUESEBR} "Alterar"
LangString CV_TXT_BADDIR ${LANG_PORTUGUESEBR} "Escolha um caminho completo em uma unidade local."
LangString CV_TXT_LAUNCH ${LANG_PORTUGUESEBR} "Iniciar o Codevalanche ao concluir a instalação"
LangString CV_TXT_DELETE_DATA ${LANG_PORTUGUESEBR} "Excluir os dados do aplicativo"
LangString CV_TXT_BTN_INSTALL ${LANG_PORTUGUESEBR} "Instalar"
LangString CV_TXT_BTN_CANCEL ${LANG_PORTUGUESEBR} "Cancelar instalação"
LangString CV_TXT_BTN_CLOSE ${LANG_PORTUGUESEBR} "Fechar"
LangString CV_TXT_BTN_UNINSTALL ${LANG_PORTUGUESEBR} "Remover"
LangString CV_MSG_1 ${LANG_PORTUGUESEBR} "Aguardando o fechamento completo do Codevalanche."
LangString CV_MSG_2 ${LANG_PORTUGUESEBR} "Fechando o Codevalanche antes de substituir os arquivos do aplicativo."
LangString CV_MSG_3 ${LANG_PORTUGUESEBR} "Não foi possível fechar o Codevalanche. Nenhum arquivo do aplicativo foi substituído."
LangString CV_MSG_4 ${LANG_PORTUGUESEBR} "O Codevalanche está em execução e precisa ser fechado para continuar."
LangString CV_MSG_5 ${LANG_PORTUGUESEBR} "Aguardando o fechamento do Codevalanche."
LangString CV_MSG_6 ${LANG_PORTUGUESEBR} "Não foi possível fechar o Codevalanche."
LangString CV_MSG_7 ${LANG_PORTUGUESEBR} "Parando o ambiente de execução do Codevalanche antes da atualização."
LangString CV_MSG_8 ${LANG_PORTUGUESEBR} "Não foi possível confirmar a parada do ambiente isolado anterior. Nenhum arquivo do aplicativo foi substituído."
LangString CV_MSG_9 ${LANG_PORTUGUESEBR} "A versão instalada será mantida separadamente até verificar a atualização."
LangString CV_MSG_11 ${LANG_PORTUGUESEBR} "O Codevalanche não pôde verificar a nova instalação. Restaurando a versão anterior."
LangString CV_MSG_12 ${LANG_PORTUGUESEBR} "Reiniciando o Codevalanche após a atualização silenciosa."
LangString CV_MSG_IDENTITY ${LANG_PORTUGUESEBR} "O Codevalanche não pôde verificar a versão instalada e seu local. A instalação continua bloqueada."
LangString CV_MSG_DOWNGRADE ${LANG_PORTUGUESEBR} "${PRODUCTNAME} $R5 está instalado e é mais recente que ${VERSION}. Para instalar ${VERSION}, primeiro desinstale ${PRODUCTNAME} em Configurações do Windows > Aplicativos. Nada foi alterado."
LangString CV_MSG_EXTRA_1 ${LANG_PORTUGUESEBR} "Não foi possível reparar com segurança os metadados da instalação anterior. A instalação não começou; verifique a existente antes de tentar novamente."
LangString CV_MSG_EXTRA_2 ${LANG_PORTUGUESEBR} "Não foi possível ler com segurança a pasta solicitada. Nenhum arquivo foi alterado."
LangString CV_MSG_EXTRA_3 ${LANG_PORTUGUESEBR} "O caminho de instalação é longo demais ($R9 caracteres). O Windows limita caminhos completos a 260 caracteres e o Codevalanche precisa de mais ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH}. Escolha um caminho com até ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} caracteres. Nada foi instalado."
LangString CV_MSG_EXTRA_4 ${LANG_PORTUGUESEBR} "A limpeza dos atalhos antigos do Codevalanche foi ignorada com segurança."
LangString CV_MSG_EXTRA_5 ${LANG_PORTUGUESEBR} "Não foi possível reservar a pasta de instalação. Feche o instalador do Codevalanche e tente novamente."
LangString CV_MSG_EXTRA_6 ${LANG_PORTUGUESEBR} "Não foi possível verificar o processo do aplicativo anterior. Nenhum arquivo do aplicativo foi substituído."
LangString CV_MSG_EXTRA_7 ${LANG_PORTUGUESEBR} "Não há espaço para atualizar o Codevalanche: são necessários $2 MB e há $1 MB livres. Nada foi alterado."
LangString CV_MSG_EXTRA_8 ${LANG_PORTUGUESEBR} "Outra atualização do Codevalanche ainda está em execução. Nada foi alterado."
LangString CV_MSG_EXTRA_9 ${LANG_PORTUGUESEBR} "Não foi possível concluir a restauração após uma atualização interrompida. Nada mais foi alterado; tente atualizar novamente."
LangString CV_MSG_EXTRA_10 ${LANG_PORTUGUESEBR} "Não foi possível remover os arquivos da atualização anterior. Feche o Codevalanche e tente atualizar novamente."
LangString CV_MSG_EXTRA_11 ${LANG_PORTUGUESEBR} "Não foi possível guardar a versão instalada para uma atualização segura. Nada foi alterado."
LangString CV_MSG_EXTRA_12 ${LANG_PORTUGUESEBR} "A versão anterior é mantida até a próxima atualização."
LangString CV_MSG_EXTRA_13 ${LANG_PORTUGUESEBR} "A atualização não foi instalada: $CvUpdReason. Restaurando a versão anterior."
LangString CV_MSG_EXTRA_14 ${LANG_PORTUGUESEBR} "A atualização para $CvUpdTo não foi instalada. O Codevalanche foi restaurado para $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_PORTUGUESEBR} "A atualização para $CvUpdTo não foi instalada e $CvUpdFrom ainda não pôde ser restaurado. Uma nova tentativa será feita ao abrir o Codevalanche ou entrar no Windows."

LangString CV_TXT_WORDMARK ${LANG_ROMANIAN} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_ROMANIAN} "Agenți de programare pe propriul calculator."
LangString CV_TXT_FACT1 ${LANG_ROMANIAN} "Rulează pe acest calculator"
LangString CV_TXT_FACT2 ${LANG_ROMANIAN} "Modelele tale, cheile tale"
LangString CV_TXT_FACT3 ${LANG_ROMANIAN} "Nu ai nevoie de cont Codevalanche"
LangString CV_TXT_STATE_READY ${LANG_ROMANIAN} "Pregătit pentru instalare"
LangString CV_TXT_STATE_INSTALLING ${LANG_ROMANIAN} "Se instalează"
LangString CV_TXT_STATE_INSTALLED ${LANG_ROMANIAN} "Instalat"
LangString CV_TXT_STATE_REMOVE ${LANG_ROMANIAN} "Pregătit pentru dezinstalare"
LangString CV_TXT_STATE_REMOVING ${LANG_ROMANIAN} "Se dezinstalează"
LangString CV_TXT_DETAIL_READY ${LANG_ROMANIAN} "Codevalanche va fi instalat în folderul de mai jos."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_ROMANIAN} "Se extrag fișierele"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_ROMANIAN} "Totul este pregătit. Deschide aplicația când dorești."
LangString CV_TXT_DETAIL_REMOVE ${LANG_ROMANIAN} "Aplicația se elimină; ceea ce ai creat rămâne."
LangString CV_TXT_DETAIL_REMOVING ${LANG_ROMANIAN} "Se elimină fișierele"
LangString CV_TXT_LOCATION ${LANG_ROMANIAN} "Locul instalării"
LangString CV_TXT_SIZE ${LANG_ROMANIAN} "Dimensiune estimată"
LangString CV_TXT_BROWSE ${LANG_ROMANIAN} "Schimbă"
LangString CV_TXT_BADDIR ${LANG_ROMANIAN} "Alege o cale completă pe o unitate locală."
LangString CV_TXT_LAUNCH ${LANG_ROMANIAN} "Pornește Codevalanche după instalare"
LangString CV_TXT_DELETE_DATA ${LANG_ROMANIAN} "Șterge datele aplicației"
LangString CV_TXT_BTN_INSTALL ${LANG_ROMANIAN} "Instalează"
LangString CV_TXT_BTN_CANCEL ${LANG_ROMANIAN} "Anulează instalarea"
LangString CV_TXT_BTN_CLOSE ${LANG_ROMANIAN} "Închide"
LangString CV_TXT_BTN_UNINSTALL ${LANG_ROMANIAN} "Dezinstalează"
LangString CV_MSG_1 ${LANG_ROMANIAN} "Se așteaptă închiderea completă a Codevalanche."
LangString CV_MSG_2 ${LANG_ROMANIAN} "Se închide Codevalanche înainte de înlocuirea fișierelor aplicației."
LangString CV_MSG_3 ${LANG_ROMANIAN} "Codevalanche nu a putut fi închis. Fișierele aplicației nu au fost înlocuite."
LangString CV_MSG_4 ${LANG_ROMANIAN} "Codevalanche rulează și trebuie închis pentru a continua."
LangString CV_MSG_5 ${LANG_ROMANIAN} "Se așteaptă închiderea Codevalanche."
LangString CV_MSG_6 ${LANG_ROMANIAN} "Codevalanche nu a putut fi închis."
LangString CV_MSG_7 ${LANG_ROMANIAN} "Se oprește mediul de execuție Codevalanche înainte de actualizare."
LangString CV_MSG_8 ${LANG_ROMANIAN} "Nu s-a putut verifica oprirea mediului de execuție izolat anterior. Fișierele aplicației nu au fost înlocuite."
LangString CV_MSG_9 ${LANG_ROMANIAN} "Versiunea instalată se păstrează separat până la verificarea actualizării."
LangString CV_MSG_11 ${LANG_ROMANIAN} "Codevalanche nu a putut verifica noua instalare. Se restaurează versiunea anterioară."
LangString CV_MSG_12 ${LANG_ROMANIAN} "Se repornește Codevalanche după actualizarea silențioasă."
LangString CV_MSG_IDENTITY ${LANG_ROMANIAN} "Codevalanche nu a putut verifica versiunea instalată și locația ei. Instalarea rămâne blocată."
LangString CV_MSG_DOWNGRADE ${LANG_ROMANIAN} "Este instalat ${PRODUCTNAME} $R5, mai nou decât ${VERSION}. Pentru a instala ${VERSION}, dezinstalează mai întâi ${PRODUCTNAME} din Setările Windows > Aplicații. Nu s-a schimbat nimic."
LangString CV_MSG_EXTRA_1 ${LANG_ROMANIAN} "Nu s-au putut repara în siguranță metadatele instalării anterioare. Instalarea nu a început; verifică instalarea existentă înainte de a reîncerca."
LangString CV_MSG_EXTRA_2 ${LANG_ROMANIAN} "Nu s-a putut citi în siguranță folderul de instalare cerut. Niciun fișier nu a fost modificat."
LangString CV_MSG_EXTRA_3 ${LANG_ROMANIAN} "Calea folderului de instalare este prea lungă ($R9 caractere). Windows permite 260 de caractere pentru o cale completă, iar Codevalanche mai necesită ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH}. Alege un folder cu cel mult ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} caractere. Nu s-a instalat nimic."
LangString CV_MSG_EXTRA_4 ${LANG_ROMANIAN} "Curățarea scurtăturilor Codevalanche vechi a fost omisă în siguranță."
LangString CV_MSG_EXTRA_5 ${LANG_ROMANIAN} "Nu s-a putut rezerva folderul de instalare. Închide instalatorul Codevalanche și reîncearcă."
LangString CV_MSG_EXTRA_6 ${LANG_ROMANIAN} "Nu s-a putut verifica procesul aplicației anterioare. Fișierele aplicației nu au fost înlocuite."
LangString CV_MSG_EXTRA_7 ${LANG_ROMANIAN} "Spațiu insuficient pentru actualizarea Codevalanche: sunt necesari $2 MB și sunt liberi $1 MB. Nu s-a schimbat nimic."
LangString CV_MSG_EXTRA_8 ${LANG_ROMANIAN} "O altă actualizare Codevalanche rulează încă. Nu s-a schimbat nimic."
LangString CV_MSG_EXTRA_9 ${LANG_ROMANIAN} "Nu s-a putut finaliza restaurarea versiunii anterioare după o actualizare întreruptă. Nu s-a schimbat nimic altceva; reîncearcă actualizarea."
LangString CV_MSG_EXTRA_10 ${LANG_ROMANIAN} "Nu s-au putut elimina fișierele rămase de la actualizarea anterioară. Închide Codevalanche și reîncearcă actualizarea."
LangString CV_MSG_EXTRA_11 ${LANG_ROMANIAN} "Nu s-a putut păstra separat versiunea instalată pentru o actualizare sigură. Nu s-a schimbat nimic."
LangString CV_MSG_EXTRA_12 ${LANG_ROMANIAN} "Versiunea anterioară este păstrată până la următoarea actualizare."
LangString CV_MSG_EXTRA_13 ${LANG_ROMANIAN} "Actualizarea nu s-a instalat: $CvUpdReason. Se restaurează versiunea anterioară."
LangString CV_MSG_EXTRA_14 ${LANG_ROMANIAN} "Actualizarea la $CvUpdTo nu s-a instalat. Codevalanche a fost restaurat la $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_ROMANIAN} "Actualizarea la $CvUpdTo nu s-a instalat, iar $CvUpdFrom nu a putut fi restaurat încă. Se va reîncerca la următoarea deschidere a Codevalanche sau conectare la Windows."

LangString CV_TXT_WORDMARK ${LANG_RUSSIAN} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_RUSSIAN} "Агенты для программирования на вашем компьютере."
LangString CV_TXT_FACT1 ${LANG_RUSSIAN} "Работает на этом компьютере"
LangString CV_TXT_FACT2 ${LANG_RUSSIAN} "Ваши модели, ваши ключи"
LangString CV_TXT_FACT3 ${LANG_RUSSIAN} "Аккаунт Codevalanche не нужен"
LangString CV_TXT_STATE_READY ${LANG_RUSSIAN} "Готово к установке"
LangString CV_TXT_STATE_INSTALLING ${LANG_RUSSIAN} "Установка"
LangString CV_TXT_STATE_INSTALLED ${LANG_RUSSIAN} "Установлено"
LangString CV_TXT_STATE_REMOVE ${LANG_RUSSIAN} "Готово к удалению"
LangString CV_TXT_STATE_REMOVING ${LANG_RUSSIAN} "Удаление"
LangString CV_TXT_DETAIL_READY ${LANG_RUSSIAN} "Codevalanche будет установлен в указанную ниже папку."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_RUSSIAN} "Распаковка файлов"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_RUSSIAN} "Всё готово. Откройте приложение, когда захотите."
LangString CV_TXT_DETAIL_REMOVE ${LANG_RUSSIAN} "Приложение будет удалено, а ваша работа останется."
LangString CV_TXT_DETAIL_REMOVING ${LANG_RUSSIAN} "Удаление файлов"
LangString CV_TXT_LOCATION ${LANG_RUSSIAN} "Папка установки"
LangString CV_TXT_SIZE ${LANG_RUSSIAN} "Примерный размер"
LangString CV_TXT_BROWSE ${LANG_RUSSIAN} "Изменить"
LangString CV_TXT_BADDIR ${LANG_RUSSIAN} "Выберите полный путь на локальном диске."
LangString CV_TXT_LAUNCH ${LANG_RUSSIAN} "Запустить Codevalanche после установки"
LangString CV_TXT_DELETE_DATA ${LANG_RUSSIAN} "Удалить данные приложения"
LangString CV_TXT_BTN_INSTALL ${LANG_RUSSIAN} "Установить"
LangString CV_TXT_BTN_CANCEL ${LANG_RUSSIAN} "Отменить установку"
LangString CV_TXT_BTN_CLOSE ${LANG_RUSSIAN} "Закрыть"
LangString CV_TXT_BTN_UNINSTALL ${LANG_RUSSIAN} "Удалить"
LangString CV_MSG_1 ${LANG_RUSSIAN} "Ожидание полного закрытия Codevalanche."
LangString CV_MSG_2 ${LANG_RUSSIAN} "Закрытие Codevalanche перед заменой файлов приложения."
LangString CV_MSG_3 ${LANG_RUSSIAN} "Не удалось закрыть Codevalanche. Файлы приложения не заменены."
LangString CV_MSG_4 ${LANG_RUSSIAN} "Codevalanche запущен. Для продолжения его нужно закрыть."
LangString CV_MSG_5 ${LANG_RUSSIAN} "Ожидание закрытия Codevalanche."
LangString CV_MSG_6 ${LANG_RUSSIAN} "Не удалось закрыть Codevalanche."
LangString CV_MSG_7 ${LANG_RUSSIAN} "Остановка среды выполнения Codevalanche перед обновлением."
LangString CV_MSG_8 ${LANG_RUSSIAN} "Не удалось подтвердить остановку предыдущей изолированной среды. Файлы приложения не заменены."
LangString CV_MSG_9 ${LANG_RUSSIAN} "Установленная версия сохраняется отдельно до проверки обновления."
LangString CV_MSG_11 ${LANG_RUSSIAN} "Codevalanche не удалось проверить новую установку. Восстанавливается предыдущая версия."
LangString CV_MSG_12 ${LANG_RUSSIAN} "Перезапуск Codevalanche после тихого обновления."
LangString CV_MSG_IDENTITY ${LANG_RUSSIAN} "Codevalanche не удалось проверить установленную версию и её расположение. Установка остаётся заблокированной."
LangString CV_MSG_DOWNGRADE ${LANG_RUSSIAN} "Установлен ${PRODUCTNAME} $R5, который новее ${VERSION}. Чтобы установить ${VERSION}, сначала удалите ${PRODUCTNAME} в Параметрах Windows > Приложения. Ничего не изменено."
LangString CV_MSG_EXTRA_1 ${LANG_RUSSIAN} "Не удалось безопасно исправить метаданные предыдущей установки. Установка не началась; проверьте существующую установку перед повторной попыткой."
LangString CV_MSG_EXTRA_2 ${LANG_RUSSIAN} "Не удалось безопасно прочитать указанную папку установки. Файлы не изменены."
LangString CV_MSG_EXTRA_3 ${LANG_RUSSIAN} "Путь установки слишком длинный ($R9 символов). Windows ограничивает полный путь 260 символами, а Codevalanche нужно ещё ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH}. Выберите путь длиной не более ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} символов. Ничего не установлено."
LangString CV_MSG_EXTRA_4 ${LANG_RUSSIAN} "Очистка старых ярлыков Codevalanche безопасно пропущена."
LangString CV_MSG_EXTRA_5 ${LANG_RUSSIAN} "Не удалось зарезервировать папку установки. Закройте установщик Codevalanche и повторите попытку."
LangString CV_MSG_EXTRA_6 ${LANG_RUSSIAN} "Не удалось проверить процесс предыдущего приложения. Файлы приложения не заменены."
LangString CV_MSG_EXTRA_7 ${LANG_RUSSIAN} "Недостаточно места для обновления Codevalanche: нужно $2 MB, свободно $1 MB. Ничего не изменено."
LangString CV_MSG_EXTRA_8 ${LANG_RUSSIAN} "Другое обновление Codevalanche ещё выполняется. Ничего не изменено."
LangString CV_MSG_EXTRA_9 ${LANG_RUSSIAN} "Не удалось завершить восстановление после прерванного обновления. Других изменений нет; повторите обновление."
LangString CV_MSG_EXTRA_10 ${LANG_RUSSIAN} "Не удалось удалить файлы предыдущего обновления. Закройте Codevalanche и повторите обновление."
LangString CV_MSG_EXTRA_11 ${LANG_RUSSIAN} "Не удалось сохранить установленную версию для безопасного обновления. Ничего не изменено."
LangString CV_MSG_EXTRA_12 ${LANG_RUSSIAN} "Предыдущая версия сохраняется до следующего обновления."
LangString CV_MSG_EXTRA_13 ${LANG_RUSSIAN} "Обновление не установлено: $CvUpdReason. Восстанавливается предыдущая версия."
LangString CV_MSG_EXTRA_14 ${LANG_RUSSIAN} "Обновление до $CvUpdTo не установлено. Codevalanche восстановлен до $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_RUSSIAN} "Обновление до $CvUpdTo не установлено, и $CvUpdFrom пока не восстановлен. Повторная попытка будет при следующем открытии Codevalanche или входе в Windows."

LangString CV_TXT_WORDMARK ${LANG_TURKISH} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_TURKISH} "Kendi bilgisayarınızda kodlama aracıları."
LangString CV_TXT_FACT1 ${LANG_TURKISH} "Bu bilgisayarda çalışır"
LangString CV_TXT_FACT2 ${LANG_TURKISH} "Modelleriniz, anahtarlarınız"
LangString CV_TXT_FACT3 ${LANG_TURKISH} "Codevalanche hesabı gerekmez"
LangString CV_TXT_STATE_READY ${LANG_TURKISH} "Kuruluma hazır"
LangString CV_TXT_STATE_INSTALLING ${LANG_TURKISH} "Kuruluyor"
LangString CV_TXT_STATE_INSTALLED ${LANG_TURKISH} "Kuruldu"
LangString CV_TXT_STATE_REMOVE ${LANG_TURKISH} "Kaldırmaya hazır"
LangString CV_TXT_STATE_REMOVING ${LANG_TURKISH} "Kaldırılıyor"
LangString CV_TXT_DETAIL_READY ${LANG_TURKISH} "Codevalanche aşağıdaki klasöre kurulacak."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_TURKISH} "Dosyalar çıkarılıyor"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_TURKISH} "Her şey hazır. Uygulamayı istediğiniz zaman açın."
LangString CV_TXT_DETAIL_REMOVE ${LANG_TURKISH} "Uygulama kaldırılır; çalışmalarınız kalır."
LangString CV_TXT_DETAIL_REMOVING ${LANG_TURKISH} "Dosyalar kaldırılıyor"
LangString CV_TXT_LOCATION ${LANG_TURKISH} "Kurulum konumu"
LangString CV_TXT_SIZE ${LANG_TURKISH} "Tahmini boyut"
LangString CV_TXT_BROWSE ${LANG_TURKISH} "Değiştir"
LangString CV_TXT_BADDIR ${LANG_TURKISH} "Yerel bir sürücüde tam bir yol seçin."
LangString CV_TXT_LAUNCH ${LANG_TURKISH} "Kurulum tamamlanınca Codevalanche’ı başlat"
LangString CV_TXT_DELETE_DATA ${LANG_TURKISH} "Uygulama verilerini sil"
LangString CV_TXT_BTN_INSTALL ${LANG_TURKISH} "Kur"
LangString CV_TXT_BTN_CANCEL ${LANG_TURKISH} "Kurulumu iptal et"
LangString CV_TXT_BTN_CLOSE ${LANG_TURKISH} "Kapat"
LangString CV_TXT_BTN_UNINSTALL ${LANG_TURKISH} "Kaldır"
LangString CV_MSG_1 ${LANG_TURKISH} "Codevalanche’ın tamamen kapanması bekleniyor."
LangString CV_MSG_2 ${LANG_TURKISH} "Uygulama dosyaları değiştirilmeden önce Codevalanche kapatılıyor."
LangString CV_MSG_3 ${LANG_TURKISH} "Codevalanche kapatılamadı. Uygulama dosyaları değiştirilmedi."
LangString CV_MSG_4 ${LANG_TURKISH} "Codevalanche çalışıyor. Devam etmek için kapatılmalıdır."
LangString CV_MSG_5 ${LANG_TURKISH} "Codevalanche’ın kapanması bekleniyor."
LangString CV_MSG_6 ${LANG_TURKISH} "Codevalanche kapatılamadı."
LangString CV_MSG_7 ${LANG_TURKISH} "Güncellemeden önce Codevalanche çalışma zamanı durduruluyor."
LangString CV_MSG_8 ${LANG_TURKISH} "Önceki yalıtılmış çalışma zamanının durduğu doğrulanamadı. Uygulama dosyaları değiştirilmedi."
LangString CV_MSG_9 ${LANG_TURKISH} "Güncelleme doğrulanana kadar kurulu sürüm ayrı tutuluyor."
LangString CV_MSG_11 ${LANG_TURKISH} "Codevalanche yeni kurulumu doğrulayamadı. Önceki sürüm geri yükleniyor."
LangString CV_MSG_12 ${LANG_TURKISH} "Sessiz güncellemeden sonra Codevalanche yeniden başlatılıyor."
LangString CV_MSG_IDENTITY ${LANG_TURKISH} "Codevalanche kurulu sürümü ve konumunu doğrulayamadı. Kurulum engellenmeye devam ediyor."
LangString CV_MSG_DOWNGRADE ${LANG_TURKISH} "${VERSION} sürümünden daha yeni olan ${PRODUCTNAME} $R5 kurulu. ${VERSION} sürümünü kurmak için önce Windows Ayarları > Uygulamalar bölümünden ${PRODUCTNAME} uygulamasını kaldırın. Hiçbir şey değiştirilmedi."
LangString CV_MSG_EXTRA_1 ${LANG_TURKISH} "Önceki kurulumun meta verileri güvenle onarılamadı. Kurulum başlamadı; yeniden denemeden önce mevcut kurulumu doğrulayın."
LangString CV_MSG_EXTRA_2 ${LANG_TURKISH} "İstenen kurulum klasörü güvenle okunamadı. Hiçbir dosya değiştirilmedi."
LangString CV_MSG_EXTRA_3 ${LANG_TURKISH} "Kurulum yolu çok uzun ($R9 karakter). Windows tam yolu 260 karakterle sınırlar ve Codevalanche için ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} karakter daha gerekir. En fazla ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} karakterlik yol seçin. Hiçbir şey kurulmadı."
LangString CV_MSG_EXTRA_4 ${LANG_TURKISH} "Eski Codevalanche kısayollarının temizlenmesi güvenle atlandı."
LangString CV_MSG_EXTRA_5 ${LANG_TURKISH} "Kurulum klasörü ayrılamadı. Codevalanche kurulumunu kapatıp yeniden deneyin."
LangString CV_MSG_EXTRA_6 ${LANG_TURKISH} "Önceki uygulama işlemi doğrulanamadı. Uygulama dosyaları değiştirilmedi."
LangString CV_MSG_EXTRA_7 ${LANG_TURKISH} "Codevalanche güncellemesi için alan yetersiz: $2 MB gerekli, $1 MB boş. Hiçbir şey değiştirilmedi."
LangString CV_MSG_EXTRA_8 ${LANG_TURKISH} "Başka bir Codevalanche güncellemesi hâlâ çalışıyor. Hiçbir şey değiştirilmedi."
LangString CV_MSG_EXTRA_9 ${LANG_TURKISH} "Kesilen güncellemeden sonra önceki sürümün geri yüklenmesi tamamlanamadı. Başka hiçbir şey değiştirilmedi; güncellemeyi yeniden deneyin."
LangString CV_MSG_EXTRA_10 ${LANG_TURKISH} "Önceki güncellemeden kalan dosyalar kaldırılamadı. Codevalanche’ı kapatıp güncellemeyi yeniden deneyin."
LangString CV_MSG_EXTRA_11 ${LANG_TURKISH} "Güvenli güncelleme için kurulu sürüm ayrı tutulamadı. Hiçbir şey değiştirilmedi."
LangString CV_MSG_EXTRA_12 ${LANG_TURKISH} "Önceki sürüm bir sonraki güncellemeye kadar saklanır."
LangString CV_MSG_EXTRA_13 ${LANG_TURKISH} "Güncelleme kurulmadı: $CvUpdReason. Önceki sürüm geri yükleniyor."
LangString CV_MSG_EXTRA_14 ${LANG_TURKISH} "$CvUpdTo güncellemesi kurulmadı. Codevalanche $CvUpdFrom sürümüne geri yüklendi."
LangString CV_MSG_EXTRA_16 ${LANG_TURKISH} "$CvUpdTo güncellemesi kurulmadı ve $CvUpdFrom henüz geri yüklenemedi. Codevalanche’ı yeniden açtığınızda veya Windows’ta oturum açtığınızda tekrar denenecek."

LangString CV_TXT_WORDMARK ${LANG_VIETNAMESE} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_VIETNAMESE} "Tác nhân lập trình trên máy tính của bạn."
LangString CV_TXT_FACT1 ${LANG_VIETNAMESE} "Chạy trên máy tính này"
LangString CV_TXT_FACT2 ${LANG_VIETNAMESE} "Mô hình của bạn, khóa của bạn"
LangString CV_TXT_FACT3 ${LANG_VIETNAMESE} "Không cần tài khoản Codevalanche"
LangString CV_TXT_STATE_READY ${LANG_VIETNAMESE} "Sẵn sàng cài đặt"
LangString CV_TXT_STATE_INSTALLING ${LANG_VIETNAMESE} "Đang cài đặt"
LangString CV_TXT_STATE_INSTALLED ${LANG_VIETNAMESE} "Đã cài đặt"
LangString CV_TXT_STATE_REMOVE ${LANG_VIETNAMESE} "Sẵn sàng gỡ bỏ"
LangString CV_TXT_STATE_REMOVING ${LANG_VIETNAMESE} "Đang gỡ bỏ"
LangString CV_TXT_DETAIL_READY ${LANG_VIETNAMESE} "Codevalanche sẽ được cài vào thư mục bên dưới."
LangString CV_TXT_DETAIL_INSTALLING ${LANG_VIETNAMESE} "Đang giải nén tệp"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_VIETNAMESE} "Mọi thứ đã sẵn sàng. Hãy mở ứng dụng khi bạn muốn."
LangString CV_TXT_DETAIL_REMOVE ${LANG_VIETNAMESE} "Ứng dụng được gỡ bỏ; công việc của bạn vẫn còn."
LangString CV_TXT_DETAIL_REMOVING ${LANG_VIETNAMESE} "Đang xóa tệp"
LangString CV_TXT_LOCATION ${LANG_VIETNAMESE} "Vị trí cài đặt"
LangString CV_TXT_SIZE ${LANG_VIETNAMESE} "Dung lượng ước tính"
LangString CV_TXT_BROWSE ${LANG_VIETNAMESE} "Đổi"
LangString CV_TXT_BADDIR ${LANG_VIETNAMESE} "Chọn đường dẫn đầy đủ trên ổ đĩa cục bộ."
LangString CV_TXT_LAUNCH ${LANG_VIETNAMESE} "Khởi chạy Codevalanche sau khi cài đặt xong"
LangString CV_TXT_DELETE_DATA ${LANG_VIETNAMESE} "Xóa dữ liệu ứng dụng"
LangString CV_TXT_BTN_INSTALL ${LANG_VIETNAMESE} "Cài đặt"
LangString CV_TXT_BTN_CANCEL ${LANG_VIETNAMESE} "Hủy cài đặt"
LangString CV_TXT_BTN_CLOSE ${LANG_VIETNAMESE} "Đóng"
LangString CV_TXT_BTN_UNINSTALL ${LANG_VIETNAMESE} "Gỡ bỏ"
LangString CV_MSG_1 ${LANG_VIETNAMESE} "Đang đợi Codevalanche đóng hoàn toàn."
LangString CV_MSG_2 ${LANG_VIETNAMESE} "Đang đóng Codevalanche trước khi thay thế các tệp ứng dụng."
LangString CV_MSG_3 ${LANG_VIETNAMESE} "Không thể đóng Codevalanche. Không có tệp ứng dụng nào bị thay thế."
LangString CV_MSG_4 ${LANG_VIETNAMESE} "Codevalanche đang chạy và cần được đóng để tiếp tục."
LangString CV_MSG_5 ${LANG_VIETNAMESE} "Đang đợi Codevalanche đóng."
LangString CV_MSG_6 ${LANG_VIETNAMESE} "Không thể đóng Codevalanche."
LangString CV_MSG_7 ${LANG_VIETNAMESE} "Đang dừng môi trường chạy Codevalanche trước khi cập nhật."
LangString CV_MSG_8 ${LANG_VIETNAMESE} "Không thể xác minh môi trường chạy cách ly trước đó đã dừng. Không có tệp ứng dụng nào bị thay thế."
LangString CV_MSG_9 ${LANG_VIETNAMESE} "Giữ riêng phiên bản đã cài cho đến khi xác minh bản cập nhật."
LangString CV_MSG_11 ${LANG_VIETNAMESE} "Codevalanche không thể xác minh bản cài đặt mới. Đang khôi phục phiên bản trước."
LangString CV_MSG_12 ${LANG_VIETNAMESE} "Đang khởi động lại Codevalanche sau bản cập nhật im lặng."
LangString CV_MSG_IDENTITY ${LANG_VIETNAMESE} "Codevalanche không thể xác minh phiên bản đã cài và vị trí của nó. Việc cài đặt vẫn bị chặn."
LangString CV_MSG_DOWNGRADE ${LANG_VIETNAMESE} "${PRODUCTNAME} $R5 đã được cài và mới hơn ${VERSION}. Để cài ${VERSION}, trước tiên hãy gỡ ${PRODUCTNAME} trong Cài đặt Windows > Ứng dụng. Không có gì bị thay đổi."
LangString CV_MSG_EXTRA_1 ${LANG_VIETNAMESE} "Không thể sửa an toàn siêu dữ liệu cài đặt trước. Việc cài đặt chưa bắt đầu; hãy kiểm tra bản cài hiện có trước khi thử lại."
LangString CV_MSG_EXTRA_2 ${LANG_VIETNAMESE} "Không thể đọc an toàn thư mục cài đặt được yêu cầu. Không có tệp nào bị thay đổi."
LangString CV_MSG_EXTRA_3 ${LANG_VIETNAMESE} "Đường dẫn cài đặt quá dài ($R9 ký tự). Windows giới hạn đường dẫn đầy đủ ở 260 ký tự và Codevalanche cần thêm ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH}. Chọn đường dẫn tối đa ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} ký tự. Chưa cài đặt gì."
LangString CV_MSG_EXTRA_4 ${LANG_VIETNAMESE} "Đã bỏ qua việc dọn lối tắt Codevalanche cũ một cách an toàn."
LangString CV_MSG_EXTRA_5 ${LANG_VIETNAMESE} "Không thể giữ chỗ thư mục cài đặt. Đóng trình cài đặt Codevalanche và thử lại."
LangString CV_MSG_EXTRA_6 ${LANG_VIETNAMESE} "Không thể xác minh tiến trình ứng dụng trước. Không có tệp ứng dụng nào bị thay thế."
LangString CV_MSG_EXTRA_7 ${LANG_VIETNAMESE} "Không đủ dung lượng cập nhật Codevalanche: cần $2 MB, còn trống $1 MB. Không có gì bị thay đổi."
LangString CV_MSG_EXTRA_8 ${LANG_VIETNAMESE} "Một bản cập nhật Codevalanche khác vẫn đang chạy. Không có gì bị thay đổi."
LangString CV_MSG_EXTRA_9 ${LANG_VIETNAMESE} "Không thể hoàn tất khôi phục sau bản cập nhật bị gián đoạn. Không có thay đổi nào khác; hãy thử cập nhật lại."
LangString CV_MSG_EXTRA_10 ${LANG_VIETNAMESE} "Không thể xóa tệp còn lại từ bản cập nhật trước. Đóng Codevalanche và thử cập nhật lại."
LangString CV_MSG_EXTRA_11 ${LANG_VIETNAMESE} "Không thể giữ riêng bản đã cài để cập nhật an toàn. Không có gì bị thay đổi."
LangString CV_MSG_EXTRA_12 ${LANG_VIETNAMESE} "Phiên bản trước được giữ lại đến lần cập nhật tiếp theo."
LangString CV_MSG_EXTRA_13 ${LANG_VIETNAMESE} "Bản cập nhật chưa được cài: $CvUpdReason. Đang khôi phục phiên bản trước."
LangString CV_MSG_EXTRA_14 ${LANG_VIETNAMESE} "Bản cập nhật lên $CvUpdTo chưa được cài. Codevalanche đã được khôi phục về $CvUpdFrom."
LangString CV_MSG_EXTRA_16 ${LANG_VIETNAMESE} "Bản cập nhật lên $CvUpdTo chưa được cài và chưa thể khôi phục $CvUpdFrom. Sẽ thử lại khi bạn mở Codevalanche hoặc đăng nhập Windows lần sau."

LangString CV_TXT_WORDMARK ${LANG_SIMPCHINESE} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_SIMPCHINESE} "在自己的电脑上运行编程代理。"
LangString CV_TXT_FACT1 ${LANG_SIMPCHINESE} "在此电脑上运行"
LangString CV_TXT_FACT2 ${LANG_SIMPCHINESE} "你的模型，你的密钥"
LangString CV_TXT_FACT3 ${LANG_SIMPCHINESE} "无需 Codevalanche 账户"
LangString CV_TXT_STATE_READY ${LANG_SIMPCHINESE} "准备安装"
LangString CV_TXT_STATE_INSTALLING ${LANG_SIMPCHINESE} "正在安装"
LangString CV_TXT_STATE_INSTALLED ${LANG_SIMPCHINESE} "已安装"
LangString CV_TXT_STATE_REMOVE ${LANG_SIMPCHINESE} "准备卸载"
LangString CV_TXT_STATE_REMOVING ${LANG_SIMPCHINESE} "正在卸载"
LangString CV_TXT_DETAIL_READY ${LANG_SIMPCHINESE} "Codevalanche 将安装到以下文件夹。"
LangString CV_TXT_DETAIL_INSTALLING ${LANG_SIMPCHINESE} "正在解压文件"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_SIMPCHINESE} "一切就绪。随时打开应用即可。"
LangString CV_TXT_DETAIL_REMOVE ${LANG_SIMPCHINESE} "应用将被卸载，你的创作会保留。"
LangString CV_TXT_DETAIL_REMOVING ${LANG_SIMPCHINESE} "正在删除文件"
LangString CV_TXT_LOCATION ${LANG_SIMPCHINESE} "安装位置"
LangString CV_TXT_SIZE ${LANG_SIMPCHINESE} "预计大小"
LangString CV_TXT_BROWSE ${LANG_SIMPCHINESE} "更改"
LangString CV_TXT_BADDIR ${LANG_SIMPCHINESE} "请选择本地驱动器上的完整路径。"
LangString CV_TXT_LAUNCH ${LANG_SIMPCHINESE} "安装完成后启动 Codevalanche"
LangString CV_TXT_DELETE_DATA ${LANG_SIMPCHINESE} "删除应用数据"
LangString CV_TXT_BTN_INSTALL ${LANG_SIMPCHINESE} "安装"
LangString CV_TXT_BTN_CANCEL ${LANG_SIMPCHINESE} "取消安装"
LangString CV_TXT_BTN_CLOSE ${LANG_SIMPCHINESE} "关闭"
LangString CV_TXT_BTN_UNINSTALL ${LANG_SIMPCHINESE} "卸载"
LangString CV_MSG_1 ${LANG_SIMPCHINESE} "正在等待 Codevalanche 完全关闭。"
LangString CV_MSG_2 ${LANG_SIMPCHINESE} "正在关闭 Codevalanche，然后替换应用文件。"
LangString CV_MSG_3 ${LANG_SIMPCHINESE} "无法关闭 Codevalanche。未替换任何应用文件。"
LangString CV_MSG_4 ${LANG_SIMPCHINESE} "Codevalanche 正在运行，必须先关闭才能继续。"
LangString CV_MSG_5 ${LANG_SIMPCHINESE} "正在等待 Codevalanche 关闭。"
LangString CV_MSG_6 ${LANG_SIMPCHINESE} "无法关闭 Codevalanche。"
LangString CV_MSG_7 ${LANG_SIMPCHINESE} "正在停止 Codevalanche 运行时，然后进行更新。"
LangString CV_MSG_8 ${LANG_SIMPCHINESE} "无法确认先前的隔离运行时已停止。未替换任何应用文件。"
LangString CV_MSG_9 ${LANG_SIMPCHINESE} "在更新验证完成前，将单独保留已安装的版本。"
LangString CV_MSG_11 ${LANG_SIMPCHINESE} "Codevalanche 无法验证新的安装。正在恢复先前的版本。"
LangString CV_MSG_12 ${LANG_SIMPCHINESE} "静默更新后正在重启 Codevalanche。"
LangString CV_MSG_IDENTITY ${LANG_SIMPCHINESE} "Codevalanche 无法验证已安装的版本及其位置。安装仍被阻止。"
LangString CV_MSG_DOWNGRADE ${LANG_SIMPCHINESE} "已安装 ${PRODUCTNAME} $R5，比 ${VERSION} 更新。要安装 ${VERSION}，请先从 Windows 设置 > 应用中卸载 ${PRODUCTNAME}。未作任何更改。"
LangString CV_MSG_EXTRA_1 ${LANG_SIMPCHINESE} "无法安全修复先前安装的元数据。安装未开始，请先验证现有安装再重试。"
LangString CV_MSG_EXTRA_2 ${LANG_SIMPCHINESE} "无法安全读取所请求的安装文件夹。未更改任何文件。"
LangString CV_MSG_EXTRA_3 ${LANG_SIMPCHINESE} "安装路径过长（$R9 个字符）。Windows 的完整路径上限为260个字符，Codevalanche 还需要 ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} 个字符。请选择不超过 ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} 个字符的路径。未安装任何内容。"
LangString CV_MSG_EXTRA_4 ${LANG_SIMPCHINESE} "已安全跳过清理旧版 Codevalanche 快捷方式。"
LangString CV_MSG_EXTRA_5 ${LANG_SIMPCHINESE} "无法预留安装文件夹。请关闭 Codevalanche 安装程序后重试。"
LangString CV_MSG_EXTRA_6 ${LANG_SIMPCHINESE} "无法验证先前的应用进程。未替换任何应用文件。"
LangString CV_MSG_EXTRA_7 ${LANG_SIMPCHINESE} "没有足够空间更新 Codevalanche：需要 $2 MB，可用 $1 MB。未作任何更改。"
LangString CV_MSG_EXTRA_8 ${LANG_SIMPCHINESE} "另一个 Codevalanche 更新仍在运行。未作任何更改。"
LangString CV_MSG_EXTRA_9 ${LANG_SIMPCHINESE} "更新中断后无法完成恢复先前版本。未作其他更改，请重试更新。"
LangString CV_MSG_EXTRA_10 ${LANG_SIMPCHINESE} "无法删除上次更新留下的文件。请关闭 Codevalanche 后重试更新。"
LangString CV_MSG_EXTRA_11 ${LANG_SIMPCHINESE} "无法单独保留已安装的版本以安全更新。未作任何更改。"
LangString CV_MSG_EXTRA_12 ${LANG_SIMPCHINESE} "先前版本将保留到下次更新。"
LangString CV_MSG_EXTRA_13 ${LANG_SIMPCHINESE} "更新未安装：$CvUpdReason。正在恢复先前版本。"
LangString CV_MSG_EXTRA_14 ${LANG_SIMPCHINESE} "未安装到 $CvUpdTo 的更新。Codevalanche 已恢复到 $CvUpdFrom。"
LangString CV_MSG_EXTRA_16 ${LANG_SIMPCHINESE} "未安装到 $CvUpdTo 的更新，且尚未恢复 $CvUpdFrom。下次打开 Codevalanche 或登录 Windows 时会重试。"

LangString CV_TXT_WORDMARK ${LANG_TRADCHINESE} "Codevalanche"
LangString CV_TXT_TAGLINE ${LANG_TRADCHINESE} "在自己的電腦上執行程式設計代理。"
LangString CV_TXT_FACT1 ${LANG_TRADCHINESE} "在此電腦上執行"
LangString CV_TXT_FACT2 ${LANG_TRADCHINESE} "你的模型，你的金鑰"
LangString CV_TXT_FACT3 ${LANG_TRADCHINESE} "不需要 Codevalanche 帳戶"
LangString CV_TXT_STATE_READY ${LANG_TRADCHINESE} "準備安裝"
LangString CV_TXT_STATE_INSTALLING ${LANG_TRADCHINESE} "正在安裝"
LangString CV_TXT_STATE_INSTALLED ${LANG_TRADCHINESE} "已安裝"
LangString CV_TXT_STATE_REMOVE ${LANG_TRADCHINESE} "準備解除安裝"
LangString CV_TXT_STATE_REMOVING ${LANG_TRADCHINESE} "正在解除安裝"
LangString CV_TXT_DETAIL_READY ${LANG_TRADCHINESE} "Codevalanche 將安裝至以下資料夾。"
LangString CV_TXT_DETAIL_INSTALLING ${LANG_TRADCHINESE} "正在解壓縮檔案"
LangString CV_TXT_DETAIL_INSTALLED ${LANG_TRADCHINESE} "一切就緒。隨時開啟應用程式即可。"
LangString CV_TXT_DETAIL_REMOVE ${LANG_TRADCHINESE} "應用程式將被移除，你的創作會保留。"
LangString CV_TXT_DETAIL_REMOVING ${LANG_TRADCHINESE} "正在移除檔案"
LangString CV_TXT_LOCATION ${LANG_TRADCHINESE} "安裝位置"
LangString CV_TXT_SIZE ${LANG_TRADCHINESE} "預估大小"
LangString CV_TXT_BROWSE ${LANG_TRADCHINESE} "變更"
LangString CV_TXT_BADDIR ${LANG_TRADCHINESE} "請選擇本機磁碟上的完整路徑。"
LangString CV_TXT_LAUNCH ${LANG_TRADCHINESE} "安裝完成後啟動 Codevalanche"
LangString CV_TXT_DELETE_DATA ${LANG_TRADCHINESE} "刪除應用程式資料"
LangString CV_TXT_BTN_INSTALL ${LANG_TRADCHINESE} "安裝"
LangString CV_TXT_BTN_CANCEL ${LANG_TRADCHINESE} "取消安裝"
LangString CV_TXT_BTN_CLOSE ${LANG_TRADCHINESE} "關閉"
LangString CV_TXT_BTN_UNINSTALL ${LANG_TRADCHINESE} "移除"
LangString CV_MSG_1 ${LANG_TRADCHINESE} "正在等候 Codevalanche 完全關閉。"
LangString CV_MSG_2 ${LANG_TRADCHINESE} "正在關閉 Codevalanche，再取代應用程式檔案。"
LangString CV_MSG_3 ${LANG_TRADCHINESE} "無法關閉 Codevalanche。未取代任何應用程式檔案。"
LangString CV_MSG_4 ${LANG_TRADCHINESE} "Codevalanche 正在執行，必須先關閉才能繼續。"
LangString CV_MSG_5 ${LANG_TRADCHINESE} "正在等候 Codevalanche 關閉。"
LangString CV_MSG_6 ${LANG_TRADCHINESE} "無法關閉 Codevalanche。"
LangString CV_MSG_7 ${LANG_TRADCHINESE} "正在停止 Codevalanche 執行階段，再進行更新。"
LangString CV_MSG_8 ${LANG_TRADCHINESE} "無法確認先前的隔離執行階段已停止。未取代任何應用程式檔案。"
LangString CV_MSG_9 ${LANG_TRADCHINESE} "更新驗證完成前，會另外保留已安裝的版本。"
LangString CV_MSG_11 ${LANG_TRADCHINESE} "Codevalanche 無法驗證新的安裝。正在還原先前的版本。"
LangString CV_MSG_12 ${LANG_TRADCHINESE} "無訊息更新後正在重新啟動 Codevalanche。"
LangString CV_MSG_IDENTITY ${LANG_TRADCHINESE} "Codevalanche 無法驗證已安裝的版本及其位置。安裝仍被封鎖。"
LangString CV_MSG_DOWNGRADE ${LANG_TRADCHINESE} "已安裝 ${PRODUCTNAME} $R5，比 ${VERSION} 更新。若要安裝 ${VERSION}，請先從 Windows 設定 > 應用程式解除安裝 ${PRODUCTNAME}。未作任何變更。"
LangString CV_MSG_EXTRA_1 ${LANG_TRADCHINESE} "無法安全修復先前安裝的中繼資料。安裝未開始，請先驗證現有安裝再重試。"
LangString CV_MSG_EXTRA_2 ${LANG_TRADCHINESE} "無法安全讀取要求的安裝資料夾。未變更任何檔案。"
LangString CV_MSG_EXTRA_3 ${LANG_TRADCHINESE} "安裝路徑過長（$R9 個字元）。Windows 的完整路徑上限為260個字元，Codevalanche 還需要 ${CODEVALANCHE_DESKTOP_PAYLOAD_DEEPEST_RELATIVE_LENGTH} 個字元。請選擇不超過 ${CODEVALANCHE_DESKTOP_PAYLOAD_MAX_INSTALL_ROOT_LENGTH} 個字元的路徑。未安裝任何內容。"
LangString CV_MSG_EXTRA_4 ${LANG_TRADCHINESE} "已安全略過清理舊版 Codevalanche 捷徑。"
LangString CV_MSG_EXTRA_5 ${LANG_TRADCHINESE} "無法保留安裝資料夾。請關閉 Codevalanche 安裝程式後重試。"
LangString CV_MSG_EXTRA_6 ${LANG_TRADCHINESE} "無法驗證先前的應用程式處理程序。未取代任何應用程式檔案。"
LangString CV_MSG_EXTRA_7 ${LANG_TRADCHINESE} "沒有足夠空間更新 Codevalanche：需要 $2 MB，可用 $1 MB。未作任何變更。"
LangString CV_MSG_EXTRA_8 ${LANG_TRADCHINESE} "另一個 Codevalanche 更新仍在執行。未作任何變更。"
LangString CV_MSG_EXTRA_9 ${LANG_TRADCHINESE} "更新中斷後無法完成還原先前版本。未作其他變更，請重試更新。"
LangString CV_MSG_EXTRA_10 ${LANG_TRADCHINESE} "無法移除上次更新留下的檔案。請關閉 Codevalanche 後重試更新。"
LangString CV_MSG_EXTRA_11 ${LANG_TRADCHINESE} "無法另行保留已安裝的版本以安全更新。未作任何變更。"
LangString CV_MSG_EXTRA_12 ${LANG_TRADCHINESE} "先前版本將保留到下次更新。"
LangString CV_MSG_EXTRA_13 ${LANG_TRADCHINESE} "更新未安裝：$CvUpdReason。正在還原先前版本。"
LangString CV_MSG_EXTRA_14 ${LANG_TRADCHINESE} "未安裝至 $CvUpdTo 的更新。Codevalanche 已還原至 $CvUpdFrom。"
LangString CV_MSG_EXTRA_16 ${LANG_TRADCHINESE} "未安裝至 $CvUpdTo 的更新，且尚未還原 $CvUpdFrom。下次開啟 Codevalanche 或登入 Windows 時會重試。"

{{#each language_files}}
  !include "{{this}}"
{{/each}}

Function .onInit
  ; --- Codevalanche P9 -----------------------------------------------------
  ; MUI's finish page checked both of its boxes by default (SHOWREADME had no
  ; _NOTCHECKED, RUN had no _NOTCHECKED). The options page inherits that, so a
  ; user who clicks straight through gets exactly what they got before.
  StrCpy $CvDesktopShortcut ${BST_CHECKED}
  StrCpy $CvLaunchAtFinish ${BST_CHECKED}
  ; -------------------------------------------------------------------------
  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/NS" $NoShortcutMode
  ${IfNot} ${Errors}
    StrCpy $NoShortcutMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  !if "${DISPLAYLANGUAGESELECTOR}" == "true"
    !insertmacro MUI_LANGDLL_DISPLAY
  !endif

  !insertmacro SetContext

  ; --- Codevalanche P20 ----------------------------------------------------
  ; /ROLLBACK: the recovery executor of an interrupted update (the app's boot
  ; check, the sign-in RunOnce, or a person). Restores and quits; never installs.
  !ifmacrodef CODEVALANCHE_DESKTOP_ROLLBACK_MODE
    !insertmacro CODEVALANCHE_DESKTOP_ROLLBACK_MODE
  !endif
  ; -------------------------------------------------------------------------

  ; --- Codevalanche P4 -----------------------------------------------------
  ; electron-builder ran the installation-metadata repair in `preInit`, BEFORE
  ; the install directory was selected, so an orphaned default payload could be
  ; re-registered and the standard old-to-new upgrade could proceed. Tauri has
  ; no hook at this point, which is the whole reason this template exists.
  ;
  ; The work is delegated to a macro defined in the installer_hooks file:
  ; `${__FILEDIR__}` inside THIS file resolves to tauri's build output directory
  ; (the template is rendered there), while inside the hooks file - which tauri
  ; includes by absolute path - it resolves to the real source tree.
  ;
  ; NSIS has already applied any `/D=` argument to $INSTDIR by the time .onInit
  ; runs, so the requested path needs no parsing: it either is the placeholder
  ; (no /D given) or it is exactly what the caller asked for.
  !ifmacrodef CODEVALANCHE_DESKTOP_REGISTRY_REPAIR
    !insertmacro CODEVALANCHE_DESKTOP_REGISTRY_REPAIR
  !endif
  ; -------------------------------------------------------------------------

  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
    ; Set default install location
    !if "${INSTALLMODE}" == "perMachine"
      ${If} ${RunningX64}
        !if "${ARCH}" == "x64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else if "${ARCH}" == "arm64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else
          StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
        !endif
      ${Else}
        StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
      ${EndIf}
    !else if "${INSTALLMODE}" == "currentUser"
      ; --- Codevalanche P2 ---------------------------------------------------
      ; Tauri's default is $LOCALAPPDATA\<ProductName>. The shipped product lives
      ; at $LOCALAPPDATA\Programs\Codevalanche: electron-builder's APP_FILENAME
      ; was redefined to "Codevalanche" so Next standalone route filenames stay
      ; under the conservative Windows 240-character package boundary.
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Codevalanche"
      ; -----------------------------------------------------------------------
    !endif

    Call RestorePreviousInstallLocation
  ${EndIf}


  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_INIT
  !endif

  ; Abort downgrades if they are disabled, in the modes that skip the reinstall page choice:
  ; silent, passive and update
  !if "${ALLOWDOWNGRADES}" == "false"
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    ; Compare with the same installation the reinstall page would: a WiX one first
    Call FindWixInstall
    ${If} $R6 != ""
      ReadRegStr $R0 HKLM "$R6" "DisplayVersion"
    ${Else}
      ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${EndIf}
    nsis_tauri_utils::SemverCompare "${VERSION}" $R0
    Pop $R0
    ; If downgrading
    ${If} $R0 = -1
      ${If} ${Silent}
        System::Call 'kernel32::AttachConsole(i -1)i.r0'
        ${If} $0 <> 0
          System::Call 'kernel32::GetStdHandle(i -11)i.r0'
          System::call 'kernel32::SetConsoleTextAttribute(i r0, i 0x0004)' ; set red color
          FileWrite $0 "$(silentDowngrades)"
        ${EndIf}
      ${Else}
        MessageBox MB_ICONSTOP "$(silentDowngrades)"
      ${EndIf}
      Abort
    ${EndIf}
  ${EndIf}
  !endif
FunctionEnd

Section WebView2
  ; Check if Webview2 is already installed and skip this section
  ${If} ${RunningX64}
    ReadRegStr $4 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${Else}
    ReadRegStr $4 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}
  ${If} $4 == ""
    ReadRegStr $4 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}

  ${If} $4 == ""
    ; Webview2 installation
    ;
    ; Skip if updating
    ${If} $UpdateMode <> 1
      ; --- Codevalanche P23 ----------------------------------------------------
      ; CV-018: never a fixed $TEMP name, never an unchecked ExecWait. The
      ; bootstrapper goes to a fresh exclusively created file in $PLUGINSDIR, is
      ; locked against change, must carry Microsoft Corporation's valid
      ; Authenticode signature, and runs (quoted) under that lock.
      ; desktop/src-tauri/installer-webview2-bootstrapper.nsh holds the macros.
      !ifmacrodef codevalancheDesktopWebView2LockAndVerify
      !if "${INSTALLWEBVIEW2MODE}" == "downloadBootstrapper"
        !insertmacro codevalancheDesktopWebView2TempFile $6
        ${If} $6 == ""
          Abort "$(webview2AbortError)"
        ${EndIf}
        DetailPrint "$(webview2Downloading)"
        NSISdl::download "https://go.microsoft.com/fwlink/p/?LinkId=2124703" "$6"
        Pop $0
        ${If} $0 == "success"
          DetailPrint "$(webview2DownloadSuccess)"
        ${Else}
          Delete "$6"
          DetailPrint "$(webview2DownloadError)"
          Abort "$(webview2AbortError)"
        ${EndIf}
        Goto cv_install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "embedBootstrapper"
        !insertmacro codevalancheDesktopWebView2TempFile $6
        ${If} $6 == ""
          Abort "$(webview2AbortError)"
        ${EndIf}
        File "/oname=$6" "${WEBVIEW2BOOTSTRAPPERPATH}"
        DetailPrint "$(installingWebview2)"
        Goto cv_install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "offlineInstaller"
        !insertmacro codevalancheDesktopWebView2TempFile $6
        ${If} $6 == ""
          Abort "$(webview2AbortError)"
        ${EndIf}
        File "/oname=$6" "${WEBVIEW2INSTALLERPATH}"
        DetailPrint "$(installingWebview2)"
        Goto cv_install_webview2
      !endif

      Goto cv_webview2_done

      cv_install_webview2:
        DetailPrint "$(installingWebview2)"
        ; $6 holds the path to the webview2 installer
        !insertmacro codevalancheDesktopWebView2LockAndVerify $6 $1
        ${If} $1 != "0"
          !insertmacro codevalancheDesktopWebView2Release "$6"
          DetailPrint "$(webview2InstallError)"
          Abort "$(webview2AbortError)"
        ${EndIf}
        ExecWait `"$6" ${WEBVIEW2INSTALLERARGS} /install` $1
        !insertmacro codevalancheDesktopWebView2Release "$6"
        ${If} $1 = 0
          DetailPrint "$(webview2InstallSuccess)"
        ${Else}
          DetailPrint "$(webview2InstallError)"
          Abort "$(webview2AbortError)"
        ${EndIf}
      cv_webview2_done:
      !else
      !if "${INSTALLWEBVIEW2MODE}" == "downloadBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        DetailPrint "$(webview2Downloading)"
        NSISdl::download "https://go.microsoft.com/fwlink/p/?LinkId=2124703" "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Pop $0
        ${If} $0 == "success"
          DetailPrint "$(webview2DownloadSuccess)"
        ${Else}
          DetailPrint "$(webview2DownloadError)"
          Abort "$(webview2AbortError)"
        ${EndIf}
        StrCpy $6 "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Goto install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "embedBootstrapper"
        Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebview2Setup.exe" "${WEBVIEW2BOOTSTRAPPERPATH}"
        DetailPrint "$(installingWebview2)"
        StrCpy $6 "$TEMP\MicrosoftEdgeWebview2Setup.exe"
        Goto install_webview2
      !endif

      !if "${INSTALLWEBVIEW2MODE}" == "offlineInstaller"
        Delete "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
        File "/oname=$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe" "${WEBVIEW2INSTALLERPATH}"
        DetailPrint "$(installingWebview2)"
        StrCpy $6 "$TEMP\MicrosoftEdgeWebView2RuntimeInstaller.exe"
        Goto install_webview2
      !endif

      Goto webview2_done

      install_webview2:
        DetailPrint "$(installingWebview2)"
        ; $6 holds the path to the webview2 installer
        ExecWait "$6 ${WEBVIEW2INSTALLERARGS} /install" $1
        ${If} $1 = 0
          DetailPrint "$(webview2InstallSuccess)"
        ${Else}
          DetailPrint "$(webview2InstallError)"
          Abort "$(webview2AbortError)"
        ${EndIf}
      webview2_done:
      !endif
      ; -----------------------------------------------------------------------
    ${EndIf}
  ${Else}
    !if "${MINIMUMWEBVIEW2VERSION}" != ""
      ${VersionCompare} "${MINIMUMWEBVIEW2VERSION}" "$4" $R0
      ${If} $R0 = 1
        update_webview:
          DetailPrint "$(installingWebview2)"
          ${If} ${RunningX64}
            ReadRegStr $R1 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate" "path"
          ${Else}
            ReadRegStr $R1 HKLM "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $R1 == ""
            ReadRegStr $R1 HKCU "SOFTWARE\Microsoft\EdgeUpdate" "path"
          ${EndIf}
          ${If} $R1 != ""
            ; Chromium updater docs: https://source.chromium.org/chromium/chromium/src/+/main:docs/updater/user_manual.md
            ; Modified from "HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft EdgeWebView\ModifyPath"
            ExecWait `"$R1" /install appguid=${WEBVIEW2APPGUID}&needsadmin=true` $1
            ${If} $1 = 0
              DetailPrint "$(webview2InstallSuccess)"
            ${Else}
              MessageBox MB_ICONEXCLAMATION|MB_ABORTRETRYIGNORE "$(webview2InstallError)" IDIGNORE ignore IDRETRY update_webview
              Quit
              ignore:
            ${EndIf}
          ${EndIf}
      ${EndIf}
    !endif
  ${EndIf}
SectionEnd

; --- Codevalanche P19 ------------------------------------------------------
; installer-rollback.nsh: the journal-driven rollback, .onInstFailed (exit 3
; rolled back / 4 incomplete) and the /ROLLBACK recovery executor. Inserted
; here because they read defines the template makes after the hooks include.
!ifmacrodef CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS
  !insertmacro CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS
!endif
; ---------------------------------------------------------------------------

Section Install
  SetOutPath $INSTDIR

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  ; --- Codevalanche P21 ----------------------------------------------------
  ; Upstream's CheckIfAppIsRunning force-closes the installed app and can
  ; Abort after the update armed. The hooks stopped the exact installed
  ; process (path + creation identity) already.
  !ifmacrondef NSIS_HOOK_PREINSTALL
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !endif
  ; -------------------------------------------------------------------------

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"
  ; --- Codevalanche P21 (rehearsal builds only) ----------------------------
  !ifmacrodef CODEVALANCHE_DESKTOP_AFTER_MAIN_BINARY
    !insertmacro CODEVALANCHE_DESKTOP_AFTER_MAIN_BINARY
  !endif
  ; -------------------------------------------------------------------------

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  ; Copy external binaries
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}

  ; Create file associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
       !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{association-description association.description ext}}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0" "Open with ${PRODUCTNAME}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
    {{/each}}
  {{/each}}

  ; Register deep links
  {{#each deep_link_protocols as |protocol| ~}}
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  {{/each}}

  ; Create uninstaller
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; Save $INSTDIR in registry for future installations
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR

  !if "${INSTALLMODE}" == "both"
    ; Save install mode to be selected by default for the next installation such as updating
    ; or when uninstalling
    WriteRegStr SHCTX "${UNINSTKEY}" $MultiUser.InstallMode 1
  !endif

  ; Remove old main binary if it doesn't match new main binary name
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
    Delete "$INSTDIR\$OldMainBinaryName"
  ${EndIf}

  ; Save current MAINBINARYNAME for future updates
  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"

  ; Registry information for add/remove programs
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  ; --- Codevalanche P17 ---------------------------------------------------
  Push $R7
  Push $R8
  Push $R9
  !insertmacro SetContext
  ClearErrors
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  IfErrors codevalanche_registry_failed
  ClearErrors
  ReadRegStr $R8 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ReadRegStr $R9 SHCTX "${UNINSTKEY}" "InstallLocation"
  ReadRegStr $R7 SHCTX "${UNINSTKEY}" "UninstallString"
  IfErrors codevalanche_registry_failed
  StrCmp $R8 "${VERSION}" 0 codevalanche_registry_failed
  StrCmp $R9 "$\"$INSTDIR$\"" 0 codevalanche_registry_failed
  StrCmp $R7 "$\"$INSTDIR\uninstall.exe$\"" 0 codevalanche_registry_failed
  !ifmacrodef codevalancheDesktopTrace
    !insertmacro codevalancheDesktopTrace "registry:verified"
  !endif
  !ifmacrodef codevalancheDesktopFaultRegistry
    !insertmacro codevalancheDesktopFaultRegistry
  !endif
  Goto codevalanche_registry_done
  codevalanche_registry_failed:
  !ifmacrodef codevalancheDesktopTrace
    !insertmacro codevalancheDesktopTrace "registry:failed"
  !endif
  ; After the update arm point this rolls back to the installed version and
  ; never returns (installer-rollback.nsh); exit 3, or 4 if incomplete.
  !ifmacrodef codevalancheDesktopAbortArmed
    !insertmacro codevalancheDesktopAbortArmed "registry"
  !endif
  MessageBox MB_OK|MB_ICONSTOP "$(CV_MSG_IDENTITY)" /SD IDOK
  SetErrorLevel 2
  Abort
  codevalanche_registry_done:
  Pop $R9
  Pop $R8
  Pop $R7
  ; -------------------------------------------------------------------------
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $0 $1 $2
  IntOp $0 $0 + ${ESTIMATEDSIZE}
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$0"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  ; Create start menu shortcut
  !insertmacro MUI_STARTMENU_WRITE_BEGIN Application
    Call CreateOrUpdateStartMenuShortcut
  !insertmacro MUI_STARTMENU_WRITE_END

  ; --- Codevalanche P10 ----------------------------------------------------
  ; Silent and passive installs are UNCHANGED: they always get the shortcut,
  ; which is what the owner's install task and the update path rely on. The GUI
  ; used to create it from the finish page's checkbox after the section had
  ; already run; it is now decided on the options page, before, so the shortcut
  ; exists by the time the finish page appears.
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    Call CreateOrUpdateDesktopShortcut
  ${ElseIf} $CvDesktopShortcut = ${BST_CHECKED}
    Call CreateOrUpdateDesktopShortcut
  ${EndIf}
  ; -------------------------------------------------------------------------

  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  ; Auto close this page for passive mode
  ${If} $PassiveMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

Function .onInstSuccess
  ; Check for `/R` flag only in silent and passive installers because
  ; GUI installer has a toggle for the user to (re)start the app
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetOptions} $CMDLINE "/R" $R0
    ${IfNot} ${Errors}
      ${GetOptions} $CMDLINE "/ARGS" $R0
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$R0"
    ${EndIf}
  ${EndIf}
  ; --- Codevalanche P19 ----------------------------------------------------
  ; The update is committed and the app is already relaunched: remove the
  ; previous version kept aside (bounded; the next update finishes a remainder).
  !ifmacrodef CODEVALANCHE_DESKTOP_ON_INSTALL_SUCCESS
    !insertmacro CODEVALANCHE_DESKTOP_ON_INSTALL_SUCCESS
  !endif
  ; -------------------------------------------------------------------------
FunctionEnd

Function un.onInit
  !insertmacro SetContext

  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_UNINIT
  !endif

  !insertmacro MUI_UNGETLANGUAGE

  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}
FunctionEnd

Section Uninstall

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; Delete the app directory and its content from disk
  ; Copy main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}

  ; Delete app associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"
    {{/each}}
  {{/each}}

  ; Delete deep links
  {{#each deep_link_protocols as |protocol| ~}}
    ReadRegStr $R7 SHCTX "Software\Classes\\{{protocol}}\shell\open\command" ""
    ${If} $R7 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\\{{protocol}}"
    ${EndIf}
  {{/each}}


  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
  RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove start menu shortcut
    !insertmacro MUI_STARTMENU_GETFOLDER Application $AppStartMenuFolder
    !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      RMDir "$SMPROGRAMS\$AppStartMenuFolder"
    ${EndIf}
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Remove desktop shortcuts
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; Remove registry information for add/remove programs
  !if "${INSTALLMODE}" == "both"
    DeleteRegKey SHCTX "${UNINSTKEY}"
  !else if "${INSTALLMODE}" == "perMachine"
    DeleteRegKey HKLM "${UNINSTKEY}"
  !else
    DeleteRegKey HKCU "${UNINSTKEY}"
  !endif

  ; Removes the Autostart entry for ${PRODUCTNAME} from the HKCU Run key if it exists.
  ; This ensures the program does not launch automatically after uninstallation if it exists.
  ; If it doesn't exist, it does nothing.
  ; We do this when not updating (to preserve the registry value on updates)
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ${EndIf}

  ; Delete app data if the checkbox is selected
  ; and if not updating
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; Clear the install location $INSTDIR from registry
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"

    ; Clear the install language from registry
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    RmDir /r "$APPDATA\${BUNDLEID}"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  ; Auto close if passive mode or updating
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

; --- Codevalanche P3 -------------------------------------------------------
; Three sources, in descending order of directness. Tauri's own key is tried
; first so a Tauri-installed machine behaves exactly as upstream intends. The
; shipped Electron product never wrote that key, and the uninstall entry it DID
; write has an EMPTY InstallLocation (measured 2026-08-30) - so the only
; reliable evidence of where the existing product lives is the quoted
; uninstaller path. `GetParent` of that path is the install directory.
;
; Every candidate goes through CodevalancheInstallDirUsable first. The install
; rehearsals and the installed-acceptance harness run THIS installer with
; `/D=<a directory under %TEMP%>`, and the installer records that directory in
; the product key exactly like a real install does. The next default install -
; the owner's, or a silent one - then followed the pointer into %TEMP%
; (measured 2026-09-02: a silent install of a published build landed in
; Tempcv-ub-*state-*s1i while ProgramsCreator Desktop stayed on the old
; build). A recorded location under the temp directory, or one that no longer
; exists, is not where the product lives.
Function RestorePreviousInstallLocation
  ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""
  Push $4
  Call CodevalancheInstallDirUsable
  Pop $5
  ${If} $5 == 1
    StrCpy $INSTDIR $4
    Return
  ${EndIf}

  ReadRegStr $4 SHCTX "${UNINSTKEY}" "InstallLocation"
  ${If} $4 != ""
    ; electron-builder quotes this value when it writes one at all.
    Push $4
    Call CodevalancheTrimQuotes
    Pop $4
    Push $4
    Call CodevalancheInstallDirUsable
    Pop $5
    ${If} $5 == 1
      StrCpy $INSTDIR $4
      Return
    ${EndIf}
  ${EndIf}

  ReadRegStr $4 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $4 != ""
    Push $4
    Call CodevalancheTrimQuotes
    Pop $4
    ${GetParent} $4 $5
    Push $5
    Call CodevalancheInstallDirUsable
    Pop $4
    ${If} $4 == 1
      StrCpy $INSTDIR $5
    ${EndIf}
  ${EndIf}
FunctionEnd

; Pushes 1 when the candidate directory may become $INSTDIR: non-empty, not
; under $TEMP (where every rehearsal install lives), and still present on disk.
; Pushes 0 otherwise. NSIS string comparison is case-insensitive, as its paths
; are.
Function CodevalancheInstallDirUsable
  Exch $0
  Push $1
  Push $2
  StrCpy $2 0
  ${If} $0 != ""
    StrLen $1 "$TEMP\"
    StrCpy $1 $0 $1
    ${If} $1 != "$TEMP\"
      IfFileExists "$0\*.*" 0 +2
        StrCpy $2 1
    ${EndIf}
  ${EndIf}
  StrCpy $0 $2
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

; Strips one leading and one trailing double quote, and nothing else. A value
; that is not quoted comes back unchanged.
Function CodevalancheTrimQuotes
  Exch $0
  Push $1
  Push $2
  StrCpy $1 $0 1
  ${If} $1 == "$\""
    StrCpy $0 $0 "" 1
  ${EndIf}
  StrCpy $1 $0 1 -1
  ${If} $1 == "$\""
    StrLen $2 $0
    IntOp $2 $2 - 1
    StrCpy $0 $0 $2
  ${EndIf}
  Pop $2
  Pop $1
  Exch $0
FunctionEnd
; ---------------------------------------------------------------------------

Function Skip
  Abort
FunctionEnd

Function SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd
Function un.SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd

Function CreateOrUpdateStartMenuShortcut
  ; We used to use product name as MAINBINARYNAME
  ; migrate old shortcuts to target the new MAINBINARYNAME
  StrCpy $R0 0

  !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $R0 1
  ${EndIf}

  !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $R0 1
  ${EndIf}

  ${If} $R0 = 1
    Return
  ${EndIf}

  ; Skip creating shortcut if in update mode or no shortcut mode
  ; but always create if migrating from wix
  ${If} $WixMode = 0
    ${If} $UpdateMode = 1
    ${OrIf} $NoShortcutMode = 1
      Return
    ${EndIf}
  ${EndIf}

  !if "${STARTMENUFOLDER}" != ""
    CreateDirectory "$SMPROGRAMS\$AppStartMenuFolder"
    CreateShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
  !else
    CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  !endif
FunctionEnd

Function CreateOrUpdateDesktopShortcut
  ; We used to use product name as MAINBINARYNAME
  ; migrate old shortcuts to target the new MAINBINARYNAME
  !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\$OldMainBinaryName"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Return
  ${EndIf}

  ; Skip creating shortcut if in update mode or no shortcut mode
  ; but always create if migrating from wix
  ${If} $WixMode = 0
    ${If} $UpdateMode = 1
    ${OrIf} $NoShortcutMode = 1
      Return
    ${EndIf}
  ${EndIf}

  CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
FunctionEnd
