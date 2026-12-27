//! Native receipts for the visible tab surface. No page contents enter this channel.
use serde_json::{json, Value};

macro_rules! refusals {
    ($($kind:ident => $code:literal),+ $(,)?) => {
        pub(crate) enum TabError { $($kind,)+ }
        impl TabError {
            fn code(&self) -> &'static str { match self { $(Self::$kind => $code,)+ } }
            pub(super) fn accepts(code: &str) -> bool { [$(Self::$kind.code(),)+].contains(&code) }
            #[cfg(test)]
            fn samples() -> Vec<Value> {
                vec![$(TabReply::Refused(Self::$kind).emit(),)+]
            }
        }
    };
}

refusals! {
    Unauthorized => "unauthorized_sender",
    Unavailable => "host_authority_unavailable",
    Workspace => "user_browser_workspace_id_invalid",
    Tab => "user_browser_tab_id_invalid",
    Url => "user_browser_url_denied",
    Bounds => "user_browser_bounds_invalid",
    Exists => "user_browser_tab_already_exists",
    Missing => "user_browser_tab_not_found",
    Failed => "user_browser_operation_failed",
}

pub(crate) enum TabReply { Applied, Refused(TabError) }
impl TabReply {
    pub(crate) fn emit(self) -> Value {
        match self {
            Self::Applied => json!({"ok":true}),
            Self::Refused(error) => json!({"ok":false, "error":error.code()}),
        }
    }
}

pub(super) struct Fields {
    pub required: &'static [&'static str],
    pub optional: &'static [&'static str],
}

macro_rules! tab_fields {
    ($($name:ident => ($command:literal, [$($key:literal),+], [$($optional:literal),*])),+ $(,)?) => {
        $(pub(super) const $name: Fields = Fields {
            required: &[$($key),+], optional: &[$($optional),*],
        };)+
        #[cfg(test)]
        pub(super) fn contract() -> Value {
            json!({
                "success": TabReply::Applied.emit(), "errors": TabError::samples(),
                "maxTab": super::MAX_TAB_ID, "maxWorkspace": super::MAX_WORKSPACE_ID,
                "maxBound": super::MAX_BOUND, "maxUrl": super::MAX_URL,
                "maxTitle": super::USER_BROWSER_MAX_TITLE_UTF16,
                "commands": {$($command: {"required": $name.required, "optional": $name.optional},)+},
            })
        }
    };
}
tab_fields! {
    CLOSE => ("close_tab", ["tabId"], []),
    BOUNDS => ("set_tab_bounds", ["tabId", "bounds"], []),
    VISIBLE => ("set_tab_visibility", ["tabId", "visible"], []),
    NAVIGATE => ("navigate_tab", ["tabId", "url"], []),
    TRAVERSE => ("traverse_history", ["tabId", "direction"], []),
    CREATE => ("create_tab", ["workspaceId", "tabId", "url", "bounds", "visible"], ["owner"]),
    CUTOUTS => ("set_tab_cutouts", ["tabId", "cutouts"], []),
}
