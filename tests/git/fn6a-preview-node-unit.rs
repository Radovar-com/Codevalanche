use super::*;
use std::sync::atomic::Ordering;

fn input() -> NodeDiscoveryInput {
    NodeDiscoveryInput {
        framework: PreviewFramework::Vite,
        path: None,
        candidate_paths: vec![],
        env: BTreeMap::new(),
        locale: "en".into(),
        probe_timeout_ms: 2_000,
    }
}
#[derive(Default)]
struct FixtureRuntime {
    files: BTreeMap<String, Result<String, ProbeFailure>>,
    calls: Vec<(String, BTreeMap<String, String>, Duration)>,
}
impl Runtime for FixtureRuntime {
    fn executable(&self, path: &str) -> bool {
        self.files.contains_key(path)
    }
    fn probe(
        &mut self,
        path: &str,
        env: &BTreeMap<String, String>,
        timeout: Duration,
        _cancelled: &AtomicBool,
    ) -> Result<String, ProbeFailure> {
        self.calls.push((path.into(), env.clone(), timeout));
        self.files.get(path).unwrap().clone()
    }
}
fn run(input: &NodeDiscoveryInput, runtime: &mut FixtureRuntime) -> NodeDiscoveryResult {
    discover_with_runtime(Platform::Linux, input, runtime, &AtomicBool::new(false))
}

// Removing the explicit candidate boundary must not find the app's own runtime.
#[test]
fn empty_input_reports_missing_human_node() {
    let mut runtime = FixtureRuntime::default();
    let result = run(&input(), &mut runtime);
    assert_eq!(result.status, NodeStatus::Missing);
    assert!(result.executable_path.is_none());
    assert!(runtime.calls.is_empty());
    assert_eq!(result.message_key, "studio.preview.node.missing");
    assert!(result.message.contains("Install Node.js"));
}

// Accepting an empty or relative PATH segment permits project-folder execution.
#[test]
fn windows_path_ignores_current_directory_and_preserves_spaces() {
    let mut request = input();
    request.path = Some(r#";.;bin;C:relative;\rooted;"C:\Program Files\nodejs";\\server\tools;C:\Program Files\nodejs"#.into());
    request.candidate_paths = vec![
        "node.exe".into(),
        r"C:\Explicit Tools\node.exe".into(),
        r"C:\tools\node.cmd".into(),
    ];
    assert_eq!(
        candidates(Platform::Windows, &request),
        vec![
            (
                r"C:\Explicit Tools\node.exe".into(),
                NodeSource::CandidatePath
            ),
            (r"C:\Program Files\nodejs\node.exe".into(), NodeSource::Path),
            (r"\\server\tools\node.exe".into(), NodeSource::Path),
        ]
    );
}
#[test]
fn unix_path_ignores_relative_entries_without_expanding_profiles() {
    let mut request = input();
    request.path = Some(":.:bin:~/bin:/opt/Node Tools/bin:/usr/local/bin".into());
    request.candidate_paths = vec!["./node".into(), "/home/test/.nvm/node".into()];
    let expected = vec![
        ("/home/test/.nvm/node".into(), NodeSource::CandidatePath),
        ("/opt/Node Tools/bin/node".into(), NodeSource::Path),
        ("/usr/local/bin/node".into(), NodeSource::Path),
    ];
    assert_eq!(candidates(Platform::Linux, &request), expected);
    assert_eq!(candidates(Platform::Macos, &request), expected);
}

// Wrong compatibility cutoffs admit versions rejected by the actual frameworks.
#[test]
fn framework_version_boundaries_match_published_requirements() {
    for (value, vite, next) in [
        ("v18.20.8\n", false, false),
        ("v20.8.9", false, false),
        ("v20.9.0", false, true),
        ("v20.18.99", false, true),
        ("v20.19.0", true, true),
        ("v21.7.3", false, true),
        ("v22.11.9", false, true),
        ("v22.12.0", true, true),
        ("v24.18.1\r\n", true, true),
    ] {
        let version = NodeVersion::parse(value).unwrap_or_else(|| panic!("{value}"));
        assert_eq!(version.supports(PreviewFramework::Vite), vite, "{value}");
        assert_eq!(version.supports(PreviewFramework::Next), next, "{value}");
    }
}
#[test]
fn malformed_or_prerelease_versions_cannot_be_qualified() {
    for value in [
        "",
        "24.18.1",
        "node v24.18.1",
        "v24.18.1-rc.1",
        "v24.18.1\nextra",
        "v24.18",
        "v9999999999999.1.1",
        "v24.018.1",
    ] {
        assert!(NodeVersion::parse(value).is_none(), "{value}");
    }
}

// Returning the first incompatible executable hides a later working human Node.
#[test]
fn finds_compatible_node_after_an_incompatible_candidate() {
    let mut request = input();
    request.candidate_paths = vec!["/old/node".into()];
    request.path = Some("/new".into());
    let mut runtime = FixtureRuntime::default();
    runtime
        .files
        .insert("/old/node".into(), Ok("v18.20.8".into()));
    runtime
        .files
        .insert("/new/node".into(), Ok("v24.18.1".into()));
    let result = run(&request, &mut runtime);
    assert_eq!(result.status, NodeStatus::Ready);
    assert_eq!(result.executable_path.as_deref(), Some("/new/node"));
    assert_eq!(result.version.as_deref(), Some("24.18.1"));
    assert_eq!(result.source, Some(NodeSource::Path));
    assert_eq!(result.attempts.len(), 2);
}

// Probe launch must not inherit Node hooks that execute code before --version.
#[test]
fn probes_receive_only_explicit_env_without_node_injection_hooks() {
    let mut request = input();
    request.path = Some("/tools".into());
    request
        .env
        .insert("SYSTEMROOT".into(), "C:\\Windows".into());
    request
        .env
        .insert("NODE_OPTIONS".into(), "--require secret-profile".into());
    request.env.insert("node_path".into(), "/untrusted".into());
    request.probe_timeout_ms = u64::MAX;
    let mut runtime = FixtureRuntime::default();
    runtime
        .files
        .insert("/tools/node".into(), Ok("v24.18.1".into()));
    assert_eq!(run(&request, &mut runtime).status, NodeStatus::Ready);
    assert_eq!(runtime.calls.len(), 1);
    assert_eq!(
        runtime.calls[0].1,
        BTreeMap::from([("SYSTEMROOT".into(), "C:\\Windows".into())])
    );
    assert!(runtime.calls[0].2 <= Duration::from_millis(2_000));
}

// Conflating absence, unsupported versions and a hung binary misleads the user.
#[test]
fn incompatible_and_unreadable_results_keep_diagnostic_evidence() {
    let mut request = input();
    request.path = Some("/tools".into());
    let mut runtime = FixtureRuntime::default();
    runtime
        .files
        .insert("/tools/node".into(), Ok("v20.18.1".into()));
    let result = run(&request, &mut runtime);
    assert_eq!(result.status, NodeStatus::Incompatible);
    assert_eq!(result.version.as_deref(), Some("20.18.1"));
    assert!(result.message.contains("20.18.1"));
    assert!(result.message.contains("20.19.0"));
    runtime
        .files
        .insert("/tools/node".into(), Err(ProbeFailure::TimedOut));
    let result = run(&request, &mut runtime);
    assert_eq!(result.status, NodeStatus::Unreadable);
    assert_eq!(result.attempts[0].failure, Some(ProbeFailure::TimedOut));
}

// Missing locale coverage must fall back explicitly, matching the existing UI.
#[test]
fn diagnostics_translate_romanian_and_mark_english_fallback() {
    let mut request = input();
    request.locale = "ro".into();
    let result = run(&request, &mut FixtureRuntime::default());
    assert!(result.message.contains("Instalează Node.js"));
    assert_eq!(result.resolved_locale, "ro");
    assert!(!result.uses_fallback);
    request.locale = "fr".into();
    let fallback = run(&request, &mut FixtureRuntime::default());
    assert!(fallback.message.contains("Install Node.js"));
    assert_eq!(fallback.resolved_locale, "en");
    assert!(fallback.uses_fallback);
}

#[test]
fn cancellation_does_not_start_a_child() {
    let mut request = input();
    request.path = Some("/tools".into());
    let mut runtime = FixtureRuntime::default();
    runtime
        .files
        .insert("/tools/node".into(), Ok("v24.18.1".into()));
    let cancelled = AtomicBool::new(false);
    cancelled.store(true, Ordering::Release);
    let result = discover_with_runtime(Platform::Linux, &request, &mut runtime, &cancelled);
    assert_eq!(result.status, NodeStatus::Cancelled);
    assert!(runtime.calls.is_empty());
}
