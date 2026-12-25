use codevalanche_preview_node::{NodeDiscoveryInput, PreviewFramework};
use codevalanche_workspace_web_core::{HumanNodeProvider, NodePurpose, NodeRuntimeProvider};
use std::{collections::BTreeMap, path::PathBuf, sync::atomic::AtomicBool};
fn input() -> NodeDiscoveryInput {
    NodeDiscoveryInput {
        framework: PreviewFramework::Vite,
        path: None,
        candidate_paths: vec![],
        env: BTreeMap::new(),
        locale: "ro".into(),
        probe_timeout_ms: 1000,
    }
}
#[test]
fn absent_human_node_is_a_translated_missing_result_without_ambient_fallback() {
    let provider = HumanNodeProvider { input: input() };
    let error = provider
        .resolve(NodePurpose::PreviewVite, &AtomicBool::new(false))
        .unwrap_err();
    assert_eq!(error.code, "node_runtime_missing");
    assert!(error.message.contains("Instalează Node.js"));
}
#[test]
fn cancellation_never_probes() {
    let provider = HumanNodeProvider { input: input() };
    assert_eq!(
        provider
            .resolve(NodePurpose::PreviewNext, &AtomicBool::new(true))
            .unwrap_err()
            .code,
        "process_cancelled"
    );
}
#[test]
fn actual_supplied_node_is_selected_for_preview_and_site_build() {
    let executable = PathBuf::from(
        std::env::var_os("FN6_NODE_EXECUTABLE")
            .expect("FN6_NODE_EXECUTABLE must name the isolated real Node fixture"),
    );
    assert!(executable.is_absolute() && executable.is_file());
    let mut request = input();
    request.candidate_paths = vec![executable.to_string_lossy().into_owned()];
    for key in ["SystemRoot", "WINDIR"] {
        if let Ok(value) = std::env::var(key) {
            request.env.insert(key.into(), value);
        }
    }
    request
        .env
        .insert("NODE_OPTIONS".into(), "--require bad-hook".into());
    let provider = HumanNodeProvider { input: request };
    for purpose in [
        NodePurpose::PreviewVite,
        NodePurpose::PreviewNext,
        NodePurpose::SiteBuild,
    ] {
        let result = provider.resolve(purpose, &AtomicBool::new(false)).unwrap();
        assert_eq!(result.version, "24.24.0");
        assert!(!result.managed);
        assert!(!result
            .env
            .keys()
            .any(|key| key.eq_ignore_ascii_case("NODE_OPTIONS")));
    }
}
