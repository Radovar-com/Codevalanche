use super::*;
use http::{HeaderValue, Uri};
use serde_json::json;

const LAUNCH: &str = "launch-token-for-this-launch";
const ADMISSION: &str = "admission-secret-for-this-launch";

fn env<'a>(dir: &'a str, node: &'a str, flag: &'a str) -> HashMap<&'a str, &'a str> {
    HashMap::from([
        (FLAG, flag),
        (NODE_EXECUTABLE, node),
        (USER_DATA, dir),
        (LAUNCH_TOKEN, LAUNCH),
        (ADMISSION_SECRET, ADMISSION),
    ])
}

fn post(handler: &Arc<dyn ExtensionHandler>, factors: bool, body: &[u8]) -> ExtensionResponse {
    let (method, uri) = (Method::POST, PATH.parse::<Uri>().unwrap());
    let mut headers = HeaderMap::new();
    if factors {
        headers.insert("x-codevalanche-desktop-launch-token", HeaderValue::from_static(LAUNCH));
        headers.insert("x-codevalanche-desktop-admission", HeaderValue::from_static(ADMISSION));
    }
    handler
        .serve_pre_session(&PreSessionRequest { method: &method, uri: &uri, headers: &headers, action: "desktop.connections_publication", body })
        .unwrap()
}

#[test]
fn the_row_exists_only_without_node_and_with_the_owners_flag() {
    let dir = "/profile-for-the-row";
    assert!(build(&env(dir, "", "1")).is_some());
    assert!(build(&env(dir, "/opt/node/bin/node", "1")).is_none(), "with Node the authority lives in Node");
    assert!(build(&env(dir, "", "0")).is_none());
    let mut missing = env(dir, "", "1");
    missing.remove(USER_DATA);
    assert!(build(&missing).is_none());
    assert!(serves_in_process(None), "route flags cannot transfer native payload ownership to Node");
    assert!(!serves_in_process(Some(Path::new("/opt/node/bin/node"))));
}

#[test]
fn the_door_wants_both_factors_and_answers_as_node_does() {
    let handler = build(&env("/profile-for-the-door", "", "1")).unwrap();
    assert_eq!(handler.methods(), &[("POST", "desktop.connections_publication")]);
    assert!(handler.matches(PATH) && !handler.matches("/api/codevalanche-desktop/secrets/connections/reload/"));
    assert_eq!(handler.admission(&Method::POST, "desktop.connections_publication"), Admission::PreSession);
    let refused = post(&handler, false, br#"{"operation":"challenge"}"#);
    assert_eq!((refused.status, String::from_utf8(refused.body).unwrap().as_str()), (403, r#"{"ok":false,"reason":"admission_rejected"}"#));
    assert!(refused.headers.contains(&("cache-control".into(), "no-store".into())));
    let challenge = post(&handler, true, br#"{"operation":"challenge"}"#);
    assert_eq!(challenge.status, 200);
    let answer: Value = serde_json::from_slice(&challenge.body).unwrap();
    assert_eq!(answer["ok"], true);
    assert!(uuid::Uuid::parse_str(answer["incarnationId"].as_str().unwrap()).is_ok());
    let malformed = post(&handler, true, b"{");
    assert_eq!((malformed.status, String::from_utf8(malformed.body).unwrap().as_str()), (400, r#"{"ok":false,"reason":"connection_publication_invalid"}"#));
}

#[test]
fn the_shells_publisher_and_the_door_share_one_authority() {
    let dir = Path::new("/profile-for-the-pair");
    let handler = build(&env("/profile-for-the-pair", "", "1")).unwrap();
    let transport = in_process_transport(dir, LAUNCH);
    let incarnation = crate::commands::authorities::connections_publication::challenge(&transport).expect("a challenge");
    let door: Value = serde_json::from_slice(&post(&handler, true, br#"{"operation":"challenge"}"#).body).unwrap();
    assert_eq!(door["incarnationId"], incarnation, "one authority, one incarnation");
    assert!(transport(&json!({"operation":"nonsense"})).is_none(), "a refusal is nothing, as over HTTP");
}

#[test]
fn the_verify_route_is_the_shells_only_where_the_shell_holds_the_authority() {
    use super::super::ai_connections::prepare;
    const VERIFY: &str = "/api/codevalanche-desktop/connections/verify";
    const OBSERVE: &str = "/api/codevalanche-desktop/connections/auth-observation";
    let dir = tempfile::tempdir().unwrap();
    let dir = dunce::canonicalize(dir.path()).unwrap();
    let dir = dir.to_str().unwrap();
    let held = prepare(&env(dir, "", "1")).expect("the owner is built without Node");
    assert!(held.matches(VERIFY), "the shell reads the authority it holds");
    assert!(held.matches(OBSERVE));
    let other = tempfile::tempdir().unwrap();
    let other = dunce::canonicalize(other.path()).unwrap();
    let with_node = prepare(&env(other.to_str().unwrap(), "/opt/node/bin/node", "1")).expect("the owner is built with Node");
    assert!(!with_node.matches(VERIFY), "with Node the authority is Node's and the route relays");
    assert!(with_node.matches(OBSERVE), "the CLI observation needs no authority");
}
