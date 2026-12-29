//! Keep the IPC manifest identical on all platforms. Only Windows has an MF backend.
//! The non-Windows bridge does not expose these operations.
use super::ShellState;
use crate::host_bridge::authorize_studio_caller;
use tauri::{State, WebviewWindow};

macro_rules! unsupported {
    ($name:ident) => {
        #[tauri::command]
        pub fn $name(window: WebviewWindow, shell: State<'_, ShellState>) -> Result<(), &'static str> {
            authorize_studio_caller(&window, &shell)?;
            Err("mix_export_unsupported")
        }
    };
}

unsupported!(mix_export_open);
unsupported!(mix_export_append);
unsupported!(mix_export_run);
unsupported!(mix_export_read);
unsupported!(mix_export_close);
