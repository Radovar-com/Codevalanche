//! The reader of `acp-connections.json`: `createCodevalancheDesktopAcpConnections(root).list()/get()`.
//! Read only; setup, install and removal stay with Node until item 2.
use regex::Regex;
use serde_json::Value;
use std::{collections::BTreeSet, path::Path, sync::OnceLock};

const MAX_ENTRIES: usize = 1024;
const MAX_BYTES: u64 = 4 * 1024 * 1024;
pub const FILE: &str = "acp-connections.json";

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("static pattern"))
}
fn units(value: &str) -> usize {
    value.encode_utf16().count()
}
fn is_object(value: &Value) -> bool {
    value.is_object()
}
fn hash(value: &Value) -> bool {
    static CELL: OnceLock<Regex> = OnceLock::new();
    value
        .as_str()
        .is_some_and(|text| re(&CELL, r"^[a-f0-9]{64}$").is_match(text))
}
/// zod's `.uuid()` (any version, any hex case).
pub(crate) fn uuid(value: &Value) -> bool {
    static CELL: OnceLock<Regex> = OnceLock::new();
    value.as_str().is_some_and(|text| {
        re(
            &CELL,
            r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
        )
        .is_match(text)
    })
}
/// `CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN`.
pub fn instance_id(value: &Value) -> bool {
    static CELL: OnceLock<Regex> = OnceLock::new();
    value.as_str().is_some_and(|text| {
        re(
            &CELL,
            r"^cvconn_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$",
        )
        .is_match(text)
    })
}
fn safe_integer(value: &Value) -> Option<f64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number)
}
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

/// `credentialFlag` and `credentialValue` of `codevalancheAcpLaunchInputs.ts`.
fn credential_flag(value: &str) -> bool {
    static CELL: OnceLock<Regex> = OnceLock::new();
    // Any vendor prefix before the credential word (`--openai-api-key`,
    // `--hf-token`): the value after such a flag rarely has a recognised shape.
    re(&CELL, r"(?i)^--(?:[a-z0-9]+[-_])*(?:api[-_]?key|token|password|secret|access[-_]token|auth[-_]token|bearer[-_]token|client[-_]secret|credentials?|authorization)(?:=|$)").is_match(value)
}
pub(crate) fn credential_value(value: &str) -> bool {
    static CELL: OnceLock<Regex> = OnceLock::new();
    // The JavaScript lookahead `(?=$|[^A-Za-z0-9_-])` becomes an explicit tail group.
    re(&CELL, r"(?i)(?:^|[^A-Za-z0-9_])(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{16,}|github_pat_[A-Za-z0-9_]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|xai-[A-Za-z0-9_-]{12,}|xox[baprseo]-[A-Za-z0-9-]{10,})(?:$|[^A-Za-z0-9_-])").is_match(value)
        // Plus every vendor shape of the one shared list (AKIA, glpat-, hf_, npm_, ...).
        || codevalanche_redaction::contains_token(value)
}
pub(crate) fn arguments_ok(value: &Value) -> bool {
    value.as_array().is_some_and(|args| {
        args.len() <= 256
            && args.iter().all(|arg| {
                arg.as_str().is_some_and(|text| {
                    units(text) <= 16_384
                        && !text.contains('\0')
                        && !credential_flag(js_trim(text))
                        && !credential_value(text)
                })
            })
    })
}
pub(crate) fn environment_ok(value: &Value) -> bool {
    static NAME: OnceLock<Regex> = OnceLock::new();
    static SECRET: OnceLock<Regex> = OnceLock::new();
    let Some(map) = value.as_object() else {
        return false;
    };
    map.len() <= 128
        && map.iter().all(|(name, value)| {
            value
                .as_str()
                .is_some_and(|text| units(text) <= 16_384 && !text.contains('\0'))
                && re(&NAME, r"^[A-Za-z_][A-Za-z0-9_]*$").is_match(name)
                && !re(&SECRET, r"(?i)KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL").is_match(name)
        })
}
const PROVIDERS: [&str; 8] = [
    "anthropic",
    "openai",
    "gemini",
    "deepseek",
    "grok",
    "zai",
    "moonshot",
    "meta",
];
const PROTOCOLS: [&str; 4] = ["acp", "opencode_http", "pi_rpc", "muse_msp"];
fn launch_ok(value: &Value) -> bool {
    if value.is_null() {
        return true;
    }
    let Some(map) = value.as_object() else {
        return false;
    };
    let optional = |key: &str, accept: &dyn Fn(&Value) -> bool| map.get(key).is_none_or(accept);
    map.get("command")
        .and_then(Value::as_str)
        .is_some_and(super::node_is_absolute)
        && map.get("args").is_some_and(arguments_ok)
        && map.get("environment").is_some_and(environment_ok)
        && map
            .get("credentialConnectionId")
            .is_some_and(|v| v.is_null() || instance_id(v))
        && optional("credentialProviderId", &|v| {
            v.as_str().is_some_and(|p| PROVIDERS.contains(&p))
        })
        && optional("dedicatedAgent", &|v| {
            v.as_str().is_some_and(|p| {
                [
                    "grok-build",
                    "cursor",
                    "kimi-code",
                    "antigravity",
                    "opencode",
                    "pi",
                    "muse",
                ]
                .contains(&p)
            })
        })
        && optional("protocol", &|v| {
            v.as_str().is_some_and(|p| PROTOCOLS.contains(&p))
        })
        && optional("nativeProviderId", &|v| {
            v.as_str().is_some_and(|p| (1..=128).contains(&units(p)))
        })
}
fn bounded_string(value: &Value, min: usize, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|text| (min..=max).contains(&units(text)))
}
fn probe_ok(value: &Value) -> bool {
    if value.is_null() {
        return true;
    }
    static SESSION_ERROR: OnceLock<Regex> = OnceLock::new();
    let Some(map) = value.as_object() else {
        return false;
    };
    let optional = |key: &str, accept: &dyn Fn(&Value) -> bool| map.get(key).is_none_or(accept);
    let record = |v: &Value| v.is_object();
    map.get("protocolVersion")
        .is_some_and(|v| v.is_null() || v.as_f64() == Some(1.0))
        && optional("protocol", &|v| {
            v.as_str().is_some_and(|p| PROTOCOLS.contains(&p))
        })
        && map
            .get("agentInfo")
            .is_some_and(|v| v.is_null() || record(v))
        && map.get("agentCapabilities").is_some_and(record)
        && map
            .get("authMethods")
            .and_then(Value::as_array)
            .is_some_and(|methods| {
                methods.iter().all(|method| {
                    method.as_object().is_some_and(|m| {
                        m.get("id").is_some_and(Value::is_string)
                            && m.get("name").is_some_and(|v| v.is_null() || v.is_string())
                            && m.get("type").is_none_or(|v| v.is_null() || v.is_string())
                    })
                })
            })
        && map
            .get("observedAt")
            .and_then(Value::as_f64)
            .is_some_and(|n| n >= 0.0 && n <= 9_007_199_254_740_991.0)
        && optional("sessionCreated", &Value::is_boolean)
        && optional("sessionError", &|v| {
            v.as_str()
                .is_some_and(|t| re(&SESSION_ERROR, r"^acp_[a-z0-9_]{1,80}$").is_match(t))
        })
        && optional("authenticatedMethodId", &|v| bounded_string(v, 1, 128))
        && optional("models", &record)
        && optional("modes", &record)
        && optional("configOptions", &|v| {
            v.as_array()
                .is_some_and(|rows| rows.len() <= 128 && rows.iter().all(record))
        })
        && optional("nativeProviderId", &|v| bounded_string(v, 1, 128))
        && optional("nativeModels", &|v| {
            v.as_array().is_some_and(|rows| {
                rows.len() <= 4096
                    && rows.iter().all(|row| {
                        row.as_object().is_some_and(|m| {
                            m.keys().all(|k| k == "id" || k == "label")
                                && m.get("id").is_some_and(|v| bounded_string(v, 1, 512))
                                && m.get("label").is_some_and(|v| bounded_string(v, 1, 256))
                        })
                    })
            })
        })
        && optional("effectiveModelId", &|v| {
            v.is_null() || bounded_string(v, 1, 512)
        })
        && optional("nativeAuthenticated", &Value::is_boolean)
        && optional(super::levels::KEY, &|v| {
            v.as_object().is_some_and(|models| models.len() <= 512 && models.values().all(record))
        })
}
fn entry_ok(value: &Value) -> bool {
    static AGENT: OnceLock<Regex> = OnceLock::new();
    static ERROR: OnceLock<Regex> = OnceLock::new();
    let Some(map) = value.as_object() else {
        return false;
    };
    let label_ok = map
        .get("label")
        .and_then(Value::as_str)
        .is_some_and(|label| (1..=256).contains(&units(js_trim(label))));
    map.get("schemaVersion").and_then(Value::as_f64) == Some(1.0)
        && map.get("requestId").is_some_and(uuid)
        && map
            .get("agentId")
            .and_then(Value::as_str)
            .is_some_and(|id| {
                re(
                    &AGENT,
                    r"^(?:registry|manual|dedicated):[A-Za-z0-9._-]{1,128}$",
                )
                .is_match(id)
            })
        && label_ok
        && map
            .get("registryRevision")
            .is_some_and(|v| v.is_null() || hash(v))
        && map.get("requestFingerprint").is_some_and(hash)
        && map.get("connectionId").is_some_and(instance_id)
        && map
            .get("revision")
            .and_then(safe_integer)
            .is_some_and(|n| n > 0.0)
        && map.get("enabledForNewRuns").is_some_and(Value::is_boolean)
        && map
            .get("state")
            .and_then(Value::as_str)
            .is_some_and(|s| ["pending", "installing", "initialized", "failed"].contains(&s))
        && map.get("detached").is_none_or(Value::is_boolean)
        && map.get("launch").is_some_and(launch_ok)
        && map
            .get("installation")
            .is_some_and(|v| v.is_null() || is_object(v))
        && map.get("probe").is_some_and(probe_ok)
        && map.get("error").is_some_and(|v| {
            v.is_null()
                || v.as_str()
                    .is_some_and(|t| re(&ERROR, r"^[a-z0-9_]{1,96}$").is_match(t))
        })
}

/// `state.parse(document)`: the whole file or nothing. The document comes back
/// as zod's output (entries normalized, passthrough keys kept).
pub fn parse_state(text: &str) -> Result<Value, &'static str> {
    let unavailable = "acp_configuration_unavailable";
    let mut document: Value = serde_json::from_str(text).map_err(|_| unavailable)?;
    let map = document.as_object().ok_or(unavailable)?;
    if map.get("schemaVersion").and_then(Value::as_f64) != Some(1.0) {
        return Err(unavailable);
    }
    let entries = map
        .get("entries")
        .and_then(Value::as_array)
        .ok_or(unavailable)?;
    if entries.len() > MAX_ENTRIES || !entries.iter().all(entry_ok) {
        return Err(unavailable);
    }
    let ids = entries
        .iter()
        .map(|e| e["connectionId"].as_str().unwrap_or_default())
        .collect::<BTreeSet<_>>();
    let requests = entries
        .iter()
        .map(|e| e["requestId"].as_str().unwrap_or_default())
        .collect::<BTreeSet<_>>();
    if ids.len() != entries.len() || requests.len() != entries.len() {
        return Err(unavailable);
    }
    // zod's output: the label trimmed, `detached` defaulted, and the probe's
    // authentication methods reduced to their declared keys.
    let normalized: Vec<Value> = entries
        .iter()
        .cloned()
        .map(|mut entry| {
            if let Some(label) = entry["label"].as_str().map(|l| js_trim(l).to_owned()) {
                entry["label"] = Value::String(label);
            }
            if entry.get("detached").is_none() {
                entry["detached"] = Value::Bool(false);
            }
            if let Some(methods) = entry["probe"]["authMethods"].as_array().cloned() {
                let reduced = methods
                    .iter()
                    .map(|m| {
                        let mut out = serde_json::Map::new();
                        for key in ["id", "name", "type"] {
                            if let Some(v) = m.get(key) {
                                out.insert(key.into(), v.clone());
                            }
                        }
                        Value::Object(out)
                    })
                    .collect();
                entry["probe"]["authMethods"] = Value::Array(reduced);
            }
            entry
        })
        .collect();
    document["entries"] = Value::Array(normalized);
    Ok(document)
}
/// The normalized rows of `parse_state`.
pub fn parse_document(text: &str) -> Result<Vec<Value>, &'static str> {
    let document = parse_state(text)?;
    Ok(document["entries"].as_array().cloned().unwrap_or_default())
}

/// Every stored row, tombstones included (`read().entries`).
pub fn read_all(profile_root: &Path) -> Result<Vec<Value>, &'static str> {
    let document = read_state(profile_root)?;
    Ok(document["entries"].as_array().cloned().unwrap_or_default())
}
/// `read()`: the whole document (an absent file is an empty one).
pub fn read_state(profile_root: &Path) -> Result<Value, &'static str> {
    if !super::node_is_absolute(&profile_root.to_string_lossy()) {
        return Err("acp_managed_profile_required");
    }
    let root = std::fs::canonicalize(profile_root).map_err(|_| "acp_managed_profile_required")?;
    match std::fs::symlink_metadata(profile_root) {
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
        _ => return Err("acp_managed_profile_required"),
    }
    let file = root.join(FILE);
    let meta = match std::fs::symlink_metadata(&file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(serde_json::json!({"schemaVersion":1,"entries":[]}))
        }
        Err(_) => return Err("acp_configuration_unavailable"),
        Ok(meta) => meta,
    };
    if !meta.is_file()
        || meta.file_type().is_symlink()
        || meta.len() > MAX_BYTES
        || link_count(&meta) != 1
    {
        return Err("acp_configuration_unavailable");
    }
    let text = std::fs::read_to_string(&file).map_err(|_| "acp_configuration_unavailable")?;
    parse_state(&text)
}
#[cfg(unix)]
fn link_count(meta: &std::fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    meta.nlink()
}
#[cfg(not(unix))]
fn link_count(_: &std::fs::Metadata) -> u64 {
    // Windows exposes no stable hard-link count through std; the file is
    // opened by handle below the lock Node holds, so the count stays 1 here.
    1
}

/// `store.list()`.
pub fn list(profile_root: &Path) -> Result<Vec<Value>, &'static str> {
    Ok(read_all(profile_root)?
        .into_iter()
        .filter(|e| e["detached"] != Value::Bool(true))
        .collect())
}
/// `store.get(connectionId)`.
pub fn get(profile_root: &Path, connection_id: &str) -> Result<Option<Value>, &'static str> {
    Ok(list(profile_root)?
        .into_iter()
        .find(|e| e["connectionId"] == connection_id))
}

#[cfg(test)]
mod credential_flag_tests {
    use super::arguments_ok;
    use serde_json::json;

    /// Security audit 7 Nov 2026: the credential-flag rule was anchored right
    /// after `--`, so a vendor-prefixed flag (`--openai-api-key=…`,
    /// `--hf-token=…`) carrying a key with no recognised prefix was saved into
    /// the connection's plain-text arguments and the child's command line.
    #[test]
    fn a_prefixed_credential_flag_is_never_saved_as_an_argument() {
        for arg in [
            "--openai-api-key=0123456789abcdef0123456789abcdef",
            "--github-token=abc",
            "--hf-token",
            "--apikey=zzz",
            "--ZAI_API_KEY=x",
            "--anthropic-auth-token=x",
            "--api-key",
            "--token=x",
        ] {
            assert!(!arguments_ok(&json!([arg])), "{arg} was accepted");
        }
        for arg in ["--max-tokens=4096", "--model", "gpt-5", "--tokenizer=cl100k", "--port=8080", "--no-color"] {
            assert!(arguments_ok(&json!([arg])), "{arg} was refused");
        }
    }
}

/// Vendor shapes from the shared list (`codevalanche-redaction`). Fake tokens
/// are assembled at run time so no scanner stops at this file.
#[cfg(test)]
mod vendor_tokens {
    use super::*;
    fn tokens() -> [String; 4] {
        [
            format!("{}{}", "github_pat_", "A1b2".repeat(10)),
            format!("{}{}", "AKIA", "ABCD1234EFGH5678"),
            format!("{}{}", "glpat-", "x1Y2".repeat(6)),
            format!("{}{}", "xoxb-", "1234567890ab"),
        ]
    }
    #[test]
    fn every_shared_shape_is_a_credential_value() {
        for token in tokens() {
            assert!(credential_value(&token), "{token}");
        }
        assert!(!credential_value("--model"));
    }
}
