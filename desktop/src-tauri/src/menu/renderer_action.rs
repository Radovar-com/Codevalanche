/// The complete set of menu frames sent to the Studio window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DesktopRendererAction {
    NewChat,
    OpenFolder,
    Settings,
    ToggleSidebar,
    ToggleTerminal,
    OpenTerminal,
    ToggleFileTree,
    OpenBrowserTab,
    ReloadBrowserPage,
    ToggleSidePanel,
    Find,
    PreviousChat,
    NextChat,
    Back,
    Forward,
    ProvideFeedback,
}
