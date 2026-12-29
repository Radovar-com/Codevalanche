use crate::{storage, Context};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

/// How many times this app removed an account or signed one out. An open turn
/// reads its account from disk a few times a second only; this tells it, at its
/// next wake, that the account may be gone.
static WITHDRAWALS: AtomicU64 = AtomicU64::new(0);
pub fn withdrawals() -> u64 {
    WITHDRAWALS.load(Ordering::Acquire)
}
/// After the removal or the sign-out itself, so that whoever sees it reads the result.
pub(crate) fn withdrawn() {
    WITHDRAWALS.fetch_add(1, Ordering::AcqRel);
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Claude,
    Codex,
}
impl Provider {
    pub fn root(self, ctx: &Context) -> PathBuf {
        ctx.user_data.join(match self {
            Self::Claude => "claude-account-profiles",
            Self::Codex => "codex-account-profiles",
        })
    }
    pub fn driver(self) -> &'static str {
        match self {
            Self::Claude => "anthropic-cli",
            Self::Codex => "codex",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Codex => "Codex",
        }
    }
    /// The account home used by the application, independent of Codex history.
    pub fn home(self, ctx: &Context) -> Option<PathBuf> {
        if self == Self::Codex {
            let home = super::process::codex_account_home(ctx, None);
            return super::metadata_home::validate_source_home(ctx, &home).ok();
        }
        self.inherited_home(ctx)
    }
    /// The home a CLI command inherits when Codevalanche names none: the codex
    /// `login status`, `--with-access-token` and `logout` commands run in the
    /// server's own environment (`buildCodevalancheDesktopCodexCommandEnv`).
    pub fn inherited_home(self, ctx: &Context) -> Option<PathBuf> {
        if let Some(p) = ctx
            .env(match self {
                Self::Claude => "CLAUDE_CONFIG_DIR",
                Self::Codex => "CODEX_HOME",
            })
            .filter(|p| !crate::trim_ecma(p).is_empty())
        {
            let p = PathBuf::from(crate::trim_ecma(p));
            return p.is_absolute().then_some(p);
        }
        let root = if self == Self::Codex && cfg!(windows) {
            ctx.env("USERPROFILE").or_else(|| ctx.env("HOME"))
        } else {
            ctx.env("HOME").or_else(|| ctx.env("USERPROFILE"))
        }?;
        let root = PathBuf::from(root);
        root.is_absolute().then(|| {
            root.join(match self {
                Self::Claude => ".claude",
                Self::Codex => ".codex",
            })
        })
    }
}
pub fn valid_id(id: &str) -> bool {
    id.len() == 13
        && id.starts_with("acct_")
        && id[5..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub use codevalanche_local_ai::executable::plain_path;
pub fn directory(path: &Path) -> bool {
    plain_path(path) && fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}
pub fn connection_id(driver: &str, account: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!(
            "creator-provider-connection/v1 {driver} named {account}"
        ))
    )[..32]
        .to_string()
}
pub fn read(path: &Path) -> Option<Value> {
    storage::read_json(path).ok().flatten()
}
pub fn text(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}
fn jwt(token: &str) -> Option<Value> {
    let parts: Vec<_> = token.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    for part in &parts {
        if part.is_empty()
            || part.len() > 512 * 1024
            || !part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return None;
        }
        let bytes = URL_SAFE_NO_PAD.decode(part).ok()?;
        if URL_SAFE_NO_PAD.encode(bytes) != *part {
            return None;
        }
    }
    let header: Value =
        crate::json_compat::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).ok()?).ok()?;
    if !header.is_object() {
        return None;
    }
    let claims: Value =
        crate::json_compat::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).ok()?).ok()?;
    claims.is_object().then_some(claims)
}
fn bounded(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty() && s.len() <= max)
}
fn nullable(v: &Value) -> bool {
    v.is_null()
}
pub fn codex_identity(home: &Path, now_ms: i64) -> Option<Value> {
    let mut identity = inspect_codex_identity(home, now_ms)?;
    if identity["ready"] != true && identity["renewable"] != true {
        return None;
    }
    identity.as_object_mut()?.remove("ready");
    Some(identity)
}
pub fn codex_permission_reason(
    mode: u32,
    uid: u32,
    own_uid: Option<u32>,
    platform: &str,
) -> &'static str {
    if platform == "win32" {
        "ok"
    } else if mode & 0o077 != 0 {
        "group_or_other_accessible"
    } else if own_uid.is_some_and(|own| own != uid) {
        "not_owned_by_this_user"
    } else {
        "ok"
    }
}
pub fn codex_permission_error(home: &Path) -> Option<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let path = home.join("auth.json");
        super::claude::fingerprint(&path)?;
        let metadata = fs::metadata(&path).ok()?;
        let reason = codex_permission_reason(
            metadata.mode(),
            metadata.uid(),
            Some(unsafe { libc::getuid() }),
            "unix",
        );
        let file = path.display();
        return match reason{"group_or_other_accessible"=>Some(format!("{file} can be read by other accounts on this machine (mode {:04o}). Codevalanche refuses to load a subscription credential from a file that is not private to you. Fix it with: chmod 600 {file}",metadata.mode()&0o777)),"not_owned_by_this_user"=>Some(format!("{file} is owned by a different user account, so Codevalanche will not read a Codex credential from it. Sign in to Codex as the account you are running Codevalanche under, or hand the file back to yourself with: sudo chown \"$(id -un)\" {file}")),_=>None};
    }
    #[cfg(not(unix))]
    {
        let _ = home;
        None
    }
}
/// Structurally valid reconnect evidence is distinct from malformed credentials.
pub fn inspect_codex_identity(home: &Path, now_ms: i64) -> Option<Value> {
    inspect_codex_auth(&read(&home.join("auth.json"))?, now_ms)
}
/// `inspectCodevalancheDesktopCodexCliManagedAuth`'s state over the exact
/// bytes a caller also hashes (`JSON.parse(bytes.toString("utf8"))`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodexAuthState {
    Invalid,
    Unsupported,
    ReconnectRequired,
    Ready { account_id: String },
}
pub fn inspect_codex_auth_bytes(bytes: &[u8], now_ms: i64) -> CodexAuthState {
    let Ok(doc) = serde_json::from_str::<Value>(&String::from_utf8_lossy(bytes)) else {
        return CodexAuthState::Invalid;
    };
    if doc.is_object() && doc["auth_mode"] != "chatgpt" {
        return CodexAuthState::Unsupported;
    }
    match inspect_codex_auth(&doc, now_ms) {
        None => CodexAuthState::Invalid,
        Some(identity) if identity["ready"] == true => match identity["accountRef"].as_str() {
            Some(account) => CodexAuthState::Ready { account_id: account.to_owned() },
            None => CodexAuthState::Invalid,
        },
        Some(_) => CodexAuthState::ReconnectRequired,
    }
}
/// `inspectCodevalancheDesktopCodexCliManagedAuth` over a parsed document.
pub(crate) fn inspect_codex_auth(doc: &Value, now_ms: i64) -> Option<Value> {
    doc.as_object()?;
    // Keys newer Codex CLIs add are tolerated, as Codex itself does; every other
    // credential kind must still be absent and the four tokens stay strict.
    if doc["auth_mode"] != "chatgpt"
        || ![
            "OPENAI_API_KEY",
            "agent_identity",
            "personal_access_token",
            "bedrock_api_key",
            "bedrock_access_keys",
        ]
        .iter()
        .all(|k| nullable(&doc[*k]))
    {
        return None;
    }
    if !doc["last_refresh"].is_null()
        && doc["last_refresh"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .is_none()
    {
        return None;
    }
    doc["tokens"].as_object()?;
    let id = jwt(bounded(&doc["tokens"]["id_token"], 512 * 1024)?)?;
    let access = jwt(bounded(&doc["tokens"]["access_token"], 512 * 1024)?)?;
    let refresh = bounded(&doc["tokens"]["refresh_token"], 512 * 1024)?;
    let account = bounded(&doc["tokens"]["account_id"], 256)?;
    let mut identities = Vec::new();
    for claims in [&id, &access] {
        let auth = &claims["https://api.openai.com/auth"];
        let account_id = bounded(&auth["chatgpt_account_id"], 256)?;
        let user = bounded(auth.get("chatgpt_user_id").unwrap_or(&auth["user_id"]), 512)?;
        let subject = if claims["sub"].is_null() {
            None
        } else {
            Some(bounded(&claims["sub"], 512)?)
        };
        let plan = if auth["chatgpt_plan_type"].is_null() {
            None
        } else {
            Some(bounded(&auth["chatgpt_plan_type"], 128)?)
        };
        identities.push((account_id, user, subject, plan));
    }
    let a = identities[0];
    let b = identities[1];
    if a.0 != account
        || b.0 != account
        || a.1 != b.1
        || (a.2.is_some() && b.2.is_some() && a.2 != b.2)
        || (a.3.is_some() && b.3.is_some() && a.3 != b.3)
    {
        return None;
    }
    let seconds = access["exp"].as_f64().filter(|value| {
        value.is_finite() && value.fract() == 0.0 && *value > 0.0 && *value <= 9_007_199_254_740.0
    });
    let expires = seconds.and_then(|seconds| (seconds as i64).checked_mul(1000));
    let ready = expires.is_some_and(|expires| expires > now_ms);
    let renewable = expires.is_some_and(|expires| expires <= now_ms)
        && !refresh.starts_with("codevalanche-disabled-refresh-");
    Some(
        json!({"accountRef":account,"email":text(&id["email"]).map(|s|s.to_lowercase()),"planTier":b.3.or(a.3),"renewable":renewable,"ready":ready}),
    )
}
pub fn list(ctx: &Context, provider: Provider) -> Vec<Value> {
    profile_rows(ctx, provider, false)
}

/// Retain detached identities only for the dispatch guard. If the last
/// matching profile was removed the guard must still deny it, never fall
/// through to the primary slot. A live match always takes precedence.
#[cfg(feature = "local-ai")]
pub(crate) fn guard_rows(ctx: &Context, provider: Provider) -> Vec<Value> {
    profile_rows(ctx, provider, true)
}

fn profile_rows(ctx: &Context, provider: Provider, for_guard: bool) -> Vec<Value> {
    let root = provider.root(ctx);
    if !directory(&root) {
        return Vec::new();
    }
    let mut entries: Vec<_> = fs::read_dir(&root)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|s| valid_id(s))
        .collect();
    entries.sort();
    #[cfg(feature = "local-ai")]
    if provider == Provider::Codex {
        use crate::configured::{identity::Env, managed};
        let env = Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
        if let Some(policy) = managed::read_policy_for_runs(&env) {
            let detached = |id: &String| {
                let key = format!("profile:codex:{id}");
                policy.iter().any(|row| row.detached && row.source_key == key)
            };
            if for_guard {
                entries.sort_by_key(detached);
            } else {
                entries.retain(|id| !detached(id));
            }
        }
    }
    #[cfg(not(feature = "local-ai"))]
    let _ = for_guard;
    entries.into_iter().filter_map(|id|{
  let home=root.join(&id);if !directory(&home){return None;}
  let identity=match provider{Provider::Claude=>{let meta=read(&home.join(".claude.json"));meta.and_then(|v|text(&v["oauthAccount"]["emailAddress"])).map(|s|json!({"accountRef":s.to_lowercase()}))},Provider::Codex=>codex_identity(&home,ctx.now_ms)};
  let account=identity.as_ref().and_then(|v|text(&v["accountRef"]));
  let alias=["codevalanche-profile.json","creator-profile.json"].into_iter().find_map(|file|read(&home.join(file)).and_then(|v|text(&v["alias"]))).or_else(||identity.as_ref().and_then(|v|text(&v["email"]))).or_else(||account.clone()).unwrap_or_else(||id.clone());
  let mut row=json!({"profileId":id,"alias":alias,"accountRef":account,"connectionId":account.as_ref().map(|a|connection_id(provider.driver(),a))});
  match provider{Provider::Claude=>{let status=super::claude::detect(ctx,&home);row["credentialPresent"]=json!(status.present);row["verificationState"]=json!(status.state);row["signedIn"]=json!(status.signed_in());},Provider::Codex=>{row["email"]=identity.as_ref().map(|v|v["email"].clone()).unwrap_or(Value::Null);row["planTier"]=identity.as_ref().map(|v|v["planTier"].clone()).unwrap_or(Value::Null);row["signedIn"]=json!(account.is_some());}}
  Some(row)
 }).collect()
}
pub fn capacity(ctx: &Context, provider: Provider, profiles: usize) -> Value {
    let default = match provider {
        Provider::Claude => provider.home(ctx).is_some_and(|home| super::claude::detect(ctx, &home).present),
        Provider::Codex => crate::configured::authentication::codex_primary_present(ctx),
    };
    let api = ctx
        .env(match provider {
            Provider::Claude => "ANTHROPIC_API_KEY",
            Provider::Codex => "OPENAI_API_KEY",
        })
        .is_some_and(|s| !crate::trim_ecma(s).is_empty());
    let count = profiles + usize::from(default) + usize::from(api);
    json!({"connectionCount":count,"limit":10,"atLimit":count>=10,"canAdd":count<10})
}
pub fn remove(ctx: &Context, provider: Provider, id: &str) -> bool {
    if !valid_id(id) {
        return false;
    }
    let path = provider.root(ctx).join(id);
    if !directory(&provider.root(ctx)) || !directory(&path) {
        return false;
    }
    let removed = fs::remove_dir_all(path).is_ok();
    // A removal that failed half way may have taken the login all the same.
    withdrawn();
    removed
}
pub fn alias(ctx: &Context, provider: Provider, id: &str, value: &str) -> bool {
    if !valid_id(id) {
        return false;
    }
    let home = provider.root(ctx).join(id);
    if !directory(&home) {
        return false;
    }
    let mut units = 0;
    let trimmed = crate::trim_ecma(value)
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 64
        })
        .collect::<String>();
    if trimmed.is_empty() {
        return false;
    }
    let mut bytes = serde_json::to_vec(&json!({"alias":trimmed})).expect("JSON");
    bytes.push(b'\n');
    storage::write_bytes_atomic(&home.join("codevalanche-profile.json"), &bytes).is_ok()
}

#[cfg(test)]
mod newer_codex_auth_fields {
    use super::*;

    fn jwt(claims: Value) -> String {
        let part = |value: &Value| URL_SAFE_NO_PAD.encode(serde_json::to_vec(value).unwrap());
        format!("{}.{}.c2ln", part(&json!({"alg":"none"})), part(&claims))
    }
    fn document(extra: Value, token_extra: Value) -> Vec<u8> {
        let auth = json!({"chatgpt_account_id":"acct-1","chatgpt_user_id":"user-1","chatgpt_plan_type":"pro"});
        let mut doc = json!({"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{
            "id_token":jwt(json!({"sub":"sub-1","https://api.openai.com/auth":auth})),
            "access_token":jwt(json!({"sub":"sub-1","exp":4_000_000_000_i64,"https://api.openai.com/auth":auth})),
            "refresh_token":"refresh-1","account_id":"acct-1"},"last_refresh":"2026-10-30T08:00:00Z"});
        for (k, v) in extra.as_object().unwrap() { doc[k] = v.clone(); }
        for (k, v) in token_extra.as_object().unwrap() { doc["tokens"][k] = v.clone(); }
        serde_json::to_vec(&doc).unwrap()
    }

    // Owner, 30 Oct 2026: current Codex CLIs write these fields and 1.1.1 read the file as unreadable.
    #[test]
    fn current_codex_fields_are_a_ready_sign_in() {
        let bytes = document(json!({"bedrock_access_keys":null,"some_future_field":{"kept":true}}),
            json!({"oauth_provenance":{"issuer":"https://auth.openai.com"},"login_owner_id":"login-1"}));
        assert_eq!(inspect_codex_auth_bytes(&bytes, 1_800_000_000_000), CodexAuthState::Ready { account_id: "acct-1".into() });
    }

    #[test]
    fn another_credential_kind_is_still_refused() {
        let bytes = document(json!({"bedrock_access_keys":{"access_key_id":"x"}}), json!({}));
        assert_eq!(inspect_codex_auth_bytes(&bytes, 1_800_000_000_000), CodexAuthState::Invalid);
    }

    #[test]
    fn an_api_key_beside_the_chatgpt_sign_in_is_refused() {
        let bytes = document(json!({"OPENAI_API_KEY":"sk-x"}), json!({}));
        assert_eq!(inspect_codex_auth_bytes(&bytes, 1_800_000_000_000), CodexAuthState::Invalid);
    }

    #[test]
    fn a_personal_access_token_beside_the_chatgpt_sign_in_is_refused() {
        let bytes = document(json!({"personal_access_token":"pat"}), json!({}));
        assert_eq!(inspect_codex_auth_bytes(&bytes, 1_800_000_000_000), CodexAuthState::Invalid);
    }

    #[test]
    fn a_sign_in_without_its_refresh_token_is_refused() {
        let mut doc: Value = serde_json::from_slice(&document(json!({}), json!({}))).unwrap();
        assert!(doc["tokens"].as_object_mut().unwrap().remove("refresh_token").is_some());
        let bytes = serde_json::to_vec(&doc).unwrap();
        assert_eq!(inspect_codex_auth_bytes(&bytes, 1_800_000_000_000), CodexAuthState::Invalid);
    }

    #[test]
    fn the_other_credential_kinds_and_a_malformed_refresh_date_are_refused() {
        for extra in [json!({"agent_identity":{"id":"x"}}), json!({"bedrock_api_key":"x"}), json!({"last_refresh":"ieri"})] {
            let bytes = document(extra.clone(), json!({}));
            assert_eq!(inspect_codex_auth_bytes(&bytes, 1_800_000_000_000), CodexAuthState::Invalid, "{extra}");
        }
    }
}
