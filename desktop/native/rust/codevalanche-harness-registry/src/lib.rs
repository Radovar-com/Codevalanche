//! The harness registry and the provider driver tables: the one native owner
//! of `CODEVALANCHE_HARNESS_REGISTRY`, `CODEVALANCHE_API_KEY_HARNESS_GATEWAYS`,
//! `CODEVALANCHE_PROVIDER_DRIVER_IDS` and the provider alias register, with
//! the functions Node derives from them (`codevalancheHarnessRegistry.ts`,
//! `codevalancheApiKeyHarnessGateways.ts`, `providerIdentity.ts`,
//! `classifyCodevalancheModelSelection`,
//! `resolveCodevalancheNativePermissionCatalogHarness`).
//!
//! The data is `registry.json`, written from the incumbent modules by
//! `scripts/fn3/harness-registry-oracle.mts`; the same oracle records every
//! function's answer and the `harness_registry` test replays them. Every other
//! Rust caller (the FN-2 models feed, which re-exports it as
//! `codevalanche_ai_connections::harness`, the prompt queue, the
//! harness-commands adapter, the permissions route, the Projects host) reads
//! this crate; no second copy of these tables may exist. It depends on nothing
//! but `serde_json` and `sha2`, so any crate can use it.
use host_json::Value;
use std::sync::OnceLock;

/// ECMAScript `String.prototype.trim` whitespace: BOM included, NEL excluded.
pub fn trim_ecma(value: &str) -> &str {
    value.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

pub mod qa_profile;
pub mod runtime;

/// One `CodevalancheHarnessDescriptor`, with the fields callers branch on
/// lifted out; `raw` is the whole descriptor exactly as Node declares it.
#[derive(Clone, Debug)]
pub struct Descriptor {
    pub id: String,
    pub label: String,
    /// `integrated` or `integration_blocked`.
    pub integration: String,
    /// `bundled`, `on_demand`, `external_install_required` or `development_only`.
    pub packaged_availability: String,
    /// `version.cliId`: the CLI whose inventory row executes this harness.
    pub cli_id: Option<String>,
    pub compatible_cloud_driver_ids: Vec<String>,
    pub local_dispatch_provider_id: Option<String>,
    pub local_dispatch_driver_ids: Vec<String>,
    pub dispatch_provider_ids: Vec<String>,
    pub raw: Value,
}
impl Descriptor {
    pub fn integrated(&self) -> bool {
        self.integration == "integrated"
    }
}

/// One `CodevalancheApiKeyHarnessGateway`.
#[derive(Clone, Debug)]
pub struct Gateway {
    pub driver_id: String,
    pub harness_id: String,
    pub dialect: String,
    pub base_url: String,
    pub credential_env_key: String,
    pub vendor_label: String,
    pub raw: Value,
}

/// One provider driver as the desktop catalog declares it
/// (`CODEVALANCHE_DESKTOP_AI_PROVIDERS`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderDriver {
    pub id: String,
    pub label: String,
    /// `remote_api`, `remote_subscription`, `local_http`, `local_process` or `external_agent`.
    pub kind: String,
    pub secret_required: bool,
}
impl ProviderDriver {
    pub fn is_local(&self) -> bool {
        self.kind.starts_with("local_")
    }
    pub fn is_subscription(&self) -> bool {
        self.kind == "remote_subscription"
    }
    pub fn is_external_agent(&self) -> bool {
        self.kind == "external_agent"
    }
}

/// One row of `createDefaultCodevalancheDesktopSettings().providers`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DefaultProviderRow {
    pub provider_id: String,
    pub activation: Option<String>,
    pub enabled: bool,
}

pub struct Registry {
    harnesses: Vec<Descriptor>,
    harness_ids: Vec<String>,
    gateways: Vec<Gateway>,
    gateway_max_retries: u64,
    driver_ids: Vec<String>,
    /// (alias, driver, kind) in register order.
    aliases: Vec<(String, String, String)>,
    native_permission_harness_ids: Vec<String>,
    providers: Vec<ProviderDriver>,
    default_provider_rows: Vec<DefaultProviderRow>,
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|rows| rows.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default()
}
fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

/// The embedded registry. The file is part of the crate; a malformed file is a
/// build defect, caught by every test of this module.
pub fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        let data: Value = host_json::from_str(include_str!("registry.json")).expect("embedded harness registry");
        assert_eq!(data["schema"], "codevalanche.harness-registry@1", "embedded harness registry schema");
        let harnesses = data["harnesses"]
            .as_array()
            .expect("harnesses")
            .iter()
            .map(|row| Descriptor {
                id: text(&row["id"]),
                label: text(&row["label"]),
                integration: text(&row["integration"]),
                packaged_availability: text(&row["packagedAvailability"]),
                cli_id: row["version"]["cliId"].as_str().map(str::to_owned),
                compatible_cloud_driver_ids: strings(&row["bindings"]["compatibleCloudDriverIds"]),
                local_dispatch_provider_id: row["bindings"]["localDispatchProviderId"].as_str().map(str::to_owned),
                local_dispatch_driver_ids: strings(&row["bindings"]["localDispatchDriverIds"]),
                dispatch_provider_ids: strings(&row["bindings"]["dispatchProviderIds"]),
                raw: row.clone(),
            })
            .collect();
        let gateways = data["apiKeyGateways"]
            .as_array()
            .expect("apiKeyGateways")
            .iter()
            .map(|row| Gateway {
                driver_id: text(&row["driverId"]),
                harness_id: text(&row["harnessId"]),
                dialect: text(&row["dialect"]),
                base_url: text(&row["baseUrl"]),
                credential_env_key: text(&row["credentialEnvKey"]),
                vendor_label: text(&row["vendorLabel"]),
                raw: row.clone(),
            })
            .collect();
        let aliases = data["providerAliases"]
            .as_array()
            .expect("providerAliases")
            .iter()
            .map(|row| (text(&row["alias"]), text(&row["driverId"]), text(&row["kind"])))
            .collect();
        Registry {
            harnesses,
            harness_ids: strings(&data["harnessIds"]),
            gateways,
            gateway_max_retries: data["apiKeyGatewayMaxRetries"].as_u64().expect("apiKeyGatewayMaxRetries"),
            driver_ids: strings(&data["providerDriverIds"]),
            aliases,
            native_permission_harness_ids: strings(&data["nativePermissionHarnessIds"]),
            providers: data["providers"]
                .as_array()
                .expect("providers")
                .iter()
                .map(|row| ProviderDriver {
                    id: text(&row["id"]),
                    label: text(&row["label"]),
                    kind: text(&row["kind"]),
                    secret_required: row["secretRequired"].as_bool().expect("secretRequired"),
                })
                .collect(),
            default_provider_rows: data["defaultProviderRows"]
                .as_array()
                .expect("defaultProviderRows")
                .iter()
                .map(|row| DefaultProviderRow {
                    provider_id: text(&row["providerId"]),
                    activation: row["activation"].as_str().map(str::to_owned),
                    enabled: row["enabled"].as_bool().expect("enabled"),
                })
                .collect(),
        }
    })
}

/// `CODEVALANCHE_HARNESS_IDS`.
pub fn ids() -> &'static [String] {
    &registry().harness_ids
}
/// `CODEVALANCHE_HARNESS_REGISTRY`, in declaration order.
pub fn descriptors() -> &'static [Descriptor] {
    &registry().harnesses
}
/// `findCodevalancheHarness`: exact id, no trimming or case folding.
pub fn find(id: &str) -> Option<&'static Descriptor> {
    descriptors().iter().find(|d| d.id == id)
}
/// `assertCodevalancheHarnessSelectable`: `Err("unknown_harness")` or
/// `Err("harness_integration_blocked")`, the error codes Node throws.
pub fn assert_selectable(id: &str) -> Result<&'static Descriptor, &'static str> {
    let descriptor = find(id).ok_or("unknown_harness")?;
    if descriptor.integration == "integration_blocked" {
        return Err("harness_integration_blocked");
    }
    Ok(descriptor)
}
/// `resolveCodevalancheHarnessForCliId`.
pub fn for_cli_id(cli_id: &str) -> Option<&'static Descriptor> {
    descriptors().iter().find(|d| d.cli_id.as_deref() == Some(cli_id))
}
/// `resolveCodevalancheHarnessForDispatch`.
pub fn for_dispatch(dispatch_provider_id: &str) -> Option<&'static str> {
    descriptors()
        .iter()
        .find(|d| d.dispatch_provider_ids.iter().any(|id| id == dispatch_provider_id))
        .map(|d| d.id.as_str())
}
/// `isCodevalancheHarnessCloudDriverCompatible`.
pub fn cloud_driver_compatible(harness_id: &str, driver_id: &str) -> bool {
    find(harness_id).is_some_and(|d| d.compatible_cloud_driver_ids.iter().any(|id| id == driver_id))
}

const LOCAL_DRIVER_IDS: [&str; 3] = ["creator-local", "lmstudio", "openai-compatible-local"];
/// Whether a driver id is one of the three local model drivers.
pub fn is_local_driver(driver_id: &str) -> bool {
    LOCAL_DRIVER_IDS.contains(&driver_id)
}

/// `listSelectableCodevalancheHarnessesForDriver(driverId, { isHarnessExecutable })`.
pub fn selectable_for_driver(driver_id: &str, executable: Option<&dyn Fn(&str) -> bool>) -> Vec<&'static str> {
    descriptors()
        .iter()
        .filter(|d| {
            d.integrated()
                && if is_local_driver(driver_id) {
                    d.local_dispatch_provider_id.as_deref().is_some_and(|id| !id.is_empty())
                        && d.local_dispatch_driver_ids.iter().any(|id| id == driver_id)
                } else {
                    d.compatible_cloud_driver_ids.iter().any(|id| id == driver_id)
                }
        })
        .map(|d| d.id.as_str())
        .filter(|id| executable.is_none_or(|admit| admit(id)))
        .collect()
}
/// `listSelectableCodevalancheHarnessesForDriver(driverId).includes(harnessId)`.
pub fn selectable(driver_id: &str, harness_id: &str) -> bool {
    selectable_for_driver(driver_id, None).contains(&harness_id)
}
/// `listPackagedSelectableCodevalancheHarnessesForDriver`.
pub fn packaged_selectable_for_driver(driver_id: &str, executable: Option<&dyn Fn(&str) -> bool>) -> Vec<&'static str> {
    selectable_for_driver(driver_id, executable)
        .into_iter()
        .filter(|id| find(id).is_none_or(|d| d.packaged_availability != "development_only"))
        .collect()
}
/// `resolveDefaultCodevalancheHarnessForDriver`.
pub fn default_for_driver(driver_id: &str) -> Option<&'static str> {
    let fixed = match driver_id {
        "anthropic-cli" | "anthropic" => Some("claude-code"),
        "codex" | "openai" => Some("codex"),
        "gemini" => Some("gemini-cli"),
        _ => None,
    };
    if let Some(id) = fixed {
        return find(id).map(|d| d.id.as_str());
    }
    if let Some(d) = descriptors().iter().find(|d| d.compatible_cloud_driver_ids.iter().any(|id| id == driver_id)) {
        return Some(d.id.as_str());
    }
    descriptors()
        .iter()
        .find(|d| {
            d.integrated()
                && d.local_dispatch_provider_id.is_some()
                && d.local_dispatch_driver_ids.iter().any(|id| id == driver_id)
                && d.packaged_availability != "development_only"
        })
        .map(|d| d.id.as_str())
}
/// Every driver id a harness binds: its cloud drivers, local drivers and
/// dispatch ids (the harness-commands adapter's binding check).
pub fn bound_driver_ids(harness_id: &str) -> Vec<&'static str> {
    let Some(d) = find(harness_id) else { return Vec::new() };
    let mut ids: Vec<&'static str> = d
        .compatible_cloud_driver_ids
        .iter()
        .chain(&d.local_dispatch_driver_ids)
        .chain(&d.dispatch_provider_ids)
        .map(String::as_str)
        .collect();
    ids.sort_unstable();
    ids.dedup();
    ids
}

/// `CODEVALANCHE_API_KEY_HARNESS_GATEWAYS`.
pub fn api_key_gateways() -> &'static [Gateway] {
    &registry().gateways
}
/// `CODEVALANCHE_API_KEY_GATEWAY_MAX_RETRIES`.
pub fn api_key_gateway_max_retries() -> u64 {
    registry().gateway_max_retries
}
/// `resolveCodevalancheApiKeyHarnessGateway`.
pub fn api_key_gateway(driver_id: &str) -> Option<&'static Gateway> {
    api_key_gateways().iter().find(|g| g.driver_id == driver_id)
}
/// `listCodevalancheApiKeyGatewayDriverIdsForHarness`.
pub fn gateway_driver_ids_for_harness(harness_id: &str) -> Vec<&'static str> {
    api_key_gateways().iter().filter(|g| g.harness_id == harness_id).map(|g| g.driver_id.as_str()).collect()
}
/// `resolveCodevalancheApiKeyGatewayWireModelId`.
pub fn gateway_wire_model_id(gateway: &Gateway, model_id: &str) -> String {
    let trimmed = trim_ecma(model_id);
    if trimmed.is_empty() {
        return String::new();
    }
    gateway.raw["wireModelIds"][trimmed].as_str().unwrap_or(trimmed).to_owned()
}

/// `CODEVALANCHE_PROVIDER_DRIVER_IDS`.
pub fn provider_driver_ids() -> &'static [String] {
    &registry().driver_ids
}
/// `CODEVALANCHE_DESKTOP_AI_PROVIDERS`: label, kind and key need per driver,
/// in driver-registry order.
pub fn provider_drivers() -> &'static [ProviderDriver] {
    &registry().providers
}
/// `getCodevalancheDesktopAiProviderDefinition`: exact id.
pub fn provider_driver(id: &str) -> Option<&'static ProviderDriver> {
    provider_drivers().iter().find(|p| p.id == id)
}
/// `createDefaultCodevalancheDesktopSettings().providers`: the default rows,
/// in their saved order.
pub fn default_provider_rows() -> &'static [DefaultProviderRow] {
    &registry().default_provider_rows
}
/// `isCodevalancheProviderDriverId`.
pub fn is_provider_driver_id(value: &str) -> bool {
    provider_driver_ids().iter().any(|id| id == value)
}
fn alias_of(kind: &str, alias: &str) -> Option<&'static str> {
    registry().aliases.iter().find(|(a, _, k)| k == kind && a == alias).map(|(_, d, _)| d.as_str())
}
fn canonical(value: &str) -> Option<&'static str> {
    provider_driver_ids().iter().find(|id| *id == value).map(String::as_str)
}
/// `resolveCodevalanchePersistedProviderDriverId`.
pub fn persisted_driver_id(value: &str) -> Option<&'static str> {
    let trimmed = trim_ecma(value);
    canonical(trimmed).or_else(|| alias_of("persisted", trimmed))
}
/// `resolveCodevalancheModelProviderDriverId`.
pub fn model_provider_driver_id(model_id: &str) -> Option<&'static str> {
    let trimmed = trim_ecma(model_id);
    let separator = trimmed.find(':').filter(|index| *index > 0)?;
    let prefix = &trimmed[..separator];
    canonical(prefix).or_else(|| alias_of("model-prefix", &prefix.to_lowercase()))
}
/// `resolveCodevalancheProviderDriverAlias`.
pub fn driver_alias(value: &str) -> Option<&'static str> {
    let normalized = trim_ecma(value).to_lowercase();
    canonical(&normalized)
        .or_else(|| alias_of("model-prefix", &normalized))
        .or_else(|| alias_of("persisted", &normalized))
}

/// `classifyCodevalancheModelSelection`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Selection {
    Qualified { driver_id: String, model_id: String },
    Auto { sentinel: String },
    Unqualified { raw: String },
    UnknownPrefix { prefix: String, raw: String },
    EmptyModel { driver_id: String, raw: String },
}
impl Selection {
    /// The selection as Node's object (`kind`, ids, `qualifiedId`, `raw`).
    pub fn to_json(&self) -> Value {
        use host_json::json;
        match self {
            Self::Qualified { driver_id, model_id } => {
                json!({"kind":"qualified","driverId":driver_id,"modelId":model_id,"qualifiedId":format!("{driver_id}:{model_id}")})
            }
            Self::Auto { sentinel } => json!({"kind":"auto","sentinel":sentinel}),
            Self::Unqualified { raw } => json!({"kind":"unqualified","raw":raw}),
            Self::UnknownPrefix { prefix, raw } => json!({"kind":"unknown-prefix","prefix":prefix,"raw":raw}),
            Self::EmptyModel { driver_id, raw } => json!({"kind":"empty-model","driverId":driver_id,"raw":raw}),
        }
    }
    /// The driver of a qualified selection.
    pub fn qualified_driver(&self) -> Option<&str> {
        match self {
            Self::Qualified { driver_id, .. } => Some(driver_id),
            _ => None,
        }
    }
}
pub fn classify_selection(value: &str) -> Selection {
    let trimmed = trim_ecma(value);
    let lowered = trimmed.to_lowercase();
    if matches!(lowered.as_str(), "auto" | "codevalanche-auto") {
        return Selection::Auto { sentinel: lowered };
    }
    let Some((prefix, model)) = trimmed.split_once(':') else {
        return Selection::Unqualified { raw: trimmed.to_owned() };
    };
    let Some(driver_id) = driver_alias(prefix) else {
        return Selection::UnknownPrefix { prefix: prefix.to_owned(), raw: trimmed.to_owned() };
    };
    if model.is_empty() {
        return Selection::EmptyModel { driver_id: driver_id.to_owned(), raw: trimmed.to_owned() };
    }
    Selection::Qualified { driver_id: driver_id.to_owned(), model_id: model.to_owned() }
}

/// `CODEVALANCHE_NATIVE_PERMISSION_HARNESS_IDS`.
pub fn is_native_permission_harness(id: &str) -> bool {
    registry().native_permission_harness_ids.iter().any(|h| h == id)
}
/// `resolveCodevalancheNativePermissionCatalogHarness`.
pub fn native_permission_catalog_harness(selected_model_id: &str, harness_id: &str) -> Option<&'static str> {
    if !is_native_permission_harness(harness_id) {
        return None;
    }
    let driver = match classify_selection(selected_model_id) {
        Selection::Qualified { driver_id, .. } => driver_id,
        _ => return None,
    };
    selectable_for_driver(&driver, None).into_iter().find(|id| *id == harness_id)
}
/// The permissions route's choice of catalogue harness: an explicit native
/// harness when no model is named, otherwise
/// [`native_permission_catalog_harness`].
pub fn permission_route_harness(selected_model_id: &str, harness_id: &str) -> Option<&'static str> {
    if selected_model_id.is_empty() {
        if let Some(id) = registry().native_permission_harness_ids.iter().find(|h| *h == harness_id) {
            return Some(id.as_str());
        }
    }
    native_permission_catalog_harness(selected_model_id, harness_id)
}

