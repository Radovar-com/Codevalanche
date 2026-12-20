//! Signed descriptive model catalog. Native harness declarations still win.
use crate::{storage, Context};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
const ANCHORS: &str =
    include_str!("../../../../../runtime-packs/codevalanche-harness-manifest-trusted-keys.json");
const DOMAIN: &str = "codevalanche.model-catalog@1\n";
#[derive(Clone)]
struct Accepted {
    revision: u64,
    digest: String,
    catalog: Value,
}
fn accepted() -> &'static Mutex<BTreeMap<PathBuf, Accepted>> {
    static CELL: OnceLock<Mutex<BTreeMap<PathBuf, Accepted>>> = OnceLock::new();
    CELL.get_or_init(Default::default)
}
pub fn disabled(ctx: &Context) -> bool {
    crate::accounts::profiles::read(&ctx.user_data.join("remote-kill-switch.json")).is_some_and(
        |v| {
            v["schema"] == "codevalanche.remote-kill-switch@1"
                && v["features"]["remoteModelCatalog"]["disabled"] == true
        },
    )
}
fn pem(pem: &str) -> Option<Vec<u8>> {
    let encoded = pem
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .map(str::trim)
        .collect::<String>();
    let bytes = B64.decode(&encoded).ok()?;
    if bytes.len() != 44
        || bytes[..12] != [48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0]
        || B64.encode(&bytes) != encoded
    {
        return None;
    }
    Some(bytes[12..].to_vec())
}
fn keys(ctx: &Context) -> Result<Vec<Vec<u8>>, String> {
    #[cfg(test)]
    if let Some(key) = ctx.env("FN2_MODEL_CATALOG_PUBLIC_KEY") {
        let bytes = B64
            .decode(key)
            .map_err(|_| "model_catalog_trusted_keys_invalid")?;
        if bytes.len() == 32 {
            return Ok(vec![bytes]);
        }
        return Err("model_catalog_trusted_keys_invalid".into());
    }
    let (compiled, catalog) = catalog_keys()?;
    let Some(resources) = ctx
        .env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
        .filter(|p| Path::new(p).is_absolute())
    else {
        return Ok(catalog);
    };
    let path =
        Path::new(resources).join("runtime-packs/codevalanche-harness-manifest-trusted-keys.json");
    let document = storage::read_json(&path)?.ok_or("model_catalog_trusted_keys_invalid")?;
    let rows = document["keys"]
        .as_array()
        .filter(|rows| !rows.is_empty() && rows.len() <= 8)
        .ok_or("model_catalog_trusted_keys_invalid")?;
    if document["schema"] != "codevalanche.harness-manifest.trusted-keys@1"
        || !rows.iter().any(|r| r["role"] == "owner")
    {
        return Err("model_catalog_trusted_keys_invalid".into());
    }
    let mut keys = Vec::new();
    for row in rows {
        let key = row["publicKeyPem"]
            .as_str()
            .and_then(pem)
            .filter(|k| compiled.contains(k))
            .ok_or("model_catalog_trusted_keys_invalid")?;
        if catalog.contains(&key) && !keys.contains(&key) {
            keys.push(key);
        }
    }
    if keys.is_empty() {
        return Err("model_catalog_trusted_keys_invalid".into());
    }
    Ok(keys)
}

type PublicKeys = Vec<Vec<u8>>;

// The older signers hold both roles. Enrolling a manifest signer must
// never grant catalog signing rights through a resource-file alias.
fn catalog_keys() -> Result<(PublicKeys, PublicKeys), String> {
    let invalid = || "model_catalog_trusted_keys_invalid".to_string();
    let document: Value = crate::json_compat::from_str(ANCHORS).map_err(|_| invalid())?;
    let mut compiled = Vec::new();
    let mut catalog = Vec::new();
    for row in document["keys"].as_array().ok_or_else(invalid)? {
        let key = row["publicKeyPem"]
            .as_str()
            .and_then(pem)
            .ok_or_else(invalid)?;
        if matches!(
            row["id"].as_str(),
            Some("owner-20261009" | "robot-20261010")
        ) {
            catalog.push(key.clone());
        }
        compiled.push(key);
    }
    if catalog.is_empty() {
        return Err(invalid());
    }
    Ok((compiled, catalog))
}

#[test]
fn local_robot_is_not_a_model_catalog_signer() -> Result<(), String> {
    let (all, catalog) = catalog_keys()?;
    let document: Value = crate::json_compat::from_str(ANCHORS).map_err(|_| "invalid anchors")?;
    let local_key = document["keys"]
        .as_array()
        .ok_or("missing keys")?
        .iter()
        .find(|row| row["id"] == "robot-local-20261212")
        .and_then(|row| row["publicKeyPem"].as_str())
        .and_then(pem)
        .ok_or("missing robot key")?;
    assert!(all.contains(&local_key));
    assert!(!catalog.contains(&local_key));
    assert_eq!(catalog.len(), 2);
    Ok(())
}

/// The running app's version without its SemVer build metadata: test builds
/// are `1.1.70-stable-<sha>+4`, and `+4` orders nothing (SemVer 2.0 §10).
pub(crate) fn app_release_version(raw: &str) -> &str {
    raw.split_once('+').map_or(raw, |(release, _)| release)
}
fn version(text: &str) -> Option<[u64; 3]> {
    let core = text.split('-').next()?;
    let parts = core.split('.').collect::<Vec<_>>();
    if parts.len() != 3
        || parts.iter().any(|p| {
            p.is_empty()
                || p.len() > 10
                || p.len() > 1 && p.starts_with('0')
                || !p.bytes().all(|b| b.is_ascii_digit())
        })
    {
        return None;
    }
    if let Some((_, pre)) = text.split_once('-') {
        if pre.is_empty()
            || pre
                .split(['.', '-'])
                .any(|s| s.is_empty() || !s.bytes().all(|b| b.is_ascii_alphanumeric()))
        {
            return None;
        }
    }
    Some([
        parts[0].parse().ok()?,
        parts[1].parse().ok()?,
        parts[2].parse().ok()?,
    ])
}
fn token_count(v: &Value) -> bool {
    v.as_u64().is_some_and(|n| (1..=100_000_000).contains(&n))
}
fn driver(id: &str) -> Option<(&str, &str)> {
    let (prefix, model) = id.split_once(':')?;
    if model.is_empty() {
        return None;
    }
    Some((
        match prefix {
            "claude" => "anthropic-cli",
            "codevalanche-local" => "creator-local",
            other => other,
        },
        model,
    ))
}
fn entry(value: &Value, definitions: &[Value]) -> Option<Value> {
    let id = value["id"]
        .as_str()
        .filter(|s| crate::trim_ecma(s) == *s && s.encode_utf16().count() <= 200)?;
    let (provider, _) = driver(id)?;
    if value["provider"] != provider || !definitions.iter().any(|d| d["id"] == provider) {
        return None;
    }
    let label = value["label"].as_str().filter(|s| {
        !crate::trim_ecma(s).is_empty()
            && s.encode_utf16().count() <= 120
            && !s
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
    })?;
    for field in ["contextWindowTokens", "maxOutputTokens"] {
        if value.get(field).is_some_and(|v| !token_count(v)) {
            return None;
        }
    }
    if let Some(levels) = value.get("reasoningEfforts") {
        let levels = levels.as_array().filter(|l| l.len() <= 16)?;
        let mut seen = BTreeSet::new();
        for level in levels {
            let level = level.as_str().filter(|s| {
                !s.is_empty()
                    && s.len() <= 32
                    && s.bytes().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-'
                    })
                    && s.as_bytes()[0].is_ascii_alphanumeric()
            })?;
            if !seen.insert(level) {
                return None;
            }
        }
    }
    if let Some(default) = value.get("defaultReasoningEffort").filter(|v| !v.is_null()) {
        if !default.is_string()
            || !value["reasoningEfforts"]
                .as_array()
                .is_some_and(|levels| levels.contains(default))
        {
            return None;
        }
    }
    if value
        .get("minAppVersion")
        .is_some_and(|v| v.as_str().and_then(version).is_none())
    {
        return None;
    }
    let mut result = value.clone();
    result["label"] = json!(crate::trim_ecma(label));
    Some(result)
}
fn verify(
    ctx: &Context,
    definitions: &[Value],
    bytes: &[u8],
    signature: &[u8],
) -> Result<Accepted, String> {
    if bytes.len() > 1_000_000 || signature.len() > 1000 {
        return Err("model_catalog_too_large".into());
    }
    let raw = std::str::from_utf8(bytes)
        .map_err(|_| "model_catalog_invalid")?
        .replace("\r\n", "\n");
    let signature =
        std::str::from_utf8(signature).map_err(|_| "model_catalog_signature_invalid")?;
    // The signature-text owner refuses NEL and BOM before applying ECMAScript trim.
    if signature.contains(['\u{85}', '\u{feff}']) {
        return Err("model_catalog_signature_invalid".into());
    }
    let signature = crate::trim_ecma(signature);
    let sig = B64
        .decode(signature)
        .map_err(|_| "model_catalog_signature_invalid")?;
    if sig.len() != 64
        || B64.encode(&sig) != signature
        || !keys(ctx)?.iter().any(|key| {
            ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key)
                .verify(format!("{DOMAIN}{raw}").as_bytes(), &sig)
                .is_ok()
        })
    {
        return Err("model_catalog_signature_invalid".into());
    }
    let mut value: Value =
        crate::json_compat::from_str(&raw).map_err(|_| "model_catalog_invalid")?;
    if value["schema"] != "codevalanche.model-catalog@1" {
        return Err("model_catalog_schema_unknown".into());
    }
    let revision = value["revision"]
        .as_u64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        .ok_or("model_catalog_invalid")?;
    value["generatedAt"]
        .as_str()
        .filter(|s| [20, 24].contains(&s.len()) && s.ends_with('Z'))
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .ok_or("model_catalog_invalid")?;
    let rows = value["models"]
        .as_array()
        .filter(|m| m.len() <= 2000)
        .ok_or("model_catalog_invalid")?;
    let mut seen = BTreeSet::new();
    let rows = rows
        .iter()
        .filter_map(|v| entry(v, definitions))
        .filter(|v| {
            let (d, m) = driver(v["id"].as_str().unwrap()).unwrap();
            seen.insert(format!("{d}:{m}"))
        })
        .collect::<Vec<_>>();
    value["models"] = json!(rows);
    Ok(Accepted {
        revision,
        digest: format!("{:x}", Sha256::digest(raw.as_bytes())),
        catalog: value,
    })
}
pub fn read(ctx: &Context, definitions: &[Value]) -> Option<Value> {
    let parsed = (|| -> Result<Accepted, String> {
        let root = ctx.user_data.join("model-catalog");
        let bytes = storage::read_bytes(&root.join("accepted.json"), 1_000_000)?
            .ok_or("model_catalog_missing")?;
        let signature = storage::read_bytes(&root.join("accepted.sig"), 1000)?
            .ok_or("model_catalog_missing")?;
        verify(ctx, definitions, &bytes, &signature)
    })();
    let mut current = accepted().lock().unwrap_or_else(|e| e.into_inner());
    if let Ok(next) = parsed {
        let newer = current.get(&ctx.user_data).is_none_or(|old| {
            next.revision > old.revision
                || next.revision == old.revision && next.digest == old.digest
        });
        if newer {
            current.insert(ctx.user_data.clone(), next);
        }
    }
    current.get(&ctx.user_data).map(|c| c.catalog.clone())
}
const URL:&str="https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/harness-manifest/codevalanche-model-catalog.v1.json";
pub fn refresh(ctx: &Context) -> Result<bool, String> {
    if disabled(ctx) || !ctx.secret_authority_current() {
        return Ok(false);
    }
    let definitions: Value = crate::json_compat::from_str(include_str!("shipped-catalog.json"))
        .expect("shipped definitions");
    let definitions = definitions["providers"].as_array().unwrap();
    let _ = read(ctx, definitions);
    let started = std::time::Instant::now();
    let bytes = crate::release_asset::fetch(
        ctx,
        URL,
        1_000_000,
        started,
        "model_catalog_download_failed",
    )?;
    let signature = crate::release_asset::fetch(
        ctx,
        &format!("{URL}.sig"),
        1000,
        started,
        "model_catalog_download_failed",
    )?;
    let next = verify(ctx, definitions, &bytes, &signature)?;
    let mut current = accepted().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(previous) = current.get(&ctx.user_data) {
        if next.revision < previous.revision {
            return Err("model_catalog_revision_rollback".into());
        }
        if next.revision == previous.revision {
            return if next.digest == previous.digest {
                Ok(false)
            } else {
                Err("model_catalog_revision_conflict".into())
            };
        }
    }
    if disabled(ctx) || !ctx.secret_authority_current() {
        return Ok(false);
    }
    let root = ctx.user_data.join("model-catalog");
    storage::write_bytes_atomic(&root.join("accepted.json"), &bytes)?;
    let text = std::str::from_utf8(&signature)
        .map_err(|_| "model_catalog_signature_invalid")?
        .trim();
    storage::write_bytes_atomic(&root.join("accepted.sig"), format!("{text}\n").as_bytes())?;
    current.insert(ctx.user_data.clone(), next);
    Ok(true)
}
#[derive(Default)]
struct Refresh {
    last: Option<i64>,
    flight: bool,
}
pub fn ensure(ctx: &Context, generation: std::sync::Arc<std::sync::atomic::AtomicU64>) {
    if ctx
        .env("CODEVALANCHE_DESKTOP_CURRENT_VERSION")
        .is_none_or(|s| s.trim().is_empty())
        || disabled(ctx)
    {
        return;
    }
    static FLIGHTS: OnceLock<Mutex<BTreeMap<PathBuf, Refresh>>> = OnceLock::new();
    let flights = FLIGHTS.get_or_init(Default::default);
    let mut cells = flights.lock().unwrap_or_else(|e| e.into_inner());
    let cell = cells.entry(ctx.user_data.clone()).or_default();
    if cell.flight
        || cell
            .last
            .is_some_and(|at| ctx.now_ms >= at && ctx.now_ms - at < 6 * 60 * 60 * 1000)
    {
        return;
    }
    cell.last = Some(ctx.now_ms);
    cell.flight = true;
    drop(cells);
    let context = Context {
        user_data: ctx.user_data.clone(),
        env: ctx.env.clone(),
        now_ms: ctx.now_ms,
        transport: ctx.transport.clone(),
        custody: ctx.custody.clone(),
    };
    std::thread::spawn(move || {
        if refresh(&context) == Ok(true) {
            generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        }
        let mut cells = flights.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cell) = cells.get_mut(&context.user_data) {
            cell.flight = false;
        }
    });
}
pub fn overlay(ctx: &Context, declarations: &mut Value) {
    if disabled(ctx) {
        return;
    }
    let definitions = declarations["providers"].as_array().unwrap().clone();
    let Some(catalog) = read(ctx, &definitions) else {
        return;
    };
    let rows = declarations["models"].as_array_mut().unwrap();
    for entry in catalog["models"].as_array().unwrap() {
        if entry["minAppVersion"].as_str().is_some_and(|min| {
            ctx.env("CODEVALANCHE_DESKTOP_CURRENT_VERSION")
                .is_some_and(|app| match (version(app_release_version(app)), version(min)) {
                    (Some(a), Some(m)) => a < m,
                    _ => true,
                })
        }) {
            continue;
        }
        let id = entry["id"].as_str().unwrap();
        let (provider, model) = driver(id).unwrap();
        let Some(definition) = definitions.iter().find(|d| {
            d["id"] == provider && d["kind"] != "local_http" && d["kind"] != "local_process"
        }) else {
            continue;
        };
        let index = rows
            .iter()
            .position(|r| r["id"].as_str().and_then(driver) == Some((provider, model)));
        let mut row=index.map(|i|rows[i].clone()).unwrap_or_else(||json!({"id":id,"label":entry["label"],"providerId":provider,"requiresApiKey":definition["secretRequired"],"isLocalOfflineCapable":false,"isStaticPlaceholder":false}));
        row["label"] = entry["label"].clone();
        for field in ["reasoningEfforts", "defaultReasoningEffort"] {
            if let Some(value) = entry.get(field) {
                row[field] = value.clone();
            }
        }
        if let Some(window) = entry.get("contextWindowTokens") {
            row["declaredWindowTokens"] = window.clone();
        }
        if let Some(index) = index {
            rows[index] = row
        } else {
            rows.push(row);
        }
    }
}
