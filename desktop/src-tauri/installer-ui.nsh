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
