// Generated from lib/ui/keyboard-shortcuts.ts by scripts/sync-keyboard-native-defaults.mjs.
// Run npm run shortcuts:sync after changing a native menu binding.
pub fn accelerator(row_id: &str) -> Option<&'static str> {
    match row_id {
        "menu-new-chat" => Some("CmdOrCtrl+N"),
        "menu-new-window" => Some("CmdOrCtrl+Shift+N"),
        "menu-open-folder" => Some("CmdOrCtrl+O"),
        "menu-settings" => Some("CmdOrCtrl+,"),
        "menu-find" => Some("CmdOrCtrl+F"),
        "menu-toggle-sidebar" => Some("CmdOrCtrl+B"),
        "menu-toggle-terminal" => Some("CmdOrCtrl+J"),
        "menu-open-terminal" => Some("CmdOrCtrl+`"),
        "menu-toggle-file-tree" => Some("CmdOrCtrl+Shift+E"),
        "menu-reload-browser-page" => Some("CmdOrCtrl+R"),
        "menu-toggle-side-panel" => Some("CmdOrCtrl+Alt+B"),
        "menu-previous-chat" => Some("CmdOrCtrl+Shift+["),
        "menu-next-chat" => Some("CmdOrCtrl+Shift+]"),
        "menu-back" => Some("CmdOrCtrl+["),
        "menu-forward" => Some("CmdOrCtrl+]"),
        "menu-zoom-in" => Some("CmdOrCtrl+Shift+="),
        "menu-zoom-out" => Some("CmdOrCtrl+-"),
        "menu-actual-size" => Some("CmdOrCtrl+0"),
        "menu-full-screen" => Some("F11"),
        "menu-devtools" => Some("CmdOrCtrl+Shift+I"),
        _ => None,
    }
}
