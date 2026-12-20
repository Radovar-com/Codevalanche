use codevalanche_ai_connections::{routes, Request, Response};
use serde_json::json;

#[test]
fn every_required_endpoint_is_present_in_the_native_ownership_table() {
    let paths = ["claude/accounts", "claude/auth", "codex/accounts", "codex/auth", "codex/history-separation",
        "connected-services", "connectors", "image-proxy", "local-ai", "local-ai/browse",
        "local-ai/continue", "models", "plugins", "providers/inventory", "providers/qualification",
        "providers/qualification/sign-in", "providers/qualification/updates/active",
        "providers/qualification/updates/auto-update",
        "providers/status", "runtime-packs", "secrets/reload", "supabase", "usage", "usage/reset-credits/consume"];
    assert_eq!(routes::ROUTES.len(), paths.len());
    for path in paths {
        let route = routes::lookup(&format!("/api/codevalanche-desktop/{path}")).unwrap();
        assert!(!route.methods.is_empty());
        assert!(!route.owner.is_empty());
        assert_eq!(routes::lookup(&format!("/api/creator-desktop/{path}")).unwrap().owner, route.owner);
    }
    assert!(routes::lookup("/api/codevalanche-desktop/models/other").is_none());
    assert!(routes::lookup("/api/codevalanche-desktop/settings").is_none());
}

#[test]
fn json_responses_preserve_values_and_never_cache_mutations() {
    let response = Response::json(409, json!({"ok":false,"message":"Conexiune expirată","at":1234}));
    assert_eq!(response.status,409);
    assert_eq!(response.headers.get("cache-control").map(String::as_str),Some("no-store"));
    assert_eq!(serde_json::from_slice::<serde_json::Value>(&response.body).unwrap(),json!({"ok":false,"message":"Conexiune expirată","at":1234}));
    let request = Request::new("POST", "/api/codevalanche-desktop/codex/auth", json!({"action":"login"}));
    assert_eq!(request.body["action"],"login");
}
