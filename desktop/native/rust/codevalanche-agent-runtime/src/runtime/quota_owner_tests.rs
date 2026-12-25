use super::*;
use std::collections::BTreeMap;

fn ctx(root: &Path, now: &str) -> AgentContext {
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.join("storage"),
            profile_dir: root.join("profile"),
            home_dir: root.into(),
            tenant_id: "local-dev".into(),
            owner_id: "owner".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: "req".into(),
        now: now.into(),
    }
}
fn scope(workspace: &Path) -> RunScope {
    RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "owner".into(),
        workspace_id: "ws_1".into(),
        workspace_root: workspace.into(),
        conversation_id: "conv".into(),
    }
}
const ID: &str = "csq_0123456789abcdef0123456789abcdef01234567";

#[derive(Default)]
struct Facts {
    runtime: BTreeMap<String, Value>,
    claude: Option<(bool, Option<&'static str>, &'static str)>,
    epoch: Option<&'static str>,
}
impl ReadinessFacts for Facts {
    fn runtime(&self, provider: &str) -> Option<Value> {
        self.runtime.get(provider).cloned()
    }
    fn claude(&self) -> Option<ClaudeSignIn> {
        self.claude.map(|(signed_in, fingerprint, state)| ClaudeSignIn {
            signed_in,
            credential_fingerprint: fingerprint.map(Into::into),
            verification_state: state.into(),
        })
    }
    fn authority_epoch(&self) -> Option<String> {
        self.epoch.map(Into::into)
    }
}
fn owner(user_data: Option<PathBuf>, facts: Facts) -> NativeQuotaOwner {
    NativeQuotaOwner {
        user_data,
        facts: Arc::new(facts),
    }
}

#[test]
fn the_authority_root_is_the_incumbents_digest_of_the_project_path() {
    // node: sha256("codevalanche-workspace-subscription-quota-authority-root/v1\0/srv/projects/app")
    let root = authority_root(Path::new("/data"), Path::new("/srv/projects/app/"));
    assert_eq!(
        root,
        Path::new("/data/subscription-quota-authority")
            .join("c6a0ad17b2e52ce04b8d628b56230392d21fccc889411a42bf94e94fb96967f9")
    );
    // A verbatim Windows path names the same folder as its plain spelling.
    assert_eq!(node_path(Path::new(r"\\?\C:\Work\App")), r"C:\Work\App");
    assert_eq!(node_path(Path::new(r"\\?\UNC\server\share\app")), r"\\server\share\app");
}

#[test]
fn a_checkpoint_keeps_its_pre_181_authority_only_when_it_already_lives_there() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("app");
    let metadata = workspace.join(".creator");
    let data = temp.path().join("data");
    let current = authority_root(&data, &workspace);
    let legacy = PathBuf::from(format!("{}{LEGACY_AUTHORITY_ROOT_SUFFIX}", workspace.display()));
    std::fs::create_dir_all(&legacy).unwrap();
    std::fs::write(legacy.join(format!("{ID}.jsonl")), "{}\n").unwrap();
    // Legacy journal but no checkpoint state: a new checkpoint is never anchored there.
    assert_eq!(
        checkpoint_authority_root(Some(&data), &workspace, &metadata, ID),
        Some(current.clone())
    );
    let state = metadata.join("subscription-quota/checkpoints").join(ID);
    std::fs::create_dir_all(&state).unwrap();
    std::fs::write(state.join("journal.jsonl"), "").unwrap();
    assert_eq!(
        checkpoint_authority_root(Some(&data), &workspace, &metadata, ID),
        Some(legacy.clone())
    );
    // Even without the app root, an existing legacy checkpoint is found.
    assert_eq!(checkpoint_authority_root(None, &workspace, &metadata, ID), Some(legacy));
    // Once the journal is at the app's root, that root wins.
    std::fs::create_dir_all(&current).unwrap();
    std::fs::write(current.join(format!("{ID}.jsonl")), "{}\n").unwrap();
    assert_eq!(
        checkpoint_authority_root(Some(&data), &workspace, &metadata, ID),
        Some(current)
    );
}

#[test]
fn roots_name_the_project_metadata_and_refuse_without_the_app_state_root() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("app");
    std::fs::create_dir_all(&workspace).unwrap();
    let data = temp.path().join("data");
    let now = "2026-10-29T12:00:00.000Z";
    let roots = owner(Some(data.clone()), Facts::default())
        .roots(&ctx(temp.path(), now), &scope(&workspace), ID)
        .unwrap();
    assert_eq!(roots.metadata_root, workspace.join(".creator"));
    assert_eq!(roots.authority_root, authority_root(&data, &workspace));
    // Nothing was created by naming them.
    assert!(!roots.metadata_root.exists() && !roots.authority_root.exists());
    let refused = owner(None, Facts::default())
        .roots(&ctx(temp.path(), now), &scope(&workspace), ID)
        .err()
        .unwrap();
    assert_eq!(refused.code, "workspace_subscription_quota_authority_root_unavailable");
}

fn checkpoint(provider: &str, route: &str, reset: Value) -> Value {
    json!({"provider":provider,"modelId":"m-1","authRoute":route,"attempts":[{"resetAt":"2026-10-29T08:00:00.000Z"},
        {"observedAt":"2026-10-29T10:00:00.000Z","resetAt":reset}]})
}
fn ready_claude() -> Facts {
    Facts {
        runtime: BTreeMap::from([("anthropic-cli".into(), json!({"status":"ready","authMode":"subscription"}))]),
        claude: Some((true, Some("fp-1"), "verified")),
        epoch: None,
    }
}

#[test]
fn quota_readiness_rejects_an_unavailable_bound_profile() {
    let temp = tempfile::tempdir().unwrap();
    let now = "2026-10-29T12:00:00.000Z";
    let context = ctx(temp.path(), now);
    let scope = scope(temp.path());
    let owner = owner(None, ready_claude());
    let mut pause = checkpoint("anthropic-cli", "claude_subscription", json!(now));
    assert_eq!(owner.readiness(&context, &scope, &pause).unwrap()["status"], "ready");
    for proof in [json!("unavailable-profile"), Value::Null] {
        let stored = json!({
            "logicalRequest":{"runId":"run-a"},
            "providerRequest":{"quotaAccountProof":proof}
        });
        super::super::quota_flow::scope_readiness(&mut pause, &stored);
        assert_eq!(
            owner.readiness(&context, &scope, &pause).unwrap_err().code,
            "workspace_subscription_quota_readiness_subscription_unavailable"
        );
    }
}

#[test]
fn readiness_waits_for_the_reset_and_the_policy_route() {
    let temp = tempfile::tempdir().unwrap();
    let now = "2026-10-29T12:00:00.000Z";
    let readiness = |facts, value: &Value| {
        owner(None, facts)
            .readiness(&ctx(temp.path(), now), &scope(temp.path()), value)
            .map_err(|e| e.code)
    };
    assert_eq!(
        readiness(ready_claude(), &checkpoint("anthropic-cli", "claude_subscription", Value::Null)).unwrap_err(),
        "workspace_subscription_quota_readiness_reset_unknown"
    );
    for rejected in [Value::Null, json!("2026-10-29T15:00:00+03:00"), json!("2026-10-29T12:00:00.001Z")] {
        let mut pause = checkpoint("anthropic-cli", "claude_subscription", json!(now));
        pause["attempts"][1]["observedAt"] = rejected;
        assert_eq!(
            readiness(ready_claude(), &pause).unwrap_err(),
            "workspace_subscription_quota_readiness_reset_unknown"
        );
    }
    assert_eq!(
        readiness(ready_claude(), &checkpoint("anthropic-cli", "claude_subscription", json!("2026-10-29T12:00:00.001Z"))).unwrap_err(),
        "workspace_subscription_quota_readiness_reset_not_reached"
    );
    assert_eq!(
        readiness(ready_claude(), &checkpoint("anthropic-cli", "codex_chatgpt_subscription", json!(now))).unwrap_err(),
        "workspace_subscription_quota_readiness_auth_route_mismatch"
    );
    assert_eq!(
        readiness(ready_claude(), &checkpoint("openai", "x", json!(now))).unwrap_err(),
        "codevalanche_subscription_quota_policy_missing"
    );
    // Signed out, unverified fingerprint or a runtime that is not ready.
    for facts in [
        Facts { claude: Some((false, Some("fp-1"), "unverified")), ..ready_claude() },
        Facts { claude: Some((true, None, "verified")), ..ready_claude() },
        Facts { runtime: BTreeMap::from([("anthropic-cli".into(), json!({"status":"not_signed_in"}))]), ..ready_claude() },
        Facts { claude: None, ..ready_claude() },
    ] {
        assert_eq!(
            readiness(facts, &checkpoint("anthropic-cli", "claude_subscription", json!(now))).unwrap_err(),
            "workspace_subscription_quota_readiness_subscription_unavailable"
        );
    }
}

#[test]
fn claude_readiness_is_the_incumbents_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let now = "2026-10-29T12:00:00.000Z";
    let receipt = owner(None, ready_claude())
        .readiness(
            &ctx(temp.path(), now),
            &scope(temp.path()),
            &checkpoint("anthropic-cli", "claude_subscription", json!("2026-10-29T11:00:00.000Z")),
        )
        .unwrap();
    // Hashes computed with the incumbent's hashJson (sorted-key canonical JSON).
    assert_eq!(
        serde_json::to_string(&receipt).unwrap(),
        serde_json::to_string(&json!({
            "format":"codevalanche-workspace-subscription-quota-readiness/v1",
            "provider":"anthropic-cli","modelId":"m-1","authRoute":"claude_subscription",
            "subscriptionIdentitySha256":"52b9cfa6000ff5b412674dc08413640cc8ed67ce433a90c5747c2d6f68406c99",
            "status":"ready","observedAt":now,"resetAt":"2026-10-29T11:00:00.000Z",
            "evidence":{"format":"codevalanche-subscription-quota-readiness-evidence/v1","provider":"anthropic-cli","authRoute":"claude_subscription","observedAt":now,"runtimeStatus":"ready","verificationState":"verified","credentialFingerprint":"fp-1"},
            "evidenceSha256":"3ba2efddc651ba077b48195dd75ca019aaa6729f410a6cdd4a17795dfea7b62f"
        }))
        .unwrap()
    );
}

#[test]
fn quota_readiness_uses_the_bound_claude_profile() {
    struct OnlyNamed;
    impl ReadinessFacts for OnlyNamed {
        fn runtime(&self, _: &str) -> Option<Value> { None }
        fn claude(&self) -> Option<ClaudeSignIn> { None }
        fn authority_epoch(&self) -> Option<String> { None }
        fn bound_claude(&self, run: &str, proof: &str) -> Option<ClaudeSignIn> {
            (run == "run-a" && proof == "named-proof").then(|| ClaudeSignIn {
                signed_in: true,
                credential_fingerprint: Some("selected-fingerprint".into()),
                verification_state: "verified".into(),
            })
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let now = "2026-10-29T12:00:00.000Z";
    let context = ctx(temp.path(), now);
    let scope = scope(temp.path());
    let owner = NativeQuotaOwner { user_data: None, facts: Arc::new(OnlyNamed) };
    let mut pause = checkpoint("anthropic-cli", "claude_subscription", json!(now));
    assert!(owner.readiness(&context, &scope, &pause).is_err());
    let mut stored = json!({
        "logicalRequest":{"runId":"run-a"},
        "providerRequest":{"quotaAccountProof":"named-proof"}
    });
    super::super::quota_flow::scope_readiness(&mut pause, &stored);
    let receipt = owner.readiness(&context, &scope, &pause).unwrap();
    assert_eq!(receipt["status"], "ready");
    assert_eq!(receipt["evidence"]["credentialFingerprint"], "selected-fingerprint");
    assert!(!receipt.to_string().contains("named-proof"));
    stored["logicalRequest"]["runId"] = json!("run-b");
    super::super::quota_flow::scope_readiness(&mut pause, &stored);
    assert!(owner.readiness(&context, &scope, &pause).is_err());
}

#[test]
fn quota_readiness_resolves_only_the_original_claude_source() {
    use codevalanche_ai_connections as fn2;
    use fn2::native_custody::private_acl::secure_private_path;
    use std::fs;
    struct Offline;
    impl fn2::HttpTransport for Offline {
        fn execute(&self, _: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> {
            panic!("no provider request during source selection")
        }
    }
    impl fn2::SecretCustody for Offline {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { unreachable!() }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { unreachable!() }
    }

    let temp = tempfile::tempdir().unwrap();
    let base = PathBuf::from(node_path(&fs::canonicalize(temp.path()).unwrap()));
    let app = base.join("data");
    let profiles = app.join("claude-account-profiles");
    let profile = "acct_0000000a";
    let home = profiles.join(profile);
    for folder in [&app, &profiles, &home] {
        fs::create_dir(folder).unwrap();
        secure_private_path(folder, true).unwrap();
    }
    let email = "selected@example.test";
    let id = "cvconn_00000001-0000-4000-8000-000000000001";
    let write = |name: &str, record: Value| {
        let path = home.join(name);
        fs::write(&path, format!("{record}\n")).unwrap();
        secure_private_path(&path, false).unwrap();
    };
    write("codevalanche-connection.json", json!({
        "schemaVersion":1, "harnessId":"claude-code", "profileId":profile, "configuredConnectionId":id
    }));
    write(".claude.json", json!({"oauthAccount":{"emailAddress":email}}));
    write(".credentials.json", json!({"synthetic":true}));
    let env = BTreeMap::from([
        ("HOME".into(), base.display().to_string()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), app.display().to_string()),
    ]);
    let context = fn2::Context::new(app, env, 0, Arc::new(Offline), Arc::new(Offline)).unwrap();
    let physical = fn2::accounts::profiles::connection_id("anthropic-cli", email);
    let proof = |mode: &str| super::super::quota_flow::binding_proof("run-a", "anthropic-cli", id, mode, &physical);
    for mode in [profile, "automatic"] {
        let (target, selected) = claude_source(&context, "run-a", &proof(mode)).unwrap();
        assert_eq!(selected.home, home);
        assert_eq!(target.connection_id(), id);
    }
    assert!(claude_source(&context, "run-b", &proof(profile)).is_none());
    assert!(claude_source(&context, "run-a", &proof("primary")).is_none());
    write(".claude.json", json!({"oauthAccount":{"emailAddress":"different@example.test"}}));
    assert!(claude_source(&context, "run-a", &proof(profile)).is_none());
}

#[test]
fn codex_readiness_needs_the_chatgpt_subscription_never_an_api_key() {
    let temp = tempfile::tempdir().unwrap();
    let now = "2026-10-29T12:00:00.000Z";
    let codex = |runtime: Value| Facts {
        runtime: BTreeMap::from([("codex".into(), runtime)]),
        ..Facts::default()
    };
    let caps = json!({"textChat":true,"externalAgent":true});
    let receipt = owner(None, codex(json!({"status":"ready","authMode":"chatgpt","message":"Signed in with ChatGPT","capabilities":caps,
        "rateLimitWindows":[{"windowName":"primary","usedPercent":5,"observedAt":1793275200000_u64}]})))
        .readiness(&ctx(temp.path(), now), &scope(temp.path()), &checkpoint("codex", "codex_chatgpt_subscription", json!(now)))
        .unwrap();
    assert_eq!(
        receipt["subscriptionIdentitySha256"],
        "02f4d55d5f9ec299e65fdb3635bae032e25443d37e8871a81bfe38f2628bc238"
    );
    assert_eq!(
        receipt["evidenceSha256"],
        "ce4ea5911bf65e0abb3ca49557d6cbe493545b17b34d22b6ef503bf5842a032c"
    );
    assert_eq!(
        receipt["evidence"].as_object().unwrap().keys().collect::<Vec<_>>(),
        ["format", "provider", "authRoute", "authMode", "authorityEpoch", "runtimeIdentity", "observedAt", "runtimeStatus", "capabilities"]
    );
    for runtime in [
        json!({"status":"ready","authMode":"api_key","message":"x"}),
        json!({"status":"ready","authMode":"subscription","message":"x"}),
        json!({"status":"not_signed_in","authMode":"chatgpt","message":"x"}),
    ] {
        assert_eq!(
            owner(None, codex(runtime))
                .readiness(&ctx(temp.path(), now), &scope(temp.path()), &checkpoint("codex", "codex_chatgpt_subscription", json!(now)))
                .unwrap_err()
                .code,
            "workspace_subscription_quota_readiness_subscription_unavailable"
        );
    }
    // The authority epoch comes from the desktop, trimmed, with the incumbent's default.
    let with_epoch = Facts {
        epoch: Some("  epoch-7 "),
        ..codex(json!({"status":"ready","authMode":"chatgpt","message":"m"}))
    };
    let receipt = owner(None, with_epoch)
        .readiness(&ctx(temp.path(), now), &scope(temp.path()), &checkpoint("codex", "codex_chatgpt_subscription", json!(now)))
        .unwrap();
    assert_eq!(receipt["evidence"]["authorityEpoch"], "epoch-7");
}

fn tree(root: &Path) {
    for dir in ["a/b", "node_modules", "dist", "src/dist", ".git", ".creator", ".creator-worktrees"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    for (path, text) in [
        ("z.txt", "hi\n"),
        ("Ab.txt", "upper\n"),
        ("_x", "u"),
        ("a/B.md", "x\n"),
        ("a/b/c", "y\n"),
        ("node_modules/x", "n"),
        ("dist/out.js", "d"),
        ("src/dist/kept.js", "kept"),
        (".git/HEAD", "g"),
        (".creator/state", "s"),
        (".creator-worktrees/w", "w"),
    ] {
        std::fs::write(root.join(path), text).unwrap();
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink("z.txt", root.join("link")).unwrap();
}
fn mark(root: &Path) -> EffectWatermark {
    EffectWatermark {
        workspace_root: root.into(),
        turn_started_at_ms: now_ms(),
    }
}
fn small(entries: usize, depth: usize, children: usize) -> WalkLimits {
    WalkLimits {
        max_entries: entries,
        max_depth: depth,
        max_directory_children: children,
    }
}

#[test]
fn an_untouched_project_is_proven_unchanged_and_a_write_is_seen() {
    let temp = tempfile::tempdir().unwrap();
    tree(temp.path());
    let watermark = mark(temp.path());
    let (before, after) = assess(&watermark, ASSESSMENT_LIMITS);
    assert_eq!(before, after);
    assert_eq!(before["status"], "available");
    // a/B.md, a/b/c, src/dist/kept.js, z.txt, Ab.txt, _x: generated and internal folders excluded.
    assert_eq!(before["fileCount"], 6);
    std::thread::sleep(std::time::Duration::from_millis(150));
    std::fs::write(temp.path().join("a/b/c"), "written by the turn\n").unwrap();
    let changed = assess(&watermark, ASSESSMENT_LIMITS);
    assert_eq!(changed.0, json!({"status":"unavailable","reason":"workspace_changed_since_turn_start"}));
    assert_eq!(changed.0, changed.1);
}

#[test]
fn a_delete_moves_its_folder_and_is_seen() {
    let temp = tempfile::tempdir().unwrap();
    tree(temp.path());
    let watermark = mark(temp.path());
    std::thread::sleep(std::time::Duration::from_millis(150));
    std::fs::remove_file(temp.path().join("a/B.md")).unwrap();
    assert_eq!(assess(&watermark, ASSESSMENT_LIMITS).0["reason"], CHANGED_SINCE_TURN_START);
}

#[test]
fn a_walk_that_hits_a_limit_proves_nothing() {
    let temp = tempfile::tempdir().unwrap();
    tree(temp.path());
    let watermark = mark(temp.path());
    for limits in [small(2, 64, 100), small(100, 1, 100), small(100, 64, 2)] {
        let (before, after) = assess(&watermark, limits);
        assert_eq!(before, json!({"status":"unavailable","reason":"workspace_effect_walk_truncated"}));
        assert_eq!(after["status"], "available");
    }
}

#[test]
fn a_missing_project_is_unavailable_not_unchanged() {
    let temp = tempfile::tempdir().unwrap();
    let (before, after) = assess(&mark(&temp.path().join("gone")), ASSESSMENT_LIMITS);
    assert_eq!(before["status"], "unavailable");
    assert_eq!(before, after);
}


#[test]
fn codex_reading_after_the_reset_that_is_still_exhausted_keeps_waiting() {
    let temp = tempfile::tempdir().unwrap();
    let now = "2026-10-29T12:00:00.000Z";
    let reset = "2026-10-29T11:00:00.000Z";
    // Without a fresh reading the reset time decides: nothing guarantees an
    // idle account's windows are re-probed, and a premature resume only
    // re-pauses with a second attempt.
    for (case, windows) in [
        ("no window reading", Value::Null),
        ("reading predates reset", json!([{"windowName":"primary","usedPercent":100,"observedAt":1793271540000_u64}])),
        ("extension elapsed", json!([{"usedPercent":100,"observedAt":1793271540000_u64,"resetsAt":1793275200}])),
        ("fresh and cleared", json!([{"windowName":"primary","usedPercent":5,"observedAt":1793275200000_u64}])),
    ] {
        let facts = Facts {
            runtime: BTreeMap::from([("codex".into(), json!({
                "status":"ready","authMode":"chatgpt","message":"Signed in with ChatGPT",
                "rateLimitWindows":windows
            }))]),
            ..Facts::default()
        };
        let result = owner(None, facts).readiness(
            &ctx(temp.path(), now),
            &scope(temp.path()),
            &checkpoint("codex", "codex_chatgpt_subscription", json!(reset)),
        );
        assert!(result.is_ok(), "{case}: {result:?}");
    }
    for (case, windows) in [
        ("fresh but still exhausted", json!([{"windowName":"primary","usedPercent":100,"observedAt":1793275200000_u64}])),
        ("later reset announced before the old deadline", json!([{"usedPercent":100,"observedAt":1793271540000_u64,"resetsAt":1793278800}])),
        ("future reading cannot prove availability", json!([{"usedPercent":5,"observedAt":1793278800000_u64}])),
    ] {
        let facts = Facts {
            runtime: BTreeMap::from([("codex".into(), json!({
                "status":"ready","authMode":"chatgpt","message":"Signed in with ChatGPT",
                "rateLimitWindows":windows
            }))]),
            ..Facts::default()
        };
        let result = owner(None, facts).readiness(
            &ctx(temp.path(), now),
            &scope(temp.path()),
            &checkpoint("codex", "codex_chatgpt_subscription", json!(reset)),
        );
        assert!(result.is_err(), "{case}: {result:?}");
    }
}
