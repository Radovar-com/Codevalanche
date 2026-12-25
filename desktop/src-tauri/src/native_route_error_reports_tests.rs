//! The error-reports route: only listed values leave, the shell stamps the
//! version, the publishable key is the only credential, and the row exists
//! only with its switch and an https Supabase project.
use super::*;
use crate::fn7_auth::custody::ServiceResponse;
use std::sync::Mutex;

struct Recorder {
    status: u16,
    sent: Mutex<Vec<(String, String, String, Value)>>,
}
impl AccountService for Recorder {
    fn send(&self, request: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
        let body: Value = serde_json::from_slice(request.body).unwrap();
        self.sent.lock().unwrap().push((request.url.to_owned(), request.bearer.to_owned(), request.apikey.to_owned(), body));
        if self.status == 0 {
            return Err(());
        }
        Ok(ServiceResponse { status: self.status, content_type: None, retry_after: None, body: vec![] })
    }
}

fn route(status: u16) -> (ErrorReportsRoute, Arc<Recorder>) {
    let recorder = Arc::new(Recorder { status, sent: Mutex::new(vec![]) });
    let route = ErrorReportsRoute {
        service: recorder.clone(),
        url: "https://project.supabase.co/functions/v1/codevalanche-error-reports".into(),
        publishable_key: "sb_publishable_test".into(),
        app_version: "1.1.37",
    };
    (route, recorder)
}

fn report() -> Value {
    json!({"os":"windows 11","code":"AGENT_START_FAILED","screen":"new_task","step":"start_agent","ai":"codex","hour":"2026-11-08T20:00:00Z"})
}

fn answer(response: &ExtensionResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

#[test]
fn a_listed_report_is_sent_with_the_shell_version_and_only_the_publishable_key() {
    let (route, recorder) = route(201);
    let response = route.post(&serde_json::to_vec(&json!({"reports":[report()]})).unwrap());
    assert_eq!(response.status, 200);
    assert_eq!(answer(&response), json!({"ok":true,"accepted":1}));
    let sent = recorder.sent.lock().unwrap();
    let (url, bearer, apikey, body) = &sent[0];
    assert_eq!(url, "https://project.supabase.co/functions/v1/codevalanche-error-reports");
    assert_eq!(bearer, "sb_publishable_test");
    assert_eq!(apikey, "sb_publishable_test");
    assert_eq!(body, &json!({"appVersion":"1.1.37","reports":[report()]}));
}

#[test]
fn anything_off_the_lists_refuses_the_whole_batch_and_sends_nothing() {
    let mut extra = report();
    extra["message"] = json!("C:\\Users\\dev\\secret.txt");
    let mut free_code = report();
    free_code["code"] = json!("sk-ant-api03-leak");
    let mut minute = report();
    minute["hour"] = json!("2026-11-08T20:17:00Z");
    let mut os = report();
    os["os"] = json!("Windows 11 Pro (MAINTAINER-PC)");
    let mut missing = report();
    missing.as_object_mut().unwrap().remove("ai");
    for bad in [extra, free_code, minute, os, missing] {
        let (route, recorder) = route(201);
        let response = route.post(&serde_json::to_vec(&json!({"reports":[report(), bad]})).unwrap());
        assert_eq!(response.status, 400);
        assert!(recorder.sent.lock().unwrap().is_empty());
    }
    for body in [
        json!({"reports":[]}),
        json!({"reports":[report()],"appVersion":"9.9.9"}),
        json!({"reports": vec![report(); MAX_BATCH + 1]}),
        json!([report()]),
    ] {
        let (route, recorder) = route(201);
        assert_eq!(route.post(&serde_json::to_vec(&body).unwrap()).status, 400);
        assert!(recorder.sent.lock().unwrap().is_empty());
    }
    let (route, _) = route(201);
    assert_eq!(route.post(b"not json").status, 400);
}

#[test]
fn the_service_answer_maps_to_a_plain_outcome() {
    let body = serde_json::to_vec(&json!({"reports":[report()]})).unwrap();
    assert_eq!(route(429).0.post(&body).status, 429);
    assert_eq!(route(400).0.post(&body).status, 400);
    assert_eq!(route(500).0.post(&body).status, 503);
    assert_eq!(route(0).0.post(&body).status, 503);
}

#[test]
fn an_internal_build_reports_under_the_three_numbers_the_service_takes() {
    for version in ["1.1.90", "1.1.90+3", "1.1.90-beta.1"] {
        assert_eq!(service_version(version), "1.1.90");
    }
}

#[test]
fn the_function_url_needs_a_bare_https_project() {
    assert_eq!(
        function_url("https://project.example.invalid").as_deref(),
        Some("https://project.example.invalid/functions/v1/codevalanche-error-reports")
    );
    assert!(function_url("https://project.example.invalid/").is_some());
    assert!(function_url("http://project.supabase.co").is_none());
    assert!(function_url("https://user:pass@project.supabase.co").is_none());
    assert!(function_url("https://project.supabase.co/rest/v1").is_none());
    assert!(function_url("not a url").is_none());
}

#[test]
fn the_row_exists_only_with_its_switch_and_a_configured_project() {
    let mut environment = HashMap::new();
    environment.insert("CODEVALANCHE_SUPABASE_URL", "https://project.supabase.co");
    environment.insert("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
    assert!(build(&environment).is_none(), "off without the switch");
    environment.insert(FLAG, "1");
    let built = build(&environment).expect("built with switch and project");
    assert!(built.matches(PATH));
    assert!(!built.matches("/api/codevalanche-desktop/error-reports/x"));
    assert_eq!(built.methods(), &[("POST", "desktop.settings_write")]);
    environment.insert("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY", "  ");
    assert!(build(&environment).is_none(), "no key, no row");
}

#[test]
fn the_lists_match_the_page_catalog() {
    // The page's lists live in TypeScript; this pins the Rust copy to them.
    let catalog = include_str!("../../../lib/codevalanche/errorReports/codevalancheErrorReportCatalog.ts");
    let listed = |name: &str| -> Vec<String> {
        let start = catalog.find(&format!("const {name} = [")).expect(name);
        let rest = &catalog[start..];
        let end = rest.find("] as const").expect("list end");
        rest[..end].split('"').skip(1).step_by(2).map(str::to_owned).collect()
    };
    assert_eq!(listed("CODEVALANCHE_ERROR_REPORT_CODES"), CODES);
    assert_eq!(listed("CODEVALANCHE_ERROR_REPORT_SCREENS"), SCREENS);
    assert_eq!(listed("CODEVALANCHE_ERROR_REPORT_STEPS"), STEPS);
    assert_eq!(listed("CODEVALANCHE_ERROR_REPORT_AI_KINDS"), AI_KINDS);
}
