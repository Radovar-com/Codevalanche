//! The wire contracts of the runtime authority's private frames (zod, strict)
//! and the parsed requests they become (`codevalancheConnectionsContracts.ts`,
//! `codevalancheConnectionsPrivatePublication.ts`).
use super::{CLOUD, MAX_SAFE, PROVIDERS};
use host_json::{json, Map, Value};
// ---------------------------------------------------------------------------
// The wire contracts (zod, strict).
// ---------------------------------------------------------------------------

/// JS `String.length`: UTF-16 code units.
pub(crate) fn units(text: &str) -> usize {
    text.encode_utf16().count()
}
/// zod 4's string length: Unicode code points (a surrogate pair counts once).
pub(crate) fn zlen(text: &str) -> usize {
    text.chars().count()
}
pub(crate) fn opaque(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| (1..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
}
pub(crate) fn revision(value: &Value) -> Option<u64> {
    let n = value.as_f64()?;
    (n.is_finite() && n.fract() == 0.0 && (0.0..=MAX_SAFE).contains(&n)).then_some(n as u64)
}
/// `CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN`.
pub fn is_instance_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("cvconn_") else { return false };
    let groups: Vec<&str> = rest.split('-').collect();
    let hex = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    groups.len() == 5
        && hex(groups[0], 8)
        && hex(groups[1], 4)
        && groups[2].len() == 4
        && groups[2].starts_with('4')
        && hex(&groups[2][1..], 3)
        && groups[3].len() == 4
        && matches!(groups[3].as_bytes()[0], b'8' | b'9' | b'a' | b'b')
        && hex(&groups[3][1..], 3)
        && hex(groups[4], 12)
}
pub(crate) fn instance_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| is_instance_id(s))
}
/// zod 4 `z.string().uuid()`.
pub(crate) fn uuid(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let hex = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit());
    let g: Vec<&str> = text.split('-').collect();
    let shaped = g.len() == 5 && hex(g[0], 8) && hex(g[1], 4) && hex(g[2], 4) && hex(g[3], 4) && hex(g[4], 12);
    let general = shaped && matches!(g[2].as_bytes()[0], b'1'..=b'8') && matches!(g[3].as_bytes()[0], b'8' | b'9' | b'a' | b'b' | b'A' | b'B');
    (general || text == "00000000-0000-0000-0000-000000000000" || text.eq_ignore_ascii_case("ffffffff-ffff-ffff-ffff-ffffffffffff")).then_some(text)
}
/// zod 4 `z.string().datetime()`: `Z` only, any fraction.
pub(crate) fn datetime(value: &Value) -> bool {
    let Some(text) = value.as_str() else { return false };
    let b = text.as_bytes();
    let digits = |from: usize, to: usize| b.get(from..to).is_some_and(|d| d.iter().all(u8::is_ascii_digit));
    if b.len() < 20 || !digits(0, 4) || b[4] != b'-' || !digits(5, 7) || b[7] != b'-' || !digits(8, 10) || b[10] != b'T' {
        return false;
    }
    let (y, m, d): (u32, u32, u32) = (text[0..4].parse().unwrap(), text[5..7].parse().unwrap(), text[8..10].parse().unwrap());
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let max_day = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    if d < 1 || d > max_day {
        return false;
    }
    if !(digits(11, 13) && b[13] == b':' && digits(14, 16) && b[16] == b':' && digits(17, 19)) {
        return false;
    }
    let (h, mi, s): (u32, u32, u32) = (text[11..13].parse().unwrap(), text[14..16].parse().unwrap(), text[17..19].parse().unwrap());
    if h > 23 || mi > 59 || s > 59 {
        return false;
    }
    let rest = &text[19..];
    match rest.strip_suffix('Z') {
        Some("") => true,
        Some(fraction) => fraction.strip_prefix('.').is_some_and(|f| !f.is_empty() && f.bytes().all(|c| c.is_ascii_digit())),
        None => false,
    }
}
pub(super) fn bool_of(value: &Value) -> Option<bool> {
    value.as_bool()
}
/// A strict object: exactly the required keys plus any of the optional ones.
pub(crate) fn strict<'a>(value: &'a Value, required: &[&str], optional: &[&str]) -> Option<&'a Map<String, Value>> {
    let object = value.as_object()?;
    (required.iter().all(|key| object.contains_key(*key)) && object.keys().all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))).then_some(object)
}
pub(crate) fn provider(value: &Value) -> Option<&str> {
    value.as_str().filter(|p| PROVIDERS.contains(p))
}
pub(crate) fn credential_ref(value: &Value) -> bool {
    strict(value, &["credentialId", "version"], &[]).is_some_and(|o| opaque(&o["credentialId"]).is_some() && opaque(&o["version"]).is_some())
}
pub(crate) fn activation(value: &Value) -> Option<Value> {
    let keys = ["activationId", "connectionId", "configRevision", "credentialRef", "storeEpoch", "policyId", "policyRevision", "enabledForNewRuns"];
    let o = strict(value, &keys, &[])?;
    let valid = opaque(&o["activationId"]).is_some()
        && instance_id(&o["connectionId"]).is_some()
        && revision(&o["configRevision"]).is_some_and(|n| n > 0)
        && (o["credentialRef"].is_null() || credential_ref(&o["credentialRef"]))
        && opaque(&o["storeEpoch"]).is_some()
        && o["policyId"] == "codevalanche-api-key"
        && revision(&o["policyRevision"]) == Some(1)
        && bool_of(&o["enabledForNewRuns"]).is_some();
    // Integers are re-emitted as integers (`1.0` and `1` are one number in JS).
    valid.then(|| {
        let mut out = o.clone();
        out.insert("configRevision".into(), json!(revision(&o["configRevision"])));
        out.insert("policyRevision".into(), json!(1));
        Value::Object(out)
    })
}
/// `normalizeCodevalancheCompatibleCloudBaseUrl` (syntax only).
pub(crate) fn compatible_cloud_config(value: &Value) -> Option<Value> {
    let object = strict(value, &["baseUrl", "protocol"], &[])?;
    if object["protocol"] != "chat_completions" {
        return None;
    }
    let raw = object["baseUrl"].as_str()?;
    if raw.is_empty()
        || units(raw) > 2048
        || crate::trim_ecma(raw) != raw
        || !raw.get(..8).is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
        || raw.get(8..).is_some_and(|rest| rest.split('/').next().is_some_and(|authority| authority.contains('@')))
        || raw.chars().any(|c| c <= ' ' || c == '\u{7f}' || matches!(c, '\\' | '?' | '#'))
        || raw.as_bytes().windows(3).any(|part| {
            part[0] == b'%' && std::str::from_utf8(&part[1..]).ok().and_then(|hex| u8::from_str_radix(hex, 16).ok()).is_some_and(|byte| byte <= 31 || byte == 127)
        })
    {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let url::Host::Domain(host) = url.host()? else { return None };
    if !host.contains('.')
        || host.ends_with('.')
        || host.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        || host.split('.').any(|label| {
            label.is_empty() || label.len() > 63 || label.starts_with('-') || label.ends_with('-') || !label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
        || matches!(host.rsplit('.').next()?, "localhost" | "local" | "internal" | "lan" | "home")
    {
        return None;
    }
    Some(json!({"baseUrl": url.as_str().trim_end_matches('/'), "protocol": "chat_completions"}))
}
/// `CodevalancheConnectionRunConfigSchema`: `{}` or the compatible-cloud pair, normalized.
pub(crate) fn run_config(value: &Value) -> Option<Value> {
    if value.as_object().is_some_and(Map::is_empty) {
        return Some(json!({}));
    }
    compatible_cloud_config(value)
}
pub(super) fn secret(value: &Value) -> Option<Option<&str>> {
    match value {
        Value::Null => Some(None),
        Value::String(s) if (1..=8192).contains(&zlen(s)) => Some(Some(s)),
        _ => None,
    }
}
pub(super) fn effect(value: &Value) -> Option<&str> {
    value.as_str().filter(|e| matches!(*e, "revoke_active" | "preserve_active"))
}

/// One private binding (`CodevalancheConnectionPrivateBindingSchema`). Never
/// printed: its `Debug` is redacted.
#[derive(Clone)]
pub(super) struct Binding {
    /// The five keys, `runConfig` normalized.
    pub(super) value: Value,
}
impl std::fmt::Debug for Binding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Binding({})", self.id())
    }
}
impl Binding {
    pub(super) fn parse(value: &Value) -> Option<Self> {
        let o = strict(value, &["connectionId", "providerId", "activation", "credentialValue", "runConfig"], &[])?;
        let id = instance_id(&o["connectionId"])?;
        let provider = provider(&o["providerId"])?;
        let normalized_activation = activation(&o["activation"])?;
        let credential = secret(&o["credentialValue"])?;
        let config = run_config(&o["runConfig"])?;
        if (provider == CLOUD) != config.as_object().is_some_and(|c| c.contains_key("baseUrl")) {
            return None;
        }
        if id != o["activation"]["connectionId"] || credential.is_none() != o["activation"]["credentialRef"].is_null() {
            return None;
        }
        Some(Self { value: json!({"connectionId": o["connectionId"], "providerId": o["providerId"], "activation": normalized_activation, "credentialValue": o["credentialValue"], "runConfig": config}) })
    }
    pub(super) fn id(&self) -> &str {
        self.value["connectionId"].as_str().unwrap_or("")
    }
    pub(super) fn provider(&self) -> &str {
        self.value["providerId"].as_str().unwrap_or("")
    }
    pub(super) fn activation(&self) -> &Value {
        &self.value["activation"]
    }
    pub(super) fn activation_id(&self) -> &str {
        self.value["activation"]["activationId"].as_str().unwrap_or("")
    }
    pub(super) fn credential(&self) -> Option<&str> {
        self.value["credentialValue"].as_str()
    }
}


// ---------------------------------------------------------------------------
// The frames.
// ---------------------------------------------------------------------------

pub(super) struct Snapshot {
    pub(super) store_epoch: String,
    pub(super) store_revision: u64,
    pub(super) legacy_defaults: Vec<(String, String)>,
    pub(super) connections: Vec<Binding>,
    /// connection id -> (mutation id, effect)
    pub(super) recovery: Vec<(String, (String, String))>,
}
pub(super) struct FenceReq {
    pub(super) connection_id: String,
    pub(super) mutation_id: String,
    pub(super) expected_activation_id: Option<String>,
    pub(super) effect: Option<String>,
    pub(super) store_epoch: String,
}
pub(super) struct Remove {
    pub(super) store_epoch: String,
    pub(super) store_revision: u64,
    pub(super) connection_id: String,
    pub(super) provider_id: String,
    pub(super) mutation_id: String,
    pub(super) expected_activation_id: Option<String>,
    pub(super) legacy_default: bool,
    /// The frame without the store position (`#remove`'s `intent`).
    pub(super) intent: Value,
}
pub(super) struct Publish {
    pub(super) store_epoch: String,
    pub(super) store_revision: u64,
    pub(super) mutation_id: String,
    pub(super) legacy_default: bool,
    pub(super) effect: Option<String>,
    pub(super) connection_id: String,
    pub(super) provider_id: String,
    pub(super) activation: Value,
    pub(super) credential_value: Value,
    pub(super) run_config: Value,
}
pub(super) enum Request {
    Challenge,
    Inventory(Value),
    Status(String),
    Fence(FenceReq),
    Remove(Remove),
    Publish(Publish),
    Snapshot(Snapshot),
}
/// A parsed frame and the incarnation it names (`None` for a challenge).
pub(super) struct Parsed {
    pub(super) incarnation: Option<String>,
    pub(super) request: Request,
}
pub(super) fn nullable_opaque(value: &Value) -> Option<Option<String>> {
    if value.is_null() {
        return Some(None);
    }
    opaque(value).map(|s| Some(s.to_owned()))
}
pub(super) fn optional_effect(object: &Map<String, Value>) -> Option<Option<String>> {
    match object.get("mutationEffect") {
        None => Some(None),
        Some(value) => effect(value).map(|e| Some(e.to_owned())),
    }
}
/// `CodevalancheConnectionPublicDtoSchema`, normalized as zod returns it.
pub(crate) fn public_dto(value: &Value) -> Option<Value> {
    let required = ["connectionId", "providerId", "label", "configRevision", "credentialRef", "activation", "mutationState", "createdAt", "updatedAt"];
    let o = strict(value, &required, &["pendingMutationId", "configurationState", "runConfig", "keyHint"])?;
    instance_id(&o["connectionId"])?;
    if let Some(hint) = o.get("keyHint") {
        let hint = strict(hint, &["lastFour", "savedAt"], &[])?;
        let four = hint["lastFour"].as_str()?;
        if o["credentialRef"].is_null() || four.len() != 4 || !four.bytes().all(|c| (0x21..=0x7e).contains(&c)) || !datetime(&hint["savedAt"]) {
            return None;
        }
    }
    let provider_id = provider(&o["providerId"])?;
    if zlen(o["label"].as_str()?) > 256 {
        return None;
    }
    let config_revision = revision(&o["configRevision"])?;
    if !(o["credentialRef"].is_null() || credential_ref(&o["credentialRef"])) {
        return None;
    }
    let activation_value = if o["activation"].is_null() { Value::Null } else { activation(&o["activation"])? };
    if !matches!(o["mutationState"].as_str()?, "idle" | "prepared" | "mutation_pending") {
        return None;
    }
    if let Some(pending) = o.get("pendingMutationId") {
        if !pending.is_null() {
            opaque(pending)?;
        }
    }
    let unsupported = match o.get("configurationState") {
        None => false,
        Some(state) if state == "unsupported_version" => true,
        Some(_) => return None,
    };
    let normalized_config = match o.get("runConfig") {
        None => None,
        Some(config) => Some(compatible_cloud_config(config)?),
    };
    if !datetime(&o["createdAt"]) || !datetime(&o["updatedAt"]) {
        return None;
    }
    if (normalized_config.is_some() && (provider_id != CLOUD || unsupported)) || (provider_id == CLOUD && !activation_value.is_null() && normalized_config.is_none()) {
        return None;
    }
    let same_ref = |a: &Value, b: &Value| a["credentialId"] == b["credentialId"] && a["version"] == b["version"];
    let coherent = if unsupported {
        activation_value.is_null() && o["credentialRef"].is_null()
    } else if !activation_value.is_null() {
        activation_value["connectionId"] == o["connectionId"]
            && revision(&activation_value["configRevision"]) == Some(config_revision)
            && same_ref(&activation_value["credentialRef"], &o["credentialRef"])
            && activation_value["credentialRef"].is_null() == o["credentialRef"].is_null()
    } else {
        config_revision == 0 && o["credentialRef"].is_null()
    };
    if !coherent {
        return None;
    }
    let mut out = o.clone();
    out.insert("configRevision".into(), json!(config_revision));
    out.insert("activation".into(), activation_value);
    if let Some(config) = normalized_config {
        out.insert("runConfig".into(), config);
    }
    Some(Value::Object(out))
}
/// `CodevalancheConnectionsInventorySnapshotSchema` over `object`'s snapshot keys.
pub(super) fn inventory_snapshot(o: &Map<String, Value>) -> Option<Value> {
    let epoch = opaque(&o["storeEpoch"])?;
    let store_revision = revision(&o["storeRevision"])?;
    let metadata_revision = revision(&o["metadataRevision"])?;
    let mut rows = Vec::new();
    for row in o["connections"].as_array()? {
        rows.push(public_dto(row)?);
    }
    let mut seen: Vec<&str> = Vec::new();
    for row in &rows {
        let id = row["connectionId"].as_str()?;
        if seen.contains(&id) || (!row["activation"].is_null() && row["activation"]["storeEpoch"] != epoch) {
            return None;
        }
        seen.push(id);
    }
    if metadata_revision < store_revision {
        return None;
    }
    Some(json!({"storeEpoch": epoch, "storeRevision": store_revision, "metadataRevision": metadata_revision, "connections": rows}))
}
impl Request {
    /// `CodevalancheConnectionsPrivateRequestSchema.safeParse`.
    pub(super) fn parse(value: &Value) -> Option<Parsed> {
        let operation = value.as_object()?.get("operation")?.as_str()?;
        fn with(extra: &[&'static str]) -> Vec<&'static str> {
            ["operation", "incarnationId", "storeEpoch"].into_iter().chain(extra.iter().copied()).collect()
        }
        let incarnation = |o: &Map<String, Value>| uuid(&o["incarnationId"]).map(str::to_owned);
        let (incarnation_id, request) = match operation {
            "challenge" => {
                strict(value, &["operation"], &[])?;
                (None, Request::Challenge)
            }
            "inventory" => {
                let o = strict(value, &["operation", "incarnationId", "storeEpoch", "storeRevision", "metadataRevision", "connections"], &[])?;
                (incarnation(o), Request::Inventory(inventory_snapshot(o)?))
            }
            "status" => {
                let o = strict(value, &["operation", "incarnationId", "connectionId"], &[])?;
                (incarnation(o), Request::Status(instance_id(&o["connectionId"])?.to_owned()))
            }
            "fence" => {
                let o = strict(value, &with(&["connectionId", "mutationId", "expectedActivationId"]), &["mutationEffect"])?;
                (
                    incarnation(o),
                    Request::Fence(FenceReq {
                        store_epoch: opaque(&o["storeEpoch"])?.to_owned(),
                        connection_id: instance_id(&o["connectionId"])?.to_owned(),
                        mutation_id: opaque(&o["mutationId"])?.to_owned(),
                        expected_activation_id: nullable_opaque(&o["expectedActivationId"])?,
                        effect: optional_effect(o)?,
                    }),
                )
            }
            "remove" => {
                let o = strict(value, &with(&["storeRevision", "connectionId", "providerId", "mutationId", "expectedActivationId", "legacyDefault"]), &[])?;
                let expected = nullable_opaque(&o["expectedActivationId"])?;
                let legacy_default = bool_of(&o["legacyDefault"])?;
                let (connection_id, provider_id, mutation_id) = (instance_id(&o["connectionId"])?, provider(&o["providerId"])?, opaque(&o["mutationId"])?);
                (
                    incarnation(o),
                    Request::Remove(Remove {
                        store_epoch: opaque(&o["storeEpoch"])?.to_owned(),
                        store_revision: revision(&o["storeRevision"])?,
                        connection_id: connection_id.to_owned(),
                        provider_id: provider_id.to_owned(),
                        mutation_id: mutation_id.to_owned(),
                        intent: json!({"connectionId": connection_id, "providerId": provider_id, "mutationId": mutation_id, "expectedActivationId": expected, "legacyDefault": legacy_default}),
                        expected_activation_id: expected,
                        legacy_default,
                    }),
                )
            }
            "publish" => {
                let o = strict(
                    value,
                    &with(&["storeRevision", "mutationId", "legacyDefault", "connectionId", "providerId", "activation", "credentialValue", "runConfig"]),
                    &["mutationEffect"],
                )?;
                secret(&o["credentialValue"])?;
                (
                    incarnation(o),
                    Request::Publish(Publish {
                        store_epoch: opaque(&o["storeEpoch"])?.to_owned(),
                        store_revision: revision(&o["storeRevision"])?,
                        mutation_id: opaque(&o["mutationId"])?.to_owned(),
                        legacy_default: bool_of(&o["legacyDefault"])?,
                        effect: optional_effect(o)?,
                        connection_id: instance_id(&o["connectionId"])?.to_owned(),
                        provider_id: provider(&o["providerId"])?.to_owned(),
                        activation: activation(&o["activation"])?,
                        credential_value: o["credentialValue"].clone(),
                        run_config: run_config(&o["runConfig"])?,
                    }),
                )
            }
            "snapshot" => {
                let o = strict(value, &with(&["storeRevision", "legacyDefaults", "connections"]), &["recovery"])?;
                let mut legacy_defaults = Vec::new();
                for (provider_id, connection_id) in o["legacyDefaults"].as_object()? {
                    legacy_defaults.push((provider_id.clone(), instance_id(connection_id)?.to_owned()));
                }
                let mut connections = Vec::new();
                for binding in o["connections"].as_array()? {
                    connections.push(Binding::parse(binding)?);
                }
                let mut recovery = Vec::new();
                if let Some(entries) = o.get("recovery") {
                    for (id, record) in entries.as_object()? {
                        let pair = match record {
                            Value::String(_) => (opaque(record)?.to_owned(), "revoke_active".to_owned()),
                            other => {
                                let r = strict(other, &["mutationId", "mutationEffect"], &[])?;
                                (opaque(&r["mutationId"])?.to_owned(), effect(&r["mutationEffect"])?.to_owned())
                            }
                        };
                        recovery.push((id.clone(), pair));
                    }
                }
                (incarnation(o), Request::Snapshot(Snapshot { store_epoch: opaque(&o["storeEpoch"])?.to_owned(), store_revision: revision(&o["storeRevision"])?, legacy_defaults, connections, recovery }))
            }
            _ => return None,
        };
        if operation != "challenge" && incarnation_id.is_none() {
            return None;
        }
        Some(Parsed { incarnation: incarnation_id, request })
    }
    pub(super) fn store_epoch(&self) -> Option<&str> {
        match self {
            Request::Fence(f) => Some(&f.store_epoch),
            Request::Remove(r) => Some(&r.store_epoch),
            Request::Publish(p) => Some(&p.store_epoch),
            _ => None,
        }
    }
}

