//! What the system's file and folder dialogs say, in the app's language.
//!
//! The words are the Studio's own, copied into `lib/desktop/
//! codevalancheDesktopDialogCopy.json`;
//! `tests/localization/codevalanche-desktop-dialog-copy.test.mts` keeps it
//! equal to the eighteen bundles, so this file translates nothing itself.
//! Nothing a renderer supplies can write them.

use std::collections::BTreeMap;
use std::path::Path;

use serde::Deserialize;

use super::authorities::app_shell::{copy::bundle_of, operating_system_locale, read_ui_locale};

const COPY: &str = include_str!("../../../../lib/desktop/codevalancheDesktopDialogCopy.json");

#[derive(Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DialogWords {
    pub choose_folder: String,
    pub add_folder: String,
    pub add_files: String,
    pub supported_files: String,
    pub all_files: String,
}

/// The dialogs' words in the bundle a BCP 47 tag reads. Read for each dialog:
/// a person opens few, and the copy is a few kilobytes. The tests below keep it
/// readable; were it not, the system's own titles would show.
pub fn dialog_words(tag: &str) -> DialogWords {
    let mut words: BTreeMap<String, DialogWords> = serde_json::from_str(COPY).unwrap_or_default();
    words.remove(bundle_of(tag)).or_else(|| words.remove("en")).unwrap_or_default()
}

/// The language the interface is shown in: the one chosen in Settings, else
/// the system's. Read for each dialog, so a change needs no restart.
pub fn interface_language(settings_path: &Path) -> String {
    read_ui_locale(settings_path).unwrap_or_else(|| operating_system_locale()())
}

/// [`interface_language`], asked again for each dialog.
pub fn language_of(settings_path: &Path) -> Box<dyn Fn() -> String + Send + Sync> {
    let settings_path = settings_path.to_owned();
    Box::new(move || interface_language(&settings_path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dialogs_speak_the_language_of_the_interface() {
        assert_eq!(dialog_words("ro-RO").choose_folder, "Alege un folder");
        assert_eq!(dialog_words("zh-TW").add_files, "新增照片與檔案");
        assert_eq!(dialog_words("xx").add_folder, "Add folder");
        for tag in ["ar", "de", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"] {
            assert_ne!(dialog_words(tag), dialog_words("en"), "{tag} is translated");
        }
    }

    #[test]
    fn the_language_chosen_in_settings_wins() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("settings.json");
        std::fs::write(&path, r#"{"localization":{"uiLocale":"de"}}"#).expect("settings");
        assert_eq!(interface_language(&path), "de");
    }
}
