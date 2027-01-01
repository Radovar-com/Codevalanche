//! The rows against Node's answers for the same profile on disk
//! (`scripts/fn-final/generate-rust-domain-vectors.mts`, generated through
//! the release kernel host): byte for byte, or a relay where Node decides
//! with a primitive this row does not port.
use super::*;
use std::path::Path;
use std::fs;

const VECTORS: &str = include_str!("../../../tests/fixtures/fn-final/rust-domain-vectors.json");

struct Scratch(PathBuf);
impl Scratch {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("rust-domains-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(path.join("app/.next/standalone")).unwrap();
        fs::create_dir_all(path.join("user-data")).unwrap();
        Self(path)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn values(root: &Path) -> Vec<(String, String)> {
    vec![
        (FLAG.into(), "1".into()),
        ("NODE_ENV".into(), "production".into()),
        (KERNEL_HOST_PATH.into(), std::env::current_exe().unwrap().to_str().unwrap().into()),
        (WORKING_DIRECTORY.into(), root.join("app/.next/standalone").to_str().unwrap().into()),
        (USER_DATA_DIR.into(), root.join("user-data").to_str().unwrap().into()),
        (WORKSPACE_ROOT.into(), root.join("workspaces").to_str().unwrap().into()),
    ]
}

fn inputs_with(values: &[(String, String)]) -> Option<Inputs> {
    let map: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    Inputs::from_values(&map)
}

fn headers_of(answer: &ExtensionResponse) -> BTreeMap<String, String> {
    answer.headers.iter().map(|(k, v)| (k.to_lowercase(), v.clone())).collect()
}

#[test]
fn a_profile_node_keeps_for_itself_builds_no_row() {
    let scratch = Scratch::new("build");
    let base = values(&scratch.0);
    assert!(inputs_with(&base).is_some());
    let with = |key: &str, value: Option<&str>| {
        let mut values: Vec<_> = base.iter().filter(|(k, _)| k != key).cloned().collect();
        if let Some(value) = value {
            values.push((key.to_owned(), value.to_owned()));
        }
        inputs_with(&values)
    };
    assert!(with(FLAG, None).is_none());
    assert!(with(FLAG, Some("0")).is_none());
    assert!(with("CODEVALANCHE_DESKTOP_API_BACKEND", Some("node")).is_none());
    assert!(with("CODEVALANCHE_DESKTOP_API_BACKEND", Some("other")).is_none());
    assert!(with("CODEVALANCHE_DESKTOP_API_BACKEND", Some("rust")).is_some());
    assert!(with("NODE_ENV", Some("development")).is_none());
    assert!(with("CODEVALANCHE_SERVICE_MODE", Some("accounts")).is_none());
    assert!(with(KERNEL_HOST_PATH, None).is_none());
    assert!(with(KERNEL_HOST_PATH, Some("relative/host")).is_none());
    assert!(with(WORKING_DIRECTORY, None).is_none());
    let map: HashMap<&str, &str> = base.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let mut no_root = map.clone();
    no_root.remove(WORKSPACE_ROOT);
    assert!(build(&no_root).is_some());
    assert!(build_studio_write(&no_root).is_none());
}

#[test]
fn rows_claim_only_their_paths_and_methods() {
    let scratch = Scratch::new("paths");
    let inputs = inputs_with(&values(&scratch.0)).unwrap();
    let tools = SmallTools { inputs: inputs.clone() };
    for path in [TERMINAL_SHELLS, BOOT_TIMELINE] {
        assert!(tools.matches(path), "{path}");
        assert!(!tools.matches(&format!("{path}/")), "{path}");
    }
    assert!(!tools.matches(STUDIO_UI_STATE));
    assert!(!tools.matches("/api/codevalanche-desktop/archive/conversations"));
    assert_eq!(tools.methods(), &[("GET", "desktop.settings_read")]);
    let (method, action) = tools.methods()[0];
    println!("\nCV_INFO_ROUTE {}", json!({
        "id":"terminalShells","path":TERMINAL_SHELLS,"method":method,"action":action,
        "requestBytes":tools.max_body_at(TERMINAL_SHELLS,&http::Method::GET,action),
        "statuses":[terminal_shells::STATUS],"deadlines":{"nativeMs":null}
    }));
    let write = StudioUiStateWrite { inputs };
    assert!(write.matches(STUDIO_UI_STATE));
    assert!(!write.matches("/api/codevalanche/workspaces/w1/studio-ui-state"));
    assert_eq!(write.methods(), &[("PATCH", "workspace.edit")]);
}

#[test]
fn a_missing_kernel_host_relays_every_route() {
    let scratch = Scratch::new("host");
    let mut values = values(&scratch.0);
    let host = scratch.0.join("missing-host");
    values.retain(|(k, _)| k != KERNEL_HOST_PATH);
    values.push((KERNEL_HOST_PATH.into(), host.to_str().unwrap().into()));
    let inputs = inputs_with(&values).unwrap();
    let tools = SmallTools { inputs: inputs.clone() };
    assert_eq!(tools.terminal_shells().err(), Some("rust_domain_host_absent"));
    assert_eq!(tools.boot_timeline().err(), Some("rust_domain_host_absent"));
    let write = StudioUiStateWrite { inputs };
    let answer = write.write("local-dev", "local-user", b"{\"sidebarCollapsed\":true}", "2026-10-29T00:00:00.000Z".into());
    assert_eq!(answer.err(), Some("rust_domain_host_absent"));
    assert!(!scratch.0.join("workspaces").exists());
}

#[test]
fn a_write_is_what_the_built_in_read_then_serves() {
    let scratch = Scratch::new("studio");
    let write = StudioUiStateWrite { inputs: inputs_with(&values(&scratch.0)).unwrap() };
    let now = "2026-10-29T01:02:03.004Z";
    let answer = write.write("local-dev", "local-user", br#"{"sidebarCollapsed":false}"#, now.into());
    let answer = answer.ok().expect("native write");
    assert_eq!(answer.status, 200);
    let tenant_root = scratch.0.join("workspaces/local-dev");
    let tenant: Vec<u16> = "local-dev".encode_utf16().collect();
    let user: Vec<u16> = "local-user".encode_utf16().collect();
    let read = codevalanche_desktop_route_domains::studio_app_ui_state_get(&tenant_root, &tenant, &user, "2026-10-29T09:00:00.000Z");
    assert_eq!(read["bodyJson"].as_str().unwrap().as_bytes(), answer.body.as_slice());
}

#[test]
fn a_tenant_node_would_refuse_relays_unwritten() {
    let scratch = Scratch::new("tenant");
    let write = StudioUiStateWrite { inputs: inputs_with(&values(&scratch.0)).unwrap() };
    let answer = write.write("../escape", "local-user", br#"{"sidebarCollapsed":true}"#, "2026-10-29T00:00:00.000Z".into());
    assert!(answer.is_err());
    assert!(!scratch.0.join("workspaces").exists());
}

#[test]
fn frames_node_would_throw_on_are_its_answers_or_relays() {
    let schema = json!({"status":500,"noStore":true,"schemaException":"type_error","bodyJson":"{\"ok\":false,\"error\":\"Cannot convert object to primitive value\"}"});
    assert_eq!(studio_answer(&schema).err(), Some("studio_ui_state_schema_exception"));
    for frame in [json!({"status":418,"noStore":true,"bodyJson":"{}"}), json!({"status":400,"noStore":true,"bodyJson":"[1]"}), json!({"status":400,"bodyJson":"{\"ok\":false}"})] {
        let answer = studio_answer(&frame).ok().unwrap();
        assert_eq!(answer.status, 500);
        assert_eq!(answer.body, INVALID_FRAME.to_vec());
    }
}

#[test]
fn node_json_spells_numbers_and_keys_as_the_host_frame_reaches_node() {
    let value = json!({"b": 12.0, "a": [0.5, 3, -0.0], "c": {"z": 1e21, "y": null}});
    assert_eq!(node_json(&value).unwrap(), r#"{"a":[0.5,3,0],"b":12,"c":{"y":null,"z":1e+21}}"#);
}

#[test]
fn only_the_form_to_iso_string_writes_is_decided_here() {
    assert!(iso_instant("2026-10-29T08:00:01.111Z"));
    assert!(iso_instant("2024-02-29T23:59:59.999Z"));
    for text in [
        "2025-02-29T00:00:00.000Z",
        "2026-10-29T24:00:00.000Z",
        "2026-10-29T08:00:01Z",
        "2026-10-29T08:00:01.111+00:00",
        "2026-13-01T00:00:00.000Z",
        "Thu, 29 Oct 2026 08:00:00 GMT",
        "+002026-10-29T08:00:01.111Z",
    ] {
        assert!(!iso_instant(text), "{text}");
    }
}
