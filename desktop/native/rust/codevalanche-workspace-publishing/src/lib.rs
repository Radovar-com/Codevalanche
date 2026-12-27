//! Native Pages and Vercel publishing. All authority comes from the admitted host.
mod files;
mod pages;
mod publish_results;
pub mod static_site;
pub mod vercel;
mod vercel_api;
pub mod vercel_tool;
mod verification;
// Reuse the reviewed native diagnostic policy and ECMAScript JSON support.
#[allow(dead_code)]
#[path = "../../codevalanche-desktop-route-domains/src/studio_app_ui_state/js_json.rs"]
pub(crate) mod publishing_js_json;
mod studio_app_ui_state {
    pub(crate) use crate::publishing_js_json as js_json;
}
#[allow(dead_code)]
#[path = "../../codevalanche-native-host/src/desktop_diagnostic_redaction.rs"]
mod diagnostic_redaction;
use codevalanche_workspace_web_core::{Context, Params, Request, Response, RouteDefinition};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
pub use verification::{NativeVerification, Verification};
#[derive(Debug, Clone)]
pub struct PublishError {
    pub code: String,
    pub findings: Vec<static_site::Finding>,
}
impl PublishError {
    pub fn new(code: &str) -> Self {
        Self {
            code: code.into(),
            findings: vec![],
        }
    }
}
impl std::fmt::Display for PublishError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.code)
    }
}
impl std::error::Error for PublishError {}
pub type Result<T> = std::result::Result<T, PublishError>;
fn err(code: &str) -> PublishError {
    PublishError::new(code)
}
pub const ROUTES: &[RouteDefinition] = &[
    RouteDefinition {
        path: "/api/codevalanche-desktop/vercel",
        methods: &[
            ("GET", "desktop.settings_read"),
            ("POST", "desktop.settings_write"),
        ],
    },
    RouteDefinition {
        path: "/api/codevalanche/workspaces/[workspaceId]/publish",
        methods: &[("GET", "workspace.preview"), ("POST", "workspace.edit")],
    },
];
pub struct PublishingService {
    plans: Mutex<HashMap<String, pages::Plan>>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    verification: Arc<dyn Verification>,
    vercel: vercel::VercelPublisher,
}
impl Default for PublishingService {
    fn default() -> Self {
        Self::new()
    }
}
impl PublishingService {
    pub fn new() -> Self {
        Self::with_verification(Arc::new(NativeVerification))
    }
    pub fn with_verification(verification: Arc<dyn Verification>) -> Self {
        Self::with_vercel(
            verification.clone(),
            vercel::VercelPublisher::with_verification(verification),
        )
    }
    /// The Vercel publisher is chosen by the host (its REST base and clocks).
    pub fn with_vercel(
        verification: Arc<dyn Verification>,
        vercel: vercel::VercelPublisher,
    ) -> Self {
        Self {
            plans: Mutex::new(HashMap::new()),
            locks: Mutex::new(HashMap::new()),
            vercel,
            verification,
        }
    }
    pub fn handle(&self, ctx: &Context, req: &Request, params: &Params) -> Response {
        if req.path == "/api/codevalanche-desktop/vercel" {
            return vercel::route(ctx, req, &self.vercel);
        }
        let id = params.workspace_id.as_deref().unwrap_or("");
        if req
            .query("expectedWorkspaceId")
            .is_some_and(|v| !js_trim(v).is_empty() && js_trim(v) != id)
        {
            return publish_results::mismatch();
        }
        let manifest = match ctx.workspace(
            id,
            if req.method == "GET" {
                "workspace.preview"
            } else {
                "workspace.edit"
            },
        ) {
            Ok(v) => v,
            Err(e) => return codevalanche_workspace_web_core::error_response(e),
        };
        if req.method == "POST" && !same_origin(req) {
            return publish_results::forbidden();
        }
        let body = if req.method == "POST" {
            let value = match req.json() {
                Ok(v) => v,
                Err(_) => {
                    return publish_results::invalid(
                        json!({"ok":false,"error":"Invalid publish request","issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]}),
                    )
                }
            };
            if !valid_publish_body(&value) {
                return publish_results::confirmation();
            }
            value
        } else {
            Value::Null
        };
        let key = format!(
            "{}\0{}\0{}\0{}",
            ctx.projects.tenant_id,
            ctx.projects.owner_id,
            id,
            manifest["rootDir"].as_str().unwrap_or("")
        );
        let lock = self
            .locks
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_default()
            .clone();
        let _guard = lock.lock().unwrap();
        let result = (|| -> Result<Value> {
            if req.method == "GET" {
                return pages::inspect(self, ctx, req, &manifest);
            }
            if body["action"] == "prepare" {
                self.plans.lock().unwrap().remove(&key);
                let (plan, result) = pages::prepare(ctx, req, &manifest, &body)?;
                self.plans.lock().unwrap().insert(key, plan);
                Ok(result)
            } else {
                let plan = self.plans.lock().unwrap().remove(&key);
                pages::publish(self, ctx, req, &manifest, &body, plan)
            }
        })();
        let mut response = match result {
            Ok(Value::Object(mut v)) => {
                v.insert("ok".into(), json!(true));
                v.insert("workspaceId".into(), json!(id));
                if req.method == "GET" {
                    publish_results::status(Value::Object(v))
                } else {
                    publish_results::accepted(body["action"] == "prepare", Value::Object(v))
                }
            }
            Ok(_) => publish_results::failed(err("publishFailed")),
            Err(e) => publish_results::failed(e),
        };
        response
            .headers
            .insert("cache-control".into(), "no-store".into());
        response
    }
    pub fn vercel(&self) -> &vercel::VercelPublisher {
        &self.vercel
    }
}
/// The route's zod schema; zod 4 measures string lengths in code points.
fn valid_publish_body(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    let visibility = matches!(v["visibility"].as_str(), Some("public" | "private"));
    match v["action"].as_str() {
        Some("prepare") => {
            o.len() == 3
                && v["name"]
                    .as_str()
                    .is_some_and(|s| s.chars().count() <= 100)
                && visibility
        }
        Some("publish") => {
            o.len() == 5
                && v["token"]
                    .as_str()
                    .is_some_and(|s| s.chars().count() == 64)
                && v["repo"]
                    .as_str()
                    .is_some_and(|s| s.chars().count() <= 150)
                && visibility
                && v["confirmed"] == true
        }
        _ => false,
    }
}
fn same_origin(req: &Request) -> bool {
    req.header("origin") == Some(req.origin().as_str())
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(|c|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}

#[cfg(test)]
mod zod_lengths {
    use serde_json::{json, Value};
    /// scripts/fn3/zod-length-oracle.mts: the publish and Vercel routes' zod
    /// schemas count code points, never UTF-16 units.
    #[test]
    fn publish_schemas_measure_strings_as_zod_does() {
        let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/zod-length-node.json")).unwrap();
        let mut seen = 0;
        for case in fixture["cases"].as_array().unwrap().iter().filter(|c| c["id"].as_str().unwrap().starts_with("publishing.")) {
            for v in case["values"].as_array().unwrap() {
                let value = fixture["units"][v["unit"].as_str().unwrap()].as_str().unwrap().repeat(v["count"].as_u64().unwrap() as usize);
                let taken = match case["id"].as_str().unwrap() {
                    "publishing.prepare.name" => super::valid_publish_body(&json!({"action":"prepare","name":value,"visibility":"private"})),
                    "publishing.publish.token" => super::valid_publish_body(&json!({"action":"publish","token":value,"repo":"r","visibility":"private","confirmed":true})),
                    "publishing.vercel.token.min" => super::vercel::valid_body(&json!({"action":"connect","token":value})),
                    other => panic!("unreplayed case {other}"),
                };
                seen += 1;
                assert_eq!(taken, v["ok"] == true, "{}: {v}", case["id"]);
            }
        }
        assert_eq!(seen, 24);
        println!("\nCV_PROJECT_PUBLISH {}", super::publish_results::export());
    }
}
