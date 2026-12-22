use serde_json::Value;

use codevalanche_desktop_shell::commands::mobile_bridge::{validate_request, validate_response};

fn corpus() -> Value {
    serde_json::from_str(include_str!("mobile-bridge-result-parity.json")).expect("parity corpus")
}

fn set_path(target: &mut Value, path: &[Value], value: Value) {
    let mut cursor = target;
    for segment in &path[..path.len() - 1] {
        cursor = match segment {
            Value::String(key) => &mut cursor[key],
            Value::Number(index) => &mut cursor[index.as_u64().expect("array index") as usize],
            _ => panic!("path segment"),
        };
    }
    match path.last().expect("last segment") {
        Value::String(key) => cursor[key] = value,
        Value::Number(index) => cursor[index.as_u64().expect("array index") as usize] = value,
        _ => panic!("last segment"),
    }
}

fn repeated_segments(case: &Value, field: &str) -> String {
    case[field]
        .as_array()
        .expect("device name segments")
        .iter()
        .map(|segment| {
            segment["text"]
                .as_str()
                .expect("device name segment text")
                .repeat(segment["repeat"].as_u64().expect("device name repeat") as usize)
        })
        .collect()
}

#[test]
fn rust_and_typescript_share_the_closed_mobile_result_corpus() {
    let corpus = corpus();
    assert!(validate_response("mobileBridge.getState", &corpus["valid"]["state"]).is_ok());
    assert!(
        validate_response("mobileBridge.openPairing", &corpus["valid"]["pairing"]).is_ok()
    );
    for (path, fixture) in [
        ("mobileBridge.listDevices", "deviceList"),
        ("mobileBridge.revokeDevice", "revocation"),
        ("mobileBridge.readAudit", "audit"),
        ("mobileBridge.readAudit", "corruptAudit"),
    ] {
        assert!(validate_response(path, &corpus["valid"][fixture]).is_ok(), "{fixture}");
    }
    for port in corpus["validStatePorts"].as_array().expect("valid ports") {
        let mut state = corpus["valid"]["state"].clone();
        state["port"] = port.clone();
        assert!(validate_response("mobileBridge.getState", &state).is_ok(), "port {port}");
    }
    for port in corpus["invalidStatePorts"].as_array().expect("invalid ports") {
        let mut state = corpus["valid"]["state"].clone();
        state["port"] = port.clone();
        assert!(validate_response("mobileBridge.getState", &state).is_err(), "port {port}");
    }
    for path in corpus["unsafeStatePaths"].as_array().expect("unsafe state paths") {
        let mut state = corpus["valid"]["state"].clone();
        set_path(
            &mut state,
            path.as_array().expect("state path"),
            corpus["unsafeInteger"].clone(),
        );
        assert!(
            validate_response("mobileBridge.getState", &state).is_err(),
            "unsafe state path {path}"
        );
    }
    for field in corpus["unsafePairingFields"]
        .as_array()
        .expect("unsafe pairing fields")
    {
        let field = field.as_str().expect("pairing field");
        let mut pairing = corpus["valid"]["pairing"].clone();
        pairing[field] = corpus["unsafeInteger"].clone();
        let mut payload: Value =
            serde_json::from_str(pairing["qrPayload"].as_str().expect("qr payload")).unwrap();
        payload[field] = corpus["unsafeInteger"].clone();
        pairing["qrPayload"] = Value::String(payload.to_string());
        assert!(
            validate_response("mobileBridge.openPairing", &pairing).is_err(),
            "unsafe pairing field {field}"
        );
    }
    for (path, fixture) in [
        ("mobileBridge.listDevices", "deviceList"),
        ("mobileBridge.revokeDevice", "revocation"),
        ("mobileBridge.readAudit", "audit"),
        ("mobileBridge.readAudit", "corruptAudit"),
    ] {
        for numeric_path in corpus["unsafeResultPaths"][fixture]
            .as_array()
            .expect("unsafe result paths")
        {
            let mut result = corpus["valid"][fixture].clone();
            set_path(
                &mut result,
                numeric_path.as_array().expect("result path"),
                corpus["unsafeInteger"].clone(),
            );
            assert!(
                validate_response(path, &result).is_err(),
                "unsafe {fixture} path {numeric_path}"
            );
        }
    }
    for case in corpus["deviceNameCases"]
        .as_array()
        .expect("device name cases")
    {
        let name = repeated_segments(case, "input");
        let mut result = corpus["valid"]["deviceList"].clone();
        result["devices"][0]["name"] = Value::String(name);
        assert_eq!(
            validate_response("mobileBridge.listDevices", &result).is_ok(),
            case["inputValid"].as_bool().expect("device name validity"),
            "{}",
            case["label"].as_str().expect("device name label")
        );
        result["devices"][0]["name"] = Value::String(repeated_segments(case, "expected"));
        assert!(
            validate_response("mobileBridge.listDevices", &result).is_ok(),
            "{} produced an invalid name",
            case["label"].as_str().expect("device name label")
        );
    }
    for hostile in corpus["invalidStates"].as_array().expect("invalid states") {
        assert!(
            validate_response("mobileBridge.getState", hostile).is_err(),
            "Rust accepted hostile state {hostile}"
        );
    }
    for hostile in corpus["invalidPairings"]
        .as_array()
        .expect("invalid pairings")
    {
        assert!(
            validate_response("mobileBridge.openPairing", hostile).is_err(),
            "Rust accepted hostile pairing {hostile}"
        );
    }
}

/// Devices screen (17 Dec 2026): the rename request, its answer and the
/// revoke-all answer, judged by the same corpus the TypeScript schemas read.
#[test]
fn rust_and_typescript_share_the_device_management_corpus() {
    let corpus = corpus();
    let cases = &corpus["deviceManagement"];
    let each = |key: &str| cases[key].as_array().expect(key).clone();
    for request in each("validRenameRequests") {
        assert!(validate_request("mobileBridge.renameDevice", &request).is_ok(), "{request}");
    }
    for request in each("invalidRenameRequests") {
        assert!(validate_request("mobileBridge.renameDevice", &request).is_err(), "{request}");
    }
    for result in each("validRenameResults") {
        assert!(validate_response("mobileBridge.renameDevice", &result).is_ok(), "{result}");
    }
    for result in each("invalidRenameResults") {
        assert!(validate_response("mobileBridge.renameDevice", &result).is_err(), "{result}");
    }
    for result in each("validRevokeAllResults") {
        assert!(validate_response("mobileBridge.revokeAllDevices", &result).is_ok(), "{result}");
    }
    for result in each("invalidRevokeAllResults") {
        assert!(validate_response("mobileBridge.revokeAllDevices", &result).is_err(), "{result}");
    }
}

/// Several PCs, part 1 (18 Dec 2026): the pairing key, a PC waiting for
/// approval on the Devices screen and the "Allow" command, judged by the same
/// corpus the TypeScript schemas read.
#[test]
fn rust_and_typescript_share_the_pc_approval_corpus() {
    let corpus = corpus();
    let cases = &corpus["pcs"];
    let each = |key: &str| cases[key].as_array().expect(key).clone();
    for result in each("validPairingResults") {
        assert!(validate_response("mobileBridge.openPairing", &result).is_ok(), "{result}");
    }
    for result in each("invalidPairingResults") {
        assert!(validate_response("mobileBridge.openPairing", &result).is_err(), "{result}");
    }
    for result in each("validDeviceLists") {
        assert!(validate_response("mobileBridge.listDevices", &result).is_ok(), "{result}");
    }
    for result in each("invalidDeviceLists") {
        assert!(validate_response("mobileBridge.listDevices", &result).is_err(), "{result}");
    }
    for request in each("validApproveRequests") {
        assert!(validate_request("mobileBridge.approveDevice", &request).is_ok(), "{request}");
    }
    for request in each("invalidApproveRequests") {
        assert!(validate_request("mobileBridge.approveDevice", &request).is_err(), "{request}");
    }
    for result in each("validApproveResults") {
        assert!(validate_response("mobileBridge.approveDevice", &result).is_ok(), "{result}");
    }
    for result in each("invalidApproveResults") {
        assert!(validate_response("mobileBridge.approveDevice", &result).is_err(), "{result}");
    }
}
