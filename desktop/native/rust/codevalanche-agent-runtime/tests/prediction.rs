use codevalanche_agent_runtime::http::{prediction, prediction_service as service};
pub use codevalanche_agent_runtime::{AgentContext, AgentError, AgentResult};
use serde_json::Value;
struct Owner {
    config: Value,
}
impl service::PredictionNativeOwner for Owner {
    fn preference(&self, _: &AgentContext) -> AgentResult<Option<bool>> {
        if self.config["metadataError"] == true {
            return Err(AgentError::new(503, "unavailable", "unavailable"));
        }
        Ok(self.config["preference"].as_bool())
    }
    fn installed_tags(&self, _: &AgentContext) -> AgentResult<Vec<String>> {
        Ok(self.config["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tag| tag.as_str().unwrap().into())
            .collect())
    }
    fn engine(
        &self,
        _: &AgentContext,
    ) -> AgentResult<Option<std::sync::Arc<dyn service::ReadyPredictionEngine>>> {
        Ok(Some(std::sync::Arc::new(Engine(self.config.clone()))))
    }
}
struct Engine(Value);
impl service::ReadyPredictionEngine for Engine {
    fn status(
        &self,
        _: &std::sync::atomic::AtomicBool,
        _: std::time::Instant,
    ) -> AgentResult<Value> {
        Ok(self.0.get("engineStatus").cloned().unwrap_or_else(||serde_json::json!({"readyOnlyPrediction":true,"runtime":{"status":"ready","modelLoaded":true,"modelReady":true,"activeRequests":0,"tag":"person-model"}})))
    }
    fn infer_ready(
        &self,
        body: &Value,
        _: &std::sync::atomic::AtomicBool,
        _: std::time::Instant,
    ) -> AgentResult<Value> {
        assert_eq!(body["codevalanche_ready_only"], true);
        assert_eq!(body["max_tokens"], 12);
        assert_ne!(
            self.0["forbidInference"], true,
            "inference was called for a non-ready runtime"
        );
        if self.0["predictError"] == true {
            return Err(AgentError::new(503, "unavailable", "unavailable"));
        }
        Ok(serde_json::json!({"choices":[{"message":{"content":self.0["predicted"]}}]}))
    }
}
fn context() -> AgentContext {
    let root = std::path::PathBuf::from(
        std::env::var_os("FN3_TEST_ROOT")
            .expect("FN3_TEST_ROOT must identify an owned temporary directory"),
    );
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.join("projects"),
            profile_dir: root.join("profile"),
            home_dir: root.join("home"),
            tenant_id: "tenant-fixture".into(),
            owner_id: "actor-fixture".into(),
            now: "2026-10-29T00:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "prediction-fixture".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
    }
}
#[test]
fn native_prediction_service_uses_read_only_ready_engine_and_matches_error_fallback() {
    use std::sync::{atomic::AtomicBool, Arc};
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/prediction-node.json"
    ))
    .unwrap();
    for row in fixture["service"].as_array().unwrap() {
        let cancelled = Arc::new(AtomicBool::new(row["config"]["cancelled"] == true));
        let source = service::PredictionService {
            owner: Arc::new(Owner {
                config: row["config"].clone(),
            }),
        };
        assert_eq!(
            source
                .predict(&context(), &row["facts"], cancelled)
                .map(Value::String)
                .unwrap_or(Value::Null),
            row["result"]
        );
    }
}

#[test]
fn composer_http_keeps_small_body_statuses_and_no_store_headers() {
    use std::sync::{atomic::AtomicBool, Arc};
    let source = service::PredictionService {
        owner: Arc::new(Owner {
            config: serde_json::json!({"preference":null,"tags":["person-model"],"predicted":"review"}),
        }),
    };
    let valid = br#"{"tests":"unknown","changed":true,"failed":false}"#;
    let large = vec![b' '; 513];
    for (method, content, body, status, expected) in [
        (
            "GET",
            None,
            None,
            200,
            serde_json::json!({"installed":true,"enabled":true}),
        ),
        (
            "POST",
            None,
            Some(valid.as_slice()),
            415,
            serde_json::json!({"action":null}),
        ),
        (
            "POST",
            Some("application/json"),
            None,
            400,
            serde_json::json!({"action":null}),
        ),
        (
            "POST",
            Some("application/json"),
            Some(large.as_slice()),
            413,
            serde_json::json!({"action":null}),
        ),
        (
            "POST",
            Some("application/json"),
            Some(b"{}".as_slice()),
            400,
            serde_json::json!({"action":null}),
        ),
        (
            "POST",
            Some("application/json; charset=utf-8"),
            Some(valid.as_slice()),
            200,
            serde_json::json!({"action":"review"}),
        ),
    ] {
        let response = source.handle(
            &context(),
            method,
            content,
            body,
            Arc::new(AtomicBool::new(false)),
        );
        assert_eq!(response.status, status);
        assert_eq!(response.body, expected);
        assert_eq!(response.headers["cache-control"], "no-store");
    }
}

#[test]
fn export_composer_prediction() {
    println!("\nCV_COMPOSER_PREDICTION {}", prediction::composer_contract());
}

#[test]
fn composer_policy_preserves_structural_privacy_and_incumbent_action_fallback() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/prediction-node.json"
    ))
    .unwrap();
    for row in fixture["parseCases"].as_array().unwrap() {
        assert_eq!(
            prediction::parse(row["body"].as_str().unwrap()).unwrap_or(Value::Null),
            row["result"]
        );
    }
    for row in fixture["rules"].as_array().unwrap() {
        assert_eq!(
            prediction::rule(&row["facts"]),
            row["result"].as_str().unwrap()
        );
    }
    for row in fixture["resolutions"].as_array().unwrap() {
        assert_eq!(
            prediction::resolve(&row["facts"], &row["predicted"]),
            row["result"].as_str().unwrap()
        );
    }
    for row in fixture["availability"].as_array().unwrap() {
        let tags = row["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tag| tag.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            prediction::availability(row["preference"].as_bool(), &tags),
            row["result"]
        );
    }
}

#[test]
fn non_ready_or_busy_engine_is_observed_without_inference() {
    use std::sync::{atomic::AtomicBool, Arc};
    for status in [
        serde_json::json!({"readyOnlyPrediction":false,"runtime":{"status":"ready","modelLoaded":true,"modelReady":true,"activeRequests":0,"tag":"person-model"}}),
        serde_json::json!({"readyOnlyPrediction":true,"runtime":{"status":"ready","modelLoaded":false,"modelReady":true,"activeRequests":0,"tag":"person-model"}}),
        serde_json::json!({"readyOnlyPrediction":true,"runtime":{"status":"ready","modelLoaded":true,"modelReady":true,"activeRequests":1,"tag":"person-model"}}),
        serde_json::json!({"readyOnlyPrediction":true,"runtime":{"status":"ready","modelLoaded":true,"modelReady":true,"activeRequests":0,"tag":"another-model"}}),
    ] {
        let source = service::PredictionService {
            owner: Arc::new(Owner {
                config: serde_json::json!({"preference":true,"tags":["person-model"],"engineStatus":status,"forbidInference":true}),
            }),
        };
        assert_eq!(
            source
                .predict(
                    &context(),
                    &serde_json::json!({"tests":"unknown","changed":true,"failed":false}),
                    Arc::new(AtomicBool::new(false))
                )
                .as_deref(),
            Some("run_tests")
        );
    }
}
