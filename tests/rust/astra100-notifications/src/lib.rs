#![allow(dead_code)]

// The shell uses the Tauri API facade; the harness needs only its Settings reexport.
extern crate self as codevalanche_desktop_domain_api;
pub use codevalanche_settings_domain as settings;

#[path = "../../../../desktop/src-tauri/src/commands/validation.rs"]
pub mod validation;
#[path = "../../../../desktop/src-tauri/src/commands/app_shell.rs"]
pub mod app_shell;
#[path = "../../../../desktop/src-tauri/src/commands/authorities/app_shell.rs"]
pub mod authority;

pub mod commands {
    pub use crate::app_shell;
}

// The standalone harness supplies a deterministic OS locale. The notification
// authority still uses the real SettingsStore for the configured UI locale.
mod window {
    pub mod fatal_page {
        pub struct FixtureSystemLanguage;

        impl FixtureSystemLanguage {
            pub fn tag(self) -> &'static str {
                "en"
            }
        }

        pub fn system_language() -> FixtureSystemLanguage {
            FixtureSystemLanguage
        }
    }
}
