//! Debug-only playlist service. All account answers stay in this process.
use super::{admission, broker, custody, AccountAuthority, SessionCookieJar};
use crate::{playlist_mode, proxy::cookies::now_ms};
use codevalanche_desktop_domain_api::settings::{SettingsEnvironment, SettingsSource, SettingsStore};
use codevalanche_fs_journal::atomic::{create_new_file, create_new_handle};
use serde_json::json;
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

const SUBJECT: &str = "00000000-0000-4000-8000-000000000003";
const SERVER: &str = "https://idle.example.invalid";
const ERROR: &str = "isolated_account_probe_required";

fn run_root(id: &str) -> Option<PathBuf> {
    let suffix = id.strip_prefix("idle-")?;
    let nonce = uuid::Uuid::parse_str(suffix).ok()?;
    if nonce.to_string() != suffix {
        return None;
    }
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).parent()?.parent()?;
    Some(repo.join(".creator").join("idle-probe").join(id))
}

/// This binary only launches against a fresh directory made by the runner.
pub fn isolated_launch() -> bool {
    let args: Vec<_> = env::args().collect();
    let Some(app_data) = env::var_os("APPDATA").map(PathBuf::from) else { return false };
    let Ok(Some(mode)) = playlist_mode::config::parse(&args, app_data, false) else { return false };
    let Some(root) = run_root(&mode.run_id) else { return false };
    let home = root.join("home");
    let fresh = mode.root == root.join("roaming").join(playlist_mode::config::PROFILE_NAME)
        && mode.cdp_port != 0 && !mode.root.exists()
        && [
            ("USERPROFILE", home.clone()),
            ("HOME", home.clone()),
            ("LOCALAPPDATA", home.join("AppData").join("Local")),
            ("CODEX_HOME", home.join(".codex")),
            ("CLAUDE_CONFIG_DIR", home.join(".claude")),
            ("GEMINI_CLI_HOME", home.clone()),
            ("KIMI_CODE_HOME", home.join(".kimi-code")),
            ("ZCODE_DATA_BASE_DIR", home.join(".zcode")),
            ("ZCODE_STORAGE_DIR", home.join(".zcode").join("storage")),
            ("GH_CONFIG_DIR", home.join("gh")),
            ("CODEVALANCHE_DESKTOP_AUTH_CONFIG_PATH", root.join("auth.json")),
        ].into_iter().all(|(name, path)| env::var_os(name).map(PathBuf::from) == Some(path));
    if !fresh || fs::create_dir(&mode.root).is_err() || fs::create_dir(&mode.profile).is_err() {
        return false;
    }
    // Seed only this newly created fixture. A Settings PUT would merge the
    // first-run defaults and change the input document used for the baseline.
    let environment = SettingsEnvironment::user_data(&mode.profile);
    let Some(path) = environment.settings_path() else { return false };
    let settings = json!({
        "schemaVersion":"1.0.0", "providers":[], "defaultModelId":null, "companion":{"enabled":false}
    });
    let choice = json!({"version":1,"choice":"account"});
    create_new_file(&path, settings.to_string().as_bytes()).is_ok()
        && SettingsStore::new(environment).read_strict().is_ok_and(|snapshot| {
            snapshot.source == SettingsSource::File && snapshot.settings["companion"]["enabled"] == false
        })
        && create_new_file(&mode.profile.join("account-entry-choice.json"), choice.to_string().as_bytes()).is_ok()
        && create_new_file(&root.join("started"), &[]).is_ok()
}

pub fn enabled() -> bool {
    playlist_mode::current().is_some_and(|m| run_root(&m.run_id).is_some_and(|root| {
        m.root == root.join("roaming").join(playlist_mode::config::PROFILE_NAME) && root.join("started").is_file()
    }))
}

struct LocalAccount(PathBuf);

/// Keep inventory and model discovery local even when a catalog refresh is due.
pub(crate) struct OfflineProviders;

impl codevalanche_ai_connections::HttpTransport for OfflineProviders {
    fn execute(
        &self,
        _: codevalanche_ai_connections::HttpRequest,
    ) -> Result<codevalanche_ai_connections::HttpResponse, codevalanche_ai_connections::TransportError> {
        Err(codevalanche_ai_connections::TransportError::Upstream)
    }
}

impl custody::AccountService for LocalAccount {
    fn send(&self, req: &custody::ServiceRequest<'_>) -> Result<custody::ServiceResponse, ()> {
        if req.url != "https://idle.example.invalid/functions/v1/codevalanche-account"
            || req.bearer != "fixture" || req.method != "GET"
        {
            return Err(());
        }
        let refused = self.0.join("revoke").exists();
        std::thread::sleep(Duration::from_millis(200));
        let body = if refused {
            json!({"code":"session_revoked"})
        } else {
            json!({"sub":SUBJECT, "id":SUBJECT, "email":"fixture@example.invalid", "email_verified":true,
                "display_name":"Fixture", "session_id":"00000000-0000-4000-8000-000000000004"})
        };
        Ok(custody::ServiceResponse {
            status: if refused { 401 } else { 200 },
            content_type: Some("application/json".into()),
            retry_after: None,
            body: body.to_string().into_bytes(),
        })
    }
}

/// Exercise the normal grant, cookie, ingress and account code against one local answerer.
pub(super) fn prepare(mut authority: AccountAuthority, jar: &Arc<SessionCookieJar>) -> Result<AccountAuthority, &'static str> {
    let mode = playlist_mode::current().filter(|_| enabled()).ok_or(ERROR)?;
    let config = &authority.config;
    if config.value("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(Path::new) != Some(mode.profile.as_path())
        || config.value("CODEVALANCHE_SUPABASE_URL") != Some(SERVER)
        || config.value("CODEVALANCHE_OIDC_ISSUER_URL") != Some(SERVER)
        || !config.supabase || !config.accounts_oidc
    {
        return Err(ERROR);
    }
    let control = mode.root.join("control");
    let store = custody::SupabaseCustody::realtime(
        custody::ServiceConfig::from_values(&config.values), Arc::new(LocalAccount(control.clone())),
    );
    authority.broker = broker::NativeBroker::from_config(config, Some(store.clone()));
    authority.custody = Some(store.clone());
    let reference = store.remember_refresh(Some("fixture"), &json!(7200)).ok_or(ERROR)?;
    let body = json!({"flow":"refresh","refreshReference":reference,"expectedSubject":SUBJECT});
    let (_, admitted) = admission::admit_online(&store, &authority, &body, &|| now_ms() as i64);
    let key = admitted["user"]["sourceVersion"].as_str().ok_or(ERROR)?.to_owned();
    let grant = admitted["grantCode"].as_str().ok_or(ERROR)?;
    let issued = admission::redeem_grant(&authority, grant, now_ms() as i64).map_err(|_| ERROR)?;
    if !jar.adopt_set_cookie(&issued.set_cookie, now_ms()) {
        return Err(ERROR);
    }
    let mut out = create_new_handle(&control.join("traffic.jsonl")).map_err(|_| ERROR)?;
    std::thread::Builder::new().name("idle-probe".into()).spawn(move || {
        let start = Instant::now();
        loop {
            let frame = json!({
                "ms": start.elapsed().as_millis(), "at": now_ms(), "held": store.present(&key, SUBJECT),
                "traffic": store.traffic.snapshot()
            });
            if writeln!(out, "{frame}").is_err() { break }
            std::thread::sleep(Duration::from_secs(1));
        }
    }).map_err(|_| ERROR)?;
    Ok(authority)
}
