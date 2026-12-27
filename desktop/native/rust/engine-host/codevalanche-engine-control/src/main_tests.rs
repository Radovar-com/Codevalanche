
    use super::*;

    /// The names on the wire. Prediction (another crate) reads `readyOnlyPrediction` by name.
    #[test]
    fn runtime_replies_keep_the_names_their_readers_use() {
        let runtime = json!({"status":"ready"});
        assert_eq!(json!(RuntimeStarted { ok: true, replan_deferred: true, runtime: runtime.clone() }),
            json!({"ok":true,"replanDeferred":true,"runtime":runtime}));
        let engine = EngineObservation { alive: true, pid: 7, port: 8 };
        assert_eq!(json!(RuntimeReport { ok: true, ready_only_prediction: true, engine, runtime: runtime.clone() }),
            json!({"ok":true,"readyOnlyPrediction":true,"engine":{"alive":true,"pid":7,"port":8},"runtime":runtime}));
    }

    /// Each real settings-reader probe gets an explicit process environment.
    /// Other parallel tests may change their own process's settings locator.
    pub(crate) fn settings_probe(test_name:&str,file:&Path,mode:&str)->std::process::Output {
        let output=std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact",test_name,"--nocapture"])
            .env("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH",file)
            .env("CODEVALANCHE_L1_SETTINGS_FIXTURE_PROBE",mode)
            .output().unwrap();
        let stdout=String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("running 1 test")&&stdout.contains(test_name),"the exact child probe must execute, not a zero-test filter: {stdout}");
        output
    }

    #[test]
    fn l1_round_release_rpc_is_idempotent_and_keeps_the_existing_auth_gate() {
        let root = std::env::temp_dir().join(format!("l1-round-rpc-{}",std::process::id()));
        let server = Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());
        let port = server.server_addr().to_ip().unwrap().port();
        let state = Arc::new(AppState {
            config:Config {port,engine_root:root.join("engine"),model_store_root:root.join("models")},
            token:"synthetic-round-rpc-token".into(), identity:ProcessIdentity::capture(now_ms().unwrap(),1).unwrap(),
            catalog:catalog_fixture(),transfers:Mutex::new(HashMap::new()),runtime:RuntimeSupervisor::new(),
            round_claims:Mutex::new(round_rpc::Registry::default()),
            shutdown:AtomicBool::new(false),server:Arc::clone(&server),
        });
        let handler_state = Arc::clone(&state);
        let handler = std::thread::spawn(move || for _ in 0..3 {
            handle_request(handler_state.server.recv().unwrap(),&handler_state);
        });
        let body = json!({"acquisitionId":"a".repeat(32)});
        let mut statuses = Vec::new();
        for token in [&state.token,&state.token,&"wrong-token".to_string()] {
            let reply=ureq::post(&format!("http://127.0.0.1:{port}/api/runtime/round/release"))
                .set(TOKEN_HEADER,token).set("content-type","application/json").send_string(&body.to_string());
            statuses.push(match reply {Ok(reply)=>reply.status(),Err(ureq::Error::Status(code,_))=>code,Err(error)=>panic!("{error}")});
        }
        handler.join().unwrap();
        assert_eq!(statuses,vec![200,200,401],"release can arrive before acquire; auth remains mandatory");
        assert!(!root.exists(),"release of an unknown claim writes no profile/model files");
    }

    #[test]
    fn l1_round_rpc_refuses_foreign_origins_hosts_and_invalid_model_binding_inputs() {
        let root=std::env::temp_dir().join(format!("l1-round-negative-{}",std::process::id()));
        let server=Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());
        let port=server.server_addr().to_ip().unwrap().port();
        let state=Arc::new(AppState {
            config:Config {port,engine_root:root.join("engine"),model_store_root:root.join("models")},
            token:"synthetic-round-rpc-token".into(),identity:ProcessIdentity::capture(now_ms().unwrap(),1).unwrap(),
            catalog:catalog_fixture(),transfers:Mutex::new(HashMap::new()),runtime:RuntimeSupervisor::new(),
            round_claims:Mutex::new(round_rpc::Registry::default()),shutdown:AtomicBool::new(false),server:Arc::clone(&server),
        });
        let handler_state=Arc::clone(&state);
        let handler=std::thread::spawn(move || for _ in 0..6 {handle_request(handler_state.server.recv().unwrap(),&handler_state);});
        let id="b".repeat(32);
        let cases=[
            ("acquire",json!({"acquisitionId":"model-name"}),None,None,"round_acquisition_id_invalid",400),
            ("acquire",json!({"acquisitionId":id,"model":"unknown"}),None,None,"codevalanche_managed_model_unknown",404),
            ("acquire",json!({"acquisitionId":id,"model":"fixture:1b","instanceBinding":{}}),None,None,"local_engine_instance_binding_invalid",400),
            ("release",json!({"acquisitionId":id}),Some("https://foreign.example"),None,"engine_forbidden_origin",403),
            ("release",json!({"acquisitionId":id}),None,Some("foreign.example"),"engine_forbidden_host",403),
            ("release",json!({"acquisitionId":id,"leaseToken":null}),None,None,"round_lease_token_invalid",400),
        ];
        let mut observed=Vec::new();
        for (route,body,origin,host,expected_code,expected_status) in cases {
            let mut request=ureq::post(&format!("http://127.0.0.1:{port}/api/runtime/round/{route}")).set(TOKEN_HEADER,&state.token).set("content-type","application/json");
            if let Some(origin)=origin {request=request.set("Origin",origin);}
            if let Some(host)=host {request=request.set("Host",host);}
            let response=match request.send_string(&body.to_string()) {Ok(response)=>response,Err(ureq::Error::Status(_,response))=>response,Err(error)=>panic!("{error}")};
            let status=response.status();let response:Value=serde_json::from_str(&response.into_string().unwrap()).unwrap();
            observed.push((status,response["code"].as_str().map(str::to_string),expected_status,expected_code));
        }
        handler.join().unwrap();
        for (status,code,expected_status,expected_code) in observed {assert_eq!(status,expected_status);assert_eq!(code.as_deref(),Some(expected_code));}
        assert!(!root.exists(),"rejected round RPCs create no profile or model files");
    }

    #[test]
    fn l1_start_rpc_reuses_common_runtime_policy_before_any_model_effects() {
        if std::env::var("CODEVALANCHE_L1_SETTINGS_FIXTURE_PROBE").as_deref()!=Ok("start-policy") {
            let file=std::env::temp_dir().join(format!("l1-start-policy-{}.json",std::process::id()));
            let key=format!("creator-local:fixture:1b@sha256:{}","a".repeat(64));
            fs::write(&file,json!({"format":RUNTIME_SETTINGS_FORMAT,"modelSettings":{key:{"binding":{"modelId":"creator-local:fixture:1b","artifactSha256":"a".repeat(64)},"settings":{"keepInMemory":true}}}}).to_string()).unwrap();
            let output=settings_probe("tests::l1_start_rpc_reuses_common_runtime_policy_before_any_model_effects",&file,"start-policy");
            let _=fs::remove_file(file);
            assert!(output.status.success(),"{}{}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr));
            return;
        }
        let root=std::env::temp_dir().join(format!("l1-start-effects-{}",std::process::id()));
        let server=Arc::new(tiny_http::Server::http(("127.0.0.1",0)).unwrap());let port=server.server_addr().to_ip().unwrap().port();
        let state=Arc::new(AppState {
            config:Config {port,engine_root:root.join("engine"),model_store_root:root.join("models")},token:"synthetic-start-token".into(),
            identity:ProcessIdentity::capture(now_ms().unwrap(),1).unwrap(),catalog:catalog_fixture(),transfers:Mutex::new(HashMap::new()),
            runtime:RuntimeSupervisor::new(),round_claims:Mutex::new(round_rpc::Registry::default()),shutdown:AtomicBool::new(false),server:Arc::clone(&server),
        });
        let handler_state=Arc::clone(&state);
        let handler=std::thread::spawn(move || for _ in 0..2 {handle_request(handler_state.server.recv().unwrap(),&handler_state);});
        let mut refusals=Vec::new();
        for replan in [false,true] {
            let response=ureq::post(&format!("http://127.0.0.1:{port}/api/runtime/start")).set(TOKEN_HEADER,&state.token)
                .set("content-type","application/json").send_string(&json!({"model":"fixture:1b","replan":replan}).to_string());
            let response=match response {Ok(response)=>response,Err(ureq::Error::Status(_,response))=>response,Err(error)=>panic!("{error}")};
            let status=response.status();let value:Value=serde_json::from_str(&response.into_string().unwrap()).unwrap();
            refusals.push((status,value["code"].clone()));
        }
        handler.join().unwrap();
        for (status,code) in refusals {assert_eq!(status,409);assert_eq!(code,"codevalanche_local_model_guardrail_refused");}
        assert_eq!(state.runtime.snapshot(1)["modelLoaded"],false);
        assert!(!root.exists(),"common policy rejects before profile/model materialization or a host process");
    }

    #[test]
    fn l1_saved_default_context_tokens_and_idle_unload_are_read() {
        if std::env::var("CODEVALANCHE_L1_SETTINGS_FIXTURE_PROBE").as_deref()==Ok("legacy-context") {
            assert_eq!(saved_runtime_setting("defaultContextTokens"),Some(131_072),"saved defaultContextTokens is honored");
            assert_eq!(saved_runtime_setting("idleUnloadSeconds"),Some(600),"global idle remains global");
            return;
        }
        let file = std::env::temp_dir().join(format!("l1-settings-{}.json", std::process::id()));
        fs::write(&file, json!({"format": RUNTIME_SETTINGS_FORMAT,
            "settings": {"defaultContextTokens": 131_072, "idleUnloadSeconds": 600},
            "explicitFields": ["defaultContextTokens"]}).to_string()).unwrap();
        let output=settings_probe("tests::l1_saved_default_context_tokens_and_idle_unload_are_read",&file,"legacy-context");
        let _ = fs::remove_file(file);
        assert!(output.status.success(),"{}{}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn iso_formatting_matches_known_instants() {
        assert_eq!(iso8601_utc_ms(0), "1970-01-01T00:00:00.000Z");
        // 2026-08-11T00:00:00.000Z == 1786406400000
        assert_eq!(iso8601_utc_ms(1_786_406_400_000), "2026-08-11T00:00:00.000Z");
        assert_eq!(iso8601_utc_ms(1_786_406_400_123), "2026-08-11T00:00:00.123Z");
    }

    #[test]
    fn store_entry_requires_receipt_and_exact_directory_contents() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-engine-control-test-{}-{}",
            std::process::id(),
            now_ms().unwrap()
        ));
        let model_dir = root.join("qwen2.5-0.5b");
        fs::create_dir_all(&model_dir).unwrap();
        let receipt = json!({
            "tag": "qwen2.5:0.5b",
            "modelId": "creator-local:qwen2.5:0.5b",
            "label": "Qwen2.5 0.5B Instruct",
            "repo": "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
            "file": "qwen2.5-0.5b-instruct-q4_k_m.gguf",
            "quant": "Q4_K_M",
            "sizeBytes": 491_000_000u64,
            "downloadedAt": "2026-08-04T10:00:00.000Z",
            "sha256": "",
        });
        fs::write(model_dir.join("model.json"), receipt.to_string()).unwrap();

        // Receipt alone is not enough: the artifact it names must exist.
        assert!(read_store_entry(&model_dir).is_none());

        fs::write(model_dir.join("qwen2.5-0.5b-instruct-q4_k_m.gguf"), b"gguf").unwrap();
        let entry = read_store_entry(&model_dir).expect("valid two-entry dir lists");
        assert_eq!(entry.get("name").unwrap(), "qwen2.5:0.5b");
        assert_eq!(entry.get("size").unwrap().as_u64().unwrap(), 491_000_000);
        assert_eq!(entry.get("modified_at").unwrap(), "2026-08-04T10:00:00.000Z");

        // A stray file breaks the two-entry rule and the entry stays out.
        fs::write(model_dir.join("extra.bin"), b"x").unwrap();
        assert!(read_store_entry(&model_dir).is_none());

        // A receipt missing a typed field grants nothing.
        fs::remove_file(model_dir.join("extra.bin")).unwrap();
        let mut broken = receipt.as_object().unwrap().clone();
        broken.remove("quant");
        fs::write(model_dir.join("model.json"), Value::Object(broken).to_string()).unwrap();
        assert!(read_store_entry(&model_dir).is_none());

        fs::remove_dir_all(&root).unwrap();
    }

    fn discovery_receipt(tag: &str, sha: &str) -> Value {
        json!({
            "tag": tag,
            "modelId": format!("creator-local:{tag}"),
            "label": "Discovery Model",
            "repo": "lmstudio-community/Some-GGUF",
            "file": "some-q4_k_m.gguf",
            "quant": "Q4_K_M",
            "sizeBytes": 1234u64,
            "downloadedAt": "2026-08-29T10:00:00.000Z",
            "sha256": sha,
            "source": "discovery",
            "sourceUrl": "https://huggingface.co/lmstudio-community/Some-GGUF/resolve/abc/some-q4_k_m.gguf",
        })
    }

    fn write_discovery_dir(root: &Path, id: &str, tag: &str, sha: &str) -> PathBuf {
        let model_dir = root.join(id);
        fs::create_dir_all(&model_dir).unwrap();
        fs::write(model_dir.join("model.json"), discovery_receipt(tag, sha).to_string()).unwrap();
        fs::write(model_dir.join("some-q4_k_m.gguf"), b"gguf").unwrap();
        model_dir
    }

    fn catalog_fixture() -> Vec<CatalogEntry> {
        vec![CatalogEntry {
            id: "codevalanche-local-fixture".to_string(),
            tag: "fixture:1b".to_string(),
            label: "Fixture 1B".to_string(),
            repo: "example/fixture".to_string(),
            file: "fixture.gguf".to_string(),
            quant: "Q4_K_M".to_string(),
            size_bytes: 4,
            sha256: "a".repeat(64),
            download_url: "https://huggingface.co/example/fixture/resolve/main/fixture.gguf"
                .to_string(),
            architecture_runnable: true,
            model_id: "creator-local:fixture:1b".to_string(),
            chat_template: None,
            extra_parts: Vec::new(),
        }]
    }

    fn artifact_body(tag: &str) -> Value {
        json!({
            "model": tag,
            "artifact": {
                "id": "hf-lmstudio-community-some-gguf-q4-k-m",
                "url": "https://huggingface.co/lmstudio-community/Some-GGUF/resolve/abc123/some-q4_k_m.gguf",
                "file": "some-q4_k_m.gguf",
                "quant": "Q4_K_M",
                "sha256": "B".repeat(64),
                "sizeBytes": 1234u64,
                "label": "Some Model Q4_K_M",
                "repo": "lmstudio-community/Some-GGUF",
                "architectureRunnable": true,
                "revision": "abc123",
                "license": "apache-2.0",
                "emitsReasoningChannel": false,
            }
        })
    }

    fn temp_root(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "cec-main-{label}-{}-{}",
            std::process::id(),
            now_ms().unwrap()
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn an_imported_gguf_resolves_to_its_registered_blob_and_disappears_when_truncated() {
        let root = temp_root("import-runtime");
        let source = root.join("source.gguf");
        let mut bytes = b"GGUF".to_vec();
        bytes.extend_from_slice(&3u32.to_le_bytes());
        bytes.extend_from_slice(&0u64.to_le_bytes());
        bytes.extend_from_slice(&0u64.to_le_bytes());
        fs::write(&source, &bytes).unwrap();
        let store = root.join("store");
        let record = registry::registry_import_file(&store, &source, Some("Imported probe"), None)
            .expect("real registry import");
        let entry = resolve_startable_entry_from(&[], &store, &record.tag)
            .expect("an installed import must be startable");
        assert_eq!(entry.model_id, record.model_id);
        assert_eq!(entry.sha256, record.sha256);
        assert_eq!(entry.size_bytes, bytes.len() as u64);
        assert_eq!(runtime_artifact_path(&store, &entry), record.artifact_path(&store));
        assert!(entry.download_url.is_empty(), "imports never invent a download");
        let inventory = store::ModelInventory::capture(&store);
        let path = record.artifact_path(&store);
        // Change the record after listing. Only a fresh operation should see
        // the replacement, but both must notice changes to the bytes.
        let mut replacement = record.clone();
        replacement.tag = "replacement".into();
        replacement.model_id = "creator-local:replacement".into();
        registry::write_record(&store, &replacement).unwrap();
        let entries = inventory.runtime_entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].tag, record.tag);
        assert_eq!(inventory.preview_path(&entries[0]), Some(path.clone()));
        assert_eq!(store::ModelInventory::capture(&store).runtime_entries()[0].tag, "replacement");
        for field in 0..4 {
            let mut mismatch = entry.clone();
            match field {
                0 => mismatch.id.push('x'),
                1 => mismatch.tag.push('x'),
                2 => mismatch.sha256 = "d".repeat(64),
                _ => mismatch.size_bytes += 1,
            }
            assert_ne!(inventory.preview_path(&mismatch), Some(path.clone()));
        }
        registry::write_record(&store, &record).unwrap();
        fs::write(record.artifact_path(&store), b"GGUF").unwrap();
        assert!(inventory.preview_path(&entry).is_none());
        assert!(resolve_startable_entry_from(&[], &store, &record.tag).is_none());
        fs::write(&path, &bytes).unwrap();
        write_discovery_dir(&store, "receipt", &record.tag, &"c".repeat(64));
        let entries = store::ModelInventory::capture(&store).runtime_entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, "receipt", "receipts win over imports");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn listing_keeps_catalog_precedence_and_store_order() {
        let catalog = catalog_fixture();
        let mut store = vec![catalog[0].clone(); 3];
        store[0].tag = "alpha".into();
        store[1].id = "shadow".into();
        store[2].tag = "omega".into();
        let entries = advertised_context::listing(&catalog, &store);
        assert_eq!(entries.iter().map(|e| e.tag.as_str()).collect::<Vec<_>>(),
            ["fixture:1b", "alpha", "omega"]);
        assert_eq!(entries[0].id, catalog[0].id);
    }

    #[test]
    fn a_discovery_receipt_is_startable_and_the_catalog_wins_ties() {
        let root = temp_root("resolve");
        write_discovery_dir(&root, "hf-some-q4", "some-gguf:q4_k_m", &"c".repeat(64));
        let catalog = catalog_fixture();

        let discovered = resolve_startable_entry_from(&catalog, &root, "some-gguf:q4_k_m")
            .expect("discovery receipt resolves");
        assert_eq!(discovered.id, "hf-some-q4");
        assert_eq!(discovered.model_id, "creator-local:some-gguf:q4_k_m");
        assert!(discovered.architecture_runnable);

        let from_catalog = resolve_startable_entry_from(&catalog, &root, "fixture:1b")
            .expect("catalog resolves");
        assert_eq!(from_catalog.id, "codevalanche-local-fixture");

        assert!(resolve_startable_entry_from(&catalog, &root, "missing:1b").is_none());

        // An empty-digest receipt lists in /api/tags but is never startable.
        let broken_dir = root.join("hf-broken");
        fs::create_dir_all(&broken_dir).unwrap();
        fs::write(
            broken_dir.join("model.json"),
            discovery_receipt("broken:q4", "").to_string(),
        )
        .unwrap();
        fs::write(broken_dir.join("some-q4_k_m.gguf"), b"gguf").unwrap();
        assert!(resolve_startable_entry_from(&catalog, &root, "broken:q4").is_none());

        fs::remove_dir_all(&root).unwrap();
    }

    /// CV-025: the declared size is capped at 1 TiB before any transfer; large
    /// local models (hundreds of GB) still pass.
    #[test]
    fn pull_artifact_declared_size_is_capped_at_one_tebibyte() {
        let root = temp_root("artifact-size-cap");
        let catalog = catalog_fixture();
        let tag = "some-gguf:q4_k_m";
        let with_size = |size: u64| {
            let mut body = artifact_body(tag);
            body["artifact"]["sizeBytes"] = json!(size);
            body
        };
        assert_eq!(MAX_ARTIFACT_SIZE_BYTES, 1_099_511_627_776);
        for admitted in [800 * 1024 * 1024 * 1024u64, MAX_ARTIFACT_SIZE_BYTES] {
            let (entry, _) = parse_pull_artifact(&catalog, &root, tag, &with_size(admitted))
                .expect("a large local model is admitted")
                .expect("artifact present");
            assert_eq!(entry.size_bytes, admitted);
        }
        for refused in [MAX_ARTIFACT_SIZE_BYTES + 1, 9_007_199_254_740_991u64] {
            match parse_pull_artifact(&catalog, &root, tag, &with_size(refused)) {
                Err((400, code)) => assert_eq!(code, "artifact_size_invalid"),
                other => panic!("a declared {refused} bytes must be refused, got {other:?}"),
            }
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pull_artifact_validation_admits_the_exact_spec_and_refuses_each_lie() {
        let root = temp_root("artifact");
        let catalog = catalog_fixture();
        let tag = "some-gguf:q4_k_m";

        let (entry, extras) = parse_pull_artifact(&catalog, &root, tag, &artifact_body(tag))
            .expect("valid artifact parses")
            .expect("artifact present");
        assert_eq!(entry.id, "hf-lmstudio-community-some-gguf-q4-k-m");
        assert_eq!(entry.sha256, "b".repeat(64), "digest normalized to lowercase");
        assert_eq!(entry.model_id, format!("creator-local:{tag}"), "model id never trusted");
        assert_eq!(extras.get("source").unwrap(), "discovery");
        assert_eq!(extras.get("sourceRevision").unwrap(), "abc123");
        assert_eq!(extras.get("license").unwrap(), "apache-2.0");

        // No artifact object → not an artifact pull at all.
        assert!(parse_pull_artifact(&catalog, &root, tag, &json!({ "model": tag }))
            .unwrap()
            .is_none());

        let mutate = |edit: &dyn Fn(&mut serde_json::Map<String, Value>)| {
            let mut body = artifact_body(tag);
            let artifact = body
                .get_mut("artifact")
                .and_then(Value::as_object_mut)
                .unwrap();
            edit(artifact);
            body
        };
        let refuse_code = |body: &Value| -> String {
            match parse_pull_artifact(&catalog, &root, tag, body) {
                Err((_, code)) => code,
                other => panic!("expected refusal, got {other:?}"),
            }
        };

        assert_eq!(
            refuse_code(&mutate(&|artifact| {
                artifact.insert("id".to_string(), json!("no-prefix"));
            })),
            "artifact_id_invalid"
        );
        assert_eq!(
            refuse_code(&mutate(&|artifact| {
                artifact.insert("url".to_string(), json!("https://evil.example/model.gguf"));
            })),
            "artifact_url_untrusted"
        );
        assert_eq!(
            refuse_code(&mutate(&|artifact| {
                artifact.insert(
                    "url".to_string(),
                    json!("http://huggingface.co/lmstudio-community/x.gguf"),
                );
            })),
            "artifact_url_untrusted"
        );
        assert_eq!(
            refuse_code(&mutate(&|artifact| {
                artifact.insert("sha256".to_string(), json!("zz"));
            })),
            "artifact_sha256_invalid"
        );
        assert_eq!(
            refuse_code(&mutate(&|artifact| {
                artifact.insert("sizeBytes".to_string(), json!(0));
            })),
            "artifact_size_invalid"
        );
        assert_eq!(
            refuse_code(&mutate(&|artifact| {
                artifact.insert("file".to_string(), json!("../evil.gguf"));
            })),
            "artifact_file_invalid"
        );
        assert_eq!(
            refuse_code(&mutate(&|artifact| {
                artifact.insert("file".to_string(), json!("model.bin"));
            })),
            "artifact_file_invalid"
        );
        assert_eq!(
            refuse_code(&mutate(&|artifact| {
                artifact.remove("architectureRunnable");
            })),
            "artifact_architecture_verdict_missing"
        );
        assert_eq!(
            refuse_code(&mutate(&|artifact| {
                artifact.insert("id".to_string(), json!("codevalanche-local-fixture"));
            })),
            "artifact_id_invalid",
            "a catalog id fails the hf- namespace before the reservation check"
        );

        // A catalog tag never reaches the artifact branch in handle_pull, but
        // the id-reservation guard still refuses a catalog id wearing the
        // namespace prefix… and a foreign receipt already answering to the tag
        // refuses too.
        write_discovery_dir(&root, "hf-other-id", tag, &"d".repeat(64));
        assert_eq!(
            refuse_code(&artifact_body(tag)),
            "artifact_tag_reserved_by_store"
        );

        fs::remove_dir_all(&root).unwrap();
    }

    /// RC-4: a deterministic refusal must be answered with
    /// `x-should-retry: false`, so Claude Code and Codex stop retrying a
    /// permanent condition for three minutes.
    #[test]
    fn deterministic_refusals_are_permanent_and_transient_ones_are_not() {
        // Every 4xx: the request, the credential or the named model is wrong.
        assert!(is_permanent_refusal(400, "codevalanche_managed_model_unknown"));
        assert!(is_permanent_refusal(401, "engine_unauthorized"));
        assert!(is_permanent_refusal(403, "engine_forbidden_origin"));
        assert!(is_permanent_refusal(404, "model_not_found"));
        assert!(is_permanent_refusal(404, "engine_route_not_found"));

        // The named lifecycle refusals: nothing about a retry changes them.
        assert!(is_permanent_refusal(503, "codevalanche_llama_server_executable_missing"));
        assert!(is_permanent_refusal(503, "codevalanche_rust_engine_host_unavailable"));
        assert!(is_permanent_refusal(404, "codevalanche_managed_model_not_installed"));
        assert!(is_permanent_refusal(500, "codevalanche_engine_plan_template_invalid"));
        assert!(is_permanent_refusal(500, "codevalanche_engine_autotune_invalid"));

        // Genuinely transient conditions stay retryable.
        assert!(!is_permanent_refusal(503, "codevalanche_local_engine_runtime_unavailable"));
        assert!(!is_permanent_refusal(503, "codevalanche_engine_switch_busy"));
        assert!(!is_permanent_refusal(502, "upstream_error"));
        assert!(!is_permanent_refusal(500, "codevalanche_engine_host_spawn_failed"));

        // M8.3b: the one 4xx that is about the ENGINE's clock, not the request.
        // The engine host's own busy answer must reach a CLI as "come back",
        // and a malformed request must still reach it as "do not".
        assert!(!is_permanent_refusal(429, "slot_queue_full"));
        assert!(!is_permanent_refusal(503, "slot_wait_timeout"));
        assert!(is_permanent_refusal(400, "invalid_json"));
        assert!(is_permanent_refusal(400, "request_too_large"));
        // The carve-out is by STATUS, so it cannot be reached by naming a code.
        assert!(is_permanent_refusal(400, "slot_queue_full"));
    }

    /// F-5: the classifier reads BOTH documents a backing engine can answer
    /// with, and refuses to read one out of anything else.
    #[test]
    fn a_context_overflow_is_recognised_in_both_shapes_and_nothing_else() {
        use runtime::read_context_window_exceeded_body;

        // The engine host's own typed envelope, with the counts beside it.
        let host = read_context_window_exceeded_body(
            &json!({
                "error": "context_window_exceeded",
                "done": true,
                "retryable": false,
                "requestedTokens": 12345,
                "effectiveTokens": 8192,
            })
            .to_string(),
        )
        .expect("the host envelope is recognised");
        assert_eq!(host.requested_tokens, Some(12_345));
        assert_eq!(host.effective_tokens, Some(8_192));
        assert!(host.message().contains("12345") && host.message().contains("8192"));

        // llama-server's native typed shape.
        let native = read_context_window_exceeded_body(
            &json!({ "error": {
                "code": 400,
                "type": "exceed_context_size_error",
                "message": "the request exceeds the available context size",
                "n_prompt_tokens": 9001,
                "n_ctx": 4096,
            } })
            .to_string(),
        )
        .expect("llama's own shape is recognised");
        assert_eq!(native.requested_tokens, Some(9_001));
        assert_eq!(native.effective_tokens, Some(4_096));

        // The prose an older build emits, with no counts to publish. Absent
        // numbers stay absent rather than being invented.
        let prose = read_context_window_exceeded_body(
            &json!({ "error": {
                "type": "server_error",
                "message": "input is too large to process. increase the physical batch size",
            } })
            .to_string(),
        )
        .expect("the prose shape is recognised");
        assert_eq!(prose.requested_tokens, None);
        assert_eq!(prose.effective_tokens, None);
        assert!(!prose.message().contains("null"));

        // Everything else is NOT a context refusal: a real infrastructure
        // fault must never be relabelled as the caller's mistake.
        for other in [
            json!({ "error": "backing_engine_status_500" }).to_string(),
            json!({ "error": { "type": "server_error", "message": "slot unavailable" } }).to_string(),
            "not json".to_string(),
            String::new(),
        ] {
            assert!(
                read_context_window_exceeded_body(&other).is_none(),
                "not a context refusal: {other}",
            );
        }
    }

    #[test]
    fn idle_ttl_parses_with_a_floor_and_zero_disables() {
        assert_eq!(parse_idle_ttl("3600"), Some(std::time::Duration::from_secs(3600)));
        assert_eq!(parse_idle_ttl(" 900 "), Some(std::time::Duration::from_secs(900)));
        assert_eq!(
            parse_idle_ttl("5"),
            Some(std::time::Duration::from_secs(60)),
            "sub-minute settings are floored"
        );
        assert_eq!(parse_idle_ttl("0"), None);
        assert_eq!(parse_idle_ttl("not-a-number"), None);
    }

    #[test]
    fn generation_increments_from_previous_lock() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-engine-control-gen-{}-{}",
            std::process::id(),
            now_ms().unwrap()
        ));
        fs::create_dir_all(&root).unwrap();
        assert_eq!(next_generation(&root), 1);
        fs::write(root.join("engine.lock"), json!({ "generation": 41 }).to_string()).unwrap();
        assert_eq!(next_generation(&root), 42);
        fs::write(root.join("engine.lock"), "not json").unwrap();
        assert_eq!(next_generation(&root), 1);
        fs::remove_dir_all(&root).unwrap();
    }

    /// W3-F6, THE CROSS-LANGUAGE HALF.
    ///
    /// When the product reclaims the lock of a control plane that died, it no
    /// longer deletes the file: it replaces it with a marker that carries the
    /// dead owner's generation and nothing that could be mistaken for a grant
    /// (`buildCodevalancheManagedLocalEngineLockReclaimMarker` in
    /// `codevalancheDesktopManagedLocalEngineSidecar.ts`). Deletion was why
    /// every recovery on the wave-3 acceptance binary wrote `generation: 1`
    /// again, so a consumer watching the field could not see the swap.
    ///
    /// The control plane's OWN release marker is the same tombstone, so a
    /// graceful replacement advances the generation exactly like a reclaimed
    /// crash does. Measured before this: an authenticated /shutdown plus a
    /// respawn produced a new pid, a new token and `generation: 1` twice.
    #[test]
    fn a_graceful_shutdown_leaves_a_generation_marker_that_grants_nothing() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-engine-control-release-{}-{}",
            std::process::id(),
            now_ms().unwrap()
        ));
        fs::create_dir_all(&root).unwrap();
        let config = Config {
            port: 65_000,
            engine_root: root.clone(),
            model_store_root: root.join("models"),
        };
        let identity = ProcessIdentity::capture(now_ms().unwrap(), 4).unwrap();
        write_engine_lock_release_marker(&config, &identity).unwrap();

        let written: Value =
            serde_json::from_str(&fs::read_to_string(root.join("engine.lock")).unwrap()).unwrap();
        assert_eq!(written["generation"], json!(4));
        assert_eq!(written["reason"], json!("engine_control_shutdown"));
        // NOTHING a reader could mistake for a grant.
        for granting_field in ["pid", "port", "token", "executable", "executableIdentity"] {
            assert!(
                written.get(granting_field).is_none(),
                "the release marker must not carry {granting_field}"
            );
        }
        assert_eq!(next_generation(&root), 5);
        fs::remove_dir_all(&root).unwrap();
    }

    /// This pins the shape that marker actually has, byte for byte as the
    /// TypeScript writer emits it.
    #[test]
    fn generation_advances_past_a_product_reclaim_marker() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-engine-control-reclaim-{}-{}",
            std::process::id(),
            now_ms().unwrap()
        ));
        fs::create_dir_all(&root).unwrap();
        // Byte for byte what the TypeScript reclaim writes: a two-space
        // pretty-printed object with a trailing newline, carrying the dead
        // owner's generation and no field that could be read as a grant.
        let marker = r#"{
  "reclaimed": true,
  "reason": "owner_pid_gone",
  "reclaimedAt": "2026-09-03T06:24:00.000Z",
  "generation": 1
}
"#;
        fs::write(root.join("engine.lock"), marker).unwrap();
        assert_eq!(
            next_generation(&root),
            2,
            "a replacement after a reclaim must not restart the generation"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    /// H10 — THE DEFAULT THAT WAS ADVERTISED AND NEVER APPLIED.
    ///
    /// Settings store, and Local Models renders, `idleUnloadSeconds: 3600`
    /// (LM Studio parity; 0 = never). This process read the environment and
    /// the saved settings file, found neither, and armed NO eviction ticker at
    /// all — so on a profile that had never written a settings file (the
    /// owner's, on 2026-09-13) a 27B model stayed resident through six idle
    /// hours while the product's own surface said it would leave after one.
    ///
    /// The default now travels from the ONE place that declares it: the
    /// TypeScript settings module hands it down beside the settings path. The
    /// precedence above it is unchanged, and 0 keeps its meaning at every
    /// level — it is the user's "never", not an absent value.
    #[test]
    fn the_idle_ttl_falls_back_to_the_default_its_parent_declares() {
        use std::time::Duration;
        let ttl = resolve_idle_ttl;
        assert_eq!(ttl(Some("120"), Some(600), Some("3600")), Some(Duration::from_secs(120)));
        assert_eq!(ttl(None, Some(600), Some("3600")), Some(Duration::from_secs(600)));
        assert_eq!(
            ttl(None, None, Some("3600")),
            Some(Duration::from_secs(3600)),
            "the advertised default is the applied default",
        );
        assert_eq!(
            ttl(None, None, None),
            None,
            "a control plane nobody parented still evicts nothing",
        );
        for never in [
            ttl(Some("0"), Some(600), Some("3600")),
            ttl(None, Some(0), Some("3600")),
            ttl(None, None, Some("0")),
        ] {
            assert_eq!(never, None, "0 is the user's `never`, at every level");
        }
        // The 60 s floor the ticker needs is unchanged.
        assert_eq!(ttl(None, None, Some("5")), Some(Duration::from_secs(60)));
    }

    #[test]
    fn l1_normal_start_caller_freezes_model_inputs_before_the_real_runtime_executor() {
        const NAME:&str="tests::l1_normal_start_caller_freezes_model_inputs_before_the_real_runtime_executor";
        if std::env::var("CODEVALANCHE_L1_SETTINGS_FIXTURE_PROBE").as_deref()!=Ok("operation-entry") {
            let file=std::env::temp_dir().join(format!("l1-command-entry-{}.json",std::process::id()));
            fs::write(&file,include_bytes!("runtime_settings_command_fixture.json")).unwrap();
            let output=settings_probe(NAME,&file,"operation-entry");let _=fs::remove_file(file);
            assert!(output.status.success(),"{}{}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr));return;
        }
        let file=std::env::var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH").unwrap();
        let original=fs::read(&file).unwrap();
        let mut entry=catalog_fixture().remove(0);entry.model_id="creator-local:wire-fixture".into();entry.tag="wire-fixture".into();entry.sha256="a".repeat(64);
        let runtime=RuntimeSupervisor::new();
        let root=std::env::temp_dir().join(format!("l1-operation-no-effects-{}",std::process::id()));
        for replan in [false,true] {
            fs::write(&file,&original).unwrap();
            let result=start_runtime_with_captured_settings(&entry,replan,|captured, observed_replan| {
                assert_eq!(observed_replan,replan);
                // Concurrent edit after the actual command has captured A.
                fs::write(&file,json!({"format":RUNTIME_SETTINGS_FORMAT,"settings":{"loadGuardrails":"off"}}).to_string()).unwrap();
                let frozen=captured.as_ref().unwrap();
                assert_eq!(frozen.context_tokens(),Some(65536));assert_eq!(frozen.keep_in_memory(),Some(true));
                assert_eq!(frozen.parallel_requests(),Some(2));
                assert_eq!(frozen.kv_cache_preference(),runtime_settings::ModelKvCachePreference::DisableQuantization);
                assert_eq!(frozen.sampling().unwrap()["topK"],17);
                // The REAL L3 consumer must refuse A's unsupported keep intent;
                // rereading B would fall through to an artifact/runtime error.
                runtime.start_with_settings(&entry,&root.join("models"),&root.join("engine"),observed_replan,captured)
            });
            let refusal=match result {Err(error)=>error,Ok(_)=>panic!("unqualified manual settings were silently accepted")};
            assert_eq!(refusal.code,"codevalanche_local_model_guardrail_refused");
            assert!(refusal.message.to_lowercase().contains("keep"));
            assert!(!root.exists(),"capture and refusal must precede model/profile/host effects");
        }
        let mut automatic:Value=serde_json::from_slice(&original).unwrap();
        let key=format!("{}@sha256:{}",entry.model_id,entry.sha256);
        automatic["modelSettings"][&key]["settings"]=runtime_settings::automatic();
        for replan in [false,true] {
            fs::write(&file,automatic.to_string()).unwrap();
            let result=start_runtime_with_captured_settings(&entry,replan,|captured, observed_replan| {
                let frozen=captured.as_ref().unwrap();
                assert_eq!(frozen.context_tokens(),None,"Automatic must not acquire an invented context ceiling");
                assert_eq!(frozen.keep_in_memory(),None);assert_eq!(frozen.parallel_requests(),None);
                assert!(frozen.sampling().is_none());
                let mut changed=automatic.clone();changed["settings"]=json!({"loadGuardrails":"custom","customMaxModelBytes":1});
                fs::write(&file,changed.to_string()).unwrap();
                runtime.start_with_settings(&entry,&root.join("models"),&root.join("engine"),observed_replan,captured)
            });
            let refusal=match result {Err(error)=>error,Ok(_)=>panic!("the fixture has no installed model")};
            assert_ne!(refusal.code,"codevalanche_local_model_guardrail_refused","captured Auto/Off must not be replaced by a later Custom one-byte cap");
        }
        if root.exists() {assert_eq!(root.parent(),Some(std::env::temp_dir().as_path()));fs::remove_dir_all(&root).unwrap();}
        fs::write(&file,"unreadable operation input").unwrap();
        let result=start_runtime_with_captured_settings(&entry,true,|captured,replan| {
            assert!(captured.is_err());
            fs::write(&file,automatic.to_string()).unwrap();
            runtime.start_with_settings(&entry,&root.join("models"),&root.join("engine"),replan,captured)
        });
        let refusal=match result {Err(error)=>error,Ok(_)=>panic!("a failed capture cannot become valid through a later repair")};
        assert_eq!(refusal.code,"codevalanche_local_model_guardrail_refused");
        assert!(!root.exists());
    }
