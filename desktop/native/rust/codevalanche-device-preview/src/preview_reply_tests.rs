use super::*;
use crate::{
    android::{
        contracts::{Status as Phase, ERROR_CODES},
        install::{self, InstallPlan, Licence, Package},
        sdk::IMAGE_TAGS,
    },
    ios::{route, simulator::Device as Simulator},
    preview_wire::probes::verify_message,
};
use serde_json::{json, Value};

fn export() -> Value {
    let op = |path: &str, method: &str, response: Value| {
        json!({
            "method":method, "path":format!("/api/codevalanche/workspaces/[workspaceId]/{path}"), "response":response
        })
    };
    let refusals: serde_json::Map<String, Value> = ERROR_CODES
        .iter()
        .map(|&code| (code.into(), json!(denied::<AndroidRead>(code).status)))
        .collect();
    json!({
        "iosRead":op("ios-preview","GET",IosRead::response()),
        "iosEdit":op("ios-preview","POST",IosEdit::response()),
        "androidMaxDimension":crate::android::wire::MAX_FRAME_DIMENSION,
        "androidRead":op("android-device","GET",AndroidRead::response()),
        "androidEdit":op("android-device","POST",AndroidEdit::response()),
        "androidRefusals":refusals,"androidTags":IMAGE_TAGS
    })
}

fn check_ios(schema: &Value, status: u16, no_store: bool, members: usize, writer: impl Fn() -> IosAnswer) -> usize {
    verify_message(schema, status, members, || {
        let response = writer();
        assert_eq!(response.no_store, no_store);
        (response.status, serde_json::from_str(&response.body).unwrap())
    })
}

fn check_android(schema: &Value, status: u16, members: usize, writer: impl Fn() -> AndroidAnswer) -> usize {
    verify_message(schema, status, members, || {
        let response = writer();
        (response.status, serde_json::from_str(&response.body).unwrap())
    })
}

fn sample_plan() -> Json {
    let package = Package {
        id: "p".into(),
        name: "name".into(),
        bytes: 1,
        url: "fixture".into(),
        algorithm: "sha256",
        sha: "sample".into(),
        licence: "text".into(),
        licence_id: "a".into(),
        package_xml: "xml".into(),
    };
    let plan = InstallPlan {
        id: "sample".into(),
        root: "fixture".into(),
        packages: vec![package],
        licences: vec![Licence {
            hash: "h".into(),
            text: "text".into(),
            id: "a".into(),
        }],
        download_bytes: 1,
        required_bytes: 2,
    };
    install::plan_json(&plan, 3, None)
}

#[test]
fn preview_reply_contract() {
    let contract = export();
    let get = &contract["iosRead"]["response"];
    let post = &contract["iosEdit"]["response"];
    let snapshot = Status {
        available: true,
        devices: vec![Simulator {
            udid: "u".into(),
            name: "n".into(),
            state: "s".into(),
        }],
    };
    let mut ios = check_ios(&get["devices"], 200, true, 6, || route::status(&snapshot));
    ios += check_ios(&get["devices"], 200, true, 2, || route::excluded(false));
    ios += check_ios(&post["failure"], 409, true, 2, || route::excluded(true));
    ios += check_ios(&post["invalid"], 400, false, 6, ios_invalid);
    for (code, expected) in [
        ("ios_action_invalid", 400),
        ("ios_scope_required", 403),
        ("ios_observation_stale", 409),
        ("ios_screenshot_too_large", 413),
        ("ios_preview_capacity", 503),
        ("unknown", 409),
    ] {
        ios += check_ios(&post["failure"], expected, false, 2, || route::response_error(code));
    }
    for active in [Some(false), None] {
        let sample = Frame {
            observation_id: "o".into(),
            image: "data:image/png;base64,AA==".into(),
            width: 1,
            height: 2,
            selection: Default::default(),
            captured_at: 3,
            agent_active: active,
        };
        ios += check_ios(&post["frame"], 200, true, if active.is_some() { 13 } else { 12 }, || {
            frame("w", &sample)
        });
    }
    assert_eq!(ios, 171);

    let get = &contract["androidRead"]["response"];
    let post = &contract["androidEdit"]["response"];
    let mut android = 0;
    for &code in ERROR_CODES {
        let expected = if matches!(code, "permission" | "consent" | "licence") {
            403
        } else {
            409
        };
        android += check_android(&get["failure"], expected, 2, || denied::<AndroidRead>(code));
        android += check_android(&post["failure"], expected, 2, || denied::<AndroidEdit>(code));
    }
    for phase in [
        Phase::idle(),
        Phase::starting("sdk"),
        Phase::running("sdk", "system-images;android-35;default;x86_64", "d"),
        Phase::error("boot"),
        Phase::installing("verify", 1, 2),
    ] {
        let data = phase
            .0
            .with("agentUsing", false)
            .with("agentSeq", 0_u64)
            .with("mobileProject", true);
        android += check_android(&get["status"], 200, 2, || status::<AndroidRead>(data.clone()));
        android += check_android(&post["status"], 200, 2, || status::<AndroidEdit>(data.clone()));
    }
    android += check_android(&post["invalid"], 400, 6, android_invalid);
    android += check_android(&post["plan"], 200, 2, || plan(sample_plan()));
    android += check_android(&post["result"], 200, 2, || result(Json::object().with("sent", true)));
    assert_eq!(android, 383);
    assert_eq!(contract, export());
    println!("CV_PREVIEW_DEVICE {contract}");
}

#[test]
fn preview_ordered_bytes() {
    assert_eq!(route::excluded(false).body, r#"{"available":false,"devices":[]}"#);
    assert_eq!(route::excluded(true).body, r#"{"ok":false,"error":"ios_preview_unavailable"}"#);
    assert_eq!(route::response_error("unknown").body, route::excluded(true).body);
    assert_eq!(denied::<AndroidRead>("permission").body, r#"{"ok":false,"code":"permission"}"#);
    assert_eq!(
        android_invalid().body,
        r#"{"ok":false,"error":"android.input","issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]}"#
    );
    assert_eq!(
        result(Json::object().with("sent", true)).body,
        r#"{"ok":true,"result":{"sent":true}}"#
    );
}
