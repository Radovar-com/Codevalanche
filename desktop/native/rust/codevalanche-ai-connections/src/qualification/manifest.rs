//! Signed harness recommendations retain the native strict JSON and compiled trust anchors.
use crate::{storage, Context};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
#[path = "signed_json.rs"]
mod signed_json;
/// Feature unification can make serde_json deliver numeric lexemes through a
/// private map visitor. Enforce the original signed-document number policy on
/// raw tokens before the unchanged duplicate-key/shape parser sees that map.
fn strict_signed_json(bytes: &[u8]) -> Result<Value, String> {
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'"' {
            at += 1;
            while at < bytes.len() {
                match bytes[at] {
                    b'\\' => at = at.saturating_add(2),
                    b'"' => {
                        at += 1;
                        break;
                    }
                    _ => at += 1,
                }
            }
            continue;
        }
        if bytes[at] == b'-' || bytes[at].is_ascii_digit() {
            let start = at;
            while at < bytes.len() && b"0123456789+-.eE".contains(&bytes[at]) {
                at += 1
            }
            let number = std::str::from_utf8(&bytes[start..at])
                .ok()
                .and_then(|s| s.parse::<f64>().ok())
                .filter(|n| n.is_finite() && n.abs() <= 9_007_199_254_740_991.0);
            if number.is_none() {
                return Err("strict_signed_json_number_invalid".into());
            }
            continue;
        }
        at += 1;
    }
    signed_json::parse(bytes).map_err(|_| "strict_signed_json_invalid".into())
}
const KEYS: &str =
    include_str!("../../../../../runtime-packs/codevalanche-harness-manifest-trusted-keys.json");
fn trim_text(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}
fn closed(v: &Value, allowed: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|m| m.keys().all(|k| allowed.contains(&k.as_str())))
}
fn hex(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn base64(v: &Value, length: Option<usize>) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && B64
                .decode(s)
                .is_ok_and(|b| length.is_none_or(|n| b.len() == n) && B64.encode(b) == s)
    })
}
fn positive(v: &Value) -> bool {
    v.as_u64()
        .is_some_and(|n| (1..=9007199254740991).contains(&n))
}
fn exact_version(v: &Value) -> bool {
    v.as_str().is_some_and(version)
}
fn version(s: &str) -> bool {
    if s.len() > 128 {
        return false;
    }
    let (core, suffix) = s
        .split_once('-')
        .map(|(c, s)| (c, Some(s)))
        .unwrap_or((s, None));
    let parts = core.split('.').collect::<Vec<_>>();
    parts.len() == 3
        && parts.iter().all(|s| {
            !s.is_empty()
                && (s.len() == 1 || !s.starts_with('0'))
                && s.bytes().all(|b| b.is_ascii_digit())
                && s.parse::<u64>().is_ok()
        })
        && suffix.is_none_or(|s| {
            !s.is_empty()
                && s.split(['.', '-'])
                    .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric()))
        })
}
fn integrity(v: &Value) -> bool {
    v.as_str()
        .and_then(|s| s.strip_prefix("sha512-"))
        .is_some_and(|s| base64(&json!(s), Some(64)))
}
fn timestamp(v: &Value) -> Option<i64> {
    let s = v.as_str()?;
    if !s.is_ascii() || ![20, 24].contains(&s.len()) || !s.ends_with('Z') {
        return None;
    }
    let parsed = chrono::DateTime::parse_from_rfc3339(s).ok()?;
    let expected = parsed.to_rfc3339_opts(
        if s.len() == 20 {
            chrono::SecondsFormat::Secs
        } else {
            chrono::SecondsFormat::Millis
        },
        true,
    );
    (s == expected && parsed.timestamp_millis() >= 0).then(|| parsed.timestamp_millis())
}
fn public_key(pem: &str) -> Option<Vec<u8>> {
    if pem.contains(['\u{85}', '\u{feff}']) {
        return None;
    }
    let lines = pem.lines().collect::<Vec<_>>();
    if lines.first() != Some(&"-----BEGIN PUBLIC KEY-----") {
        return None;
    }
    let end = lines
        .iter()
        .position(|s| *s == "-----END PUBLIC KEY-----")?;
    if end < 2 || lines[end + 1..].iter().any(|s| !trim_text(s).is_empty()) {
        return None;
    }
    let encoded = lines[1..end].iter().map(|s| s.trim()).collect::<String>();
    let raw = B64.decode(&encoded).ok()?;
    if raw.len() != 44
        || raw[..12]
            != [
                0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
            ]
        || B64.encode(&raw) != encoded
    {
        return None;
    }
    Some(raw[12..].to_vec())
}
pub fn verify_document(
    bytes: &[u8],
    signature: &str,
    keys: &[String],
    now: Option<i64>,
) -> Result<Value, String> {
    let invalid = || "harness_manifest_invalid".to_string();
    if bytes.len() > 1_000_000
        || signature.len() > 1000
        || signature.contains(['\u{85}', '\u{feff}'])
    {
        return Err(invalid());
    }
    let raw = std::str::from_utf8(bytes)
        .map_err(|_| invalid())?
        .replace("\r\n", "\n");
    let sig = B64.decode(signature.trim()).map_err(|_| invalid())?;
    if sig.len() != 64 || B64.encode(&sig) != signature.trim() {
        return Err(invalid());
    }
    let message = format!("codevalanche.harness-manifest@1\n{raw}");
    if !keys.iter().filter_map(|key| public_key(key)).any(|key| {
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key)
            .verify(message.as_bytes(), &sig)
            .is_ok()
    }) {
        return Err("harness_manifest_signature_invalid".into());
    }
    let v = strict_signed_json(raw.as_bytes()).map_err(|_| invalid())?;
    if !closed(
        &v,
        &[
            "schema",
            "revision",
            "generatedAt",
            "expiresAt",
            "channel",
            "npmPins",
            "codexPack",
        ],
    ) || v["schema"] != "codevalanche.harness-manifest@1"
        || v["channel"] != "recommended"
        || !positive(&v["revision"])
    {
        return Err(invalid());
    }
    let generated = timestamp(&v["generatedAt"]).ok_or_else(invalid)?;
    let expires = timestamp(&v["expiresAt"]).ok_or_else(invalid)?;
    if expires <= generated {
        return Err(invalid());
    }
    if let Some(now) = now {
        if generated > now.saturating_add(86400000) {
            return Err("harness_manifest_future".into());
        }
        if expires <= now {
            return Err("harness_manifest_expired".into());
        }
    }
    let p = &v["npmPins"];
    if !closed(p, &["schema", "generated", "packages"])
        || p["schema"] != "codevalanche.cli-update.qualified-pins@1"
        || !p["generated"]
            .as_str()
            .is_some_and(|s| !trim_text(s).is_empty())
    {
        return Err(invalid());
    }
    let mut seen = BTreeSet::new();
    for pin in p["packages"].as_array().ok_or_else(invalid)? {
        let name = pin["packageName"]
            .as_str()
            .filter(|s| !trim_text(s).is_empty())
            .ok_or_else(invalid)?;
        if ![
            "@anthropic-ai/claude-code",
            "@google/gemini-cli",
            "@moonshot-ai/kimi-code",
        ]
        .contains(&name)
        {
            continue;
        }
        if !closed(
            pin,
            &[
                "packageName",
                "version",
                "integrity",
                "qualification",
                "nativePackage",
                "minAppVersion",
            ],
        ) || !seen.insert(name)
            || !exact_version(&pin["version"])
            || !integrity(&pin["integrity"])
            || !pin["qualification"]
                .as_str()
                .is_some_and(|s| !trim_text(s).is_empty())
            || pin.get("minAppVersion").is_some_and(|v| !exact_version(v))
        {
            return Err(invalid());
        }
        if name == "@anthropic-ai/claude-code" {
            let n = &pin["nativePackage"];
            if !closed(
                n,
                &[
                    "packageName",
                    "version",
                    "integrity",
                    "executableSize",
                    "executableSha256",
                ],
            ) || n["packageName"] != "@anthropic-ai/claude-code-win32-x64"
                || n["version"] != pin["version"]
                || !integrity(&n["integrity"])
                || !positive(&n["executableSize"])
                || !hex(&n["executableSha256"])
            {
                return Err(invalid());
            }
        } else if pin.get("nativePackage").is_some() {
            return Err(invalid());
        }
    }
    if let Some(pack) = v.get("codexPack") {
        codex_descriptor(pack)?;
    }
    Ok(v)
}
fn safe_file(file: &str) -> bool {
    !file.is_empty()
        && !file.contains(['\\', ':', '*', '?', '"', '<', '>', '|'])
        && !file.chars().any(char::is_control)
        && file.split('/').all(|p| {
            !p.is_empty()
                && !p.starts_with('.')
                && !p.ends_with(['.', ' '])
                && !matches!(
                    p.split('.')
                        .next()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .as_str(),
                    "con"
                        | "prn"
                        | "aux"
                        | "nul"
                        | "com1"
                        | "com2"
                        | "com3"
                        | "com4"
                        | "com5"
                        | "com6"
                        | "com7"
                        | "com8"
                        | "com9"
                        | "lpt1"
                        | "lpt2"
                        | "lpt3"
                        | "lpt4"
                        | "lpt5"
                        | "lpt6"
                        | "lpt7"
                        | "lpt8"
                        | "lpt9"
                )
        })
}
pub fn codex_descriptor(pack: &Value) -> Result<Value, String> {
    let invalid = || "harness_manifest_codex_invalid".to_string();
    if !closed(
        pack,
        &[
            "cliVersion",
            "minAppVersion",
            "descriptor",
            "descriptorSha256",
            "executableSha256",
            "archive",
            "publisher",
        ],
    ) || !exact_version(&pack["cliVersion"])
        || pack.get("minAppVersion").is_some_and(|v| !exact_version(v))
        || !hex(&pack["descriptorSha256"])
        || !hex(&pack["executableSha256"])
    {
        return Err(invalid());
    }
    let raw = pack["descriptor"].as_str().ok_or_else(invalid)?;
    if pack["descriptorSha256"] != format!("{:x}", Sha256::digest(raw.as_bytes())) {
        return Err(invalid());
    }
    let a = &pack["archive"];
    let p = &pack["publisher"];
    if !closed(a, &["sizeBytes", "sha256", "sha512"])
        || !a["sizeBytes"]
            .as_u64()
            .is_some_and(|n| (1..=400000000).contains(&n))
        || !hex(&a["sha256"])
        || !base64(&a["sha512"], Some(64))
        || !closed(p, &["version", "npmSignature", "thumbprintSha256"])
        || p["version"] != format!("{}-win32-{}", pack["cliVersion"].as_str().unwrap(), codevalanche_engine_control::windows_packs::ARCH)
        || !base64(&p["npmSignature"], None)
        || !hex(&p["thumbprintSha256"])
    {
        return Err(invalid());
    }
    let mut d = strict_signed_json(raw.as_bytes()).map_err(|_| invalid())?;
    if !closed(
        &d,
        &[
            "format",
            "packId",
            "engine",
            "engineVersion",
            "packRevision",
            "os",
            "arch",
            "accelerators",
            "artifactFormats",
            "operations",
            "protocolVersions",
            "entrypoint",
            "payload",
        ],
    ) {
        return Err(invalid());
    }
    for key in ["packId", "engine", "engineVersion", "entrypoint"] {
        let text = d[key]
            .as_str()
            .ok_or_else(invalid)?
            .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
            .to_owned();
        d[key] = json!(text);
    }
    if d["format"] != "codevalanche-runtime-pack/v1"
        || d["packId"] != codevalanche_engine_control::windows_packs::CODEX
        || d["engine"] != "OpenAI Codex CLI"
        || d["engineVersion"] != pack["cliVersion"]
        || d["entrypoint"] != "bin/codex.exe"
        || !positive(&d["packRevision"])
    {
        return Err(invalid());
    }
    for (key, expected) in [
        ("os", json!(["windows"])),
        ("arch", json!([codevalanche_engine_control::windows_packs::ARCH])),
        ("accelerators", json!(["cpu"])),
        ("artifactFormats", json!(["native-cli"])),
        ("operations", json!(["codex"])),
        ("protocolVersions", json!([1])),
    ] {
        if d[key] != expected {
            return Err(invalid());
        }
    }
    let mut seen = BTreeSet::new();
    let mut entry = false;
    let rows = d["payload"]
        .as_array_mut()
        .filter(|a| !a.is_empty())
        .ok_or_else(invalid)?;
    for row in rows {
        if !closed(row, &["file", "sizeBytes", "sha256"]) {
            return Err(invalid());
        }
        for key in ["file", "sha256"] {
            let text = row[key]
                .as_str()
                .ok_or_else(invalid)?
                .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
                .to_owned();
            row[key] = json!(text);
        }
        let file = row["file"].as_str().ok_or_else(invalid)?;
        if !safe_file(file)
            || !seen.insert(file.to_owned())
            || !positive(&row["sizeBytes"])
            || !hex(&row["sha256"])
        {
            return Err(invalid());
        }
        if file == "bin/codex.exe" {
            entry = row["sha256"] == pack["executableSha256"];
        }
    }
    if !entry {
        return Err(invalid());
    }
    Ok(d)
}
fn keys_from_document(bytes: &[u8]) -> Result<Vec<String>, String> {
    let invalid = || "harness_manifest_trusted_keys_invalid".to_string();
    if bytes.len() > 16384 {
        return Err(invalid());
    }
    let v = strict_signed_json(bytes).map_err(|_| invalid())?;
    if !closed(&v, &["schema", "keys"])
        || v["schema"] != "codevalanche.harness-manifest.trusted-keys@1"
    {
        return Err(invalid());
    }
    let rows = v["keys"]
        .as_array()
        .filter(|r| (1..=8).contains(&r.len()))
        .ok_or_else(invalid)?;
    let mut ids = BTreeSet::new();
    let mut keys = BTreeSet::new();
    let mut owner = false;
    let mut result = vec![];
    for row in rows {
        let id = row["id"].as_str().ok_or_else(invalid)?;
        let pem = row["publicKeyPem"].as_str().ok_or_else(invalid)?;
        if !closed(row, &["id", "role", "publicKeyPem"])
            || id.is_empty()
            || id.len() > 63
            || !id.as_bytes()[0].is_ascii_alphanumeric()
            || !id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            || !ids.insert(id)
            || !keys.insert(public_key(pem).ok_or_else(invalid)?)
        {
            return Err(invalid());
        }
        if row["role"] == "owner" {
            owner = true
        } else if row["role"] != "robot" {
            return Err(invalid());
        }
        result.push(pem.into());
    }
    if !owner {
        return Err(invalid());
    }
    Ok(result)
}
fn trusted(ctx: &Context) -> Result<Vec<String>, String> {
    let compiled = keys_from_document(KEYS.as_bytes())?;
    let resources = ctx
        .env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
        .filter(|p| Path::new(p).is_absolute())
        .ok_or("harness_manifest_trusted_keys_invalid")?;
    let bytes = storage::read_bytes(
        &Path::new(resources).join("runtime-packs/codevalanche-harness-manifest-trusted-keys.json"),
        16384,
    )?
    .ok_or("harness_manifest_trusted_keys_invalid")?;
    let keys = keys_from_document(&bytes)?;
    if keys.iter().any(|key| {
        !compiled
            .iter()
            .any(|pin| public_key(key) == public_key(pin))
    }) {
        return Err("harness_manifest_trusted_keys_invalid".into());
    }
    Ok(keys)
}
pub struct SignedSource {
    pub manifest: Value,
    pub bytes: String,
    pub signature: String,
    pub descriptor: Value,
}
/// The pair this installation holds: the high-water record, else the legacy
/// `accepted.json`/`accepted.sig` aliases. `None` when neither exists yet.
fn held_pair(ctx: &Context) -> Result<Option<(String, String, bool)>, String> {
    let root = ctx.user_data.join("harness-manifest");
    let high = storage::read_bytes(&root.join("high-water.json"), 6_001_512)?
        .map(|bytes| {
            strict_signed_json(&bytes)
                .map_err(|_| "harness_manifest_high_water_invalid".to_string())
        })
        .transpose()?;
    if let Some(v) = high {
        if !closed(&v, &["schema", "bytes", "signature"])
            || v["schema"] != "codevalanche.harness-manifest.high-water@1"
        {
            return Err("harness_manifest_high_water_invalid".into());
        }
        return Ok(Some((
            v["bytes"]
                .as_str()
                .ok_or("harness_manifest_high_water_invalid")?
                .to_owned(),
            v["signature"]
                .as_str()
                .ok_or("harness_manifest_high_water_invalid")?
                .to_owned(),
            true,
        )));
    }
    let bytes = storage::read_bytes(&root.join("accepted.json"), 1_000_000)?;
    let signature = storage::read_bytes(&root.join("accepted.sig"), 1000)?;
    match (bytes, signature) {
        (None, None) => Ok(None),
        (Some(bytes), Some(signature)) => Ok(Some((
            String::from_utf8(bytes).map_err(|_| "harness_manifest_file_invalid")?,
            String::from_utf8(signature)
                .map_err(|_| "harness_manifest_file_invalid")?
                .trim()
                .into(),
            false,
        ))),
        _ => Err("harness_manifest_file_invalid".into()),
    }
}
pub fn current_codex_source(ctx: &Context) -> Result<SignedSource, String> {
    let root = ctx.user_data.join("harness-manifest");
    let (bytes, signature, had_high) = held_pair(ctx)?.ok_or("harness_manifest_file_invalid")?;
    let keys = trusted(ctx)?;
    let manifest = verify_document(bytes.as_bytes(), &signature, &keys, Some(ctx.now_ms))?;
    let pack = &manifest["codexPack"];
    let descriptor = codex_descriptor(pack)?;
    let app = ctx
        .env("CODEVALANCHE_DESKTOP_CURRENT_VERSION")
        .or_else(|| ctx.env("npm_package_version"))
        .map(str::to_owned)
        .unwrap_or_else(|| {
            crate::json_compat::from_str(include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../../package.json"
            )))
            .unwrap()["version"]
                .as_str()
                .unwrap()
                .into()
        });
    let app = crate::models::catalog::app_release_version(&app).to_owned();
    if !version(&app) {
        return Err("harness_manifest_version_invalid".into());
    }
    if let Some(min) = pack["minAppVersion"].as_str() {
        let core = |s: &str| {
            s.split('-')
                .next()
                .unwrap_or("")
                .split('.')
                .filter_map(|n| n.parse::<u64>().ok())
                .collect::<Vec<_>>()
        };
        if core(&app) < core(min) {
            return Err("harness_manifest_app_too_old".into());
        }
    }
    static FLOORS: OnceLock<Mutex<BTreeMap<PathBuf, (u64, String)>>> = OnceLock::new();
    let mut floors = FLOORS
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| "harness_manifest_high_water_invalid")?;
    let revision = manifest["revision"].as_u64().unwrap();
    let digest = format!(
        "{:x}",
        Sha256::digest(bytes.replace("\r\n", "\n").as_bytes())
    );
    if floors
        .get(&ctx.user_data)
        .is_some_and(|(old, hash)| revision < *old || revision == *old && digest != *hash)
    {
        return Err("harness_manifest_revision_rollback".into());
    }
    floors.insert(ctx.user_data.clone(), (revision, digest));
    if !had_high {
        storage::write_json_atomic(
            &root.join("high-water.json"),
            &json!({"schema":"codevalanche.harness-manifest.high-water@1","bytes":bytes,"signature":signature}),
        )?;
    }
    Ok(SignedSource {
        manifest,
        bytes,
        signature,
        descriptor,
    })
}
/// The rolling release the harness manifest robot publishes to
/// (`scripts/harness-manifest/README.md`), the same URL Node's store read.
pub const URL: &str = "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/harness-manifest/codevalanche-harness-manifest.v1.json";
fn digest(bytes: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(bytes.replace("\r\n", "\n").as_bytes())
    )
}
/// Accepts a newer signed pair: verified against the trusted keys and the clock,
/// never a lower revision, never other bytes under the same revision. The
/// high-water record and the legacy aliases are written together, so the pack
/// install (`current_codex_source`) and the inventory read the same pair.
/// `Ok(true)` when a newer revision was stored.
pub fn accept(ctx: &Context, bytes: &[u8], signature: &[u8]) -> Result<bool, String> {
    accept_with_keys(ctx, &trusted(ctx)?, bytes, signature)
}
fn accept_with_keys(
    ctx: &Context,
    keys: &[String],
    bytes: &[u8],
    signature: &[u8],
) -> Result<bool, String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| "harness_manifest_invalid")?
        .to_owned();
    let signature = std::str::from_utf8(signature)
        .map_err(|_| "harness_manifest_signature_invalid")?
        .trim()
        .to_owned();
    let next = verify_document(text.as_bytes(), &signature, keys, Some(ctx.now_ms))?;
    let revision = next["revision"]
        .as_u64()
        .ok_or("harness_manifest_invalid")?;
    if let Some((held_bytes, held_signature, _)) = held_pair(ctx)? {
        // Expiry does not erase the revision floor. A reader missing the
        // stored signer cannot compare revisions safely, so leave it intact.
        let held = verify_document(held_bytes.as_bytes(), &held_signature, keys, None)
            .map_err(|_| "harness_manifest_high_water_invalid".to_string())?;
        let old = held["revision"]
            .as_u64()
            .ok_or("harness_manifest_high_water_invalid")?;
        if revision < old {
            return Err("harness_manifest_revision_rollback".into());
        }
        if revision == old {
            return if digest(&text) == digest(&held_bytes) {
                Ok(false)
            } else {
                Err("harness_manifest_revision_conflict".into())
            };
        }
    }
    let root = ctx.user_data.join("harness-manifest");
    storage::write_json_atomic(
        &root.join("high-water.json"),
        &json!({"schema":"codevalanche.harness-manifest.high-water@1","bytes":text,"signature":signature}),
    )?;
    storage::write_bytes_atomic(&root.join("accepted.json"), text.as_bytes())?;
    storage::write_bytes_atomic(
        &root.join("accepted.sig"),
        format!("{signature}\n").as_bytes(),
    )?;
    Ok(true)
}
/// Downloads the published pair and accepts it when it is newer.
pub fn refresh(ctx: &Context) -> Result<bool, String> {
    if !ctx.secret_authority_current() {
        return Ok(false);
    }
    let started = std::time::Instant::now();
    let failure = "harness_manifest_download_failed";
    let bytes = crate::release_asset::fetch(ctx, URL, 1_000_000, started, failure)?;
    let signature =
        crate::release_asset::fetch(ctx, &format!("{URL}.sig"), 1000, started, failure)?;
    accept(ctx, &bytes, &signature)
}
#[derive(Default)]
struct Due {
    last: Option<i64>,
    flight: bool,
}
/// Starts a background refresh at most every six hours per installation (the
/// model catalog's cadence); a stored newer revision bumps `generation`, so
/// the runtime inventory recomputes the Codex recommendation.
pub fn ensure(ctx: &Context, generation: std::sync::Arc<std::sync::atomic::AtomicU64>) {
    if ctx
        .env("CODEVALANCHE_DESKTOP_CURRENT_VERSION")
        .is_none_or(|s| s.trim().is_empty())
    {
        return;
    }
    static FLIGHTS: OnceLock<Mutex<BTreeMap<PathBuf, Due>>> = OnceLock::new();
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
fn version_core(s: &str) -> Vec<u64> {
    s.split(['-', '+'])
        .next()
        .unwrap_or("")
        .split('.')
        .filter_map(|n| n.parse::<u64>().ok())
        .collect()
}
/// The Codex row's signed recommendation, as the renderer reads it
/// (`readCodevalancheDesktopCliRecommendation`): `recommendation`, the
/// `qualifiedTarget` version and whether it is newer than `detected`.
pub fn codex_recommendation(
    ctx: &Context,
    detected: Option<&str>,
) -> (Value, Option<String>, bool) {
    match current_codex_source(ctx) {
        Ok(source) => {
            let pack = &source.manifest["codexPack"];
            let target = pack["cliVersion"].as_str().map(str::to_owned);
            let newer = match (detected, target.as_deref()) {
                (Some(have), Some(want)) => version_core(want) > version_core(have),
                (None, Some(_)) => true,
                _ => false,
            };
            (
                json!({"source":"manifest","status":"accepted","revision":source.manifest["revision"],"generatedAt":source.manifest["generatedAt"],"expiresAt":source.manifest["expiresAt"],"canActivate":target.is_some(),"minAppVersion":pack.get("minAppVersion").cloned().unwrap_or(Value::Null),"errorCode":null}),
                target,
                newer,
            )
        }
        Err(code) => {
            let status = match code.as_str() {
                "harness_manifest_expired" => "expired",
                "harness_manifest_file_invalid" if matches!(held_pair(ctx), Ok(None)) => "missing",
                _ => "unavailable",
            };
            let error = if status == "missing" {
                Value::Null
            } else {
                json!(code)
            };
            (
                json!({"source":"manifest","status":status,"revision":null,"generatedAt":null,"expiresAt":null,"canActivate":false,"minAppVersion":null,"errorCode":error}),
                None,
                false,
            )
        }
    }
}
pub fn anchored_pack(ctx: &Context, root: &Path) -> Result<Value, String> {
    let bytes = storage::read_bytes(
        &PathBuf::from(format!("{}.manifest.json", root.display())),
        1_000_000,
    )?
    .ok_or("runtime_pack_verification_failed")?;
    let signature = String::from_utf8(
        storage::read_bytes(
            &PathBuf::from(format!("{}.manifest.json.sig", root.display())),
            1000,
        )?
        .ok_or("runtime_pack_verification_failed")?,
    )
    .map_err(|_| "runtime_pack_verification_failed")?;
    let manifest = verify_document(&bytes, &signature, &trusted(ctx)?, None)?;
    codex_descriptor(&manifest["codexPack"])?;
    Ok(manifest["codexPack"].clone())
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-manifest.rs"
    ));
}
#[cfg(test)]
mod refresh_tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-manifest-refresh.rs"
    ));
}
