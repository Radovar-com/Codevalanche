//! Which install this binary is: the product, or an isolated rehearsal build.
//!
//! A rehearsal build (`--install-identity rehearsal`, compiled with
//! `CODEVALANCHE_DESKTOP_INSTALL_IDENTITY=rehearsal`) runs beside the
//! installed product and must not touch anything the product owns. Every
//! name that keys the person's data or the operating system's view of the app
//! is chosen here:
//!
//! - the user-data folder (`%APPDATA%\creator-desktop-rehearsal`), and with it
//!   every webview profile, store, lock, log, secret file and settings file
//!   under it;
//! - the Tauri identifier (the build overlay sets the same value), which names
//!   the single-instance mutex, the notification identity and the taskbar
//!   AppUserModelID;
//! - the `codevalanche-rehearsal://` link scheme and its per-user class key;
//! - no legacy `%LOCALAPPDATA%\CodevalancheDesktop\settings.json` fallback;
//! - no update feed: a rehearsal never installs the product over itself.

/// True in a rehearsal build.
pub const REHEARSAL: bool = cfg!(codevalanche_rehearsal_identity);

/// The folder under the platform data root that holds this install's data.
pub const USER_DATA_DIR_NAME: &str = if REHEARSAL { "creator-desktop-rehearsal" } else { "creator-desktop" };

/// The fallback folder under the home directory (platforms other than
/// Windows and macOS).
pub const HOME_DATA_DIR_NAME: &str = if REHEARSAL { ".creator-desktop-rehearsal" } else { ".creator-desktop" };

/// `tauri.conf.json`'s `identifier`; the rehearsal overlay sets the other.
pub const TAURI_IDENTIFIER: &str =
    if REHEARSAL { "com.codevalanche.desktop.shell.rehearsal" } else { "com.codevalanche.desktop.shell" };

/// The link scheme this install registers and answers.
pub const LINK_SCHEME: &str = if REHEARSAL { "codevalanche-rehearsal" } else { "codevalanche" };

/// `HKCU\Software\Classes\<scheme>`.
pub const LINK_CLASS_KEY: &str =
    if REHEARSAL { "Software\\Classes\\codevalanche-rehearsal" } else { "Software\\Classes\\codevalanche" };

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_names_follow_one_identity() {
        assert!(LINK_CLASS_KEY.ends_with(LINK_SCHEME));
        assert!(HOME_DATA_DIR_NAME.ends_with(USER_DATA_DIR_NAME));
        assert_eq!(REHEARSAL, TAURI_IDENTIFIER.ends_with(".rehearsal"));
        assert_eq!(REHEARSAL, USER_DATA_DIR_NAME.ends_with("-rehearsal"));
        if !REHEARSAL {
            let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
            assert_eq!(config["identifier"], TAURI_IDENTIFIER);
        }
    }
}
