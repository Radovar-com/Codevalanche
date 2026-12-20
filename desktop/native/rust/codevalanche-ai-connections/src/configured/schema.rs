//! The private publication wire schemas of `codevalancheConnectionsContracts.ts`,
//! `...Inventory.ts` and `codevalancheConnectionsPrivatePublication.ts`, as the
//! zod 4 objects check them: strict keys, exact types, the safe-integer rule, the
//! opaque-id and instance-id patterns, and the cloud endpoint transform. A value
//! that does not pass is `None`; the caller never learns why (Node never says).
use super::ojson::J;

pub const PROVIDERS: &[&str] = &[
    "anthropic", "openai", "gemini", "openrouter", "deepseek", "grok", "zai", "moonshot", "meta",
    "groq", "openai-compatible-cloud",
];
pub const CLOUD: &str = "openai-compatible-cloud";
pub const POLICY_ID: &str = "codevalanche-api-key";

fn code_points(value: &str) -> usize {
    value.chars().count()
}

/// `OpaqueIdSchema` / the epoch: 1 to 128 of `[a-zA-Z0-9_-]`.
pub fn opaque_str(value: &str) -> bool {
    let n = code_points(value);
    (1..=128).contains(&n) && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
pub fn opaque(value: &J) -> Option<String> {
    value.as_str().filter(|s| opaque_str(s)).map(str::to_owned)
}
pub fn is_hex_lower(b: u8) -> bool {
    b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
}
/// `^cvconn_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$`
pub fn instance_id_str(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("cvconn_") else { return false };
    let b = rest.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, &c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            14 => c == b'4',
            19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
            _ => is_hex_lower(c),
        })
}
pub fn instance_id(value: &J) -> Option<String> {
    value.as_str().filter(|s| instance_id_str(s)).map(str::to_owned)
}
/// zod 4's `z.string().uuid()` with no version.
pub fn zod_uuid(value: &str) -> bool {
    if value == "00000000-0000-0000-0000-000000000000" || value == "ffffffff-ffff-ffff-ffff-ffffffffffff" {
        return true;
    }
    let b = value.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, &c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            14 => (b'1'..=b'8').contains(&c),
            19 => matches!(c, b'8' | b'9' | b'a' | b'b' | b'A' | b'B'),
            _ => c.is_ascii_hexdigit(),
        })
}
/// `z.number().int().nonnegative().safe()`.
pub fn revision(value: &J) -> Option<u64> {
    match value {
        J::Num(n) if n.is_finite() && n.fract() == 0.0 && *n >= 0.0 && *n <= 9_007_199_254_740_991.0 => Some(*n as u64),
        _ => None,
    }
}
pub fn boolean(value: &J) -> Option<bool> {
    match value {
        J::Bool(b) => Some(*b),
        _ => None,
    }
}
pub fn provider(value: &J) -> Option<&'static str> {
    let s = value.as_str()?;
    PROVIDERS.iter().copied().find(|p| *p == s)
}
/// `z.string().datetime()`: `YYYY-MM-DDTHH:MM:SS(.f+)?Z`, a real calendar day.
pub fn datetime(value: &J) -> bool {
    let Some(s) = value.as_str() else { return false };
    let b = s.as_bytes();
    let d = |i: usize| b.get(i).is_some_and(u8::is_ascii_digit);
    let n = |i: usize, len: usize| -> Option<u32> {
        s.get(i..i + len).filter(|t| t.bytes().all(|c| c.is_ascii_digit())).and_then(|t| t.parse().ok())
    };
    if b.len() < 20 || !(0..4).all(d) || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return false;
    }
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) =
        (n(0, 4), n(5, 2), n(8, 2), n(11, 2), n(14, 2), n(17, 2))
    else {
        return false;
    };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => if leap { 29 } else { 28 },
        _ => return false,
    };
    if day < 1 || day > days || hour > 23 || minute > 59 || second > 59 {
        return false;
    }
    let rest = &s[19..];
    let tail = rest.strip_suffix('Z');
    match tail {
        Some("") => true,
        Some(fraction) => fraction.strip_prefix('.').is_some_and(|f| !f.is_empty() && f.bytes().all(|c| c.is_ascii_digit())),
        None => false,
    }
}

/// An object with exactly these keys (`required`) and at most these more
/// (`optional`), none unknown: `z.object({...}).strict()`.
pub fn exact<'a>(value: &'a J, required: &[&str], optional: &[&str]) -> Option<&'a [(String, J)]> {
    let J::Obj(entries) = value else { return None };
    if entries.iter().any(|(k, _)| !required.contains(&k.as_str()) && !optional.contains(&k.as_str())) {
        return None;
    }
    if required.iter().any(|r| !entries.iter().any(|(k, _)| k == r)) {
        return None;
    }
    Some(entries)
}
fn field<'a>(entries: &'a [(String, J)], key: &str) -> Option<&'a J> {
    entries.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

#[derive(Clone, Debug, PartialEq)]
pub struct CredRef {
    pub credential_id: String,
    pub version: String,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Activation {
    pub activation_id: String,
    pub connection_id: String,
    pub config_revision: u64,
    pub credential_ref: Option<CredRef>,
    pub store_epoch: String,
    pub enabled_for_new_runs: bool,
}
/// `{}` or the normalised cloud configuration.
#[derive(Clone, Debug, PartialEq)]
pub enum RunConfig {
    Empty,
    Cloud(String),
}
#[derive(Clone, Debug, PartialEq)]
pub struct Binding {
    pub connection_id: String,
    pub provider_id: &'static str,
    pub activation: Activation,
    pub credential_value: Option<String>,
    pub run_config: RunConfig,
}

pub fn cred_ref(value: &J) -> Option<Option<CredRef>> {
    if value.is_null() {
        return Some(None);
    }
    let e = exact(value, &["credentialId", "version"], &[])?;
    Some(Some(CredRef {
        credential_id: opaque(field(e, "credentialId")?)?,
        version: opaque(field(e, "version")?)?,
    }))
}
pub fn activation(value: &J) -> Option<Activation> {
    let e = exact(value, &["activationId", "connectionId", "configRevision", "credentialRef", "storeEpoch", "policyId", "policyRevision", "enabledForNewRuns"], &[])?;
    let config_revision = revision(field(e, "configRevision")?).filter(|r| *r > 0)?;
    if field(e, "policyId")?.as_str() != Some(POLICY_ID) || revision(field(e, "policyRevision")?) != Some(1) {
        return None;
    }
    Some(Activation {
        activation_id: opaque(field(e, "activationId")?)?,
        connection_id: instance_id(field(e, "connectionId")?)?,
        config_revision,
        credential_ref: cred_ref(field(e, "credentialRef")?)?,
        store_epoch: opaque(field(e, "storeEpoch")?)?,
        enabled_for_new_runs: boolean(field(e, "enabledForNewRuns")?)?,
    })
}
/// `normalizeCodevalancheCompatibleCloudBaseUrl` (the syntax policy; the
/// transport separately resolves and pins public addresses).
pub fn normalize_cloud_base_url(raw: &str) -> Option<String> {
    let units = raw.encode_utf16().count();
    if raw.is_empty() || units > 2048 || crate::trim_ecma(raw) != raw {
        return None;
    }
    if !raw.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://")) {
        return None;
    }
    if raw[8..].split('/').next().is_some_and(|authority| authority.contains('@')) {
        return None;
    }
    if raw.chars().any(|c| (c as u32) <= 32 || c == '\u{7f}' || matches!(c, '\\' | '?' | '#')) {
        return None;
    }
    let b = raw.as_bytes();
    if b.windows(3).any(|w| {
        w[0] == b'%'
            && ((w[1] == b'0' || w[1] == b'1') && w[2].is_ascii_hexdigit()
                || (w[1] == b'7' && (w[2] == b'f' || w[2] == b'F')))
    }) {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let url::Host::Domain(host) = url.host()? else { return None };
    let host = host.to_ascii_lowercase();
    if !host.contains('.')
        || host.ends_with('.')
        || host.contains(':')
        || host.bytes().all(|c| c.is_ascii_digit() || c == b'.')
        || !host.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'.')
        || host.split('.').any(|l| l.is_empty() || l.len() > 63 || l.starts_with('-') || l.ends_with('-'))
        || matches!(host.rsplit('.').next(), Some("localhost" | "local" | "internal" | "lan" | "home"))
    {
        return None;
    }
    Some(url.as_str().trim_end_matches('/').to_owned())
}
pub fn cloud_config(value: &J) -> Option<String> {
    let e = exact(value, &["baseUrl", "protocol"], &[])?;
    if field(e, "protocol")?.as_str() != Some("chat_completions") {
        return None;
    }
    normalize_cloud_base_url(field(e, "baseUrl")?.as_str()?)
}
pub fn run_config(value: &J) -> Option<RunConfig> {
    if exact(value, &[], &[]).is_some() {
        return Some(RunConfig::Empty);
    }
    cloud_config(value).map(RunConfig::Cloud)
}
fn credential_value(value: &J) -> Option<Option<String>> {
    match value {
        J::Null => Some(None),
        J::Str(s) if (1..=8192).contains(&code_points(s)) => Some(Some(s.clone())),
        _ => None,
    }
}
/// The shared refinement of `CodevalancheConnectionPrivateBindingSchema`.
pub fn make_binding(
    connection_id: String,
    provider_id: &'static str,
    activation: Activation,
    credential_value: Option<String>,
    run_config: RunConfig,
) -> Option<Binding> {
    if (provider_id == CLOUD) != matches!(run_config, RunConfig::Cloud(_)) {
        return None;
    }
    if connection_id != activation.connection_id || credential_value.is_none() != activation.credential_ref.is_none() {
        return None;
    }
    Some(Binding { connection_id, provider_id, activation, credential_value, run_config })
}
fn binding_from(e: &[(String, J)]) -> Option<Binding> {
    make_binding(
        instance_id(field(e, "connectionId")?)?,
        provider(field(e, "providerId")?)?,
        activation(field(e, "activation")?)?,
        credential_value(field(e, "credentialValue")?)?,
        run_config(field(e, "runConfig")?)?,
    )
}
pub fn binding(value: &J) -> Option<Binding> {
    binding_from(exact(value, &["connectionId", "providerId", "activation", "credentialValue", "runConfig"], &[])?)
}

/// `CodevalancheConnectionKeyHintSchema`: a saved key's last four printable characters and when it was
/// saved (owner, 9 Nov 2026). Nothing else of a key is ever on the wire.
pub fn key_hint(value: &J) -> bool {
    exact(value, &["lastFour", "savedAt"], &[]).is_some_and(|e| {
        field(e, "lastFour").and_then(J::as_str).is_some_and(|s| s.len() == 4 && s.bytes().all(|c| (0x21..=0x7e).contains(&c)))
            && field(e, "savedAt").is_some_and(datetime)
    })
}

/// `CodevalancheConnectionPublicDtoSchema`, after its transforms and refinement.
/// Returned as the zod output: only the keys the input held.
pub fn public_row(value: &J) -> Option<J> {
    let e = exact(
        value,
        &["connectionId", "providerId", "label", "configRevision", "credentialRef", "activation", "mutationState", "createdAt", "updatedAt"],
        &["pendingMutationId", "configurationState", "runConfig", "keyHint"],
    )?;
    let connection_id = instance_id(field(e, "connectionId")?)?;
    if field(e, "keyHint").is_some_and(|hint| !key_hint(hint) || field(e, "credentialRef").is_none_or(|r| matches!(r, J::Null))) {
        return None;
    }
    let provider_id = provider(field(e, "providerId")?)?;
    field(e, "label")?.as_str().filter(|s| code_points(s) <= 256)?;
    let config_revision = revision(field(e, "configRevision")?)?;
    let credential_ref = cred_ref(field(e, "credentialRef")?)?;
    let activation_value = field(e, "activation")?;
    let activation_parsed = if activation_value.is_null() { None } else { Some(activation(activation_value)?) };
    if !matches!(field(e, "mutationState")?.as_str(), Some("idle" | "prepared" | "mutation_pending")) {
        return None;
    }
    if let Some(p) = field(e, "pendingMutationId") {
        if !p.is_null() {
            opaque(p)?;
        }
    }
    let unsupported = match field(e, "configurationState") {
        None => false,
        Some(v) if v.as_str() == Some("unsupported_version") => true,
        Some(_) => return None,
    };
    let cloud = match field(e, "runConfig") {
        None => None,
        Some(v) => Some(cloud_config(v)?),
    };
    if !datetime(field(e, "createdAt")?) || !datetime(field(e, "updatedAt")?) {
        return None;
    }
    if (cloud.is_some() && (provider_id != CLOUD || unsupported))
        || (provider_id == CLOUD && activation_parsed.is_some() && cloud.is_none())
    {
        return None;
    }
    let coherent = if unsupported {
        activation_parsed.is_none() && credential_ref.is_none()
    } else if let Some(a) = &activation_parsed {
        a.connection_id == connection_id
            && a.config_revision == config_revision
            && a.credential_ref == credential_ref
    } else {
        config_revision == 0 && credential_ref.is_none()
    };
    if !coherent {
        return None;
    }
    // The zod output: known keys only, the endpoint normalised.
    let out = e
        .iter()
        .map(|(k, v)| {
            let value = match (k.as_str(), &cloud) {
                ("runConfig", Some(base)) => J::Obj(vec![
                    ("baseUrl".into(), J::Str(base.clone())),
                    ("protocol".into(), J::Str("chat_completions".into())),
                ]),
                _ => v.clone(),
            };
            (k.clone(), value)
        })
        .collect();
    Some(J::Obj(out))
}

/// `CodevalancheConnectionsInventorySnapshotSchema`: the snapshot as zod outputs it.
#[derive(Clone, Debug, PartialEq)]
pub struct Inventory {
    pub store_epoch: String,
    pub store_revision: u64,
    pub metadata_revision: u64,
    pub connections: Vec<J>,
}
impl Inventory {
    pub fn to_j(&self) -> J {
        J::Obj(vec![
            ("storeEpoch".into(), J::Str(self.store_epoch.clone())),
            ("storeRevision".into(), J::Num(self.store_revision as f64)),
            ("metadataRevision".into(), J::Num(self.metadata_revision as f64)),
            ("connections".into(), J::Arr(self.connections.clone())),
        ])
    }
}
/// A published inventory snapshot, parsed as the publication frame's.
pub fn inventory(value: &J) -> Option<Inventory> {
    match value {
        J::Obj(entries) => inventory_from(entries),
        _ => None,
    }
}
fn inventory_from(e: &[(String, J)]) -> Option<Inventory> {
    let store_epoch = opaque(field(e, "storeEpoch")?)?;
    let store_revision = revision(field(e, "storeRevision")?)?;
    let metadata_revision = revision(field(e, "metadataRevision")?)?;
    let J::Arr(rows) = field(e, "connections")? else { return None };
    let mut connections = Vec::new();
    let mut ids: Vec<String> = Vec::new();
    for row in rows {
        let parsed = public_row(row)?;
        let id = parsed.get("connectionId").and_then(J::as_str)?.to_owned();
        let row_epoch = match parsed.get("activation") {
            Some(J::Obj(_)) => parsed.get("activation").and_then(|a| a.get("storeEpoch")).and_then(J::as_str).map(str::to_owned),
            _ => None,
        };
        if ids.contains(&id) || row_epoch.is_some_and(|epoch| epoch != store_epoch) {
            return None;
        }
        ids.push(id);
        connections.push(parsed);
    }
    if metadata_revision < store_revision {
        return None;
    }
    Some(Inventory { store_epoch, store_revision, metadata_revision, connections })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Revoke,
    Preserve,
}
impl Effect {
    pub fn parse(value: &J) -> Option<Effect> {
        match value.as_str()? {
            "revoke_active" => Some(Effect::Revoke),
            "preserve_active" => Some(Effect::Preserve),
            _ => None,
        }
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct Recovery {
    pub mutation_id: String,
    pub effect: Effect,
}
#[derive(Clone, Debug)]
pub enum Request {
    Challenge,
    Inventory { incarnation: String, inventory: Inventory },
    Status { incarnation: String, connection_id: String },
    Fence { incarnation: String, epoch: String, connection_id: String, mutation_id: String, expected_activation_id: Option<String>, effect: Option<Effect> },
    Remove { incarnation: String, epoch: String, revision: u64, connection_id: String, provider_id: &'static str, mutation_id: String, expected_activation_id: Option<String>, legacy_default: bool },
    Publish { incarnation: String, epoch: String, revision: u64, mutation_id: String, legacy_default: bool, effect: Option<Effect>, connection_id: String, provider_id: &'static str, activation: Activation, credential_value: Option<String>, run_config: RunConfig },
    Snapshot { incarnation: String, epoch: String, revision: u64, legacy_defaults: Vec<(String, String)>, connections: Vec<Binding>, recovery: Option<Vec<(String, Recovery)>> },
}
fn incarnation(e: &[(String, J)]) -> Option<String> {
    field(e, "incarnationId")?.as_str().filter(|s| zod_uuid(s)).map(str::to_owned)
}
fn expected_activation(value: &J) -> Option<Option<String>> {
    if value.is_null() { Some(None) } else { opaque(value).map(Some) }
}
/// `CodevalancheConnectionsPrivateRequestSchema.safeParse(...).data`.
pub fn parse_request(value: &J) -> Option<Request> {
    let op = value.get("operation")?.as_str()?;
    match op {
        "challenge" => {
            exact(value, &["operation"], &[])?;
            Some(Request::Challenge)
        }
        "inventory" => {
            let e = exact(value, &["operation", "incarnationId", "storeEpoch", "storeRevision", "metadataRevision", "connections"], &[])?;
            Some(Request::Inventory { incarnation: incarnation(e)?, inventory: inventory_from(e)? })
        }
        "status" => {
            let e = exact(value, &["operation", "incarnationId", "connectionId"], &[])?;
            Some(Request::Status { incarnation: incarnation(e)?, connection_id: instance_id(field(e, "connectionId")?)? })
        }
        "fence" => {
            let e = exact(value, &["operation", "incarnationId", "storeEpoch", "connectionId", "mutationId", "expectedActivationId"], &["mutationEffect"])?;
            Some(Request::Fence {
                incarnation: incarnation(e)?,
                epoch: opaque(field(e, "storeEpoch")?)?,
                connection_id: instance_id(field(e, "connectionId")?)?,
                mutation_id: opaque(field(e, "mutationId")?)?,
                expected_activation_id: expected_activation(field(e, "expectedActivationId")?)?,
                effect: match field(e, "mutationEffect") { None => None, Some(v) => Some(Effect::parse(v)?) },
            })
        }
        "remove" => {
            let e = exact(value, &["operation", "incarnationId", "storeEpoch", "storeRevision", "connectionId", "providerId", "mutationId", "expectedActivationId", "legacyDefault"], &[])?;
            Some(Request::Remove {
                incarnation: incarnation(e)?,
                epoch: opaque(field(e, "storeEpoch")?)?,
                revision: revision(field(e, "storeRevision")?)?,
                connection_id: instance_id(field(e, "connectionId")?)?,
                provider_id: provider(field(e, "providerId")?)?,
                mutation_id: opaque(field(e, "mutationId")?)?,
                expected_activation_id: expected_activation(field(e, "expectedActivationId")?)?,
                legacy_default: boolean(field(e, "legacyDefault")?)?,
            })
        }
        "publish" => {
            let e = exact(value, &["operation", "incarnationId", "storeEpoch", "storeRevision", "mutationId", "legacyDefault", "connectionId", "providerId", "activation", "credentialValue", "runConfig"], &["mutationEffect"])?;
            Some(Request::Publish {
                incarnation: incarnation(e)?,
                epoch: opaque(field(e, "storeEpoch")?)?,
                revision: revision(field(e, "storeRevision")?)?,
                mutation_id: opaque(field(e, "mutationId")?)?,
                legacy_default: boolean(field(e, "legacyDefault")?)?,
                effect: match field(e, "mutationEffect") { None => None, Some(v) => Some(Effect::parse(v)?) },
                connection_id: instance_id(field(e, "connectionId")?)?,
                provider_id: provider(field(e, "providerId")?)?,
                activation: activation(field(e, "activation")?)?,
                credential_value: credential_value(field(e, "credentialValue")?)?,
                run_config: run_config(field(e, "runConfig")?)?,
            })
        }
        "snapshot" => {
            let e = exact(value, &["operation", "incarnationId", "storeEpoch", "storeRevision", "legacyDefaults", "connections"], &["recovery"])?;
            let J::Obj(_) = field(e, "legacyDefaults")? else { return None };
            let mut legacy_defaults = Vec::new();
            for (key, v) in field(e, "legacyDefaults")?.entries() {
                legacy_defaults.push((key.to_owned(), instance_id(v)?));
            }
            let J::Arr(items) = field(e, "connections")? else { return None };
            let connections = items.iter().map(binding).collect::<Option<Vec<_>>>()?;
            let recovery = match field(e, "recovery") {
                None => None,
                Some(r @ J::Obj(_)) => {
                    let mut out = Vec::new();
                    for (key, v) in r.entries() {
                        let record = match v {
                            J::Str(_) => Recovery { mutation_id: opaque(v)?, effect: Effect::Revoke },
                            J::Obj(_) => {
                                let m = exact(v, &["mutationId", "mutationEffect"], &[])?;
                                Recovery { mutation_id: opaque(field(m, "mutationId")?)?, effect: Effect::parse(field(m, "mutationEffect")?)? }
                            }
                            _ => return None,
                        };
                        out.push((key.to_owned(), record));
                    }
                    Some(out)
                }
                Some(_) => return None,
            };
            Some(Request::Snapshot {
                incarnation: incarnation(e)?,
                epoch: opaque(field(e, "storeEpoch")?)?,
                revision: revision(field(e, "storeRevision")?)?,
                legacy_defaults,
                connections,
                recovery,
            })
        }
        _ => None,
    }
}
