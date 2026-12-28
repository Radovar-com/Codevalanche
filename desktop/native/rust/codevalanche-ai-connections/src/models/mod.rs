//! The embedded catalog holds shipped declarations; readiness is observed live.
use crate::{Context, Request, Response};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
mod boot;
mod cache;
pub mod catalog;
mod details;
mod evidence;
mod inventory;
mod local_discovery;
mod local_launch;
mod local_selection;
pub mod model_window;
mod native;
#[cfg(all(test, feature = "connections"))]
#[path = "codex_metadata_source_tests.rs"]
mod codex_metadata_source_tests;
#[cfg(all(test, feature = "connections"))]
#[path = "codex_lists_agree_test.rs"]
pub(crate) mod codex_lists_agree_test;
mod native_pair;
mod native_protocol;
mod picker_display;
mod projection;
mod resource;
mod status_counts;
pub mod zcode;
pub use local_launch::{activation_refusal, local_server_launch, provider_activation, LocalLaunch, Refusal as LocalRefusal};
/// The route that answers with every model the chat offers.
pub const MODELS_PATH: &str = "/api/codevalanche-desktop/models";
#[derive(Clone, Copy)]
pub(crate) struct Selection<'a> {
    pub driver: &'a str,
    pub local_claude: Option<(&'a str, &'a str)>,
    /// A message is starting an agent on this choice: it never waits for a list the app already holds.
    pub run: Option<RunChoice<'a>>,
}
#[derive(Clone, Copy)]
pub(crate) struct RunChoice<'a> {
    pub driver: &'a str,
    pub harness: &'a str,
    pub connection: &'a str,
    pub model: &'a str,
}
impl RunChoice<'_> {
    /// Whether the run may start from `payload`, the last list read: not when it says the choice
    /// is signed out or its program not ready, nor when its provider was switched off since.
    fn starts_from(&self, ctx: &Context, payload: &Value) -> bool {
        fn listed<'v>(value: &'v Value, key: &str) -> &'v [Value] { value[key].as_array().map(Vec::as_slice).unwrap_or_default() }
        activation_refusal(ctx, self.driver).is_none_or(|(code, _)| code != "provider_disabled")
            && !listed(payload, "connections").iter().any(|row| row["connectionId"] == self.connection && row["signedIn"] == false)
            && !listed(payload, "models").iter().any(|row| {
                row["modelChoice"]["driverId"] == self.driver && row["modelChoice"]["modelId"] == self.model
                    && !listed(row, "harnessAvailability").iter().any(|one| one["harnessId"] == self.harness && one["executable"] == true)
            })
    }
}
#[derive(Default, Clone)]
pub struct ModelsService {
    // Owned by this service and its clones. Remote overlays stay per request.
    declarations: Arc<std::sync::OnceLock<Option<Value>>>,
    generation: Arc<AtomicU64>,
    cache: Arc<cache::Cache>,
    inventory_cache: Arc<inventory::Cache>,
    boot: Arc<boot::Gate>,
    local_catalogs: Arc<resource::Resource>,
}
impl ModelsService {
    pub fn new() -> Self {
        Self::default()
    }
    fn shipped(&self) -> Option<&Value> {
        self.declarations.get_or_init(|| {
            crate::json_compat::from_str(include_str!("shipped-catalog.json")).ok()
        }).as_ref()
    }
    pub fn invalidate(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        self.boot.wake();
    }
    /// The generation a models answer is observed under: the route cache's
    /// own key (the model authority evidence) and the invalidation epoch, as
    /// Node's route states its cache key as `providerCatalogGeneration`.
    pub fn provider_catalog_generation(&self, ctx: &Context) -> String {
        format!("{}:{}", evidence::generation(ctx), self.generation.load(Ordering::Acquire))
    }
    /// Called by the shell's existing `studio.interactive` milestone owner.
    pub fn mark_studio_interactive(&self) {
        self.boot.mark();
    }
    /// The already-held runtime inventory, or `None`; never observes.
    pub fn peek_inventory(&self, ctx: &Context) -> Option<Value> {
        self.inventory_cache.peek(self, ctx)
    }
    /// Starts the signed remote catalog refresh when one is due.
    pub fn ensure_catalog(&self, ctx: &Context) {
        catalog::ensure(ctx, Arc::clone(&self.generation));
        #[cfg(feature = "qualification")]
        crate::qualification::manifest::ensure(ctx, Arc::clone(&self.generation));
        #[cfg(feature = "connections")]
        crate::qualification::claude_channel::ensure(ctx, Arc::clone(&self.generation));
    }
    /// While a signed remote catalog is accepted, the picker options it gives
    /// `provider_id` (`listCodevalancheDesktopConnectionModelOptions`); without
    /// one, `None`, and the client keeps its built-in list.
    pub fn catalog_model_options(&self, ctx: &Context, provider_id: &str) -> Option<Value> {
        if catalog::disabled(ctx) {
            return None;
        }
        let mut declarations = self.shipped()?.clone();
        let definitions = declarations["providers"].as_array()?.clone();
        catalog::read(ctx, &definitions)?;
        catalog::overlay(ctx, &mut declarations);
        if !definitions.iter().any(|d| d["id"] == provider_id) {
            return Some(json!([]));
        }
        Some(json!(declarations["models"]
            .as_array()?
            .iter()
            .filter(|m| m["providerId"] == provider_id && m["isStaticPlaceholder"] != true)
            .map(|m| json!({"id":m["id"],"label":m["label"]}))
            .collect::<Vec<_>>()))
    }
    fn recheck_inventory(
        &self,
        ctx: &Context,
        previous: &Value,
        providers: &[String],
        clis: &[String],
        mut plan_rows: Option<Vec<Value>>,
    ) -> Option<inventory::Reading> {
        let definitions = self.shipped()?["providers"].as_array()?;
        let settings = evidence::Settings::load(ctx);
        let old_rows = previous["providers"].as_array()?;
        let mut observations = Vec::new();
        let mut qualified = Vec::new();
        for definition in definitions {
            let id = definition["id"].as_str()?;
            let old = old_rows.iter().find(|r| r["providerId"] == id)?;
            let runtime = if providers.iter().any(|p| p == id) {
                if id == "zai-plan" {
                    let mut rows = Vec::new();
                    let runtime = evidence::runtime_with_catalog(ctx, definition, Some(&mut rows));
                    plan_rows = (runtime["connection"]["kind"] == "runnable").then_some(rows);
                    runtime
                } else {
                    evidence::runtime(ctx, definition)
                }
            } else {
                old["runtime"].clone()
            };
            let config = settings.config(id);
            let activation = config["activation"]
                .as_str()
                .filter(|s| ["auto", "enabled", "disabled"].contains(s))
                .unwrap_or_else(|| {
                    if definition["kind"] == "remote_subscription" && config["enabled"] != true {
                        "auto"
                    } else if config["enabled"] == true {
                        "enabled"
                    } else {
                        "disabled"
                    }
                })
                .to_string();
            let effective_enabled = settings.ready
                && (activation == "enabled"
                    || activation == "auto" && runtime["connection"]["kind"] == "runnable");
            observations.push(evidence::Observation {
                definition: definition.clone(),
                config,
                runtime,
                status: Value::Null,
                discovered: Vec::new(),
                effective_enabled,
                activation,
                catalog_evidence: None,
                native_discovery: None,
            });
            if old["cli"].is_object() {
                let cli = old["cli"].clone();
                #[cfg(feature = "qualification")]
                let cli = if clis.iter().any(|id| cli["cliId"] == *id) {
                    crate::qualification::refresh_readiness(ctx, &cli)?
                } else {
                    cli
                };
                qualified.push(cli);
            }
        }
        #[cfg(not(feature = "qualification"))]
        let _ = clis;
        let inventory = projection::inventory_with_report(
            ctx,
            &settings,
            &observations,
            Some(&json!({"clis":qualified})),
        );
        Some((inventory, plan_rows))
    }
    pub fn handle(&self, ctx: &Context, request: &Request) -> Option<Response> {
        let route = crate::routes::lookup(&request.path)?;
        if route.owner == "models"
            && route.path.ends_with("/inventory")
            && request.method == "GET"
            && request
                .query
                .get("fresh")
                .is_none_or(|v| crate::zod_len(v) <= 8)
        {
            #[cfg(feature = "qualification")]
            crate::qualification::manifest::ensure(ctx, Arc::clone(&self.generation));
            #[cfg(feature = "connections")]
            crate::qualification::claude_channel::ensure(ctx, Arc::clone(&self.generation));
            return Some(self.inventory_cache.resolve(self, ctx, request));
        }
        if route.owner != "models" {
            return None;
        }
        let answer = if route.path.ends_with("/models") && request.method == "GET" {
            self.models_answer(ctx, request)
        } else {
            self.compute(ctx, request)
        };
        Some(answer.map_or_else(|error| error, |value| Response::json(200, value)))
    }
    pub(crate) fn models_answer(&self, ctx: &Context, request: &Request) -> Result<Value, Response> {
        if request.query.get("fresh").is_some_and(|v| crate::zod_len(v) > 8) {
            return self.compute(ctx, request);
        }
        catalog::ensure(ctx, Arc::clone(&self.generation));
        self.cache.resolve(self, ctx, request, true, None).map(cache::Answer::into_value)
    }
    #[cfg(feature = "connections")]
    pub(crate) fn metadata_models(&self, ctx: &Context, selection: Option<Selection<'_>>) -> Result<Arc<Value>, Response> {
        let request = Request::new("GET", MODELS_PATH, Value::Null);
        catalog::ensure(ctx, Arc::clone(&self.generation));
        self.cache.resolve(self, ctx, &request, false, selection).map(|answer| answer.payload)
    }
    pub(super) fn project_anthropic_api_key_models(&self, ctx: &Context) -> Option<Value> {
        catalog::ensure(ctx, Arc::clone(&self.generation));
        let epoch = self.generation.load(Ordering::Acquire);
        let before = evidence::generation(ctx);
        let mut declarations = self.shipped()?.clone();
        catalog::overlay(ctx, &mut declarations);
        let defs = declarations["providers"].as_array()?;
        let definition = defs
            .iter()
            .find(|row| row["id"] == "anthropic" && row["kind"] == "remote_api")?;
        let settings = evidence::Settings::load(ctx);
        let mut observed = evidence::observe(
            ctx, &settings, definition, &declarations, true, true, None, false, None,
        );
        let proofs = self.selected_claude_proofs(ctx, epoch, &before);
        let changed = epoch != self.generation.load(Ordering::Acquire)
            || before != evidence::generation(ctx)
            || !ctx.secret_authority_current();
        if changed {
            observed.retire();
        }
        Some(projection::models(
            ctx, &settings, &[observed], &declarations, changed, None, Some(proofs),
        ))
    }
    // The inventory cache consumes the inventory directly. Only the HTTP
    // boundary wraps it in an envelope and serializes the result.
    fn compute(&self, ctx: &Context, request: &Request) -> Result<Value, Response> {
        self.compute_for(ctx, request, None).map(|(payload, _)| payload)
    }
    fn compute_for(
        &self,
        ctx: &Context,
        request: &Request,
        driver: Option<&str>,
    ) -> Result<(Value, Option<String>), Response> {
        self.compute_with_plan(ctx, request, driver, &mut None)
    }
    fn compute_inventory(
        &self,
        ctx: &Context,
        request: &Request,
    ) -> Result<inventory::Reading, Response> {
        let mut plan_rows = None;
        let (inventory, _) = self.compute_with_plan(ctx, request, None, &mut plan_rows)?;
        Ok((inventory, plan_rows))
    }
    fn compute_with_plan(
        &self,
        ctx: &Context,
        request: &Request,
        driver: Option<&str>,
        plan_rows: &mut Option<Vec<Value>>,
    ) -> Result<(Value, Option<String>), Response> {
        let route = crate::routes::lookup(&request.path)
            .ok_or_else(|| Response::error(500, "native_route_owner_missing"))?;
        if request.method != "GET" {
            return Err(Response::error(405, "method_not_allowed"));
        }
        let status = route.path.ends_with("/status");
        let inventory = route.path.ends_with("/inventory");
        if request
            .query
            .get("fresh")
            .is_some_and(|s| crate::zod_len(s) > if status { 16 } else { 8 })
            || request
                .query
                .get("providerId")
                .is_some_and(|s| crate::zod_len(s) > 256)
        {
            return Err(if status {
                unsupported()
            } else {
                Response::error(
                    400,
                    if inventory {
                        "runtime_inventory_query_invalid"
                    } else {
                        "models_query_invalid"
                    },
                )
            });
        }
        let mut declarations = self.shipped()
            .ok_or_else(|| Response::error(500, "native_metadata_invalid"))?
            .clone();
        catalog::overlay(ctx, &mut declarations);
        let defs = declarations["providers"].as_array()
            .filter(|defs| defs.iter().all(|d| d["id"].is_string()))
            .ok_or_else(|| Response::error(500, "native_metadata_invalid"))?;
        let scoped = if status {
            request.query.get("providerId")
        } else {
            None
        };
        if scoped.is_some_and(|id| {
            !defs
                .iter()
                .any(|d| d["id"] == *id && d["kind"] == "remote_api")
        }) {
            return Err(unsupported());
        }
        let epoch = self.generation.load(Ordering::Acquire);
        let before = if scoped.is_none() {
            evidence::generation(ctx)
        } else {
            String::new()
        };
        let settings = evidence::Settings::load(ctx);
        // External local endpoints have independent catalogs and no account peers.
        // Keep all connection rows for identity checks, but don't probe the other
        // server during admission or publish this partial result to the screen.
        let deferred = match driver {
            Some("openai-compatible-local") => Some("lmstudio"),
            Some("lmstudio") => Some("openai-compatible-local"),
            _ => None,
        }.filter(|id| defs.iter().any(|d| d["id"] == *id
            && evidence::activation(d, &settings.config(id)) != "disabled"));
        let discover = |def: &Value| !inventory && deferred.is_none_or(|id| def["id"] != id);
        let local_budget = std::time::Duration::from_millis(
            if request.query.get("fresh").is_some_and(|v| v == "1") {
                3000
            } else {
                200
            },
        );
        let local_deadline = std::time::Instant::now() + local_budget;
        if !inventory && !status && settings.ready {
            for definition in defs.iter().filter(|d| evidence::is_local(d) && discover(d)) {
                let config = settings.config(definition["id"].as_str().unwrap_or_default());
                if config["activation"] != "disabled"
                    && (config["enabled"] == true || config["activation"] == "enabled")
                {
                    self.local_catalogs.begin(
                        ctx,
                        definition,
                        &config,
                        &before,
                        epoch,
                        Arc::clone(&self.generation),
                        request.query.get("fresh").is_some_and(|v| v == "1"),
                    );
                }
            }
        }
        let (live_inventory, held_plan) = if !inventory && scoped.is_none() {
            self.inventory_cache.authority(
                self,
                ctx,
                request.query.get("fresh").is_some_and(|v| v == "1"),
            )
        } else {
            None
        }.map_or((None, None), |(inventory, rows)| (Some(inventory), rows));
        let native_catalogs = !inventory && !status;
        let runtime = |def: &Value| {
            live_inventory.as_ref()?["providers"].as_array()?
                .iter().find(|row| row["providerId"] == def["id"])
                .map(|row| &row["runtime"]).filter(|v| !v.is_null())
        };
        let observe = |definition: &Value| {
            let mut item = evidence::observe(
                ctx,
                &settings,
                definition,
                &declarations,
                discover(definition),
                native_catalogs,
                runtime(definition).cloned(),
                request.query.get("fresh").is_some_and(|v| v == "1"),
                if native_catalogs && discover(definition) {
                    self.local_catalogs.read(
                        ctx,
                        definition["id"].as_str().unwrap_or_default(),
                        &before,
                        epoch,
                        local_deadline,
                    )
                } else {
                    None
                },
            );
            if native_catalogs && definition["id"] == "zai-plan" && runtime(definition).is_some() {
                details::restore_coding_plan(&mut item, held_plan.as_deref());
            }
            item
        };
        let mut observations = if native_catalogs && settings.ready {
            native_pair::collect(defs, |def| {
                runtime(def).is_some_and(|r| r["connection"]["kind"] == "runnable")
                    && evidence::activation(def, &settings.config(def["id"].as_str().unwrap_or_default())) != "disabled"
            }, observe)
        } else {
            defs.iter().filter(|d| scoped.is_none_or(|id| d["id"] == *id)).map(observe).collect()
        };
        let changed = epoch != self.generation.load(Ordering::Acquire)
            || (scoped.is_none() && before != evidence::generation(ctx))
            || !ctx.secret_authority_current();
        if changed {
            for item in &mut observations {
                item.retire();
            }
        }
        if inventory {
            *plan_rows = observations.iter_mut()
                .find(|item| item.id() == "zai-plan" && item.runtime["connection"]["kind"] == "runnable")
                .map(|item| std::mem::take(&mut item.discovered));
            return Ok((projection::inventory(ctx, &settings, &observations), None));
        }
        if status {
            let configured = settings.value["providers"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            let mut rows = observations
                .iter()
                .filter(|o| {
                    settings.configured(o.id())
                        || (scoped.is_none() && o.definition["kind"] == "remote_subscription")
                })
                .map(|o| o.status.clone())
                .collect::<Vec<_>>();
            rows.sort_by_key(|row| {
                configured
                    .iter()
                    .position(|p| p["providerId"] == row["providerId"])
                    .unwrap_or_else(|| {
                        configured.len()
                            + match row["providerId"].as_str() {
                                Some("codex") => 0,
                                Some("anthropic-cli") => 1,
                                _ => 2,
                            }
                    })
            });
            let mut response = status_counts::reply(rows);
            if let Some(id) = scoped {
                response["verification"] = json!({"providerId":id,"source":if settings.ready{"runtime-provider-status"}else{"settings-authority"},"observedAt":crate::accounts::iso(ctx.now_ms),"durationMs":0,"error":null});
            }
            return Ok((response, None));
        }
        let mut payload = projection::models(
            ctx,
            &settings,
            &observations,
            &declarations,
            changed,
            live_inventory.as_ref(),
            None,
        );
        if changed
            || still_reading(&payload)
            || payload["degraded"] == true && payload["source"] == "fallback"
            || lacks_own_local_engine(&payload)
        {
            payload["revalidating"] = json!(true);
        }
        let selection = driver.filter(|_| deferred.is_some()).map(str::to_owned);
        Ok((payload, selection))
    }
}
/// A local engine has not answered yet: its first read is on the way, or a read that renews
/// an older list (`stale`, with no error). Its models are missing here, not gone.
fn still_reading(payload: &Value) -> bool {
    payload["providerCatalogs"].as_array().is_some_and(|rows| {
        rows.iter().any(|row| row["state"] == "loading" || row["state"] == "stale" && row["error"].is_null())
    })
}
/// `codevalancheDesktopModelsAnswerLacksOwnLocalEngine` (1.1.20): a failed read
/// of the engine the app starts itself (`creator-local` in `error`, or `stale`
/// with an error) is a read to repeat, never an answer to rest on. An external
/// local endpoint the person did not start is not covered.
pub(crate) fn lacks_own_local_engine(payload: &Value) -> bool {
    payload["providerCatalogs"].as_array().is_some_and(|rows| {
        rows.iter().any(|row| {
            row["providerId"] == "creator-local"
                && (row["state"] == "error" || row["state"] == "stale" && row["error"].as_str().is_some_and(|e| !e.is_empty()))
        })
    })
}
/// The answer lists the other providers whole; the app's own engine is the one read left to repeat.
pub(crate) fn lacks_only_own_local_engine(payload: &Value) -> bool {
    lacks_own_local_engine(payload)
        && payload["models"].as_array().is_some_and(|rows| !rows.is_empty())
        && !still_reading(payload)
        && !(payload["source"] == "fallback" && payload["codexModelDiscovery"]["state"] == "fallback")
}
fn unsupported() -> Response {
    Response::json(
        400,
        json!({"providers":[],"error":"unsupported_provider_scope"}),
    )
}
#[cfg(test)]
mod contracts {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-accounts-models.rs"
    ));
}

/// The settings the models answer was composed from, for the configured-connection inventory.
pub(crate) fn settings_value(ctx: &Context) -> Value {
    crate::settings_document::read(ctx)
        .map(|snapshot| snapshot.value())
        .unwrap_or(Value::Null)
}
#[cfg(all(test, feature = "connections"))]
mod metadata_tests;
#[cfg(test)]
mod own_engine_tests;
