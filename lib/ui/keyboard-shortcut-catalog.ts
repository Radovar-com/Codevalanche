import type {
  CodevalancheKeyboardChord,
  CodevalancheKeyboardModifier,
  CodevalancheKeyboardShortcutProvenance,
  CodevalancheKeyboardShortcutRow,
} from "./keyboard-shortcuts.ts"

function chord(key: string, ...modifiers: readonly CodevalancheKeyboardModifier[]): CodevalancheKeyboardChord {
  return { modifiers, key }
}

/**
 * Provenance for a shell menu accelerator, which lives in one template file —
 * the Rust menu authority since the 2026-08-30 Electron deletion. The anchor is
 * the menu item's keymap id, the `Some("<row-id>"),` line that `item(...)`
 * takes as `row_id`. The next argument must consult the generated registry
 * projection for that same id; shortcuts:check detects stale native defaults.
 */
function menuProvenance(rowId: string): CodevalancheKeyboardShortcutProvenance {
  return { file: "desktop/src-tauri/src/menu/mod.rs", anchor: `Some("${rowId}"),`, expect: `keyboard_defaults::accelerator("${rowId}")` }
}

const SHELL = "app/studio/_components/CodevalancheStudioShell.tsx"
/** A pane row: a Studio chord whose command the pane registry names (`expect`). */
function paneRow(id: string, key: CodevalancheKeyboardChord, expect: string): CodevalancheKeyboardShortcutRow {
  const copy = `settings.shortcuts.commands.${id}`
  return {
    id, group: "panels", label: `${copy}.label`, description: `${copy}.description`, surface: "studio",
    reach: "global", rebind: { kind: "studio" }, chords: [key], provenance: [{ file: PANES, expect }],
  }
}
const COMPOSER_ACTIONS = "app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts"
const ATTACHMENT_PREVIEW = "app/studio/_components/useCodevalancheChatAttachmentPreview.ts"
const PANES = "app/studio/_components/codevalancheStudioPaneRegistry.ts"
const CHANGED_FILES = "app/studio/_components/CodevalancheStudioChangedFilesCard.tsx"
const MODEL_PICKER_KEYBOARD = "app/studio/_components/codevalancheStudioModelPickerKeyboard.ts"
const COMMAND_PALETTE = "app/studio/_components/CodevalancheStudioCommandPalette.tsx"
/**
 * Where a desktop-menu row is answered from the keyboard when the shell builds
 * no native menu (Windows): each row's entry in the route table, which names the
 * same action the native menu item runs. A desktop-menu row therefore carries
 * two pins -- the native accelerator and the renderer route -- and loses its
 * keyboard on neither platform without this suite turning red.
 */
const DESKTOP_MENU_KEYS = "lib/ui/keyboard-desktop-menu.ts"

export const CODEVALANCHE_KEYBOARD_SHORTCUTS: readonly CodevalancheKeyboardShortcutRow[] = [
  // --- Global -------------------------------------------------------------
  {
    id: "open-shortcuts",
    group: "global",
    label: "settings.shortcuts.commands.open-shortcuts.label",
    description: "settings.shortcuts.commands.open-shortcuts.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "studio" },
    chords: [chord("/", "mod")],
    provenance: [
      { file: SHELL, expect: 'if (command === "open-shortcuts") {' },
    ],
  },
  {
    id: "command-palette",
    group: "global",
    label: "settings.shortcuts.commands.command-palette.label",
    description: "settings.shortcuts.commands.command-palette.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "studio" },
    chords: [chord("K", "mod")],
    provenance: [
      { file: SHELL, expect: "if (command === \"command-palette\") {" },
    ],
  },
  {
    id: "focus-composer",
    group: "global",
    label: "settings.shortcuts.commands.focus-composer.label",
    description: "settings.shortcuts.commands.focus-composer.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "studio" },
    chords: [chord("I", "mod")],
    provenance: [
      {
        file: "app/studio/_components/codevalancheDesktopComposerShortcuts.ts",
        expect: "return command === \"focus-composer\" ? \"focus_composer\" : null",
      },
    ],
  },
  {
    // Was a hard-coded Ctrl+Shift+V that took paste over everywhere (audit
    // V-1, 2026-09-23). Space leaves every paste chord to the field that has
    // focus; a focused terminal keeps the chord too (see the resolver).
    id: "voice-mode",
    group: "global",
    label: "settings.shortcuts.commands.voice-mode.label",
    description: "settings.shortcuts.commands.voice-mode.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "studio" },
    chords: [chord("Space", "mod", "shift")],
    provenance: [
      {
        file: "app/studio/_components/codevalancheVoiceModeShortcut.ts",
        expect: "return command === CODEVALANCHE_VOICE_MODE_SHORTCUT_ROW_ID",
      },
    ],
  },
  {
    id: "menu-new-chat",
    group: "global",
    label: "settings.shortcuts.commands.menu-new-chat.label",
    description: "settings.shortcuts.commands.menu-new-chat.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("N", "mod")],
    provenance: [
      menuProvenance("menu-new-chat"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-new-chat\": studioRoute(\"new-chat\")," },
    ],
  },
  {
    id: "menu-new-window",
    group: "global",
    label: "settings.shortcuts.commands.menu-new-window.label",
    description: "settings.shortcuts.commands.menu-new-window.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("N", "mod", "shift")],
    provenance: [
      menuProvenance("menu-new-window"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-new-window\": shellRoute(\"menu-new-window\")," },
    ],
  },
  {
    id: "menu-open-folder",
    group: "global",
    label: "settings.shortcuts.commands.menu-open-folder.label",
    description: "settings.shortcuts.commands.menu-open-folder.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("O", "mod")],
    provenance: [
      menuProvenance("menu-open-folder"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-open-folder\": studioRoute(\"open-folder\")," },
    ],
  },
  {
    id: "menu-settings",
    group: "global",
    label: "settings.shortcuts.commands.menu-settings.label",
    description: "settings.shortcuts.commands.menu-settings.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord(",", "mod")],
    provenance: [
      menuProvenance("menu-settings"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-settings\": studioRoute(\"settings\")," },
    ],
  },
  {
    id: "menu-find",
    group: "global",
    label: "settings.shortcuts.commands.menu-find.label",
    description: "settings.shortcuts.commands.menu-find.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("F", "mod")],
    provenance: [
      menuProvenance("menu-find"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-find\": studioRoute(\"find\")," },
    ],
  },

  // --- Panels and layout --------------------------------------------------
  // The panes (owner, 14 Oct 2026): Ctrl+1…6 toggle the pane bar's kinds in
  // its order, Ctrl+\ closes them all; the older chords only open a kind.
  // The iPhone (Ctrl+6) and Android (Ctrl+7) panes left the bar on 8 Nov 2026
  // (owner): neither runs in the Windows build, so their chords are free.
  // Each command is named once, in the pane registry the shell reads.
  paneRow("panes-toggle-files", chord("1", "mod"), "toggleShortcutId: \"panes-toggle-files\","),
  paneRow("panes-toggle-changes", chord("2", "mod"), "toggleShortcutId: \"panes-toggle-changes\","),
  paneRow("panes-toggle-browser", chord("3", "mod"), "toggleShortcutId: \"panes-toggle-browser\","),
  paneRow("panes-toggle-terminal", chord("4", "mod"), "toggleShortcutId: \"panes-toggle-terminal\","),
  paneRow("panes-toggle-chat", chord("5", "mod"), "toggleShortcutId: \"panes-toggle-chat\","),
  paneRow("panes-close-all", chord("\\", "mod"), "CODEVALANCHE_STUDIO_PANES_CLOSE_ALL_SHORTCUT_ID = \"panes-close-all\""),
  paneRow("side-panel-files", chord("P", "mod"), "openShortcutId: \"side-panel-files\","),
  paneRow("side-panel-browser", chord("T", "mod"), "openShortcutId: \"side-panel-browser\","),
  paneRow("side-panel-chat", chord("S", "mod", "alt"), "openShortcutId: \"side-panel-chat\","),
  {
    id: "menu-toggle-sidebar",
    group: "panels",
    label: "settings.shortcuts.commands.menu-toggle-sidebar.label",
    description: "settings.shortcuts.commands.menu-toggle-sidebar.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("B", "mod")],
    provenance: [
      menuProvenance("menu-toggle-sidebar"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-toggle-sidebar\": studioRoute(\"toggle-sidebar\")," },
    ],
  },
  {
    id: "menu-toggle-terminal",
    group: "panels",
    label: "settings.shortcuts.commands.menu-toggle-terminal.label",
    description: "settings.shortcuts.commands.menu-toggle-terminal.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("J", "mod")],
    provenance: [
      menuProvenance("menu-toggle-terminal"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-toggle-terminal\": studioRoute(\"toggle-terminal\")," },
    ],
  },
  {
    id: "menu-open-terminal",
    group: "panels",
    label: "settings.shortcuts.commands.menu-open-terminal.label",
    description: "settings.shortcuts.commands.menu-open-terminal.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("`", "mod")],
    provenance: [
      menuProvenance("menu-open-terminal"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-open-terminal\": studioRoute(\"open-terminal\")," },
    ],
  },
  {
    id: "menu-toggle-file-tree",
    group: "panels",
    label: "settings.shortcuts.commands.menu-toggle-file-tree.label",
    description: "settings.shortcuts.commands.menu-toggle-file-tree.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("E", "mod", "shift")],
    provenance: [
      menuProvenance("menu-toggle-file-tree"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-toggle-file-tree\": studioRoute(\"toggle-file-tree\")," },
    ],
  },
  {
    id: "menu-reload-browser-page",
    group: "panels",
    label: "settings.shortcuts.commands.menu-reload-browser-page.label",
    description: "settings.shortcuts.commands.menu-reload-browser-page.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("R", "mod")],
    provenance: [
      menuProvenance("menu-reload-browser-page"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-reload-browser-page\": studioRoute(\"reload-browser-page\")," },
    ],
  },
  {
    id: "menu-toggle-side-panel",
    group: "panels",
    label: "settings.shortcuts.commands.menu-toggle-side-panel.label",
    description: "settings.shortcuts.commands.menu-toggle-side-panel.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("B", "mod", "alt")],
    provenance: [
      menuProvenance("menu-toggle-side-panel"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-toggle-side-panel\": studioRoute(\"toggle-side-panel\")," },
    ],
  },

  // --- Chat composer ------------------------------------------------------
  {
    id: "composer-send",
    group: "composer",
    label: "settings.shortcuts.commands.composer-send.label",
    description: "settings.shortcuts.commands.composer-send.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.composer-send.fixedReason" },
    chords: [chord("Enter")],
    provenance: [
      {
        file: COMPOSER_ACTIONS,
        expect: "if (event.key !== \"Enter\" || event.shiftKey || event.altKey) {",
      },
      // Enter submits on both paths, each named by its own guard. Two line pins
      // used to stand here; a re-pin on 12 Sep 2026 (d84acdea1) moved both onto
      // the first path, so the send without a run went unpinned until R1.
      {
        file: COMPOSER_ACTIONS,
        // The line above the submit is the Ctrl+Enter alternate (28 Nov 2026), so the pin names that line as its anchor.
        anchor: "if ((event.ctrlKey || event.metaKey) && resolveCodevalancheComposerAlternateFollowUpBehavior(input.followUpCapability)) alternateNextSubmitRef.current = true",
        expect: "event.currentTarget.form?.requestSubmit()",
      },
      {
        file: COMPOSER_ACTIONS,
        anchor: "if (canSubmitLivePrompt || canSubmitPrompt) {",
        expect: "event.currentTarget.form?.requestSubmit()",
      },
    ],
  },
  {
    // Drumul zilei (28 Nov 2026): Steer or Queue for one message was four
    // clicks in Settings. The other send key does the opposite of the setting
    // for that message.
    id: "composer-send-alternate",
    group: "composer",
    label: "settings.shortcuts.commands.composer-send-alternate.label",
    description: "settings.shortcuts.commands.composer-send-alternate.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.composer-send-alternate.fixedReason" },
    chords: [chord("Enter", "mod")],
    provenance: [
      { file: COMPOSER_ACTIONS, anchor: "// shortcut: composer-send-alternate", expect: "if ((event.ctrlKey || event.metaKey) && resolveCodevalancheComposerAlternateFollowUpBehavior(input.followUpCapability)) alternateNextSubmitRef.current = true" },
    ],
  },
  {
    // Audit UI-02 (26 Sep 2026): with text in the draft the button beside the
    // box is Send, so a run could not be stopped from the conversation while
    // typing. Codex and Claude Code interrupt with Escape.
    id: "composer-stop-run",
    group: "composer",
    label: "settings.shortcuts.commands.composer-stop-run.label",
    description: "settings.shortcuts.commands.composer-stop-run.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.composer-stop-run.fixedReason" },
    chords: [chord("Escape")],
    provenance: [
      { file: COMPOSER_ACTIONS, anchor: "// shortcut: composer-stop-run", expect: "if (shouldStopCodevalancheComposerOnEscape({" },
    ],
  },
  {
    id: "composer-newline",
    group: "composer",
    label: "settings.shortcuts.commands.composer-newline.label",
    description: "settings.shortcuts.commands.composer-newline.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.composer-newline.fixedReason" },
    chords: [chord("Enter", "shift")],
    provenance: [
      {
        file: COMPOSER_ACTIONS,
        expect: "if (event.key !== \"Enter\" || event.shiftKey || event.altKey) {",
      },
    ],
  },
  {
    // Q63 (QA night, 25 Sep 2026): the "+" menu printed Ctrl+U beside "Add
    // photos & files" and nothing listened for it.
    id: "composer-attach-files",
    group: "composer",
    label: "settings.shortcuts.commands.composer-attach-files.label",
    description: "settings.shortcuts.commands.composer-attach-files.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.composer-attach-files.fixedReason" },
    chords: [chord("U", "mod")],
    provenance: [
      {
        file: COMPOSER_ACTIONS,
        expect: "if (isCodevalancheStudioComposerAttachShortcut({ ...event, isComposing: event.nativeEvent.isComposing })) {",
      },
    ],
  },
  // --- Composer slash menu ------------------------------------------------
  {
    id: "slash-menu-move",
    group: "slash-menu",
    label: "settings.shortcuts.commands.slash-menu-move.label",
    description: "settings.shortcuts.commands.slash-menu-move.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.slash-menu-move.fixedReason" },
    chords: [chord("ArrowUp"), chord("ArrowDown")],
    provenance: [
      {
        file: COMPOSER_ACTIONS,
        expect: "moveCodevalancheStudioSlashCommandSelection(current, slashCommandOptions.length, 1),",
      },
      {
        file: COMPOSER_ACTIONS,
        expect: "moveCodevalancheStudioSlashCommandSelection(current, slashCommandOptions.length, -1),",
      },
    ],
  },
  {
    id: "slash-menu-run",
    group: "slash-menu",
    label: "settings.shortcuts.commands.slash-menu-run.label",
    description: "settings.shortcuts.commands.slash-menu-run.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.slash-menu-run.fixedReason" },
    chords: [chord("Enter")],
    provenance: [
      {
        file: COMPOSER_ACTIONS,
        expect: "if (event.key === \"Enter\" && !event.shiftKey && !event.altKey) {",
      },
    ],
  },
  {
    id: "slash-menu-dismiss",
    group: "slash-menu",
    label: "settings.shortcuts.commands.slash-menu-dismiss.label",
    description: "settings.shortcuts.commands.slash-menu-dismiss.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.slash-menu-dismiss.fixedReason" },
    chords: [chord("Escape")],
    provenance: [
      { file: COMPOSER_ACTIONS, expect: "if (composerTriggerMenu && event.key === \"Escape\") {" },
    ],
  },

  // --- Command palette ----------------------------------------------------
  {
    id: "palette-move",
    group: "palette",
    label: "settings.shortcuts.commands.palette-move.label",
    description: "settings.shortcuts.commands.palette-move.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.palette-move.fixedReason" },
    chords: [chord("ArrowUp"), chord("ArrowDown"), chord("Home"), chord("End")],
    provenance: [
      { file: COMMAND_PALETTE, expect: "const intent = event.key === \"ArrowDown\"" },
    ],
  },
  {
    id: "palette-run",
    group: "palette",
    label: "settings.shortcuts.commands.palette-run.label",
    description: "settings.shortcuts.commands.palette-run.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.palette-run.fixedReason" },
    chords: [chord("Enter")],
    provenance: [
      {
        file: COMMAND_PALETTE,
        expect: "if (event.key !== \"Enter\" || event.nativeEvent.isComposing || !activeItem) return",
      },
    ],
  },

  // --- Model picker -------------------------------------------------------
  {
    id: "model-picker-move",
    group: "model-picker",
    label: "settings.shortcuts.commands.model-picker-move.label",
    description: "settings.shortcuts.commands.model-picker-move.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.model-picker-move.fixedReason" },
    chords: [chord("ArrowUp"), chord("ArrowDown")],
    provenance: [
      { file: MODEL_PICKER_KEYBOARD, expect: "case \"ArrowDown\":" },
      { file: MODEL_PICKER_KEYBOARD, expect: "case \"ArrowUp\":" },
    ],
  },
  {
    id: "model-picker-jump",
    group: "model-picker",
    label: "settings.shortcuts.commands.model-picker-jump.label",
    description: "settings.shortcuts.commands.model-picker-jump.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.model-picker-jump.fixedReason" },
    chords: [chord("Home"), chord("End")],
    provenance: [
      { file: MODEL_PICKER_KEYBOARD, expect: "case \"Home\":" },
      { file: MODEL_PICKER_KEYBOARD, expect: "case \"End\":" },
    ],
  },
  {
    id: "model-picker-close",
    group: "model-picker",
    label: "settings.shortcuts.commands.model-picker-close.label",
    description: "settings.shortcuts.commands.model-picker-close.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.model-picker-close.fixedReason" },
    chords: [chord("Escape")],
    provenance: [
      {
        // A bare Escape check in a file other lanes edit every day: the marker
        // is what names this one. Moving the handler moves the marker with it.
        file: "app/studio/_components/containers/AgentChatContainer.tsx",
        anchor: "// shortcut: model-picker-close",
        expect: "if (event.key === \"Escape\") {",
      },
    ],
  },
  // Annotation wave 1 (17 Dec 2026). Ctrl+Shift+A is taken; the page hears the chord itself, so it is fixed.
  { id: "browser-annotate", group: "preview", label: "settings.shortcuts.commands.browser-annotate.label",
    description: "settings.shortcuts.commands.browser-annotate.description", surface: "studio", reach: "global",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.browser-annotate.fixedReason", studioAnswers: true }, chords: [chord("X", "mod", "shift")],
    provenance: [{ file: SHELL, expect: 'if (command === "browser-annotate") return requestCodevalancheStudioBrowserAnnotate()' },
      { file: "lib/codevalanche/workspace/workspacePreviewInspector.ts", expect: "if (enabled && isAnnotateChord(event)) {" }] },

  // --- Diff review --------------------------------------------------------
  {
    id: "diff-hunk-move",
    group: "diff-review",
    label: "settings.shortcuts.commands.diff-hunk-move.label",
    description: "settings.shortcuts.commands.diff-hunk-move.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.diff-hunk-move.fixedReason" },
    chords: [chord("ArrowUp"), chord("ArrowDown"), chord("Home"), chord("End")],
    provenance: [
      {
        file: CHANGED_FILES,
        expect:
          "if (event.key === \"ArrowDown\" || event.key === \"ArrowUp\" || event.key === \"Home\" || event.key === \"End\") {",
      },
    ],
  },
  {
    id: "diff-hunk-accept",
    group: "diff-review",
    label: "settings.shortcuts.commands.diff-hunk-accept.label",
    description: "settings.shortcuts.commands.diff-hunk-accept.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.diff-hunk-accept.fixedReason" },
    chords: [chord("K")],
    provenance: [
      {
        file: CHANGED_FILES,
        expect: "if ((event.key === \"k\" || event.key === \"r\") && context.diffSha256 && focusedIndex >= 0) {",
      },
      { file: CHANGED_FILES, expect: "decision: event.key === \"k\" ? \"accepted\" : \"rejected\"," },
    ],
  },
  {
    id: "diff-hunk-reject",
    group: "diff-review",
    label: "settings.shortcuts.commands.diff-hunk-reject.label",
    description: "settings.shortcuts.commands.diff-hunk-reject.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.diff-hunk-reject.fixedReason" },
    chords: [chord("R")],
    provenance: [
      {
        file: CHANGED_FILES,
        expect: "if ((event.key === \"k\" || event.key === \"r\") && context.diffSha256 && focusedIndex >= 0) {",
      },
      { file: CHANGED_FILES, expect: "decision: event.key === \"k\" ? \"accepted\" : \"rejected\"," },
    ],
  },

  // --- Attachment preview -------------------------------------------------
  // The three handlers below sit on a window-level listener that checks neither
  // modifiers nor the focused element, so the application zoom chords reach
  // them too. Recorded as a defect in the lane report, not as a binding: these
  // rows describe the unmodified keys the preview really claims.
  {
    id: "attachment-preview-close",
    group: "attachments",
    label: "settings.shortcuts.commands.attachment-preview-close.label",
    description: "settings.shortcuts.commands.attachment-preview-close.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.attachment-preview-close.fixedReason" },
    chords: [chord("Escape")],
    // The preview's own window listener; the marker sits on its Escape check.
    // The line pin that stood here had pointed at the declaration
    // `function closeAttachmentPreview() {` since a re-pin on 2 Sep 2026
    // (e76ca3325), not at any key handler, and every later re-pin kept it.
    provenance: [
      { file: ATTACHMENT_PREVIEW, anchor: "// shortcut: attachment-preview-close", expect: "if (event.key === \"Escape\") {" },
    ],
  },
  {
    id: "attachment-preview-zoom-out",
    group: "attachments",
    label: "settings.shortcuts.commands.attachment-preview-zoom-out.label",
    description: "settings.shortcuts.commands.attachment-preview-zoom-out.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.attachment-preview-zoom-out.fixedReason" },
    chords: [chord("-"), chord("_")],
    provenance: [{ file: ATTACHMENT_PREVIEW, expect: "if (event.key === \"-\" || event.key === \"_\") {" }],
  },
  {
    id: "attachment-preview-zoom-in",
    group: "attachments",
    label: "settings.shortcuts.commands.attachment-preview-zoom-in.label",
    description: "settings.shortcuts.commands.attachment-preview-zoom-in.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.attachment-preview-zoom-in.fixedReason" },
    chords: [chord("+"), chord("=")],
    provenance: [{ file: ATTACHMENT_PREVIEW, expect: "if (event.key === \"+\" || event.key === \"=\") {" }],
  },

  // --- Code editor --------------------------------------------------------
  {
    id: "editor-save",
    group: "editor",
    label: "settings.shortcuts.commands.editor-save.label",
    description: "settings.shortcuts.commands.editor-save.description",
    surface: "studio",
    reach: "scoped",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.editor-save.fixedReason" },
    chords: [chord("S", "mod")],
    provenance: [
      {
        file: "app/studio/_components/CodevalancheStudioCodeEditor.tsx",
        expect: "...([\"Ctrl-s\", \"Meta-s\"] as const).map(key => ({ key, scope: \"editor search-panel\", run: () => { if (latest.current.canSave) latest.current.onSave(); return true } })),",
      },
    ],
  },

  // --- Workspace preview --------------------------------------------------
  // The page's own Escape: the pointer lives inside the page while an element
  // is being picked, so the host would never see the key. (The host's second
  // Escape closed the Browser panel's annotation note, retired 2026-09-25:
  // picks are chips in the chat composer now.)
  {
    id: "preview-dismiss",
    group: "preview",
    label: "settings.shortcuts.commands.preview-dismiss.label",
    description: "settings.shortcuts.commands.preview-dismiss.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "fixed", reason: "settings.shortcuts.commands.preview-dismiss.fixedReason" },
    chords: [chord("Escape")],
    provenance: [
      {
        file: "lib/codevalanche/workspace/workspacePreviewInspector.ts",
        expect: "if (event.key === \"Escape\") {",
      },
    ],
  },

  // --- Navigation ---------------------------------------------------------
  // Maintainer's idea (2 Nov 2026): open the next conversation that needs you,
  // questions and approvals first, then unseen results, across every project.
  // Not Ctrl+Alt: on a Romanian keyboard that is AltGr and types a letter.
  {
    id: "next-waiting-conversation",
    group: "navigation",
    label: "settings.shortcuts.commands.next-waiting-conversation.label",
    description: "settings.shortcuts.commands.next-waiting-conversation.description",
    surface: "studio",
    reach: "global",
    rebind: { kind: "studio" },
    chords: [chord("A", "mod", "shift")],
    provenance: [
      { file: SHELL, expect: 'if (command === "next-waiting-conversation") {' },
    ],
  },
  // --- Navigation (desktop menu) -----------------------------------------
  {
    id: "menu-previous-chat",
    group: "navigation",
    label: "settings.shortcuts.commands.menu-previous-chat.label",
    description: "settings.shortcuts.commands.menu-previous-chat.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("[", "mod", "shift")],
    provenance: [
      menuProvenance("menu-previous-chat"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-previous-chat\": studioRoute(\"previous-chat\")," },
    ],
  },
  {
    id: "menu-next-chat",
    group: "navigation",
    label: "settings.shortcuts.commands.menu-next-chat.label",
    description: "settings.shortcuts.commands.menu-next-chat.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("]", "mod", "shift")],
    provenance: [
      menuProvenance("menu-next-chat"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-next-chat\": studioRoute(\"next-chat\")," },
    ],
  },
  {
    id: "menu-back",
    group: "navigation",
    label: "settings.shortcuts.commands.menu-back.label",
    description: "settings.shortcuts.commands.menu-back.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("[", "mod")],
    provenance: [
      menuProvenance("menu-back"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-back\": studioRoute(\"back\")," },
    ],
  },
  {
    id: "menu-forward",
    group: "navigation",
    label: "settings.shortcuts.commands.menu-forward.label",
    description: "settings.shortcuts.commands.menu-forward.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("]", "mod")],
    provenance: [
      menuProvenance("menu-forward"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-forward\": studioRoute(\"forward\")," },
    ],
  },

  // --- View and zoom (desktop menu) --------------------------------------
  {
    id: "menu-zoom-in",
    group: "view",
    label: "settings.shortcuts.commands.menu-zoom-in.label",
    description: "settings.shortcuts.commands.menu-zoom-in.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("=", "mod", "shift")],
    provenance: [
      menuProvenance("menu-zoom-in"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-zoom-in\": shellRoute(\"menu-zoom-in\")," },
    ],
  },
  {
    id: "menu-zoom-out",
    group: "view",
    label: "settings.shortcuts.commands.menu-zoom-out.label",
    description: "settings.shortcuts.commands.menu-zoom-out.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("-", "mod")],
    provenance: [
      menuProvenance("menu-zoom-out"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-zoom-out\": shellRoute(\"menu-zoom-out\")," },
    ],
  },
  {
    id: "menu-actual-size",
    group: "view",
    label: "settings.shortcuts.commands.menu-actual-size.label",
    description: "settings.shortcuts.commands.menu-actual-size.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("0", "mod")],
    provenance: [
      menuProvenance("menu-actual-size"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-actual-size\": shellRoute(\"menu-actual-size\")," },
    ],
  },
  {
    id: "menu-full-screen",
    group: "view",
    label: "settings.shortcuts.commands.menu-full-screen.label",
    description: "settings.shortcuts.commands.menu-full-screen.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("F11")],
    provenance: [
      menuProvenance("menu-full-screen"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-full-screen\": shellRoute(\"menu-full-screen\")," },
    ],
  },
  {
    id: "menu-devtools",
    group: "view",
    label: "settings.shortcuts.commands.menu-devtools.label",
    description: "settings.shortcuts.commands.menu-devtools.description",
    surface: "desktop-menu",
    reach: "global",
    rebind: { kind: "desktop-menu" },
    chords: [chord("I", "mod", "shift")],
    provenance: [
      menuProvenance("menu-devtools"),
      { file: DESKTOP_MENU_KEYS, expect: "\"menu-devtools\": shellRoute(\"menu-devtools\")," },
    ],
  },
]
