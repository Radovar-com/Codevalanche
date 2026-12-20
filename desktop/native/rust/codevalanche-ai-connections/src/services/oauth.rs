use super::*;
use crate::{transport::FiniteReads, Cancellation};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Condvar,
    },
    time::{Duration, Instant},
};
mod http;
pub(crate) use http::{request, request_cancellable};
use http::{discovery_challenge, json_get};
#[path = "oauth_status.rs"]
mod status;

#[derive(Clone)]
pub struct ConnectorDefinition {
    pub id: String,
    pub name: String,
    pub resource_url: String,
    pub icon_id: String,
    pub source_label: String,
}
pub(crate) struct Pending {
    profile: PathBuf,
    connector: String,
    expires: i64,
    retired: AtomicBool,
    retirement: Mutex<String>,
    result: Mutex<Option<(Value, i64)>>,
    changed: Condvar,
    #[cfg(test)]
    waiting: Mutex<Option<std::sync::mpsc::Sender<wait_tests::Event>>>,
}
fn event(c: &Context, id: &str, step: &str, outcome: &str, status: Option<&str>) {
    // Only closed event fields reach this log. Never credentials, URLs, codes,
    // response bodies, verifiers, client IDs or raw errors.
    let path = c.user_data.join("logs/connectors.log");
    let lock = lock_for(&path);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut row = json!({"time":stamp(c.now_ms),"connector":id,"step":step,"outcome":outcome});
    if let Some(status) = status {
        row["status"] = status.into()
    }
    let mut line = crate::json_compat::to_vec(&row).expect("serializable connector event");
    line.push(b'\n');
    let write = (|| -> Result<(), String> {
        let mut previous = crate::storage::read_bytes(&path, 20 * 1024 * 1024)?.unwrap_or_default();
        if previous.len() + line.len() > 20 * 1024 * 1024 {
            for n in (1..=4).rev() {
                let source = if n == 1 {
                    path.clone()
                } else {
                    path.with_file_name(format!("connectors.log.{}", n - 1))
                };
                let destination = path.with_file_name(format!("connectors.log.{n}"));
                if crate::storage::read_bytes(&source, 20 * 1024 * 1024)?.is_some() {
                    remove_file(&destination)?;
                    codevalanche_fs_journal::atomic::move_entry(&source, &destination).map_err(|_| "profile_write_failed")?;
                }
            }
            previous.clear();
        }
        previous.extend(line);
        crate::storage::write_bytes_atomic(&path, &previous)
    })();
    let _ = write;
}
#[cfg(test)]
#[path = "wait_tests.rs"]
mod wait_tests;
#[cfg(test)]
mod contract_tests;

impl Pending {
    fn locked_result(&self) -> std::sync::MutexGuard<'_, Option<(Value, i64)>> {
        // Writers replace the entire Option with a fully constructed reply.
        // Unwinding cannot leave a partial value. Keep the first published reply.
        self.result.lock().unwrap_or_else(|poison| {
            self.result.clear_poison();
            poison.into_inner()
        })
    }

    // Dropping one long poll only releases this reader. The callback and any
    // other readers still own the session until explicit cancel or expiry.
    fn wait(&self, now_ms: i64, gone: Option<&AtomicBool>) -> Value {
        let budget = self.expires.saturating_sub(now_ms).clamp(0, 25_000);
        let deadline = Instant::now() + Duration::from_millis(budget as u64);
        let mut result = self.locked_result();
        while result.is_none() && !gone.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            // The ingress flag has no notification channel. Unlinked callers
            // still sleep until notification or the original deadline.
            let slice = if gone.is_some() {
                left.min(Duration::from_millis(100))
            } else {
                left
            };
            #[cfg(test)]
            if let Some(tx) = self.waiting.lock().ok().and_then(|mut slot| slot.take()) {
                let _ = tx.send(wait_tests::Event::Waiting);
            }
            result = self
                .changed
                .wait_timeout(result, slice)
                .unwrap_or_else(|poison| {
                    self.result.clear_poison();
                    poison.into_inner()
                })
                .0;
        }
        result
            .as_ref()
            .map(|(value, _)| value.clone())
            .unwrap_or_else(|| json!({"state":"pending","connectorId":self.connector}))
    }

    fn finish(&self, v: Value, now: i64) {
        let mut r = self.locked_result();
        if r.is_none() {
            *r = Some((v, now));
            self.changed.notify_all()
        }
    }
    fn retire(&self, reason: &str, now: i64) {
        self.retired.store(true, Ordering::Release);
        *self.retirement.lock().unwrap() = reason.into();
        self.failed("cancelled", now)
    }
    fn failed(&self, error: &str, now: i64) {
        self.finish(
            json!({"state":"failed","connectorId":self.connector,"error":error}),
            now,
        )
    }
}
pub(crate) fn endpoint_allowed(endpoint: &str, resource: &str) -> bool {
    let Ok(e) = url::Url::parse(endpoint) else {
        return false;
    };
    let Ok(r) = url::Url::parse(resource) else {
        return false;
    };
    if !e.username().is_empty() || e.password().is_some() {
        return false;
    }
    let local = |u: &url::Url| {
        matches!(
            u.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
        )
    };
    e.scheme() == "https" || e.scheme() == "http" && r.scheme() == "http" && local(&e) && local(&r)
}
pub(crate) fn same_resource(a: &str, b: &str) -> bool {
    let normalize = |s: &str| -> Option<String> {
        let u = url::Url::parse(s).ok()?;
        if u.query().is_some()
            || u.fragment().is_some()
            || !u.username().is_empty()
            || u.password().is_some()
        {
            return None;
        }
        Some(format!(
            "{}{}",
            u.origin().ascii_serialization(),
            u.path().trim_end_matches('/')
        ))
    };
    normalize(a).zip(normalize(b)).is_some_and(|(a, b)| a == b)
}
fn random(n: usize) -> String {
    let mut b = vec![0; n];
    rand::rngs::OsRng.fill_bytes(&mut b);
    URL_SAFE_NO_PAD.encode(b)
}
fn challenge(header: &str, key: &str) -> Option<String> {
    let trimmed = header.trim_start();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("bearer")
        || lower
            .as_bytes()
            .get(6)
            .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
    {
        return None;
    }
    let i = lower.find(key)? + key.len();
    let s = trimmed[i..].trim_start().strip_prefix('=')?.trim_start();
    if let Some(s) = s.strip_prefix('"') {
        Some(s.split('"').next()?.into())
    } else {
        Some(
            s.split(|c: char| c == ',' || c.is_whitespace())
                .next()?
                .into(),
        )
    }
}
struct Discovery {
    resource: String,
    server: Value,
    scopes: Vec<String>,
}
fn string_list(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned))
        .collect()
}
fn discover(c: &Context, d: &ConnectorDefinition, cancel: &Cancellation) -> Result<Discovery, String> {
    if !endpoint_allowed(&d.resource_url, &d.resource_url) {
        return Err("insecure_endpoint".into());
    }
    let reads = FiniteReads::new(c.transport.clone(), Duration::from_secs(20), cancel.clone());
    let auth_header = discovery_challenge(c, &d.resource_url, cancel)?;
    let metadata = challenge(&auth_header, "resource_metadata");
    let scope = challenge(&auth_header, "scope");
    let u = url::Url::parse(&d.resource_url).map_err(|_| "discovery_failed")?;
    let origin = u.origin().ascii_serialization();
    let path = if u.path() == "/" { "" } else { u.path() };
    let mut urls = Vec::new();
    if let Some(m) = metadata {
        if !endpoint_allowed(&m, &d.resource_url) {
            return Err("insecure_endpoint".into());
        }
        urls.push(m)
    }
    urls.push(format!(
        "{origin}/.well-known/oauth-protected-resource{path}"
    ));
    if !path.is_empty() {
        urls.push(format!("{origin}/.well-known/oauth-protected-resource"))
    }
    // A server can advertise either default location as its challenge.
    let mut seen = std::collections::BTreeSet::new();
    let resource = urls
        .iter()
        .filter(|url| seen.insert(url.as_str()))
        .filter_map(|u| json_get(c, &reads, u))
        .find(|v| v["resource"].is_string() && !string_list(&v["authorization_servers"]).is_empty())
        .ok_or("discovery_failed")?;
    if !same_resource(text(&resource["resource"]), &d.resource_url) {
        return Err("discovery_failed".into());
    }
    let issuer = string_list(&resource["authorization_servers"])[0].clone();
    if !endpoint_allowed(&issuer, &d.resource_url) {
        return Err("insecure_endpoint".into());
    }
    let i = url::Url::parse(&issuer).map_err(|_| "discovery_failed")?;
    let origin = i.origin().ascii_serialization();
    let path = i.path().trim_end_matches('/');
    let mut urls = vec![
        format!("{origin}/.well-known/oauth-authorization-server{path}"),
        format!("{origin}/.well-known/openid-configuration{path}"),
    ];
    if !path.is_empty() {
        urls.push(format!("{origin}{path}/.well-known/openid-configuration"))
    }
    let server = urls
        .iter()
        .filter_map(|u| json_get(c, &reads, u))
        .find(|v| {
            text(&v["issuer"]).trim_end_matches('/') == issuer.trim_end_matches('/')
                && v["authorization_endpoint"].is_string()
                && v["token_endpoint"].is_string()
        })
        .ok_or("discovery_failed")?;
    for key in [
        "authorization_endpoint",
        "token_endpoint",
        "registration_endpoint",
        "revocation_endpoint",
    ] {
        if let Some(s) = server[key].as_str() {
            if !endpoint_allowed(s, &d.resource_url) {
                return Err("insecure_endpoint".into());
            }
        }
    }
    let response_types = string_list(&server["response_types_supported"]);
    if !string_list(&server["code_challenge_methods_supported"])
        .iter()
        .any(|s| s == "S256")
        || !server["registration_endpoint"].is_string()
        || !response_types.is_empty() && !response_types.iter().any(|s| s == "code")
    {
        return Err("not_supported".into());
    }
    let mut scopes = scope
        .map(|s| s.split_whitespace().map(str::to_owned).collect())
        .unwrap_or_else(|| string_list(&resource["scopes_supported"]));
    if string_list(&server["scopes_supported"])
        .iter()
        .any(|s| s == "offline_access")
        && !scopes.iter().any(|s| s == "offline_access")
    {
        scopes.push("offline_access".into())
    }
    Ok(Discovery {
        resource: text(&resource["resource"]).into(),
        server,
        scopes,
    })
}
fn register(c: &Context, d: &Discovery, redirect: &str) -> Result<Value, String> {
    let methods = string_list(&d.server["token_endpoint_auth_methods_supported"]);
    let requested = ["none", "client_secret_basic", "client_secret_post"]
        .into_iter()
        .find(|m| methods.iter().any(|s| s == m))
        .unwrap_or("client_secret_basic");
    let mut body = json!({"client_name":"Codevalanche","application_type":"native","redirect_uris":[redirect],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":requested});
    if !d.scopes.is_empty() {
        body["scope"] = d.scopes.join(" ").into()
    }
    let r = request(
        c,
        "POST",
        text(&d.server["registration_endpoint"]),
        BTreeMap::from([
            ("content-type".into(), "application/json".into()),
            ("accept".into(), "application/json".into()),
        ]),
        crate::json_compat::to_vec(&body).expect("serializable registration request"),
        20000,
        "identity_admin",
    )
    .map_err(|_| "registration_failed")?;
    let v: Value = crate::json_compat::from_slice(&r.body).map_err(|_| "registration_failed")?;
    if !(200..300).contains(&r.status) || text(&v["client_id"]).trim().is_empty() {
        return Err("registration_failed".into());
    }
    let secret = v["client_secret"].as_str().filter(|s| !s.trim().is_empty());
    let answered = text(&v["token_endpoint_auth_method"]);
    let method = if ["none", "client_secret_basic", "client_secret_post"].contains(&answered) {
        answered
    } else if secret.is_some() {
        if requested == "none" {
            "client_secret_basic"
        } else {
            requested
        }
    } else {
        "none"
    };
    if method != "none" && secret.is_none() {
        return Err("registration_failed".into());
    }
    Ok(
        json!({"clientId":text(&v["client_id"]).trim(),"clientSecret":if method=="none"{None}else{secret},"tokenEndpointAuthMethod":method,"tokenEndpoint":d.server["token_endpoint"]}),
    )
}
fn authenticate(
    client: &Value,
    form: &mut url::form_urlencoded::Serializer<String>,
) -> BTreeMap<String, String> {
    let mut headers = BTreeMap::new();
    let id = text(&client["clientId"]);
    let secret = text(&client["clientSecret"]);
    let method = text(&client["tokenEndpointAuthMethod"]);
    if method == "client_secret_basic" && !secret.is_empty() {
        let encode =
            |s: &str| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>();
        headers.insert(
            "authorization".into(),
            format!(
                "Basic {}",
                STANDARD.encode(format!("{}:{}", encode(id), encode(secret)))
            ),
        );
    } else {
        form.append_pair("client_id", id);
        if method == "client_secret_post" && !secret.is_empty() {
            form.append_pair("client_secret", secret);
        }
    }
    headers
}
fn token(
    c: &Context,
    client: &Value,
    pairs: &[(&str, &str)],
    refresh: bool,
) -> Result<Value, String> {
    token_cancellable(c, client, pairs, refresh, None)
}
fn token_cancellable(
    c: &Context,
    client: &Value,
    pairs: &[(&str, &str)],
    refresh: bool,
    cancel: Option<&crate::Cancellation>,
) -> Result<Value, String> {
    let mut form = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        if *k == "resource" && client["tokenEndpoint"] == "https://oauth2.googleapis.com/token" { continue; }
        form.append_pair(k, v);
    }
    let mut headers = authenticate(client, &mut form);
    headers.insert(
        "content-type".into(),
        "application/x-www-form-urlencoded".into(),
    );
    headers.insert("accept".into(), "application/json".into());
    let failure = if refresh {
        "refresh_unavailable"
    } else {
        "token_exchange_failed"
    };
    let body = form.finish().into_bytes();
    let request = http::input(
        c,
        "POST",
        text(&client["tokenEndpoint"]),
        headers,
        body,
        20000,
        "identity_admin",
    );
    let r = http::send(c, request, cancel)
        .map_err(|e| {
            if e == "request_cancelled" {
                e
            } else {
                failure.into()
            }
        })?;
    let body: Value = crate::json_compat::from_slice(&r.body).unwrap_or(Value::Null);
    if !(200..300).contains(&r.status) {
        if refresh
            && (400..500).contains(&r.status)
            && r.status != 429
            && !["slow_down", "temporarily_unavailable"].contains(&text(&body["error"]))
        {
            return Err("refresh_rejected".into());
        }
        return Err(failure.into());
    }
    let access = text(&body["access_token"]).trim();
    if access.is_empty()
        || body["token_type"]
            .as_str()
            .is_some_and(|s| !s.eq_ignore_ascii_case("bearer"))
    {
        return Err(failure.into());
    }
    let expires = body["expires_in"]
        .as_f64()
        .or_else(|| {
            body["expires_in"]
                .as_str()
                .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|s| s.parse().ok())
        })
        .filter(|n| n.is_finite() && *n > 0.0)
        .map(|n| stamp(c.now_ms.saturating_add((n * 1000.0) as i64)));
    Ok(
        json!({"accessToken":access,"refreshToken":body["refresh_token"].as_str().filter(|s|!s.trim().is_empty()).map(str::trim),"expiresAt":expires,"accountLabel":label(body["id_token"].as_str())}),
    )
}
fn label(jwt: Option<&str>) -> Option<String> {
    let payload = URL_SAFE_NO_PAD
        .decode(jwt?.split('.').nth(1)?.trim_end_matches('='))
        .ok()?;
    let claims: Value = crate::json_compat::from_slice(&payload).ok()?;
    ["email", "preferred_username", "name", "login", "username"]
        .iter()
        .find_map(|k| {
            claims[k]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(|s| short(s.trim(), 120))
        })
}
fn store_path(c: &Context) -> PathBuf {
    c.user_data.join("harness-private/connector-tokens.json")
}
fn normalize_record(id: &str, mut v: Value) -> Option<Value> {
    if !v.is_object()
        || v["connectorId"] != id
        || [
            "connectorId",
            "entryId",
            "resourceUrl",
            "resource",
            "issuer",
            "tokenEndpoint",
            "clientId",
        ]
        .iter()
        .any(|k| text(&v[k]).is_empty())
        || !["none", "client_secret_basic", "client_secret_post"]
            .contains(&text(&v["tokenEndpointAuthMethod"]))
    {
        return None;
    }
    for k in [
        "revocationEndpoint",
        "clientSecret",
        "accessToken",
        "refreshToken",
        "expiresAt",
        "accountLabel",
    ] {
        if text(&v[k]).is_empty() {
            v[k] = Value::Null
        }
    }
    for k in ["connectedAt", "updatedAt"] {
        if text(&v[k]).is_empty() {
            v[k] = "1970-01-01T00:00:00.000Z".into()
        }
    }
    v["scopes"] = json!(string_list(&v["scopes"]));
    if v["state"] != "needs_sign_in" {
        v["state"] = if v["accessToken"].is_null() && v["refreshToken"].is_null() {
            "needs_sign_in"
        } else {
            "connected"
        }
        .into()
    }
    Some(v)
}
const SECRET_FIELDS: [&str; 3] = ["clientSecret", "accessToken", "refreshToken"];

#[derive(Default)]
struct StoreSnapshot {
    records: BTreeMap<String, Value>,
    has_plaintext: bool,
}

fn read_store_locked(c: &Context) -> Result<StoreSnapshot, String> {
    let Some(v) = crate::storage::read_json(&store_path(c)).map_err(|e| {
        if e == "profile_document_invalid" {
            "malformed"
        } else {
            "unreadable"
        }
    })?
    else {
        return Ok(StoreSnapshot::default());
    };
    if v["format"].is_string() && v["format"] != "codevalanche.connector-tokens/1" {
        return Err("unreadable".into());
    }
    if v["format"] != "codevalanche.connector-tokens/1" {
        return Err("malformed".into());
    }
    let connectors = v["connectors"].as_object().ok_or("malformed")?;
    let mut snapshot = StoreSnapshot::default();
    for (id, v) in connectors {
        let mut v = v.clone();
        if !v.is_object() {
            continue;
        }
        for field in SECRET_FIELDS {
            if v[field].is_object() {
                v[field] = open(c, &v[field])
                    .map(Value::String)
                    .map_err(|_| "unreadable")?
            } else if v[field].as_str().is_some_and(|s| !s.is_empty()) {
                if id == "supabase" {
                    return Err("unreadable".into());
                }
                snapshot.has_plaintext = true;
            }
        }
        if let Some(v) = normalize_record(id, v) {
            snapshot.records.insert(id.clone(), v);
        }
    }
    Ok(snapshot)
}
pub(crate) fn read_store(c: &Context) -> Result<BTreeMap<String, Value>, String> {
    let lock = lock_for(store_path(c));
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    // Decide migration from the same raw document we decoded under this lock.
    let snapshot = read_store_locked(c)?;
    if snapshot.has_plaintext && c.custody.available() {
        let _ = write_store_locked(c, &snapshot.records);
    }
    Ok(snapshot.records)
}
fn write_store_locked(c: &Context, records: &BTreeMap<String, Value>) -> Result<(), String> {
    if records.is_empty() {
        return remove_file(&store_path(c));
    }
    let mut records = records.clone();
    if records.contains_key("supabase") && !c.custody.available() {
        return Err("supabase_encryption_unavailable".into());
    }
    for record in records.values_mut() {
        for field in SECRET_FIELDS {
            if let Some(s) = record[field].as_str().filter(|s| !s.is_empty()) {
                record[field] = seal(c, s)?
            }
        }
    }
    if !c.secret_authority_current() {
        return Err("secret_authority_changed".into());
    }
    crate::storage::write_json_atomic(
        &store_path(c),
        &json!({"format":"codevalanche.connector-tokens/1","connectors":records}),
    )
}
fn update(c: &Context, mutate: impl FnOnce(&mut BTreeMap<String, Value>)) -> Result<(), String> {
    let lock = lock_for(store_path(c));
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut records = match read_store_locked(c) {
        Ok(snapshot) => snapshot.records,
        Err(e) if e == "malformed" => BTreeMap::new(),
        Err(_) => return Err("store_unavailable".into()),
    };
    mutate(&mut records);
    write_store_locked(c, &records).map_err(|_| "store_unavailable".into())
}
pub(crate) fn connector_lock(c: &Context, id: &str) -> Arc<Mutex<()>> {
    lock_for(c.user_data.join(format!(".connector-lock-{id}")))
}
fn revoke(c: &Context, record: &Value) -> String {
    let tokens = [
        ("refreshToken", "refresh_token"),
        ("accessToken", "access_token"),
    ]
    .into_iter()
    .filter_map(|(k, h)| record[k].as_str().filter(|s| !s.is_empty()).map(|s| (s, h)))
    .collect::<Vec<_>>();
    if tokens.is_empty() {
        return "nothing".into();
    }
    let endpoint = text(&record["revocationEndpoint"]);
    if endpoint.is_empty() || !endpoint_allowed(endpoint, text(&record["resourceUrl"])) {
        return "not_offered".into();
    }
    let mut okay = true;
    for (t, h) in tokens {
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        form.append_pair("token", t)
            .append_pair("token_type_hint", h);
        let mut headers = authenticate(record, &mut form);
        headers.insert(
            "content-type".into(),
            "application/x-www-form-urlencoded".into(),
        );
        if !request(
            c,
            "POST",
            endpoint,
            headers,
            form.finish().into_bytes(),
            20000,
            "identity_admin",
        )
        .is_ok_and(|r| (200..300).contains(&r.status))
        {
            okay = false
        }
    }
    if okay { "yes" } else { "no" }.into()
}
impl Services {
    fn definitions(&self, c: &Context) -> Vec<ConnectorDefinition> {
        self.definitions.clone().unwrap_or_else(|| {
            let mut d = vec![ConnectorDefinition {
                id: "lovable".into(),
                name: "Lovable".into(),
                resource_url: "https://mcp.lovable.dev".into(),
                icon_id: "lovable".into(),
                source_label: "lovable.dev".into(),
            }];
            if c.custody.available() {
                for id in ["gmail", "google-drive"] {
                    if let Some(cat) = catalog::find(id) {
                        d.push(ConnectorDefinition {
                            id: id.into(),
                            name: text(&cat["name"]).into(),
                            resource_url: text(&cat["install"]["url"]).into(),
                            icon_id: id.into(),
                            source_label: text(&cat["sourceLabel"]).into(),
                        });
                    }
                }
                d.push(ConnectorDefinition {
                    id: "supabase".into(),
                    name: "Supabase".into(),
                    resource_url: "https://mcp.supabase.com/mcp".into(),
                    icon_id: "supabase".into(),
                    source_label: "supabase.com".into(),
                })
            }
            d
        })
    }
    fn purge(&self, c: &Context) {
        let mut pending = self.shared.pending.lock().unwrap();
        Self::purge_locked(c, &mut pending);
    }
    fn purge_locked(c: &Context, pending: &mut BTreeMap<String, Arc<Pending>>) {
        pending.retain(|_, p| {
            p.profile != c.user_data
                || p.locked_result()
                    .as_ref()
                    .is_none_or(|(_, at)| c.now_ms - *at <= 300000)
        });
    }
    pub(crate) fn statuses(&self, c: &Context) -> Value {
        self.purge(c);
        let mut pending = Vec::new();
        for p in self.shared.pending.lock().unwrap().values() {
            if p.profile == c.user_data
                && p.locked_result().is_none()
                && !pending.contains(&p.connector)
            {
                pending.push(p.connector.clone())
            }
        }
        let records = read_store(c).unwrap_or_default();
        status::project(&records, pending)
    }
    pub(crate) fn connectors(&self, c: &Context, r: &Request, client_gone: Option<Arc<AtomicBool>>) -> Response {
        if r.method == "GET" {
            let mut v = self.statuses(c);
            v["ok"] = true.into();
            v["available"] = self
                .definitions(c)
                .iter()
                .map(|d| json!({"id":d.id,"name":d.name}))
                .collect::<Vec<_>>()
                .into();
            return Response::json(200, v);
        }
        let b = &r.body;
        let Some(action) = b["action"].as_str() else {
            return Response::error(400, "action_required");
        };
        let valid = |s: &str| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        };
        match action {
            "verify" => {
                let id = text(&b["connectorId"]);
                let Some(definition) = self.definitions(c).into_iter().find(|d| d.id == id && id != "supabase")
                    else {return Response::error(400, "unknown_connector")};
                let cancel = client_gone.map(Cancellation::from_client_gone).unwrap_or_default();
                let Ok(token) = self.access_token_cancellable(c, id, &cancel)
                    else {return Response::error(409, "needs_sign_in")};
                match verified::tools(c, &definition.resource_url, &format!("Bearer {token}")) {
                    Ok(n) if !cancel.is_cancelled() && c.secret_authority_current()
                        && read_store(c).is_ok_and(|records| records.get(id).is_some_and(|record| record["accessToken"] == token)) =>
                        Response::json(200, json!({"ok":true,"toolCount":n.len(),"tools":n})),
                    _ => Response::error(409, "tools_unavailable"),
                }
            }
            "connect" | "disconnect" => {
                let id = text(&b["connectorId"]);
                if !valid(id) {
                    return Response::error(400, "connector_required");
                }
                if action == "connect" {
                    let cancel = client_gone.map(Cancellation::from_client_gone).unwrap_or_default();
                    match self.begin(c, id, &cancel, b) {
                        Ok(v) => Response::json(200, v),
                        Err(e) => Response::error(
                            if e == "unknown_connector" {
                                404
                            } else if e == "registry_refused" {
                                409
                            } else {
                                502
                            },
                            &e,
                        ),
                    }
                } else {
                    match self.disconnect(c, id) {
                        Ok(revoked) => Response::json(200, json!({"ok":true,"revoked":revoked})),
                        Err(e) => Response::error(500, &e),
                    }
                }
            }
            "wait" | "cancel" => {
                let id = text(&b["pendingId"]);
                if !valid(id) {
                    return Response::error(400, "pending_required");
                }
                self.purge(c);
                let p = self
                    .shared
                    .pending
                    .lock()
                    .unwrap()
                    .get(id)
                    .filter(|p| p.profile == c.user_data)
                    .cloned();
                if action == "cancel" {
                    let cancelled = p.is_some_and(|p| {
                        if p.locked_result().is_some() {
                            return false;
                        }
                        p.retire("cancel", c.now_ms);
                        true
                    });
                    Response::json(200, json!({"ok":true,"cancelled":cancelled}))
                } else {
                    let mut v = if let Some(p) = p {
                        p.wait(c.now_ms, client_gone.as_deref())
                    } else {
                        json!({"state":"unknown"})
                    };
                    v["ok"] = true.into();
                    Response::json(200, v)
                }
            }
            _ => Response::error(400, "unknown_action"),
        }
    }
    pub fn store_connector(&self, c: &Context, id: &str, record: Value) -> Result<(), String> {
        let lock = connector_lock(c, id);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let row = normalize_record(id, record).ok_or("connector_record_invalid")?;
        update(c, |records| {
            records.insert(id.into(), row);
        })
    }
    pub fn access_token(&self, c: &Context, id: &str) -> Result<String, String> {
        let lock = connector_lock(c, id);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        self.access_token_locked(c, id)
    }
    pub(crate) fn access_token_cancellable(
        &self,
        c: &Context,
        id: &str,
        cancel: &crate::Cancellation,
    ) -> Result<String, String> {
        let lock = connector_lock(c, id);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        self.access_token_locked_cancellable(c, id, Some(cancel))
    }
    pub(crate) fn access_token_locked(&self, c: &Context, id: &str) -> Result<String, String> {
        self.access_token_locked_cancellable(c, id, None)
    }
    fn access_token_locked_cancellable(
        &self,
        c: &Context,
        id: &str,
        cancel: Option<&crate::Cancellation>,
    ) -> Result<String, String> {
        if cancel.is_some_and(crate::Cancellation::is_cancelled) {
            return Err("request_cancelled".into());
        }
        if !c.secret_authority_current() {
            return Err("unavailable".into());
        }
        let records = read_store(c).map_err(|_| "unavailable")?;
        let record = records.get(id).ok_or("needs_sign_in")?;
        if record["state"] == "needs_sign_in" {
            return Err("needs_sign_in".into());
        }
        let access = record["accessToken"].as_str();
        let expiry = millis(&record["expiresAt"]);
        let still = access.is_some() && expiry.is_none_or(|t| t > c.now_ms);
        if let Some(access) = access {
            if expiry.is_none_or(|t| t - c.now_ms > 900000) {
                return Ok(access.into());
            }
        }
        let mark = || {
            update(c, |rs| {
                if let Some(r) = rs.get_mut(id) {
                    for k in ["accessToken", "refreshToken", "expiresAt"] {
                        r[k] = Value::Null
                    }
                    r["state"] = "needs_sign_in".into();
                    r["updatedAt"] = stamp(c.now_ms).into()
                }
            })
        };
        let refresh = text(&record["refreshToken"]);
        if refresh.is_empty() {
            if still {
                return Ok(access.unwrap().into());
            }
            let _ = mark();
            return Err("needs_sign_in".into());
        }
        if !endpoint_allowed(text(&record["tokenEndpoint"]), text(&record["resourceUrl"])) {
            let _ = mark();
            return Err("needs_sign_in".into());
        }
        match token_cancellable(
            c,
            record,
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh),
                ("resource", text(&record["resource"])),
            ],
            true,
            cancel,
        ) {
            Ok(tokens) => {
                if cancel.is_some_and(crate::Cancellation::is_cancelled) {
                    return Err("request_cancelled".into());
                }
                event(c, id, "refresh", "ok", Some("2xx"));
                update(c, |rs| {
                    if let Some(r) = rs.get_mut(id) {
                        r["accessToken"] = tokens["accessToken"].clone();
                        if tokens["refreshToken"].is_string() {
                            r["refreshToken"] = tokens["refreshToken"].clone()
                        }
                        r["expiresAt"] = tokens["expiresAt"].clone();
                        if r["accountLabel"].is_null() {
                            r["accountLabel"] = tokens["accountLabel"].clone()
                        }
                        r["state"] = "connected".into();
                        r["updatedAt"] = stamp(c.now_ms).into()
                    }
                })
                .map_err(|_| "unavailable")?;
                Ok(text(&tokens["accessToken"]).into())
            }
            Err(e) if e == "request_cancelled" => Err(e),
            Err(e) if e == "refresh_rejected" => {
                event(c, id, "refresh", "needs_sign_in", Some("4xx"));
                let _ = mark();
                Err("needs_sign_in".into())
            }
            Err(_) => {
                event(c, id, "refresh", "unavailable", None);
                if still {
                    Ok(access.unwrap().into())
                } else {
                    Err("unavailable".into())
                }
            }
        }
    }
    fn pending_for_change(&self) -> Result<std::sync::MutexGuard<'_, BTreeMap<String, Arc<Pending>>>, &'static str> {
        self.shared.pending.lock().map_err(|_| "store_unavailable")
    }
    fn retire_pending(&self, c: &Context, id: &str, reason: &str) -> Result<(), &'static str> {
        for p in self.pending_for_change()?.values() {
            if p.profile == c.user_data && p.connector == id && p.locked_result().is_none() {
                p.retire(reason, c.now_ms)
            }
        }
        Ok(())
    }
    pub fn disconnect(&self, c: &Context, id: &str) -> Result<String, String> {
        if id == "supabase" {
            self.clear_supabase(c)?
        }
        self.retire_pending(c, id, "disconnect")?;
        let lock = connector_lock(c, id);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let records = match read_store(c) {
            Ok(r) => r,
            Err(e) if e == "malformed" => BTreeMap::new(),
            Err(_) => return Err("store_unavailable".into()),
        };
        let record = records.get(id);
        let revoked = record.map(|r| revoke(c, r)).unwrap_or("nothing".into());
        update(c, |rs| {
            rs.remove(id);
        })?;
        let entry = record.map(|r| text(&r["entryId"]).to_owned()).or_else(|| {
            self.definitions(c)
                .into_iter()
                .find(|d| d.id == id)
                .map(|d| entry_id(&d))
        });
        if let Some(entry) = entry {
            remove_entry(c, &entry)
        }
        event(c, id, "disconnect", "ok", None);
        Ok(revoked)
    }
    fn begin(&self, c: &Context, id: &str, cancel: &Cancellation, body: &Value) -> Result<Value, String> {
        if cancel.is_cancelled() {
            return Err("discovery_failed".into());
        }
        {
            let mut pending = self.pending_for_change()?;
            Self::purge_locked(c, &mut pending);
        }
        let d = self
            .definitions(c)
            .into_iter()
            .find(|d| d.id == id)
            .ok_or("unknown_connector")?;
        if id == "supabase" && !c.custody.available() {
            return Err("store_unavailable".into());
        }
        registry::read(c).map_err(|_| "registry_refused")?;
        self.retire_pending(c, id, "replace")?;
        // Google requires a registered desktop application. Keep its credentials
        // private and pin all endpoints and read-only scopes on the native side.
        let google = matches!(id, "gmail" | "google-drive");
        let discovery = if google {
            if !c.custody.available() { return Err("store_unavailable".into()); }
            let scope = if id=="gmail" { "gmail.readonly" } else { "drive.readonly" };
            Discovery {
                resource: d.resource_url.clone(),
                scopes: vec![format!("https://www.googleapis.com/auth/{scope}")],
                server: json!({"issuer":"https://accounts.google.com","authorization_endpoint":"https://accounts.google.com/o/oauth2/v2/auth","token_endpoint":"https://oauth2.googleapis.com/token","revocation_endpoint":"https://oauth2.googleapis.com/revoke"}),
            }
        } else { discover(c, &d, cancel).map_err(|e| {
            event(c, id, "discovery", "failed", None);
            e
        })? };
        event(c, id, "discovery", "ok", None);
        let state = random(32);
        let verifier = random(32);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "loopback_failed")?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "loopback_failed")?;
        let address = listener.local_addr().map_err(|_| "loopback_failed")?;
        let redirect = format!("http://127.0.0.1:{}/callback", address.port());
        if cancel.is_cancelled() {
            return Err("discovery_failed".into());
        }
        let client = if google {
            let client_id = text(&body["googleClientId"]).trim();
            let client_secret = text(&body["googleClientSecret"]).trim();
            if !client_id.ends_with(".apps.googleusercontent.com") || client_id.len() > 256 ||
                !client_id.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b)) ||
                !(8..=512).contains(&client_secret.len()) || !client_secret.bytes().all(|b|b.is_ascii_graphic()) {
                return Err("invalid_client".into());
            }
            json!({"clientId":client_id,"clientSecret":client_secret,"tokenEndpointAuthMethod":"client_secret_post","tokenEndpoint":discovery.server["token_endpoint"]})
        } else { register(c, &discovery, &redirect).map_err(|e| {
            event(c, id, "registration", "failed", None);
            e
        })? };
        event(c, id, "registration", "ok", Some("2xx"));
        let mut authorization = url::Url::parse(text(&discovery.server["authorization_endpoint"]))
            .map_err(|_| "discovery_failed")?;
        {
            let mut q = authorization.query_pairs_mut();
            for (k, v) in [
                ("response_type", "code"),
                ("client_id", text(&client["clientId"])),
                ("redirect_uri", &redirect),
                ("state", &state),
                ("code_challenge", &challenge),
                ("code_challenge_method", "S256"),
                ("resource", &discovery.resource),
            ] {
                if !google || k != "resource" { q.append_pair(k, v); }
            }
            if google {
                q.append_pair("access_type", "offline");
                q.append_pair("prompt", "consent");
            }
            if !discovery.scopes.is_empty() {
                q.append_pair("scope", &discovery.scopes.join(" "));
            }
        }
        event(c, id, "authorize", "ok", None);
        let pending_id = uuid::Uuid::new_v4().simple().to_string();
        let expires = c.now_ms + 600000;
        let pending = Arc::new(Pending {
            profile: c.user_data.clone(),
            connector: id.into(),
            expires,
            retired: AtomicBool::new(false),
            retirement: Mutex::new(String::new()),
            result: Mutex::new(None),
            changed: Condvar::new(),
            #[cfg(test)]
            waiting: Mutex::default(),
        });
        self.shared
            .pending
            .lock()
            .unwrap()
            .insert(pending_id.clone(), pending.clone());
        let this = self.clone();
        let context = Context::clone(c);
        let connector = d.id.clone();
        std::thread::Builder::new()
            .name("connector-loopback".into())
            .spawn(move || {
                let started = Instant::now();
                loop {
                    if pending.retired.load(Ordering::Acquire) {
                        break;
                    }
                    if started.elapsed()
                        > Duration::from_millis((pending.expires - context.now_ms).max(0) as u64)
                    {
                        pending.failed(
                            "timeout",
                            context.now_ms + started.elapsed().as_millis() as i64,
                        );
                        break;
                    }
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let Some(query) =
                                callback_request(&mut stream, &address.to_string(), &state)
                            else {
                                continue;
                            };
                            let mut callback_context = context.clone();
                            callback_context.now_ms += started.elapsed().as_millis() as i64;
                            let result = complete(
                                &callback_context, &d, &discovery, &client, &redirect, &verifier, &query,
                                &pending,
                            );
                            let okay = result.as_ref().is_ok_and(|v| v["state"] == "connected");
                            let denied=result.as_ref().err().is_some_and(|e|e=="denied");
                            match result {
                                Ok(v) => pending.finish(
                                    v,
                                    context.now_ms + started.elapsed().as_millis() as i64,
                                ),
                                Err(e) => pending.failed(
                                    &e,
                                    context.now_ms + started.elapsed().as_millis() as i64,
                                ),
                            }
                            send_page(
                                &mut stream,
                                if okay { 200 } else { 400 },
                                &if okay {format!("Connected to {}",d.name)}else if denied{"Sign-in cancelled".into()}else{"Sign-in didn't finish".into()},
                                &if okay {"You can close this tab and go back to Codevalanche.".into()}else if denied{format!("Codevalanche was not connected to {}. You can close this tab.",d.name)}else{format!("Codevalanche could not finish connecting to {}. Close this tab and try again from Codevalanche.",d.name)},
                            );
                            break;
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(10))
                        }
                        Err(_) => {
                            pending.failed("loopback_failed", context.now_ms);
                            break;
                        }
                    }
                }
                drop(this);
            })
            .map_err(|_| "loopback_failed")?;
        Ok(
            json!({"ok":true,"pendingId":pending_id,"connectorId":connector,"authorizationUrl":authorization.as_str(),"expiresAt":stamp(expires)}),
        )
    }
}
fn entry_id(d: &ConnectorDefinition) -> String {
    if d.id == "supabase" {
        "supabase".into()
    } else {
        text(
            &registry::create(
                &d.name,
                "",
                json!({"type":"http","url":d.resource_url,"headers":{}}),
                "catalog",
                Some(&d.id),
                &d.icon_id,
                Some(&d.source_label),
                0,
            )["id"],
        )
        .into()
    }
}
fn ensure_entry(c: &Context, d: &ConnectorDefinition) -> Result<(), String> {
    if d.id == "supabase" {
        return Ok(());
    }
    let lock = lock_for(registry::path(c));
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    let mut doc = registry::read_locked(c, false)?;
    let mut fresh = registry::create(
        &d.name,
        "",
        json!({"type":"http","url":d.resource_url,"headers":{}}),
        "catalog",
        Some(&d.id),
        &d.icon_id,
        Some(&d.source_label),
        c.now_ms,
    );
    if let Some(existing) = doc["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == fresh["id"])
    {
        let mcp = fresh["mcp"].clone();
        fresh = existing.clone();
        fresh["mcp"] = mcp;
        fresh["updatedAt"] = stamp(c.now_ms).into()
    }
    registry::upsert(&mut doc, fresh);
    registry::write_locked(c, &doc)
}
fn remove_entry(c: &Context, id: &str) {
    let lock = lock_for(registry::path(c));
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if let Ok(mut doc) = registry::read_locked(c, false) {
        if doc["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["id"] == id && e["origin"] == "catalog")
            && registry::remove(&mut doc, id)
        {
            let _ = registry::write_locked(c, &doc);
        }
    }
}
fn complete(
    c: &Context,
    d: &ConnectorDefinition,
    discovery: &Discovery,
    client: &Value,
    redirect: &str,
    verifier: &str,
    query: &BTreeMap<String, String>,
    p: &Pending,
) -> Result<Value, String> {
    if let Some(e) = query.get("error") {
        return Err(if e == "access_denied" {
            "denied"
        } else {
            "provider_error"
        }
        .into());
    }
    if p.retired.load(Ordering::Acquire) {
        return Err("cancelled".into());
    }
    let code = query
        .get("code")
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or("provider_error")?;
    let issuer = text(&discovery.server["issuer"]);
    if query
        .get("iss")
        .is_some_and(|s| s.trim_end_matches('/') != issuer.trim_end_matches('/'))
        || !query.contains_key("iss")
            && discovery.server["authorization_response_iss_parameter_supported"] == true
    {
        return Err("issuer_mismatch".into());
    }
    let tokens = token(
        c,
        client,
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect),
            ("code_verifier", verifier),
            ("resource", &discovery.resource),
        ],
        false,
    )?;
    let mut record = client.clone();
    for(k,v)in json!({"connectorId":d.id,"entryId":entry_id(d),"resourceUrl":d.resource_url,"resource":discovery.resource,"issuer":issuer,"revocationEndpoint":discovery.server["revocation_endpoint"],"scopes":discovery.scopes,"connectedAt":stamp(c.now_ms),"updatedAt":stamp(c.now_ms),"state":"connected"}).as_object().unwrap(){record[k]=v.clone()}
    for (k, v) in tokens.as_object().unwrap() {
        record[k] = v.clone()
    }
    if matches!(d.id.as_str(), "gmail" | "google-drive") {
        if p.retired.load(Ordering::Acquire) { return Err("cancelled".into()); }
        let bearer = format!("Bearer {}", text(&tokens["accessToken"]));
        verified::tools(c, &d.resource_url, &bearer).map_err(|_| "tools_unavailable".to_owned())?;
    }
    let lock = connector_lock(c, &d.id);
    let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if p.retired.load(Ordering::Acquire) {
        revoke(c, &record);
        return Err("cancelled".into());
    }
    let mut previous = None;
    update(c, |rs| {
        previous = rs.insert(d.id.clone(), record.clone());
    })
    .map_err(|_| {
        revoke(c, &record);
        "store_unavailable"
    })?;
    let registry = if p.retired.load(Ordering::Acquire) {
        Err("cancelled".into())
    } else {
        ensure_entry(c, d)
    };
    if p.retired.load(Ordering::Acquire) || registry.is_err() {
        let disconnected = *p.retirement.lock().unwrap() == "disconnect";
        let _ = update(c, |rs| {
            if rs.get(&d.id).is_some_and(|v| {
                v["accessToken"] == record["accessToken"]
                    && v["connectedAt"] == record["connectedAt"]
            }) {
                if !disconnected {
                    if let Some(prior) = previous.clone() {
                        rs.insert(d.id.clone(), prior);
                    } else {
                        rs.remove(&d.id);
                    }
                } else {
                    rs.remove(&d.id);
                }
            }
        });
        if previous.is_none() || disconnected {
            remove_entry(c, &entry_id(d))
        }
        revoke(c, &record);
        return Err(if p.retired.load(Ordering::Acquire) {
            "cancelled"
        } else {
            "registry_refused"
        }
        .into());
    }
    let connected =
        json!({"state":"connected","connectorId":d.id,"accountLabel":record["accountLabel"]});
    p.finish(connected.clone(), c.now_ms);
    if let Some(prior) = previous {
        revoke(c, &prior);
    }
    Ok(connected)
}
fn callback_request(
    s: &mut TcpStream,
    address: &str,
    state: &str,
) -> Option<BTreeMap<String, String>> {
    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
    let mut data = Vec::new();
    let mut buffer = [0; 1024];
    while data.len() < 16384 {
        let n = s.read(&mut buffer).ok()?;
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buffer[..n]);
        if data.windows(4).any(|b| b == b"\r\n\r\n") {
            break;
        }
    }
    let text = String::from_utf8(data).ok()?;
    let mut lines = text.split("\r\n");
    let first = lines.next()?.split_whitespace().collect::<Vec<_>>();
    if first.len() != 3 || first[0] != "GET" {
        send_plain(s, 404, "Not found");
        return None;
    }
    let host = lines
        .filter_map(|s| s.split_once(':'))
        .find(|(k, _)| k.eq_ignore_ascii_case("host"))
        .map(|(_, v)| v.trim());
    if host != Some(address) {
        send_plain(s, 400, "Bad request");
        return None;
    }
    let url = url::Url::parse(&format!("http://{address}{}", first[1])).ok()?;
    if url.path() != "/callback" {
        send_plain(s, 404, "Not found");
        return None;
    }
    let query = url.query_pairs().into_owned().collect::<BTreeMap<_, _>>();
    let received = query.get("state").map(String::as_bytes).unwrap_or(&[]);
    let expected = state.as_bytes();
    let mut diff = received.len() ^ expected.len();
    for (i, b) in expected.iter().enumerate() {
        diff |= usize::from(*b ^ received.get(i).copied().unwrap_or(0));
    }
    if diff != 0 {
        send_page(
            s,
            400,
            "This sign-in link has expired",
            "Codevalanche is not waiting for this sign-in. Start again from Codevalanche.",
        );
        return None;
    }
    Some(query)
}
fn send_plain(s: &mut TcpStream, status: u16, body: &str) {
    let _=write!(s,"HTTP/1.1 {status} Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
}
fn send_page(s: &mut TcpStream, status: u16, title: &str, body: &str) {
    let escape = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&#39;")
    };
    let title = escape(title);
    let body = escape(body);
    let html=format!("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>{title}</title><style>body{{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f9;color:#1d2330}}main{{max-width:460px;padding:32px;text-align:center}}h1{{font-size:20px;margin:0 0 12px}}p{{font-size:15px;line-height:1.5;margin:0;color:#4a5263}}@media (prefers-color-scheme:dark){{body{{background:#12151c;color:#e8ebf2}}p{{color:#aab2c3}}}}</style></head><body><main><h1>{title}</h1><p>{body}</p></main></body></html>");
    let _=write!(s,"HTTP/1.1 {status} {}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nConnection: close\r\n\r\n{html}",if status==200{"OK"}else{"Bad Request"},html.len());
}
