use codevalanche_desktop_domain_api::settings::SettingsEnvironment;
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
};

#[derive(Clone, PartialEq, Eq)]
pub struct Configuration {
    pub profile: PathBuf,
    pub settings_path: PathBuf,
    pub explicit_settings_path: bool,
    pub computer_use_state_root: PathBuf,
    pub version: String,
    pub app_name: String,
    pub commit: String,
    pub channel: String,
    pub build_label: Option<String>,
    pub feed_url: Option<String>,
    pub feed_authorization: Option<String>,
    pub cohort: String,
    pub release_manifest_path: Option<PathBuf>,
    pub small_updates: bool,
    pub releases_url: String,
    pub phone_companion_override: Option<String>,
    pub cleanup_override: Option<String>,
    pub launch_token: String,
}

impl Configuration {
    /// Read only the environment already prepared by the shell. In particular,
    /// never resolve APPDATA, HOME, process environment or an installed profile.
    pub fn parse(environment: &HashMap<&str, &str>) -> Result<Self, &'static str> {
        if environment.get("CODEVALANCHE_DESKTOP_FN7_NATIVE") != Some(&"1") {
            return Err("fn7_disabled");
        }
        let get = |key| {
            environment
                .get(key)
                .copied()
                .filter(|value| !value.is_empty())
        };
        let profile =
            PathBuf::from(get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").ok_or("fn7_profile_required")?);
        let profile = dunce::simplified(&profile).to_owned();
        validate_path(&profile).map_err(|_| "fn7_profile_invalid")?;
        if !profile.is_dir() {
            return Err("fn7_profile_invalid");
        }
        let profile = dunce::canonicalize(&profile).map_err(|_| "fn7_profile_invalid")?;
        let computer_use_state_root = profile.join("computer-use");
        validate_path(&computer_use_state_root).map_err(|_| "fn7_computer_use_path_invalid")?;
        let declared_settings = get("CODEVALANCHE_DESKTOP_SETTINGS_PATH");
        let settings_environment = match declared_settings {
            Some(path) => {
                let path = dunce::simplified(Path::new(path));
                if !path.is_absolute() {
                    return Err("fn7_settings_path_invalid");
                }
                SettingsEnvironment::explicit(path)
            }
            None => SettingsEnvironment::user_data(&profile),
        };
        let settings_path = settings_environment
            .settings_path()
            .ok_or("fn7_settings_path_invalid")?;
        let settings_path = dunce::simplified(&settings_path).to_owned();
        validate_path(&settings_path).map_err(|_| "fn7_settings_path_invalid")?;
        let version = get("CODEVALANCHE_DESKTOP_CURRENT_VERSION").ok_or("fn7_version_required")?;
        if version.len() > 128
            || !version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-+_".contains(&c))
            || !version.bytes().any(|c| c.is_ascii_digit())
        {
            return Err("fn7_version_invalid");
        }
        let channel = get("CODEVALANCHE_DESKTOP_UPDATE_CHANNEL")
            .or_else(|| get("CODEVALANCHE_DESKTOP_RELEASE_CHANNEL"))
            .unwrap_or("unknown")
            .trim()
            .to_ascii_lowercase();
        let feed_url = get("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL").map(str::to_owned);
        if let Some(feed) = &feed_url {
            let url = url::Url::parse(feed).map_err(|_| "fn7_update_feed_invalid")?;
            if url.scheme() != "https"
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
            {
                return Err("fn7_update_feed_invalid");
            }
            if channel == "unknown" {
                return Err("fn7_update_channel_required");
            }
            if !matches!(
                channel.as_str(),
                "dev" | "alpha" | "beta" | "latest" | "stable"
            ) {
                return Err("fn7_update_channel_invalid");
            }
        }
        let feed_authorization = get("CODEVALANCHE_DESKTOP_UPDATE_FEED_AUTHORIZATION")
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let requested_cohort = get("CODEVALANCHE_DESKTOP_UPDATE_COHORT")
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let cohort_valid = matches!(requested_cohort.as_str(), "canary" | "staged" | "general");
        if let Some(authorization) = &feed_authorization {
            if !authorization.starts_with("Bearer ")
                || authorization.len() <= 7
                || authorization.contains(['\r', '\n'])
                || !cohort_valid
            {
                return Err("fn7_update_authorization_invalid");
            }
        }
        let release_manifest_path = get("CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH")
            .map(PathBuf::from)
            .map(|path| dunce::simplified(&path).to_owned());
        if let Some(path) = &release_manifest_path {
            validate_path(path).map_err(|_| "fn7_update_manifest_path_invalid")?;
        }
        // Validate every configuration field before creating a service, loading
        // remote state or starting any worker.
        crate::update_publisher::embedded_publisher_pins()?;
        // A path that only spells out the profile's own settings.json (test mode names both, 24 Nov 2026)
        // is the profile's file: a missing one is a first run, not an unavailable store.
        let explicit_settings_path = declared_settings.is_some()
            && !names_profile_settings_file(&profile, &settings_path);
        Ok(Self {
            profile,
            settings_path,
            computer_use_state_root,
            explicit_settings_path,
            version: version.into(),
            app_name: get("CODEVALANCHE_DESKTOP_APP_NAME")
                .unwrap_or("Codevalanche")
                .into(),
            commit: get("CODEVALANCHE_DESKTOP_COMMIT")
                .unwrap_or("unknown")
                .into(),
            channel,
            build_label: get("CODEVALANCHE_DESKTOP_BUILD_LABEL").map(str::to_owned),
            feed_url,
            feed_authorization,
            cohort: if cohort_valid {
                requested_cohort
            } else {
                "general".into()
            },
            release_manifest_path,
            // Prototype, off unless the shell says so. It can only shrink the
            // transfer: the signed feed still decides which bytes are accepted.
            small_updates: get("CODEVALANCHE_DESKTOP_SMALL_UPDATES") == Some("1"),
            releases_url: get("CODEVALANCHE_DESKTOP_RELEASES_URL")
                .unwrap_or("not-configured")
                .into(),
            phone_companion_override: get("CODEVALANCHE_FEATURE_PHONE_COMPANION")
                .map(str::to_owned),
            cleanup_override: get("CODEVALANCHE_DESKTOP_DISK_CLEANUP").map(str::to_owned),
            launch_token: get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN")
                .unwrap_or("")
                .into(),
        })
    }
}

pub(super) fn validate_path(path: &Path) -> Result<(), ()> {
    if !path.is_absolute() {
        return Err(());
    }
    let mut current = PathBuf::new();
    for component in path.components() {
        if matches!(component, Component::CurDir | Component::ParentDir) {
            return Err(());
        }
        current.push(component);
        // A Windows drive/verbatim prefix is not an absolute ancestor until
        // its RootDir component has been appended.
        if matches!(component, Component::Prefix(_)) {
            continue;
        }
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if codevalanche_platform::paths::is_reparse(&metadata) {
                    return Err(());
                }
                if metadata.file_type().is_symlink() {
                    return Err(());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(()),
        }
    }
    Ok(())
}

/// True when `settings_path` is `<profile>/settings.json`, however it is spelled (separators, case, short names).
/// `profile` is already canonical.
fn names_profile_settings_file(profile: &Path, settings_path: &Path) -> bool {
    let default_path = SettingsEnvironment::user_data(profile).settings_path();
    let default_name = default_path.as_deref().and_then(Path::file_name);
    settings_path
        .file_name()
        .zip(default_name)
        .is_some_and(|(selected, canonical)| selected.eq_ignore_ascii_case(canonical))
        && settings_path
            .parent()
            .and_then(|parent| dunce::canonicalize(parent).ok())
            .is_some_and(|parent| parent == profile)
}

#[cfg(test)]
mod profile_settings_file_tests {
    use super::{Configuration, names_profile_settings_file};
    use std::collections::HashMap;

    #[test]
    fn settings_path_uses_the_declared_profile_and_refuses_invalid_overrides() {
        let root = tempfile::tempdir().unwrap();
        let profile_dir = root.path().join("profile");
        let alternate = root.path().join("alternate");
        std::fs::create_dir(&profile_dir).unwrap();
        std::fs::create_dir(&alternate).unwrap();
        let profile = dunce::canonicalize(&profile_dir).unwrap();
        let alternate = dunce::canonicalize(&alternate).unwrap().join("settings.json");
        let relative = "unchecked/settings.json";
        let indented = format!(" {}", alternate.display());
        let traversal = alternate.parent().unwrap().join("..").join("settings.json");
        let mut environment = HashMap::from([
            ("CODEVALANCHE_DESKTOP_FN7_NATIVE", "1"),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", profile.to_str().unwrap()),
            ("CODEVALANCHE_DESKTOP_CURRENT_VERSION", "1.1.77.0"),
        ]);
        let parsed = Configuration::parse(&environment).unwrap();
        assert_eq!(parsed.profile, profile);
        assert_eq!(parsed.settings_path, profile.join("settings.json"));
        assert!(!parsed.explicit_settings_path);
        assert!(!parsed.settings_path.exists());

        environment.insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH", alternate.to_str().unwrap());
        let parsed = Configuration::parse(&environment).unwrap();
        assert_eq!(parsed.settings_path, alternate);
        assert!(parsed.explicit_settings_path);
        assert!(!parsed.settings_path.exists());

        for invalid in [relative, indented.as_str(), traversal.to_str().unwrap()] {
            environment.insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH", invalid);
            assert_eq!(Configuration::parse(&environment).err(), Some("fn7_settings_path_invalid"));
        }
    }

    #[test]
    fn the_profiles_own_settings_file_is_not_an_explicit_store() {
        let root = tempfile::tempdir().unwrap();
        let profile = dunce::canonicalize(root.path()).unwrap();
        let spelled = format!("{}{}settings.json", root.path().display(), std::path::MAIN_SEPARATOR);
        assert!(names_profile_settings_file(&profile, std::path::Path::new(&spelled)));
        let trailing = format!("{}{}{}settings.json", root.path().display(), std::path::MAIN_SEPARATOR, std::path::MAIN_SEPARATOR);
        assert!(names_profile_settings_file(&profile, std::path::Path::new(&trailing)));
    }

    #[test]
    fn a_settings_file_elsewhere_stays_explicit() {
        let root = tempfile::tempdir().unwrap();
        let profile_dir = root.path().join("profile");
        let other = root.path().join("other");
        std::fs::create_dir_all(&profile_dir).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let profile = dunce::canonicalize(&profile_dir).unwrap();
        assert!(!names_profile_settings_file(&profile, &other.join("settings.json")));
        assert!(!names_profile_settings_file(&profile, &profile_dir.join("other.json")));
        assert!(!names_profile_settings_file(&profile, &root.path().join("missing").join("settings.json")));
    }
}
