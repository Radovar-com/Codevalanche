//! The window layer's refusals in the authority's words.
use super::UserBrowserRuntimeError;

pub(super) fn map_native_error(
    error: crate::window::user_browser_windows::UserBrowserError,
) -> UserBrowserRuntimeError {
    use crate::window::user_browser_windows::UserBrowserError;

    match error {
        UserBrowserError::WorkspaceIdInvalid => UserBrowserRuntimeError::WorkspaceIdInvalid,
        UserBrowserError::TabIdInvalid => UserBrowserRuntimeError::TabIdInvalid,
        UserBrowserError::UrlDenied => UserBrowserRuntimeError::UrlDenied,
        UserBrowserError::BoundsInvalid => UserBrowserRuntimeError::BoundsInvalid,
        UserBrowserError::TabAlreadyExists => UserBrowserRuntimeError::TabAlreadyExists,
        UserBrowserError::TabNotFound => UserBrowserRuntimeError::TabNotFound,
        UserBrowserError::WebView(_) => UserBrowserRuntimeError::ControllerConstructionFailed,
        UserBrowserError::PermissionHook(_) | UserBrowserError::SecurityHook(_) => {
            UserBrowserRuntimeError::PolicyHookFailed
        }
    }
}
