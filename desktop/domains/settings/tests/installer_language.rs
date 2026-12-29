//! The language chosen in the installer is a first default, never a saved choice.

use codevalanche_settings_domain::{
    NoRuntimeEvidence, SettingsEnvironment, SettingsStore, default_settings,
};
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

struct Profile(PathBuf);

impl Profile {
    fn new(installer: Option<&str>) -> Self {
        let root = std::env::temp_dir().join(format!("installer-language-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("resources")).unwrap();
        if let Some(text) = installer {
            fs::write(root.join("resources/installer-language.txt"), text).unwrap();
        }
        Self(root)
    }

    fn save(&self, settings: &Value) {
        fs::write(self.0.join("settings.json"), settings.to_string()).unwrap();
    }

    fn read(&self) -> Value {
        let mut environment = SettingsEnvironment::user_data(&self.0);
        environment.values.insert(
            "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(),
            self.0.join("resources").to_string_lossy().into_owned(),
        );
        SettingsStore::new(environment).get(&NoRuntimeEvidence).unwrap()
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn the_first_launch_takes_every_language_the_installer_offers() {
    for (id, locale) in [
        ("1033", "en"), ("1025", "ar"), ("1031", "de"), ("1034", "es"), ("1036", "fr"),
        ("1081", "hi"), ("1057", "id"), ("1040", "it"), ("1041", "ja"), ("1042", "ko"),
        ("1046", "pt-BR"), ("1048", "ro"), ("1049", "ru"), ("1055", "tr"), ("1066", "vi"),
        ("2052", "zh-Hans"), ("1028", "zh-Hant"),
    ] {
        let read = Profile::new(Some(id)).read();
        assert_eq!(read["settings"]["localization"]["uiLocale"], locale, "{id}");
        assert_eq!(read["loadState"], "missing_file", "{id}");
    }
}

#[test]
fn a_missing_malformed_or_unknown_installer_language_keeps_the_system_one() {
    let blank = " ".repeat(10_000);
    for text in [None, Some(""), Some("9999"), Some("1048junk"), Some("ar"), Some(blank.as_str())] {
        let read = Profile::new(text).read();
        assert_eq!(read["settings"]["localization"]["uiLocale"], "system", "{text:?}");
    }
}

#[test]
fn a_saved_language_wins_and_only_a_file_without_one_takes_the_installers() {
    for saved in ["fr", "system"] {
        let profile = Profile::new(Some("1048"));
        let mut settings = default_settings();
        settings["localization"]["uiLocale"] = json!(saved);
        profile.save(&settings);
        let read = profile.read();
        assert_eq!(read["loadState"], "file");
        assert_eq!(read["settings"]["localization"]["uiLocale"], saved);
    }
    let older = Profile::new(Some("1048"));
    let mut settings = default_settings();
    settings.as_object_mut().unwrap().remove("localization");
    older.save(&settings);
    assert_eq!(older.read()["settings"]["localization"]["uiLocale"], "ro");
}

#[test]
fn a_settings_file_that_cannot_be_opened_is_neither_new_nor_damaged() {
    let profile = Profile::new(Some("1048"));
    fs::create_dir(profile.0.join("settings.json")).unwrap();
    let read = profile.read();
    assert_eq!(read["loadState"], "read_failed");
    assert_eq!(read["writable"], false);
    assert_eq!(read["settings"]["localization"]["uiLocale"], "system");
}
