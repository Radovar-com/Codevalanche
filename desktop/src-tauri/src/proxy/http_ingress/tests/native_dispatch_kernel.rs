//! Routes the kernel child answers through the proxy, replayed from vectors
//! generated with POSIX paths (split out of native_dispatch.rs by topic).
use super::*;

#[cfg(unix)]
fn replace_placeholders(value: &Value, root: &str, kernel: &str) -> Value {
    match value {
        Value::String(text) => {
            Value::String(text.replace("<root>", root).replace("<kernel>", kernel))
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| replace_placeholders(item, root, kernel))
                .collect(),
        ),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, item)| (key.clone(), replace_placeholders(item, root, kernel)))
                .collect(),
        ),
        other => other.clone(),
    }
}

#[cfg(unix)]
#[test]
fn release_history_is_answered_by_the_kernel_child_through_the_proxy() {
    // Node's release-history answers do not depend on the clock, so each
    // vector replays through the proxy with the profile Node published.
    let kernel = kernel_host("release history");
    let vectors: Value =
        serde_json::from_str(include_str!("../../../../../../tests/fixtures/astra131/icu-vectors.json")).unwrap();
    let profile = Profile::new();
    let mut environment = profile.environment();
    environment.insert(
        "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
        kernel.to_str().unwrap().into(),
    );
    environment.insert("HOME".into(), "/nonexistent".into());
    // Node read the vectors' audit dates in UTC.
    environment.insert("TZ".into(), "UTC".into());
    let fixture = Fixture::start(
        &environment,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    fixture.live.begin_generation_at(GENERATION, started_at());
    let (mut native, mut relayed) = (0, 0);
    let mut seq = 0;
    for vector in vectors["routes"].as_array().unwrap() {
        if vector["route"] != "ReleaseHistory" {
            continue;
        }
        let run = tempfile::tempdir().unwrap();
        let run_root = fs::canonicalize(run.path()).unwrap();
        fs::create_dir_all(run_root.join("profile")).unwrap();
        for (file, text) in vector["files"].as_object().unwrap() {
            let path = run_root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text.as_str().unwrap()).unwrap();
        }
        seq += 1;
        fixture.settle(
            "icuProfile",
            seq,
            replace_placeholders(
                &vector["profile"],
                run_root.to_str().unwrap(),
                kernel.to_str().unwrap(),
            ),
        );
        let requests = fixture.upstream.requests().len();
        let answer = fixture.get("/api/codevalanche-desktop/release-history");
        let name = vector["name"].as_str().unwrap();
        if answer.refused_natively() {
            // Refused here; since 4573255777 nothing is relayed to Node.
            relayed += 1;
            assert_eq!(fixture.upstream.requests().len(), requests, "{name}");
            continue;
        }
        native += 1;
        assert_eq!(fixture.upstream.requests().len(), requests, "{name}");
        let node = &vector["node"];
        assert_eq!(node["outcome"], "response", "{name}");
        assert_eq!(node["status"], answer.status, "{name}");
        let digest: String = Sha256::digest(&answer.body)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(node["bodySha256"], digest, "{name}");
        assert_eq!(answer.header("vary"), Some(VARY), "{name}");
        assert_eq!(
            answer.header("content-security-policy"),
            Some(api_policy().as_str())
        );
    }
    assert!(
        native > 0,
        "no release-history vector was answered natively"
    );
    assert_eq!(
        fixture.answers(),
        BTreeMap::from([("release_history", native)])
    );
    assert_eq!(fixture.relays().values().sum::<u64>(), relayed);
}

/// Production refuses the catalogue's missing-key warning, a line in Node's
/// log; with only that warning admitted (a harness hook), the proxy answers
/// Node's bytes in Node's envelope from the kernel child.
#[cfg(all(unix, feature = "native-route-test-hooks"))]
#[test]
fn models_refuses_each_logged_frame_and_is_otherwise_node_bytes_through_the_proxy() {
    let kernel = kernel_host("models");
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/astra131/models-vectors.json"
    ))
    .unwrap();
    let keyless = vectors["vectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|vector| vector["name"] == "credentials 0")
        .unwrap()
        .clone();
    let profile = Profile::new();
    let mut environment = profile.environment();
    environment.insert(
        "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(),
        kernel.to_str().unwrap().into(),
    );
    environment.insert("HOME".into(), "/nonexistent".into());
    let published =
        json!({"protocolVersion": 1, "kernelHostPath": kernel.to_str().unwrap(), "runtime": {}});

    let fixture = Fixture::start(
        &environment,
        Some("1"),
        &profile.standalone,
        local_owner(),
        None,
    );
    fixture.publish(&[("icuProfile", 1, published.clone())]);
    refused_once(
        &fixture,
        "GET",
        "/api/codevalanche/models",
        "",
        Some("models_diagnostics"),
    );

    let upstream = Upstream::start();
    let mut native =
        NativeRoutesConfig::from_values(Some("1"), &environment, Some(&profile.standalone))
            .unwrap();
    native.kernels.models.admit_missing_gemini_warning = true;
    let ingress = HttpIngress::from_values(Some("1"), &environment)
        .unwrap()
        .with_native_routes(Some(native));
    let config = ProxyConfig::new(&upstream.origin, "a".repeat(64))
        .with_http_ingress(Some(ingress.clone()));
    let jar = Arc::new(local_owner());
    let proxy = AuthenticatedProxy::start(config, jar.clone()).unwrap();
    let fixture = Fixture {
        live: register_for(proxy.origin()),
        proxy,
        ingress,
        upstream,
        jar,
    };
    fixture.publish(&[("icuProfile", 1, published)]);
    let answer = fixture.get("/api/codevalanche/models");
    assert!(!answer.refused_natively());
    assert_eq!(answer.status, 200);
    assert_eq!(
        answer.body,
        keyless["node"]["body"].as_str().unwrap().as_bytes()
    );
    assert_eq!(answer.header("content-type"), Some("application/json"));
    assert_eq!(answer.header("x-request-id"), Some("fixed-131"));
    assert_eq!(answer.header("vary"), Some(VARY));
    assert_eq!(
        answer.header("content-security-policy"),
        Some(api_policy().as_str())
    );
    assert!(fixture.upstream.requests().is_empty());
    assert_eq!(fixture.answers(), BTreeMap::from([("models", 1)]));
    assert!(fixture.relays().is_empty());
}
