#[path = "store_browser_consent.rs"]
mod browser_consent;

#[path = "store_compatible_reads.rs"]
mod compatible_reads;

#[path = "settings_reply.rs"]
mod reply;
use reply::Field;

#[path = "store_recovery.rs"]
mod recovery;

#[path = "store_website_choice.rs"]
mod website_choice;

use crate::{SETTINGS_SCHEMA_VERSION, SettingsProjection};
use crate::document_patch::{parse_document, patch_document};
use crate::json::JsonValue as Value;
use crate::lossless_json as json;
use crate::SETTINGS_JSON_INVALID;
use crate::normalize::{INVALID_JSON, check_mutation_pins, normalize_block, valid_favorites};
use crate::normalize::{
    default_settings, export_settings, normalize_document, parse_settings, redact_settings,
    revision, validate_settings,
};
use codevalanche_fs_atomic::{
    atomic::{stage_writable_file_with, AtomicWriteOptions}, FsError, FsErrorCode, FsLimits,
};
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashSet},
    fs::{self, OpenOptions},
    io::{self, Read},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Debug, Clone, Default)]
pub struct SettingsEnvironment {
    pub values: BTreeMap<String, String>,
    pub platform: String,
    pub home: PathBuf,
}
impl SettingsEnvironment {
    /// File name at the root of both live and offline desktop profiles.
    pub const PROFILE_FILE: &'static str = "settings.json";

    pub fn user_data(path: impl AsRef<Path>) -> Self {
        Self {
            values: BTreeMap::from([(
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                path.as_ref().to_string_lossy().into_owned(),
            )]),
            platform: std::env::consts::OS.into(),
            home: PathBuf::new(),
        }
    }
    pub fn explicit(path: impl AsRef<Path>) -> Self {
        Self {
            values: BTreeMap::from([(
                "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
                path.as_ref().to_string_lossy().into_owned(),
            )]),
            platform: std::env::consts::OS.into(),
            home: PathBuf::new(),
        }
    }
    fn get(&self, key: &str) -> &str {
        self.values.get(key).map(|s| s.trim()).unwrap_or("")
    }
    fn absolute(&self, key: &str) -> Option<PathBuf> {
        let s = self.get(key);
        if !s.is_empty() && Path::new(s).is_absolute() {
            Some(PathBuf::from(s))
        } else {
            None
        }
    }
    pub fn settings_path(&self) -> Option<PathBuf> {
        if let Some(p) = self.absolute("CODEVALANCHE_DESKTOP_SETTINGS_PATH") {
            return Some(p);
        }
        if let Some(p) = self.absolute("CODEVALANCHE_DESKTOP_USER_DATA_DIR") {
            return Some(p.join(Self::PROFILE_FILE));
        }
        for key in ["LOCALAPPDATA", "APPDATA"] {
            if let Some(p) = self.absolute(key) {
                return Some(p.join("CodevalancheDesktop/settings.json"));
            }
        }
        let home = self
            .absolute("HOME")
            .or_else(|| self.absolute("USERPROFILE"))
            .unwrap_or(self.home.clone());
        if !home.is_absolute() {
            return None;
        }
        Some(if self.platform == "macos" || self.platform == "darwin" {
            home.join("Library/Application Support/Codevalanche Desktop/settings.json")
        } else {
            home.join(".creator-desktop/settings.json")
        })
    }
    /// A missing file is a first run only inside the declared profile: the
    /// profile's own `settings.json`, whether or not the path is also spelled
    /// out (test mode names both). A lone explicit path elsewhere that is
    /// missing may be an unmounted disk, so it stays refused.
    fn names_profile_settings_file(&self) -> bool {
        let Some(profile) = self.absolute("CODEVALANCHE_DESKTOP_USER_DATA_DIR") else {
            return false;
        };
        match self.absolute("CODEVALANCHE_DESKTOP_SETTINGS_PATH") {
            None => self.get("CODEVALANCHE_DESKTOP_SETTINGS_PATH").is_empty(),
            Some(explicit) => explicit == profile.join(Self::PROFILE_FILE),
        }
    }
    fn declared(&self) -> bool {
        !self.get("CODEVALANCHE_DESKTOP_SETTINGS_PATH").is_empty()
            || !self.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").is_empty()
    }
}
#[derive(Clone)]
pub struct SettingsStore {
    pub environment: SettingsEnvironment,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingsSource {
    File,
    FirstRunDefaults,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingsReadError {
    Missing,
    Corrupt,
    Unavailable,
}

/// A normalized Settings document and the revision derived from the same read.
#[derive(Debug)]
pub struct SettingsSnapshot {
    pub settings: Value,
    pub source: SettingsSource,
    pub revision: String,
}

struct Loaded {
    settings: Value,
    document: Option<Value>,
    source: &'static str,
    state: &'static str,
    error: Option<String>,
    warnings: Vec<Value>,
    provider_aliases: HashSet<String>,
}

#[derive(PartialEq, Eq)]
enum MutationKind {
    Put,
    Scoped,
    Lossless,
}

// Set this only on first run. Legacy files, partial imports and their
// revisions must still normalize exactly as on the previous release.
fn new_profile_git() -> Value {
    normalize_block("git", &json!({"createDraftPullRequests":true}))
}

impl SettingsStore {
    pub fn new(environment: SettingsEnvironment) -> Self {
        Self { environment }
    }
    fn load(&self) -> Loaded {
        self.load_settings(false)
    }

    fn load_settings(&self, strict: bool) -> Loaded {
        let Some(path) = self.environment.settings_path() else {
            return Loaded {
                settings: default_settings(),
                document: None,
                source: "default",
                state: "defaults_unprobed",
                error: None,
                warnings: vec![],
                provider_aliases: HashSet::new(),
            };
        };
        let contents = if strict {
            read_strict_document(&path)
        } else {
            fs::File::open(&path).and_then(read_bounded_document)
        };
        match contents {
            Ok(bytes) => self.decode_document(&bytes, strict),
            Err(e) => {
                let missing = e.kind() == io::ErrorKind::NotFound;
                let mut settings = if missing {
                    self.settings_without_a_file()
                } else {
                    self.settings_without_a_readable_file()
                };
                if missing {
                    if let Some(fields) = settings.as_object_mut() {
                        fields.insert("git".into(), new_profile_git());
                    }
                    self.installer_locale(&mut settings)
                }
                Loaded {
                    settings,
                    document: None,
                    source: "default",
                    state: if missing {
                        "missing_file"
                    } else {
                        "read_failed"
                    },
                    error: Some(
                        if missing {
                            "settings_file_missing"
                        } else if e.kind() == io::ErrorKind::InvalidData {
                            "settings_document_invalid"
                        } else {
                            "settings_file_read_failed"
                        }
                        .into(),
                    ),
                    warnings: vec![],
                    provider_aliases: HashSet::new(),
                }
            }
        }
    }

    fn decode_document(&self, bytes: &[u8], strict: bool) -> Loaded {
        let raw = if strict {
            std::str::from_utf8(bytes)
                .map(Cow::Borrowed)
                .map_err(|_| INVALID_JSON.into())
        } else {
            Ok(String::from_utf8_lossy(bytes))
        };
        let document = raw.and_then(|raw| parse_document(&raw));
        // Never run this version's migrations or field validation on another schema.
        let unsupported = document.as_ref().is_ok_and(unsupported_settings_version);
        let normalized = if unsupported {
            Err("settings_schema_unsupported".into())
        } else {
            document.as_ref().map_err(Clone::clone).and_then(normalize_document)
        };
        match normalized {
            Ok(parsed) => {
                let mut settings = redact_settings(&parsed.settings);
                self.remember_website_choice(&settings["browser"]);
                if document
                    .as_ref()
                    .is_ok_and(|saved| saved["localization"].get("uiLocale").is_none())
                {
                    self.installer_locale(&mut settings);
                }
                Loaded {
                    settings,
                    document: document.ok().filter(|_| strict),
                    source: "file",
                    state: "file",
                    error: None,
                    warnings: parsed.warnings,
                    provider_aliases: parsed.provider_aliases,
                }
            }
            Err(error) => Loaded {
                settings: self.settings_without_a_readable_file(),
                document: None,
                source: "default",
                state: if unsupported {
                    "read_failed"
                } else {
                    "invalid_file"
                },
                error: Some(error),
                warnings: vec![],
                provider_aliases: HashSet::new(),
            },
        }
    }
    fn installer_locale(&self, s: &mut Value) {
        if let Some(p) = self
            .environment
            .absolute("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
            && let Ok(raw) = fs::read_to_string(p.join("installer-language.txt"))
        {
            let locale = match raw.trim() {
                "1033" => Some("en"),
                "1025" => Some("ar"),
                "1031" => Some("de"),
                "1034" => Some("es"),
                "1036" => Some("fr"),
                "1081" => Some("hi"),
                "1057" => Some("id"),
                "1040" => Some("it"),
                "1041" => Some("ja"),
                "1042" => Some("ko"),
                "1046" => Some("pt-BR"),
                "1048" => Some("ro"),
                "1049" => Some("ru"),
                "1055" => Some("tr"),
                "1066" => Some("vi"),
                "2052" => Some("zh-Hans"),
                "1028" => Some("zh-Hant"),
                _ => None,
            };
            if let Some(locale) = locale {
                s["localization"]["uiLocale"] = json!(locale);
            }
        }
    }
    fn authority(&self, l: &Loaded) -> Value {
        let declared = self.environment.declared();
        let (state, ready) = if !declared {
            (
                if l.state == "file" {
                    "settings_file"
                } else {
                    "undeclared_defaults"
                },
                true,
            )
        } else if l.state == "file" && l.error.is_none() {
            ("settings_file", true)
        } else if l.state == "missing_file" && self.environment.names_profile_settings_file() {
            ("first_run_defaults", true)
        } else {
            ("unavailable", false)
        };
        json!({"declared":declared,"ready":ready,"state":state,"error":if ready{None}else{Some("settings_unavailable")}})
    }
    fn writable_path(&self) -> Option<PathBuf> {
        self.environment
            .settings_path()
            .filter(|p| p.is_absolute() && p.file_name().is_some_and(|s| s == "settings.json"))
    }
    #[allow(clippy::too_many_arguments)]
    fn result(
        &self,
        l: &Loaded,
        ok: bool,
        status: u16,
        writable: bool,
        error: Option<&str>,
        authority: Value,
        evidence: &dyn SettingsProjection,
        statuses: &[crate::RuntimeProviderStatus],
    ) -> reply::Settings {
        let writable = writable && !matches!(l.state, "invalid_file" | "read_failed");
        let settings = redact_settings(&l.settings);
        let load_error = match l.error.as_deref() {
            Some("settings_schema_unsupported") if !ok => Some("settings_schema_unsupported"),
            // Named whatever `error` says: a half-written file is read again by this code.
            Some(INVALID_JSON) => Some(SETTINGS_JSON_INVALID),
            _ => None,
        };
        let readiness = crate::readiness::project(&settings, evidence, authority["state"] == "unavailable", statuses);
        reply::Settings {
            ok, revision: revision(&l.settings), status,
            settings: reply::Document(settings), readiness: reply::Rows(readiness),
            source: l.source, state: l.state, authority: reply::Document(authority),
            path: self.environment.settings_path().map(|p| p.to_string_lossy().into_owned()),
            writable, error: error.map(str::to_owned),
            load_error,
            warnings: (!l.warnings.is_empty()).then(|| reply::Rows(Value::Array(l.warnings.clone()))),
            held: None, inventory: None, pending: None, backup: None,
        }
    }
    /// Unicode scalar compatibility projection. HTTP uses `get_raw`.
    pub fn get(&self, evidence: &dyn SettingsProjection) -> io::Result<serde_json::Value> {
        self.read_result(evidence, true).map(|v| v.write().to_serde_lossy())
    }
    /// Settings API value without the route's optional inventory attachment.
    pub fn get_api(&self, evidence: &dyn SettingsProjection) -> io::Result<serde_json::Value> {
        self.read_result(evidence, false)
            .map(|v| v.write().to_serde_lossy())
    }
    pub fn get_raw(&self, evidence: &dyn SettingsProjection) -> io::Result<String> {
        self.read_result(evidence, true).map(|v| v.write().to_string())
    }
    pub fn get_api_raw(&self, evidence: &dyn SettingsProjection) -> io::Result<String> {
        self.read_result(evidence, false).map(|v| v.write().to_string())
    }

    /// Older power preferences may be stored in a partial, unversioned document.
    pub fn keeps_awake_during_activity(&self) -> bool {
        self.read_compatible_document().is_some_and(|document| {
            document["power"]["keepAwakeDuringActiveTasks"] == true
        })
    }

    /// The browser consumer applies its own download policy to the saved preferences.
    pub fn browser_preferences_compat(&self) -> Option<serde_json::Value> {
        let document = self.read_compatible_document()?;
        let browser = document.get("browser")?;
        if browser.get("downloadDirectory")
            .and_then(Value::as_text)
            .is_some_and(crate::Utf16Text::has_unpaired_units)
        {
            return None;
        }
        Some(browser.to_serde_lossy())
    }

    /// Notification preferences also exist in partial, unversioned documents.
    pub fn shell_notifications_compat(&self) -> Option<Value> {
        let document = self.read_compatible_document()?;
        let block = document.get("notifications").filter(|block| block.is_object())?;
        Some(normalize_block("notifications", block))
    }

    /// The shell uses the system language when there is no explicit choice.
    pub fn shell_ui_locale_compat(&self) -> Option<String> {
        let document = self.read_compatible_document()?;
        document["localization"]["uiLocale"]
            .as_str()
            .map(str::trim)
            .filter(|locale| !locale.is_empty() && *locale != "system")
            .map(str::to_owned)
    }

    /// Reads the effective file through the same bounded reader as strict writes.
    /// The matching profile's first run is the only source of synthesized settings.
    pub fn read_strict(&self) -> Result<SettingsSnapshot, SettingsReadError> {
        let loaded = self.load_settings(true);
        let source = match loaded.state {
            "file" => SettingsSource::File,
            "missing_file" if self.environment.names_profile_settings_file() => {
                SettingsSource::FirstRunDefaults
            }
            "missing_file" => return Err(SettingsReadError::Missing),
            "invalid_file" => return Err(SettingsReadError::Corrupt),
            _ => return Err(SettingsReadError::Unavailable),
        };
        Ok(SettingsSnapshot {
            revision: revision(&loaded.settings),
            settings: loaded.settings,
            source,
        })
    }

    /// True when the desktop shell recorded that another application holds the
    /// Quick Ask shortcut currently saved and switched on.
    fn quick_ask_shortcut_held(&self, settings: &Value) -> bool {
        let Some(path) = self.environment.settings_path() else {
            return false;
        };
        let Ok(raw) = fs::read_to_string(path.with_file_name("quick-ask-shortcut-held.json")) else {
            return false;
        };
        let marker: serde_json::Value = serde_json::from_str(&raw).unwrap_or_default();
        settings["quickAsk"]["enabled"] == true
            && marker["shortcut"].as_str().is_some_and(|held| {
                settings["quickAsk"]["shortcut"]
                    .as_str()
                    .is_some_and(|saved| saved.eq_ignore_ascii_case(held))
            })
    }
    fn read_result(&self, evidence: &dyn SettingsProjection, compose: bool) -> io::Result<reply::Settings> {
        let l = self.load();
        let a = self.authority(&l);
        let observed = if compose {
            evidence.peek_runtime_inventory().map(Into::into)
        } else {
            None
        };
        let statuses = if !compose || observed.is_some() {
            evidence.runtime_statuses()
        } else {
            vec![]
        };
        let writable = a["ready"] == true
            && !["invalid_file", "read_failed"].contains(&l.state)
            && self.writable_path().is_some();
        let error = if a["state"] == "first_run_defaults" {
            None
        } else {
            l.error.as_deref()
        };
        let mut r = self.result(
            &l,
            true,
            200,
            writable,
            error,
            a.clone(),
            evidence,
            &statuses,
        );
        if self.quick_ask_shortcut_held(&l.settings) {
            r.held = Some(reply::Flag);
        }
        if !compose {
            return Ok(r);
        }
        if let Some(inventory) = observed {
            r.inventory = Some(Some(reply::Document(crate::readiness::reproject_inventory(
                inventory,
                &r.settings.0,
                l.source,
                l.state,
                &a,
                evidence,
                &statuses,
            ))));
            r.pending = Some(false);
        } else {
            evidence.warm_runtime_inventory();
            r.inventory = Some(None);
            r.pending = Some(true);
        }
        Ok(r)
    }
    pub fn put(
        &self,
        body: &serde_json::Value,
        expected_revision: Option<&str>,
        evidence: &dyn SettingsProjection,
    ) -> io::Result<serde_json::Value> {
        self.perform_mutation(expected_revision, evidence, MutationKind::Put, |_| body.clone().into())
            .map(|v| v.write().to_serde_lossy())
    }
    pub fn put_raw(
        &self,
        body_json: &str,
        expected_revision: Option<&str>,
        evidence: &dyn SettingsProjection,
    ) -> io::Result<String> {
        let body = Value::parse(body_json).unwrap_or_else(|_| json!({}));
        self.perform_mutation(expected_revision, evidence, MutationKind::Put, |_| body)
            .map(|v| v.write().to_string())
    }
    pub fn mutate(
        &self,
        expected_revision: Option<&str>,
        evidence: &dyn SettingsProjection,
        update: impl FnOnce(&serde_json::Value) -> serde_json::Value,
    ) -> io::Result<serde_json::Value> {
        self.perform_mutation(expected_revision, evidence, MutationKind::Scoped, |current| {
            update(&current.to_serde_lossy()).into()
        })
        .map(|v| v.write().to_serde_lossy())
    }
    /// Validate and write changed fields under the normal Settings lock.
    /// An unreadable or damaged document stays intact, including on a stale revision.
    pub fn mutate_lossless(
        &self,
        expected_revision: Option<&str>,
        evidence: &dyn SettingsProjection,
        update: impl FnOnce(&Value) -> Value,
    ) -> io::Result<Value> {
        self.perform_mutation(expected_revision, evidence, MutationKind::Lossless, update).map(Field::write)
    }
    fn perform_mutation(
        &self,
        expected_revision: Option<&str>,
        evidence: &dyn SettingsProjection,
        kind: MutationKind,
        update: impl FnOnce(&Value) -> Value,
    ) -> io::Result<reply::Settings> {
        let path = self.writable_path();
        let strict = kind == MutationKind::Lossless;
        if strict && let Some(parent) = path.as_deref().and_then(Path::parent) {
            verify_mutation_path(parent)?;
        }
        let explicit_missing = strict
            && self.environment.declared()
            && !self.environment.names_profile_settings_file()
            && path.as_ref().is_some_and(|path| !path.exists());
        let _lock = path.as_ref().filter(|_| !explicit_missing).map(|p| acquire(p)).transpose()?;
        let l = self.load_settings(strict);
        // Only a whole, validated PUT can recover a damaged file. A background
        // change to one preference cannot authorize resetting all the others.
        let recovering = kind == MutationKind::Put && l.state == "invalid_file";
        let a = self.authority(&l);
        let statuses = evidence.runtime_statuses();
        let Some(path) = path else {
            return Ok(self.result(
                &l,
                false,
                400,
                false,
                Some("codevalanche_desktop_settings_path_unavailable"),
                a,
                evidence,
                &statuses,
            ));
        };
        if explicit_missing || l.state == "read_failed"
            || (!recovering && (a["ready"] != true || l.state == "invalid_file"))
        {
            let mut a = a;
            a["ready"] = json!(false);
            a["state"] = json!("unavailable");
            a["error"] = json!("settings_unavailable");
            return Ok(self.result(
                &l,
                false,
                409,
                false,
                Some("settings_unavailable"),
                a,
                evidence,
                &statuses,
            ));
        }
        if expected_revision
            .is_some_and(|s| !s.trim().is_empty() && s.trim() != revision(&l.settings))
        {
            return Ok(self.result(
                &l,
                false,
                409,
                true,
                Some("settings_revision_conflict"),
                a,
                evidence,
                &statuses,
            ));
        }
        let body = update(&l.settings);
        if !body.is_object()
            || body["schemaVersion"] != SETTINGS_SCHEMA_VERSION
            || !body["providers"].is_array()
            || body
                .get("modelFavorites")
                .is_some_and(|v| !valid_favorites(v))
            || !crate::preference::valid_put_provider_rows(&body)
        {
            return Ok(self.result(
                &l,
                false,
                400,
                true,
                Some("invalid_codevalanche_desktop_settings_shape"),
                a,
                evidence,
                &statuses,
            ));
        }
        if let Err(error) = crate::preference::assert_settings_preference_write(&l.settings, &body) {
            return Ok(self.result(&l, false, 400, true, Some(error), a, evidence, &statuses));
        }
        if let Err(error) = check_mutation_pins(&body) {
            return Ok(self.result(&l, false, 400, true, Some(&error), a, evidence, &statuses));
        }
        let mut merged =
            crate::normalize::merge_settings_with_aliases(&l.settings, &body, &l.provider_aliases)
                .map_err(io::Error::other)?;
        if let Err(error) = validate_settings(&merged) {
            return Ok(self.result(&l, false, 400, true, Some(&error), a, evidence, &statuses));
        }
        if strict && body == l.settings && l.source == "file" {
            merged = l.settings.clone();
        } else if kind == MutationKind::Put || body != l.settings || l.source != "file" {
            if let Some(document) = l.document.as_ref() {
                let patched = patch_document(document, &l.settings, &body, &merged);
                if patched == *document {
                    merged = l.settings.clone();
                } else {
                    let payload = crate::js_json::stringify(&patched.to_js(), true);
                    merged = redact_settings(&parse_settings(&payload).map_err(io::Error::other)?.settings);
                    if patched["localization"].get("uiLocale").is_none() {
                        self.installer_locale(&mut merged);
                    }
                    persist_document(&path, &payload, true)?;
                }
            } else if strict {
                persist_document(&path, &export_settings(&merged), true)?;
            } else if recovering {
                recovery::replace_damaged_file(&path, &merged)?;
            } else {
                persist_settings(&path, &merged)?;
            }
        }
        self.remember_website_choice(&merged["browser"]);
        if recovering || [
            "providers",
            "providerOrder",
            "routingPolicy",
            "defaultProviderId",
            "defaultModelId",
            "defaultModelPreference",
            "localAiRoleDefaults",
            "localAiCodingModelIds",
        ]
        .iter()
        .any(|k| l.settings[k] != merged[k])
        {
            evidence.model_authority_changed_lossless(&l.settings, &merged);
        }
        if l.settings["computerUse"]["enabled"] != merged["computerUse"]["enabled"] {
            evidence.computer_use_enabled_changed(merged["computerUse"]["enabled"] == true)
        }
        if recovering || l.settings["providers"] != merged["providers"] {
            evidence.runtime_provider_settings_changed_lossless(
                &l.settings["providers"],
                &merged["providers"],
            )
        }
        let after = Loaded {
            settings: merged,
            document: None,
            source: "file",
            state: "file",
            error: None,
            warnings: vec![],
            provider_aliases: HashSet::new(),
        };
        Ok(self.result(&after,true,200,true,None,json!({"declared":self.environment.declared(),"ready":true,"state":"settings_file","error":null}),evidence,&statuses))
    }
}

/// A document with another declared format must stay outside the repair path.
fn unsupported_settings_version(saved: &Value) -> bool {
    let version = &saved["schemaVersion"];
    version.is_number()
        || version.as_str().is_some_and(|v| !v.trim().is_empty() && v != SETTINGS_SCHEMA_VERSION)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn acquire(path: &Path) -> io::Result<codevalanche_fs_atomic::lock::DirectoryLockGuard> {
    fs::create_dir_all(path.parent().unwrap())?;
    let lock = PathBuf::from(format!("{}.write.lock", path.display()));
    let started = Instant::now();
    loop {
        recover_legacy_lock(&lock)?;
        if let Some(guard) =
            codevalanche_fs_atomic::lock::try_acquire_directory(&lock, now_ms(), 30000)
                .map_err(|_| io::Error::other("settings_write_lock_failed"))?
        {
            return Ok(guard);
        }
        if started.elapsed() >= Duration::from_secs(15) {
            return Err(io::Error::other("settings_write_busy"));
        }
        std::thread::sleep(Duration::from_millis(20))
    }
}
fn recover_legacy_lock(lock: &Path) -> io::Result<()> {
    let metadata = match fs::symlink_metadata(lock) {
        Ok(m) if m.is_file() => m,
        Ok(_) => return Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if metadata.modified()?.elapsed().unwrap_or_default() <= Duration::from_secs(30) {
        return Ok(());
    }
    let migration = PathBuf::from(format!("{}.migration", lock.display()));
    let Some(_guard) =
        codevalanche_fs_atomic::lock::try_acquire_directory(&migration, now_ms(), 10000)
            .map_err(|_| io::Error::other("settings_write_lock_failed"))?
    else {
        return Ok(());
    };
    let source = fs::read(lock)?;
    // Deny replacing the legacy file during its final read/check/rename. A
    // legacy writer with an incompatible open handle keeps ownership.
    let file = match codevalanche_fs_atomic::atomic::open_with_options(lock, |options| {
        options.read(true).write(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1);
        }
    }) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => return Ok(()),
        Err(e) => return Err(e),
    };
    let current = file.metadata()?;
    if !current.is_file()
        || current.len() != metadata.len()
        || current.modified()? != metadata.modified()?
        || fs::read(lock)? != source
    {
        return Ok(());
    }
    drop(file);
    let aside = PathBuf::from(format!(
        "{}.legacy-stale.{}.{}",
        lock.display(),
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    match codevalanche_fs_atomic::atomic::move_entry(lock, &aside) {
        Ok(()) => {
            fs::remove_file(aside)?;
            let cleanup = PathBuf::from(format!("{}.cleanup", lock.display()));
            if cleanup.is_file() {
                let _ = fs::remove_file(cleanup);
            } else if cleanup.is_dir() {
                let _ = fs::remove_dir(cleanup);
            }
            Ok(())
        }
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
            ) =>
        {
            Ok(())
        }
        Err(e) => Err(e),
    }
}
const MAX_MUTATION_DOCUMENT_BYTES: u64 = 32 * 1024 * 1024;

fn verify_mutation_path(path: &Path) -> io::Result<()> {
    use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode};
    let invalid = || io::Error::new(io::ErrorKind::PermissionDenied, "settings_path_invalid");
    let root = path.ancestors().last().filter(|root| root.is_absolute()).ok_or_else(invalid)?;
    let relative = path.strip_prefix(root).ok().and_then(Path::to_str).ok_or_else(invalid)?;
    let grant = FsGrant::new(root, GrantMode::ReadOnly).map_err(|_| invalid())?;
    if !relative.is_empty() {
        ContainedFs::open(grant).resolve(relative, Access::Read).map_err(|_| invalid())?;
    }
    Ok(())
}

fn read_strict_document(path: &Path) -> io::Result<Vec<u8>> {
    verify_mutation_path(path)?;
    let metadata = fs::symlink_metadata(path)?;
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "settings_document_invalid");
    if !metadata.is_file() || metadata.len() > MAX_MUTATION_DOCUMENT_BYTES {
        return Err(invalid());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let bytes = read_bounded_document(options.open(path)?)?;
    verify_mutation_path(path)?;
    Ok(bytes)
}

fn read_bounded_document(file: fs::File) -> io::Result<Vec<u8>> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "settings_document_invalid");
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(invalid());
    }
    check_document_size(metadata.len())?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_MUTATION_DOCUMENT_BYTES + 1).read_to_end(&mut bytes)?;
    check_document_size(bytes.len() as u64)?;
    Ok(bytes)
}

fn persist_settings(path: &Path, settings: &Value) -> io::Result<()> {
    persist_document(path, &export_settings(settings), false)
}

fn check_document_size(bytes: u64) -> io::Result<()> {
    if bytes > MAX_MUTATION_DOCUMENT_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "settings_document_invalid"));
    }
    Ok(())
}

fn persist_document(path: &Path, json: &str, strict: bool) -> io::Result<()> {
    check_document_size(json.len() as u64 + 1)?;
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("settings_parent_unavailable"))?;
    fs::create_dir_all(parent)?;
    let staging = parent.join(".tmp-private");
    if strict {
        verify_mutation_path(path)?;
        verify_mutation_path(&staging)?;
    }
    if staging.exists() && fs::symlink_metadata(&staging)?.file_type().is_symlink() {
        return Err(io::Error::other("settings_private_staging_invalid"));
    }
    fs::create_dir_all(&staging)?;
    private_acl(&staging)?;
    let name = path.file_name().ok_or_else(|| io::Error::other("settings_name_unavailable"))?;
    let options = AtomicWriteOptions { preserve_permissions: false, ..AtomicWriteOptions::durable() };
    let limits = FsLimits { max_file_bytes: u64::MAX, ..FsLimits::default() };
    let payload = format!("{json}\n");
    stage_writable_file_with(&staging.join(name), payload.as_bytes(), &options, &limits, private_acl)
        .map_err(settings_write_error)?
        .commit_into_parent(path)
        .map_err(settings_write_error)
}

fn settings_write_error(error: FsError) -> io::Error {
    let kind = match error.code {
        FsErrorCode::NotFound => io::ErrorKind::NotFound,
        FsErrorCode::AlreadyExists => io::ErrorKind::AlreadyExists,
        FsErrorCode::PermissionDenied => io::ErrorKind::PermissionDenied,
        _ => io::ErrorKind::Other,
    };
    io::Error::new(kind, error)
}
#[cfg(windows)]
fn private_acl(path: &Path) -> io::Result<()> {
    codevalanche_native_secret_store::private_acl::secure_private_path(path, path.is_dir())
        .map(|_| ())
        .map_err(|error| io::Error::new(io::ErrorKind::PermissionDenied, error.code()))
}
#[cfg(not(windows))]
fn private_acl(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(
        path,
        fs::Permissions::from_mode(if path.is_dir() { 0o700 } else { 0o600 }),
    )
}
#[cfg(windows)]
fn sync_directory(_path: &Path) -> io::Result<()> {
    Ok(())
}
#[cfg(not(windows))]
fn sync_directory(path: &Path) -> io::Result<()> {
    fs::File::open(path)?.sync_all()
}

#[cfg(test)]
#[test]
fn p12_save_keeps_local_settings_attributes_and_exact_newline() {
    use codevalanche_platform_core as platform;
    let root = std::env::temp_dir().join(format!("p12-settings-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let path = root.join("settings.json");
    let file = platform::create_hidden(&path).unwrap();
    drop(file);
    persist_document(&path, r#"{"theme":"dark"}"#, true).unwrap();
    let bytes = read_strict_document(&path).unwrap();
    assert_eq!(bytes, b"{\"theme\":\"dark\"}\n");
    assert_eq!(platform::hidden_attribute(&std::fs::metadata(&path).unwrap()), platform::WINDOWS.then_some(true));
    assert_eq!(std::fs::read_dir(root.join(".tmp-private")).unwrap().count(), 0);
    std::fs::remove_dir_all(root).unwrap();
}
