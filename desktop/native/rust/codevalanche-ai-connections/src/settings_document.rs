//! Adapts the native Settings snapshot to the AI Connections JSON boundary.
use crate::{Context, json_compat};
use codevalanche_settings_domain::{SettingsEnvironment, SettingsSnapshot, SettingsSource, SettingsStore};
use serde_json::Value;
use std::path::Path;

pub(crate) use codevalanche_settings_domain::SettingsReadError as ReadError;

const EXPLICIT_PATH: &str = "CODEVALANCHE_DESKTOP_SETTINGS_PATH";
#[cfg(feature = "local-ai")]
const USER_DATA: &str = "CODEVALANCHE_DESKTOP_USER_DATA_DIR";
const PACKAGED_RESOURCES: &str = "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH";

pub(crate) struct Snapshot(SettingsSnapshot);

impl Snapshot {
    pub(crate) fn is_from_file(&self) -> bool {
        self.0.source == SettingsSource::File
    }

    pub(crate) fn value(&self) -> Value {
        json_compat::from_host(&self.0.settings.to_serde_lossy())
    }

    #[cfg(feature = "local-ai")]
    pub(crate) fn revision(&self) -> &str {
        &self.0.revision
    }
}

pub(crate) fn environment(ctx: &Context) -> Option<SettingsEnvironment> {
    if !ctx.user_data.is_absolute() {
        return None;
    }
    let mut environment = SettingsEnvironment::user_data(&ctx.user_data);
    if let Some(path) = ctx.env(EXPLICIT_PATH) {
        let path = crate::trim_ecma(path);
        if !Path::new(path).is_absolute() {
            return None;
        }
        environment.values.insert(EXPLICIT_PATH.into(), path.into());
    }
    if let Some(path) = ctx.env(PACKAGED_RESOURCES) {
        environment.values.insert(PACKAGED_RESOURCES.into(), path.into());
    }
    Some(environment)
}

#[cfg(test)]
pub(crate) fn path(ctx: &Context) -> Option<std::path::PathBuf> {
    environment(ctx)?.settings_path()
}

pub(crate) fn read(ctx: &Context) -> Result<Snapshot, ReadError> {
    let environment = environment(ctx).ok_or(ReadError::Unavailable)?;
    SettingsStore::new(environment).read_strict().map(Snapshot)
}

#[cfg(feature = "local-ai")]
pub(crate) fn read_declared_file(ctx: &Context) -> Option<Value> {
    if ctx.env(EXPLICIT_PATH).is_none() {
        let declared = ctx.env(USER_DATA).map(crate::trim_ecma).map(Path::new)?;
        if declared != ctx.user_data.as_path() {
            return None;
        }
    }
    let snapshot = read(ctx).ok()?;
    snapshot.is_from_file().then(|| snapshot.value())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
    use std::{fs, sync::Arc};

    struct Inert;
    impl HttpTransport for Inert {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("a settings document must not open a transport")
        }
    }
    impl SecretCustody for Inert {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            panic!("a settings document does not encrypt credentials")
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            panic!("a settings document does not decrypt credentials")
        }
    }

    pub(crate) fn profile() -> (tempfile::TempDir, Context) {
        let test_root = std::env::var_os("FN3_TEST_ROOT").expect("owned test root");
        let temp = tempfile::tempdir_in(test_root).unwrap();
        let home = temp.path().to_path_buf();
        let env = [(
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            home.to_str().unwrap().into(),
        )]
        .into();
        let ctx = Context::new(
            home,
            env,
            1_800_000_000_000,
            Arc::new(Inert),
            Arc::new(Inert),
        )
        .unwrap();
        (temp, ctx)
    }

    #[test]
    fn declared_settings_distinguish_first_run_from_missing_override_and_corrupt_file() {
        let (_temp, mut ctx) = profile();
        let canonical = path(&ctx).unwrap();
        assert!(!read(&ctx).unwrap().is_from_file());
        assert!(!canonical.exists());

        let explicit = ctx.user_data.join("named.json");
        ctx.env
            .insert(EXPLICIT_PATH.into(), explicit.to_str().unwrap().into());
        assert!(matches!(read(&ctx), Err(ReadError::Missing)));
        assert!(!explicit.exists());
        assert!(!canonical.exists());

        let raw = r#"{"schemaVersion":"1.0.0","providers":[{"providerId":"codevalanche-local","enabled":true}],"fixture":{"$serde_json::private::Number":"9007199254740993"}}"#;
        fs::write(&canonical, b"{ignored").unwrap();
        fs::write(&explicit, raw).unwrap();
        let snapshot = read(&ctx).unwrap();
        assert!(snapshot.is_from_file());
        let value = snapshot.value();
        assert!(value["providers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["providerId"] == "creator-local" && row["enabled"] == true));
        assert_eq!(
            value["fixture"]["$serde_json::private::Number"],
            "9007199254740993"
        );
        assert_eq!(fs::read_to_string(&explicit).unwrap(), raw);

        fs::write(&explicit, b"{broken").unwrap();
        assert!(matches!(read(&ctx), Err(ReadError::Corrupt)));
        assert_eq!(fs::read(&explicit).unwrap(), b"{broken");
        assert_eq!(fs::read(&canonical).unwrap(), b"{ignored");

        ctx.env.insert(EXPLICIT_PATH.into(), "relative.json".into());
        assert!(matches!(read(&ctx), Err(ReadError::Unavailable)));
        assert_eq!(fs::read(&canonical).unwrap(), b"{ignored");
    }
}
